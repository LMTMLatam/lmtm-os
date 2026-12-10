// LMTM-OS: la sección «SEO y Google Ads» del panel (plan 27/11). Ver services/seo-registro.ts.

import { Router } from "express";
import type { Db } from "@paperclipai/db";
import { clients } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";
import { assertBoard, assertMiembro } from "./authz.js";
import { clientesConRegistro, listar } from "../services/seo-registro.js";

const filas = (r: unknown) => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
const uuid = (v: unknown) => (typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : undefined);

export function seoRoutes(db: Db): Router {
  const router = Router();
  router.use("/seo", (req, _res, next) => { assertMiembro(req); next(); });

  // GET /api/seo/registro?clientId=&area=&estado=&tipo=&dias= — la bitácora, la más nueva primero.
  router.get("/seo/registro", async (req, res) => {
    const q = (k: string) => (typeof req.query[k] === "string" ? (req.query[k] as string) : undefined);
    const dias = Number(q("dias"));
    const [lista, clientes] = await Promise.all([
      listar(db, { clientId: uuid(q("clientId")), area: q("area"), estado: q("estado"), tipo: q("tipo"), dias: Number.isFinite(dias) && dias > 0 ? dias : undefined }),
      clientesConRegistro(db),
    ]);
    res.json({ filas: lista, clientes });
  });

  // GET /api/seo/resumen?clientId= — Google orgánico por semana (web_diario) y los conteos de la bitácora.
  router.get("/seo/resumen", async (req, res) => {
    const clientId = uuid(req.query.clientId);
    const porCliente = clientId ? sql`and client_id = ${clientId}::uuid` : sql``;
    const [semanas, conteos] = await Promise.all([
      db.execute(sql`select date_trunc('week', fecha)::date semana, sum(gsc_clics)::int clics, sum(gsc_impresiones)::int impresiones,
          round(sum(gsc_posicion * gsc_impresiones) / nullif(sum(gsc_impresiones) filter (where gsc_posicion is not null), 0), 1) posicion,
          sum(ga_sesiones)::int sesiones, round(sum(ga_eventos_clave))::int eventos_clave
        from web_diario where fecha > now() - interval '26 weeks' ${porCliente} group by 1 order by 1`),
      db.execute(sql`select area, tipo, estado, coalesce(medicion->>'veredicto', medicion->>'verdict') veredicto, count(*)::int n
        from seo_registro where true ${porCliente} group by 1, 2, 3, 4`),
    ]);
    res.json({ semanas: filas(semanas), conteos: filas(conteos) });
  });

  // GET /api/seo/keywords?clientId= — las búsquedas con más impresiones la última semana y su posición semana a semana.
  router.get("/seo/keywords", async (req, res) => {
    const clientId = uuid(req.query.clientId);
    if (!clientId) return res.json({ keywords: [] });
    const r = await db.execute(sql`with por as (
        select consulta, semana, round(sum(posicion * impresiones) / nullif(sum(impresiones), 0), 1) posicion, sum(clics)::int clics, sum(impresiones)::int impresiones
        from seo_posiciones where client_id = ${clientId}::uuid group by 1, 2),
      ultima as (select max(semana) s from por),
      top as (select consulta from por, ultima where semana = ultima.s order by impresiones desc limit 30)
      select p.consulta, json_agg(json_build_object('semana', p.semana, 'posicion', p.posicion, 'clics', p.clics, 'impresiones', p.impresiones) order by p.semana) serie
      from por p join top t using (consulta) group by p.consulta`);
    res.json({ keywords: filas(r) });
  });

  // POST /api/seo/analizar { clientId } — análisis SEO ahora (sin esperar la semana). Solo el tablero.
  router.post("/seo/analizar", async (req, res) => {
    assertBoard(req);
    const clientId = uuid(req.body?.clientId);
    if (!clientId) return res.status(400).json({ error: "Falta clientId." });
    const [c] = await db.select({ web: clients.websiteUrl }).from(clients).where(eq(clients.id, clientId));
    if (!c?.web) return res.status(422).json({ error: "El cliente no tiene web cargada." });
    const { analizarSeo } = await import("../services/seo.js");
    const { rendimientoWeb } = await import("../services/google-web.js");
    const { guardarAnalisis } = await import("../services/seo-registro.js");
    const w = await rendimientoWeb(db, clientId).catch(() => null);
    res.json(await guardarAnalisis(db, clientId, await analizarSeo(c.web), w?.searchConsole?.oportunidades ?? []));
  });

  // POST /api/seo/solo { clientId, forzar? } — analiza la home y arregla ahora lo que tiene arreglo automático (forzar:
  // rehace título y descripción aunque no estén marcados). Solo el tablero.
  router.post("/seo/solo", async (req, res) => {
    assertBoard(req);
    const clientId = uuid(req.body?.clientId);
    if (!clientId) return res.status(400).json({ error: "Falta clientId." });
    const [c] = await db.select({ web: clients.websiteUrl }).from(clients).where(eq(clients.id, clientId));
    if (!c?.web) return res.status(422).json({ error: "El cliente no tiene web cargada." });
    const { analizarSeo } = await import("../services/seo.js");
    const { rendimientoWeb } = await import("../services/google-web.js");
    const { guardarAnalisis } = await import("../services/seo-registro.js");
    const { seoSoloAhora } = await import("../services/seo-solo.js");
    const w = await rendimientoWeb(db, clientId).catch(() => null);
    await guardarAnalisis(db, clientId, await analizarSeo(c.web), w?.searchConsole?.oportunidades ?? []);
    res.json(await seoSoloAhora(db, clientId, req.body?.forzar === true));
  });

  // POST /api/seo/geo/solo { clientId } — revisión técnica de GEO ahora (bots de IA, schema, texto citable, llms.txt).
  // Anda aunque la vuelta semanal esté apagada (LMTM_GEO_SOLO): así se prueba. Solo el tablero.
  router.post("/seo/geo/solo", async (req, res) => {
    assertBoard(req);
    const clientId = uuid(req.body?.clientId);
    if (!clientId) return res.status(400).json({ error: "Falta clientId." });
    const { geoSoloCliente } = await import("../services/geo-solo.js");
    const r = await geoSoloCliente(db, clientId).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
    res.status("error" in r ? 422 : 200).json(r);
  });

  // POST /api/seo/geo/medir { clientId } — GEO ahora para un cliente. Solo el tablero.
  router.post("/seo/geo/medir", async (req, res) => {
    assertBoard(req);
    const clientId = uuid(req.body?.clientId);
    if (!clientId) return res.status(400).json({ error: "Falta clientId." });
    const { empresaDelCliente } = await import("../decisiones/empresa.js");
    const companyId = await empresaDelCliente(db, clientId);
    if (!companyId) return res.status(404).json({ error: "Cliente sin empresa." });
    const { medirCliente } = await import("../services/geo.js");
    res.json(await medirCliente(db, clientId, companyId));
  });

  return router;
}
