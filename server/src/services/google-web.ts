// LMTM-OS: Google Search Console y Google Analytics 4 por cliente (pedido 13/10:
// "agregar una integración con Google Search Console y Google Analytics").
//
// CÓMO ENTRA
// Una persona del equipo aprieta "Conectar" en Integraciones y le da permiso de
// LECTURA a una cuenta de Google que ya tenga acceso a las propiedades de los
// clientes. Se usa el mismo cliente OAuth y la misma vuelta que Google Ads
// (state.platform = "google_web"); el permiso queda en google_web_conexiones.
//
// CÓMO SE SABE QUÉ ES DE QUIÉN
// Por la web cargada en Marca: el sitio de Search Console y la propiedad de GA4
// (por la URL de su flujo web) cuyo dominio es EXACTAMENTE el de la web. Un
// subdominio no alcanza (CHARLOTT tiene de web crm.lmtmas.com: el dominio
// lmtmas.com es de la agencia). Si hay más de una propiedad de GA4 con esa web
// no se elige ninguna. Lo que elige una persona en la ficha no se pisa.
//
// QUÉ SE GUARDA
// web_diario (90 días por día, las dos fuentes en la misma fila, null = esa
// fuente no informó) y web_ranking (28 días: búsquedas con su página, páginas,
// canales, landings, fuentes y eventos). Solo lectura: no se toca nada en Google.
//
// DÍAS INCOMPLETOS
// Search Console publica el dato final con 2-3 días de atraso y GA4 puede
// seguir procesando ayer. Todo lo que compara o decide usa ventanas que
// terminan en hoy-3 (Search Console) y hoy-2 (Analytics). Ver lmtm-os-dia-parcial.

import type { Db } from "@paperclipai/db";
import { clients, googleWebConexiones, seoPosiciones, webDiario, webPropiedades, webRanking } from "@paperclipai/db";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import { diaLocal } from "../avisos/politica.js";
import { dominiosDelCliente } from "./hostinger.js";

export const SCOPES_WEB = [
  "openid",
  "email",
  "https://www.googleapis.com/auth/webmasters.readonly",
  "https://www.googleapis.com/auth/analytics.readonly",
];

const DIA = 86_400_000;
export const sumarDias = (iso: string, n: number) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DIA).toISOString().slice(0, 10);

/** Último día completo de cada fuente, en Buenos Aires. */
export function ultimoDiaCompleto(fuente: "gsc" | "ga", ahora = new Date()): string {
  return sumarDias(diaLocal(ahora), fuente === "gsc" ? -3 : -2);
}

// ── Emparejar por dominio (puro) ─────────────────────────────────────────

/** El dominio de una URL, sin "www.". null si no es una URL. */
export function hostDe(url: string | null | undefined): string | null {
  const u = (url ?? "").trim();
  if (!u) return null;
  if (u.startsWith("sc-domain:")) return u.slice(10).toLowerCase().replace(/^www\./, "") || null;
  try {
    return new URL(/^[a-z]+:\/\//i.test(u) ? u : `https://${u}`).hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

export interface SitioGsc { sitio: string; permiso: string; conexionId: string }
export interface PropiedadGa { propiedad: string; nombre: string; cuenta: string; hosts: string[]; conexionId: string }

/**
 * El sitio de Search Console de una web: mismo dominio exacto. Entre varios,
 * la propiedad de dominio gana a la de prefijo y https a http. Sin permiso
 * verificado no hay datos: no cuenta.
 */
export function elegirSitio(web: string | null, sitios: SitioGsc[]): SitioGsc | null {
  const h = hostDe(web);
  if (!h) return null;
  const candidatos = sitios.filter((s) => s.permiso !== "siteUnverifiedUser" && hostDe(s.sitio) === h);
  const puntaje = (s: SitioGsc) => (s.sitio.startsWith("sc-domain:") ? 2 : s.sitio.startsWith("https://") ? 1 : 0);
  return candidatos.sort((a, b) => puntaje(b) - puntaje(a))[0] ?? null;
}

/** La propiedad de GA4 de una web: la única con un flujo web de ese dominio. Si hay varias, ninguna. */
export function elegirPropiedad(web: string | null, propiedades: PropiedadGa[]): { elegida: PropiedadGa | null; candidatas: PropiedadGa[] } {
  const h = hostDe(web);
  if (!h) return { elegida: null, candidatas: [] };
  const vistas = new Map<string, PropiedadGa>();
  for (const p of propiedades) if (p.hosts.includes(h) && !vistas.has(p.propiedad)) vistas.set(p.propiedad, p);
  const candidatas = [...vistas.values()];
  return { elegida: candidatas.length === 1 ? candidatas[0] : null, candidatas };
}

// ── Google ───────────────────────────────────────────────────────────────

export class ErrorGoogle extends Error {
  constructor(message: string, readonly codigo: "api_apagada" | "sin_permiso" | "revocada" | "otro", readonly status?: number) {
    super(message);
  }
}

/** El mensaje de error de Google, en castellano y con el link si hay que habilitar una API. Puro. */
export function errorDeGoogle(status: number, cuerpo: string): ErrorGoogle {
  let j: { error?: { message?: string; status?: string; details?: Array<{ reason?: string; metadata?: Record<string, string> }> } } = {};
  try { j = JSON.parse(cuerpo); } catch { /* no es JSON */ }
  const det = j.error?.details?.find((d) => d.reason);
  if (det?.reason === "SERVICE_DISABLED") {
    const api = det.metadata?.serviceTitle ?? det.metadata?.service ?? "la API";
    const link = det.metadata?.activationUrl ?? "";
    return new ErrorGoogle(`${api} no está habilitada en el proyecto de Google Cloud. Habilitala acá: ${link}`.trim(), "api_apagada", status);
  }
  if (status === 403 || status === 401) {
    return new ErrorGoogle(`Google no da acceso: ${j.error?.message ?? cuerpo.slice(0, 160)}`, "sin_permiso", status);
  }
  return new ErrorGoogle(`Google respondió ${status}: ${j.error?.message ?? cuerpo.slice(0, 160)}`, "otro", status);
}

function credenciales() {
  const id = process.env.GOOGLE_ADS_CLIENT_ID?.trim();
  const secreto = process.env.GOOGLE_ADS_CLIENT_SECRET?.trim();
  if (!id || !secreto) throw new Error("GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_CLIENT_SECRET no configurados.");
  return { id, secreto };
}

/** Canjea el código del consentimiento. Devuelve el refresh token y la cuenta (del id_token). */
export async function canjearCodigo(code: string, redirectUri: string): Promise<{ refreshToken: string | null; email: string | null; scopes: string[] }> {
  const { id, secreto } = credenciales();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secreto, code, grant_type: "authorization_code", redirect_uri: redirectUri }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json().catch(() => ({}))) as { refresh_token?: string; id_token?: string; scope?: string; error_description?: string; error?: string };
  if (!r.ok) throw new Error(`Google no aceptó el código: ${j.error_description ?? j.error ?? r.status}`);
  let email: string | null = null;
  try {
    email = (JSON.parse(Buffer.from((j.id_token ?? "").split(".")[1] ?? "", "base64url").toString()) as { email?: string }).email ?? null;
  } catch { /* sin id_token */ }
  return { refreshToken: j.refresh_token ?? null, email, scopes: (j.scope ?? "").split(" ").filter(Boolean) };
}

const tokens = new Map<string, { token: string; vence: number }>();

async function tokenDe(c: { id: string; refreshToken: string }): Promise<string> {
  const t = tokens.get(c.id);
  if (t && t.vence > Date.now() + 60_000) return t.token;
  const { id, secreto } = credenciales();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secreto, refresh_token: c.refreshToken, grant_type: "refresh_token" }),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string; error_description?: string };
  if (!r.ok || !j.access_token) {
    if (j.error === "invalid_grant") throw new ErrorGoogle("Google revocó el permiso de esta cuenta: hay que volver a conectarla.", "revocada", r.status);
    throw new ErrorGoogle(`No se pudo renovar el acceso: ${j.error_description ?? j.error ?? r.status}`, "otro", r.status);
  }
  tokens.set(c.id, { token: j.access_token, vence: Date.now() + (j.expires_in ?? 3600) * 1000 });
  return j.access_token;
}

async function google<T>(token: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const texto = await r.text();
  if (!r.ok) throw errorDeGoogle(r.status, texto);
  return JSON.parse(texto) as T;
}

// ── Inventario: qué ve cada cuenta conectada ─────────────────────────────

export interface Inventario {
  sitios: SitioGsc[];
  propiedades: PropiedadGa[];
  /** Por cuenta, lo que no se pudo leer (API apagada, permiso revocado). */
  errores: Array<{ email: string; error: string }>;
  /** Los ids de las cuentas que se pudieron leer. */
  conexionesOk: string[];
}

const GA_ADMIN = "https://analyticsadmin.googleapis.com/v1beta";

async function inventarioDe(c: { id: string; refreshToken: string }): Promise<{ sitios: SitioGsc[]; propiedades: PropiedadGa[]; errores: string[] }> {
  const token = await tokenDe(c);
  const errores: string[] = [];
  const sitios: SitioGsc[] = [];
  try {
    const j = await google<{ siteEntry?: Array<{ siteUrl: string; permissionLevel: string }> }>(token, "https://www.googleapis.com/webmasters/v3/sites");
    for (const s of j.siteEntry ?? []) sitios.push({ sitio: s.siteUrl, permiso: s.permissionLevel, conexionId: c.id });
  } catch (e) {
    errores.push(`Search Console: ${e instanceof Error ? e.message : e}`);
  }
  const propiedades: PropiedadGa[] = [];
  try {
    let page: string | undefined;
    const resumenes: Array<{ propiedad: string; nombre: string; cuenta: string }> = [];
    do {
      const j = await google<{ accountSummaries?: Array<{ displayName: string; propertySummaries?: Array<{ property: string; displayName: string }> }>; nextPageToken?: string }>(
        token, `${GA_ADMIN}/accountSummaries?pageSize=200${page ? `&pageToken=${encodeURIComponent(page)}` : ""}`);
      for (const a of j.accountSummaries ?? []) for (const p of a.propertySummaries ?? []) resumenes.push({ propiedad: p.property, nombre: p.displayName, cuenta: a.displayName });
      page = j.nextPageToken;
    } while (page);
    // ponytail: un pedido por propiedad para leer sus flujos web; con cientos de propiedades conviene cachear por día.
    for (const p of resumenes) {
      try {
        const j = await google<{ dataStreams?: Array<{ webStreamData?: { defaultUri?: string } }> }>(token, `${GA_ADMIN}/${p.propiedad}/dataStreams?pageSize=50`);
        const hosts = (j.dataStreams ?? []).map((d) => hostDe(d.webStreamData?.defaultUri)).filter((h): h is string => !!h);
        propiedades.push({ ...p, hosts, conexionId: c.id });
      } catch {
        propiedades.push({ ...p, hosts: [], conexionId: c.id });
      }
    }
  } catch (e) {
    errores.push(`Analytics: ${e instanceof Error ? e.message : e}`);
  }
  return { sitios, propiedades, errores };
}

let inventarioCache: { at: number; inv: Inventario } | null = null;

/** Lo que ven todas las cuentas conectadas. Guarda el error de cada cuenta en su fila. */
export async function inventario(db: Db, fresco = false): Promise<Inventario> {
  if (!fresco && inventarioCache && Date.now() - inventarioCache.at < 30 * 60_000) return inventarioCache.inv;
  const conexiones = await db.select().from(googleWebConexiones).where(inArray(googleWebConexiones.estado, ["activa", "error"]));
  const inv: Inventario = { sitios: [], propiedades: [], errores: [], conexionesOk: [] };
  for (const c of conexiones) {
    try {
      const r = await inventarioDe(c);
      inv.sitios.push(...r.sitios);
      inv.propiedades.push(...r.propiedades);
      for (const e of r.errores) inv.errores.push({ email: c.email, error: e });
      inv.conexionesOk.push(c.id);
      await db.update(googleWebConexiones)
        .set({ estado: r.errores.length ? "error" : "activa", ultimoError: r.errores.join(" · ").slice(0, 1000) || null, updatedAt: new Date() })
        .where(eq(googleWebConexiones.id, c.id));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      inv.errores.push({ email: c.email, error: msg });
      await db.update(googleWebConexiones)
        .set({ estado: e instanceof ErrorGoogle && e.codigo === "revocada" ? "revocada" : "error", ultimoError: msg.slice(0, 1000), updatedAt: new Date() })
        .where(eq(googleWebConexiones.id, c.id));
    }
  }
  inventarioCache = { at: Date.now(), inv };
  return inv;
}

// ── Sincronizar un cliente ───────────────────────────────────────────────

type FilaGsc = { keys: string[]; clicks: number; impressions: number; position: number };
type FilaGa = { dimensionValues: Array<{ value: string }>; metricValues: Array<{ value: string }> };

async function gsc(token: string, sitio: string, cuerpo: Record<string, unknown>): Promise<FilaGsc[]> {
  const j = await google<{ rows?: FilaGsc[] }>(token, `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(sitio)}/searchAnalytics/query`, cuerpo);
  return j.rows ?? [];
}

async function ga(token: string, propiedad: string, cuerpo: Record<string, unknown>): Promise<FilaGa[]> {
  const j = await google<{ rows?: FilaGa[] }>(token, `https://analyticsdata.googleapis.com/v1beta/${propiedad}:runReport`, cuerpo);
  return j.rows ?? [];
}

const n = (v: string | number | undefined) => (v == null || v === "" ? null : Number(v));
const isoDeGa = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;

/**
 * Los días de Search Console con su valor. Search Console no devuelve los días
 * sin impresiones: entre el primero y el último que devolvió son 0 de verdad;
 * después del último, todavía no hay dato (null, no se escribe). Puro.
 */
export function diasGsc(filas: FilaGsc[], desde: string): Array<{ fecha: string; clics: number; impresiones: number; posicion: number | null }> {
  if (filas.length === 0) return [];
  const por = new Map(filas.map((f) => [f.keys[0], f]));
  const ultimo = [...por.keys()].sort().at(-1)!;
  const out = [];
  for (let d = desde; d <= ultimo; d = sumarDias(d, 1)) {
    const f = por.get(d);
    out.push({ fecha: d, clics: f?.clicks ?? 0, impresiones: f?.impressions ?? 0, posicion: f ? Math.round(f.position * 10) / 10 : null });
  }
  return out;
}

// ── Varias webs por cliente (30/11): el diario y el ranking son la suma de sus webs ──

type DiaGsc = ReturnType<typeof diasGsc>[number];

/** Los días de Search Console de varias webs: clics e impresiones se suman; la posición se pondera por impresiones. Puro. */
export function unirDiasGsc(listas: DiaGsc[][]): DiaGsc[] {
  if (listas.length === 1) return listas[0];
  const por = new Map<string, { clics: number; impresiones: number; pesada: number; pesos: number }>();
  for (const l of listas) for (const d of l) {
    const x = por.get(d.fecha) ?? { clics: 0, impresiones: 0, pesada: 0, pesos: 0 };
    x.clics += d.clics;
    x.impresiones += d.impresiones;
    if (d.posicion != null) { x.pesada += d.posicion * d.impresiones; x.pesos += d.impresiones; }
    por.set(d.fecha, x);
  }
  return [...por.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([fecha, x]) => ({
    fecha, clics: x.clics, impresiones: x.impresiones, posicion: x.pesos > 0 ? Math.round((x.pesada / x.pesos) * 10) / 10 : null,
  }));
}

const CAMPOS_GA = ["gaSesiones", "gaUsuarios", "gaNuevos", "gaComprometidas", "gaEventosClave"] as const;
type DiaGa = { fecha: string } & Record<(typeof CAMPOS_GA)[number], number | null>;

/** Los días de Analytics de varias propiedades: se suman; null solo si ninguna informó ese dato. Puro. */
export function unirDiasGa(listas: DiaGa[][]): DiaGa[] {
  if (listas.length === 1) return listas[0];
  const por = new Map<string, DiaGa>();
  for (const l of listas) for (const d of l) {
    const x = por.get(d.fecha) ?? { fecha: d.fecha, gaSesiones: null, gaUsuarios: null, gaNuevos: null, gaComprometidas: null, gaEventosClave: null };
    for (const k of CAMPOS_GA) if (d[k] != null) x[k] = (x[k] ?? 0) + d[k]!;
    por.set(d.fecha, x);
  }
  return [...por.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}

type FilaRanking = Omit<typeof webRanking.$inferInsert, "clientId" | "tipo">;
const sumaN = (a: number | null | undefined, b: number | null | undefined) => (a == null && b == null ? null : (a ?? 0) + (b ?? 0));

/** Junta filas con la misma clave y detalle (el canal "Organic Search" de dos webs): suma, y la interacción se pondera por sesiones. Puro. */
export function unirPorClave(filas: FilaRanking[]): FilaRanking[] {
  const por = new Map<string, { f: FilaRanking; pesada: number; pesos: number; n: number }>();
  for (const f of filas) {
    const k = `${f.clave}\u0000${f.detalle ?? ""}`;
    const x = por.get(k);
    const s = Number(f.sesiones ?? 0);
    const comp = f.compromiso != null ? Number(f.compromiso) : null;
    if (!x) { por.set(k, { f: { ...f }, pesada: comp != null ? comp * s : 0, pesos: comp != null ? s : 0, n: 1 }); continue; }
    x.n += 1;
    x.f.sesiones = sumaN(x.f.sesiones, f.sesiones);
    x.f.usuarios = sumaN(x.f.usuarios, f.usuarios);
    x.f.eventosClave = sumaN(x.f.eventosClave, f.eventosClave);
    x.f.clics = sumaN(x.f.clics, f.clics);
    x.f.impresiones = sumaN(x.f.impresiones, f.impresiones);
    if (comp != null) { x.pesada += comp * s; x.pesos += s; }
  }
  return [...por.values()].map(({ f, pesada, pesos, n: veces }) => (veces === 1 ? f : { ...f, compromiso: pesos > 0 ? Math.round((pesada / pesos) * 10_000) / 10_000 : null }));
}

async function reemplazarRanking(db: Db, clientId: string, tipo: string, filas: FilaRanking[]) {
  await db.transaction(async (tx) => {
    await tx.delete(webRanking).where(and(eq(webRanking.clientId, clientId), eq(webRanking.tipo, tipo)));
    if (filas.length) await tx.insert(webRanking).values(filas.map((f) => ({ ...f, clientId, tipo })));
  });
}

/** Search Console de todas las webs del cliente. Primero lee todo: si una web falla no se escribe nada (una suma parcial pisaría días buenos con menos). */
async function sincronizarGsc(db: Db, clientId: string, fuentes: Array<{ sitio: string; token: string }>, ahora: Date) {
  const hasta = ultimoDiaCompleto("gsc", ahora);
  const desde90 = sumarDias(hasta, -89);
  const ayer = sumarDias(diaLocal(ahora), -1);
  const desde = sumarDias(hasta, -27);
  const leidas: Array<{ sitio: string; token: string; diarios: DiaGsc[]; consultas: FilaGsc[]; paginas: FilaGsc[] }> = [];
  for (const f of fuentes) {
    leidas.push({
      ...f,
      diarios: diasGsc(await gsc(f.token, f.sitio, { startDate: desde90, endDate: ayer, dimensions: ["date"], rowLimit: 200 }), desde90),
      consultas: (await gsc(f.token, f.sitio, { startDate: desde, endDate: hasta, dimensions: ["query", "page"], rowLimit: 2500 }))
        .sort((a, b) => b.impressions - a.impressions).slice(0, 400),
      paginas: (await gsc(f.token, f.sitio, { startDate: desde, endDate: hasta, dimensions: ["page"], rowLimit: 500 })).slice(0, 100),
    });
  }
  const diarios = unirDiasGsc(leidas.map((l) => l.diarios));
  for (let i = 0; i < diarios.length; i += 100) {
    const lote = diarios.slice(i, i + 100);
    await db.insert(webDiario)
      .values(lote.map((d) => ({ clientId, fecha: d.fecha, gscClics: d.clics, gscImpresiones: d.impresiones, gscPosicion: d.posicion })))
      .onConflictDoUpdate({
        target: [webDiario.clientId, webDiario.fecha],
        set: { gscClics: sql`excluded.gsc_clics`, gscImpresiones: sql`excluded.gsc_impresiones`, gscPosicion: sql`excluded.gsc_posicion`, updatedAt: new Date() },
      });
  }
  // Cada web con sus 400 búsquedas: un tope global dejaría sin nada a la web chica. La página trae el dominio.
  const consultas = leidas.flatMap((l) => l.consultas);
  await reemplazarRanking(db, clientId, "consulta", consultas.map((f) => ({
    clave: f.keys[0].slice(0, 300), detalle: f.keys[1]?.slice(0, 500) ?? null, desde, hasta,
    clics: f.clicks, impresiones: f.impressions, posicion: Math.round(f.position * 10) / 10,
  })));
  // 27/11: web_ranking se pisa; la foto de la semana queda en seo_posiciones para medir si mejoró.
  const { guardarPosiciones } = await import("./seo-registro.js");
  await guardarPosiciones(db, clientId, hasta, consultas.map((f) => ({
    consulta: f.keys[0].slice(0, 300), pagina: f.keys[1]?.slice(0, 500) ?? null, posicion: Math.round(f.position * 10) / 10, clics: f.clicks, impresiones: f.impressions,
  }))).catch((e) => console.warn("[seo-registro] no se pudo guardar la foto de posiciones:", e instanceof Error ? e.message : e));
  // La primera vez, 12 semanas para atrás (Search Console guarda 16 meses): hay con qué comparar desde el día uno.
  // shortcut: cuenta semanas del cliente, no de cada web; una web que se suma a un cliente con historia arranca sin las 12 semanas.
  const [{ semanas } = { semanas: 0 }] = await db.select({ semanas: sql<number>`count(distinct semana)::int` }).from(seoPosiciones).where(eq(seoPosiciones.clientId, clientId));
  if (semanas < 8) {
    for (let k = 1; k <= 12; k++) {
      const hastaK = sumarDias(hasta, -7 * k);
      for (const f of fuentes) {
        const filasK = (await gsc(f.token, f.sitio, { startDate: sumarDias(hastaK, -27), endDate: hastaK, dimensions: ["query", "page"], rowLimit: 2500 }).catch(() => []))
          .sort((a, b) => b.impressions - a.impressions).slice(0, 400);
        await guardarPosiciones(db, clientId, hastaK, filasK.map((x) => ({
          consulta: x.keys[0].slice(0, 300), pagina: x.keys[1]?.slice(0, 500) ?? null, posicion: Math.round(x.position * 10) / 10, clics: x.clicks, impresiones: x.impressions,
        }))).catch(() => {});
      }
    }
  }
  const paginas = leidas.flatMap((l) => l.paginas);
  await reemplazarRanking(db, clientId, "pagina", paginas.map((f) => ({
    clave: f.keys[0].slice(0, 500), desde, hasta, clics: f.clicks, impresiones: f.impressions, posicion: Math.round(f.position * 10) / 10,
  })));
  return diarios.length;
}

/** Analytics de todas las propiedades del cliente. Como Search Console: lee todo antes de escribir. */
async function sincronizarGa(db: Db, clientId: string, fuentes: Array<{ propiedad: string; token: string }>, ahora: Date) {
  const ayer = sumarDias(diaLocal(ahora), -1);
  const desde90 = sumarDias(ayer, -89);
  const metricasDia = ["sessions", "totalUsers", "newUsers", "engagedSessions", "keyEvents"].map((name) => ({ name }));
  const hasta = ultimoDiaCompleto("ga", ahora);
  const desde = sumarDias(hasta, -27);
  const rango = [{ startDate: desde, endDate: hasta }];
  const m = ["sessions", "totalUsers", "keyEvents", "engagementRate"].map((name) => ({ name }));
  const orden = [{ metric: { metricName: "sessions" }, desc: true }];
  const leidas: Array<{ dias: DiaGa[]; canales: FilaGa[]; landings: FilaGa[]; fuentes: FilaGa[]; eventos: FilaGa[] }> = [];
  for (const { propiedad, token } of fuentes) {
    const dias = await ga(token, propiedad, {
      dateRanges: [{ startDate: desde90, endDate: ayer }], dimensions: [{ name: "date" }], metrics: metricasDia, keepEmptyRows: true, limit: 200,
    });
    const [canales, landings, fuentesGa, eventos] = await Promise.all([
      ga(token, propiedad, { dateRanges: rango, dimensions: [{ name: "sessionDefaultChannelGroup" }], metrics: m, orderBys: orden, limit: 30 }),
      ga(token, propiedad, { dateRanges: rango, dimensions: [{ name: "landingPage" }, { name: "sessionDefaultChannelGroup" }], metrics: m, orderBys: orden, limit: 300 }),
      ga(token, propiedad, { dateRanges: rango, dimensions: [{ name: "sessionSourceMedium" }], metrics: m, orderBys: orden, limit: 50 }),
      ga(token, propiedad, {
        dateRanges: rango, dimensions: [{ name: "eventName" }], metrics: [{ name: "eventCount" }, { name: "keyEvents" }],
        orderBys: [{ metric: { metricName: "eventCount" }, desc: true }], limit: 50,
      }),
    ]);
    leidas.push({
      dias: dias.map((f) => ({
        fecha: isoDeGa(f.dimensionValues[0].value),
        gaSesiones: n(f.metricValues[0].value), gaUsuarios: n(f.metricValues[1].value), gaNuevos: n(f.metricValues[2].value),
        gaComprometidas: n(f.metricValues[3].value), gaEventosClave: n(f.metricValues[4].value),
      })),
      canales, landings, fuentes: fuentesGa, eventos,
    });
  }
  const filas = unirDiasGa(leidas.map((l) => l.dias)).map((d) => ({ clientId, ...d }));
  for (let i = 0; i < filas.length; i += 100) {
    await db.insert(webDiario).values(filas.slice(i, i + 100)).onConflictDoUpdate({
      target: [webDiario.clientId, webDiario.fecha],
      set: {
        gaSesiones: sql`excluded.ga_sesiones`, gaUsuarios: sql`excluded.ga_usuarios`, gaNuevos: sql`excluded.ga_nuevos`,
        gaComprometidas: sql`excluded.ga_comprometidas`, gaEventosClave: sql`excluded.ga_eventos_clave`, updatedAt: new Date(),
      },
    });
  }
  const aFila = (f: FilaGa, detalle?: string) => ({
    clave: f.dimensionValues[0].value.slice(0, 500) || "(sin dato)", detalle: detalle ?? null, desde, hasta,
    sesiones: n(f.metricValues[0].value), usuarios: n(f.metricValues[1].value), eventosClave: n(f.metricValues[2].value), compromiso: n(f.metricValues[3].value),
  });
  // Con varias propiedades, la misma clave (canal, ruta, fuente, evento) se suma en una sola fila.
  await reemplazarRanking(db, clientId, "canal", unirPorClave(leidas.flatMap((l) => l.canales.map((f) => aFila(f)))));
  await reemplazarRanking(db, clientId, "landing", unirPorClave(leidas.flatMap((l) => l.landings.map((f) => aFila(f, f.dimensionValues[1]?.value)))));
  await reemplazarRanking(db, clientId, "fuente", unirPorClave(leidas.flatMap((l) => l.fuentes.map((f) => aFila(f)))));
  // evento: sesiones = veces que pasó; eventos_clave = cuántas de esas cuentan como evento clave.
  await reemplazarRanking(db, clientId, "evento", unirPorClave(leidas.flatMap((l) => l.eventos.map((f) => ({
    clave: f.dimensionValues[0].value.slice(0, 200), desde, hasta, sesiones: n(f.metricValues[0].value), eventosClave: n(f.metricValues[1].value),
  })))));
  return filas.length;
}

/** Adónde termina la web después de las redirecciones (origen). null si no responde. */
async function origenFinal(web: string): Promise<string | null> {
  try {
    const r = await fetch(/^https?:\/\//i.test(web) ? web : `https://${web}`, { redirect: "follow", signal: AbortSignal.timeout(10_000), headers: { "User-Agent": "Mozilla/5.0 (compatible; LMTM-OS)" } });
    return new URL(r.url).origin;
  } catch {
    return null;
  }
}

/** Si el sitio de Search Console (de prefijo) no es el origen donde vive la web, ese origen. Puro. */
export function midiendoOtraUrl(sitio: string, origen: string | null): string | null {
  if (!origen || sitio.startsWith("sc-domain:")) return null;
  try {
    return new URL(sitio).origin === origen ? null : origen;
  } catch {
    return null;
  }
}

/** Entre propiedades con la misma web, la única con más visitas en 28 días (y alguna). null si no se sabe. */
async function laQueRecibeVisitas(candidatas: PropiedadGa[], conexiones: Map<string, { id: string; refreshToken: string }>, ahora: Date): Promise<PropiedadGa | null> {
  const hasta = ultimoDiaCompleto("ga", ahora);
  const medidas: Array<{ p: PropiedadGa; sesiones: number }> = [];
  for (const p of candidatas) {
    const con = conexiones.get(p.conexionId);
    if (!con) return null;
    try {
      const filas = await ga(await tokenDe(con), p.propiedad, { dateRanges: [{ startDate: sumarDias(hasta, -27), endDate: hasta }], metrics: [{ name: "sessions" }] });
      medidas.push({ p, sesiones: Number(filas[0]?.metricValues[0]?.value ?? 0) });
    } catch {
      return null;
    }
  }
  return elegirPorVisitas(medidas);
}

/** La que tiene más visitas, si tiene alguna y no empata con otra. Puro. */
export function elegirPorVisitas<T>(medidas: Array<{ p: T; sesiones: number }>): T | null {
  const orden = [...medidas].sort((a, b) => b.sesiones - a.sesiones);
  if (!orden[0] || orden[0].sesiones <= 0 || orden[1]?.sesiones === orden[0].sesiones) return null;
  return orden[0].p;
}

export interface ResultadoWeb {
  conexiones: number;
  clientes: number;
  conGsc: number;
  conGa: number;
  nuevosGsc: number;
  nuevosGa: number;
  sincronizados: number;
  errores: Array<{ cliente: string; error: string }>;
  erroresDeCuenta: Array<{ email: string; error: string }>;
}

// De a una: dos corridas a la vez (la del día y "Sincronizar ahora") duplicaban el ranking.
let cola: Promise<unknown> = Promise.resolve();

/** Empareja y sincroniza todos los clientes activos (o uno). */
export function sincronizarWeb(db: Db, opts: { clientId?: string; ahora?: Date } = {}): Promise<ResultadoWeb> {
  const p = cola.then(() => sincronizarAhora(db, opts));
  cola = p.catch(() => null);
  return p;
}

async function sincronizarAhora(db: Db, opts: { clientId?: string; ahora?: Date }): Promise<ResultadoWeb> {
  const ahora = opts.ahora ?? new Date();
  const inv = await inventario(db, true);
  const res: ResultadoWeb = {
    conexiones: inv.conexionesOk.length, clientes: 0, conGsc: 0, conGa: 0, nuevosGsc: 0, nuevosGa: 0, sincronizados: 0,
    errores: [], erroresDeCuenta: inv.errores,
  };
  if (inv.conexionesOk.length === 0) return res;
  const conexiones = await db.select().from(googleWebConexiones).where(inArray(googleWebConexiones.id, inv.conexionesOk));
  const porId = new Map(conexiones.map((c) => [c.id, c]));

  const lista = await db.select({ id: clients.id, name: clients.name, web: clients.websiteUrl, metadata: clients.metadata }).from(clients)
    .where(opts.clientId ? eq(clients.id, opts.clientId) : eq(clients.status, "active"));
  const todas = await db.select().from(webPropiedades);
  res.clientes = lista.length;
  const conexionDe = (id: string | undefined) => (id ? porId.get(id) : undefined);

  for (const c of lista) {
    const filas = todas.filter((p) => p.clientId === c.id);
    const principal = hostDe(c.web) ?? "";
    // Las webs del cliente: la de Marca y las de metadata.webs. Las que eligió una persona siguen aunque no estén en la lista.
    const webs = [...new Set([...dominiosDelCliente(c.web, c.metadata), ...filas.filter((p) => p.fijadaPor).map((p) => p.web)])];
    // Lo automático de una web que ya no es del cliente se borra: si no, se seguiría sumando.
    const sobran = filas.filter((p) => !p.fijadaPor && !webs.includes(p.web)).map((p) => p.web);
    if (sobran.length) await db.delete(webPropiedades).where(and(eq(webPropiedades.clientId, c.id), inArray(webPropiedades.web, sobran)));

    const medidas: Array<{ p: typeof webPropiedades.$inferSelect; aviso: string | null }> = [];
    for (const w of webs) {
      let p = filas.find((x) => x.web === w) ?? null;
      let aviso: string | null = null;
      // Emparejar: solo lo que no eligió una persona, y sin borrar lo que ya estaba.
      if (!p?.fijadaPor && w) {
        const sitio = elegirSitio(w, inv.sitios);
        let { elegida, candidatas } = elegirPropiedad(w, inv.propiedades);
        // Dos propiedades con la misma web (MAERS tiene una en su cuenta y otra en
        // "eKommerce-1"): la que recibe visitas es la que se usa. Si no se puede
        // saber (la API no contesta, ninguna o las dos reciben), se avisa.
        if (!elegida && candidatas.length > 1) elegida = await laQueRecibeVisitas(candidatas, porId, ahora);
        const gscSitio = sitio?.sitio ?? p?.gscSitio ?? null;
        const ga4Propiedad = elegida?.propiedad ?? p?.ga4Propiedad ?? null;
        const ga4Nombre = elegida?.nombre ?? p?.ga4Nombre ?? null;
        if (sitio && sitio.sitio !== p?.gscSitio) res.nuevosGsc += 1;
        if (elegida && elegida.propiedad !== p?.ga4Propiedad) res.nuevosGa += 1;
        aviso = !ga4Propiedad && candidatas.length > 1
          ? `Hay ${candidatas.length} propiedades de Analytics con ${w} (${candidatas.map((x) => x.nombre).join(", ")}): elegí una en la ficha.`
          : null;
        if (gscSitio || ga4Propiedad || aviso) {
          [p] = await db.insert(webPropiedades)
            .values({ clientId: c.id, web: w, gscSitio, ga4Propiedad, ga4Nombre, ultimoError: aviso, updatedAt: new Date() })
            .onConflictDoUpdate({ target: [webPropiedades.clientId, webPropiedades.web], set: { gscSitio, ga4Propiedad, ga4Nombre, ultimoError: aviso, updatedAt: new Date() } })
            .returning();
        }
      }
      if (!p || (!p.gscSitio && !p.ga4Propiedad)) continue;
      // Una propiedad de prefijo mide SOLO esa URL: MAERS tenía https://www.maers.com.ar/
      // y la web redirige a https://maers.com.ar/, así que daba 0 clics (14/10).
      if (p.gscSitio && w) {
        const otra = midiendoOtraUrl(p.gscSitio, await origenFinal(w === principal && c.web ? c.web : w));
        if (otra) aviso = [aviso, `Search Console mide ${p.gscSitio} pero la web está en ${otra}: Google guarda casi todo en otra propiedad y los números salen en cero. Agregar en Search Console la propiedad de dominio sc-domain:${w} y darle acceso a la cuenta conectada.`].filter(Boolean).join(" · ");
      }
      medidas.push({ p, aviso });
    }
    if (medidas.length === 0) continue;

    // Dos webs pueden compartir sitio o propiedad: cada fuente se lee una sola vez.
    const sitios = [...new Set(medidas.map((m) => m.p.gscSitio).filter((s): s is string => !!s))];
    const propiedades = [...new Map(medidas.filter((m) => m.p.ga4Propiedad).map((m) => [m.p.ga4Propiedad!, m.p.ga4Nombre])).entries()];
    if (sitios.length) res.conGsc += 1;
    if (propiedades.length) res.conGa += 1;

    const errGsc: string[] = [];
    const errGa: string[] = [];
    let bienGsc = false;
    let bienGa = false;
    if (sitios.length) {
      try {
        const fuentes: Array<{ sitio: string; token: string }> = [];
        for (const sitio of sitios) {
          const con = conexionDe(inv.sitios.find((s) => s.sitio === sitio && s.permiso !== "siteUnverifiedUser")?.conexionId);
          if (!con) throw new Error(`ninguna cuenta conectada ve ${sitio}.`);
          fuentes.push({ sitio, token: await tokenDe(con) });
        }
        await sincronizarGsc(db, c.id, fuentes, ahora);
        bienGsc = true;
      } catch (e) { errGsc.push(`Search Console: ${e instanceof Error ? e.message : e}`); }
    }
    if (propiedades.length) {
      try {
        const fuentes: Array<{ propiedad: string; token: string }> = [];
        for (const [propiedad, nombre] of propiedades) {
          const con = conexionDe(inv.propiedades.find((x) => x.propiedad === propiedad)?.conexionId);
          if (!con) throw new Error(`ninguna cuenta conectada ve ${nombre ?? propiedad}.`);
          fuentes.push({ propiedad, token: await tokenDe(con) });
        }
        await sincronizarGa(db, c.id, fuentes, ahora);
        bienGa = true;
      } catch (e) { errGa.push(`Analytics: ${e instanceof Error ? e.message : e}`); }
    }
    const error = [...errGsc, ...errGa].join(" · ").slice(0, 1000) || null;
    if (error) res.errores.push({ cliente: c.name.trim(), error });
    else res.sincronizados += 1;
    // El aviso de "elegí una propiedad" no es una falla de la sincronización, pero
    // tiene que seguir a la vista: antes lo borraba el Search Console que sí andaba.
    // Con una fuente bien ya se marca como sincronizada; la que falló queda en
    // ultimoError y el motor no la usa (ver fuenteRota). Antes un Analytics caído
    // dejaba sin marca a la web entera y el motor no miraba ni Search Console:
    // MA PROPIEDADES tenía 30 búsquedas para subir y nunca salió ninguna (15/10).
    for (const { p, aviso } of medidas) {
      const suyos = [...(p.gscSitio ? errGsc : []), ...(p.ga4Propiedad ? errGa : [])];
      const bien = (!!p.gscSitio && bienGsc) || (!!p.ga4Propiedad && bienGa);
      await db.update(webPropiedades)
        .set({ ultimoError: [aviso, ...suyos].filter(Boolean).join(" · ").slice(0, 1000) || null, ...(bien ? { sincronizadoAt: new Date() } : {}), updatedAt: new Date() })
        .where(and(eq(webPropiedades.clientId, c.id), eq(webPropiedades.web, p.web)));
    }
  }
  return res;
}

// ── Lo que se lee: rendimiento de la web de un cliente ───────────────────

interface Totales { clics: number | null; impresiones: number | null; posicion: number | null; sesiones: number | null; usuarios: number | null; nuevos: number | null; comprometidas: number | null; eventosClave: number | null; diasConDato: { gsc: number; ga: number } }

type Dia = typeof webDiario.$inferSelect;

/** Suma una ventana. null = esa fuente no tiene ningún día en la ventana. Posición ponderada por impresiones. Puro. */
export function sumarVentana(dias: Dia[], gsc: { desde: string; hasta: string }, ga: { desde: string; hasta: string }): Totales {
  const g = dias.filter((d) => d.fecha >= gsc.desde && d.fecha <= gsc.hasta && d.gscClics != null);
  const a = dias.filter((d) => d.fecha >= ga.desde && d.fecha <= ga.hasta && d.gaSesiones != null);
  const s = (xs: Dia[], k: keyof Dia) => (xs.length ? xs.reduce((t, d) => t + Number(d[k] ?? 0), 0) : null);
  const imp = s(g, "gscImpresiones");
  const pesada = g.reduce((t, d) => t + (d.gscPosicion != null ? Number(d.gscPosicion) * Number(d.gscImpresiones ?? 0) : 0), 0);
  return {
    clics: s(g, "gscClics"), impresiones: imp, posicion: imp ? Math.round((pesada / imp) * 10) / 10 : null,
    sesiones: s(a, "gaSesiones"), usuarios: s(a, "gaUsuarios"), nuevos: s(a, "gaNuevos"), comprometidas: s(a, "gaComprometidas"),
    eventosClave: s(a, "gaEventosClave"), diasConDato: { gsc: g.length, ga: a.length },
  };
}

/** % de cambio. null si no hay base para comparar. */
export const variacion = (ahora: number | null, antes: number | null) =>
  ahora == null || antes == null || antes === 0 ? null : Math.round(((ahora - antes) / antes) * 1000) / 10;

export interface OportunidadSeo { consulta: string; pagina: string | null; posicion: number; impresiones: number; clics: number }

/**
 * Búsquedas donde la web ya aparece pero abajo: posición 4 a 20 (de la parte
 * baja de la primera página a la segunda) con al menos 100 impresiones en 28
 * días. Son las que un contenido o una mejora de esa página puede subir. Puro.
 * La búsqueda se mide sumando todas sus páginas, como seo_posiciones: el 30/11 una página secundaria de Luz y Fuerza
 * MdP en el puesto 10 salía como oportunidad aunque la búsqueda estaba 3.ª con 1.073 clics por semana.
 */
export function oportunidadesSeo(consultas: Array<{ clave: string; detalle: string | null; posicion: number | null; impresiones: number | null; clics: number | null }>, minImpresiones = 100): OportunidadSeo[] {
  const por = new Map<string, { pagina: string | null; impPagina: number; pesada: number; impresiones: number; clics: number }>();
  for (const c of consultas) {
    if (c.posicion == null || !c.impresiones) continue;
    const x = por.get(c.clave) ?? { pagina: null, impPagina: -1, pesada: 0, impresiones: 0, clics: 0 };
    x.pesada += c.posicion * c.impresiones;
    x.impresiones += c.impresiones;
    x.clics += c.clics ?? 0;
    if (c.impresiones > x.impPagina) { x.pagina = c.detalle; x.impPagina = c.impresiones; }
    por.set(c.clave, x);
  }
  return [...por]
    .map(([consulta, x]) => ({ consulta, pagina: x.pagina, posicion: Math.round((x.pesada / x.impresiones) * 10) / 10, impresiones: x.impresiones, clics: x.clics }))
    .filter((o) => o.posicion >= 4 && o.posicion <= 20 && o.impresiones >= minImpresiones)
    .sort((a, b) => b.impresiones - a.impresiones);
}

/** Todo lo que se sabe de la web de un cliente, para agentes, Claude y la ficha. */
export async function rendimientoWeb(db: Db, clientId: string, dias = 28, ahora = new Date()) {
  const [c] = await db.select({ name: clients.name, web: clients.websiteUrl, metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId));
  if (!c) return null;
  // Una fila por web; la principal (la de Marca) primero.
  const principal = hostDe(c.web) ?? "";
  const props = (await db.select().from(webPropiedades).where(eq(webPropiedades.clientId, clientId)))
    .sort((a, b) => Number(b.web === principal) - Number(a.web === principal) || a.web.localeCompare(b.web));
  const dominios = dominiosDelCliente(c.web, c.metadata);
  // "" = fila de un cliente sin web cargada, elegida a mano: también se muestra.
  const webs = [...new Set([...dominios, ...props.map((x) => x.web)])].map((w) => {
    const x = props.find((y) => y.web === w);
    return {
      web: w, sitioSearchConsole: x?.gscSitio ?? null, propiedadAnalytics: x?.ga4Propiedad ? { id: x.ga4Propiedad, nombre: x.ga4Nombre } : null,
      elegidaPor: x?.fijadaPor ? "persona" : x ? "automático (por la web)" : null, sincronizadoAt: x?.sincronizadoAt ?? null, error: x?.ultimoError ?? null,
    };
  });
  const p = props[0];
  const varias = props.length > 1;
  const gscHasta = ultimoDiaCompleto("gsc", ahora);
  const gaHasta = ultimoDiaCompleto("ga", ahora);
  const actualG = { desde: sumarDias(gscHasta, -dias + 1), hasta: gscHasta };
  const antesG = { desde: sumarDias(gscHasta, -2 * dias + 1), hasta: sumarDias(gscHasta, -dias) };
  const actualA = { desde: sumarDias(gaHasta, -dias + 1), hasta: gaHasta };
  const antesA = { desde: sumarDias(gaHasta, -2 * dias + 1), hasta: sumarDias(gaHasta, -dias) };
  const filas = await db.select().from(webDiario)
    .where(and(eq(webDiario.clientId, clientId), gte(webDiario.fecha, antesG.desde < antesA.desde ? antesG.desde : antesA.desde)));
  const ahoraT = sumarVentana(filas, actualG, actualA);
  const antesT = sumarVentana(filas, antesG, antesA);
  const ranking = await db.select().from(webRanking).where(eq(webRanking.clientId, clientId));
  const de = (tipo: string) => ranking.filter((r) => r.tipo === tipo);
  const top = <T>(xs: T[], k: (x: T) => number | null, max: number) => [...xs].sort((a, b) => (k(b) ?? 0) - (k(a) ?? 0)).slice(0, max);
  const consultas = de("consulta");
  const porConsulta = new Map<string, { consulta: string; clics: number; impresiones: number; posicion: number | null }>();
  for (const r of consultas) {
    const x = porConsulta.get(r.clave) ?? { consulta: r.clave, clics: 0, impresiones: 0, posicion: null };
    x.clics += r.clics ?? 0;
    if ((r.impresiones ?? 0) > x.impresiones) x.posicion = r.posicion;
    x.impresiones += r.impresiones ?? 0;
    porConsulta.set(r.clave, x);
  }
  const conGsc = props.some((x) => x.gscSitio);
  const conGa = props.some((x) => x.ga4Propiedad);
  const [cuenta] = conGsc && conGa ? [true] : await db.select({ id: googleWebConexiones.id }).from(googleWebConexiones).where(eq(googleWebConexiones.estado, "activa")).limit(1);
  const fechas = props.map((x) => x.sincronizadoAt).filter((d): d is Date => !!d).sort((a, b) => +a - +b);
  return {
    cliente: c.name.trim(),
    web: c.web,
    // Lo de la web principal (o la primera con fuente); el detalle de cada web va en `webs`.
    sitioSearchConsole: props.find((x) => x.gscSitio)?.gscSitio ?? null,
    propiedadAnalytics: (() => { const x = props.find((y) => y.ga4Propiedad); return x ? { id: x.ga4Propiedad!, nombre: x.ga4Nombre } : null; })(),
    elegidaPor: props.some((x) => x.fijadaPor) ? "persona" : p ? "automático (por la web)" : null,
    // La más vieja: si una web no se sincroniza, se nota.
    sincronizadoAt: fechas[0] ?? null,
    error: props.filter((x) => x.ultimoError).map((x) => (varias ? `${x.web}: ${x.ultimoError}` : x.ultimoError)).join(" · ") || null,
    /** Cada web del cliente con lo que mide. Los números de abajo son la suma de todas. */
    webs,
    searchConsole: conGsc ? {
      ventana: actualG,
      clics: ahoraT.clics, impresiones: ahoraT.impresiones, posicionMedia: ahoraT.posicion,
      ctr: ahoraT.clics != null && ahoraT.impresiones ? Math.round((ahoraT.clics / ahoraT.impresiones) * 1000) / 10 : null,
      diasConDato: ahoraT.diasConDato.gsc,
      anterior: { ventana: antesG, clics: antesT.clics, impresiones: antesT.impresiones, posicionMedia: antesT.posicion },
      variacionClicsPct: variacion(ahoraT.clics, antesT.clics),
      variacionImpresionesPct: variacion(ahoraT.impresiones, antesT.impresiones),
      topBusquedas: top([...porConsulta.values()], (x) => x.clics, 15),
      topPaginas: top(de("pagina"), (x) => x.clics, 10).map((r) => ({ pagina: r.clave, clics: r.clics, impresiones: r.impresiones, posicion: r.posicion })),
      oportunidades: oportunidadesSeo(consultas).slice(0, 15),
    } : null,
    analytics: conGa ? {
      ventana: actualA,
      sesiones: ahoraT.sesiones, usuarios: ahoraT.usuarios, usuariosNuevos: ahoraT.nuevos, eventosClave: ahoraT.eventosClave,
      tasaInteraccionPct: ahoraT.sesiones ? Math.round(((ahoraT.comprometidas ?? 0) / ahoraT.sesiones) * 1000) / 10 : null,
      diasConDato: ahoraT.diasConDato.ga,
      anterior: { ventana: antesA, sesiones: antesT.sesiones, usuarios: antesT.usuarios, eventosClave: antesT.eventosClave },
      variacionSesionesPct: variacion(ahoraT.sesiones, antesT.sesiones),
      variacionEventosClavePct: variacion(ahoraT.eventosClave, antesT.eventosClave),
      canales: top(de("canal"), (x) => x.sesiones, 10).map((r) => ({ canal: r.clave, sesiones: r.sesiones, eventosClave: r.eventosClave, interaccionPct: r.compromiso != null ? Math.round(Number(r.compromiso) * 1000) / 10 : null })),
      landings: top(de("landing"), (x) => x.sesiones, 15).map((r) => ({ pagina: r.clave, canal: r.detalle, sesiones: r.sesiones, eventosClave: r.eventosClave, interaccionPct: r.compromiso != null ? Math.round(Number(r.compromiso) * 1000) / 10 : null })),
      fuentes: top(de("fuente"), (x) => x.sesiones, 10).map((r) => ({ fuente: r.clave, sesiones: r.sesiones, eventosClave: r.eventosClave })),
      eventosClaveConfigurados: de("evento").filter((r) => (r.eventosClave ?? 0) > 0).map((r) => ({ evento: r.clave, veces: r.eventosClave })),
    } : null,
    // Lo que el equipo tiene que hacer para que esto tenga datos.
    falta: [
      ...(!c.web && dominios.length === 0 ? ["Cargar la web del cliente en Marca."] : []),
      ...(!cuenta ? ["No hay ninguna cuenta de Google conectada: conectarla en Integraciones → Web (Google Analytics + Search Console)."] : []),
      ...(cuenta && !conGsc ? ["Search Console: ninguna cuenta conectada tiene un sitio con este dominio (o se lo elige a mano en la ficha → Web)."] : []),
      ...(cuenta && !conGa ? ["Analytics: ninguna cuenta conectada tiene una propiedad GA4 con este dominio (o se la elige a mano en la ficha → Web)."] : []),
    ],
  };
}

// ── Diario ───────────────────────────────────────────────────────────────

let timer: ReturnType<typeof setInterval> | null = null;

export function initWebGoogle(db: Db): void {
  if (timer) return;
  const vuelta = async () => {
    const [hay] = await db.select({ id: googleWebConexiones.id }).from(googleWebConexiones).limit(1);
    if (!hay) return;
    const { tocaHoy } = await import("./una-vez-por-dia.js");
    if (!(await tocaHoy(db, "web:sincronizar"))) return;
    const r = await sincronizarWeb(db);
    console.log(`[web-google] ${r.conexiones} cuentas, ${r.clientes} clientes: ${r.conGsc} con Search Console (${r.nuevosGsc} nuevos), ${r.conGa} con Analytics (${r.nuevosGa} nuevos), ${r.sincronizados} sincronizados, ${r.errores.length} con error`);
    // 27/11: la bitácora de SEO se mide contra las posiciones nuevas, y cada cliente con web se analiza cada 7 días.
    const { analisisSemanal, medirSeo } = await import("./seo-registro.js");
    const an = await analisisSemanal(db).catch((e) => { console.warn("[seo-registro] análisis semanal falló:", e instanceof Error ? e.message : e); return 0; });
    const m = await medirSeo(db).catch((e) => { console.warn("[seo-registro] medición falló:", e instanceof Error ? e.message : e); return null; });
    console.log(`[seo-registro] ${an} webs analizadas; ${m?.medidas ?? 0} entradas medidas, ${m?.alPodio ?? 0} búsquedas llegaron al podio`);
    // 28/11: lo que el análisis encontró y tiene arreglo (plugin, título, descripción, alt) se arregla solo.
    const { seoSolo } = await import("./seo-solo.js");
    const ss = await seoSolo(db).catch((e) => { console.warn("[seo-solo] falló:", e instanceof Error ? e.message : e); return null; });
    if (ss) console.log(`[seo-solo] ${ss.webs} webs, ${ss.cambios} cambios, ${ss.fallas} fallas`);
    // 27/11 (F4): GEO, si las respuestas de IA nombran a cada cliente; 10 clientes por día, cada uno cada 7 días.
    const { geoSemanal } = await import("./geo.js");
    const g = await geoSemanal(db).catch((e) => { console.warn("[geo] falló:", e instanceof Error ? e.message : e); return null; });
    if (g) console.log(`[geo] ${g.clientes} clientes medidos, ${g.respuestas} respuestas${g.errores.length ? `; errores: ${g.errores.join(" | ")}` : ""}`);
    // 10/12: lo técnico de GEO (bots de IA, schema, texto citable); apagado salvo LMTM_GEO_SOLO=1.
    const { geoSolo } = await import("./geo-solo.js");
    const gs = await geoSolo(db).catch((e) => { console.warn("[geo-solo] falló:", e instanceof Error ? e.message : e); return null; });
    if (gs) console.log(`[geo-solo] ${gs.clientes} webs revisadas, ${gs.problemas} problemas${gs.errores.length ? `; errores: ${gs.errores.join(" | ")}` : ""}`);
  };
  const correr = () => void vuelta().catch((e) => console.warn("[web-google] falló:", e instanceof Error ? e.message : e));
  setTimeout(correr, 20 * 60_000);
  timer = setInterval(correr, 3 * 3600_000);
}
