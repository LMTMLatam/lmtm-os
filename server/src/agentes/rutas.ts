// LMTM-OS: la API del runner propio.
//
//   GET  /api/agentes/trabajos        lo que hicieron los agentes (?clientId= ?rol= ?estado= ?ref= ?limite=), sin pasos
//   GET  /api/agentes/trabajos/:id    un trabajo con todos sus pasos
//   POST /api/agentes/trabajos        pedirle algo a un rol: { rol, clientId?, pedido }
//   GET  /api/agentes/propuestas      propuestas de pauta pendientes, una por acción

import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { agents, agenteTrabajos, approvals, clients } from "@paperclipai/db";
import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { TIPO_ACCION_PAUTA } from "../services/ads-propuestas.js";
import { assertBoard, assertBoardOrgAccess, assertCompanyAccess, assertInstanceAdmin } from "../routes/authz.js";
import { unauthorized } from "../errors.js";
import { empresaParaAcceso } from "../decisiones/store.js";
import { responderError } from "../decisiones/rutas.js";
import { encolar } from "./cola.js";
import { cargarRol } from "./roles.js";

const UUID = /^[0-9a-f-]{36}$/i;

export interface PropuestaAgrupada {
  clave: string;
  /** El tipo de aprobación (accion_pauta, accion_web, accion_codigo, request_board_approval): la pantalla dice para qué sirve. */
  tipo: string;
  ids: string[];
  agentes: string[];
  clientId: string | null;
  cliente: string | null;
  slug: string | null;
  resumen: string;
  justificacion: string;
  accion: unknown;
  createdAt: string;
}

/** Aprobaciones que esperan a una persona y no son de pauta (16/11: sin pantalla desde que salió la de paperclip). */
export const TIPOS_OTRAS_APROBACIONES = ["accion_web", "accion_codigo", "request_board_approval"] as const;

type Payload = { clientId?: string; resumen?: string; justificacion?: string; accion?: Record<string, unknown>; title?: string; summary?: string; instructions?: string; diff?: string } | null;

/** Puro: lleva cada tipo de aprobación a resumen + justificación + acción. Los pedidos al equipo no traen acción. */
function normalizar(p: Payload): { clientId: string | null; resumen: string; justificacion: string; accion: unknown } | null {
  if (!p) return null;
  if (p.accion) return { clientId: p.clientId ?? null, resumen: p.resumen ?? "", justificacion: p.justificacion ?? "", accion: p.accion };
  if (p.title) return { clientId: p.clientId ?? null, resumen: p.title, justificacion: p.summary ?? p.instructions ?? "", accion: { pedido: p.title } };
  // Cambio de código: sin acción, el diff es la propuesta (20/11: no se mostraban en ningún lado).
  if (p.resumen && p.diff) return { clientId: null, resumen: p.resumen, justificacion: p.justificacion ?? "", accion: null };
  return null;
}

/** Puro: una fila por cliente + acción (tipo, entidad, monto), en el orden en que llegaron. */
export function agruparPropuestas(
  filas: Array<{ id: string; tipo?: string; payload: unknown; createdAt: Date | string; agente: string | null; cliente: string | null; slug: string | null }>,
): PropuestaAgrupada[] {
  const porClave = new Map<string, PropuestaAgrupada>();
  for (const f of filas) {
    const p = normalizar(f.payload as Payload);
    if (!p) continue;
    const clave = p.accion == null ? f.id : `${p.clientId ?? "agencia"}|${JSON.stringify(p.accion)}`;
    const ya = porClave.get(clave);
    if (ya) {
      ya.ids.push(f.id);
      if (f.agente && !ya.agentes.includes(f.agente)) ya.agentes.push(f.agente);
      continue;
    }
    porClave.set(clave, {
      clave,
      tipo: f.tipo ?? "",
      ids: [f.id],
      agentes: f.agente ? [f.agente] : [],
      clientId: p.clientId,
      cliente: f.cliente?.trim() ?? null,
      slug: f.slug,
      resumen: p.resumen,
      justificacion: p.justificacion,
      accion: p.accion,
      createdAt: new Date(f.createdAt).toISOString(),
    });
  }
  return [...porClave.values()];
}
const ESTADOS = new Set(["pendiente", "corriendo", "hecho", "fallo", "cancelado"]);

let cacheNotas: { at: number; notas: Array<{ agente: string; propuestas: number; defendibles: number }> } | null = null;

export function agentesRoutes(db: Db) {
  const router = Router();

  router.use("/agentes", (req, _res, next) => {
    if (req.actor.type === "none") throw unauthorized("Authentication required");
    next();
  });

  router.get("/agentes/trabajos", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      const q = req.query;
      const filtros: SQL[] = [];
      if (typeof q.clientId === "string" && UUID.test(q.clientId)) {
        assertCompanyAccess(req, await empresaParaAcceso(db, q.clientId));
        filtros.push(eq(agenteTrabajos.clientId, q.clientId));
      }
      if (typeof q.rol === "string") filtros.push(eq(agenteTrabajos.rol, q.rol));
      if (typeof q.estado === "string" && ESTADOS.has(q.estado)) filtros.push(eq(agenteTrabajos.estado, q.estado));
      if (typeof q.ref === "string") filtros.push(eq(agenteTrabajos.ref, q.ref));
      const limite = Math.min(500, Math.max(1, Number(q.limite) || 100));
      // Sin `pasos` ni `entrada`: la lista es liviana; el detalle trae todo.
      const filas = await db
        .select({
          id: agenteTrabajos.id,
          rol: agenteTrabajos.rol,
          clientId: agenteTrabajos.clientId,
          motivo: agenteTrabajos.motivo,
          ref: agenteTrabajos.ref,
          estado: agenteTrabajos.estado,
          resultado: agenteTrabajos.resultado,
          error: agenteTrabajos.error,
          turnos: agenteTrabajos.turnos,
          tokensEntrada: agenteTrabajos.tokensEntrada,
          tokensSalida: agenteTrabajos.tokensSalida,
          pedidoPor: agenteTrabajos.pedidoPor,
          createdAt: agenteTrabajos.createdAt,
          startedAt: agenteTrabajos.startedAt,
          finishedAt: agenteTrabajos.finishedAt,
        })
        .from(agenteTrabajos)
        .where(filtros.length ? and(...filtros) : undefined)
        .orderBy(desc(agenteTrabajos.createdAt))
        .limit(limite);
      res.json({ trabajos: filas });
    } catch (e) {
      responderError(res, e);
    }
  });

  router.get("/agentes/trabajos/:id", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      if (!UUID.test(req.params.id)) return res.status(404).json({ error: "No existe." });
      const [t] = await db.select().from(agenteTrabajos).where(eq(agenteTrabajos.id, req.params.id)).limit(1);
      if (!t) return res.status(404).json({ error: "No existe." });
      if (t.clientId) assertCompanyAccess(req, await empresaParaAcceso(db, t.clientId));
      res.json({ trabajo: t });
    } catch (e) {
      responderError(res, e);
    }
  });

  // Las propuestas de pauta de los agentes (approvals accion_pauta pendientes),
  // una por acción: si dos agentes propusieron lo mismo (Milo y el media buyer
  // en paralelo durante el piloto) va una sola fila con todos los ids.
  // ?grupo=otras: web, código y pedidos al equipo (con o sin cliente).
  router.get("/agentes/propuestas", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      const otras = req.query.grupo === "otras";
      const filas = await db
        .select({
          id: approvals.id,
          tipo: approvals.type,
          payload: approvals.payload,
          createdAt: approvals.createdAt,
          agente: agents.name,
          cliente: clients.name,
          slug: clients.slug,
        })
        .from(approvals)
        .leftJoin(agents, eq(agents.id, approvals.requestedByAgentId))
        .leftJoin(clients, sql`${clients.id}::text = ${approvals.payload}->>'clientId'`)
        .where(and(
          otras ? inArray(approvals.type, [...TIPOS_OTRAS_APROBACIONES]) : and(eq(approvals.type, TIPO_ACCION_PAUTA), sql`${clients.id} is not null`),
          eq(approvals.status, "pending"),
        ))
        .orderBy(approvals.createdAt);
      res.json({ propuestas: agruparPropuestas(filas) });
    } catch (e) {
      responderError(res, e);
    }
  });

  // Por rol, los últimos 7 días: hechos, fallos, tokens y la nota del evaluador
  // (el supervisor es código). La corrección de propuestas recalcula métricas:
  // se guarda 10 minutos.
  router.get("/agentes/resumen", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      const porRol = await db
        .select({
          rol: agenteTrabajos.rol,
          hechos: sql<number>`count(*) filter (where ${agenteTrabajos.estado} = 'hecho')::int`,
          fallos: sql<number>`count(*) filter (where ${agenteTrabajos.estado} = 'fallo')::int`,
          enCurso: sql<number>`count(*) filter (where ${agenteTrabajos.estado} in ('pendiente', 'corriendo'))::int`,
          tokens: sql<number>`coalesce(sum(coalesce(${agenteTrabajos.tokensEntrada}, 0) + coalesce(${agenteTrabajos.tokensSalida}, 0)), 0)::int`,
          segundos: sql<number | null>`avg(extract(epoch from (${agenteTrabajos.finishedAt} - ${agenteTrabajos.startedAt}))) filter (where ${agenteTrabajos.estado} = 'hecho')`,
          ultimo: sql<string | null>`max(${agenteTrabajos.finishedAt})`,
        })
        .from(agenteTrabajos)
        .where(sql`${agenteTrabajos.createdAt} > now() - interval '7 days'`)
        .groupBy(agenteTrabajos.rol);
      if (!cacheNotas || Date.now() - cacheNotas.at > 10 * 60_000) {
        const { evaluarRecientes, notaPorAgente } = await import("../metricas/eval-recientes.js");
        cacheNotas = { at: Date.now(), notas: notaPorAgente(await evaluarRecientes(db, 7)) };
      }
      const notas = cacheNotas.notas;
      res.json({
        roles: porRol.map((r) => {
          let agente: string | null = null;
          try {
            agente = cargarRol(r.rol).agente;
          } catch {
            /* rol borrado: queda sin nota */
          }
          return { ...r, segundos: r.segundos == null ? null : Math.round(Number(r.segundos)), agente, evaluador: notas.find((n) => n.agente === agente) ?? null };
        }),
        // Para comparar: la nota de los agentes de paperclip que proponen lo mismo.
        evaluador: notas,
      });
    } catch (e) {
      responderError(res, e);
    }
  });

  // La flota heredada de paperclip, para verla sin salir de la app: cada agente
  // con su latido, sus rutinas activas y lo que corrió en 7 días. Solo lectura.
  router.get("/agentes/flota", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      const r = (await db.execute(sql`
        select a.name, a.status,
          (a.runtime_config->'heartbeat'->>'intervalSec')::int as latido,
          (select count(*)::int from heartbeat_runs r where r.agent_id = a.id and r.created_at > now() - interval '7 days') as corridas,
          (select count(*)::int from heartbeat_runs r where r.agent_id = a.id and r.created_at > now() - interval '7 days' and r.status in ('failed', 'timed_out') and r.error_code is distinct from 'max_turns_exhausted') as fallas,
          (select max(r.created_at) from heartbeat_runs r where r.agent_id = a.id) as ultima,
          -- Por qué corrió poco: los despertares que se cortaron por la cuota
          -- del modelo (10/11: ~17.000 en una semana y el panel no lo decía).
          (select count(*)::int from agent_wakeup_requests w where w.agent_id = a.id and w.created_at > now() - interval '7 days'
             and w.status = 'skipped' and w.reason like 'llm.%') as frenadas,
          coalesce((select json_agg(json_build_object('titulo', ro.title, 'cron', (select t.cron_expression from routine_triggers t where t.routine_id = ro.id limit 1)) order by ro.title)
            from routines ro where ro.assignee_agent_id = a.id and ro.status = 'active'), '[]'::json) as rutinas
        from agents a where a.adapter_type = 'claude_local' order by corridas desc, a.name`)) as unknown as Array<Record<string, unknown>> & { rows?: Array<Record<string, unknown>> };
      res.json({ agentes: r.rows ?? [...r] });
    } catch (e) {
      responderError(res, e);
    }
  });

  // ── Motor propio (plan 15/11, fase 6): qué agentes corre y pasarlos ──────────
  router.get("/agentes/motor", async (req, res) => {
    try {
      assertBoardOrgAccess(req);
      const { estadoMotor, cuotaMotor, TURNOS_MAX, MAX_CORRIDAS_POR_TAREA_DIA, CORTES_SEGUIDOS_MAX } = await import("./motor.js");
      // Los topes viajan con el estado: el texto fijo de la pantalla quedó atrasado dos veces (30 → 45 turnos, 3 → 2 cortes).
      res.json({
        agentes: await estadoMotor(db),
        cuota: await cuotaMotor(db).catch(() => null),
        topes: { turnos: TURNOS_MAX, corridasPorDia: MAX_CORRIDAS_POR_TAREA_DIA, cortesSeguidos: CORTES_SEGUIDOS_MAX },
      });
    } catch (e) { responderError(res, e); }
  });

  // POST /api/agentes/motor/migrar { agentId, alMotor } — solo admins: cambia quién corre al agente.
  router.post("/agentes/motor/migrar", async (req, res) => {
    try {
      assertInstanceAdmin(req);
      const b = (req.body ?? {}) as { agentId?: string; alMotor?: unknown };
      if (!b.agentId || !UUID.test(b.agentId) || typeof b.alMotor !== "boolean") return res.status(422).json({ ok: false, motivo: "Faltan agentId y alMotor." });
      const { migrarAgente } = await import("./motor.js");
      const r = await migrarAgente(db, b.agentId, b.alMotor);
      res.status(r.ok ? 200 : 422).json(r);
    } catch (e) { responderError(res, e); }
  });

  // POST /api/agentes/motor/correr { issueId } — solo admins: corre YA una tarea de un agente migrado (prueba).
  router.post("/agentes/motor/correr", async (req, res) => {
    try {
      assertInstanceAdmin(req);
      const issueId = String(req.body?.issueId ?? "");
      if (!UUID.test(issueId)) return res.status(422).json({ ok: false, motivo: "Falta issueId." });
      const { configMotor, correrTarea } = await import("./motor.js");
      const { issues } = await import("@paperclipai/db");
      const [i] = await db.select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, priority: issues.priority, agentId: issues.assigneeAgentId })
        .from(issues).where(eq(issues.id, issueId)).limit(1);
      if (!i?.agentId) return res.status(404).json({ ok: false, motivo: "La tarea no existe o no tiene agente." });
      if (!(await configMotor(db)).agentes.includes(i.agentId)) return res.status(422).json({ ok: false, motivo: "Ese agente no está en el motor propio." });
      // En segundo plano: una corrida dura minutos y el proxy corta antes.
      void correrTarea(db, { issueId: i.id, identifier: i.identifier, title: i.title, status: i.status, priority: i.priority, agentId: i.agentId }, { manual: true })
        .then((r) => console.log(`[motor] manual ${i.identifier}: ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}`));
      res.status(202).json({ ok: true, mensaje: "Corriendo. Mirá el resultado en la tarea o en /api/agentes/motor." });
    } catch (e) { responderError(res, e); }
  });

  router.post("/agentes/trabajos", async (req, res) => {
    try {
      assertBoard(req);
      const { rol, clientId, pedido } = (req.body ?? {}) as { rol?: unknown; clientId?: unknown; pedido?: unknown };
      if (typeof rol !== "string") return res.status(422).json({ error: "Falta el rol." });
      try {
        cargarRol(rol);
      } catch {
        return res.status(422).json({ error: `No existe el rol ${rol}.` });
      }
      if (typeof pedido !== "string" || pedido.trim().length < 5) return res.status(422).json({ error: "Escribí qué le pedís." });
      const cliente = typeof clientId === "string" && UUID.test(clientId) ? clientId : null;
      if (cliente) assertCompanyAccess(req, await empresaParaAcceso(db, cliente));
      else assertBoardOrgAccess(req);
      const id = await encolar(db, {
        rol,
        clientId: cliente,
        motivo: "pedido",
        entrada: { pedido: pedido.trim().slice(0, 4_000), ...(cliente ? { cliente: { id: cliente } } : {}) },
        pedidoPor: req.actor.type === "board" ? `tablero:${req.actor.userId}` : "tablero",
      });
      res.status(201).json({ id });
    } catch (e) {
      responderError(res, e);
    }
  });

  return router;
}
