// LMTM-OS: editar el contenido de las webs WordPress de los clientes (08/11/26).
//
// La API de Hostinger no edita contenido y la cuenta de la agencia es
// colaboradora de las webs (no dueña), así que tampoco puede subir archivos.
// Lo que sí da es un LINK DE ACCESO TEMPORAL al wp-admin. Con él el servidor
// abre una sesión de administrador solo mientras hace el cambio y usa la API
// de WordPress (páginas, menús, usuarios) o el canal propio de Elementor
// (`elementor_ajax`: get_document_config / save_builder), que es donde viven
// los widgets. No queda ninguna contraseña guardada en ningún lado.
//
// Lectura: buscar un texto (páginas, entradas, ítems de menú y widgets de
// Elementor) y listar administradores. Escritura, siempre con aprobación y
// sobre un objeto concreto: quitar bloques ocultos con enlaces ajenos (spam de
// una web hackeada) o reemplazar un texto exacto. Antes de guardar queda el
// respaldo en agent_actions; Elementor además guarda su propia revisión.

import { bloquesOcultos, spamOculto } from "./hostinger.js";

const NAVEGADOR = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 LMTM-OS";

/**
 * JSON con < y > escapados (lo mismo que JSON_HEX_TAG de PHP). El firewall
 * de Hostinger corta con 403 cualquier pedido que lleve <iframe o <script, y
 * una página de Elementor con una calculadora embebida los lleva (SRP,
 * 08/11/26). PHP lo decodifica igual. Sin barras escritas en el código: las
 * herramientas de edición las rompían.
 */
const BARRA = String.fromCharCode(92);
export const jsonSinEtiquetas = (o: unknown) => JSON.stringify(o).replace(/</g, BARRA + "u003c").replace(/>/g, BARRA + "u003e");

export interface SesionWp {
  sitio: string;
  get: (path: string) => Promise<{ status: number; json: unknown; text: string }>;
  send: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;
  ajax: (params: Record<string, string>) => Promise<{ status: number; json: unknown; text: string }>;
}

/** Abre una sesión de administrador con el link temporal de Hostinger. */
export async function abrirSesion(linkLogin: string): Promise<SesionWp> {
  const jar = new Map<string, string>();
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
  const guardar = (res: Response) => {
    for (const c of res.headers.getSetCookie?.() ?? []) {
      const [kv] = c.split(";");
      const [k, ...v] = kv.split("=");
      jar.set(k.trim(), v.join("="));
    }
  };
  let url: string | null = /^https?:\/\//.test(linkLogin) ? linkLogin : `https://${linkLogin}`;
  const sitio = new URL(url).origin;
  for (let n = 0; n < 8 && url; n++) {
    const res: Response = await fetch(url, { redirect: "manual", headers: { Cookie: cookie(), "User-Agent": "LMTM-OS" }, signal: AbortSignal.timeout(30_000) });
    guardar(res);
    const loc = res.headers.get("location");
    url = loc ? new URL(loc, url).href : null;
  }
  if (![...jar.keys()].some((k) => k.startsWith("wordpress_logged_in"))) throw new Error("El link de acceso de Hostinger no abrió sesión en WordPress.");
  const nonce = (await (await fetch(`${sitio}/wp-admin/admin-ajax.php?action=rest-nonce`, { headers: { Cookie: cookie() } })).text()).trim();
  if (!/^[0-9a-f]{6,}$/.test(nonce)) throw new Error("WordPress no dio el nonce de la API con la sesión abierta.");
  const H = () => ({ Cookie: cookie(), "X-WP-Nonce": nonce, "User-Agent": NAVEGADOR, Referer: `${sitio}/wp-admin/` });
  const leer = async (r: Response) => { const text = await r.text(); let json: unknown = null; try { json = JSON.parse(text); } catch { /* html */ } return { status: r.status, json, text }; };
  return {
    sitio,
    get: async (path) => leer(await fetch(sitio + path, { headers: H(), signal: AbortSignal.timeout(60_000) })),
    send: async (method, path, body) => {
      const r = await leer(await fetch(sitio + path, { method, headers: { ...H(), "Content-Type": "application/json" }, body: body === undefined ? undefined : jsonSinEtiquetas(body), signal: AbortSignal.timeout(60_000) }));
      return { status: r.status, json: r.json };
    },
    // Con las mismas cabeceras que manda el editor desde el navegador: sin
    // ellas el firewall de la web (Wordfence, LiteSpeed) corta el guardado con
    // 403 aunque la lectura pase (SRP, 08/11/26).
    ajax: async (params) => {
      const r = await leer(await fetch(`${sitio}/wp-admin/admin-ajax.php`, {
        method: "POST",
        headers: {
          Cookie: cookie(),
          "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          "User-Agent": NAVEGADOR,
          Origin: sitio,
          Referer: params.editor_post_id ? `${sitio}/wp-admin/post.php?post=${params.editor_post_id}&action=elementor` : `${sitio}/wp-admin/`,
          "X-Requested-With": "XMLHttpRequest",
          Accept: "application/json, text/javascript, */*; q=0.01",
        },
        body: new URLSearchParams(params),
        signal: AbortSignal.timeout(90_000),
      }));
      return { status: r.status, json: r.json, text: r.text };
    },
  };
}

type Elemento = { id: string; elType?: string; widgetType?: string; settings?: Record<string, unknown>; elements?: Elemento[] };

/** Recorre los textos de los widgets. f devuelve el texto nuevo (o el mismo). Pura. */
export function editarTextos(els: Elemento[], f: (texto: string, el: Elemento, campo: string) => string): { elementos: Elemento[]; cambios: Array<{ elemento: string; campo: string; antes: string; despues: string }> } {
  const cambios: Array<{ elemento: string; campo: string; antes: string; despues: string }> = [];
  const rec = (lista: Elemento[]): Elemento[] => lista.map((e) => {
    const settings = { ...(e.settings ?? {}) };
    for (const [k, v] of Object.entries(settings)) {
      if (typeof v !== "string") continue;
      const nuevo = f(v, e, k);
      if (nuevo !== v) { settings[k] = nuevo; cambios.push({ elemento: e.id, campo: k, antes: v, despues: nuevo }); }
    }
    return { ...e, settings, elements: e.elements ? rec(e.elements) : e.elements };
  });
  return { elementos: rec(els), cambios };
}

/** Saca de un HTML los bloques ocultos con enlaces ajenos (los mismos que marca spamOculto). Pura. */
export function quitarOcultos(html: string, dominio: string): string {
  if (spamOculto(html, dominio).length === 0) return html;
  let out = "";
  let desde = 0;
  for (const b of bloquesOcultos(html)) {
    if (spamOculto(html.slice(b.inicio, b.fin), dominio).length === 0) continue;
    out += html.slice(desde, b.inicio);
    desde = b.fin;
  }
  return out + html.slice(desde);
}

async function documentoElementor(s: SesionWp, postId: number): Promise<{ nonce: string; elementos: Elemento[]; estado: string } | null> {
  const ed = await s.get(`/wp-admin/post.php?post=${postId}&action=elementor`);
  const nonce = ed.text.match(/"ajax":\{"url":"[^"]*","nonce":"([0-9a-f]+)"/)?.[1];
  if (!nonce) return null; // no es una página de Elementor
  const r = await s.ajax({
    action: "elementor_ajax", _nonce: nonce, editor_post_id: String(postId), initial_document_id: String(postId),
    actions: JSON.stringify({ c: { action: "get_document_config", data: { id: postId } } }),
  });
  const d = (r.json as { data?: { responses?: { c?: { success?: boolean; data?: { elements?: Elemento[]; status?: { value?: string } } } } } })?.data?.responses?.c;
  if (!d?.success || !Array.isArray(d.data?.elements)) throw new Error(`Elementor no devolvió el documento ${postId}.`);
  return { nonce, elementos: d.data!.elements!, estado: d.data?.status?.value ?? "publish" };
}

/**
 * Dónde aparece `texto` en el contenido crudo de una página, con lo que tiene alrededor, exacto. Pura.
 * 06/12: sin esto, en las webs con Divi el agente probaba `reemplazar_texto` a ciegas para adivinar cómo estaba
 * escrito un atributo (31 pruebas fallidas en hoteloscarlescano.com.ar).
 */
export function extractosCrudos(crudo: string, texto: string, margen = 150, max = 5): { veces: number; extractos: string[] } | undefined {
  if (!crudo || !texto) return undefined;
  const bajo = crudo.toLowerCase(), t = texto.toLowerCase();
  const out: string[] = [];
  let veces = 0;
  for (let i = bajo.indexOf(t); i !== -1; i = bajo.indexOf(t, i + t.length)) {
    veces += 1;
    if (out.length < max) out.push(crudo.slice(Math.max(0, i - margen), i + t.length + margen));
  }
  return veces ? { veces, extractos: out } : undefined;
}

/** Lectura: dónde aparece un texto en la web (páginas, entradas, menús, widgets). */
export async function buscarEnWeb(s: SesionWp, texto: string): Promise<unknown> {
  const q = encodeURIComponent(texto);
  const resultados: unknown[] = [];
  for (const tipo of ["pages", "posts"]) {
    const r = await s.get(`/wp-json/wp/v2/${tipo}?search=${q}&context=edit&status=any&per_page=20&_fields=id,title,link,modified,status,content`);
    for (const p of (Array.isArray(r.json) ? r.json : []) as Array<{ id: number; title?: { raw?: string }; link?: string; modified?: string; status?: string; content?: { raw?: string } }>) {
      const doc = await documentoElementor(s, p.id).catch(() => null);
      const widgets: unknown[] = [];
      if (doc) editarTextos(doc.elementos, (v, e, campo) => { if (v.toLowerCase().includes(texto.toLowerCase())) widgets.push({ elemento: e.id, tipo: e.widgetType ?? e.elType, campo, extracto: v.slice(0, 300) }); return v; });
      // Sin Elementor (Divi, Gutenberg) el texto vive en el contenido crudo: se muestra tal cual para copiarlo en `buscar`.
      const crudo = doc ? undefined : extractosCrudos(p.content?.raw ?? "", texto);
      resultados.push({ objeto: "pagina", postId: p.id, tipo, titulo: p.title?.raw, link: p.link, estado: p.status, modificada: p.modified, elementor: !!doc, widgets, ...(crudo ? { contenidoCrudo: crudo } : {}) });
    }
  }
  const menus = await s.get(`/wp-json/wp/v2/menu-items?context=edit&per_page=100&search=${q}&_fields=id,title,url,menus,status`);
  for (const m of (Array.isArray(menus.json) ? menus.json : []) as Array<{ id: number; title?: { raw?: string }; url?: string; menus?: number }>) {
    resultados.push({ objeto: "menu", menuItemId: m.id, titulo: (m.title?.raw ?? "").slice(0, 300), url: m.url, menu: m.menus });
  }
  return { texto, resultados, nota: resultados.length ? undefined : "No apareció en páginas, entradas ni menús (puede estar en el tema, un widget de barra lateral o un plugin)." };
}

/** Lectura: los administradores (para revisar una web hackeada). */
export async function administradores(s: SesionWp): Promise<unknown> {
  const r = await s.get("/wp-json/wp/v2/users?roles=administrator&context=edit&per_page=100&_fields=id,username,name,email,registered_date");
  return r.json;
}

// Etiquetas HTML sin cierre: no cuentan para el saldo.
const VACIAS = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"]);

/** Por etiqueta (HTML `<x>` o shortcode `[x]`): cuántas abre menos cuántas cierra. Pura. */
export function saldoEtiquetas(html: string): Map<string, number> {
  const saldo = new Map<string, number>();
  for (const m of html.matchAll(/([<[])(\/?)([a-zA-Z][\w-]*)[^<>[\]]*?(\/?)[>\]]/g)) {
    const clave = m[1] + m[3].toLowerCase();
    if (m[4] || (m[1] === "<" && VACIAS.has(m[3].toLowerCase()))) continue;
    saldo.set(clave, (saldo.get(clave) ?? 0) + (m[2] ? -1 : 1));
  }
  return saldo;
}

/**
 * Por qué NO se hace un reemplazar_texto sobre estos textos, o null si se puede. Pura.
 * 30/11: Sergio cambió de una vez los 13 `<h1>` de la home de SANTA ROSA por `<h2>`, dejó los 13 `</h1>` y no pudo
 * deshacerlo. Desde ahí: un solo lugar por cambio y sin dejar etiquetas abiertas o cerradas de más.
 */
export function frenoReemplazo(textos: string[], buscar: string, reemplazar: string): string | null {
  const conBuscar = textos.filter((t) => t.includes(buscar));
  const veces = conBuscar.reduce((n, t) => n + t.split(buscar).length - 1, 0);
  if (veces > 1) return `«${buscar.slice(0, 60)}» aparece ${veces} veces: se cambia de a un lugar por vez. Usá un \`buscar\` más largo, que aparezca una sola vez.`;
  for (const t of conBuscar) {
    const antes = saldoEtiquetas(t), despues = saldoEtiquetas(t.split(buscar).join(reemplazar));
    for (const k of new Set([...antes.keys(), ...despues.keys()])) {
      if ((antes.get(k) ?? 0) !== (despues.get(k) ?? 0)) return `El cambio deja ${k}${k[0] === "<" ? ">" : "]"} abierta o cerrada de más y rompe la página: cambiá la apertura y el cierre juntos (por ejemplo «<h1>Título</h1>» por «<h2>Título</h2>»).`;
    }
  }
  return null;
}

/**
 * Lo que hay que volver a escribir para deshacer un reemplazar_texto, o null si el texto ya no es el que dejó ese
 * cambio (alguien lo tocó después: volver atrás pisaría lo nuevo). Pura.
 */
export function textoAnterior(actual: string, antes: string, buscar: string, reemplazar: string): string | null {
  return actual === antes.split(buscar).join(reemplazar) ? antes : null;
}

type RespaldoTexto = { postId?: number; antes?: string; cambios?: Array<{ elemento: string; campo: string; antes: string }> };

/**
 * Deshace un reemplazar_texto ya hecho, con el respaldo que quedó en agent_actions. Vuelve al texto exacto de antes
 * (sin pasar por frenoReemplazo: restaura, no inventa) y solo si la página sigue como la dejó ese cambio.
 */
export async function deshacerReemplazo(s: SesionWp, original: { buscar: string; reemplazar: string }, respaldo: RespaldoTexto): Promise<{ ok: boolean; detalle: string }> {
  const postId = respaldo.postId;
  if (!postId) return { ok: false, detalle: "Ese cambio no guardó de qué página era: no se puede deshacer solo." };
  const tocado = "La página cambió después de ese cambio: deshacerlo pisaría lo nuevo. Revisala a mano (WordPress y Elementor guardan sus revisiones).";

  if (respaldo.cambios?.length) {
    const doc = await documentoElementor(s, postId);
    if (!doc) return { ok: false, detalle: `La página ${postId} ya no es de Elementor: no se puede deshacer sola.` };
    const anteriores = new Map(respaldo.cambios.map((x) => [`${x.elemento}:${x.campo}`, x.antes]));
    let conflicto = false;
    const { elementos, cambios } = editarTextos(doc.elementos, (v, e, campo) => {
      const antes = anteriores.get(`${e.id}:${campo}`);
      if (antes === undefined) return v;
      const vuelve = textoAnterior(v, antes, original.buscar, original.reemplazar);
      if (vuelve === null) { conflicto = true; return v; }
      return vuelve;
    });
    if (conflicto || cambios.length !== anteriores.size) return { ok: false, detalle: tocado };
    const r = await guardarElementor(s, doc, postId, elementos);
    if (!r.ok) return { ok: false, detalle: r.detalle };
    return { ok: true, detalle: `Página ${postId}: ${cambios.length} texto(s) vueltos a como estaban (Elementor).` };
  }

  if (typeof respaldo.antes !== "string") return { ok: false, detalle: "Ese cambio no guardó el texto anterior: no se puede deshacer solo." };
  const p = await s.get(`/wp-json/wp/v2/pages/${postId}?context=edit&_fields=id,content`);
  const base = p.status === 200 ? "pages" : "posts";
  const q = p.status === 200 ? p : await s.get(`/wp-json/wp/v2/posts/${postId}?context=edit&_fields=id,content`);
  const actual = (q.json as { content?: { raw?: string } } | null)?.content?.raw;
  if (typeof actual !== "string") return { ok: false, detalle: `No encontré la página o entrada ${postId}.` };
  const vuelve = textoAnterior(actual, respaldo.antes, original.buscar, original.reemplazar);
  if (vuelve === null) return { ok: false, detalle: tocado };
  const u = await s.send("POST", `/wp-json/wp/v2/${base}/${postId}`, { content: vuelve });
  if (u.status !== 200) return { ok: false, detalle: `WordPress no guardó (${u.status}).` };
  return { ok: true, detalle: `${base === "pages" ? "Página" : "Entrada"} ${postId} vuelta a como estaba.` };
}

async function guardarElementor(s: SesionWp, doc: { nonce: string; estado: string }, postId: number, elementos: Elemento[]): Promise<{ ok: boolean; detalle: string }> {
  const r = await s.ajax({
    action: "elementor_ajax", _nonce: doc.nonce, editor_post_id: String(postId), initial_document_id: String(postId),
    actions: jsonSinEtiquetas({ g: { action: "save_builder", data: { status: doc.estado, elements: elementos } } }),
  });
  const ok = (r.json as { data?: { responses?: { g?: { success?: boolean } } } })?.data?.responses?.g?.success === true;
  return { ok, detalle: ok ? "" : `Elementor no guardó (${r.status}): ${r.text.replace(/<[^>]+>/g, " ").replace(/ +/g, " ").trim().slice(0, 200)}` };
}

export type CambioContenido =
  | { accion: "quitar_spam"; postId?: number; menuItemId?: number }
  | { accion: "reemplazar_texto"; postId: number; buscar: string; reemplazar: string }
  | { accion: "bajar_administrador"; userId: number };

/** Ejecuta un cambio de contenido. Devuelve lo que cambió y el respaldo. */
export async function cambiarContenido(s: SesionWp, dominio: string, c: CambioContenido): Promise<{ ok: boolean; detalle: string; respaldo?: unknown }> {
  if (c.accion === "quitar_spam" && c.menuItemId) {
    const m = await s.get(`/wp-json/wp/v2/menu-items/${c.menuItemId}?context=edit`);
    const item = m.json as { title?: { raw?: string }; url?: string } | null;
    if (m.status !== 200 || !item) return { ok: false, detalle: `No encontré el ítem de menú ${c.menuItemId}.` };
    // Solo se borra si el ítem ES el spam: un ítem de menú legítimo no trae un bloque oculto con enlace ajeno.
    if (spamOculto(item.title?.raw ?? "", dominio).length === 0) return { ok: false, detalle: "Ese ítem de menú no tiene un bloque oculto con enlaces ajenos: no se toca." };
    const d = await s.send("DELETE", `/wp-json/wp/v2/menu-items/${c.menuItemId}?force=true`);
    if (d.status !== 200) return { ok: false, detalle: `WordPress no borró el ítem (${d.status}).` };
    return { ok: true, detalle: `Ítem de menú ${c.menuItemId} (spam oculto) borrado.`, respaldo: item };
  }

  if (c.accion === "bajar_administrador") {
    // No se borra: pasa a suscriptor, que no puede tocar nada. Si era legítimo, se le devuelve el rol.
    const admins = (await s.get("/wp-json/wp/v2/users?roles=administrator&context=edit&per_page=100&_fields=id,username,email,roles")).json as Array<{ id: number; username?: string; email?: string }> | null;
    const u = admins?.find((x) => x.id === c.userId);
    if (!u) return { ok: false, detalle: `El usuario ${c.userId} no es administrador.` };
    if ((admins?.length ?? 0) < 2) return { ok: false, detalle: "Es el único administrador: no se le saca el rol." };
    const r = await s.send("POST", `/wp-json/wp/v2/users/${c.userId}`, { roles: ["subscriber"] });
    if (r.status !== 200) return { ok: false, detalle: `WordPress no cambió el rol (${r.status}).` };
    return { ok: true, detalle: `Usuario ${u.username} (${c.userId}) pasó de administrador a suscriptor. Para devolverle el rol: Usuarios → editar → Administrador.`, respaldo: { userId: c.userId, username: u.username, rolAnterior: "administrator" } };
  }

  const postId = c.postId;
  if (!postId) return { ok: false, detalle: "Falta postId o menuItemId." };
  const cambiar = (v: string) => (c.accion === "quitar_spam" ? quitarOcultos(v, dominio) : v.split(c.buscar).join(c.reemplazar));

  const freno = (textos: string[]) => (c.accion === "reemplazar_texto" ? frenoReemplazo(textos, c.buscar, c.reemplazar) : null);
  const nada = (donde: string) => `No había nada para cambiar en ${donde}.${c.accion === "reemplazar_texto" && /&lt;|&gt;/.test(c.buscar) ? " Escribí < y > tal cual, no &lt; ni &gt;." : ""}`;

  const doc = await documentoElementor(s, postId);
  if (doc) {
    const textos: string[] = [];
    editarTextos(doc.elementos, (v) => { textos.push(v); return v; });
    const f = freno(textos);
    if (f) return { ok: false, detalle: f };
    const { elementos, cambios } = editarTextos(doc.elementos, (v) => cambiar(v));
    if (cambios.length === 0) return { ok: false, detalle: nada("esa página de Elementor") };
    const r = await guardarElementor(s, doc, postId, elementos);
    if (!r.ok) return { ok: false, detalle: r.detalle, respaldo: { postId, elementos: doc.elementos } };
    // Verificación: se vuelve a leer y el cambio tiene que estar.
    const despues = await documentoElementor(s, postId);
    const quedo = despues ? editarTextos(despues.elementos, (v) => cambiar(v)).cambios.length === 0 : false;
    return {
      ok: quedo,
      detalle: quedo
        ? `Página ${postId}: ${cambios.length} texto(s) cambiados en Elementor (${cambios.map((x) => x.elemento).join(", ")}). Elementor guardó una revisión.`
        : `Elementor dijo que guardó pero al releer el cambio no está.`,
      respaldo: { postId, cambios: cambios.map((x) => ({ elemento: x.elemento, campo: x.campo, antes: x.antes })) },
    };
  }

  const p = await s.get(`/wp-json/wp/v2/pages/${postId}?context=edit&_fields=id,content`);
  const base = p.status === 200 ? "pages" : "posts";
  const q = p.status === 200 ? p : await s.get(`/wp-json/wp/v2/posts/${postId}?context=edit&_fields=id,content`);
  const antes = (q.json as { content?: { raw?: string } } | null)?.content?.raw;
  if (typeof antes !== "string") return { ok: false, detalle: `No encontré la página o entrada ${postId}.` };
  const f = freno([antes]);
  if (f) return { ok: false, detalle: f };
  const despues = cambiar(antes);
  if (despues === antes) return { ok: false, detalle: nada("esa página") };
  const u = await s.send("POST", `/wp-json/wp/v2/${base}/${postId}`, { content: despues });
  if (u.status !== 200) return { ok: false, detalle: `WordPress no guardó (${u.status}).`, respaldo: { postId, antes } };
  return { ok: true, detalle: `${base === "pages" ? "Página" : "Entrada"} ${postId} actualizada (WordPress guarda la revisión).`, respaldo: { postId, antes } };
}
