// Publicación directa en Facebook e Instagram (plan 30/11, etapa 6). La usa el despacho cuando el cliente está en
// modo «directo». Pide permisos que la conexión de Meta de hoy no tiene (pages_manage_posts,
// instagram_content_publish, publish_video): hay que reconectar Meta con /meta/oauth/start?publicar=1.
//
// La pieza está en Drive, que es privado, y Meta la baja de una dirección pública: se le da un link firmado de
// este servidor que dura una hora (ver /api/public/pieza/:firma en routes/public-dashboards.ts).
import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { adsAccountMappings, adsConnections, clients } from "@paperclipai/db";
import { idDePieza } from "./calendario-propio.js";
import type { Destino } from "./despacho.js";

const GRAPH = "https://graph.facebook.com/v21.0";
const HORA = 3_600_000;

async function graph<T>(metodo: "GET" | "POST" | "DELETE", path: string, params: Record<string, string>, token: string): Promise<T> {
  const url = new URL(`${GRAPH}${path}`);
  const cuerpo = new URLSearchParams({ ...params, access_token: token });
  if (metodo === "GET") url.search = cuerpo.toString();
  const r = await fetch(url, { method: metodo, ...(metodo === "GET" ? {} : { body: cuerpo }), signal: AbortSignal.timeout(120_000) });
  const j = (await r.json().catch(() => null)) as (T & { error?: { message?: string } }) | null;
  if (!r.ok || !j || j.error) throw new Error(`Meta ${path.replace(/\d{6,}/g, "…")}: ${String(j?.error?.message ?? r.status).slice(0, 300)}`);
  return j;
}

// ── El link firmado de la pieza ─────────────────────────────────────────────

const secreto = () => {
  const s = process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() || process.env.BETTER_AUTH_SECRET?.trim();
  if (!s) throw new Error("No hay secreto para firmar el link de la pieza.");
  return s;
};
/** Firma de este servidor. La clase separa usos: una firma de pieza no sirve para conectar una cuenta. */
export const firmar = (clase: string, dato: string) => createHmac("sha256", secreto()).update(`${clase}:${dato}`).digest("base64url");
const firma = (dato: string) => firmar("pieza", dato);

/** La dirección pública de un archivo de Drive, válida hasta `vence`. `jpg`: se entrega convertido a JPEG. */
export function linkDePieza(fileId: string, vence: number, jpg: boolean, base: string): string {
  const dato = `${fileId}.${vence}.${jpg ? 1 : 0}`;
  return `${base}/api/public/pieza/${dato}.${firma(dato)}`;
}

/** Puro (salvo el secreto). Lee y verifica un link firmado. null si está vencido o tocado. */
export function leerLinkDePieza(token: string, ahora = Date.now()): { fileId: string; jpg: boolean } | null {
  const m = /^([\w-]{10,})\.(\d{13})\.([01])\.([\w-]{43})$/.exec(token);
  if (!m) return null;
  const esperado = Buffer.from(firma(`${m[1]}.${m[2]}.${m[3]}`));
  const dado = Buffer.from(m[4]!);
  if (esperado.length !== dado.length || !timingSafeEqual(esperado, dado) || Number(m[2]) < ahora) return null;
  return { fileId: m[1]!, jpg: m[3] === "1" };
}

// ── La pieza: uno o varios archivos de Drive ────────────────────────────────

export interface Archivo { id: string; video: boolean }

/** Los archivos de la pieza, en orden de nombre si es una carpeta. */
export async function archivosDe(piezaLink: string | null): Promise<Archivo[]> {
  const pieza = idDePieza(piezaLink);
  if (!pieza) return [];
  const { drive } = await import("./contenido-drive.js");
  if (!pieza.carpeta) {
    const f = await drive<{ id: string; mimeType?: string }>(`files/${encodeURIComponent(pieza.id)}?fields=id,mimeType&supportsAllDrives=true`);
    return [{ id: f.id, video: /^video\//.test(f.mimeType ?? "") }];
  }
  const q = encodeURIComponent(`'${pieza.id}' in parents and trashed = false and (mimeType contains 'image/' or mimeType contains 'video/')`);
  const r = await drive<{ files?: Array<{ id: string; mimeType?: string }> }>(`files?q=${q}&orderBy=name&pageSize=20&fields=files(id,mimeType)&supportsAllDrives=true&includeItemsFromAllDrives=true`);
  return (r.files ?? []).map((f) => ({ id: f.id, video: /^video\//.test(f.mimeType ?? "") }));
}

// ── La página y sus permisos ────────────────────────────────────────────────

/**
 * Puro. En qué página se publica: la cargada en la ficha (paginaMeta) o la única de sus cuentas de anuncios. Con varias y
 * ninguna elegida no se adivina: IMPERIA y LMTM tienen dos, y se publicaría en la equivocada.
 */
export function paginaParaPublicar(deMapeos: Array<string | null>, metadata: unknown): { pagina: string } | { motivo: string } {
  const elegida = (metadata as { paginaMeta?: unknown } | null)?.paginaMeta;
  if (typeof elegida === "string" && elegida) return { pagina: elegida };
  const todas = [...new Set(deMapeos.filter((p): p is string => !!p))];
  if (todas.length === 1) return { pagina: todas[0]! };
  return { motivo: todas.length ? `El cliente tiene ${todas.length} páginas de Meta y no hay una elegida para publicar.` : "El cliente no tiene una página de Meta conectada." };
}

/** La página de Meta del cliente con su token de página y su cuenta de Instagram, si tiene. */
async function credenciales(db: Db, clientId: string, pagina?: string): Promise<{ pageId: string; nombre: string; token: string; tokenUsuario: string; ig: string | null; igNombre: string | null }> {
  const [maps, [c], conexiones] = await Promise.all([
    db.select({ pageId: adsAccountMappings.pageId, conexion: adsAccountMappings.connectionId }).from(adsAccountMappings)
      .where(and(eq(adsAccountMappings.clientId, clientId), eq(adsAccountMappings.platform, "meta"))),
    db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1),
    db.select({ id: adsConnections.id, token: adsConnections.accessToken }).from(adsConnections).where(eq(adsConnections.platform, "meta")),
  ]);
  const r = pagina ? { pagina } : paginaParaPublicar(maps.map((m) => m.pageId), c?.metadata);
  if ("motivo" in r) throw new Error(r.motivo);
  // La conexión de sus anuncios primero; si esa no administra la página, se prueba con las otras (hay clientes repartidos en dos usuarios).
  const suya = maps.find((m) => m.pageId === r.pagina)?.conexion;
  let ultimo: unknown = null;
  for (const con of [...conexiones].sort((a, b) => Number(b.id === suya) - Number(a.id === suya))) {
    try {
      const p = await graph<{ name?: string; access_token?: string; instagram_business_account?: { id?: string; username?: string } }>("GET", `/${r.pagina}`, { fields: "name,access_token,instagram_business_account{id,username}" }, con.token);
      if (p.access_token) return { pageId: r.pagina, nombre: p.name ?? r.pagina, token: p.access_token, tokenUsuario: con.token, ig: p.instagram_business_account?.id ?? null, igNombre: p.instagram_business_account?.username ?? null };
    } catch (e) { ultimo = e; }
  }
  throw new Error(`La conexión de Meta no administra esa página${ultimo instanceof Error ? ` (${ultimo.message})` : ""}.`);
}

// ── Quién puede publicar (solo lectura) ─────────────────────────────────────

export interface PermisoDeRed { ok: boolean; cuenta: string | null; motivo: string | null }

/** Puro. ¿Ese permiso alcanza a esa página o cuenta? Meta lo da para todas o para una lista. */
export function permisoAlcanza(d: { scopes?: string[]; granular_scopes?: Array<{ scope: string; target_ids?: string[] }> }, permiso: string, id: string): boolean {
  if (!d.scopes?.includes(permiso)) return false;
  const g = d.granular_scopes?.find((x) => x.scope === permiso);
  return !g?.target_ids || g.target_ids.includes(id);
}

/**
 * Si un cliente puede publicar en Facebook e Instagram, preguntándole a Meta y sin publicar nada. La lista que guarda la
 * conexión es la que se PIDIÓ: quien conecta puede destildar permisos o páginas, y eso solo lo sabe Meta.
 */
export async function permisosDeMeta(db: Db, clientId: string, vistos: Map<string, Promise<Parameters<typeof permisoAlcanza>[0]>> = new Map()): Promise<{ facebook: PermisoDeRed; instagram: PermisoDeRed }> {
  let c: Awaited<ReturnType<typeof credenciales>>;
  try {
    c = await credenciales(db, clientId);
  } catch (e) {
    const no = { ok: false, cuenta: null, motivo: e instanceof Error ? e.message : String(e) };
    return { facebook: no, instagram: no };
  }
  const deLaApp = `${process.env.META_APP_ID?.trim()}|${process.env.META_APP_SECRET?.trim()}`;
  if (!vistos.has(c.tokenUsuario)) vistos.set(c.tokenUsuario, graph<{ data?: Parameters<typeof permisoAlcanza>[0] }>("GET", "/debug_token", { input_token: c.tokenUsuario }, deLaApp).then((r) => r.data ?? {}));
  const d = await vistos.get(c.tokenUsuario)!;
  const facebook: PermisoDeRed = permisoAlcanza(d, "pages_manage_posts", c.pageId) ? { ok: true, cuenta: c.nombre, motivo: null } : { ok: false, cuenta: c.nombre, motivo: "Al conectar Meta no se dio permiso de publicar en esta página." };
  if (!c.ig) return { facebook, instagram: { ok: false, cuenta: null, motivo: "La página no tiene una cuenta de Instagram profesional vinculada." } };
  // Esta consulta pide el mismo permiso que publicar: si contesta, se puede.
  const instagram = await graph<{ data?: Array<{ quota_usage?: number }> }>("GET", `/${c.ig}/content_publishing_limit`, { fields: "quota_usage" }, c.token)
    .then((): PermisoDeRed => ({ ok: true, cuenta: c.igNombre, motivo: null }), (e): PermisoDeRed => ({ ok: false, cuenta: c.igNombre, motivo: e instanceof Error ? e.message : String(e) }));
  return { facebook, instagram };
}

// ── Facebook ────────────────────────────────────────────────────────────────

async function enFacebook(c: { pageId: string; token: string }, d: Destino, copy: string, archivos: Archivo[], link: (a: Archivo) => string, largo: boolean, ensayo: boolean): Promise<{ id: string }> {
  // El ensayo sube todo sin publicar y lo borra: en Facebook no queda nada y nadie lo ve.
  const borrar = async (id: string) => { await graph("DELETE", `/${id}`, {}, c.token); return { id }; };
  if (ensayo && d.forma === "texto") throw new Error("Un posteo de solo texto no tiene nada para ensayar.");
  if (d.forma === "texto") return graph("POST", `/${c.pageId}/feed`, { message: copy }, c.token);
  if (d.forma === "video") {
    const v = archivos.find((a) => a.video);
    if (!v) throw new Error("La pieza no es un video.");
    if (largo) {
      const r = await graph<{ id: string }>("POST", `/${c.pageId}/videos`, { file_url: link(v), description: copy, ...(ensayo ? { published: "false" } : {}) }, c.token);
      return ensayo ? borrar(r.id) : r;
    }
    const ini = await graph<{ video_id: string; upload_url: string }>("POST", `/${c.pageId}/video_reels`, { upload_phase: "start" }, c.token);
    const sub = await fetch(ini.upload_url, { method: "POST", headers: { Authorization: `OAuth ${c.token}`, file_url: link(v) }, signal: AbortSignal.timeout(300_000) });
    if (!sub.ok) throw new Error(`Meta no pudo bajar el video (${sub.status}).`);
    await graph("POST", `/${c.pageId}/video_reels`, { upload_phase: "finish", video_id: ini.video_id, video_state: ensayo ? "DRAFT" : "PUBLISHED", description: copy }, c.token);
    return ensayo ? borrar(ini.video_id) : { id: ini.video_id };
  }
  const fotos = archivos.filter((a) => !a.video);
  if (!fotos.length) throw new Error("La pieza no tiene imágenes.");
  if (d.forma === "foto" || fotos.length === 1) {
    const r = await graph<{ id: string; post_id?: string }>("POST", `/${c.pageId}/photos`, { url: link(fotos[0]!), caption: copy, ...(ensayo ? { published: "false" } : {}) }, c.token);
    if (ensayo) return borrar(r.id);
    return { id: r.post_id ?? r.id };
  }
  // Varias fotos en un solo posteo: se suben sin publicar y se adjuntan al posteo.
  const adjuntos: Record<string, string> = {};
  for (const [i, f] of fotos.entries()) {
    const r = await graph<{ id: string }>("POST", `/${c.pageId}/photos`, { url: link(f), published: "false" }, c.token);
    adjuntos[`attached_media[${i}]`] = JSON.stringify({ media_fbid: r.id });
  }
  if (ensayo) {
    const subidas = Object.values(adjuntos).map((x) => (JSON.parse(x) as { media_fbid: string }).media_fbid);
    for (const id of subidas) await borrar(id);
    return { id: subidas.join(",") };
  }
  return graph("POST", `/${c.pageId}/feed`, { message: copy, ...adjuntos }, c.token);
}

// ── Instagram ───────────────────────────────────────────────────────────────

/** Espera a que Instagram termine de procesar un contenedor (video, foto o carrusel): una consulta cada 15 s, hasta 5 minutos. */
async function esperarContenedor(id: string, token: string): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const r = await graph<{ status_code?: string }>("GET", `/${id}`, { fields: "status_code" }, token);
    if (r.status_code === "FINISHED") return;
    if (r.status_code === "ERROR" || r.status_code === "EXPIRED") throw new Error(`Instagram no pudo procesar la pieza (${r.status_code}).`);
    await new Promise((ok) => setTimeout(ok, 15_000));
  }
  throw new Error("Instagram no terminó de procesar la pieza en 5 minutos.");
}

async function enInstagram(c: { ig: string; token: string }, d: Destino, copy: string, archivos: Archivo[], link: (a: Archivo) => string, ensayo: boolean): Promise<{ id: string }> {
  const contenedor = (p: Record<string, string>) => graph<{ id: string }>("POST", `/${c.ig}/media`, p, c.token);
  const medio = (a: Archivo): Record<string, string> => (a.video ? { video_url: link(a) } : { image_url: link(a) });
  let id: string;
  if (d.forma === "carrusel" && archivos.length > 1) {
    const hijos: string[] = [];
    for (const a of archivos.slice(0, 20)) {
      const h = await contenedor({ ...medio(a), is_carousel_item: "true", ...(a.video ? { media_type: "VIDEO" } : {}) });
      if (a.video) await esperarContenedor(h.id, c.token);
      hijos.push(h.id);
    }
    id = (await contenedor({ media_type: "CAROUSEL", children: hijos.join(","), caption: copy })).id;
  } else {
    const a = d.forma === "video" ? archivos.find((x) => x.video) : archivos[0];
    if (!a) throw new Error(d.forma === "video" ? "La pieza no es un video." : "La pieza no tiene archivos.");
    const tipo: Record<string, string> = d.forma === "story" ? { media_type: "STORIES" } : a.video ? { media_type: "REELS" } : {};
    id = (await contenedor({ ...medio(a), ...tipo, ...(d.forma === "story" ? {} : { caption: copy }) })).id;
  }
  // También con fotos: el carrusel del 04/12 se publicó sin esperar y Meta contestó «Media ID is not available».
  await esperarContenedor(id, c.token);
  // Ensayo: el contenedor quedó armado y procesado. Sin el paso siguiente no se publica, y vence solo a las 24 horas.
  if (ensayo) return { id };
  return graph("POST", `/${c.ig}/media_publish`, { creation_id: id }, c.token);
}

/** Publica en cada red de Meta pedida. Una red que falla no frena a la otra: cada una devuelve su resultado. */
export async function publicarEnMeta(db: Db, clientId: string, destinos: Destino[], p: { copy: string; piezaLink: string | null; largo: boolean; ensayo?: boolean; pagina?: string }): Promise<Record<string, { ok: boolean; via: "meta"; id?: string; link?: string | null; error?: string }>> {
  const out: Record<string, { ok: boolean; via: "meta"; id?: string; link?: string | null; error?: string }> = {};
  const falla = (e: unknown) => ({ ok: false, via: "meta" as const, error: e instanceof Error ? e.message : String(e) });
  let c: Awaited<ReturnType<typeof credenciales>>;
  let archivos: Archivo[];
  try {
    [c, archivos] = await Promise.all([credenciales(db, clientId, p.pagina), archivosDe(p.piezaLink)]);
  } catch (e) {
    for (const d of destinos) out[d.red] = falla(e);
    return out;
  }
  const { URL_BASE } = await import("./guia-contenido.js");
  const vence = Date.now() + HORA;
  // Instagram solo acepta JPEG; a Facebook se le da el archivo tal cual.
  const link = (jpg: boolean) => (a: Archivo) => linkDePieza(a.id, vence, jpg && !a.video, URL_BASE());
  for (const d of destinos) {
    try {
      if (d.red.toLowerCase() === "instagram") {
        if (!c.ig) throw new Error("La página no tiene una cuenta de Instagram profesional vinculada.");
        const r = await enInstagram({ ig: c.ig, token: c.token }, d, p.copy, archivos, link(true), p.ensayo === true);
        const m = p.ensayo ? null : await graph<{ permalink?: string }>("GET", `/${r.id}`, { fields: "permalink" }, c.token).catch(() => null);
        out[d.red] = { ok: true, via: "meta", id: r.id, link: m?.permalink ?? null };
      } else {
        const r = await enFacebook(c, d, p.copy, archivos, link(false), p.largo, p.ensayo === true);
        out[d.red] = { ok: true, via: "meta", id: r.id, link: p.ensayo ? null : `https://www.facebook.com/${r.id}` };
      }
    } catch (e) {
      out[d.red] = falla(e);
    }
  }
  return out;
}
