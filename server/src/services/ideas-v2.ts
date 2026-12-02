// Ideas que el equipo pueda publicar tal cual (02/12/2026). Lo que el equipo le critica a las ideas del agente,
// medido en sus devoluciones de Super Redes: se repiten, proponen reels cuando el cliente publica placas, traen datos
// que no son del cliente y un «copy» que no se puede pegar en la planilla. Esto NO corre solo: se prende por cliente
// con LMTM_IDEAS_V2 (apagado si falta), y se prueba en seco desde POST /ops/ideas-v2/prueba.
import { and, eq, gte, lt } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, contentIdeas } from "@paperclipai/db";

const DIA = 86_400_000;

/** Puro. LMTM_IDEAS_V2: vacío u «off» = nadie; «todos» = todos; o una lista de slugs separados por coma. */
export function ideasV2Para(slug: string, env: string | undefined = process.env.LMTM_IDEAS_V2): boolean {
  const v = (env ?? "").trim().toLowerCase();
  if (!v || v === "off") return false;
  return v === "todos" || v.split(",").map((s) => s.trim()).includes(slug.toLowerCase());
}

const VACIAS = new Set("a al algo ante como con cual cuando de del desde donde el ella en entre es esa ese eso esta este esto la las lo los mas me mi mis no nos o para pero por que se si sin sobre su sus te tu tus un una uno unos y ya pov vs".split(" "));

/** Puro. Las palabras con contenido de un título, sin acentos, signos ni palabras vacías. */
export function palabrasClave(t: string): Set<string> {
  return new Set(t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9ñ ]+/g, " ").split(/\s+/)
    .map((p) => (p.length > 4 && p.endsWith("s") ? p.slice(0, -1) : p)).filter((p) => p.length > 2 && !VACIAS.has(p)));
}

/** Puro. Cuánto se pisan dos títulos, de 0 a 1 (palabras en común sobre el más corto). */
export function parecido(a: string, b: string): number {
  const A = palabrasClave(a);
  const B = palabrasClave(b);
  if (A.size < 2 || B.size < 2) return 0;
  let comunes = 0;
  for (const p of A) if (B.has(p)) comunes++;
  return comunes / Math.min(A.size, B.size);
}

/** Puro. El título anterior que esta idea repite, o null. 0,6 = comparten más de la mitad de las palabras con contenido. */
export function repetidaDe(titulo: string, previos: string[], umbral = 0.6): string | null {
  return previos.find((p) => parecido(titulo, p) >= umbral) ?? null;
}

export type Familia = "placa" | "carrusel" | "video";

/** Puro. La familia de un «Tipo de Contenido»: lo que hay que producir. */
export function familiaDeFormato(f: string | null | undefined): Familia | null {
  const s = (f ?? "").toLowerCase();
  if (/carrusel|tips|gu[ií]a/.test(s)) return "carrusel";
  if (/reel|clip|video|vivo/.test(s)) return "video";
  if (/post|imagen|story|placa|foto/.test(s)) return "placa";
  return null;
}

const NOMBRE: Record<Familia, string> = { placa: "Post", carrusel: "Carrusel", video: "Clip corto" };
export const formatoDe = (f: Familia) => NOMBRE[f];

/**
 * Puro. El formato que le toca a la próxima idea para que las del agente se repartan como lo que el cliente publica.
 * Devuelve el más atrasado; null si el cliente no tiene suficiente publicado para saber su mezcla.
 */
export function formatoQueToca(equipo: Record<Familia, number>, agente: Record<Familia, number>): Familia | null {
  const total = equipo.placa + equipo.carrusel + equipo.video;
  if (total < 8) return null;
  const hechas = agente.placa + agente.carrusel + agente.video;
  const familias: Familia[] = ["placa", "carrusel", "video"];
  // Lo que debería llevar hecho de cada una menos lo que lleva: gana la que más le falta.
  return familias.map((f) => ({ f, falta: (equipo[f] / total) * (hechas + 1) - agente[f] })).sort((a, b) => b.falta - a.falta)[0]!.f;
}

/** Puro. Cuántas ideas sin revisar aguanta un cliente: lo que publica en dos semanas, entre 4 y 12. */
export function topeDePendientes(posteos30Dias: number): number {
  return Math.max(4, Math.min(12, Math.round(posteos30Dias / 2)));
}

/** De dónde viene una idea de esta versión en content_ideas: separa lo nuevo de lo viejo para frenar y para comparar. */
export const FUENTE_V2 = "ai-daily-v2";

/**
 * Puro. Cuántas ideas de ESTA versión esperan que el equipo las mire. Las anteriores no cuentan: al 02/12 había unas 12 por
 * cliente sin revisar de los últimos 30 días y, contándolas, casi ninguno habría recibido una idea nueva.
 */
export function sinRevisar(ideas: Array<{ source: string | null; aprobacion: string | null; puntaje: number | null; at: Date }>, ahora: number): number {
  return ideas.filter((i) => i.source === FUENTE_V2 && !i.aprobacion && i.puntaje == null && i.at.getTime() > ahora - 30 * DIA).length;
}

/** Puro. El caption listo para publicar que viene dentro de la idea cerrada (bloque «COPY DEL POSTEO»), o null. */
export function copyDelPosteo(copy: string | null | undefined): string | null {
  const m = /COPY DEL POSTEO\s*:?\s*([\s\S]*?)(?=\n\s*(?:IDEA|TIPO|SLIDES?|SLIDE \d+|HOOK|GANCHO|GUI[ÓO]N|ESCENAS?|ESCENA \d+|DURACI[ÓO]N(?: OBJETIVO)?|PLACA|VISUAL|DISE[ÑN]O|DATOS USADOS|CTA|ANGULO)\s*[:—-]|$)/i.exec(copy ?? "");
  const t = m?.[1]?.trim();
  return t && t.length >= 20 ? t : null;
}

export const LARGO_COPY = 600;

/**
 * Escribe la idea con un modelo de OpenAI (LMTM_IDEAS_MODELO, por ejemplo el que ya mira las placas). null si no hay modelo
 * elegido o falla: sigue el de siempre. El de siempre es gratuito y suele inventar detalles que no están en la ficha.
 */
export async function escribirConModelo(modelo: string | undefined, system: string, user: string): Promise<string | null> {
  const clave = process.env.OPENAI_API_KEY?.trim();
  if (!modelo || !clave) return null;
  try {
    const r = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${clave}` },
      body: JSON.stringify({ model: modelo, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_completion_tokens: 12_000 }),
      signal: AbortSignal.timeout(180_000),
    });
    if (!r.ok) throw new Error(`${r.status}: ${(await r.text()).slice(0, 200)}`);
    const j = (await r.json()) as { choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
    console.log(`[ideas-v2] ${modelo}: ${j.usage?.prompt_tokens ?? "?"} + ${j.usage?.completion_tokens ?? "?"} tokens`);
    return j.choices?.[0]?.message?.content?.trim() || null;
  } catch (e) {
    console.warn(`[ideas-v2] ${modelo} no contestó, sigue el de siempre:`, e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * Puro. Deja legible un JSON que el modelo escribió con saltos de línea crudos dentro de los textos, que es como
 * suele venir una idea larga (02/12: respuestas de 3.000 caracteres que se descartaban enteras por eso).
 */
export function jsonConSaltosEscapados(raw: string): string {
  let out = "";
  let enTexto = false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '"' && raw[i - 1] !== "\\") {
      // Una comilla que no cierra el texto (no le sigue , : } ni ]) es del contenido: el modelo no la escapó.
      if (enTexto && !/^\s*([,:}\]]|$)/.test(raw.slice(i + 1, i + 40))) { out += '\\"'; continue; }
      enTexto = !enTexto;
    }
    if (enTexto && c === "\n") out += "\\n";
    else if (enTexto && c === "\r") out += "";
    else if (enTexto && c === "\t") out += " ";
    else out += c;
  }
  return out;
}

/**
 * Puro. Lo que de la idea llega al público: sin el bloque «IDEA» (la explicación para el equipo, que cita rendimientos
 * y competidores) ni el ángulo. El control de datos mira solo esto: el 02/12 rechazó una idea buena de BRACHETTA porque
 * la explicación decía «a un competidor le rindió 2×», que no es algo que se publique.
 */
export function loQueSePublica(copy: string | null | undefined): string {
  return (copy ?? "").replace(/(^|\n)\s*IDEA\s*:[^]*?(?=COPY DEL POSTEO)/i, "$1").replace(/\n\s*ANGULO\s*:.*$/im, "").trim();
}

export interface ContextoV2 { previos: string[]; publicado: string[]; ideas: string[]; formato: Familia | null; tope: number; sinRevisar: number }

/** Lo que el cliente ya tiene: sus ideas de 180 días y lo que el equipo cargó en su calendario. */
export async function contextoV2(db: Db, clientId: string, ahora = Date.now()): Promise<ContextoV2> {
  const [ideas, posteos] = await Promise.all([
    db.select({ title: contentIdeas.title, format: contentIdeas.format, at: contentIdeas.createdAt, source: contentIdeas.source, aprobacion: contentIdeas.aprobacion, puntaje: contentIdeas.puntaje }).from(contentIdeas)
      .where(and(eq(contentIdeas.clientId, clientId), gte(contentIdeas.createdAt, new Date(ahora - 180 * DIA)))),
    db.select({ nombre: calendarioPosteos.nombre, formato: calendarioPosteos.formato, fecha: calendarioPosteos.fecha }).from(calendarioPosteos)
      .where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, new Date(ahora - 120 * DIA)), lt(calendarioPosteos.fecha, new Date(ahora + 30 * DIA)))),
  ]);
  const cuenta = (filas: Array<string | null>) => {
    const c: Record<Familia, number> = { placa: 0, carrusel: 0, video: 0 };
    for (const f of filas) { const fam = familiaDeFormato(f); if (fam) c[fam]++; }
    return c;
  };
  // «Posteo 137» no dice de qué trata: no sirve para comparar temas.
  const conTema = posteos.map((p) => p.nombre).filter((n) => palabrasClave(n).size >= 2 && !/^\s*(posteo|post|placa|reel|carrusel|clip|video)\s*#?\d*\s*$/i.test(n));
  const recientes = ideas.filter((i) => i.at.getTime() > ahora - 45 * DIA);
  return {
    previos: [...ideas.map((i) => i.title), ...conTema],
    publicado: conTema.slice(-30),
    // Las más nuevas primero: son las que el modelo tiene que ver para no volver sobre el mismo tema.
    ideas: [...ideas].sort((a, b) => b.at.getTime() - a.at.getTime()).map((i) => i.title).slice(0, 90),
    formato: formatoQueToca(cuenta(posteos.map((p) => p.formato)), cuenta(recientes.map((i) => i.format))),
    tope: topeDePendientes(posteos.filter((p) => p.fecha.getTime() > ahora - 30 * DIA && p.fecha.getTime() <= ahora).length),
    sinRevisar: sinRevisar(ideas, ahora),
  };
}

/** Las líneas que se suman al pedido de la idea. */
export function reglasV2(c: ContextoV2): string {
  return [
    c.formato ? `FORMATO OBLIGATORIO de esta idea: ${formatoDe(c.formato)}. Es lo que le toca al cliente según lo que publica; no elijas otro.` : "",
    c.formato === "carrusel" ? "Dentro de \"copy\" va SIEMPRE el bloque «SLIDES:», una línea por placa: «SLIDE 1 — Texto: … / Visual: …». Sin ese bloque la idea se descarta." : "",
    `El bloque «COPY DEL POSTEO» es el caption tal cual se publica: como máximo ${LARGO_COPY} caracteres, sin explicaciones, sin indicaciones de diseño y sin el guion adentro.`,
    "No ataques ni ridiculices a la competencia. No afirmes horarios, precios, servicios, cobertura ni público que no figuren en el contexto del cliente.",
    "Agregá al final un bloque «DATOS USADOS:» con las 2 a 5 frases TEXTUALES de la ficha en las que se apoya la idea, entre «» (nunca comillas dobles: rompen el JSON). Elegilas ANTES de escribir: la idea se arma con eso. Si una placa afirma algo del cliente (un plazo, un equipo, un proceso, una comisión, un servicio) que no está en esas frases, sacalo. Sin datos suficientes, hacé una idea que enseñe algo del rubro sin afirmar nada del cliente.",
    "CIFRAS: solo las que estén escritas tal cual en el contexto del cliente. Nada de porcentajes, cantidades, plazos ni nombres de documentos armados para que suene concreto; si no hay un dato, la idea se arma sin números.",
    c.ideas.length ? `\nTODAS LAS IDEAS QUE ESTE CLIENTE YA RECIBIÓ (6 meses). El equipo las marca como repetitivas: el TEMA de la idea nueva no puede ser el de ninguna de estas, ni dicho con otras palabras:\n${c.ideas.map((p) => `- ${p}`).join("\n")}` : "",
    c.publicado.length ? `\nLO QUE EL EQUIPO YA PUBLICÓ O TIENE PROGRAMADO para este cliente. PROHIBIDO repetir el tema de cualquiera de estos:\n${c.publicado.map((p) => `- ${p}`).join("\n")}` : "",
  ].filter(Boolean).join("\n");
}

/** Puro. Lo que una idea ya escrita incumple, sin llamar a ningún modelo. Vacío = pasa. */
export function fallasDeIdea(idea: { title: string; format?: string; copy?: string }, c: ContextoV2): string[] {
  const fallas: string[] = [];
  const repite = repetidaDe(idea.title, c.previos);
  if (repite) fallas.push(`repite el tema de «${repite.slice(0, 90)}», que el cliente ya tiene`);
  if (c.formato && familiaDeFormato(idea.format) !== c.formato) fallas.push(`el formato tiene que ser ${formatoDe(c.formato)} y vino «${idea.format ?? "sin formato"}»`);
  const caption = copyDelPosteo(idea.copy);
  if (!caption) fallas.push("falta el bloque «COPY DEL POSTEO» con el caption listo para publicar");
  else if (caption.length > LARGO_COPY * 1.25) fallas.push(`el «COPY DEL POSTEO» tiene ${caption.length} caracteres y el máximo es ${LARGO_COPY}`);
  // Un carrusel sin el texto de cada placa no se puede producir (02/12: pasó uno así).
  if (familiaDeFormato(idea.format) === "carrusel" && !/SLIDE\s*1/i.test(idea.copy ?? "")) fallas.push("es un carrusel y falta el bloque SLIDES con el texto exacto de cada placa");
  return fallas;
}

/** Puro. ¿Lo único que falla es la forma (un bloque que falta, un caption largo)? Entonces se pide la misma idea completa, no otra. */
export const soloDeForma = (fallas: string[]): boolean => fallas.length > 0 && fallas.every((f) => /^(falta el bloque|el «COPY DEL POSTEO» tiene|es un carrusel y falta)/.test(f));

export const CRITERIO_DATOS =
  "¿Todo dato concreto del contenido (horarios, precios, servicios, zonas, cifras, a quién le habla) figura en los DATOS FUENTE o es compatible con ellos, " +
  "y el contenido no ataca ni ridiculiza a la competencia? Si afirma un dato que los DATOS FUENTE contradicen o no traen, o le habla a un público distinto del definido, es false. " +
  "Lo que sabe cualquiera del rubro y no habla de este cliente (cómo funciona algo, qué conviene mirar al elegir) no cuenta como dato inventado.";
