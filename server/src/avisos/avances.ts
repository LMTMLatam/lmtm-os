// LMTM-OS: el resumen de avances por cliente (pedido de Marcos, audio del 08/12: que le cuenten lo que se hizo, «armé esto,
// hice esto, mejoré tal cosa», no solo las alertas; de GALA no veía nada porque no tuvo nada crítico).
//
// QUÉ DICE, Y DE DÓNDE SALE (todo de la base, nada escrito por un modelo)
//   · Se publicó: organic_posts (Instagram y Facebook leídos de la red; el mismo texto en las dos cuenta una vez).
//   · Se preparó: agent_deliverables (guiones, videos, piezas gráficas, análisis). No entran planes, descartados ni lo
//     que no pasó el control o el equipo marcó que no sirve.
//   · Web y pauta: agent_actions que salieron bien (ok ≠ false y sin error). Vaciar la caché no se cuenta.
//   · Informe: informes_semanales publicados.
//   · Se resolvió: decisiones verificadas (se hizo y el problema dejó de aparecer en los datos).
//   · Se destacó: la mejor publicación de las últimas dos semanas que dobló lo normal de su cuenta (contenido-analisis).
//   · Pendiente: decisiones abiertas que esperan al cliente o una aprobación. Solo en los clientes que tuvieron avances.
//
// CUÁNDO: de lunes a viernes a las 18, lo nuevo desde el anterior; los lunes a las 9:30, la semana que terminó.
// A DÓNDE: LMTM_RESUMEN_AVANCES (wa-embudo, destinoDeAvances). Vacía, no corre.
import type { Db } from "@paperclipai/db";
import { waOutbox } from "@paperclipai/db";
import { and, eq, gte, like, sql } from "drizzle-orm";
import { analisisContenido, nombreFormato } from "../services/contenido-analisis.js";
import { clienteReal } from "../services/intel-common.js";
import { avisarA, destinoDeAvances } from "../services/wa-embudo.js";
import { urlDeHoy } from "./incidentes.js";
import { diaLocal } from "./politica.js";
import { fechaLarga } from "./resumen.js";

export const ORIGEN = "resumen-avances";
const HORA = 3_600_000;
const DIA = 24 * HORA;
const TOPE = 60;

type Cli = { clientId: string; cliente: string };
export interface Filas {
  posts: Array<Cli & { tipo: string | null; texto: string | null }>;
  acciones: Array<Cli & { kind: string; detail: Record<string, unknown> | null }>;
  piezas: Array<Cli & { kind: string; titulo: string; sirve: string | null; apto: string | null }>;
  informes: Cli[];
  resueltas: Array<Cli & { tipo: string }>;
  abiertas: Array<Cli & { tipo: string; que: string; responsable: string | null }>;
  destacados: Array<Cli & { red: string; formato: string; fecha: string; indice: number; permalink: string | null }>;
}

export interface Avance { clientId: string; cliente: string; lineas: string[]; pendientes: string[] }

// ── Puro ─────────────────────────────────────────────────────────────────────

const PLURAL: Record<string, [string, string]> = {
  reel: ["reel", "reels"], carrusel: ["carrusel", "carruseles"], foto: ["foto", "fotos"], video: ["video", "videos"],
  guion: ["guion de video", "guiones de video"], texto: ["texto para posts", "textos para posts"], grafica: ["pieza gráfica", "piezas gráficas"], analisis: ["análisis", "análisis"],
};
const nombre = (k: string, n: number) => (PLURAL[k] ?? ["post", "posts"])[n === 1 ? 0 : 1];
const lista = (xs: string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} y ${xs[xs.length - 1]}`);
const pesos = (n: unknown) => `$${Math.round(Number(n)).toLocaleString("es-AR")}`;
const veces = (x: number) => `${x.toFixed(x >= 10 ? 0 : 1).replace(".", ",")}×`;
const ddmm = (f: string) => `${f.slice(8, 10)}/${f.slice(5, 7)}`;
const RED: Record<string, string> = { instagram: "Instagram", facebook: "Facebook" };

/** Cuenta por clave, en orden de aparición: «2 carruseles y 1 reel». */
function contar(claves: string[]): string {
  const n = new Map<string, number>();
  for (const k of claves) n.set(k, (n.get(k) ?? 0) + 1);
  return lista([...n.entries()].map(([k, c]) => `${c} ${nombre(k, c)}`));
}

/** El mismo post en Instagram y Facebook trae el mismo texto: se cuenta una vez, con el formato de Instagram. */
function publicados(posts: Filas["posts"]): string[] {
  const porTexto = new Map<string, string>();
  let sinTexto = 0;
  for (const p of posts) {
    const f = nombreFormato(p.tipo);
    const k = (p.texto ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 60);
    if (!k) { porTexto.set(`#${sinTexto++}`, f); continue; }
    const antes = porTexto.get(k);
    if (!antes || antes === "texto") porTexto.set(k, f);
  }
  return [...porTexto.values()];
}

function pieza(p: Filas["piezas"][number]): string | null {
  if (p.sirve === "false" || p.apto === "false") return null;
  if (/^gui[oó]n/i.test(p.titulo.trim())) return "guion";
  if (p.kind === "video") return "video";
  if (p.kind === "placa" || p.kind === "imagen") return "grafica";
  if (p.kind === "report" || p.kind === "research" || p.kind === "campaign_spec") return "analisis";
  if (p.kind === "copy") return "texto";
  return null;
}

const SEGURIDAD = new Set(["web_actualizar_plugins", "web_actualizar_temas", "web_actualizar_wordpress", "web_version_php", "web_instalar_ssl", "web_desactivar_plugin", "web_bajar_administrador"]);

/** Lo de la web y la pauta, en palabras. Solo lo que salió bien. */
function acciones(xs: Filas["acciones"]): { web: string[]; pauta: string[] } {
  const ok = xs.filter((x) => x.detail?.ok !== false && x.detail?.error == null);
  const de = (k: string) => ok.filter((x) => x.kind === k);
  const largo = (v: unknown) => (Array.isArray(v) ? v.length : 0);
  const suma = (k: string, campo: string) => de(k).reduce((s, x) => s + largo(x.detail?.[campo]), 0);
  const web: string[] = [];
  const textos = de("web_reemplazar_texto").length;
  if (textos) web.push(`se mejoraron textos (${textos} ${textos === 1 ? "cambio" : "cambios"})`);
  if (de("web_seo_titulo").length) web.push("se mejoró cómo aparece en Google");
  const imagenes = suma("web_seo_alt", "respaldo");
  if (imagenes) web.push(imagenes === 1 ? "se describió 1 imagen para Google" : `se describieron ${imagenes} imágenes para Google`);
  if (de("web_seo_plugin").length) web.push("se instaló la herramienta de SEO");
  if (ok.some((x) => SEGURIDAD.has(x.kind))) web.push("se puso al día la seguridad");
  if (de("web_quitar_spam").length) web.push("se limpió contenido basura");
  const links = de("web_crear_redireccion").length;
  if (links) web.push(links === 1 ? "se arregló un link" : `se arreglaron ${links} links`);

  const pauta: string[] = [];
  const sumadas = suma("add_keywords", "agregadas");
  if (sumadas) pauta.push(sumadas === 1 ? "se sumó 1 búsqueda de Google que ya trae consultas" : `se sumaron ${sumadas} búsquedas de Google que ya traen consultas`);
  const sacadas = suma("add_negative_keywords", "terminos");
  if (sacadas) pauta.push(sacadas === 1 ? "se sacó 1 búsqueda que gastaba sin traer consultas" : `se sacaron ${sacadas} búsquedas que gastaban sin traer consultas`);
  const presupuestos = de("set_budget").flatMap((x) => {
    const [a, b] = [Number(x.detail?.anterior), Number(x.detail?.nuevo)];
    return Number.isFinite(a) && Number.isFinite(b) && a !== b ? [`«${String(x.detail?.nombre ?? "un conjunto")}» de ${pesos(a)} a ${pesos(b)}`] : [];
  });
  if (presupuestos.length) pauta.push(`se ajustó el presupuesto por día: ${lista(presupuestos.slice(0, 2))}${presupuestos.length > 2 ? ` y ${presupuestos.length - 2} más` : ""}`);
  const pausados = de("pause_ad_entity").map((x) => `«${String(x.detail?.name ?? "un anuncio")}»`);
  if (pausados.length) pauta.push(`se pausó ${lista(pausados.slice(0, 3))}${pausados.length > 3 ? ` y ${pausados.length - 3} más` : ""}`);
  return { web, pauta };
}

/** Qué se resolvió, según el tipo de la decisión verificada. Los tipos que no son un problema (ideas, ángulos) no entran. */
export function resuelto(tipo: string): string | null {
  if (tipo === "cadena:contenido_incompleto") return "se completaron posts que estaban incompletos";
  if (tipo === "cadena:sin_calendario") return "se cargó el calendario del mes";
  if (tipo.startsWith("cadena:")) return "se destrabó la publicación automática";
  if (tipo === "contenido:sin_stories") return "volvieron a salir stories";
  if (tipo.startsWith("cobertura:")) return "volvieron a llegar los datos de sus cuentas";
  if (tipo === "pauta:gasto_caido") return "la pauta volvió a gastar normal";
  if (tipo === "pauta:fatiga" || tipo === "pauta:fatiga_aviso") return "se renovaron anuncios que la gente ya había visto mucho";
  if (tipo === "pauta:sin_leads") return "se cambió un anuncio que no traía consultas";
  if (tipo === "pauta:landing") return "se mejoró la página a la que llega la pauta";
  if (tipo === "saldo:bajo") return "se cargó saldo";
  if (tipo === "saldo:frenada") return "se destrabó la cuenta de anuncios";
  return null;
}

/**
 * Lo que espera a alguien y vale contarle a Marcos; lo demás ya está en el parte de las 9 o es interno. Los informes sin
 * publicar no van por cliente (eran casi todos): van en una línea al pie.
 */
const PENDIENTE = new Set(["saldo:bajo", "saldo:frenada", "pauta:escalar", "pauta:sumar_keywords"]);
export const informesSinPublicar = (f: Filas) => new Set(f.abiertas.filter((x) => x.tipo === "informe:publicar").map((x) => x.clientId)).size;

/** Puro. Un renglón por tema y por cliente; solo los clientes con algún avance. Ordenados por cuánto se hizo. */
export function avancesPorCliente(f: Filas): Avance[] {
  const por = new Map<string, Avance>();
  const de = (c: Cli) => {
    const a = por.get(c.clientId) ?? { clientId: c.clientId, cliente: c.cliente.trim(), lineas: [], pendientes: [] };
    por.set(c.clientId, a);
    return a;
  };
  const agrupar = <T extends Cli>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(x.clientId, [...(m.get(x.clientId) ?? []), x]);
    return m;
  };
  for (const [, xs] of agrupar(f.posts)) {
    const p = publicados(xs);
    de(xs[0]).lineas.push(`📣 Se ${p.length === 1 ? "publicó" : "publicaron"} ${contar(p)}`);
  }
  for (const [, xs] of agrupar(f.piezas)) {
    // Una pieza corregida vuelve con otro título («(v2 corregido)», otra fecha entre paréntesis): se cuenta una vez.
    const unicas = new Map(xs.map((x) => [`${x.kind}|${x.titulo.toLowerCase().replace(/\([^)]*\)?/g, "").replace(/[^\p{L}\p{N}]+/gu, "").slice(0, 50)}`, x]));
    const p = [...unicas.values()].map(pieza).filter((x): x is string => !!x);
    if (p.length) de(xs[0]).lineas.push(`🎬 Se ${p.length === 1 ? "preparó" : "prepararon"} ${contar(p)}`);
  }
  for (const [, xs] of agrupar(f.acciones)) {
    const { web, pauta } = acciones(xs);
    if (web.length) de(xs[0]).lineas.push(`🌐 En la web: ${lista(web)}`);
    if (pauta.length) de(xs[0]).lineas.push(`🎯 En la pauta: ${lista(pauta)}`);
  }
  for (const [, xs] of agrupar(f.informes)) de(xs[0]).lineas.push("📊 Se publicó el informe semanal");
  for (const [, xs] of agrupar(f.resueltas)) {
    const r = [...new Set(xs.map((x) => resuelto(x.tipo)).filter((x): x is string => !!x))];
    if (r.length) de(xs[0]).lineas.push(`🔧 Se resolvió: ${lista(r)}`);
  }
  for (const d of f.destacados) {
    de(d).lineas.push(`⭐ Su ${d.formato} de ${RED[d.red] ?? d.red} del ${ddmm(d.fecha)} rindió ${veces(d.indice)} lo normal de la cuenta${d.permalink ? `: ${d.permalink}` : ""}`);
  }
  for (const [id, xs] of agrupar(f.abiertas.filter((x) => PENDIENTE.has(x.tipo)))) {
    const a = por.get(id);
    if (!a) continue;
    for (const x of xs.slice(0, 2)) a.pendientes.push(`⏳ ${x.responsable === "cliente" ? "Espera al cliente" : "Pendiente nuestro"}: ${x.que.replace(/^./, (c) => c.toLowerCase())}`);
  }
  return [...por.values()].filter((a) => a.lineas.length).sort((a, b) => b.lineas.length - a.lineas.length || a.cliente.localeCompare(b.cliente));
}

const corto = (s: string, n: number) => { const x = Array.from(s); return x.length > n ? `${x.slice(0, n - 1).join("")}…` : s; };
const hhmm = (d: Date) => new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(d);

/** Puro. El texto, tal como se lee en el celular. */
export function armarAvances(o: { semanal: boolean; desde: Date; hasta: Date; avances: Avance[]; url: string; informesSinPublicar?: number }): string {
  const titulo = o.semanal
    ? `*Avances de la semana · del ${fechaLarga(o.desde)} al ${fechaLarga(new Date(o.hasta.getTime() - 1))}*`
    : `*Avances del día · ${fechaLarga(o.hasta)}*`;
  const sub = o.semanal ? "" : `_Lo nuevo desde el ${fechaLarga(o.desde)} a las ${hhmm(o.desde)}._`;
  const informes = o.informesSinPublicar ? [`⏳ ${o.informesSinPublicar === 1 ? "1 informe semanal espera" : `${o.informesSinPublicar} informes semanales esperan`} que alguien lo${o.informesSinPublicar === 1 ? "" : "s"} lea y publique.`] : [];
  if (!o.avances.length) return [titulo, ...(sub ? [sub] : []), "", "No hubo avances registrados en ningún cliente.", ...(informes.length ? ["", ...informes] : []), "", o.url].join("\n");
  const bloques = o.avances.slice(0, TOPE).map((a) => [`*${a.cliente}*`, ...a.lineas.map((l) => corto(l, 320)), ...a.pendientes.map((l) => corto(l, 200))].join("\n"));
  const mas = o.avances.length - TOPE;
  return [
    titulo,
    `${sub ? `${sub} ` : ""}_${o.avances.length} ${o.avances.length === 1 ? "cliente" : "clientes"} con avances._`,
    "",
    bloques.join("\n\n"),
    ...(mas > 0 ? ["", `_y ${mas} ${mas === 1 ? "cliente" : "clientes"} más_`] : []),
    ...(informes.length ? ["", ...informes] : []),
    "",
    `Detalle por cliente: ${o.url}`,
  ].join("\n");
}

/** Puro. Qué toca a esta hora de Buenos Aires (día 0 = domingo). */
export function queToca(dia: number, hhmmNum: number): "semanal" | "diario" | null {
  if (dia === 1 && hhmmNum >= 930 && hhmmNum < 1200) return "semanal";
  if (dia >= 1 && dia <= 5 && hhmmNum >= 1800 && hhmmNum < 2100) return "diario";
  return null;
}

// ── Con DB ───────────────────────────────────────────────────────────────────

const filas = (r: unknown) => ((r as { rows?: unknown[] }).rows ?? (r as unknown[])) as Array<Record<string, unknown>>;
const s = (v: unknown) => (v == null ? "" : String(v));

export async function datosDeAvances(db: Db, desde: Date, hasta: Date, semanal: boolean): Promise<Filas> {
  const [d, h] = [desde.toISOString(), hasta.toISOString()];
  const real = clienteReal();
  const [posts, acc, pie, inf, res, abi] = await Promise.all([
    db.execute(sql`select p.client_id, clients.name cliente, p.post_type tipo, p.message texto from organic_posts p join clients on clients.id = p.client_id
      where p.created_time >= ${d}::timestamptz and p.created_time < ${h}::timestamptz and ${real}`),
    db.execute(sql`select x.client_id, clients.name cliente, x.kind, x.detail from agent_actions x join clients on clients.id = x.client_id
      where x.created_at >= ${d}::timestamptz and x.created_at < ${h}::timestamptz and ${real}`),
    db.execute(sql`select x.client_id, clients.name cliente, x.kind, x.title titulo, x.metadata->'veredicto'->>'sirve' sirve, x.metadata->'revision'->>'apto' apto
      from agent_deliverables x join clients on clients.id = x.client_id
      where x.created_at >= ${d}::timestamptz and x.created_at < ${h}::timestamptz and ${real}`),
    db.execute(sql`select x.client_id, clients.name cliente from informes_semanales x join clients on clients.id = x.client_id
      where x.publicado_at >= ${d}::timestamptz and x.publicado_at < ${h}::timestamptz and ${real}`),
    db.execute(sql`select x.client_id, clients.name cliente, x.tipo from decisiones x join clients on clients.id = x.client_id
      where x.estado = 'verificada' and x.verificada_at >= ${d}::timestamptz and x.verificada_at < ${h}::timestamptz and ${real}`),
    db.execute(sql`select x.client_id, clients.name cliente, x.tipo, x.que, x.responsable from decisiones x join clients on clients.id = x.client_id
      where x.estado = 'abierta' and ${real} order by x.created_at desc`),
  ]);
  const cli = (r: Record<string, unknown>) => ({ clientId: s(r.client_id), cliente: s(r.cliente) });
  return {
    posts: filas(posts).map((r) => ({ ...cli(r), tipo: s(r.tipo) || null, texto: s(r.texto) || null })),
    acciones: filas(acc).map((r) => ({ ...cli(r), kind: s(r.kind), detail: (r.detail as Record<string, unknown> | null) ?? null })),
    piezas: filas(pie).map((r) => ({ ...cli(r), kind: s(r.kind), titulo: s(r.titulo), sirve: r.sirve == null ? null : s(r.sirve), apto: r.apto == null ? null : s(r.apto) })),
    informes: filas(inf).map(cli),
    resueltas: filas(res).map((r) => ({ ...cli(r), tipo: s(r.tipo) })),
    abiertas: filas(abi).map((r) => ({ ...cli(r), tipo: s(r.tipo), que: s(r.que), responsable: s(r.responsable) || null })),
    destacados: await destacados(db, desde, semanal),
  };
}

/**
 * La mejor publicación reciente de cada cliente, si dobló lo normal de su cuenta. Las métricas llegan de noche, así que
 * en el diario entra la de hasta 3 días antes del período, salvo que ya se haya contado en un resumen anterior.
 */
async function destacados(db: Db, desde: Date, semanal: boolean): Promise<Filas["destacados"]> {
  const a = await analisisContenido(db).catch((e) => { console.warn("[avances] análisis de contenido:", e instanceof Error ? e.message : e); return null; });
  if (!a) return [];
  const piso = diaLocal(new Date(desde.getTime() - (semanal ? 0 : 3 * DIA)));
  const dichos = semanal ? "" : filas(await db.execute(sql`select texto from wa_outbox where origen = ${ORIGEN} and estado = 'enviado' and created_at > now() - interval '21 days'`)).map((r) => s(r.texto)).join("\n");
  return a.clientes.flatMap((c) => {
    const e = c.mejorReciente;
    if (!e || e.fecha.slice(0, 10) < piso || (e.permalink && dichos.includes(e.permalink))) return [];
    return [{ clientId: e.clientId, cliente: e.cliente, red: e.red, formato: e.formato, fecha: e.fecha, indice: e.indice, permalink: e.permalink }];
  });
}

/** Desde cuándo: el semanal, la semana calendario que terminó; el diario, desde el último diario que salió (máximo 4 días). */
async function ventana(db: Db, tipo: "semanal" | "diario", ahora: Date): Promise<{ desde: Date; hasta: Date }> {
  if (tipo === "semanal") {
    const hasta = new Date(`${diaLocal(ahora)}T00:00:00-03:00`);
    return { desde: new Date(hasta.getTime() - 7 * DIA), hasta };
  }
  const [u] = await db.select({ at: sql<string | null>`max(${waOutbox.createdAt})` }).from(waOutbox)
    .where(and(like(waOutbox.clave, `${ORIGEN}:diario:%`), eq(waOutbox.estado, "enviado"), gte(waOutbox.createdAt, new Date(ahora.getTime() - 4 * DIA))));
  return { desde: u?.at ? new Date(u.at) : new Date(ahora.getTime() - DIA), hasta: ahora };
}

/** El texto tal como saldría ahora, sin mandarlo (para la ruta de ensayo). */
export async function ensayarAvances(db: Db, tipo: "semanal" | "diario", ahora = new Date()) {
  const { desde, hasta } = await ventana(db, tipo, ahora);
  const f = await datosDeAvances(db, desde, hasta, tipo === "semanal");
  const avances = avancesPorCliente(f);
  const url = (await urlDeHoy(db)).replace(/\/hoy$/, "/actividad");
  return { tipo, desde: desde.toISOString(), hasta: hasta.toISOString(), clientes: avances.length, texto: armarAvances({ semanal: tipo === "semanal", desde, hasta, avances, url, informesSinPublicar: informesSinPublicar(f) }) };
}

async function mandar(db: Db, tipo: "semanal" | "diario", ahora: Date): Promise<{ enviado: boolean; motivo?: string }> {
  const clave = `${ORIGEN}:${tipo}:${diaLocal(ahora)}`;
  const [ya] = await db.select({ id: waOutbox.id }).from(waOutbox).where(and(eq(waOutbox.clave, clave), eq(waOutbox.estado, "enviado"))).limit(1);
  if (ya) return { enviado: false, motivo: "ya salió hoy" };
  const e = await ensayarAvances(db, tipo, ahora);
  return avisarA(db, destinoDeAvances(), { origen: ORIGEN, clave, nivel: 3, texto: e.texto });
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** Apagado salvo LMTM_RESUMEN_AVANCES. Mira cada 10 minutos; si el WhatsApp está caído reintenta dentro de la franja. */
export function initResumenAvances(db: Db): void {
  if (reloj || !destinoDeAvances()) return;
  let corriendo = false;
  const tick = async () => {
    const ahora = new Date();
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Argentina/Buenos_Aires", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(ahora).map((x) => [x.type, x.value]));
    const tipo = queToca(["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday), Number(p.hour) * 100 + Number(p.minute));
    if (corriendo || !tipo) return;
    corriendo = true;
    const r = await mandar(db, tipo, ahora).catch((e) => ({ enviado: false, motivo: e instanceof Error ? e.message : String(e) })).finally(() => { corriendo = false; });
    if (r.enviado || r.motivo !== "ya salió hoy") console.log(`[avances] ${tipo} ${r.enviado ? "enviado" : `no salió: ${r.motivo}`}`);
  };
  setTimeout(() => void tick(), 4 * 60_000);
  reloj = setInterval(() => void tick(), 10 * 60_000);
  console.log("[avances] programado (lunes a viernes 18:00, semanal lunes 9:30)");
}
