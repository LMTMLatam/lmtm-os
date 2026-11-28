// LMTM-OS: bitácora de SEO y Google Ads por cliente (plan 27/11, F1).
//
// Pedido de Naza: «una sección SEO y Google Ads donde quede todo anotado, separado por cliente: lo que se hace, con
// palabras clave, y que mida mejoras». Antes el análisis SEO se calculaba y se perdía, y las acciones de Google Ads y
// de web quedaban en agent_actions sin el porqué a la vista ni medición.
//
// Se llena sola, por tres caminos:
//  - guardarAnalisis: cada análisis SEO de un cliente deja sus problemas como hallazgos (uno por problema y sitio) y
//    las búsquedas en posición 4-20 de Search Console como oportunidades, con la posición del día que se vieron. Lo que
//    ya no aparece en un análisis nuevo se da por arreglado; la oportunidad guarda la última posición (mide mejora).
//  - sincronizarAcciones: cada acción de Google Ads o de web de agent_actions entra como «accion», con su justificación.
//  - registrar: lo que anota un agente a mano (lmtmRegistrarSeo).

import type { Db } from "@paperclipai/db";
import { agentActions, clients, seoPosiciones, seoRegistro } from "@paperclipai/db";
import { and, desc, eq, gte, inArray, isNull, notInArray, sql } from "drizzle-orm";
import type { AnalisisSeo } from "./seo.js";
import type { OportunidadSeo } from "./google-web.js";

export const AREAS = ["seo", "google_ads", "geo", "web"] as const;
export type Area = (typeof AREAS)[number];
export const ESTADOS = ["pendiente", "hecho", "descartado", "fallo"] as const;

const slug = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
const hostDe = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return u; } };

async function empresaDe(db: Db, clientId: string): Promise<string | null> {
  const { empresaDelCliente } = await import("../decisiones/empresa.js");
  return empresaDelCliente(db, clientId);
}

/** Guarda un análisis SEO de un cliente: problemas como hallazgos y oportunidades de Search Console con su posición. */
export async function guardarAnalisis(db: Db, clientId: string, a: AnalisisSeo, oportunidades: OportunidadSeo[] = [], ahora = new Date()) {
  const companyId = await empresaDe(db, clientId);
  if (!companyId) return { guardados: 0, resueltos: 0 };
  const host = hostDe(a.urlFinal || a.url);
  const claves: string[] = [];
  let guardados = 0;
  for (const p of a.problemas) {
    const clave = `seo:${host}:${slug(p.que)}`;
    claves.push(clave);
    await db.insert(seoRegistro).values({
      companyId, clientId, area: "seo", tipo: "hallazgo", clave, titulo: p.que, porque: p.detalle, gravedad: p.gravedad,
      url: a.urlFinal || a.url, fuente: "analisis_seo", datos: { visto: ahora.toISOString() },
    }).onConflictDoUpdate({
      target: [seoRegistro.clientId, seoRegistro.clave],
      // Si había quedado arreglado y vuelve a aparecer, vuelve a pendiente.
      set: { porque: p.detalle, gravedad: p.gravedad, estado: sql`case when ${seoRegistro.estado} = 'descartado' then 'descartado' else 'pendiente' end`, resueltoAt: null, updatedAt: ahora },
    });
    guardados += 1;
  }
  for (const o of oportunidades) {
    const clave = `seo:oportunidad:${slug(o.consulta)}`;
    claves.push(clave);
    const foto = { posicion: o.posicion, impresiones: o.impresiones, clics: o.clics, dia: ahora.toISOString().slice(0, 10) };
    await db.insert(seoRegistro).values({
      companyId, clientId, area: "seo", tipo: "hallazgo", clave, keywords: [o.consulta], url: o.pagina,
      titulo: `«${o.consulta}» en la posición ${o.posicion.toFixed(1)}`, gravedad: "media", fuente: "analisis_seo",
      porque: `La web ya aparece en Google para esta búsqueda pero abajo (posición ${o.posicion.toFixed(1)}, ${o.impresiones} impresiones, ${o.clics} clics en 28 días). Subirla a la parte alta de la primera página trae clics sin pagar.`,
      datos: { inicial: foto, ultimo: foto },
    }).onConflictDoUpdate({
      target: [seoRegistro.clientId, seoRegistro.clave],
      set: { datos: sql`jsonb_set(${seoRegistro.datos}, '{ultimo}', ${JSON.stringify(foto)}::jsonb)`, url: o.pagina, updatedAt: ahora },
    });
    guardados += 1;
  }
  // Los problemas que antes se vieron en este sitio y hoy ya no aparecen: arreglados. Las oportunidades no se cierran
  // acá: si salen del rango 4-20 pudieron subir o caerse, y eso lo dice la foto semanal de posiciones (F2).
  const resueltos = await db.update(seoRegistro)
    .set({ estado: "hecho", resueltoAt: ahora, updatedAt: ahora, medicion: sql`coalesce(${seoRegistro.medicion}, '{}'::jsonb) || ${JSON.stringify({ resuelto: "ya no aparece en el análisis", dia: ahora.toISOString().slice(0, 10) })}::jsonb` })
    .where(and(
      eq(seoRegistro.clientId, clientId), eq(seoRegistro.fuente, "analisis_seo"), eq(seoRegistro.estado, "pendiente"),
      sql`${seoRegistro.clave} like ${`seo:${host}:%`}`,
      ...(claves.length ? [notInArray(seoRegistro.clave, claves)] : []),
    ))
    .returning({ id: seoRegistro.id });
  return { guardados, resueltos: resueltos.length };
}

/** Kinds de agent_actions que van a la bitácora y en qué área. set_budget solo cuando es de Google. */
export function areaDeAccion(kind: string, detail: Record<string, unknown>): Area | null {
  if (kind === "add_keywords" || kind === "add_negative_keywords" || kind === "pause_keywords") return "google_ads";
  if (kind === "set_budget") return detail.plataforma === "google" ? "google_ads" : null;
  if (kind.startsWith("web_")) return "web";
  return null;
}

const lista = (xs: string[], max = 4) => xs.slice(0, max).map((x) => `«${x}»`).join(", ") + (xs.length > max ? ` y ${xs.length - max} más` : "");

/** Puro. La fila de la bitácora para una acción de agent_actions. */
export function entradaDeAccion(kind: string, detail: Record<string, unknown>): { titulo: string; porque: string | null; keywords: string[]; estado: string } {
  const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const keywords = [...strs(detail.agregadas), ...strs(detail.terminos), ...strs(detail.textos), ...strs(detail.pausadas)];
  const porque = typeof detail.justificacion === "string" ? detail.justificacion : typeof detail.porque === "string" ? detail.porque : null;
  const estado = detail.ok === false ? "fallo" : "hecho";
  const nombre = typeof detail.name === "string" ? detail.name : typeof detail.nombre === "string" ? detail.nombre : "";
  let titulo: string;
  if (kind === "add_keywords") titulo = `Sumar ${keywords.length} palabra(s) clave que convertían: ${lista(keywords)}`;
  else if (kind === "add_negative_keywords") titulo = `Negativas${nombre ? ` en «${nombre}»` : ""}: ${lista(keywords)}`;
  else if (kind === "pause_keywords") titulo = `Pausar palabras clave: ${lista(keywords)}`;
  else if (kind === "set_budget") titulo = `Presupuesto${nombre ? ` de «${nombre}»` : ""}: $${Math.round(Number(detail.anterior) || 0)} → $${Math.round(Number(detail.nuevo) || 0)} por día`;
  else if (kind.startsWith("web_seo_") && porque) titulo = porque.replace(/^SEO automático: /, "SEO solo: ");
  else {
    const accion = (detail.accion ?? {}) as Record<string, unknown>;
    const plugins = strs(accion.plugins);
    titulo = `Web: ${kind.replace(/^web_/, "").replace(/_/g, " ")}${plugins.length ? ` (${plugins.join(", ")})` : ""}`;
  }
  return { titulo: titulo.slice(0, 300), porque, keywords: keywords.slice(0, 50), estado };
}

/** Pasa a la bitácora las acciones de Google Ads y de web de los últimos 90 días que todavía no están. */
export async function sincronizarAcciones(db: Db, ahora = new Date()): Promise<number> {
  const desde = new Date(ahora.getTime() - 90 * 86_400_000);
  const filas = await db
    .select({ id: agentActions.id, clientId: agentActions.clientId, agentId: agentActions.agentId, kind: agentActions.kind, detail: agentActions.detail, outcome: agentActions.outcome, createdAt: agentActions.createdAt })
    .from(agentActions)
    .innerJoin(clients, eq(clients.id, agentActions.clientId))
    .leftJoin(seoRegistro, eq(seoRegistro.actionId, agentActions.id))
    .where(and(gte(agentActions.createdAt, desde), isNull(seoRegistro.id),
      sql`(${agentActions.kind} in ('add_keywords', 'add_negative_keywords', 'pause_keywords', 'set_budget') or ${agentActions.kind} like 'web\\_%')`))
    .limit(500);
  let n = 0;
  for (const f of filas) {
    const detail = (f.detail ?? {}) as Record<string, unknown>;
    const area = areaDeAccion(f.kind, detail);
    if (!area || !f.clientId) continue;
    const companyId = await empresaDe(db, f.clientId);
    if (!companyId) continue;
    const e = entradaDeAccion(f.kind, detail);
    await db.insert(seoRegistro).values({
      companyId, clientId: f.clientId, area, tipo: "accion", clave: `accion:${f.id}`, titulo: e.titulo, porque: e.porque,
      keywords: e.keywords, estado: e.estado, fuente: "accion", actionId: f.id, agentId: f.agentId,
      datos: { kind: f.kind }, medicion: (f.outcome as Record<string, unknown> | null) ?? null, createdAt: f.createdAt, updatedAt: ahora,
    }).onConflictDoNothing();
    n += 1;
  }
  // El resultado que mide action-outcomes llega después: se copia a la bitácora.
  await db.execute(sql`update seo_registro r set medicion = a.outcome, updated_at = now()
    from agent_actions a where r.action_id = a.id and a.outcome is not null and r.medicion is distinct from a.outcome`);
  return n;
}

export interface EntradaRegistro {
  clientId: string;
  area: Area;
  tipo: "hallazgo" | "accion";
  titulo: string;
  porque: string;
  keywords?: string[];
  url?: string | null;
  gravedad?: "alta" | "media" | "baja" | null;
  estado?: (typeof ESTADOS)[number];
  datos?: Record<string, unknown>;
}

/** Puro. Valida lo que manda un agente. */
export function validarEntrada(p: Record<string, unknown>): { ok: true; e: EntradaRegistro } | { ok: false; motivo: string } {
  const s = (v: unknown, n: number) => (typeof v === "string" ? v.trim().slice(0, n) : "");
  const clientId = s(p.clientId, 64);
  const area = s(p.area, 20) as Area;
  const tipo = s(p.tipo, 20);
  const titulo = s(p.titulo, 300);
  const porque = s(p.porque, 4000);
  if (!clientId) return { ok: false, motivo: "Falta clientId." };
  if (!AREAS.includes(area)) return { ok: false, motivo: `area tiene que ser ${AREAS.join(", ")}.` };
  if (tipo !== "hallazgo" && tipo !== "accion") return { ok: false, motivo: "tipo tiene que ser hallazgo o accion." };
  if (titulo.length < 5) return { ok: false, motivo: "Falta titulo (qué se encontró o qué se hizo)." };
  if (porque.length < 20) return { ok: false, motivo: "Falta porque: el motivo con los números que lo sostienen." };
  const keywords = Array.isArray(p.keywords) ? p.keywords.filter((k): k is string => typeof k === "string").map((k) => k.trim().slice(0, 120)).filter(Boolean).slice(0, 50) : [];
  const gravedad = p.gravedad === "alta" || p.gravedad === "media" || p.gravedad === "baja" ? p.gravedad : null;
  const estado = ESTADOS.includes(p.estado as never) ? (p.estado as EntradaRegistro["estado"]) : tipo === "accion" ? "hecho" : "pendiente";
  const datos = p.datos && typeof p.datos === "object" && !Array.isArray(p.datos) ? (p.datos as Record<string, unknown>) : {};
  return { ok: true, e: { clientId, area, tipo, titulo, porque, keywords, url: s(p.url, 500) || null, gravedad, estado, datos } };
}

/** Lo que anota un agente. Mismo título y área en el mismo cliente = la misma fila (se actualiza). */
export async function registrar(db: Db, e: EntradaRegistro, agentId: string | null) {
  const companyId = await empresaDe(db, e.clientId);
  if (!companyId) return null;
  const clave = `agente:${e.area}:${e.tipo}:${slug(e.titulo)}`;
  const [fila] = await db.insert(seoRegistro).values({
    companyId, clientId: e.clientId, area: e.area, tipo: e.tipo, clave, titulo: e.titulo, porque: e.porque,
    keywords: e.keywords ?? [], url: e.url ?? null, gravedad: e.gravedad ?? null, estado: e.estado ?? "pendiente",
    fuente: "agente", agentId, datos: e.datos ?? {},
  }).onConflictDoUpdate({
    target: [seoRegistro.clientId, seoRegistro.clave],
    set: { porque: e.porque, keywords: e.keywords ?? [], estado: e.estado ?? "pendiente", datos: e.datos ?? {}, updatedAt: new Date(),
      resueltoAt: e.estado === "hecho" ? new Date() : null },
  }).returning({ id: seoRegistro.id });
  return fila?.id ?? null;
}

/** Para la sección del panel. */
export async function listar(db: Db, f: { clientId?: string; area?: string; estado?: string; tipo?: string; dias?: number; limite?: number }) {
  const conds = [gte(seoRegistro.updatedAt, new Date(Date.now() - (f.dias ?? 180) * 86_400_000))];
  if (f.clientId) conds.push(eq(seoRegistro.clientId, f.clientId));
  if (f.area && (AREAS as readonly string[]).includes(f.area)) conds.push(eq(seoRegistro.area, f.area));
  if (f.estado && (ESTADOS as readonly string[]).includes(f.estado)) conds.push(eq(seoRegistro.estado, f.estado));
  if (f.tipo === "hallazgo" || f.tipo === "accion") conds.push(eq(seoRegistro.tipo, f.tipo));
  return db.select({
    id: seoRegistro.id, clientId: seoRegistro.clientId, cliente: clients.name, area: seoRegistro.area, tipo: seoRegistro.tipo,
    titulo: seoRegistro.titulo, porque: seoRegistro.porque, keywords: seoRegistro.keywords, url: seoRegistro.url,
    gravedad: seoRegistro.gravedad, estado: seoRegistro.estado, fuente: seoRegistro.fuente, datos: seoRegistro.datos,
    medicion: seoRegistro.medicion, resueltoAt: seoRegistro.resueltoAt, createdAt: seoRegistro.createdAt, updatedAt: seoRegistro.updatedAt,
  }).from(seoRegistro).innerJoin(clients, eq(clients.id, seoRegistro.clientId))
    .where(and(...conds)).orderBy(desc(seoRegistro.updatedAt)).limit(Math.min(f.limite ?? 300, 1000));
}

/** Los clientes que tienen algo en la bitácora, para el filtro. */
export async function clientesConRegistro(db: Db) {
  const ids = await db.selectDistinct({ id: seoRegistro.clientId }).from(seoRegistro);
  if (!ids.length) return [];
  return db.select({ id: clients.id, nombre: clients.name }).from(clients).where(inArray(clients.id, ids.map((x) => x.id))).orderBy(clients.name);
}

// ── F2: historia de posiciones y medición ───────────────────────────────────

/** Puro. El lunes de la semana de un día ISO (YYYY-MM-DD), en ISO. */
export function semanaDe(dia: string): string {
  const d = new Date(`${dia}T12:00:00Z`);
  const desdeLunes = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - desdeLunes);
  return d.toISOString().slice(0, 10);
}

/** La foto de esta semana de las búsquedas de un cliente (se pisa dentro de la semana, queda la última). */
export async function guardarPosiciones(db: Db, clientId: string, hasta: string, filas: Array<{ consulta: string; pagina: string | null; posicion: number; clics: number; impresiones: number }>) {
  const semana = semanaDe(hasta);
  for (let i = 0; i < filas.length; i += 200) {
    await db.insert(seoPosiciones)
      .values(filas.slice(i, i + 200).map((f) => ({ clientId, semana, consulta: f.consulta, pagina: f.pagina ?? "", posicion: String(f.posicion), clics: f.clics, impresiones: f.impresiones })))
      .onConflictDoUpdate({
        target: [seoPosiciones.clientId, seoPosiciones.semana, seoPosiciones.consulta, seoPosiciones.pagina],
        set: { posicion: sql`excluded.posicion`, clics: sql`excluded.clics`, impresiones: sql`excluded.impresiones`, updatedAt: new Date() },
      });
  }
}

export interface Foto { semana: string; posicion: number | null; clics: number; impresiones: number }
export type Veredicto = "mejoro" | "igual" | "empeoro" | "sin_datos";

/**
 * Puro. ¿Mejoró el posicionamiento de esas búsquedas? Subir 2 lugares o más (o ganar 30% de clics, al menos 5) es
 * mejorar; lo mismo para abajo es empeorar. La posición manda: si sube y pierde clics, es que bajó la demanda.
 */
export function veredictoSeo(antes: Foto | null, ahora: Foto | null): Veredicto {
  if (!antes || !ahora || antes.semana === ahora.semana || antes.posicion == null || ahora.posicion == null) return "sin_datos";
  const dPos = antes.posicion - ahora.posicion; // positivo = subió
  if (dPos >= 2) return "mejoro";
  if (dPos <= -2) return "empeoro";
  const dClics = ahora.clics - antes.clics;
  if (Math.abs(dClics) >= 5 && antes.clics > 0 && Math.abs(dClics) / antes.clics >= 0.3) return dClics > 0 ? "mejoro" : "empeoro";
  return "igual";
}

/** Días que se le dan a un hallazgo o acción de SEO antes de juzgarlo: Google tarda en reordenar. */
export const DIAS_PARA_MEDIR_SEO = 14;

/**
 * Mide cada entrada de SEO o web con palabras clave contra la semana en que se anotó: posición y clics de esas
 * búsquedas (promedio pesado por impresiones entre páginas). Una oportunidad que llega al podio (posición ≤ 3) queda
 * hecha. Corre una vez por día, después de la sincronización de Search Console.
 */
export async function medirSeo(db: Db, ahora = new Date()): Promise<{ medidas: number; alPodio: number }> {
  const filas = await db.select({ id: seoRegistro.id, clientId: seoRegistro.clientId, keywords: seoRegistro.keywords, clave: seoRegistro.clave, estado: seoRegistro.estado, createdAt: seoRegistro.createdAt, medicion: seoRegistro.medicion })
    .from(seoRegistro)
    .where(and(inArray(seoRegistro.area, ["seo", "web"]), sql`cardinality(${seoRegistro.keywords}) > 0`, notInArray(seoRegistro.estado, ["descartado"])))
    .limit(3000);
  let medidas = 0;
  let alPodio = 0;
  for (const f of filas) {
    const semanas = await db.select({
      semana: seoPosiciones.semana,
      posicion: sql<string | null>`sum(${seoPosiciones.posicion} * ${seoPosiciones.impresiones}) / nullif(sum(${seoPosiciones.impresiones}), 0)`,
      clics: sql<number>`coalesce(sum(${seoPosiciones.clics}), 0)::int`,
      impresiones: sql<number>`coalesce(sum(${seoPosiciones.impresiones}), 0)::int`,
    }).from(seoPosiciones)
      .where(and(eq(seoPosiciones.clientId, f.clientId), inArray(seoPosiciones.consulta, f.keywords)))
      .groupBy(seoPosiciones.semana).orderBy(seoPosiciones.semana);
    if (!semanas.length) continue;
    const fotos: Foto[] = semanas.map((s) => ({ semana: String(s.semana), posicion: s.posicion == null ? null : Math.round(Number(s.posicion) * 10) / 10, clics: s.clics, impresiones: s.impresiones }));
    const deCreacion = semanaDe(f.createdAt.toISOString().slice(0, 10));
    const antes = [...fotos].reverse().find((x) => x.semana <= deCreacion) ?? fotos[0];
    const ultima = fotos[fotos.length - 1];
    const madura = ahora.getTime() - f.createdAt.getTime() >= DIAS_PARA_MEDIR_SEO * 86_400_000;
    const medicion = { ...(f.medicion ?? {}), antes, ahora: ultima, veredicto: madura ? veredictoSeo(antes, ultima) : "sin_datos", serie: fotos.slice(-26), medidoAt: ahora.toISOString() };
    const podio = f.clave.startsWith("seo:oportunidad:") && f.estado === "pendiente" && ultima.posicion != null && ultima.posicion <= 3;
    await db.update(seoRegistro).set({
      medicion, updatedAt: ahora,
      ...(podio ? { estado: "hecho", resueltoAt: ahora } : {}),
    }).where(eq(seoRegistro.id, f.id));
    medidas += 1;
    if (podio) alPodio += 1;
  }
  return { medidas, alPodio };
}

/** Análisis SEO automático de cada cliente con web, cada 7 días; hasta `porVuelta` clientes por corrida. */
export async function analisisSemanal(db: Db, porVuelta = 12): Promise<number> {
  const r = await db.execute(sql`select c.id, c.website_url web from clients c
    where c.status = 'active' and coalesce(c.website_url, '') <> ''
      and not exists (select 1 from seo_registro s where s.client_id = c.id and s.fuente = 'analisis_seo' and s.updated_at > now() - interval '7 days')
    order by (select max(s.updated_at) from seo_registro s where s.client_id = c.id and s.fuente = 'analisis_seo') nulls first
    limit ${porVuelta}`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<{ id: string; web: string }>;
  const { analizarSeo } = await import("./seo.js");
  const { rendimientoWeb } = await import("./google-web.js");
  let n = 0;
  for (const c of filas) {
    try {
      const a = await analizarSeo(c.web);
      const w = await rendimientoWeb(db, c.id).catch(() => null);
      await guardarAnalisis(db, c.id, a, w?.searchConsole?.oportunidades ?? []);
      n += 1;
    } catch (e) {
      console.warn(`[seo-registro] análisis de ${c.web} falló:`, e instanceof Error ? e.message : e);
    }
  }
  return n;
}
