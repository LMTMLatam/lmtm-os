// LMTM-OS: radiografía de marketing de cada sitio (plan 26/11, pedido de Naza: «integrar REM al panel, que funcione
// sobre todos los clientes, para potenciar lo que ya tenemos»).
//
// REM (packages/rem) lee un sitio y arma cómo consigue clientes esa empresa: píxeles, SEO, anuncios en Meta y en
// Google, redes. Cada dato va atado a una evidencia con link; lo que no se pudo ver queda como «sin dato», nunca como
// «no lo hace». Se corre sobre el sitio de cada cliente activo y de cada competidor, y cada sitio se relee todas las
// semanas: cada cliente tiene su día (pedido de Naza 26/11: «que los análisis se repartan a lo largo de la semana
// para todos los clientes»).
//
// REM le pediría los datos de anuncios y redes a ScrapeCreators, que no se paga (D1). Acá se le pasa un cliente propio
// (DatosPropios): los anuncios salen de lmtm-redes (el NAS de la oficina), TikTok también, e Instagram de lo que ya
// mide competencia-ig.ts. Se suma a competencia-web.ts y competencia-ig.ts; no los reemplaza.
//
// Sin modelo: es lo que se ve desde afuera. Docs: docs/rediseno/plan-2611-rem/PLAN.md.

import type { Db } from "@paperclipai/db";
import { clients, competenciaPosts, competitors, radiografias } from "@paperclipai/db";
import { assertPublicHost, diffRuns, reverseEngineer, ScrapeCreators, validateReport, type Area, type ChannelScore, type EvidenceBundle, type RunDiff } from "@paperclipai/rem";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { usuarioDeCompetidor, usuarioDeInstagram } from "./competencia-ig.js";
import { NO_ES_WEB } from "./competencia-web.js";
import { hostDe } from "./google-web.js";
import { consultarRedes, redesConfigurado, type VideoDeRed } from "./redes.js";

/** Lo que se le pide a REM. Fuera: apps, fundadores y comunidad (Reddit, Hacker News): no pesan en clientes de acá. */
const AREAS: Area[] = ["website", "seo", "history", "paid", "social"];
/** Sitios por vuelta del reloj (una por hora). Son unos 33 por día repartidos en la semana: queda margen para atrasos. */
const POR_VUELTA = 3;
const DIAS = ["domingo", "lunes", "martes", "miércoles", "jueves", "viernes", "sábado"];
/** Tope de pedidos a lmtm-redes por sitio: la Biblioteca de Meta admite 120 cargas por día para todos. */
const PEDIDOS_POR_SITIO = 20;

/** Rutas que lmtm-redes atiende con el nombre y el formato que espera REM. */
const DIRECTAS = new Set([
  "/v1/facebook/adLibrary/search/companies", "/v1/facebook/adLibrary/company/ads", "/v1/google/company/ads",
  "/v1/youtube/channel", "/v1/youtube/channel-videos",
]);
const ES_ANUNCIOS = /^\/v1\/(facebook\/adLibrary|google\/company)\//;

/** Puro: los videos de TikTok como los da lmtm-redes → como los espera REM (el formato de ScrapeCreators). */
export function tiktokParaRem(datos: { videos?: VideoDeRed[] }) {
  const n = (x: number | null | undefined) => x ?? undefined;
  return {
    aweme_list: (datos.videos ?? []).map((v) => ({
      aweme_id: v.id, desc: v.texto ?? "", share_url: v.url, create_time: v.fecha ? Date.parse(v.fecha) / 1000 : undefined,
      statistics: { play_count: n(v.vistas), digg_count: n(v.me_gusta), comment_count: n(v.comentarios), share_count: n(v.compartidos), collect_count: n(v.guardados) },
    })),
  };
}

type FilaPost = Pick<typeof competenciaPosts.$inferSelect, "id" | "texto" | "formato" | "meGusta" | "comentarios" | "publicadoAt" | "permalink">;

/** Puro: las publicaciones que ya midió competencia-ig.ts → como REM espera las de Instagram. */
export function instagramParaRem(posts: FilaPost[], seguidores: number | null | undefined) {
  return {
    user: { follower_count: seguidores ?? undefined },
    items: posts.map((p) => ({
      id: p.id, url: p.permalink ?? undefined, caption: { text: p.texto ?? "" }, taken_at: Math.round(p.publicadoAt.getTime() / 1000),
      product_type: p.formato === "reel" ? "clips" : p.formato === "carousel" ? "carousel_container" : "feed",
      like_count: p.meGusta ?? undefined, comment_count: p.comentarios ?? undefined,
    })),
  };
}

async function instagramMedido(db: Db, handle: string) {
  const usuario = usuarioDeInstagram(handle);
  const posts = usuario
    ? await db.select().from(competenciaPosts).where(eq(competenciaPosts.usuario, usuario)).orderBy(desc(competenciaPosts.publicadoAt)).limit(30)
    : [];
  // Sin publicaciones medidas no se inventa un «no publica»: REM lo anota como que no se pudo ver.
  if (!posts.length) throw new Error("Instagram de esta cuenta sin medir (se mide el de los competidores cargados; competencia-ig.ts)");
  const filas = await db.select({ ig: competitors.igHandle, web: competitors.website, seguidores: competitors.igSeguidores }).from(competitors).where(isNotNull(competitors.igSeguidores));
  return instagramParaRem(posts, filas.find((f) => usuarioDeCompetidor(f) === usuario)?.seguidores);
}

/**
 * El cliente de datos que REM cree que es ScrapeCreators. Cada ruta sale de lo nuestro o falla con el motivo (REM lo
 * anota como «sin dato»). Los pedidos van de a uno: lmtm-redes atiende cada red de a un pedido, a ritmo de persona,
 * y REM los manda de a tres.
 */
export class DatosPropios extends ScrapeCreators {
  /** Rutas de anuncios que no contestaron (lmtm-redes sin conectar, versión vieja o red frenada). */
  fallas: string[] = [];
  /** Las páginas que devolvió el buscador de la Biblioteca de Meta en esta corrida. */
  candidatas: Array<Record<string, unknown>> = [];
  private cola: Promise<unknown> = Promise.resolve();
  private pedidos = new Map<string, Promise<unknown>>();

  /** `pagina`: la página de Meta reconocida en la corrida anterior, tal como la devolvió el buscador. */
  constructor(private readonly db: Db, tope = PEDIDOS_POR_SITIO, private pagina: Record<string, unknown> | null = null) {
    super("", tope);
  }

  override get<T = any>(ruta: string, params: Record<string, string | number | undefined>): Promise<T | null> {
    const q = { ...params };
    // REM pide lo mismo dos veces, con y sin orden: la Biblioteca de Meta abre siempre por más mostrados, y TikTok
    // devuelve una sola lista que REM ordena. Con la misma clave sale una sola carga.
    delete q.sort_by;
    // lmtm-redes no trae seguidores de TikTok: el perfil va vacío, pero solo si los videos se pudieron leer.
    if (ruta === "/v1/tiktok/profile") return this.get("/v3/tiktok/profile/videos", { handle: q.handle }).then(() => ({ user: {}, stats: {} }) as T);
    // La página ya reconocida ahorra la carga del buscador (son 120 por día para todos). Va una sola vez: si REM no
    // la reconoce de nuevo (el sitio cambió), vuelve a buscar con otro nombre y ese pedido sí sale.
    if (ruta === "/v1/facebook/adLibrary/search/companies" && this.pagina) {
      const pagina = this.pagina;
      this.pagina = null;
      this.candidatas.push(pagina);
      return Promise.resolve({ searchResults: [pagina] } as T);
    }
    const clave = `${ruta}?${JSON.stringify(q)}`;
    let p = this.pedidos.get(clave);
    if (!p) {
      p = this.cola.then(() => this.resolver(ruta, q));
      this.cola = p.catch(() => {});
      this.pedidos.set(clave, p);
    }
    return p as Promise<T | null>;
  }

  private async resolver(ruta: string, q: Record<string, string | number | undefined>): Promise<unknown> {
    if (ruta === "/v2/instagram/user/posts") return instagramMedido(this.db, String(q.handle ?? ""));
    const tiktok = ruta === "/v3/tiktok/profile/videos";
    if (!tiktok && !DIRECTAS.has(ruta)) throw new Error(`lmtm-redes no lee ${ruta} todavía`);
    if (!this.can()) throw new Error(`tope de ${this.budget} pedidos a lmtm-redes por sitio`);
    this.spent++;
    const r = await consultarRedes(ruta, q);
    if (!r.ok) {
      if (ES_ANUNCIOS.test(ruta)) this.fallas.push(ruta);
      throw new Error(r.mensaje);
    }
    if (ruta === "/v1/facebook/adLibrary/search/companies") this.candidatas.push(...((r.datos?.searchResults ?? []) as Array<Record<string, unknown>>));
    return tiktok ? tiktokParaRem(r.datos) : r.datos;
  }
}

/** Puro: de las páginas que devolvió el buscador, la que REM reconoció como la de la empresa (para no buscarla de nuevo). */
export function paginaReconocida(b: Pick<EvidenceBundle, "evidence">, candidatas: Array<Record<string, unknown>>): Record<string, unknown> | null {
  const id = (b.evidence.find((e) => e.source === "meta_ads")?.data as { page?: { id?: unknown } } | undefined)?.page?.id;
  return (id != null && candidatas.find((c) => String(c.page_id) === String(id))) || null;
}

// ── Lo que lista el panel ─────────────────────────────────────────────────────

/** Los canales que se comparan, en el orden en que se muestran. El resto de los que mide REM queda en la evidencia. */
export const CANALES = {
  paid_meta: "Anuncios en Meta", paid_google: "Anuncios en Google", paid_tiktok: "Anuncios en TikTok",
  organic_instagram: "Instagram", organic_tiktok: "TikTok", organic_youtube: "YouTube", seo: "SEO", lifecycle: "Email",
} as const;
export type Canal = keyof typeof CANALES;

export interface CanalMedido {
  canal: Canal;
  nombre: string;
  /** active = lo hace; likely = hay señal (píxel) sin confirmar; dormant = lo hizo y paró; none = se miró y no; unknown = sin dato. */
  estado: ChannelScore["status"];
  /** 0 a 3: cuánto pesa ese canal para esa empresa. */
  fuerza: number;
  senal: string;
}
export interface ResumenRadiografia {
  marca: string; generado: string; canales: CanalMedido[];
  /** La página de Meta reconocida, como la devolvió el buscador de la Biblioteca. No se muestra: ahorra buscarla cada semana. */
  paginaMeta?: Record<string, unknown> | null;
}

const miles = (x: unknown) => { const v = Number(x); return Number.isFinite(v) ? v.toLocaleString("es-AR") : "?"; };

/** Puro: la señal de un canal en castellano, armada con los números de la evidencia (la de REM viene en inglés). */
export function senalDe(c: ChannelScore, b: Pick<EvidenceBundle, "evidence">): string {
  const dato = (fuente: string, titulo = "") => (b.evidence.find((e) => e.source === fuente && e.title.startsWith(titulo))?.data ?? {}) as Record<string, any>;
  if (c.status === "unknown") return "Sin dato";
  const pixel = c.status === "likely";
  switch (c.channel) {
    case "paid_meta": {
      const m = dato("meta_ads");
      if (pixel) return "Tiene el píxel de Meta en el sitio; sus anuncios no se pudieron ver";
      if (c.status === "none") return "Tiene página en Meta y ningún anuncio en la Biblioteca";
      if (c.status === "dormant") return `${miles(m.totalInLibrary)} anuncios en la Biblioteca, ninguno activo`;
      return `${miles(m.activeNow ?? m.activeInSample)} anuncios activos de ${miles(m.totalInLibrary)} en la Biblioteca; ${miles(m.launchedLast30d)} nuevos en 30 días`;
    }
    case "paid_google": {
      const g = dato("google_ads");
      if (pixel) return "Tiene la etiqueta de conversión de Google Ads; sus anuncios no se pudieron ver";
      if (c.status === "none") return "Sin anuncios en el Centro de Transparencia de Google";
      return `Unos ${miles(g.estimate)} anuncios; ${miles(g.shownLast30d)} de la muestra se mostraron en los últimos 30 días`;
    }
    case "paid_tiktok": return pixel ? "Tiene el píxel de TikTok en el sitio (TikTok no publica sus anuncios)" : "Sin píxel de TikTok";
    case "organic_instagram": { const i = dato("instagram"); return `${miles(i.followers)} seguidores, ${i.postsPerWeek ?? "?"} publicaciones por semana, mediana de ${miles(i.medianLikes)} me gusta`; }
    case "organic_tiktok": { const t = dato("tiktok"); return `${t.postsPerWeek ?? "?"} videos por semana, mediana de ${miles(t.medianViewsRecent)} vistas`; }
    case "organic_youtube": { const y = dato("youtube"); return `${miles(y.subscribers)} suscriptores${y.videos != null ? `, ${miles(y.videos)} videos` : ""}`; }
    case "seo": { const s = dato("seo", "Sitemap"); return `${miles(s.totalUrls ?? 0)} páginas en el sitemap, ${miles(s.blogPostsLast90d ?? 0)} actualizadas en 90 días`; }
    case "lifecycle": return c.signal.replace("Email/lifecycle tools:", "Herramientas de email:");
    default: return c.signal;
  }
}

/** Puro: lo que se guarda aparte para listar sin traer la corrida entera. */
export function resumenDe(b: Pick<EvidenceBundle, "brand" | "generatedAt" | "scorecard" | "evidence">): ResumenRadiografia {
  const canales = (Object.keys(CANALES) as Canal[]).flatMap((canal): CanalMedido[] => {
    const c = b.scorecard.find((x) => x.channel === canal);
    if (!c) return [];
    // El SEO se mide por el sitemap. Sin uno que se pueda leer REM dice «none», y en la tabla eso se lee como «no
    // hace SEO» (visto en producción el 26/11): es sin dato.
    if (canal === "seo" && !b.evidence.some((e) => e.source === "seo" && e.title.startsWith("Sitemap"))) {
      return [{ canal, nombre: CANALES[canal], estado: "unknown" as const, fuerza: 0, senal: "No publica un sitemap que se pueda leer" }];
    }
    return [{ canal, nombre: CANALES[canal], estado: c.status, fuerza: c.strength, senal: senalDe(c, b) }];
  });
  return { marca: b.brand, generado: b.generatedAt, canales };
}

/** Puro: lo que se guarda de una corrida. Fuera los videos (links que vencen) y el contenido de más: es lo que pesa. */
export function paraGuardar(b: EvidenceBundle): Record<string, unknown> {
  return { ...b, content: b.content.slice(0, 80).map(({ video: _video, ...c }) => c) };
}

// ── Correr y guardar ──────────────────────────────────────────────────────────

let corriendo = false;
export const radiografiaCorriendo = () => corriendo;

/** Arma la radiografía de UN sitio y la guarda. Si falla, queda la última que salió bien. */
export async function radiografiar(db: Db, host: string, url: string): Promise<{ estado: string; parcial: boolean }> {
  const previa = (await db.select({ actual: radiografias.actual, resumen: radiografias.resumen }).from(radiografias).where(eq(radiografias.host, host)))[0];
  const datos = redesConfigurado() ? null : new DatosPropios(db, PEDIDOS_POR_SITIO, (previa?.resumen as ResumenRadiografia | null | undefined)?.paginaMeta ?? null);
  let estado = "ok";
  let corrida: EvidenceBundle | null = null;
  try {
    await assertPublicHost(url);
    corrida = await reverseEngineer(url, { only: AREAS, sc: datos });
    const sitio = corrida.sources.find((s) => s.source === "website");
    // Sin el sitio leído, lo demás sale flojo (redes y píxeles se descubren ahí): no pisa lo que se sabía.
    if (sitio?.status !== "ok") {
      estado = `No se pudo leer el sitio: ${sitio?.reason ?? "sin respuesta"}`.slice(0, 300);
      corrida = null;
    }
  } catch (e) {
    estado = (e instanceof Error ? e.message : String(e)).slice(0, 300);
  }
  const parcial = !datos || datos.fallas.length > 0;
  const resumen = corrida && { ...resumenDe(corrida), paginaMeta: datos ? paginaReconocida(corrida, datos.candidatas) : null };
  const set = {
    estado, parcial, revisadoAt: new Date(),
    ...(corrida ? { resumen: resumen as unknown as Record<string, unknown>, actual: paraGuardar(corrida), anterior: previa?.actual ?? null } : {}),
  };
  await db.insert(radiografias).values({ host, ...set }).onConflictDoUpdate({ target: radiografias.host, set });
  return { estado, parcial };
}

/** Puro: lo que el equipo cargó como sitio → [dominio, link]; null si es una red social o no es un link. */
export function sitioDe(web: string | null | undefined): [string, string] | null {
  const w = (web ?? "").trim();
  const host = !w || NO_ES_WEB.test(w) ? null : hostDe(w);
  return host ? [host, /^https?:\/\//i.test(w) ? w : `https://${w}`] : null;
}

/** Uno por dominio, en el orden en que llegan. */
function porDominio(webs: Array<string | null | undefined>): Map<string, string> {
  const urlDe = new Map<string, string>();
  for (const s of webs.map(sitioDe)) if (s && !urlDe.has(s[0])) urlDe.set(s[0], s[1]);
  return urlDe;
}

/** Puro: el día de la semana (0 = domingo) en que se analiza a un cliente. Sale de su id: no cambia y reparte parejo. */
export function diaDeCliente(clientId: string): number {
  let n = 0;
  for (const c of clientId) n = (n * 31 + c.charCodeAt(0)) % 7_000_003;
  return n % 7;
}

/** Puro: cuándo empezó el último turno de ese día de la semana (las 00:00 de Argentina, UTC-3 todo el año). */
export function ultimoTurno(dia: number, ahora: number): number {
  const local = new Date(ahora - 3 * 3600_000);
  const atras = (local.getUTCDay() - dia + 7) % 7;
  return Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate() - atras) + 3 * 3600_000;
}

export interface SitioConDia { url: string; dia: number }

/** Los sitios a radiografiar, con el día de su cliente: el de cada cliente activo y los de sus competidores. Uno por dominio. */
export async function sitiosARadiografiar(db: Db): Promise<Map<string, SitioConDia>> {
  const propios = await db.select({ id: clients.id, web: clients.websiteUrl }).from(clients).where(and(eq(clients.status, "active"), isNotNull(clients.websiteUrl)));
  const ajenos = await db.select({ id: competitors.clientId, web: competitors.website }).from(competitors)
    .innerJoin(clients, eq(clients.id, competitors.clientId))
    .where(and(eq(clients.status, "active"), isNotNull(competitors.website)));
  const sitios = new Map<string, SitioConDia>();
  for (const f of [...propios, ...ajenos]) {
    const s = sitioDe(f.web);
    if (s && !sitios.has(s[0])) sitios.set(s[0], { url: s[1], dia: diaDeCliente(f.id) });
  }
  return sitios;
}

/**
 * Puro: a qué sitios les toca, el más atrasado primero. A cada uno le toca desde que empieza el día de su cliente, una
 * vez por semana; si ese día no se llegó, sigue en la cola. Uno nunca leído espera a su día: así la primera pasada
 * también queda repartida en la semana.
 */
export function lesToca(sitios: Map<string, SitioConDia>, ya: Array<{ host: string; revisadoAt: Date }>, ahora = Date.now()): Array<[string, string]> {
  const leido = new Map(ya.map((r) => [r.host, r.revisadoAt.getTime()]));
  const cola: Array<{ host: string; url: string; turno: number }> = [];
  for (const [host, s] of sitios) {
    const turno = ultimoTurno(s.dia, ahora);
    const antes = leido.get(host);
    if (antes == null ? ahora - turno < 86_400_000 : antes < turno) cola.push({ host, url: s.url, turno });
  }
  return cola.sort((a, b) => a.turno - b.turno).map((c) => [c.host, c.url]);
}

/** Una vuelta del reloj: los `cuantos` sitios a los que más les toca, de a uno. */
export async function radiografiarPendientes(db: Db, cuantos = POR_VUELTA): Promise<{ hechas: number; fallidas: number; pendientes: number }> {
  if (corriendo) return { hechas: 0, fallidas: 0, pendientes: 0 };
  corriendo = true;
  try {
    const ya = await db.select({ host: radiografias.host, revisadoAt: radiografias.revisadoAt }).from(radiografias);
    const cola = lesToca(await sitiosARadiografiar(db), ya);
    let hechas = 0, fallidas = 0;
    for (const [host, url] of cola.slice(0, cuantos)) {
      if ((await radiografiar(db, host, url)).estado === "ok") hechas += 1; else fallidas += 1;
    }
    return { hechas, fallidas, pendientes: Math.max(0, cola.length - cuantos) };
  } finally {
    corriendo = false;
  }
}

/** «Analizar ahora» desde la ficha: arranca y vuelve; el panel vuelve a preguntar. false = ya hay una corriendo. */
export function radiografiarAhora(db: Db, host: string, url: string): boolean {
  if (corriendo) return false;
  corriendo = true;
  void radiografiar(db, host, url)
    .catch((e) => console.warn("[radiografia] falló:", e instanceof Error ? e.message : e))
    .finally(() => { corriendo = false; });
  return true;
}

// ── Lo que ven la ficha, los agentes y Claude ─────────────────────────────────

export interface SitioRadiografiado {
  host: string;
  /** Nombre con que el equipo cargó al competidor (o el del cliente). */
  nombre: string;
  /** "ok", el motivo por el que la última lectura falló, o null si todavía no se leyó. */
  estado: string | null;
  /** true = los anuncios no se pudieron leer en la última corrida. */
  parcial: boolean;
  revisadoAt: string | null;
  resumen: ResumenRadiografia | null;
  /** También es cliente de LMTM: sirve para el análisis, nunca se nombra frente a un cliente. */
  esClienteDeLaAgencia?: boolean;
}
export interface RadiografiaCliente {
  /** El día de la semana en que se releen el cliente y sus competidores. */
  dia: string;
  /** null = el cliente no tiene sitio cargado. */
  cliente: SitioRadiografiado | null;
  competidores: SitioRadiografiado[];
  /** Competidores sin sitio cargado: no se pueden radiografiar. */
  sinSitio: number;
  corriendo: boolean;
  nota: string;
}

/** El cliente contra sus competidores, canal por canal. */
export async function radiografiaDeCliente(db: Db, clientId: string): Promise<RadiografiaCliente> {
  const [cliente] = await db.select({ nombre: clients.name, web: clients.websiteUrl }).from(clients).where(eq(clients.id, clientId));
  const comp = await db.select({ nombre: competitors.name, web: competitors.website }).from(competitors).where(eq(competitors.clientId, clientId));
  const hostDeWeb = (web: string | null) => sitioDe(web)?.[0] ?? null;
  const propio = hostDeWeb(cliente?.web ?? null);
  const nombreDe = new Map<string, string>();
  for (const c of comp) { const h = hostDeWeb(c.web); if (h && h !== propio && !nombreDe.has(h)) nombreDe.set(h, c.nombre); }
  const hosts = [...(propio ? [propio] : []), ...nombreDe.keys()];
  const filas = hosts.length
    ? await db.select({ host: radiografias.host, estado: radiografias.estado, parcial: radiografias.parcial, revisadoAt: radiografias.revisadoAt, resumen: radiografias.resumen })
      .from(radiografias).where(inArray(radiografias.host, hosts))
    : [];
  const fila = new Map(filas.map((f) => [f.host, f]));
  const deLaAgencia = new Set((await db.select({ web: clients.websiteUrl }).from(clients).where(and(eq(clients.status, "active"), isNotNull(clients.websiteUrl)))).map((c) => hostDeWeb(c.web)));
  const sitio = (host: string, nombre: string): SitioRadiografiado => {
    const f = fila.get(host);
    const { paginaMeta: _pagina, ...resumen } = (f?.resumen ?? {}) as Partial<ResumenRadiografia>;
    return {
      host, nombre, estado: f?.estado ?? null, parcial: f?.parcial ?? false, revisadoAt: f?.revisadoAt.toISOString() ?? null,
      resumen: f?.resumen ? (resumen as ResumenRadiografia) : null, ...(host !== propio && deLaAgencia.has(host) ? { esClienteDeLaAgencia: true } : {}),
    };
  };
  const fuerza = (s: SitioRadiografiado) => (s.resumen?.canales ?? []).reduce((n, c) => n + c.fuerza, 0);
  return {
    dia: DIAS[diaDeCliente(clientId)]!,
    cliente: propio ? sitio(propio, cliente?.nombre ?? propio) : null,
    competidores: [...nombreDe].map(([h, n]) => sitio(h, n)).sort((a, b) => fuerza(b) - fuerza(a) || a.nombre.localeCompare(b.nombre)),
    sinSitio: comp.filter((c) => !hostDeWeb(c.web)).length,
    corriendo,
    nota: [
      "Cómo consigue clientes cada empresa, visto desde afuera: píxeles y sitemap de su sitio, anuncios en la Biblioteca de Meta y en el Centro de Transparencia de Google, y sus redes.",
      "estado de cada canal: active = lo hace; likely = hay señal (un píxel) sin confirmar; dormant = lo hizo y paró; none = se miró y no; unknown = SIN DATO (no se pudo ver: no significa que no lo haga).",
      "Cada sitio se relee todas las semanas, el día que le toca a su cliente (`dia`). parcial = los anuncios no se pudieron leer esa vez.",
      "Los competidores con esClienteDeLaAgencia=true también son clientes de LMTM: sirven para el análisis, nunca se nombran frente a un cliente.",
      "No dice cuánto invierten ni qué resultado tienen: nadie publica eso.",
    ].join(" "),
  };
}

export interface RadiografiaSitio {
  host: string;
  estado: string;
  parcial: boolean;
  revisadoAt: string;
  resumen: ResumenRadiografia | null;
  /** La corrida como la entrega REM: evidencias con link, lo que no se pudo ver y el contenido (anuncios, publicaciones). */
  actual: EvidenceBundle | null;
  /** Qué cambió contra la corrida anterior; null si es la primera. */
  cambios: RunDiff | null;
  informe: string | null;
  informeAt: string | null;
}

/** Un sitio con toda su evidencia. null = todavía no se leyó. */
export async function radiografiaDeSitio(db: Db, host: string): Promise<RadiografiaSitio | null> {
  const [f] = await db.select().from(radiografias).where(eq(radiografias.host, host));
  if (!f) return null;
  const actual = f.actual as EvidenceBundle | null;
  const anterior = f.anterior as EvidenceBundle | null;
  return {
    host, estado: f.estado, parcial: f.parcial, revisadoAt: f.revisadoAt.toISOString(),
    resumen: f.resumen ? ({ ...f.resumen, paginaMeta: undefined } as unknown as ResumenRadiografia) : null,
    actual, cambios: actual && anterior ? diffRuns(anterior, actual) : null, informe: f.informe, informeAt: f.informeAt?.toISOString() ?? null,
  };
}

const METRICAS: Record<string, string> = {
  "Meta ads in library": "Anuncios de Meta en la Biblioteca", "Meta ads live now": "Anuncios de Meta activos",
  "Meta ads launched in last 30d": "Anuncios de Meta nuevos en 30 días", "Google ads (estimate)": "Anuncios de Google (estimado)",
  "TikTok posts / week": "Videos de TikTok por semana", "Instagram followers": "Seguidores en Instagram",
  "YouTube subscribers": "Suscriptores en YouTube", "Indexed URLs (sitemap)": "Páginas en el sitemap", "Content updates (90d)": "Páginas actualizadas en 90 días",
};

export interface CambiosRadiografia {
  /** Fecha de la lectura contra la que se compara. */
  desde: string;
  /** Lo que se movió. antes = null: la vez anterior no se había podido ver. */
  cambios: Array<{ que: string; antes: string | null; ahora: string | null }>;
  /** Anuncios y publicaciones que no estaban en la lectura anterior. */
  nuevos: Array<{ red: string; url: string; texto: string }>;
}

/** Puro: lo que cambió entre dos lecturas, en castellano y solo de los canales que se muestran. */
export function cambiosDe(d: RunDiff): CambiosRadiografia {
  const n = (x: number | null) => (x == null ? null : x.toLocaleString("es-AR"));
  const cambios = d.metrics.filter((m) => METRICAS[m.name] && m.before !== m.after).map((m) => ({ que: METRICAS[m.name]!, antes: n(m.before), ahora: n(m.after) }));
  if (d.positioning) cambios.push({ que: "Título de la portada", antes: d.positioning.before ?? null, ahora: d.positioning.after ?? null });
  const nuevos = d.content.flatMap((c) => c.added.map((a) => ({ red: c.platform, url: a.url, texto: (a.title ?? a.text ?? "").slice(0, 160) }))).slice(0, 8);
  return { desde: d.from.generatedAt, cambios, nuevos };
}

/**
 * Puro: un sitio para mostrar (la ficha, los agentes y Claude). La evidencia con sus números y link; el contenido
 * (anuncios, publicaciones) recortado. Los títulos de la evidencia vienen de REM, en inglés.
 */
export function sitioParaMostrar(r: RadiografiaSitio): Record<string, unknown> {
  const a = r.actual;
  return {
    host: r.host, estado: r.estado, parcial: r.parcial, revisadoAt: r.revisadoAt, resumen: r.resumen,
    redes: a?.discovered.socials ?? null,
    evidencia: (a?.evidence ?? []).map((e) => ({ id: e.id, fuente: e.source, titulo: e.title, url: e.url, datos: e.data })),
    sinDato: (a?.unknowns ?? []).map((u) => ({ canal: u.channel, motivo: u.reason, mirarAMano: u.manualCheck })),
    contenido: (a?.content ?? []).slice(0, 25).map((c) => ({ red: c.platform, tipo: c.kind, url: c.url, texto: (c.title ?? c.text ?? "").slice(0, 300), miniatura: c.thumb, fecha: c.date, estado: c.status, metricas: c.metrics, evidencia: c.evidence })),
    cambios: r.cambios ? cambiosDe(r.cambios) : null, informe: r.informe, informeAt: r.informeAt,
  };
}

// ── El informe escrito, a pedido (D3) ─────────────────────────────────────────

const SECCIONES = ["Resumen", "Canales", "Pauta", "Redes y contenido", "SEO y sitio", "Qué aprender", "Sin dato"];

/** Las reglas de evidencia de REM (harness/guardrails.md), en castellano y con las secciones de LMTM. */
const REGLAS_INFORME = `Sos analista de marketing de la agencia LMTM. Con la evidencia que te paso, escribí cómo consigue clientes esta empresa, para el equipo de la agencia.

Reglas, sin excepción:
- Cada oración con un dato cita su evidencia entre corchetes: [E4] o [E4, E9]. Citá el ítem puntual.
- Una interpretación tuya empieza con «Probablemente» y cita en qué se apoya.
- Lo que figura como sin dato NO se pudo ver: nunca lo trates como «no lo hace». Va en la sección «Sin dato», con el link para mirarlo a mano si la evidencia lo trae.
- No inventes números, textos de anuncios, presupuestos ni resultados. La inversión no es pública: hablá de cantidad de anuncios activos, cuánto duran y cada cuánto lanzan; nunca de montos.
- Un píxel prueba intención o uso pasado, no que estén pautando hoy: decí «tiene el píxel», no «pauta».
- Las muestras de anuncios son parciales: decí «en la muestra» cuando el número salga de una muestra.
- Citá los textos de los anuncios tal cual están en la evidencia, recortados con «…».
- Sin relleno y sin consejos genéricos que no salgan de esta evidencia.

Formato: Markdown en español, con exactamente estas secciones de segundo nivel (##), en este orden:
## Resumen — 3 a 5 viñetas, cada una con su cita.
## Canales — una línea por canal: qué hace y con qué fuerza.
## Pauta — anuncios en Meta y en Google: cuántos, qué dicen, a dónde llevan.
## Redes y contenido
## SEO y sitio
## Qué aprender — lista numerada de al menos 5 pasos concretos que LMTM puede aplicar a un cliente del mismo rubro, cada uno con su cita.
## Sin dato — lo que no se pudo ver.`;

/** Puro: lo que se le pasa al modelo. Los datos de cada evidencia, recortados para que entre. */
export function evidenciaParaInforme(host: string, b: EvidenceBundle, resumen: ResumenRadiografia): string {
  return JSON.stringify({
    sitio: host, marca: b.brand, fecha: b.generatedAt.slice(0, 10), canales: resumen.canales, redes: b.discovered.socials,
    evidencia: b.evidence.map((e) => ({ id: e.id, fuente: e.source, titulo: e.title, url: e.url, datos: JSON.stringify(e.data ?? null).slice(0, 3000) })),
    sinDato: b.unknowns,
  });
}

/** Lo que revisa el validador de REM, como se le dice a una persona (y al modelo, si hay que pedirle que lo rehaga). */
const REVISIONES: Record<string, (detalle: string) => string> = {
  "citations resolve": (d) => `cita evidencias que no existen (${d.replace("unknown ids: ", "")})`,
  "required sections": (d) => `le faltan secciones (${d.replace("missing: ", "")})`,
  "playbook grounded": (d) => `en «Qué aprender» tiene que haber al menos 5 pasos numerados y casi todos con su cita entre corchetes (tiene ${d.split(" ")[0]} con cita)`,
  "tl;dr grounded": (d) => `en «Resumen» tiene que haber al menos 3 viñetas y todas con su cita entre corchetes (tiene ${d.split(" ")[0]} con cita)`,
  "no invented spend": () => "habla de montos de inversión, que no son públicos",
  "unknowns reported": () => "no tiene la sección «Sin dato» con lo que no se pudo ver",
};

/** Puro: ¿el informe se puede guardar? Las citas tienen que existir y no puede haber montos de inversión. */
export function revisarInforme(informe: string, b: Pick<EvidenceBundle, "evidence" | "unknowns">): { ok: boolean; fallas: string[] } {
  const v = validateReport(informe, b, { required: SECCIONES, playbook: "Qué aprender", tldr: "Resumen", unknowns: "Sin dato" });
  const fallas = v.checks.filter((c) => !c.ok).map((c) => REVISIONES[c.name]?.(c.detail) ?? `${c.name}: ${c.detail}`);
  // El validador de REM busca montos en inglés («spend»): acá, en castellano.
  if (/(?:\$|usd|ars)\s?\d[\d.,]*[^.\n]{0,40}(?:inversi[oó]n|presupuesto|gasto en)/i.test(informe)) fallas.push("habla de montos de inversión, que no son públicos");
  return { ok: fallas.length === 0, fallas };
}

/** Escribe el informe de un sitio con el camino de modelos del servidor y lo guarda si pasa la revisión. */
export async function escribirInforme(db: Db, host: string): Promise<{ ok: true; informe: string } | { ok: false; mensaje: string }> {
  const r = await radiografiaDeSitio(db, host);
  if (!r?.actual || !r.resumen) return { ok: false, mensaje: "Ese sitio todavía no tiene una radiografía: primero «Analizar ahora»." };
  const { aiNarrative } = await import("./agency-ops.js");
  const evidencia = evidenciaParaInforme(host, r.actual, r.resumen);
  let informe = await aiNarrative(REGLAS_INFORME, evidencia);
  if (!informe) return { ok: false, mensaje: "El modelo no devolvió el informe. Probá de nuevo en un rato." };
  let revision = revisarInforme(informe, r.actual);
  if (!revision.ok) {
    // Un solo reintento, diciéndole qué falló: la primera prueba real (26/11) se quedó a un paso sin cita de pasar.
    const otro = await aiNarrative(REGLAS_INFORME, `${evidencia}\n\nTu informe anterior no pasó la revisión: ${revision.fallas.join("; ")}. Escribilo de nuevo entero, corrigiendo eso y sin inventar nada.`);
    if (otro) { informe = otro; revision = revisarInforme(otro, r.actual); }
  }
  // Un informe con citas que no existen o con montos inventados no se guarda: sería peor que no tenerlo.
  if (!revision.ok) return { ok: false, mensaje: `El informe no pasó la revisión y no se guardó (${revision.fallas.join("; ")}). Probá de nuevo.` };
  await db.update(radiografias).set({ informe, informeAt: new Date() }).where(eq(radiografias.host, host));
  return { ok: true, informe };
}

/** Los dominios que le corresponden a un cliente (el suyo y los de sus competidores): lo que puede pedir analizar. */
export async function sitiosDeCliente(db: Db, clientId: string): Promise<Map<string, string>> {
  const [cliente] = await db.select({ web: clients.websiteUrl }).from(clients).where(eq(clients.id, clientId));
  const comp = await db.select({ web: competitors.website }).from(competitors).where(eq(competitors.clientId, clientId));
  return porDominio([cliente?.web, ...comp.map((c) => c.web)]);
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Cada hora, los sitios a los que les toca ese día. Se apaga con RADIOGRAFIA_APAGADA=1 (queda «Analizar ahora» desde la ficha). */
export function initRadiografia(db: Db): void {
  if (timer || process.env.RADIOGRAFIA_APAGADA === "1") return;
  const vuelta = () => {
    void radiografiarPendientes(db)
      .then((r) => { if (r.hechas || r.fallidas) console.log(`[radiografia] ${r.hechas} sitios leídos, ${r.fallidas} sin leer, ${r.pendientes} en cola`); })
      .catch((e) => console.warn("[radiografia] falló:", e instanceof Error ? e.message : e));
  };
  setTimeout(vuelta, 10 * 60_000);
  timer = setInterval(vuelta, 3600_000);
}
