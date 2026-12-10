// LMTM-OS: el SEO que se arregla solo (28/11).
//
// Naza (27 y 28/11): «las mejoras SEO se tienen que hacer solas, no esperar aprobación» y, donde la web no tiene plugin
// de SEO, «instalar un plugin liviano». El análisis semanal (seo-registro.ts) deja los hallazgos de la home; acá se
// arreglan los que tienen arreglo sin tocar el diseño, en las webs WordPress que están en el Hostinger de la agencia
// (las de otros hostings no tienen acceso: Naza decidió migrarlas):
//  - Plugin de SEO: si no hay ninguno, se instala All in One SEO. Es el que ya usan 3 webs y su API deja escribir el
//    título y la descripción de cada página; solo con instalarlo aparecen canónica, Open Graph, sitemap y schema.
//    Si la web ya tiene otro (Yoast, Rank Math…) no se instala nada encima.
//  - Título y descripción de la home, escritos por el modelo con la marca, el texto de la página y lo que la gente
//    busca en Google (Search Console). Nada inventado.
//  - Texto alternativo de las imágenes de la home, mirando cada imagen.
// H1, velocidad y poco texto tocan el diseño: siguen como tarea. Después se purga la cache y se vuelve a analizar la
// home: lo arreglado se cierra solo en la bitácora (verificación por efecto). Cada cambio queda en agent_actions
// (kind web_seo_*, que la bitácora copia) con el valor anterior para deshacerlo.

import type { Db } from "@paperclipai/db";
import { agentActions } from "@paperclipai/db";
import { sql } from "drizzle-orm";
import type { SesionWp } from "./wordpress.js";

type Fila = Record<string, unknown>;
const filas = (r: unknown): Fila[] => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Fila[];
const s = (v: unknown) => (v == null ? "" : String(v));

export const SEO_SOLO = { websPorDia: 6, imagenesPorWeb: 15 } as const;
export const PLUGIN = { slug: "all-in-one-seo-pack", archivo: "all-in-one-seo-pack/all_in_one_seo_pack", namespace: "aioseo/v1" } as const;
const PLUGINS_SEO: Record<string, string> = {
  "all-in-one-seo-pack": "All in One SEO", "wordpress-seo": "Yoast", "seo-by-rank-math": "Rank Math", "wp-seopress": "SEOPress",
  "autodescription": "The SEO Framework", "squirrly-seo": "Squirrly", "wordpress-seo-premium": "Yoast Premium",
};

// ── puras ──────────────────────────────────────────────────────────────────

export type Arreglo = "plugin" | "titulo" | "descripcion" | "alt";

/** Qué arregla el sistema para un hallazgo del análisis (seo.ts problemasSeo), o null si es tarea de una persona. Pura. */
export function arregloDe(titulo: string): Arreglo | null {
  if (["Sin URL canónica", "Sin Open Graph", "Sin sitemap.xml", "Sin datos estructurados"].includes(titulo)) return "plugin";
  if (["Sin título", "Título largo", "Título muy corto"].includes(titulo)) return "titulo";
  if (["Sin descripción", "Descripción larga"].includes(titulo)) return "descripcion";
  if (/ imágenes sin texto alternativo$/.test(titulo)) return "alt";
  return null;
}

/** El plugin de SEO activo (carpeta), según wp/v2/plugins («carpeta/archivo»). Pura. */
export function pluginSeoActivo(plugins: Array<{ plugin?: string; status?: string }>): string | null {
  const p = plugins.find((x) => x.status === "active" && s(x.plugin).split("/")[0]! in PLUGINS_SEO);
  return p ? s(p.plugin).split("/")[0]! : null;
}

/** ¿El texto que escribió el modelo sirve? Título de 20 a 65 caracteres, descripción de 70 a 165. Pura. */
export function textosValidos(t: { titulo?: unknown; descripcion?: unknown }): { titulo: string; descripcion: string } | null {
  const titulo = s(t.titulo).replace(/\s+/g, " ").trim();
  const descripcion = s(t.descripcion).replace(/\s+/g, " ").trim();
  if (titulo.length < 20 || titulo.length > 65 || descripcion.length < 70 || descripcion.length > 165) return null;
  if (/[<>]/.test(titulo + descripcion)) return null;
  return { titulo, descripcion };
}

const atributo = (tag: string, nombre: string) => new RegExp(`\\s${nombre}\\s*=\\s*("([^"]*)"|'([^']*)')`, "i").exec(tag)?.slice(2).find((x) => x != null) ?? null;

/** Las imágenes de la biblioteca de WordPress que en la home salen sin alt (src o lazy), sin repetir. Pura. */
export function imagenesSinAlt(html: string, sitio: string): string[] {
  const host = new URL(sitio).hostname.replace(/^www\./, "");
  const out = new Set<string>();
  for (const m of html.matchAll(/<img\b[^>]*>/gi)) {
    const tag = m[0];
    const alt = atributo(tag, "alt");
    if (alt != null && alt.trim()) continue;
    const src = atributo(tag, "data-src") ?? atributo(tag, "data-lazy-src") ?? atributo(tag, "src");
    if (!src || src.startsWith("data:")) continue;
    try {
      const u = new URL(src, sitio);
      if (u.hostname.replace(/^www\./, "") === host && deBiblioteca(u.pathname)) out.add(u.href.split("?")[0]!);
    } catch { /* src roto */ }
  }
  return [...out];
}

// Una imagen del propio sitio que no es del tema ni de un plugin. No solo /wp-content/uploads/: los hoteles de Divi
// suben a /storage/ y el 10/12 ninguna de sus imágenes entraba (San Bernardo: 44 de 44 sin alt en la home).
const deBiblioteca = (ruta: string) => /\.(jpe?g|png|webp|gif|avif|svg)$/i.test(ruta) && !/\/wp-(content\/(themes|plugins)|includes)\//i.test(ruta);

/**
 * Puro. Divi no usa el alt de la biblioteca: cada módulo de imagen guarda el suyo y, si está vacío, la home sale con
 * alt="" (10/12: los hoteles tenían el alt escrito en la biblioteca el 28/11 y ninguno se veía). Pone el alt en los
 * módulos de imagen que no tienen uno, buscando por el archivo de su src.
 */
export function altEnDivi(contenido: string, alts: Map<string, string>): { contenido: string; cambios: number } {
  let cambios = 0;
  const out = contenido.replace(/\[et_pb_(?:fullwidth_)?image\b[^\]]*\]/g, (tag) => {
    const src = /\ssrc="([^"]*)"/.exec(tag)?.[1];
    const alt = (src ? alts.get(baseDeArchivo(src)) : undefined)?.replace(/["[\]]/g, "").trim();
    if (!alt || /\salt="[^"]*[^"\s][^"]*"/.test(tag)) return tag;
    cambios += 1;
    return /\salt=""/.test(tag) ? tag.replace(/\salt=""/, ` alt="${alt}"`) : tag.replace(/^\[et_pb_(?:fullwidth_)?image\b/, (m) => `${m} alt="${alt}"`);
  });
  return { contenido: out, cambios };
}

/**
 * Puro. Una falla al poner el plugin que reintentar no arregla: WordPress sin la API de plugins (anterior a 5.5) o PHP
 * del servidor viejo para All in One SEO. Las arregla una persona; hasta el 10/12 se reintentaban cada semana.
 */
export function esFallaPermanente(detalle: string): boolean {
  return /no deja ver los plugins \(404\)|incompatible_php/i.test(detalle);
}

/** El nombre del archivo original: sin carpeta, extensión, tamaño (-1024x683) ni -scaled. Pura. */
export function baseDeArchivo(url: string): string {
  const nombre = decodeURIComponent(url.split("?")[0]!.split("/").pop() ?? "");
  return nombre.replace(/\.[a-z0-9]{2,5}$/i, "").replace(/-\d+x\d+$/, "").replace(/-scaled$/, "").toLowerCase();
}

/** Texto visible de la página, para que el modelo sepa de qué habla. Pura. */
export function textoDeHtml(html: string, max = 2500): string {
  return html.replace(/<(script|style|noscript|svg)\b[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}

// ── modelo ─────────────────────────────────────────────────────────────────

async function pedirJson(model: string, content: unknown): Promise<Record<string, unknown>> {
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY ?? ""}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content }], response_format: { type: "json_object" }, max_completion_tokens: 3000 }),
    signal: AbortSignal.timeout(90_000),
  });
  if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const t = ((await r.json()) as { choices?: Array<{ message?: { content?: string } }> }).choices?.[0]?.message?.content ?? "{}";
  return JSON.parse(t) as Record<string, unknown>;
}

// ── por web ────────────────────────────────────────────────────────────────

interface Cliente { id: string; nombre: string; web: string; rubro: string | null; marca: Fila | null; busquedas: string[]; hallazgos: string[] }

async function asegurarPlugin(ses: SesionWp): Promise<{ plugin: string | null; instalado: boolean; detalle: string }> {
  const lista = await ses.get("/wp-json/wp/v2/plugins?_fields=plugin,status");
  if (lista.status !== 200 || !Array.isArray(lista.json)) return { plugin: null, instalado: false, detalle: `WordPress no deja ver los plugins (${lista.status}).` };
  const plugins = lista.json as Array<{ plugin?: string; status?: string }>;
  const activo = pluginSeoActivo(plugins);
  if (activo) return { plugin: activo, instalado: false, detalle: `Ya tenía ${PLUGINS_SEO[activo]}.` };
  const yaEsta = plugins.some((p) => s(p.plugin) === PLUGIN.archivo);
  const r = yaEsta
    ? await ses.send("POST", `/wp-json/wp/v2/plugins/${PLUGIN.archivo}`, { status: "active" })
    : await ses.send("POST", "/wp-json/wp/v2/plugins", { slug: PLUGIN.slug, status: "active" });
  if (r.status !== 200 && r.status !== 201) return { plugin: null, instalado: false, detalle: `No se pudo instalar All in One SEO (${r.status}): ${JSON.stringify(r.json).slice(0, 160)}` };
  const idx = (await ses.get("/wp-json/")).json as { namespaces?: string[] } | null;
  if (!idx?.namespaces?.includes(PLUGIN.namespace)) return { plugin: null, instalado: false, detalle: "WordPress dijo que lo activó pero su API no aparece." };
  return { plugin: PLUGIN.slug, instalado: true, detalle: yaEsta ? "All in One SEO estaba instalado y apagado: activado." : "All in One SEO instalado y activado." };
}

async function tituloYDescripcion(c: Cliente, ses: SesionWp, html: string): Promise<{ ok: boolean; detalle: string; respaldo?: unknown }> {
  const ajustes = (await ses.get("/wp-json/wp/v2/settings")).json as { show_on_front?: string; page_on_front?: number } | null;
  const id = ajustes?.show_on_front === "page" ? Number(ajustes.page_on_front) : 0;
  if (!id) return { ok: false, detalle: "La home es el listado del blog (no una página): su título va en las opciones de All in One SEO, queda como tarea." };
  const pag = (await ses.get(`/wp-json/wp/v2/pages/${id}?context=edit&_fields=id,aioseo_meta_data`)).json as { aioseo_meta_data?: { title?: string | null; description?: string | null } } | null;
  const antes = { title: pag?.aioseo_meta_data?.title ?? null, description: pag?.aioseo_meta_data?.description ?? null };
  const tituloHoy = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1]?.trim() ?? "";
  // La marca del título es el nombre de la web en WordPress, no el del cliente en el sistema: GRUPO ROIBAS tiene
  // cargada la web de Alun Nehuen y el 28/11 su home quedó «… | GRUPO ROIBAS».
  const marcaWeb = s(((await ses.get("/wp-json/")).json as { name?: string } | null)?.name).trim() || c.nombre;
  const pedido = [
    `Escribí el título SEO y la meta descripción de la página de inicio de la web «${marcaWeb}»${c.rubro ? ` (${c.rubro})` : ""}, para Google, en español de Argentina.`,
    `Reglas: título de 50 a 60 caracteres con lo que hace, dónde (si la página lo dice) y al final la marca «${marcaWeb}» (escrita como la escribe la web). Descripción de 140 a 155 caracteres: qué ofrece, el diferencial y una invitación a consultar.`,
    "Usá solo lo que dicen la página, la marca o las búsquedas. Nada inventado: ni precios, ni años, ni premios, ni zonas que no aparezcan.",
    // Lescano 28/11: la página dice «con vista al mar» y el modelo escribió «frente al mar».
    "Los datos concretos (ubicación, servicios, distancias) van con las mismas palabras de la página: no los reformules con algo que diga más (si dice «vista al mar», no pongas «frente al mar»).",
    `Título actual: ${tituloHoy || "(ninguno)"}.`,
    c.busquedas.length ? `Lo que la gente busca en Google para llegar a la web: ${c.busquedas.join(", ")}.` : "",
    c.marca ? `Marca: ${JSON.stringify(c.marca)}.` : "",
    `Texto de la página: ${textoDeHtml(html)}`,
    'Devolvé solo JSON: {"titulo": "...", "descripcion": "..."}',
  ].filter(Boolean).join("\n");
  const t = textosValidos(await pedirJson(process.env.SEO_MODEL || process.env.WA_CHAT_MODEL || "gpt-4o-mini", pedido));
  if (!t) return { ok: false, detalle: "El modelo no escribió un título y una descripción del largo correcto: no se cambió nada." };
  const r = await ses.send("POST", "/wp-json/aioseo/v1/post", { id, title: t.titulo, description: t.descripcion });
  if (r.status !== 200) return { ok: false, detalle: `All in One SEO no guardó (${r.status}).` };
  const despues = (await ses.get(`/wp-json/wp/v2/pages/${id}?context=edit&_fields=id,aioseo_meta_data`)).json as { aioseo_meta_data?: { title?: string; description?: string } } | null;
  if (despues?.aioseo_meta_data?.title !== t.titulo) return { ok: false, detalle: "All in One SEO dijo que guardó pero al releer el título no está." };
  return { ok: true, detalle: `Home: título «${t.titulo}» y descripción «${t.descripcion}».`, respaldo: { postId: id, antes } };
}

async function textosAlternativos(c: Cliente, ses: SesionWp, html: string): Promise<{ ok: boolean; nada?: boolean; detalle: string; respaldo?: unknown }> {
  const srcs = imagenesSinAlt(html, ses.sitio).slice(0, SEO_SOLO.imagenesPorWeb);
  // No es una falla: las que faltan son fondos o imágenes del tema, que no tienen alt en la biblioteca.
  if (!srcs.length) return { ok: false, nada: true, detalle: "las imágenes sin alt son fondos o del tema (no de la biblioteca): quedan como tarea." };
  const hechos: Array<{ id: number; antes: string; alt: string }> = [];
  const alts = new Map<string, string>(); // archivo → alt (el nuevo o el que ya tenía la biblioteca), para Divi
  const vistos = new Set<number>();
  for (const src of srcs) {
    const base = baseDeArchivo(src);
    const res = (await ses.get(`/wp-json/wp/v2/media?search=${encodeURIComponent(base)}&per_page=20&_fields=id,source_url,alt_text`)).json;
    const m = (Array.isArray(res) ? res as Array<{ id: number; source_url?: string; alt_text?: string }> : []).find((x) => baseDeArchivo(s(x.source_url)) === base);
    if (!m || vistos.has(m.id)) continue;
    vistos.add(m.id);
    if (s(m.alt_text).trim()) { alts.set(base, s(m.alt_text).trim()); continue; }
    try {
      const j = await pedirJson(process.env.SEO_ALT_MODEL || "gpt-4o-mini", [
        { type: "text", text: `Escribí el texto alternativo (atributo alt) de esta imagen de la web de ${c.nombre}${c.rubro ? ` (${c.rubro})` : ""}. Una frase concreta en español, de hasta 110 caracteres, que diga lo que se ve. Sin «imagen de» ni «foto de». Si es un logo: «Logo de ${c.nombre}». Devolvé solo JSON: {"alt": "..."}` },
        { type: "image_url", image_url: { url: src } },
      ]);
      const alt = s(j.alt).replace(/\s+/g, " ").trim().slice(0, 125);
      if (alt.length < 4 || /[<>]/.test(alt)) continue;
      const u = await ses.send("POST", `/wp-json/wp/v2/media/${m.id}`, { alt_text: alt });
      if (u.status === 200) { hechos.push({ id: m.id, antes: s(m.alt_text), alt }); alts.set(base, alt); }
    } catch (e) {
      console.warn(`[seo-solo] alt de ${src}:`, e instanceof Error ? e.message : e);
    }
  }
  const divi = alts.size ? await altEnHomeDivi(ses, alts).catch((e) => ({ cambios: 0, error: e instanceof Error ? e.message : String(e), respaldo: undefined })) : { cambios: 0 };
  if (!hechos.length && !divi.cambios) {
    // Ya tienen alt en la biblioteca y el tema no lo muestra: reintentar no lo arregla (eran las «fallas» de cada semana).
    if (alts.size && !("error" in divi && divi.error)) return { ok: false, nada: true, detalle: `${alts.size} imagen(es) ya tienen alt en la biblioteca pero la home no lo muestra (lo pone el tema o el constructor): queda como tarea.` };
    return { ok: false, detalle: "error" in divi && divi.error ? `Alt en los módulos de Divi: ${divi.error}` : `De ${srcs.length} imagen(es) sin alt, ninguna se pudo completar (no están en la biblioteca o el modelo no pudo verlas).`, respaldo: divi.respaldo };
  }
  const partes = [hechos.length ? `texto alternativo en ${hechos.length} imagen(es) de la biblioteca` : "", divi.cambios ? `alt en ${divi.cambios} módulo(s) de imagen de Divi de la home` : ""].filter(Boolean);
  return { ok: true, detalle: `${partes.join(" y ")} (de ${srcs.length} sin alt en la home).`.replace(/^./, (x) => x.toUpperCase()), respaldo: { biblioteca: hechos, divi: divi.respaldo ?? null } };
}

/** En la home hecha con Divi, el alt va en cada módulo de imagen. Relee para verificar. */
async function altEnHomeDivi(ses: SesionWp, alts: Map<string, string>): Promise<{ cambios: number; error?: string; respaldo?: { postId: number; antes: string } }> {
  const ajustes = (await ses.get("/wp-json/wp/v2/settings")).json as { show_on_front?: string; page_on_front?: number } | null;
  const id = ajustes?.show_on_front === "page" ? Number(ajustes.page_on_front) : 0;
  if (!id) return { cambios: 0 };
  const leer = async () => ((await ses.get(`/wp-json/wp/v2/pages/${id}?context=edit&_fields=id,content`)).json as { content?: { raw?: string } } | null)?.content?.raw;
  const antes = await leer();
  if (typeof antes !== "string" || !antes.includes("[et_pb_")) return { cambios: 0 };
  const r = altEnDivi(antes, alts);
  if (!r.cambios) return { cambios: 0 };
  const respaldo = { postId: id, antes };
  const u = await ses.send("POST", `/wp-json/wp/v2/pages/${id}`, { content: r.contenido });
  if (u.status !== 200) return { cambios: 0, error: `WordPress no guardó la home (${u.status}).`, respaldo };
  const despues = await leer();
  if (typeof despues !== "string" || altEnDivi(despues, alts).cambios) return { cambios: 0, error: "WordPress dijo que guardó la home pero al releerla faltan los alt.", respaldo };
  return { cambios: r.cambios, respaldo };
}

async function registrar(db: Db, clientId: string, dominio: string, kind: string, accion: string, r: { ok: boolean; detalle: string; respaldo?: unknown }) {
  await db.insert(agentActions).values({
    clientId, agentId: null, kind, entityType: "web", entityId: dominio,
    detail: { accion: { accion }, justificacion: `SEO automático: ${r.detalle}`, ok: r.ok, respaldo: r.respaldo ?? null },
  }).catch(() => {});
}

/** Arregla lo que se pueda de una web y la vuelve a analizar. */
export async function seoSoloCliente(db: Db, c: Cliente, forzar = false): Promise<{ lineas: string[]; cambios: number; fallas: number; error?: string }> {
  const arreglos = new Set(c.hallazgos.map(arregloDe).filter((x): x is Arreglo => !!x));
  if (forzar) arreglos.add("titulo"); // rehacer título y descripción aunque el análisis no los marque
  const out = { lineas: [] as string[], cambios: 0, fallas: 0 };
  if (!arreglos.size) return { ...out, error: "No tiene hallazgos con arreglo automático." };
  const { sesionWordpress, ejecutarCambioWeb } = await import("./hostinger.js");
  const sw = await sesionWordpress(db, c.id);
  if ("error" in sw) return { ...out, error: sw.error };
  const { dominio, sesion } = sw;
  const anotar = async (kind: string, accion: string, r: { ok: boolean; detalle: string; respaldo?: unknown }) => {
    await registrar(db, c.id, dominio, kind, accion, r);
    out.lineas.push(`${r.ok ? "✓" : "✗"} ${c.nombre}: ${r.detalle}`);
    if (r.ok) out.cambios += 1; else out.fallas += 1;
  };

  // El último intento de poner el plugin falló por algo que reintentar no arregla: no se vuelve a probar por 30 días.
  const [previo] = filas(await db.execute(sql`select detail->>'ok' ok, detail->>'justificacion' j from agent_actions
    where client_id = ${c.id} and kind = 'web_seo_plugin' and created_at > now() - interval '30 days' order by created_at desc limit 1`));
  const trabado = previo && s(previo.ok) === "false" && esFallaPermanente(s(previo.j)) ? s(previo.j).replace(/^SEO automático: /, "").slice(0, 120) : null;
  const p = trabado ? { plugin: null, instalado: false, detalle: trabado } : await asegurarPlugin(sesion);
  if (!trabado && (p.instalado || !p.plugin)) await anotar("web_seo_plugin", "instalar_plugin_seo", { ok: !!p.plugin, detalle: p.detalle, respaldo: { antes: "sin plugin de SEO" } });
  const html = await (await fetch(sesion.sitio, { headers: { "User-Agent": "Mozilla/5.0 (compatible; LMTM-OS seo)" }, signal: AbortSignal.timeout(30_000) })).text().catch(() => "");
  if ((arreglos.has("titulo") || arreglos.has("descripcion")) && html) {
    if (p.plugin === PLUGIN.slug) await anotar("web_seo_titulo", "titulo_y_descripcion", await tituloYDescripcion(c, sesion, html).catch((e) => ({ ok: false, detalle: `Título y descripción: ${e instanceof Error ? e.message : e}` })));
    else if (p.plugin) out.lineas.push(`· ${c.nombre}: título y descripción quedan como tarea (la web usa ${PLUGINS_SEO[p.plugin]}).`);
  }
  if (arreglos.has("alt") && html) {
    const ra = await textosAlternativos(c, sesion, html).catch((e) => ({ ok: false, nada: false, detalle: `Textos alternativos: ${e instanceof Error ? e.message : e}` }));
    if (ra.nada) out.lineas.push(`· ${c.nombre}: ${ra.detalle}`);
    else await anotar("web_seo_alt", "texto_alternativo", ra);
  }

  if (out.cambios) {
    await ejecutarCambioWeb(db, { clientId: c.id, dominio, justificacion: "SEO automático: para que la home muestre los cambios.", resumen: `${dominio}: purgar la cache`, accion: { accion: "purgar_cache" } }, null).catch(() => undefined);
    // Verificación por efecto: lo que quedó arreglado se cierra solo en la bitácora.
    const { analizarSeo } = await import("./seo.js");
    const { guardarAnalisis } = await import("./seo-registro.js");
    const { rendimientoWeb } = await import("./google-web.js");
    const w = await rendimientoWeb(db, c.id).catch(() => null);
    const g = await guardarAnalisis(db, c.id, await analizarSeo(c.web), w?.searchConsole?.oportunidades ?? []).catch(() => null);
    if (g) out.lineas.push(`  ↳ análisis de nuevo: ${g.resueltos} hallazgo(s) cerrados.`);
  }
  return out;
}

async function datosDe(db: Db, clientId: string): Promise<Cliente | null> {
  const [c] = filas(await db.execute(sql`select c.id, c.name, c.website_url web, c.industry,
      (select to_jsonb(b) - 'client_id' - 'id' - 'updated_at' - 'created_at' - 'logo_url' from client_brand b where b.client_id = c.id) marca,
      (select coalesce(array_agg(r.clave order by r.clics desc), '{}') from (select clave, clics from web_ranking where client_id = c.id and tipo = 'consulta' order by clics desc limit 8) r) busquedas,
      (select coalesce(array_agg(s.titulo), '{}') from seo_registro s where s.client_id = c.id and s.area = 'seo' and s.fuente = 'analisis_seo' and s.estado = 'pendiente') hallazgos
    from clients c where c.id = ${clientId}`));
  if (!c || !s(c.web)) return null;
  return {
    id: s(c.id), nombre: s(c.name).trim(), web: s(c.web), rubro: s(c.industry) || null, marca: (c.marca as Fila | null) ?? null,
    busquedas: (c.busquedas as string[]) ?? [], hallazgos: (c.hallazgos as string[]) ?? [],
  };
}

/** Un cliente, a pedido (POST /api/seo/solo). */
export async function seoSoloAhora(db: Db, clientId: string, forzar = false) {
  const c = await datosDe(db, clientId);
  if (!c) return { lineas: [], cambios: 0, fallas: 0, error: "El cliente no tiene web cargada." };
  return seoSoloCliente(db, c, forzar);
}

/**
 * Una vez por día, después del análisis semanal: hasta SEO_SOLO.websPorDia webs con hallazgos que tienen arreglo y
 * sin pasada en 7 días. Las que no están en Hostinger quedan anotadas (kind seo_solo) para no reintentarlas cada día.
 */
export async function seoSolo(db: Db): Promise<{ webs: number; cambios: number; fallas: number }> {
  const candidatos = filas(await db.execute(sql`select c.id, array_agg(s.titulo) hallazgos from clients c
      join seo_registro s on s.client_id = c.id and s.area = 'seo' and s.fuente = 'analisis_seo' and s.estado = 'pendiente'
    where c.status = 'active' and coalesce(c.website_url, '') <> ''
      and not exists (select 1 from agent_actions a where a.client_id = c.id and a.kind = 'seo_solo' and a.created_at > now() - interval '7 days')
    group by c.id order by max(s.updated_at) desc limit 60`));
  const total = { webs: 0, cambios: 0, fallas: 0 };
  const lineas: string[] = [];
  const hechas = new Set<string>(); // dos clientes con la misma web (GRUPO ROIBAS y Alun Nehuen): una sola pasada
  for (const f of candidatos) {
    if (total.webs >= SEO_SOLO.websPorDia) break;
    if (!((f.hallazgos as string[]) ?? []).some((h) => arregloDe(h))) continue;
    const c = await datosDe(db, s(f.id));
    if (!c) continue;
    const host = new URL(c.web).hostname.replace(/^www\./, "");
    if (hechas.has(host)) continue;
    hechas.add(host);
    const r = await seoSoloCliente(db, c).catch((e) => ({ lineas: [], cambios: 0, fallas: 1, error: e instanceof Error ? e.message : String(e) }));
    await db.insert(agentActions).values({ clientId: c.id, agentId: null, kind: "seo_solo", entityType: "web", entityId: c.web, detail: { cambios: r.cambios, fallas: r.fallas, error: r.error ?? null } }).catch(() => {});
    if (!r.cambios && !r.fallas) continue; // sin acceso (otro hosting) o nada para hacer: no cuenta para el tope del día ni va al aviso
    total.webs += 1;
    total.cambios += r.cambios;
    total.fallas += r.fallas;
    lineas.push(...r.lineas);
  }
  if (lineas.length) {
    const { avisarAlEquipo } = await import("./wa-embudo.js");
    await avisarAlEquipo(db, {
      origen: "web", nivel: total.fallas ? 4 : 3, clave: `seo-solo:${new Date().toISOString().slice(0, 10)}`,
      texto: `*SEO: lo que se arregló solo en las webs*\n\n${lineas.join("\n")}\n\nH1, velocidad y textos de la página siguen como tarea. Todo quedó en la bitácora de SEO con el valor anterior.`,
    }).catch((e) => console.warn("[seo-solo] no se pudo avisar:", e instanceof Error ? e.message : e));
  }
  return total;
}
