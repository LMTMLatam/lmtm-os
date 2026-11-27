// LMTM-OS: GEO — si las respuestas de IA nombran al cliente (plan 27/11, F4). Sin tope de gasto (Naza, 27/11).
//
// Una vez por semana por cliente: las mismas 6 preguntas que haría un cliente potencial («¿qué inmobiliaria me
// recomendás en Funes?») a cada motor de IA con búsqueda web, y se anota si nombra al cliente, en qué lugar, y a qué
// competidores nombra. Las preguntas se escriben la primera vez (leyendo la web del cliente) y después se reusan:
// si cambiaran cada semana no habría con qué comparar.
//
// Motores: ChatGPT (OpenAI, Responses API con web_search) y Gemini con Google Search (lo más parecido a AI
// Overviews). El que no tiene clave o cuota se saltea y queda anotado. Todo va a seo_registro, área «geo».

import type { Db } from "@paperclipai/db";
import { clients, competitors, seoRegistro } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";

const OPENAI_MODELO = () => process.env.LMTM_GEO_OPENAI_MODELO?.trim() || "gpt-5.4-mini";
const GEMINI_MODELO = () => process.env.LMTM_GEO_GEMINI_MODELO?.trim() || "gemini-flash-latest";
export const PREGUNTAS_POR_CLIENTE = 6;

export interface Respuesta { motor: "chatgpt" | "gemini"; texto: string; fuentes: string[] }

const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
const hostDe = (u: string | null | undefined) => { try { return u ? new URL(/^https?:/.test(u) ? u : `https://${u}`).hostname.replace(/^www\./, "") : ""; } catch { return ""; } };
// Palabras que no identifican a nadie: «inmobiliaria», «propiedades», «s.a.».
const GENERICAS = new Set(["inmobiliaria", "propiedades", "negocios", "inmobiliarios", "sa", "srl", "s", "a", "grupo", "hotel", "apart", "la", "el", "los", "las", "de", "del", "y"]);

/** Puro. Las formas en que una respuesta puede nombrar a una empresa: el nombre sin palabras genéricas y la raíz del dominio. */
export function variantesDeMarca(nombre: string, web?: string | null): string[] {
  const out = new Set<string>();
  const n = norm(nombre);
  if (n.length >= 4) out.add(n);
  const sinGenericas = n.split(" ").filter((w) => !GENERICAS.has(w)).join(" ");
  if (sinGenericas.length >= 4) out.add(sinGenericas);
  const raiz = hostDe(web).split(".")[0];
  if (raiz && raiz.length >= 4) out.add(norm(raiz));
  return [...out];
}

/**
 * Puro. Si la respuesta nombra a la marca y en qué lugar: el número de ítem de la lista (viñetas o números) donde
 * aparece por primera vez; si no está en una lista, 1 cuando la nombra. Una fuente con su dominio también cuenta.
 */
export function deteccion(texto: string, fuentes: string[], variantes: string[], host: string): { nombrado: boolean; posicion: number | null; citado: boolean } {
  const citado = !!host && fuentes.some((f) => hostDe(f) === host || f.toLowerCase().includes(host));
  const lineas = texto.split("\n");
  let item = 0;
  for (const l of lineas) {
    const esItem = /^\s*([-*•]|\d+[.)])\s+/.test(l);
    if (esItem) item += 1;
    const ln = ` ${norm(l)} `;
    if (variantes.some((v) => ln.includes(` ${v} `))) return { nombrado: true, posicion: esItem ? item : 1, citado };
  }
  return { nombrado: false, posicion: null, citado };
}

/** Puro. Mejoró si ahora lo nombra y antes no, o si subió de lugar; empeoró al revés. */
export function veredictoGeo(antes: { nombrado: boolean; posicion: number | null } | null, ahora: { nombrado: boolean; posicion: number | null } | null): "mejoro" | "igual" | "empeoro" | "sin_datos" {
  if (!antes || !ahora) return "sin_datos";
  if (ahora.nombrado !== antes.nombrado) return ahora.nombrado ? "mejoro" : "empeoro";
  if (ahora.nombrado && antes.posicion != null && ahora.posicion != null && ahora.posicion !== antes.posicion) return ahora.posicion < antes.posicion ? "mejoro" : "empeoro";
  return "igual";
}

async function chatgpt(pregunta: string): Promise<Respuesta | { error: string }> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (!key) return { error: "sin OPENAI_API_KEY" };
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model: OPENAI_MODELO(), input: pregunta, tools: [{ type: "web_search" }] }),
    signal: AbortSignal.timeout(90_000),
  });
  const j = (await r.json().catch(() => ({}))) as { error?: { message?: string }; output_text?: string; output?: Array<{ content?: Array<{ text?: string; annotations?: Array<{ url?: string }> }> }> };
  if (!r.ok || j.error) return { error: `OpenAI ${r.status}: ${j.error?.message?.slice(0, 160) ?? ""}` };
  const partes = (j.output ?? []).flatMap((x) => x.content ?? []);
  return { motor: "chatgpt", texto: j.output_text ?? partes.map((c) => c.text ?? "").join(""), fuentes: [...new Set(partes.flatMap((c) => c.annotations ?? []).map((a) => a.url ?? "").filter(Boolean))] };
}

async function gemini(pregunta: string): Promise<Respuesta | { error: string }> {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key) return { error: "sin GEMINI_API_KEY" };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODELO()}:generateContent?key=${key}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: pregunta }] }], tools: [{ google_search: {} }] }),
    signal: AbortSignal.timeout(90_000),
  });
  const j = (await r.json().catch(() => ({}))) as { error?: { message?: string }; candidates?: Array<{ content?: { parts?: Array<{ text?: string }> }; groundingMetadata?: { groundingChunks?: Array<{ web?: { uri?: string; title?: string } }> } }> };
  if (!r.ok || j.error) return { error: `Gemini ${r.status}: ${j.error?.message?.slice(0, 160) ?? ""}` };
  const c = j.candidates?.[0];
  // Las fuentes de Gemini vienen como redirecciones de Google; el título suele ser el dominio.
  return { motor: "gemini", texto: (c?.content?.parts ?? []).map((p) => p.text ?? "").join(""), fuentes: (c?.groundingMetadata?.groundingChunks ?? []).map((g) => g.web?.title ?? g.web?.uri ?? "").filter(Boolean) };
}

/** La primera vez: ChatGPT lee la web del cliente y escribe las preguntas de un cliente potencial, sin la marca. */
async function escribirPreguntas(nombre: string, web: string, rubro: string | null, zona: string | null): Promise<string[]> {
  const r = await chatgpt(`Leé la web ${web} (empresa «${nombre}»${rubro ? `, rubro ${rubro}` : ""}${zona ? `, zona ${zona}` : ""}).
Escribí ${PREGUNTAS_POR_CLIENTE} preguntas distintas que una persona que todavía NO conoce a esta empresa le haría a un asistente de IA cuando busca lo que esta empresa vende, en su zona: recomendaciones, dónde comprar o contratar, cuál es mejor, precios, opciones. En castellano rioplatense, como las escribe la gente. Cada pregunta tiene que entenderse sola (con la ciudad o zona escrita, nunca «esa zona»). NO nombres a la empresa ni su marca. Devolvé SOLO un JSON: {"preguntas": ["...", "..."]}`);
  if ("error" in r) throw new Error(r.error);
  const m = r.texto.match(/\{[\s\S]*\}/);
  const j = m ? (JSON.parse(m[0]) as { preguntas?: unknown }) : {};
  return (Array.isArray(j.preguntas) ? j.preguntas : []).filter((p): p is string => typeof p === "string" && p.length > 10).slice(0, PREGUNTAS_POR_CLIENTE);
}

const slug = (s: string) => norm(s).replace(/ /g, "-").slice(0, 80);

/** Mide un cliente: sus preguntas (las de siempre o, la primera vez, nuevas) en cada motor. */
export async function medirCliente(db: Db, clientId: string, companyId: string, ahora = new Date()): Promise<{ preguntas: number; respuestas: number; errores: string[] }> {
  const [c] = await db.select({ name: clients.name, web: clients.websiteUrl, industry: clients.industry, metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId));
  if (!c?.web) return { preguntas: 0, respuestas: 0, errores: ["sin web"] };
  const host = hostDe(c.web);
  const variantes = variantesDeMarca(c.name, c.web);
  const comps = (await db.select({ name: competitors.name, web: competitors.website }).from(competitors).where(eq(competitors.clientId, clientId)))
    .map((x) => ({ nombre: x.name.trim(), variantes: variantesDeMarca(x.name, x.web) }));
  const previas = await db.select({ pregunta: sql<string>`${seoRegistro.datos}->>'pregunta'` }).from(seoRegistro)
    .where(and(eq(seoRegistro.clientId, clientId), eq(seoRegistro.area, "geo")));
  let preguntas = [...new Set(previas.map((p) => p.pregunta).filter(Boolean))];
  if (!preguntas.length) {
    const zona = typeof (c.metadata as Record<string, unknown> | null)?.location === "string" ? String((c.metadata as Record<string, unknown>).location) : null;
    preguntas = await escribirPreguntas(c.name.trim(), c.web, c.industry, zona);
  }
  const errores: string[] = [];
  let respuestas = 0;
  for (const pregunta of preguntas) {
    for (const motor of [chatgpt, gemini]) {
      const r = await motor(pregunta).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
      if ("error" in r) { errores.push(r.error); continue; }
      const d = deteccion(r.texto, r.fuentes, variantes, host);
      const nombra = comps.filter((x) => x.variantes.length && deteccion(r.texto, [], x.variantes, "").nombrado).map((x) => x.nombre);
      const foto = { dia: ahora.toISOString().slice(0, 10), nombrado: d.nombrado, posicion: d.posicion, citado: d.citado, competidores: nombra, fuentes: r.fuentes.slice(0, 8), extracto: r.texto.slice(0, 1200) };
      const motorTxt = r.motor === "chatgpt" ? "ChatGPT" : "Gemini";
      const titulo = `«${pregunta}» en ${motorTxt}: ${d.nombrado ? `te nombra${d.posicion ? ` en el lugar ${d.posicion}` : ""}` : "no te nombra"}`;
      const porque = d.nombrado
        ? `${motorTxt} nombra a ${c.name.trim()}${d.citado ? " y cita su web" : ""}.${nombra.length ? ` También nombra a: ${nombra.join(", ")}.` : ""}`
        : `${motorTxt} contesta esta pregunta sin nombrar a ${c.name.trim()}.${nombra.length ? ` Nombra a la competencia: ${nombra.join(", ")}.` : ""} Para aparecer: contenido en la web que responda esta pregunta, y presencia en las fuentes que cita (${[...new Set(r.fuentes.map(hostDe).filter(Boolean))].slice(0, 3).join(", ") || "sin fuentes"}).`;
      const clave = `geo:${r.motor}:${slug(pregunta)}`;
      const [previa] = await db.select({ datos: seoRegistro.datos }).from(seoRegistro).where(and(eq(seoRegistro.clientId, clientId), eq(seoRegistro.clave, clave)));
      const inicial = (previa?.datos?.inicial as typeof foto | undefined) ?? foto;
      const historia = [...(((previa?.datos?.historia as unknown[]) ?? []) as Array<{ dia: string; nombrado: boolean; posicion: number | null }>), { dia: foto.dia, nombrado: foto.nombrado, posicion: foto.posicion }].slice(-26);
      const veredicto = historia.length > 1 ? veredictoGeo(inicial, foto) : "sin_datos";
      const datos = { pregunta, motor: r.motor, inicial, ultimo: foto, historia };
      const valores = { titulo, porque, keywords: [pregunta], estado: d.nombrado ? "hecho" : "pendiente", datos, medicion: { veredicto, antes: { nombrado: inicial.nombrado, posicion: inicial.posicion }, ahora: { nombrado: foto.nombrado, posicion: foto.posicion } }, updatedAt: ahora };
      await db.insert(seoRegistro).values({ companyId, clientId, area: "geo", tipo: "hallazgo", clave, fuente: "geo", url: c.web, gravedad: d.nombrado ? "baja" : "media", ...valores })
        .onConflictDoUpdate({ target: [seoRegistro.clientId, seoRegistro.clave], set: valores });
      respuestas += 1;
    }
  }
  return { preguntas: preguntas.length, respuestas, errores: [...new Set(errores)] };
}

/** Hasta `porVuelta` clientes activos con web a los que no se midió en 7 días. */
export async function geoSemanal(db: Db, porVuelta = 10): Promise<{ clientes: number; respuestas: number; errores: string[] }> {
  const r = await db.execute(sql`select c.id from clients c
    where c.status = 'active' and coalesce(c.website_url, '') <> ''
      and not exists (select 1 from seo_registro s where s.client_id = c.id and s.area = 'geo' and s.updated_at > now() - interval '7 days')
    order by (select max(s.updated_at) from seo_registro s where s.client_id = c.id and s.area = 'geo') nulls first limit ${porVuelta}`);
  const ids = ((Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<{ id: string }>).map((x) => x.id);
  const { empresaDelCliente } = await import("../decisiones/empresa.js");
  const out = { clientes: 0, respuestas: 0, errores: [] as string[] };
  for (const id of ids) {
    const companyId = await empresaDelCliente(db, id);
    if (!companyId) continue;
    const m = await medirCliente(db, id, companyId).catch((e) => ({ preguntas: 0, respuestas: 0, errores: [e instanceof Error ? e.message : String(e)] }));
    out.clientes += 1;
    out.respuestas += m.respuestas;
    out.errores.push(...m.errores);
  }
  out.errores = [...new Set(out.errores)];
  return out;
}
