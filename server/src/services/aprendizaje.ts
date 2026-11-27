// LMTM-OS: los agentes aprenden de lo que salió bien y mal (plan 27/11, F5).
//
// Pedido de Naza: «lo más importante del sistema es que los agentes se especialicen con el tiempo, con datos para
// comparar, REM para la competencia; que aprendan de lo que sale bien y lo que sale mal y vayan mejorando».
//
// Ya se medía cada acción por separado (action-outcomes: pauta y Google Ads; seo-registro: SEO) y el resultado quedaba
// en la memoria de ESE cliente. Nadie juntaba «cuántas veces este tipo de acción, en este rubro, salió bien», que es lo
// que hace a alguien especialista. Acá:
//  - historial(): todas las acciones medidas, por tipo, rubro y agente;
//  - resumir() / textoAprendizaje(): lo que lee el agente antes de decidir (lmtmAprendizaje y, de yapa, en la
//    auditoría de keywords y en el análisis SEO);
//  - escribirLecciones(): cada día, las reglas con evidencia pasan a lecciones del equipo (scope «resultado»), y las
//    que dejaron de cumplirse desaparecen (se reescribe entero);
//  - confianza(): el agente que viene errando un tipo de acción tiene un tope más chico para hacerlo solo.

import type { Db } from "@paperclipai/db";
import { companies, learnings } from "@paperclipai/db";
import { eq, sql } from "drizzle-orm";

export type V = "mejoro" | "igual" | "empeoro";
export interface Medida { tipo: string; rubro: string; agentId: string | null; v: V; que: string; fecha: string; clientId: string }
export interface Grupo { tipo: string; rubro: string; n: number; mejoro: number; igual: number; empeoro: number; bien: string[]; mal: string[] }

/** Cómo se dice cada tipo de acción. Las pausas quedan por la historia: desde el 27/11 no se hacen. */
export const TIPO_LABEL: Record<string, string> = {
  set_budget: "cambios de presupuesto",
  shift_budget: "mover presupuesto",
  add_keywords: "sumar palabras clave que ya convertían",
  add_negative_keywords: "agregar negativas",
  pause_ad_entity: "pausas de campañas o conjuntos (ya no se hacen)",
  pause_keywords: "pausas de palabras clave (ya no se hacen)",
  seo_oportunidad: "búsquedas en posición 4 a 20 trabajadas",
  seo_analisis_seo: "problemas técnicos de SEO",
  seo_agente: "hallazgos y acciones de SEO de los agentes",
  seo_geo: "presencia en respuestas de IA (GEO)",
};
/** Qué tipos entran en cada área, para filtrar lo que lee el agente. */
export const TIPOS_DE_AREA: Record<string, ((t: string) => boolean) | undefined> = {
  pauta: (t) => t === "set_budget" || t === "shift_budget" || t === "pause_ad_entity",
  google_ads: (t) => t === "add_keywords" || t === "add_negative_keywords" || t === "pause_keywords",
  seo: (t) => t.startsWith("seo_"),
};
const label = (t: string) => TIPO_LABEL[t] ?? t.replace(/_/g, " ");

/** Las acciones medidas de los últimos `dias` días. */
export async function historial(db: Db, dias = 180): Promise<Medida[]> {
  const r = await db.execute(sql`
    select aa.kind tipo, coalesce(nullif(lower(c.industry), ''), 'sin-rubro') rubro, aa.agent_id,
      case aa.outcome->>'verdict' when 'improved' then 'mejoro' when 'neutral' then 'igual' else 'empeoro' end v,
      coalesce(aa.detail->>'name', aa.detail->>'nombre', aa.entity_id, aa.kind) que, aa.created_at fecha, aa.client_id
    from agent_actions aa join clients c on c.id = aa.client_id
    where aa.outcome->>'verdict' in ('improved', 'neutral', 'worse') and aa.created_at > now() - make_interval(days => ${dias})
    union all
    select 'seo_' || case when r.clave like 'seo:oportunidad:%' then 'oportunidad' else r.fuente end, coalesce(nullif(lower(c.industry), ''), 'sin-rubro'), r.agent_id,
      r.medicion->>'veredicto', r.titulo, r.created_at, r.client_id
    from seo_registro r join clients c on c.id = r.client_id
    -- Las de fuente «accion» son copias de agent_actions: ya están arriba.
    where r.fuente <> 'accion' and r.medicion->>'veredicto' in ('mejoro', 'igual', 'empeoro') and r.created_at > now() - make_interval(days => ${dias})`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
  return filas.map((f) => ({
    tipo: String(f.tipo), rubro: String(f.rubro), agentId: (f.agent_id as string | null) ?? null, v: f.v as V,
    que: String(f.que ?? "").slice(0, 120), fecha: new Date(String(f.fecha)).toISOString().slice(0, 10), clientId: String(f.client_id),
  }));
}

/** Puro. Agrupa por tipo y rubro, con dos ejemplos de lo que salió bien y dos de lo que salió mal (los más nuevos). */
export function resumir(medidas: Medida[]): Grupo[] {
  const por = new Map<string, Grupo>();
  for (const m of [...medidas].sort((a, b) => b.fecha.localeCompare(a.fecha))) {
    const k = `${m.tipo}|${m.rubro}`;
    const g = por.get(k) ?? { tipo: m.tipo, rubro: m.rubro, n: 0, mejoro: 0, igual: 0, empeoro: 0, bien: [], mal: [] };
    g.n += 1;
    g[m.v] += 1;
    if (m.v === "mejoro" && g.bien.length < 2) g.bien.push(m.que);
    if (m.v === "empeoro" && g.mal.length < 2) g.mal.push(m.que);
    por.set(k, g);
  }
  return [...por.values()].sort((a, b) => b.n - a.n);
}

const pct = (a: number, n: number) => `${Math.round((a / n) * 100)}%`;

/** Puro. Una línea por grupo, para que el agente la lea antes de decidir. */
export function lineaDeGrupo(g: Grupo): string {
  const ej = [g.bien.length ? `salió bien: ${g.bien.map((x) => `«${x}»`).join(", ")}` : "", g.mal.length ? `salió mal: ${g.mal.map((x) => `«${x}»`).join(", ")}` : ""].filter(Boolean).join("; ");
  return `${label(g.tipo)} en ${g.rubro}: ${g.n} medidas, ${g.mejoro} mejoraron (${pct(g.mejoro, g.n)}), ${g.igual} igual, ${g.empeoro} empeoraron${ej ? ` (${ej})` : ""}`;
}

/** Mínimo de casos para afirmar algo: con menos es anécdota. */
export const MIN_CASOS = 5;

/** Puro. Las reglas con evidencia: un tipo de acción que en un rubro mejora casi siempre, o que empeora seguido. */
export function reglas(grupos: Grupo[]): Array<{ rubro: string; tipo: string; texto: string; confianza: number }> {
  const out = [];
  for (const g of grupos) {
    // Desde el 27/11 no se pausa: una lección sobre pausas recomendaría algo prohibido (queda en el historial como dato).
    if (g.n < MIN_CASOS || g.tipo.startsWith("pause")) continue;
    const tasaBien = g.mejoro / g.n;
    const tasaMal = g.empeoro / g.n;
    const confianza = Math.min(0.95, 0.5 + g.n / 40);
    if (tasaBien >= 0.6) out.push({ rubro: g.rubro, tipo: g.tipo, confianza, texto: `En ${g.rubro}, ${label(g.tipo)} RINDE: mejoró ${g.mejoro} de ${g.n} veces (${pct(g.mejoro, g.n)}). Seguí haciéndolo cuando los números lo sostengan.` });
    else if (tasaMal >= 0.4) out.push({ rubro: g.rubro, tipo: g.tipo, confianza, texto: `En ${g.rubro}, ${label(g.tipo)} VIENE SALIENDO MAL: empeoró ${g.empeoro} de ${g.n} veces (${pct(g.empeoro, g.n)})${g.mal.length ? `, por ejemplo ${g.mal.map((x) => `«${x}»`).join(", ")}` : ""}. Antes de repetirlo, buscá qué tienen distinto los casos que salieron bien.` });
  }
  return out;
}

/**
 * Lo que lee un agente antes de decidir sobre un cliente: el rubro del cliente primero, después lo suyo propio, y lo
 * que se sabe de otros rubros si en el del cliente todavía no hay casos. `tipos` filtra (ej. solo SEO).
 */
export async function textoAprendizaje(db: Db, opts: { clientId?: string; agentId?: string | null; tipos?: (t: string) => boolean; max?: number } = {}): Promise<string> {
  const todas = (await historial(db)).filter((m) => !opts.tipos || opts.tipos(m.tipo));
  if (!todas.length) return "Todavía no hay acciones medidas de este tipo: no hay historial para comparar.";
  let rubro: string | null = null;
  if (opts.clientId) {
    const r = await db.execute(sql`select coalesce(nullif(lower(industry), ''), 'sin-rubro') rubro from clients where id = ${opts.clientId}::uuid`);
    const f = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<{ rubro: string }>;
    rubro = f[0]?.rubro ?? null;
  }
  const max = opts.max ?? 8;
  const lineas: string[] = [];
  const delRubro = rubro ? resumir(todas.filter((m) => m.rubro === rubro)) : [];
  if (delRubro.length) lineas.push(`EN ${rubro!.toUpperCase()} (el rubro de este cliente):`, ...delRubro.slice(0, max).map((g) => `- ${lineaDeGrupo(g)}`));
  if (opts.agentId) {
    const mias = resumir(todas.filter((m) => m.agentId === opts.agentId).map((m) => ({ ...m, rubro: "todos tus clientes" })));
    if (mias.length) lineas.push("LO TUYO (lo que hiciste vos y cómo salió):", ...mias.slice(0, max).map((g) => `- ${lineaDeGrupo(g)}`));
  }
  if (delRubro.length < 2) {
    const otros = resumir(todas.filter((m) => m.rubro !== rubro)).filter((g) => g.n >= MIN_CASOS).slice(0, 4);
    if (otros.length) lineas.push("EN OTROS RUBROS (para comparar):", ...otros.map((g) => `- ${lineaDeGrupo(g)}`));
  }
  return lineas.length ? lineas.join("\n") : "Todavía no hay acciones medidas en este rubro.";
}

/** Reescribe las lecciones de resultados (scope «resultado»): las que ya no se cumplen desaparecen. */
export async function escribirLecciones(db: Db): Promise<number> {
  const rs = reglas(resumir(await historial(db)));
  // Una sola empresa en la instancia (LMTM); con más de una no se sabe a cuál van y no se escribe.
  const empresas = await db.select({ id: companies.id }).from(companies).limit(2);
  if (empresas.length !== 1) return 0;
  const companyId = empresas[0].id;
  await db.transaction(async (tx) => {
    await tx.delete(learnings).where(eq(learnings.scope, "resultado"));
    for (const r of rs) {
      await tx.insert(learnings).values({
        companyId, scope: "resultado", scopeKey: r.rubro, pattern: r.texto, evidence: { tipo: r.tipo }, metricImpact: r.tipo, confidence: r.confianza.toFixed(3),
      }).onConflictDoNothing();
    }
  });
  return rs.length;
}

/** Mínimo de acciones medidas de un agente para bajarle el tope. */
export const MIN_PARA_CONFIANZA = 8;

/**
 * Puro. Factor del tope de lo que un agente hace solo en un tipo de acción, según cómo le viene saliendo. Solo BAJA
 * (el tope de Naza, $20.000 por día, no se pasa nunca): con 8 o más medidas y menos del 30% de mejoras, la mitad.
 */
export function factorConfianza(medidas: Array<{ v: V }>): number {
  if (medidas.length < MIN_PARA_CONFIANZA) return 1;
  const tasa = medidas.filter((m) => m.v === "mejoro").length / medidas.length;
  return tasa < 0.3 ? 0.5 : 1;
}

/** El factor de un agente para los cambios de presupuesto (set_budget y shift_budget), con 90 días. */
export async function confianzaPresupuesto(db: Db, agentId: string | null): Promise<number> {
  if (!agentId) return 1;
  const ms = (await historial(db, 90)).filter((m) => m.agentId === agentId && (m.tipo === "set_budget" || m.tipo === "shift_budget"));
  return factorConfianza(ms);
}

/** REM: los sitios de la competencia del cliente, cuándo se leyeron y si cambiaron desde la lectura anterior. */
export async function movimientosCompetencia(db: Db, clientId: string) {
  const { sitiosDeCliente } = await import("./radiografia.js");
  const hosts = [...(await sitiosDeCliente(db, clientId)).keys()];
  if (!hosts.length) return [];
  const r = await db.execute(sql`select host, estado, revisado_at, resumen, (anterior is not null and actual is distinct from anterior) cambio
    from radiografias where host in (${sql.join(hosts.map((h) => sql`${h}`), sql`, `)}) order by revisado_at desc`);
  const filas = (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<Record<string, unknown>>;
  return filas.map((f) => ({ host: String(f.host), estado: String(f.estado), revisado: f.revisado_at, cambioDesdeLaAnterior: Boolean(f.cambio), resumen: f.resumen }));
}
