// Publicación directa en LinkedIn, en la ficha de Google y en YouTube (plan 30/11, etapa 6). La usa el despacho solo
// para un cliente en modo «directo» que además tenga esa red elegida en su ficha (metadata.publicarEn): sin eso, la red
// sigue saliendo por Make como siempre.
//
// Las conexiones viven en ads_connections con platform «publicar_linkedin», «publicar_google» y «publicar_youtube»: es la
// tabla que el rol de solo lectura no deja ver con claves. LinkedIn y Google dan acceso a todas las páginas o fichas que
// administra quien conecta; en YouTube cada conexión es UN canal.
//
// Apps: «LMTM Publicaciones» en LinkedIn y en Google Cloud (proyecto lmtm-publicaciones). Faltan en Railway
// LINKEDIN_PUBLICAR_CLIENT_ID/SECRET y GOOGLE_PUBLICAR_CLIENT_ID/SECRET.
import { timingSafeEqual } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { adsConnections } from "@paperclipai/db";
import type { Destino } from "./despacho.js";
import { archivosDe, firmar, linkDePieza, type Archivo } from "./publicar-meta.js";

export type RedPropia = "linkedin" | "google" | "youtube" | "tiktok";
export const REDES_PROPIAS: RedPropia[] = ["linkedin", "google", "youtube", "tiktok"];
export const esRedPropia = (r: unknown): r is RedPropia => REDES_PROPIAS.includes(r as RedPropia);
const NOMBRE: Record<RedPropia, string> = { linkedin: "LinkedIn", google: "Google", youtube: "YouTube", tiktok: "TikTok" };

const G = "https://www.googleapis.com/auth";
const CFG: Record<RedPropia, { auth: string; token: string; scopes: string[]; env: string }> = {
  linkedin: { auth: "https://www.linkedin.com/oauth/v2/authorization", token: "https://www.linkedin.com/oauth/v2/accessToken", scopes: ["w_organization_social", "rw_organization_admin"], env: "LINKEDIN_PUBLICAR" },
  google: { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scopes: ["openid", "email", `${G}/business.manage`], env: "GOOGLE_PUBLICAR" },
  youtube: { auth: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scopes: [`${G}/youtube.upload`, `${G}/youtube.readonly`], env: "GOOGLE_PUBLICAR" },
  // TikTok llama «client_key» al id de la app y separa los permisos con coma.
  tiktok: { auth: "https://www.tiktok.com/v2/auth/authorize/", token: "https://open.tiktokapis.com/v2/oauth/token/", scopes: ["user.info.basic", "video.publish"], env: "TIKTOK_PUBLICAR" },
};

const pausa = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const app = (red: RedPropia) => ({ id: process.env[`${CFG[red].env}_CLIENT_ID`]?.trim() ?? "", secreto: process.env[`${CFG[red].env}_CLIENT_SECRET`]?.trim() ?? "" });
/** ¿La app de esa red está cargada en el servidor? */
export const appLista = (red: RedPropia): boolean => Boolean(app(red).id && app(red).secreto);

// ── Dónde publica cada cliente ──────────────────────────────────────────────

/** A qué página, ficha o canal va un cliente, y con qué conexión. */
export interface DondePublica { conexion: string; id: string; nombre: string }

/** Puro. Lo elegido en la ficha del cliente, por red. */
export function dondePublica(metadata: unknown): Partial<Record<RedPropia, DondePublica>> {
  const p = (metadata as { publicarEn?: Record<string, Partial<DondePublica> | null> } | null)?.publicarEn ?? {};
  const out: Partial<Record<RedPropia, DondePublica>> = {};
  for (const red of REDES_PROPIAS) {
    const d = p[red];
    if (d && typeof d.conexion === "string" && typeof d.id === "string") out[red] = { conexion: d.conexion, id: d.id, nombre: String(d.nombre ?? d.id) };
  }
  return out;
}

// ── Conectar ────────────────────────────────────────────────────────────────

const vuelta = async () => `${(await import("./guia-contenido.js")).URL_BASE()}/api/integrations/oauth/callback`;
const firmaDeEstado = (red: string, companyId: string, vence: number) => firmar("conectar", `${red}.${companyId}.${vence}`);

/** La dirección donde la persona da el permiso. El estado va firmado y dura 30 minutos: nadie puede colar una cuenta ajena. */
export async function urlParaConectar(red: RedPropia, companyId: string, ahora = Date.now()): Promise<string> {
  if (!appLista(red)) throw new Error(`Faltan ${CFG[red].env}_CLIENT_ID y ${CFG[red].env}_CLIENT_SECRET en el servidor.`);
  const vence = ahora + 30 * 60_000;
  const url = new URL(CFG[red].auth);
  const p: Record<string, string> = {
    [red === "tiktok" ? "client_key" : "client_id"]: app(red).id, redirect_uri: await vuelta(), response_type: "code", scope: CFG[red].scopes.join(red === "tiktok" ? "," : " "),
    state: Buffer.from(JSON.stringify({ platform: `publicar_${red}`, companyId, vence, firma: firmaDeEstado(red, companyId, vence) })).toString("base64url"),
    ...(red === "linkedin" || red === "tiktok" ? {} : { access_type: "offline", prompt: "consent select_account" }),
  };
  for (const [k, v] of Object.entries(p)) url.searchParams.set(k, v);
  return url.toString();
}

/** Puro (salvo el secreto). El estado que vuelve del permiso. null si no lo firmó este servidor o venció. */
export function leerEstado(e: { platform?: unknown; companyId?: unknown; vence?: unknown; firma?: unknown }, ahora = Date.now()): { red: RedPropia; companyId: string } | null {
  const red = String(e.platform ?? "").replace(/^publicar_/, "");
  if (!esRedPropia(red) || typeof e.companyId !== "string" || typeof e.vence !== "number" || typeof e.firma !== "string" || e.vence < ahora) return null;
  const esperada = Buffer.from(firmaDeEstado(red, e.companyId, e.vence));
  const dada = Buffer.from(e.firma);
  return esperada.length === dada.length && timingSafeEqual(esperada, dada) ? { red, companyId: e.companyId } : null;
}

interface Permiso { access_token?: string; refresh_token?: string; expires_in?: number; scope?: string; id_token?: string; open_id?: string; error?: string; error_description?: string }

async function pedirToken(red: RedPropia, cuerpo: Record<string, string>): Promise<Permiso & { access_token: string }> {
  const r = await fetch(CFG[red].token, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ [red === "tiktok" ? "client_key" : "client_id"]: app(red).id, client_secret: app(red).secreto, ...cuerpo }), signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json().catch(() => ({}))) as Permiso;
  if (!r.ok || !j.access_token) throw new Error(`${NOMBRE[red]} no dio el permiso: ${j.error_description ?? j.error ?? r.status}`);
  return j as Permiso & { access_token: string };
}

/** Termina la conexión: canjea el código, averigua de quién es y guarda una fila por cuenta (o refresca la que ya había). */
export async function guardarConexion(db: Db, red: RedPropia, companyId: string, code: string): Promise<string> {
  const t = await pedirToken(red, { code, grant_type: "authorization_code", redirect_uri: await vuelta() });
  if (red !== "linkedin" && !t.refresh_token) throw new Error(`${NOMBRE[red]} no entregó un permiso duradero: volvé a conectar.`);
  let cuenta: { id: string; nombre: string };
  if (red === "youtube") {
    const c = (await llamar<{ items?: Array<{ id: string; snippet?: { title?: string } }> }>(red, t.access_token, "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true")).json.items?.[0];
    if (!c) throw new Error("Esa cuenta de Google no tiene un canal de YouTube.");
    cuenta = { id: c.id, nombre: c.snippet?.title ?? c.id };
  } else if (red === "google") {
    const email = (JSON.parse(Buffer.from((t.id_token ?? "").split(".")[1] ?? "", "base64url").toString() || "{}") as { email?: string }).email;
    if (!email) throw new Error("Google no dijo de qué cuenta es el permiso.");
    cuenta = { id: email, nombre: email };
  } else if (red === "tiktok") {
    if (!t.open_id) throw new Error("TikTok no dijo de qué cuenta es el permiso.");
    const u = (await llamar<{ data?: { user?: { display_name?: string } } }>(red, t.access_token, "https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name")).json.data?.user;
    cuenta = { id: t.open_id, nombre: u?.display_name ?? t.open_id };
  } else {
    const yo = (await paginasDeLinkedin(t.access_token))[0]?.administrador;
    if (!yo) throw new Error("Esa cuenta de LinkedIn no administra ninguna página de empresa.");
    cuenta = { id: yo, nombre: yo.split(":").pop()! };
  }
  const datos = {
    accessToken: t.access_token, ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), expiresAt: new Date(Date.now() + (t.expires_in ?? 3600) * 1000),
    scopes: (t.scope ?? "").split(/[ ,]+/).filter(Boolean), status: "active", lastError: null, updatedAt: new Date(),
  };
  const [ya] = await db.select({ id: adsConnections.id }).from(adsConnections)
    .where(and(eq(adsConnections.companyId, companyId), eq(adsConnections.platform, `publicar_${red}`), eq(adsConnections.tenantId, cuenta.id))).limit(1);
  if (ya) await db.update(adsConnections).set(datos).where(eq(adsConnections.id, ya.id));
  else await db.insert(adsConnections).values({ companyId, platform: `publicar_${red}`, label: `Publicar en ${NOMBRE[red]} · ${cuenta.nombre}`, tenantId: cuenta.id, tokenType: "user", ...datos });
  return cuenta.nombre;
}

/** El permiso vigente de una conexión; lo renueva si venció. LinkedIn dura 60 días y puede no dar forma de renovarlo. */
async function tokenDe(db: Db, red: RedPropia, conexionId: string): Promise<string> {
  const [c] = await db.select().from(adsConnections).where(and(eq(adsConnections.id, conexionId), eq(adsConnections.platform, `publicar_${red}`))).limit(1);
  if (!c) throw new Error(`La conexión de ${NOMBRE[red]} de este cliente ya no existe: elegila de nuevo en su ficha.`);
  if (c.expiresAt && c.expiresAt.getTime() > Date.now() + 2 * 60_000) return c.accessToken;
  if (!c.refreshToken) throw new Error(`El permiso de ${NOMBRE[red]} (${c.label}) venció: hay que volver a conectarlo.`);
  try {
    const t = await pedirToken(red, { grant_type: "refresh_token", refresh_token: c.refreshToken });
    await db.update(adsConnections).set({ accessToken: t.access_token, ...(t.refresh_token ? { refreshToken: t.refresh_token } : {}), expiresAt: new Date(Date.now() + (t.expires_in ?? 3600) * 1000), status: "active", lastError: null, updatedAt: new Date() }).where(eq(adsConnections.id, c.id));
    return t.access_token;
  } catch (e) {
    const motivo = e instanceof Error ? e.message : String(e);
    await db.update(adsConnections).set({ status: "error", lastError: motivo.slice(0, 300), updatedAt: new Date() }).where(eq(adsConnections.id, c.id));
    throw e;
  }
}

// ── Pedidos ─────────────────────────────────────────────────────────────────

/** LinkedIn retira cada versión al año: se cambia con LINKEDIN_VERSION sin tocar el código. */
const VERSION_LINKEDIN = () => process.env.LINKEDIN_VERSION?.trim() || "202611";

async function llamar<T>(red: RedPropia, token: string, url: string, cuerpo?: unknown): Promise<{ json: T; headers: Headers }> {
  const r = await fetch(url, {
    method: cuerpo === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`, ...(cuerpo === undefined ? {} : { "Content-Type": "application/json" }),
      ...(red === "linkedin" ? { "LinkedIn-Version": VERSION_LINKEDIN(), "X-Restli-Protocol-Version": "2.0.0" } : {}),
    },
    body: cuerpo === undefined ? undefined : JSON.stringify(cuerpo), signal: AbortSignal.timeout(60_000),
  });
  const txt = await r.text();
  let json: unknown = null;
  try { json = txt ? JSON.parse(txt) : null; } catch { /* respuesta sin JSON */ }
  if (!r.ok) {
    const e = json as { message?: string; error?: { message?: string } | string } | null;
    const detalle = e?.message ?? (typeof e?.error === "object" ? e.error.message : e?.error) ?? txt;
    throw new Error(`${NOMBRE[red]} respondió ${r.status}: ${String(detalle).replace(/\s+/g, " ").slice(0, 300)}`);
  }
  const tk = red === "tiktok" ? (json as { error?: { code?: string; message?: string } } | null)?.error : null;
  if (tk?.code && tk.code !== "ok") throw new Error(`TikTok respondió ${tk.code}: ${String(tk.message ?? "").slice(0, 300)}`);
  return { json: json as T, headers: r.headers };
}

// ── Qué páginas, fichas y canales alcanza cada conexión ─────────────────────

async function paginasDeLinkedin(token: string): Promise<Array<{ id: string; nombre: string; administrador: string }>> {
  const PUEDEN = ["ADMINISTRATOR", "CONTENT_ADMINISTRATOR", "CONTENT_ADMIN"];
  const roles: Array<{ role: string; organization: string; roleAssignee: string }> = [];
  for (let start = 0; start < 1000; start += 100) {
    const { json } = await llamar<{ elements?: typeof roles }>("linkedin", token, `https://api.linkedin.com/rest/organizationAcls?q=roleAssignee&state=APPROVED&count=100&start=${start}`);
    roles.push(...(json.elements ?? []));
    if ((json.elements ?? []).length < 100) break;
  }
  const mias = [...new Map(roles.filter((r) => PUEDEN.includes(r.role)).map((r) => [r.organization, r])).values()];
  const out: Array<{ id: string; nombre: string; administrador: string }> = [];
  for (let i = 0; i < mias.length; i += 50) {
    const lote = mias.slice(i, i + 50);
    const { json } = await llamar<{ results?: Record<string, { localizedName?: string }> }>("linkedin", token, `https://api.linkedin.com/rest/organizations?ids=List(${lote.map((r) => r.organization.split(":").pop()).join(",")})`);
    for (const r of lote) out.push({ id: r.organization, nombre: json.results?.[r.organization.split(":").pop()!]?.localizedName ?? r.organization, administrador: r.roleAssignee });
  }
  return out;
}

async function fichasDeGoogle(token: string): Promise<Array<{ id: string; nombre: string }>> {
  const cuentas: string[] = [];
  let pagina = "";
  do {
    const { json } = await llamar<{ accounts?: Array<{ name: string }>; nextPageToken?: string }>("google", token, `https://mybusinessaccountmanagement.googleapis.com/v1/accounts?pageSize=20${pagina ? `&pageToken=${encodeURIComponent(pagina)}` : ""}`);
    cuentas.push(...(json.accounts ?? []).map((a) => a.name));
    pagina = json.nextPageToken ?? "";
  } while (pagina);
  const out = new Map<string, { id: string; nombre: string }>();
  for (const cuenta of cuentas) {
    do {
      const { json } = await llamar<{ locations?: Array<{ name: string; title?: string; storefrontAddress?: { addressLines?: string[]; locality?: string } }>; nextPageToken?: string }>("google", token,
        `https://mybusinessbusinessinformation.googleapis.com/v1/${cuenta}/locations?readMask=name,title,storefrontAddress&pageSize=100${pagina ? `&pageToken=${encodeURIComponent(pagina)}` : ""}`);
      for (const l of json.locations ?? []) {
        const donde = [l.storefrontAddress?.addressLines?.[0], l.storefrontAddress?.locality].filter(Boolean).join(", ");
        // La misma ficha puede estar en dos grupos: alcanza con uno.
        if (!out.has(l.name)) out.set(l.name, { id: `${cuenta}/${l.name}`, nombre: `${l.title ?? l.name}${donde ? ` (${donde})` : ""}` });
      }
      pagina = json.nextPageToken ?? "";
    } while (pagina);
  }
  return [...out.values()];
}

export interface DestinoPosible extends DondePublica { cuenta: string }

/** Todo lo que se puede elegir para una red, con sus conexiones. Una que falla no tapa a las otras. */
export async function destinosPosibles(db: Db, companyId: string, red: RedPropia): Promise<{ destinos: DestinoPosible[]; errores: string[] }> {
  const conexiones = await db.select({ id: adsConnections.id, label: adsConnections.label, cuenta: adsConnections.tenantId }).from(adsConnections)
    .where(and(eq(adsConnections.companyId, companyId), eq(adsConnections.platform, `publicar_${red}`)));
  const destinos: DestinoPosible[] = [];
  const errores: string[] = [];
  for (const c of conexiones) {
    const cuenta = c.label.replace(/^Publicar en \w+ · /, "");
    try {
      const t = await tokenDe(db, red, c.id);
      const lista = red === "linkedin" ? await paginasDeLinkedin(t) : red === "google" ? await fichasDeGoogle(t) : [{ id: c.cuenta!, nombre: cuenta }];
      destinos.push(...lista.map((d) => ({ conexion: c.id, id: d.id, nombre: d.nombre, cuenta })));
    } catch (e) {
      errores.push(`${cuenta}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { destinos: destinos.sort((a, b) => a.nombre.localeCompare(b.nombre, "es")), errores };
}

// ── Textos ──────────────────────────────────────────────────────────────────

/** Puro. El copy para LinkedIn: escapa lo que su formato usa como marca y deja los hashtags como hashtags. */
export function textoParaLinkedin(copy: string): string {
  return copy.split(/(#[\p{L}\p{N}_]+)/u).map((x, i) => (i % 2 ? x : x.replace(/[\\|{}@[\]()<>#*_~]/g, "\\$&"))).join("");
}

/** Puro. El título de YouTube: la primera línea del copy con letras, sin los signos que no acepta, hasta 100. */
export function tituloParaYoutube(copy: string): string {
  const linea = copy.split("\n").map((l) => l.replace(/[<>]/g, "").replace(/#[\p{L}\p{N}_]+/gu, "").replace(/\s+/g, " ").trim()).find((l) => /\p{L}{2}/u.test(l)) ?? "";
  if (linea.length <= 100) return linea;
  const corte = linea.slice(0, 100);
  return corte.slice(0, Math.max(corte.lastIndexOf(" "), 60)).trim();
}

/** Puro. Recorta a un tope de bytes sin partir un carácter. */
export function hastaBytes(texto: string, tope: number): string {
  if (Buffer.byteLength(texto) <= tope) return texto;
  let s = texto;
  while (Buffer.byteLength(s) > tope) s = s.slice(0, Math.max(0, s.length - Math.ceil((Buffer.byteLength(s) - tope) / 4) - 1));
  return s.replace(/[\uD800-\uDBFF]$/, "");
}

/** Puro. Por qué un copy no entra en una red, o null. No se recorta solo: se publicaría algo que nadie aprobó. */
export function noEntra(red: RedPropia, copy: string): string | null {
  const tope = red === "linkedin" ? 3000 : red === "google" ? 1500 : red === "tiktok" ? 2200 : null;
  return tope && copy.length > tope ? `El copy tiene ${copy.length} caracteres y ${NOMBRE[red]} acepta ${tope}.` : null;
}

// ── La pieza, de a pedazos ──────────────────────────────────────────────────

async function tamano(fileId: string): Promise<{ total: number; mime: string }> {
  const { drive } = await import("./contenido-drive.js");
  const f = await drive<{ size?: string; mimeType?: string }>(`files/${encodeURIComponent(fileId)}?fields=size,mimeType&supportsAllDrives=true`);
  if (!Number(f.size)) throw new Error("Drive no dice cuánto pesa la pieza.");
  return { total: Number(f.size), mime: f.mimeType ?? "video/mp4" };
}

/** Un pedazo del archivo (los dos extremos incluidos): un video largo no entra entero en la memoria del servidor. */
async function pedazo(fileId: string, desde: number, hasta: number): Promise<Uint8Array<ArrayBuffer>> {
  const { token } = await import("./contenido-drive.js");
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, { headers: { Authorization: `Bearer ${await token()}`, Range: `bytes=${desde}-${hasta}` }, signal: AbortSignal.timeout(180_000) });
  const b = new Uint8Array(await r.arrayBuffer());
  if (!r.ok || b.byteLength !== hasta - desde + 1) throw new Error(`Drive no entregó la pieza completa (${r.status}).`);
  return b;
}

// ── LinkedIn ────────────────────────────────────────────────────────────────

/** Espera a que LinkedIn termine de procesar una imagen o un video: cada 5 s, hasta 6 minutos. */
async function esperarEnLinkedin(token: string, tipo: "images" | "videos", urn: string): Promise<void> {
  for (let i = 0; i < 72; i++) {
    const { json } = await llamar<{ status?: string }>("linkedin", token, `https://api.linkedin.com/rest/${tipo}/${encodeURIComponent(urn)}`);
    if (json.status === "AVAILABLE") return;
    if (json.status === "PROCESSING_FAILED") throw new Error("LinkedIn no pudo procesar la pieza.");
    await pausa(5_000);
  }
  throw new Error("LinkedIn no terminó de procesar la pieza en 6 minutos.");
}

async function imagenEnLinkedin(token: string, pagina: string, a: Archivo): Promise<string> {
  const { json } = await llamar<{ value: { uploadUrl: string; image: string } }>("linkedin", token, "https://api.linkedin.com/rest/images?action=initializeUpload", { initializeUploadRequest: { owner: pagina } });
  const { bajarDeDrive } = await import("./contenido-drive.js");
  const { bytes } = await bajarDeDrive(a.id);
  const r = await fetch(json.value.uploadUrl, { method: "PUT", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/octet-stream" }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(180_000) });
  if (!r.ok) throw new Error(`LinkedIn no recibió la imagen (${r.status}).`);
  await esperarEnLinkedin(token, "images", json.value.image);
  return json.value.image;
}

async function videoEnLinkedin(token: string, pagina: string, a: Archivo): Promise<string> {
  const { total } = await tamano(a.id);
  const { json } = await llamar<{ value: { video: string; uploadToken?: string; uploadInstructions: Array<{ uploadUrl: string; firstByte: number; lastByte: number }> } }>("linkedin", token, "https://api.linkedin.com/rest/videos?action=initializeUpload",
    { initializeUploadRequest: { owner: pagina, fileSizeBytes: total, uploadCaptions: false, uploadThumbnail: false } });
  const partes: string[] = [];
  for (const p of json.value.uploadInstructions) {
    const r = await fetch(p.uploadUrl, { method: "PUT", headers: { "Content-Type": "application/octet-stream" }, body: await pedazo(a.id, p.firstByte, p.lastByte), signal: AbortSignal.timeout(180_000) });
    const etag = r.headers.get("etag")?.replace(/^"|"$/g, "");
    if (!r.ok || !etag) throw new Error(`LinkedIn no recibió una parte del video (${r.status}).`);
    partes.push(etag);
  }
  await llamar("linkedin", token, "https://api.linkedin.com/rest/videos?action=finalizeUpload", { finalizeUploadRequest: { video: json.value.video, uploadToken: json.value.uploadToken ?? "", uploadedPartIds: partes } });
  await esperarEnLinkedin(token, "videos", json.value.video);
  return json.value.video;
}

async function enLinkedin(token: string, pagina: string, d: Destino, copy: string, archivos: Archivo[]): Promise<{ id: string; link: string }> {
  let content: unknown;
  if (d.forma === "video") {
    const v = archivos.find((a) => a.video);
    if (!v) throw new Error("La pieza no es un video.");
    content = { media: { title: tituloParaYoutube(copy), id: await videoEnLinkedin(token, pagina, v) } };
  } else if (d.forma !== "texto") {
    const fotos = archivos.filter((a) => !a.video).slice(0, d.forma === "carrusel" ? 20 : 1);
    if (!fotos.length) throw new Error("La pieza no tiene imágenes.");
    const ids: string[] = [];
    for (const f of fotos) ids.push(await imagenEnLinkedin(token, pagina, f));
    content = ids.length > 1 ? { multiImage: { images: ids.map((id) => ({ id })) } } : { media: { id: ids[0] } };
  }
  const { headers } = await llamar("linkedin", token, "https://api.linkedin.com/rest/posts", {
    author: pagina, commentary: textoParaLinkedin(copy), visibility: "PUBLIC", distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
    ...(content ? { content } : {}), lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false,
  });
  const id = headers.get("x-restli-id");
  if (!id) throw new Error("LinkedIn aceptó el posteo pero no dijo cuál es: revisá la página antes de volver a mandarlo.");
  return { id, link: `https://www.linkedin.com/feed/update/${id}` };
}

// ── Ficha de Google ─────────────────────────────────────────────────────────

async function enGoogle(token: string, ficha: string, d: Destino, copy: string, archivos: Archivo[], link: (a: Archivo) => string): Promise<{ id: string; link: string | null }> {
  const foto = d.forma === "foto" ? archivos.find((a) => !a.video) : undefined;
  if (d.forma === "foto" && !foto) throw new Error("La pieza no tiene imágenes.");
  const { json } = await llamar<{ name: string; state?: string; searchUrl?: string }>("google", token, `https://mybusiness.googleapis.com/v4/${ficha}/localPosts`,
    { languageCode: "es-AR", topicType: "STANDARD", summary: copy, ...(foto ? { media: [{ mediaFormat: "PHOTO", sourceUrl: link(foto) }] } : {}) });
  // Google lo revisa después de aceptarlo: un teléfono en el texto, por ejemplo, lo rechaza.
  let p = json;
  for (let i = 0; i < 6 && p.state === "PROCESSING"; i++) {
    await pausa(10_000);
    p = (await llamar<typeof json>("google", token, `https://mybusiness.googleapis.com/v4/${json.name}`)).json;
  }
  if (p.state === "REJECTED") throw new Error("Google rechazó la novedad por sus políticas (suele ser por un teléfono en el texto o por la imagen).");
  return { id: json.name, link: p.searchUrl ?? null };
}

// ── YouTube ─────────────────────────────────────────────────────────────────

const PEDAZO = 16 * 1024 * 1024; // tiene que ser múltiplo de 256 KB

/** Puro. Desde qué byte seguir según la respuesta 308 de YouTube. Sin «Range», no recibió nada. */
export const seguirDesde = (range: string | null): number => { const m = /-(\d+)$/.exec(range ?? ""); return m ? Number(m[1]) + 1 : 0; };

async function enYoutube(token: string, copy: string, archivos: Archivo[], privado = false): Promise<{ id: string; link: string }> {
  const v = archivos.find((a) => a.video);
  if (!v) throw new Error("La pieza no es un video.");
  const titulo = tituloParaYoutube(copy);
  if (!titulo) throw new Error("El copy no tiene una primera línea que sirva de título.");
  const { total, mime } = await tamano(v.id);
  const inicio = await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet%2Cstatus", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8", "X-Upload-Content-Length": String(total), "X-Upload-Content-Type": mime },
    body: JSON.stringify({ snippet: { title: titulo, description: hastaBytes(copy.replace(/[<>]/g, ""), 5000) }, status: { privacyStatus: privado ? "private" : "public", selfDeclaredMadeForKids: false } }),
    signal: AbortSignal.timeout(60_000),
  });
  const sesion = inicio.headers.get("location");
  if (!inicio.ok || !sesion) throw new Error(`YouTube no aceptó el video (${inicio.status}): ${(await inicio.text()).replace(/\s+/g, " ").slice(0, 300)}`);
  const poner = (rango: string, cuerpo?: Uint8Array<ArrayBuffer>) => fetch(sesion, { method: "PUT", redirect: "manual", headers: { Authorization: `Bearer ${token}`, "Content-Range": rango, ...(cuerpo ? { "Content-Type": mime } : {}) }, body: cuerpo ?? new Uint8Array(0), signal: AbortSignal.timeout(300_000) });
  let desde = 0;
  let cortes = 0;
  for (;;) {
    const hasta = Math.min(desde + PEDAZO, total) - 1;
    // Si ya llegó todo y falta la respuesta final, se pregunta el estado en vez de mandar un pedazo vacío.
    const cuerpo = desde < total ? await pedazo(v.id, desde, hasta) : undefined;
    let r = await poner(cuerpo ? `bytes ${desde}-${hasta}/${total}` : `bytes */${total}`, cuerpo).catch(() => null);
    if (!r || r.status >= 500) {
      if (++cortes > 5) throw new Error("YouTube cortó la subida cinco veces.");
      await pausa(1000 * 2 ** cortes);
      r = await poner(`bytes */${total}`).catch(() => null);
      if (!r || r.status >= 500) continue;
    }
    if (r.status === 308) {
      const sigue = seguirDesde(r.headers.get("range"));
      if (sigue <= desde && ++cortes > 5) throw new Error("YouTube no avanza con la subida.");
      desde = sigue;
      continue;
    }
    const txt = await r.text();
    if (!r.ok) throw new Error(`YouTube rechazó el video (${r.status}): ${txt.replace(/\s+/g, " ").slice(0, 300)}`);
    const id = (JSON.parse(txt) as { id?: string }).id;
    if (!id) throw new Error("YouTube recibió el video pero no dijo cuál es: revisá el canal antes de volver a mandarlo.");
    return { id, link: `https://youtu.be/${id}` };
  }
}

// ── TikTok ──────────────────────────────────────────────────────────────────

const TT = "https://open.tiktokapis.com/v2/post/publish";

/** Lo que la persona elige antes de cada posteo. TikTok exige que lo elija ella: ningún valor por defecto. */
export interface OpcionesTiktok { privacidad: string; comentarios: boolean; duo: boolean; stitch: boolean; marcaPropia: boolean; pagado: boolean }
export interface CreadorTiktok { apodo: string; usuario: string; avatar: string | null; privacidades: string[]; sinComentarios: boolean; sinDuo: boolean; sinStitch: boolean; maxSegundos: number }

/** La cuenta de TikTok elegida en la ficha: quién es y qué le deja elegir TikTok hoy. Se pide cada vez que se abre la pantalla. */
export async function creadorDeTiktok(db: Db, metadata: unknown): Promise<CreadorTiktok> {
  const donde = dondePublica(metadata).tiktok;
  if (!donde) throw new Error("TikTok no está elegido en la ficha del cliente.");
  const d = (await llamar<{ data?: { creator_nickname?: string; creator_username?: string; creator_avatar_url?: string; privacy_level_options?: string[]; comment_disabled?: boolean; duet_disabled?: boolean; stitch_disabled?: boolean; max_video_post_duration_sec?: number } }>("tiktok", await tokenDe(db, "tiktok", donde.conexion), `${TT}/creator_info/query/`, {})).json.data ?? {};
  return { apodo: d.creator_nickname ?? donde.nombre, usuario: d.creator_username ?? "", avatar: d.creator_avatar_url ?? null, privacidades: d.privacy_level_options ?? [], sinComentarios: d.comment_disabled === true, sinDuo: d.duet_disabled === true, sinStitch: d.stitch_disabled === true, maxSegundos: d.max_video_post_duration_sec ?? 0 };
}

/** Puro. Por qué esas opciones no se pueden mandar, o null. Son las reglas de TikTok para contenido comercial. */
export function opcionesInvalidas(o: OpcionesTiktok | undefined, permitidas?: string[]): string | null {
  if (!o || !o.privacidad) return "Falta elegir quién puede ver el video en TikTok.";
  if (permitidas && !permitidas.includes(o.privacidad)) return "Esa cuenta de TikTok no permite esa privacidad.";
  if (o.pagado && o.privacidad === "SELF_ONLY") return "El contenido de marca pagado no puede ser privado.";
  return null;
}

async function enTiktok(token: string, copy: string, archivos: Archivo[], link: (a: Archivo) => string, o: OpcionesTiktok | undefined): Promise<{ id: string; link: string | null }> {
  const v = archivos.find((a) => a.video);
  if (!v) throw new Error("La pieza no es un video.");
  const mal = opcionesInvalidas(o);
  if (mal || !o) throw new Error(mal ?? "Faltan las opciones de TikTok.");
  // TikTok baja el video de nuestro link: el dominio está verificado en la app (URL properties).
  const ini = await llamar<{ data?: { publish_id?: string } }>("tiktok", token, `${TT}/video/init/`, {
    post_info: { title: copy, privacy_level: o.privacidad, disable_comment: !o.comentarios, disable_duet: !o.duo, disable_stitch: !o.stitch, brand_organic_toggle: o.marcaPropia, brand_content_toggle: o.pagado },
    source_info: { source: "PULL_FROM_URL", video_url: link(v) },
  });
  const id = ini.json.data?.publish_id;
  if (!id) throw new Error("TikTok aceptó el pedido pero no dijo cuál es.");
  for (let i = 0; i < 60; i++) {
    await pausa(5_000);
    const e = (await llamar<{ data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: Array<string | number> } }>("tiktok", token, `${TT}/status/fetch/`, { publish_id: id })).json.data ?? {};
    if (e.status === "FAILED") throw new Error(`TikTok no pudo publicar el video: ${e.fail_reason ?? "sin motivo"}.`);
    if (e.status === "PUBLISH_COMPLETE") { const post = e.publicaly_available_post_id?.[0]; return { id: String(post ?? id), link: null }; }
  }
  throw new Error("TikTok sigue procesando el video después de 5 minutos: revisá la cuenta antes de volver a mandarlo.");
}

// ── Publicar ────────────────────────────────────────────────────────────────

export interface ResultadoRed { ok: boolean; via: "propia"; id?: string; link?: string | null; error?: string }

/** Publica en cada red pedida. Una que falla no frena a las otras: cada una devuelve su resultado. */
export async function publicarEnRedes(db: Db, metadata: unknown, destinos: Destino[], p: { copy: string; piezaLink: string | null; ensayo?: boolean; tiktok?: OpcionesTiktok }): Promise<Record<string, ResultadoRed>> {
  const out: Record<string, ResultadoRed> = {};
  const elegidas = dondePublica(metadata);
  const { URL_BASE } = await import("./guia-contenido.js");
  const vence = Date.now() + 3_600_000;
  let archivos: Archivo[] | null = null;
  for (const d of destinos) {
    try {
      const red = d.red.toLowerCase();
      const donde = esRedPropia(red) ? elegidas[red] : undefined;
      if (!esRedPropia(red) || !donde) throw new Error(`${d.red} no está elegida en la ficha del cliente.`);
      // El ensayo solo existe donde la red deja subir sin mostrar: YouTube, en privado.
      if (p.ensayo && red !== "youtube") throw new Error(`${d.red} no tiene ensayo: publicaría de verdad.`);
      const largo = noEntra(red, p.copy);
      if (largo) throw new Error(largo);
      archivos ??= d.forma === "texto" ? [] : await archivosDe(p.piezaLink);
      const token = await tokenDe(db, red, donde.conexion);
      const r = red === "linkedin" ? await enLinkedin(token, donde.id, d, p.copy, archivos)
        : red === "google" ? await enGoogle(token, donde.id, d, p.copy, archivos, (a) => linkDePieza(a.id, vence, true, URL_BASE()))
        : red === "tiktok" ? await enTiktok(token, p.copy, archivos, (a) => linkDePieza(a.id, vence, false, URL_BASE()), p.tiktok)
        : await enYoutube(token, p.copy, archivos, p.ensayo === true);
      out[d.red] = { ok: true, via: "propia", ...r };
    } catch (e) {
      out[d.red] = { ok: false, via: "propia", error: e instanceof Error ? e.message : String(e) };
    }
  }
  return out;
}
