// LMTM-OS: el motor propio corre a los agentes de la flota (plan 15/11, fase 6).
//
// Pedido de Naza (15/11): «poné el nuevo servicio a correr los agentes». Hasta acá
// los 15 agentes los despertaba el heartbeat de paperclip (9.313 líneas). Ahora,
// para los agentes MIGRADOS (instance_settings.general.motorPropio.agentes):
//  - paperclip no los despierta (heartbeat y wakeOnDemand apagados en su runtime);
//  - este motor toma sus tareas pendientes —vengan de una rutina, de otro agente o
//    de una persona—, una por agente a la vez, y las corre con el MISMO adaptador de
//    siempre (claude_local: skills, herramientas, cerco del usuario sin root y el
//    freno de Make), así no se pierde ninguna capacidad;
//  - topes propios: la cuota del proveedor (cuota-llm), 3 corridas por tarea por día y
//    una sola por versión de la tarea (no vuelve a correr si nadie la tocó después).
// Las tareas y las rutinas siguen siendo las de paperclip por ahora (paso 4 del plan).

import { and, desc, eq, gte, inArray, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, heartbeatRuns, instanceSettings, issueComments, issues } from "@paperclipai/db";
import { createLocalAgentJwt } from "../agent-auth-jwt.js";
import { enmascararClaves } from "../redaction.js";
import { publishLiveEvent } from "../services/live-events.js";

export const FUENTE = "motor_propio";
/** Corridas por tarea en 24 h: si no la resolvió en 3, que la mire una persona. */
export const MAX_CORRIDAS_POR_TAREA_DIA = 3;
/** Días sin movimiento después de los cuales una tarea ya no se corre sola. */
export const DIAS_VIGENTE = 7;
/** Las colgadas se reintentan desde acá: las 10 anteriores (rutinas viejas, la de CARVUK) no se reviven solas. */
export const COLGADAS_DESDE = "2026-11-22T12:00:00-03:00";
/** El código de una corrida que cortó un reinicio del servidor (un deploy). Se reintenta como la colgada. */
export const CORTE_REINICIO = "reinicio";

export interface ConfigMotor { agentes: string[] }

export async function configMotor(db: Db): Promise<ConfigMotor> {
  const [r] = await db.select({ general: instanceSettings.general }).from(instanceSettings).where(eq(instanceSettings.singletonKey, "default")).limit(1);
  const m = (r?.general as { motorPropio?: { agentes?: unknown } } | undefined)?.motorPropio;
  return { agentes: Array.isArray(m?.agentes) ? (m!.agentes as unknown[]).filter((x): x is string => typeof x === "string") : [] };
}

/**
 * Pasa (o devuelve) un agente al motor propio. Al pasarlo, paperclip deja de
 * despertarlo; al devolverlo, se restaura lo que tenía (queda en el runtime).
 */
export async function migrarAgente(db: Db, agentId: string, alMotor: boolean): Promise<{ ok: boolean; motivo?: string }> {
  const [a] = await db.select({ id: agents.id, name: agents.name, adapterType: agents.adapterType, runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!a) return { ok: false, motivo: "No existe ese agente." };
  if (a.adapterType !== "claude_local") return { ok: false, motivo: `${a.name} no corre con claude_local: el motor propio no lo sabe correr todavía.` };
  const rc = (a.runtimeConfig ?? {}) as Record<string, unknown>;
  const hb = (rc.heartbeat ?? {}) as Record<string, unknown>;
  const actual = await configMotor(db);
  if (alMotor) {
    const antes = rc.heartbeatAntesDelMotor ?? hb;
    await db.update(agents).set({
      runtimeConfig: { ...rc, heartbeatAntesDelMotor: antes, heartbeat: { ...hb, enabled: false, wakeOnDemand: false } },
      updatedAt: new Date(),
    }).where(eq(agents.id, a.id));
    if (!actual.agentes.includes(a.id)) await guardar(db, { agentes: [...actual.agentes, a.id] });
  } else {
    const { heartbeatAntesDelMotor, ...resto } = rc;
    await db.update(agents).set({ runtimeConfig: { ...resto, heartbeat: heartbeatAntesDelMotor ?? { ...hb, enabled: true, wakeOnDemand: true } }, updatedAt: new Date() }).where(eq(agents.id, a.id));
    await guardar(db, { agentes: actual.agentes.filter((x) => x !== a.id) });
  }
  return { ok: true };
}

async function guardar(db: Db, c: ConfigMotor): Promise<void> {
  await db.insert(instanceSettings).values({ singletonKey: "default", general: { motorPropio: c } })
    .onConflictDoUpdate({
      target: instanceSettings.singletonKey,
      set: { general: sql`coalesce(${instanceSettings.general}, '{}'::jsonb) || ${JSON.stringify({ motorPropio: c })}::jsonb`, updatedAt: new Date() },
    });
}

export interface Pendiente {
  issueId: string; identifier: string | null; title: string; status: string; priority: string; agentId: string;
  /** 0 rutina · 1 pedida por una persona · 2 urgente/alta de un cliente · 3 el resto (lo primero que se deja con poca cuota). */
  valor?: number;
  /** La corrida anterior se cortó por el tope de turnos o se colgó: esta sigue desde su último comentario. */
  continua?: boolean;
  /** Sesión de Claude de la corrida cortada: la que sigue la retoma (19/11: arrancando de cero, 5 tareas se cortaron 5-6 veces sin terminar). */
  sesion?: string | null;
}

/**
 * Corridas cortas (18/11). Una corrida de 30 a 56 turnos releía todo el contexto en cada turno
 * (2 a 5 M de tokens) y con el plan semanal de MiniMax daban ~25 corridas por día para 12
 * agentes. Con tope de 20 y la consigna de dejar escrito lo hecho antes del 16, la tarea grande
 * se hace por partes y la que sigue arranca del comentario, no del contexto entero.
 * 20/11: sube a 30 (pedido de Naza): con 20, 40 de 60 corridas en 48 h se cortaron por el tope.
 * 30/11: sube a 45. Medido en 14 días: una corrida que termina bien usa 33 a 43 turnos de mediana según el
 * agente, o sea que 30 cortaba a más de la mitad (224 cortes), y la tarea que termina en una corrida gasta
 * 1,4 M de tokens contra 6,3 M la que necesita varias. Cada agente sigue con su tope si es menor.
 */
export const TURNOS_MAX = 45;
export const AVISO_TURNOS = 38;
/**
 * El límite de reloj de una corrida con tope de turnos. Con 30 turnos eran 1200 s y las corridas sanas ya llegaban a
 * 1170; al subir a 45 turnos (30/11) el reloj quedó corto: 13 cortes en dos días, todos con el modelo trabajando.
 */
export const SEGUNDOS_MAX = 1800;

/** Puro. La sesión de Claude que se ve en la salida de una corrida cortada por el reloj: la próxima la retoma. */
export function sesionDeSalida(salida: string): string | null {
  const todas = [...salida.matchAll(/"session_id":"([0-9a-f-]{36})"/g)];
  return todas.at(-1)?.[1] ?? null;
}
/** Con el gasto de la semana así de adelantado (5 puntos), solo corre lo de valor (0 a 2). */
export const CUOTA_AJUSTADA = 0.05;

/** Puro. La consigna que se le agrega a la tarea en cada corrida con tope. */
export function consignaDeTurnos(continua: boolean): string {
  return [
    "## Presupuesto de esta corrida",
    `Tenés como máximo ${TURNOS_MAX} turnos. Antes del turno ${AVISO_TURNOS}, dejá en la tarea un comentario con: qué hiciste (con los datos que lo prueban), qué falta y el próximo paso concreto. Después terminá.`,
    "Si la tarea es grande, hacé una parte bien y dejá el resto escrito: la próxima corrida arranca de tu comentario, no de cero. No releas lo que ya está en los comentarios.",
    ...(continua ? ["", "**La corrida anterior no terminó: se cortó por el tope de turnos, se colgó o se reinició el servidor.** Seguí desde el último comentario de la tarea. Si no hay ninguno, antes de hacer algo fijate qué quedó hecho; no lo repitas."] : []),
  ].join("\n");
}

/**
 * Las tareas que el motor tiene que correr ahora. Una tarea corre si:
 *  - es de un agente migrado y está en todo/in_progress (o bloqueada/en revisión
 *    con un comentario de OTRO después de la última corrida);
 *  - no la está corriendo nadie (ni este motor ni paperclip);
 *  - cambió desde la última corrida del motor (comentario de otro o tarea nueva):
 *    así no se repite en círculo sobre algo que el agente ya trabajó;
 *  - no se corrió 3 veces en 24 h.
 * Una por agente (la más prioritaria y vieja).
 */
export async function pendientes(db: Db, agentesIds: string[]): Promise<Pendiente[]> {
  if (!agentesIds.length) return [];
  const r = await db.execute(sql`
    with cand as (
      select i.id, i.identifier, i.title, i.status, i.priority, i.assignee_agent_id, i.created_at, i.origin_kind,
        -- 27/11: 'manual' creada por un agente (Pablo, 18 en 8 días) no es pedido de una persona: no pasa adelante de lo de cliente.
        case when i.origin_kind = 'routine_execution' then 0 when i.origin_kind = 'manual' and i.created_by_agent_id is null then 1
             when i.client_id is not null and i.priority in ('critical', 'urgent', 'high') then 2 else 3 end as valor,
        -- Comentarios de otro (persona u otro agente). Los avisos administrativos de las limpiezas no despiertan a nadie.
        (select max(c.created_at) from issue_comments c where c.issue_id = i.id and c.author_agent_id is distinct from i.assignee_agent_id
           -- Tampoco los del propio motor (20/11): el rastro del corte revivía la tarea en revisión (LMTM-7105 corrió 3 veces más).
           and c.body !~ ${AVISOS_QUE_NO_DESPIERTAN}) ultimo_ajeno,
        (select max(r.created_at) from heartbeat_runs r where r.company_id = i.company_id and r.context_snapshot->>'issueId' = i.id::text and r.invocation_source = ${FUENTE}) ultima_corrida,
        -- La última corrida del motor sobre la tarea: si se cortó por el tope de turnos, la próxima la retoma (17/11).
        -- Una colgada cuenta como 'timeout' aunque el adaptador no haya puesto el código (pasó el 20/11).
        (select case when r.status = 'timed_out' then 'timeout' else r.error_code end from heartbeat_runs r where r.company_id = i.company_id and r.context_snapshot->>'issueId' = i.id::text and r.invocation_source = ${FUENTE} order by r.created_at desc limit 1) ultimo_codigo,
        -- Agente de MiniMax: ahí se cuelga el modelo y ahí la consigna de la corrida le dice que siga y no repita.
        -- El env puede venir como texto o como {type:"plain"}: el like sirve para los dos.
        (select coalesce(a.adapter_config->'env'->>'ANTHROPIC_BASE_URL', '') like '%minimax.io%' from agents a where a.id = i.assignee_agent_id) con_tope,
        (select r.session_id_after from heartbeat_runs r where r.company_id = i.company_id and r.context_snapshot->>'issueId' = i.id::text and r.invocation_source = ${FUENTE} order by r.created_at desc limit 1) ultima_sesion,
        -- Reparto justo (17/11): ordenando por id de agente, Luna/Milo/Caro se llevaban todos los turnos
        -- y los otros 9 no corrieron en 5 h. Primero va el que hace más que no corre.
        (select max(r.created_at) from heartbeat_runs r where r.agent_id = i.assignee_agent_id and r.invocation_source = ${FUENTE}) ultima_del_agente
      from issues i
      where i.assignee_agent_id in (${sql.join(agentesIds.map((id) => sql`${id}::uuid`), sql`, `)})
        and i.status in ('todo', 'in_progress', 'blocked', 'in_review') and i.hidden_at is null
        -- 27/11: las [HUMANO] las hace una persona; corridas por agentes, ninguna terminó bien y se iban ~28 M en verificar que alguien cargue una fila.
        -- Salvo que una PERSONA haya comentado después de la última corrida: ahí le devuelve la tarea al agente.
        and (i.title !~* '^\\s*\\[?humano' or exists (select 1 from issue_comments c where c.issue_id = i.id and c.author_user_id is not null
               and c.body !~ ${AVISOS_QUE_NO_DESPIERTAN}
               and c.created_at > coalesce((select max(r.created_at) from heartbeat_runs r where r.company_id = i.company_id
                 and r.context_snapshot->>'issueId' = i.id::text and r.invocation_source = ${FUENTE}), '-infinity'::timestamptz)))
        -- Vigencia, como el reloj de paperclip (DIAS_ISSUE_VIGENTE): una tarea que nadie toca hace más de
        -- DIAS_VIGENTE días no se revive sola (16/11: ~100 tareas de 7 a 30 días habrían corrido en fila).
        and i.updated_at > now() - make_interval(days => ${DIAS_VIGENTE})
        and not exists (select 1 from heartbeat_runs r where r.company_id = i.company_id and r.context_snapshot->>'issueId' = i.id::text and r.status in ('queued', 'running'))
        and (select count(*) from heartbeat_runs r where r.company_id = i.company_id and r.context_snapshot->>'issueId' = i.id::text
             and r.invocation_source = ${FUENTE} and r.created_at > now() - interval '24 hours') < ${MAX_CORRIDAS_POR_TAREA_DIA}
    )
    select * from (
    select distinct on (assignee_agent_id) id, identifier, title, status, priority, assignee_agent_id, ultima_del_agente, valor,
      coalesce(reintenta, false) as continua,
      -- La sesión se retoma tras un corte, por turnos o por reloj (01/12: la cortada por reloj arrancaba de cero).
      case when ultimo_codigo in ('max_turns_exhausted', 'timeout') then ultima_sesion end as sesion
    -- 23/11: la colgada (el modelo deja de responder y la corrida muere a los 20 min) también se reintenta. Antes la tarea
    -- quedaba «en curso» para siempre: 4 en una noche. No en el Editor ni el Productor: no rehacen un render solos.
    -- 02/12: la que cortó un reinicio también (un deploy dejó tres tareas «en curso» sin que nadie las retomara).
    -- Con fecha fija y no «últimas 24 h»: con el freno de ritmo y la cola, el turno de reintentar llega después de las 24 h.
    from (select *, (ultimo_codigo = 'max_turns_exhausted'
                     or (ultimo_codigo in ('timeout', ${CORTE_REINICIO}) and con_tope and ultima_corrida > ${COLGADAS_DESDE}::timestamptz)) as reintenta from cand) c
    where (status in ('todo', 'in_progress') and (ultima_corrida is null or coalesce(ultimo_ajeno, created_at) > ultima_corrida
           or reintenta))
       or (status in ('blocked', 'in_review') and ultimo_ajeno is not null and (ultima_corrida is null or ultimo_ajeno > ultima_corrida)
           and ultimo_ajeno > now() - interval '7 days')
    order by assignee_agent_id,
      -- La rutina del día primero (17/11): con 4 corridas por hora, detrás de 17 urgentes/altas el informe diario salía al otro día.
      valor,
      case priority when 'critical' then 0 when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 else 3 end, created_at
    ) x order by valor, ultima_del_agente nulls first`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
  return filas.map((f) => ({ issueId: String(f.id), identifier: (f.identifier as string) ?? null, title: String(f.title), status: String(f.status), priority: String(f.priority), agentId: String(f.assignee_agent_id), valor: Number(f.valor), continua: Boolean(f.continua), sesion: (f.sesion as string | null) ?? null }));
}

/** Últimas 5 entradas de la conversación de la tarea, para el contexto del despertar. */
async function comentariosRecientes(db: Db, issueId: string) {
  const r = await db.execute(sql`select id, body, author_type, author_agent_id, author_user_id, created_at from issue_comments
    where issue_id = ${issueId} order by created_at desc limit 5`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
  return filas.reverse().map((c) => ({ id: String(c.id), body: String(c.body ?? "").slice(0, 4000), authorType: c.author_type ?? null, authorAgentId: c.author_agent_id ?? null, authorUserId: c.author_user_id ?? null, createdAt: c.created_at }));
}

/** Cortes seguidos por el tope de turnos tras los que la tarea se frena para que la mire una persona. */
// 22/11: baja de 3 a 2. En 7 días, la tercera corrida tras dos cortes terminó 12 veces y se cortó 35 (62 M de tokens): la cuota semanal se agotó 10 h antes del reset.
export const CORTES_SEGUIDOS_MAX = 2;

/** Puro. El aviso que deja el motor al frenar una tarea por cortes seguidos. */
export function textoFrenada(colgada = false): string {
  if (colgada) return `Frenada por cortes seguidos: ${CORTES_SEGUIDOS_MAX} corridas al hilo se colgaron (el modelo dejó de responder) sin terminar. Un comentario de una persona la vuelve a correr.`;
  return `Frenada por cortes seguidos: ${CORTES_SEGUIDOS_MAX} corridas al hilo llegaron al tope de ${TURNOS_MAX} turnos sin terminar. No entra en una corrida: hay que partirla en tareas más chicas o achicarle el alcance. Un comentario de una persona la vuelve a correr.`;
}

/**
 * Los comentarios administrativos que NO despiertan al agente (regex de Postgres, también válida en JS). Todo aviso
 * nuevo que escriba el motor o una limpieza tiene que entrar acá: el 20/11 el rastro del corte no estaba y revivía
 * tareas en revisión (LMTM-7105 corrió 3 veces más). El test lo controla contra los textos reales.
 */
export const AVISOS_QUE_NO_DESPIERTAN = "^(Cerrada en la limpieza|Pasada a «en revisión»|La corrida se cortó por el tope|Frenada por cortes seguidos)";

/**
 * Puro. Con los códigos de error de las corridas ANTERIORES de la tarea (la más nueva primero), si el corte
 * de ahora completa CORTES_SEGUIDOS_MAX seguidos (20/11: LMTM-7110 se cortó 9 veces y LMTM-7195 6, 0 bien).
 * `ahora` es cómo terminó esta corrida: cortes y colgadas ("timeout") se cuentan por separado, no se suman.
 */
export function demasiadosCortes(anteriores: Array<string | null>, ahora = "max_turns_exhausted"): boolean {
  const previos = anteriores.slice(0, CORTES_SEGUIDOS_MAX - 1);
  return previos.length === CORTES_SEGUIDOS_MAX - 1 && previos.every((c) => c === ahora);
}

/** Puro. La config del agente con el tope de turnos de la corrida (el menor entre el suyo y TURNOS_MAX). */
export function conTopeDeTurnos(adapterConfig: unknown): Record<string, unknown> {
  const c = { ...((adapterConfig ?? {}) as Record<string, unknown>) };
  const suyo = Number(c.maxTurnsPerRun);
  c.maxTurnsPerRun = Number.isFinite(suyo) && suyo > 0 ? Math.min(suyo, TURNOS_MAX) : TURNOS_MAX;
  c.timeoutSec = Math.max(Number(c.timeoutSec) || 0, SEGUNDOS_MAX);
  return c;
}

/**
 * Puro. El rastro de una corrida cortada por el tope (17/11): el agente no sabe en qué turno
 * va y Sergio se cortó sin dejar nada. De la salida stream-json se sacan las herramientas que
 * usó y sus últimos textos, para que la próxima corrida no arranque de cero.
 */
export function rastroDeCorte(salida: string): string | null {
  const herramientas = new Map<string, number>();
  const textos: string[] = [];
  for (const linea of salida.split("\n")) {
    let ev: { type?: string; message?: { content?: Array<{ type?: string; text?: string; name?: string }> } };
    try { ev = JSON.parse(linea); } catch { continue; } // la primera puede venir cortada
    if (ev?.type !== "assistant") continue;
    for (const b of ev.message?.content ?? []) {
      if (b.type === "tool_use" && b.name) herramientas.set(b.name, (herramientas.get(b.name) ?? 0) + 1);
      if (b.type === "text" && b.text?.trim()) textos.push(b.text.trim());
    }
  }
  if (!herramientas.size && !textos.length) return null;
  const usadas = [...herramientas].map(([n, k]) => `${n.replace(/^mcp__\w+__/, "")} ×${k}`).join(", ");
  return [
    `La corrida se cortó por el tope de ${TURNOS_MAX} turnos sin dejar comentario. Lo que alcanzó a hacer (lo arma el motor de su salida):`,
    ...(usadas ? [`- Herramientas: ${usadas}`] : []),
    ...textos.slice(-2).map((t) => `- «${t.slice(0, 600)}»`),
    "La próxima corrida sigue desde acá.",
  ].join("\n");
}

/**
 * Las corridas que este proceso está corriendo ahora (las del reloj y las manuales). La limpieza de colgadas solo da
 * por muerta una «running» que no esté acá: antes cortaba a los 90 min fijos, y el Editor tiene 90 de tope (auditoría 20/11).
 */
const corridasVivas = new Set<string>();

/** Corre UNA tarea con el adaptador del agente. Devuelve el estado de la corrida. */
export async function correrTarea(db: Db, p: Pendiente, opts: { manual?: boolean } = {}): Promise<{ runId: string | null; estado: string; motivo?: string }> {
  const [agent] = await db.select().from(agents).where(eq(agents.id, p.agentId)).limit(1);
  if (!agent) return { runId: null, estado: "omitida", motivo: "agente inexistente" };
  if (agent.status === "paused" || agent.status === "terminated") return { runId: null, estado: "omitida", motivo: `agente ${agent.status}` };

  const { asegurarClaveDelPlan, corteParaDespertar, registrarCuotaAgotada, estadoCuota, proveedorDe, puntosAdelantado } = await import("../services/cuota-llm.js");
  // El tope de turnos y la cuota ajustada son del plan de MiniMax (el Productor va a OpenAI).
  const conTope = /minimax\.io/.test(proveedorDe(agent.adapterConfig));
  if (conTope) await asegurarClaveDelPlan(db, agent.companyId, agent.adapterConfig);
  if (conTope && !opts.manual && (p.valor ?? 0) >= 3) {
    const e = await estadoCuota(agent.adapterConfig);
    if (e && puntosAdelantado(e) >= CUOTA_AJUSTADA) return { runId: null, estado: "omitida", motivo: "cuota ajustada: solo corre lo de valor" };
  }
  // Pedida por una persona = a pedido (como en paperclip): el ritmo semanal no la frena; la cuota agotada sí.
  const corte = await corteParaDespertar(db, agent.adapterConfig, opts.manual ? "on_demand" : FUENTE);
  if (corte) return { runId: null, estado: "omitida", motivo: corte };
  console.log(`[motor] corre ${p.identifier ?? p.issueId} (${agent.name})${opts.manual ? " a pedido" : ""}`);

  const comentarios = await comentariosRecientes(db, p.issueId);
  const contexto: Record<string, unknown> = {
    source: FUENTE, reason: FUENTE, wakeReason: FUENTE, wakeSource: FUENTE,
    issueId: p.issueId, taskId: p.issueId, taskKey: p.issueId,
    paperclipWake: {
      reason: FUENTE,
      issue: { id: p.issueId, identifier: p.identifier, title: p.title, status: p.status, priority: p.priority },
      comments: comentarios, commentIds: comentarios.map((c) => c.id), truncated: false,
      checkedOutByHarness: true, fallbackFetchNeeded: true,
    },
    ...(conTope ? { paperclipTaskMarkdown: consignaDeTurnos(Boolean(p.continua)) } : {}),
  };
  const [run] = await db.insert(heartbeatRuns).values({
    companyId: agent.companyId, agentId: agent.id, invocationSource: FUENTE, status: "running",
    startedAt: new Date(), contextSnapshot: contexto, triggerDetail: FUENTE, sessionIdBefore: p.sesion ?? null,
  }).returning({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt });
  if (!run) return { runId: null, estado: "fallo", motivo: "no se pudo registrar la corrida" };
  corridasVivas.add(run.id);
  avisarCorrida(agent.companyId, run.id, agent.id, "running", null);

  let salida = "";
  let errores = "";
  const onLog = async (stream: "stdout" | "stderr", chunk: string) => {
    if (stream === "stdout") salida = (salida + chunk).slice(-24_000);
    else errores = (errores + chunk).slice(-8_000);
  };
  let estado = "failed";
  let error: string | null = null;
  let errorCode: string | null = null;
  try {
    // La tarea queda tomada por esta corrida (igual que el checkout de paperclip). Dentro del try: si falla, la corrida
    // se cierra como fallida y no queda «running» colgada hasta el reaper (Luna 18/11).
    await db.update(issues).set({
      status: p.status === "todo" ? "in_progress" : p.status, checkoutRunId: run.id, executionRunId: run.id, executionLockedAt: new Date(),
      startedAt: sql`coalesce(${issues.startedAt}, now())`, updatedAt: new Date(),
    }).where(eq(issues.id, p.issueId));
    await ponerEstado(db, agent.id, "running");

    const { getServerAdapter } = await import("../adapters/index.js");
    const adapter = getServerAdapter(agent.adapterType);
    const authToken = createLocalAgentJwt(agent.id, agent.companyId, agent.adapterType, run.id) ?? undefined;
    // Las claves guardadas como secret_ref se resuelven como en el heartbeat de paperclip (18/11: el Editor, el primero
    // con su clave en secret_ref, salía «Not logged in» porque el motor le pasaba la referencia y no el valor).
    const { secretService } = await import("../services/secrets.js");
    const { config } = await secretService(db).resolveAdapterConfigForRuntime(
      agent.companyId,
      conTope ? conTopeDeTurnos(agent.adapterConfig) : ((agent.adapterConfig ?? {}) as Record<string, unknown>),
      { consumerType: "agent", consumerId: agent.id, actorType: "agent", actorId: agent.id, issueId: p.issueId, heartbeatRunId: run.id },
    );
    // Las skills de la empresa, como en el heartbeat de paperclip (22/11: sin esto el adaptador solo veía las de /app/skills;
    // el núcleo —caveman, lmtm-ahorro-tokens— y las de la lista de cada agente salían «Unknown skill» desde la migración).
    const { companySkillService } = await import("../services/company-skills.js");
    const paperclipRuntimeSkills = await companySkillService(db).listRuntimeSkillEntries(agent.companyId)
      .catch((e) => { console.error("[motor] no se pudieron listar las skills:", e); return []; });
    const res = await adapter.execute({
      runId: run.id,
      agent: { id: agent.id, companyId: agent.companyId, name: agent.name, adapterType: agent.adapterType, adapterConfig: agent.adapterConfig },
      // Si la sesión ya no existe (un deploy borra el disco), el adaptador arranca una nueva solo.
      runtime: { sessionId: p.sesion ?? null, sessionParams: null, sessionDisplayId: null, taskKey: p.issueId },
      config: { ...config, paperclipRuntimeSkills },
      context: contexto,
      onLog,
      authToken,
    });
    estado = res.timedOut ? "timed_out" : res.exitCode === 0 && !res.errorMessage ? "succeeded" : "failed";
    error = res.errorMessage ?? null;
    errorCode = res.errorCode ?? null;
    if (errorCode === "claude_quota_exhausted") await registrarCuotaAgotada(db, agent.adapterConfig, res.retryNotBefore ?? null).catch(() => undefined);
    await db.update(heartbeatRuns).set({
      exitCode: res.exitCode, signal: res.signal, usageJson: (res.usage ?? null) as Record<string, unknown> | null, resultJson: res.resultJson ?? null,
      sessionIdAfter: res.sessionId ?? (res.timedOut ? sesionDeSalida(salida) : null),
    }).where(eq(heartbeatRuns.id, run.id));
    const colgada = estado === "timed_out";
    if (errorCode === "max_turns_exhausted" || colgada) {
      // Cortada por el tope: si el agente no comentó en esta corrida, el motor deja el rastro.
      if (!colgada) {
        const [yaComento] = await db.select({ id: issueComments.id }).from(issueComments)
          .where(and(eq(issueComments.issueId, p.issueId), eq(issueComments.authorAgentId, agent.id), gte(issueComments.createdAt, run.createdAt))).limit(1);
        const rastro = yaComento ? null : rastroDeCorte(salida);
        if (rastro) await db.insert(issueComments).values({ companyId: agent.companyId, issueId: p.issueId, authorType: "system", body: enmascararClaves(rastro) } as never);
      }
      // Tope de cortes seguidos: sin esto la tarea que no entra en el tope (o que se cuelga siempre) gasta 3 corridas por día toda su vigencia.
      const anteriores = await db.select({ c: heartbeatRuns.errorCode, s: heartbeatRuns.status }).from(heartbeatRuns)
        .where(and(sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${p.issueId}`, ne(heartbeatRuns.id, run.id)))
        .orderBy(desc(heartbeatRuns.createdAt)).limit(CORTES_SEGUIDOS_MAX - 1);
      if (demasiadosCortes(anteriores.map((a) => (a.s === "timed_out" ? "timeout" : a.c)), colgada ? "timeout" : "max_turns_exhausted")) {
        const frenada = await db.update(issues).set({ status: "blocked", updatedAt: new Date() })
          .where(and(eq(issues.id, p.issueId), inArray(issues.status, ["todo", "in_progress"]))).returning({ id: issues.id });
        if (frenada.length) await db.insert(issueComments).values({
          companyId: agent.companyId, issueId: p.issueId, authorType: "system",
          body: textoFrenada(colgada),
        } as never);
      }
    }
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  } finally {
    corridasVivas.delete(run.id);
    await db.update(heartbeatRuns).set({
      status: estado, finishedAt: new Date(), error: error ? enmascararClaves(error).slice(0, 2000) : null, errorCode,
      stdoutExcerpt: enmascararClaves(salida).slice(-8_000), stderrExcerpt: enmascararClaves(errores).slice(-4_000), updatedAt: new Date(),
    }).where(eq(heartbeatRuns.id, run.id));
    // Se suelta la tarea; si el agente no la cerró, queda como la dejó.
    await db.update(issues).set({ executionRunId: null, executionLockedAt: null })
      .where(and(eq(issues.id, p.issueId), eq(issues.executionRunId, run.id)));
    // Estado del agente en el panel, como lo dejaba paperclip (finalizeAgentStatus); no pisa pausado/terminado.
    // Cortada por el tope = previsto (la próxima la retoma): no pinta al agente de rojo (19/11: 9 en «error» por esto).
    await ponerEstado(db, agent.id, estado === "succeeded" || errorCode === "max_turns_exhausted" ? "idle" : "error", true);
    avisarCorrida(agent.companyId, run.id, agent.id, estado, errorCode);
  }
  return { runId: run.id, estado, ...(error ? { motivo: error.slice(0, 200) } : {}) };
}

/**
 * Avisa por el canal en vivo que una corrida empezó o terminó, con el mismo evento que usaba paperclip: el panel
 * refresca lo de agentes al instante en vez de preguntar cada 20 s (auditoría 20/11). Si falla, no frena la corrida.
 */
function avisarCorrida(companyId: string, runId: string, agentId: string, status: string, errorCode: string | null): void {
  try {
    publishLiveEvent({ companyId, type: "heartbeat.run.status", payload: { runId, agentId, status, invocationSource: FUENTE, errorCode } });
  } catch {
    /* el aviso es cortesía */
  }
}

async function ponerEstado(db: Db, agentId: string, status: "running" | "idle" | "error", latido = false): Promise<void> {
  await db.update(agents)
    .set({ status, updatedAt: new Date(), ...(latido ? { lastHeartbeatAt: new Date() } : {}) })
    .where(and(eq(agents.id, agentId), sql`${agents.status} not in ('paused', 'terminated')`))
    .catch(() => undefined);
}

/**
 * Rutinas: la corrida más nueva reemplaza a la anterior. El agente a veces termina sin cerrar la tarea y la de ayer
 * quedaba «en curso» para siempre: el 24/11 había 6 del 17 al 21/11 (Luna ×3, Caro ×2, Carlos), y se venían
 * cancelando a mano en cada control desde el 18/11. Se cierra solo si ya existe una más nueva de la MISMA rutina, hace
 * un día que nadie la toca ni la comenta y no la está corriendo nadie. Devuelve cuántas cerró.
 */
export async function cerrarRutinasReemplazadas(db: Db): Promise<number> {
  const r = await db.execute(sql`
    with viejas as (
      select distinct on (i.id) i.id, i.company_id,
        (select i2.identifier from routine_runs rr2 join issues i2 on i2.id = rr2.linked_issue_id
          where rr2.routine_id = rr.routine_id and i2.created_at > i.created_at and i2.status <> 'cancelled'
          order by i2.created_at desc limit 1) nueva
      from issues i join routine_runs rr on rr.linked_issue_id = i.id
      where i.status in ('todo', 'in_progress') and i.hidden_at is null and i.origin_kind = 'routine_execution'
        and i.updated_at < now() - interval '24 hours'
        and not exists (select 1 from heartbeat_runs r where r.context_snapshot->>'issueId' = i.id::text and r.status in ('queued', 'running'))
        and not exists (select 1 from issue_comments c where c.issue_id = i.id and c.created_at > now() - interval '24 hours')
    ), cerradas as (
      update issues set status = 'cancelled', cancelled_at = now(), updated_at = now()
      where id in (select id from viejas where nueva is not null) and status in ('todo', 'in_progress')
      returning id, company_id
    )
    insert into issue_comments (company_id, issue_id, author_type, body)
    select c.company_id, c.id, 'system', 'Cerrada en la limpieza: la reemplazó la corrida más nueva de la misma rutina (' || v.nueva || ').'
    from cerradas c join viejas v on v.id = c.id
    returning issue_id`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as unknown[];
  return filas.length;
}

let reloj: ReturnType<typeof setInterval> | null = null;
let ultimaLimpiezaRutinas = 0;
const enCurso = new Set<string>(); // agentes corriendo ahora
/** Agentes cuya tarea se omitió (cuota, ritmo) y hasta cuándo no se vuelven a probar. 22/11: los dos primeros de la
 *  lista ocupaban los dos lugares en cada minuto y, con MiniMax sin cuota, Milo (ya en Anthropic) no corría nunca. */
const omitidos = new Map<string, number>();
export const ESPERA_OMITIDO_MS = 5 * 60_000;
/**
 * Por qué no corrió cada agente la última vez que le tocaba, y con qué tarea. Las omitidas no se loguean (se repiten
 * cada minuto) y desde el 16/11 el control diario venía INFIRIENDO el freno («flota callada, lo más probable es el
 * ritmo»). Ahora se lee en /agentes/motor. En memoria: un deploy lo borra y se vuelve a llenar al minuto.
 */
type Omision = { motivo: string; tarea: string | null; desde: number; visto: number };
const ultimaOmision = new Map<string, Omision>();
/** Una omisión que no se repite en este rato ya no vale: el agente se quedó sin tarea o la tarea cambió. */
export const OMISION_VIGENTE_MS = 3 * ESPERA_OMITIDO_MS;

/** Puro. Anota una omisión: «desde» es cuándo empezó ESTE freno; «visto», la última vez que se probó. */
export function anotarOmision(m: Map<string, Omision>, agentId: string, motivo: string, tarea: string | null, ahora = Date.now()): void {
  const previa = m.get(agentId);
  const sigue = previa && previa.motivo === motivo && ahora - previa.visto < OMISION_VIGENTE_MS;
  m.set(agentId, { motivo, tarea, desde: sigue ? previa.desde : ahora, visto: ahora });
}

/** El reloj del motor: cada minuto mira las tareas de los agentes migrados. */
export function iniciarMotor(db: Db): void {
  if (reloj) return;
  const concurrencia = Math.max(1, Number(process.env.LMTM_MOTOR_CONCURRENCIA) || 2);
  const tick = async () => {
    try {
      const { agentes } = await configMotor(db);
      if (!agentes.length) return;
      // Corridas que quedaron «running» de un proceso que se murió (deploy): a fallo. Las que corre este proceso no se
      // tocan; los 10 min cubren el rato en que, durante un deploy, el contenedor viejo todavía está terminando las suyas.
      const vivas = [...corridasVivas];
      await db.update(heartbeatRuns).set({ status: "failed", error: "Se cortó sin terminar (reinicio del servidor).", errorCode: CORTE_REINICIO, finishedAt: new Date() })
        .where(and(
          eq(heartbeatRuns.invocationSource, FUENTE), eq(heartbeatRuns.status, "running"), sql`${heartbeatRuns.startedAt} < now() - interval '10 minutes'`,
          ...(vivas.length ? [notInArray(heartbeatRuns.id, vivas)] : []),
        ));
      // Tareas tomadas por una corrida del motor que ya terminó (cortada por el reaper o un deploy): se sueltan. Si no, la
      // rutina del día siguiente no puede tomar la suya (índice único issues_open_routine_execution_uq; Luna 18/11).
      await db.update(issues).set({ executionRunId: null, executionLockedAt: null })
        .where(sql`${issues.executionRunId} in (select id from heartbeat_runs where invocation_source = ${FUENTE} and status not in ('queued', 'running'))`);
      // Una vez por hora alcanza: las rutinas se disparan una vez por día.
      if (Date.now() - ultimaLimpiezaRutinas > 60 * 60_000) {
        ultimaLimpiezaRutinas = Date.now();
        const n = await cerrarRutinasReemplazadas(db).catch((e) => { console.warn("[motor] limpieza de rutinas falló:", e instanceof Error ? e.message : e); return 0; });
        if (n) console.log(`[motor] ${n} corridas de rutina viejas cerradas: las reemplazó una más nueva`);
      }
      const libres = agentes.filter((a) => !enCurso.has(a) && (omitidos.get(a) ?? 0) < Date.now());
      for (const p of await pendientes(db, libres)) {
        if (enCurso.size >= concurrencia) break;
        enCurso.add(p.agentId);
        void correrTarea(db, p)
          // Las omitidas (cuota, ritmo) se repiten cada minuto: no se loguean.
          .then((r) => {
            if (r.estado === "omitida") {
              omitidos.set(p.agentId, Date.now() + ESPERA_OMITIDO_MS);
              anotarOmision(ultimaOmision, p.agentId, r.motivo ?? "sin motivo", p.identifier);
            } else {
              ultimaOmision.delete(p.agentId);
              console.log(`[motor] ${p.identifier ?? p.issueId}: ${r.estado}${r.motivo ? ` (${r.motivo})` : ""}`);
            }
          })
          .catch((e) => console.warn("[motor] falló:", e instanceof Error ? e.message : e))
          .finally(() => enCurso.delete(p.agentId));
      }
    } catch (e) {
      console.warn("[motor] tick falló:", e instanceof Error ? e.message : e);
    }
  };
  reloj = setInterval(() => void tick(), 60_000);
  setTimeout(() => void tick(), 45_000);
  console.log(`[motor] motor propio de agentes prendido (concurrencia ${concurrencia})`);
}

/** Para el panel: los agentes migrados con sus corridas de 7 días en este motor. */
export async function estadoMotor(db: Db) {
  const { agentes } = await configMotor(db);
  const todos = await db.select({ id: agents.id, name: agents.name, status: agents.status, adapterType: agents.adapterType }).from(agents)
    .where(inArray(agents.adapterType, ["claude_local"]));
  // Auditoría 20/11: una corrida cortada por el tope de turnos es diseño (la siguiente la retoma), no una falla; y lo que
  // importa es cuántas TAREAS terminó el agente, no cuántas corridas hizo.
  const r = await db.execute(sql`select agent_id, count(*)::int total, count(*) filter (where status = 'succeeded')::int bien,
      count(*) filter (where error_code = 'max_turns_exhausted')::int cortadas,
      max(created_at) ultima from heartbeat_runs where invocation_source = ${FUENTE} and created_at > now() - interval '7 days' group by 1`);
  const t = await db.execute(sql`select assignee_agent_id agent_id, count(*)::int terminadas from issues
      where status = 'done' and completed_at > now() - interval '7 days' and assignee_agent_id is not null group by 1`);
  const corridas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<{ agent_id: string; total: number; bien: number; cortadas: number; ultima: string }>;
  const tareas = (Array.isArray(t) ? t : ((t as { rows?: unknown[] }).rows ?? [])) as Array<{ agent_id: string; terminadas: number }>;
  return todos.map((a) => {
    const c = corridas.find((x) => x.agent_id === a.id);
    const visto = ultimaOmision.get(a.id);
    const o = visto && Date.now() - visto.visto < OMISION_VIGENTE_MS ? visto : null;
    return {
      id: a.id, nombre: a.name, estado: a.status, enMotorPropio: agentes.includes(a.id),
      corridas7d: c?.total ?? 0, bien7d: c?.bien ?? 0, cortadas7d: c?.cortadas ?? 0,
      tareasTerminadas7d: tareas.find((x) => x.agent_id === a.id)?.terminadas ?? 0, ultima: c?.ultima ?? null,
      // Tiene una tarea para correr y el motor no la arranca: por qué y desde cuándo.
      frenado: o ? { motivo: o.motivo, tarea: o.tarea, desde: new Date(o.desde).toISOString() } : null,
    };
  }).sort((x, y) => Number(y.enMotorPropio) - Number(x.enMotorPropio) || x.nombre.localeCompare(y.nombre));
}

/**
 * La cuota del plan de MiniMax como la ve el motor (lo mismo que decide los frenos): cuánto queda de la semana y de la
 * ventana de 5 h, y cuántos puntos va adelantado el gasto (con 0,05 solo corre lo de valor; con 0,10 no corre nada
 * automático). null si ningún agente del motor usa MiniMax o MiniMax no contesta.
 */
export async function cuotaMotor(db: Db) {
  const { asegurarClaveDelPlan, estadoCuota, proveedorDe, puntosAdelantado } = await import("../services/cuota-llm.js");
  const { agentes } = await configMotor(db);
  if (!agentes.length) return null;
  const filas = await db.select({ companyId: agents.companyId, adapterConfig: agents.adapterConfig }).from(agents).where(inArray(agents.id, agentes));
  for (const a of filas) {
    if (!/minimax\.io/.test(proveedorDe(a.adapterConfig))) continue;
    await asegurarClaveDelPlan(db, a.companyId, a.adapterConfig);
    const e = await estadoCuota(a.adapterConfig);
    if (!e) continue; // MiniMax no contestó: prueba con el siguiente agente del mismo plan
    const r2 = (x: number) => Math.round(x * 100) / 100;
    return {
      semanaRestante: r2(e.semana.restante), ventanaRestante: r2(e.ventana.restante), adelantado: r2(puntosAdelantado(e)),
      finSemana: new Date(e.semana.fin).toISOString(), finVentana: new Date(e.ventana.fin).toISOString(),
    };
  }
  return null;
}
