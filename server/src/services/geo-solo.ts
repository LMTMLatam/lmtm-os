// LMTM-OS: lo técnico de GEO, solo, cada semana (10/12, pedido de Naza: «que el agente de SEO haga solo lo nuevo de
// GEO todas las semanas; apagado hasta probarlo con 2 clientes»). APAGADO salvo LMTM_GEO_SOLO=1; a pedido funciona
// siempre (POST /api/seo/geo/solo), que es como se prueba.
//
// geo.ts mide si ChatGPT y Gemini nombran al cliente; esto mira por qué no: si los buscadores de ChatGPT, Perplexity y
// Claude pueden leer la web (robots.txt y firewall: un 403 de Cloudflare a OAI-SearchBot deja a la web fuera de ChatGPT
// aunque robots.txt la permita), si hay schema de negocio, si hay texto que se pueda citar y si hay llms.txt (Google lo
// ignora, según su guía de 2026: pesa poco y se dice así). Lo anota en la bitácora (área geo, fuente geo_solo) y lo
// que ya no aparece en la pasada siguiente se cierra solo (verificación por efecto). Solo lectura: no toca la web.
// No prende el llms.txt de All in One SEO (sitemap.llms.enable): pesa poco y es una opción de un plugin del cliente;
// si se quiere, va aparte, con su verificación.

import type { Db } from "@paperclipai/db";
import { agentActions, seoRegistro } from "@paperclipai/db";
import { and, eq, notInArray, sql } from "drizzle-orm";
import type { ProblemaSeo } from "./seo.js";

const NAV = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36";
/** Los buscadores que deciden si una IA puede citar la web (no los de entrenamiento: GPTBot, ClaudeBot, CCBot). */
export const BOTS_IA = [
  { bot: "OAI-SearchBot", motor: "ChatGPT", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot" },
  { bot: "PerplexityBot", motor: "Perplexity", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)" },
  { bot: "Claude-SearchBot", motor: "Claude", ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)" },
] as const;
const NEGOCIO = /Organization|Corporation|LocalBusiness|Hotel|Lodging|Resort|RealEstateAgent|Store|AutoRepair|AutoParts|HomeAndConstruction|ProfessionalService|Restaurant|Contractor|MedicalBusiness|HealthAndBeauty|EntertainmentBusiness|AutomotiveBusiness|FinancialService|EmploymentAgency|LegalService|Dealer/;

export interface RevisionGeo {
  url: string;
  bots: Array<{ bot: string; motor: string; robots: boolean; status: number }>;
  llms: boolean;
  schema: string[];
  palabras: number;
  preguntas: number;
}

/** Puro. ¿robots.txt le prohíbe "/" a ese agente? Manda su grupo propio si existe; si no, el de "*". */
export function bloqueaRaiz(robots: string, agente: string): boolean {
  const grupos: Array<{ agentes: string[]; reglas: Array<[string, string]> }> = [];
  let g: (typeof grupos)[number] | null = null;
  let enReglas = false;
  for (const crudo of robots.split(/\r?\n/)) {
    const m = crudo.replace(/#.*/, "").trim().match(/^([A-Za-z-]+)\s*:\s*(.*)$/);
    if (!m) continue;
    const clave = m[1]!.toLowerCase(), valor = m[2]!.trim();
    if (clave === "user-agent") {
      if (!g || enReglas) { g = { agentes: [], reglas: [] }; grupos.push(g); enReglas = false; }
      g.agentes.push(valor.toLowerCase());
    } else if (g && (clave === "disallow" || clave === "allow")) { enReglas = true; g.reglas.push([clave, valor]); }
  }
  const a = agente.toLowerCase();
  const propios = grupos.filter((x) => x.agentes.some((y) => y !== "*" && a.includes(y)));
  const reglas = (propios.length ? propios : grupos.filter((x) => x.agentes.includes("*"))).flatMap((x) => x.reglas);
  return reglas.some(([k, v]) => k === "disallow" && v === "/") && !reglas.some(([k, v]) => k === "allow" && v === "/");
}

/** Puro. Lo que le falta a la web para que una IA la lea y la cite, de lo que más pesa a lo que menos. */
export function problemasGeo(r: RevisionGeo): ProblemaSeo[] {
  const p: ProblemaSeo[] = [];
  for (const b of r.bots) {
    if (!b.robots) p.push({ gravedad: "alta", que: `${b.motor} no puede leer la web`, detalle: `robots.txt le prohíbe la entrada a ${b.bot}, el buscador de ${b.motor}: no la puede citar.` });
    else if (b.status === 403 || b.status === 401 || b.status === 429 || b.status === 0) p.push({ gravedad: "alta", que: `${b.motor} no puede leer la web`, detalle: `El servidor o el firewall le responde ${b.status || "sin respuesta"} a ${b.bot}, el buscador de ${b.motor}: no la puede citar. Se arregla en el firewall (en Cloudflare, «Bloquear bots de IA»).` });
  }
  if (!r.schema.some((t) => NEGOCIO.test(t))) p.push({ gravedad: "media", que: "Sin schema de negocio", detalle: "Sin Organization ni LocalBusiness en los datos estructurados, las IA no conectan la web con la empresa (nombre, dirección, teléfono, redes)." });
  if (r.palabras < 300) p.push({ gravedad: "media", que: "Poco texto para citar", detalle: `${r.palabras} palabras en la home sin ejecutar JavaScript, que es como la leen los buscadores de ChatGPT y Perplexity.` });
  if (!r.preguntas && !r.schema.includes("FAQPage")) p.push({ gravedad: "baja", que: "Sin preguntas frecuentes", detalle: "Las IA citan respuestas cortas a preguntas concretas (precio, zona, plazos). Es contenido visible: lo decide una persona." });
  if (!r.llms) p.push({ gravedad: "baja", que: "Sin llms.txt", detalle: "Lo leen algunas IA; Google lo ignora (su guía de 2026). Pesa poco." });
  return p;
}

async function traer(url: string, ua = NAV): Promise<{ status: number; url: string; texto: string }> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": ua, "Accept-Language": "es-AR,es;q=0.9" }, redirect: "follow", signal: AbortSignal.timeout(20_000) });
    return { status: r.status, url: r.url || url, texto: await r.text() };
  } catch {
    return { status: 0, url, texto: "" };
  }
}

/** Lee la home como una persona y como cada buscador de IA, más robots.txt y llms.txt. */
export async function revisarGeo(web: string): Promise<RevisionGeo> {
  const home = await traer(/^https?:\/\//i.test(web) ? web : `https://${web}`);
  if (!home.status) throw new Error(`${web} no responde.`);
  const u = new URL(home.url);
  const [robots, llms] = await Promise.all([traer(`${u.origin}/robots.txt`), traer(`${u.origin}/llms.txt`)]);
  const robotsTxt = robots.status === 200 && !/<html/i.test(robots.texto) ? robots.texto : "";
  const bots: RevisionGeo["bots"] = [];
  for (const b of BOTS_IA) bots.push({ bot: b.bot, motor: b.motor, robots: !robotsTxt || !bloqueaRaiz(robotsTxt, b.bot), status: (await traer(home.url, b.ua)).status });
  const { analizarHtml } = await import("./seo.js");
  const a = analizarHtml(home.texto, home.url);
  return {
    url: home.url, bots, schema: a.datosEstructurados, palabras: a.palabras,
    llms: llms.status === 200 && !/<html/i.test(llms.texto) && llms.texto.trim().length > 20,
    preguntas: (home.texto.match(/<h[2-4][^>]*>[^<]*\?\s*</gi) ?? []).length,
  };
}

const slug = (s: string) => s.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);

/** Revisa la web de un cliente y lo deja en la bitácora; lo que ya no aparece se cierra como hecho. */
export async function geoSoloCliente(db: Db, clientId: string, ahora = new Date()): Promise<{ web: string; problemas: ProblemaSeo[]; resueltos: number } | { error: string }> {
  const r0 = await db.execute(sql`select website_url web from clients where id = ${clientId}`);
  const web = String(((Array.isArray(r0) ? r0 : ((r0 as { rows?: unknown[] }).rows ?? [])) as Array<{ web?: string }>)[0]?.web ?? "");
  if (!web) return { error: "El cliente no tiene web cargada." };
  const { empresaDelCliente } = await import("../decisiones/empresa.js");
  const companyId = await empresaDelCliente(db, clientId);
  if (!companyId) return { error: "Cliente sin empresa." };
  const r = await revisarGeo(web);
  const problemas = problemasGeo(r);
  const host = new URL(r.url).hostname.replace(/^www\./, "");
  const claves: string[] = [];
  for (const p of problemas) {
    const clave = `geo:${host}:${slug(p.que)}`;
    claves.push(clave);
    await db.insert(seoRegistro).values({
      companyId, clientId, area: "geo", tipo: "hallazgo", clave, titulo: p.que, porque: p.detalle, gravedad: p.gravedad,
      url: r.url, fuente: "geo_solo", datos: { visto: ahora.toISOString(), bots: r.bots, palabras: r.palabras },
    }).onConflictDoUpdate({
      target: [seoRegistro.clientId, seoRegistro.clave],
      set: { porque: p.detalle, gravedad: p.gravedad, estado: sql`case when ${seoRegistro.estado} = 'descartado' then 'descartado' else 'pendiente' end`, resueltoAt: null, updatedAt: ahora },
    });
  }
  const resueltos = await db.update(seoRegistro)
    .set({ estado: "hecho", resueltoAt: ahora, updatedAt: ahora, medicion: sql`coalesce(${seoRegistro.medicion}, '{}'::jsonb) || ${JSON.stringify({ resuelto: "ya no aparece en la revisión de GEO", dia: ahora.toISOString().slice(0, 10) })}::jsonb` })
    .where(and(
      eq(seoRegistro.clientId, clientId), eq(seoRegistro.fuente, "geo_solo"), eq(seoRegistro.estado, "pendiente"),
      sql`${seoRegistro.clave} like ${`geo:${host}:%`}`,
      ...(claves.length ? [notInArray(seoRegistro.clave, claves)] : []),
    ))
    .returning({ id: seoRegistro.id });
  // Marca de la pasada (no va a la bitácora): una web sin problemas no deja filas y si no se volvería a revisar cada día.
  await db.insert(agentActions).values({ clientId, agentId: null, kind: "geo_solo", entityType: "web", entityId: r.url, detail: { problemas: problemas.map((p) => p.que), resueltos: resueltos.length } }).catch(() => {});
  return { web: r.url, problemas, resueltos: resueltos.length };
}

/** La vuelta diaria: hasta 10 clientes con web, cada uno cada 7 días. Apagada salvo LMTM_GEO_SOLO=1. */
export async function geoSolo(db: Db): Promise<{ clientes: number; problemas: number; errores: string[] } | null> {
  if (process.env.LMTM_GEO_SOLO?.trim() !== "1") return null;
  const r = await db.execute(sql`select c.id from clients c
    where c.status = 'active' and coalesce(c.website_url, '') <> ''
      and not exists (select 1 from agent_actions a where a.client_id = c.id and a.kind = 'geo_solo' and a.created_at > now() - interval '7 days')
    order by c.name limit 10`);
  const ids = ((Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Array<{ id: string }>).map((x) => x.id);
  const out = { clientes: 0, problemas: 0, errores: [] as string[] };
  for (const id of ids) {
    const g = await geoSoloCliente(db, id).catch((e) => ({ error: e instanceof Error ? e.message : String(e) }));
    if ("error" in g) { out.errores.push(g.error); continue; }
    out.clientes += 1;
    out.problemas += g.problemas.length;
  }
  return out;
}
