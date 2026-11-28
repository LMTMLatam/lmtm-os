// LMTM-OS: el informe de pauta en PDF que Marcos pide por WhatsApp (pedido de Naza
// 27/11: «que pueda pedir un reporte sobre campañas y que le hagan un pdf
// explicando con gráficos»).
//
// Los números salen de metricas/ (los mismos del panel y de los agentes, con sus
// guardas: null = no se puede medir, Google con conversiones que no son consultas
// no cuenta). El texto lo escribe el modelo del chat después de leer esos números.
// El PDF lo imprime el Chrome que la imagen ya trae para HyperFrames.

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { metricasCliente, razon, type MetricasCliente } from "../metricas/index.js";
import { metricasCampanas } from "../metricas/campanas.js";
import { restarDias } from "../decisiones/motor-datos.js";
import type { rendimientoWeb } from "./google-web.js";

/** Lo que devuelve rendimientoWeb (Search Console + GA4, sincronizados a diario). */
export type WebInforme = NonNullable<Awaited<ReturnType<typeof rendimientoWeb>>>;

type Plat = "meta" | "google";
type Fila = Record<string, unknown>;
const filas = (r: unknown): Fila[] => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])) as Fila[];
const n = (v: unknown) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };

// ── período ─────────────────────────────────────────────────────────────────

const FECHA = /^\d{4}-\d{2}-\d{2}$/;
const valida = (s: unknown): s is string =>
  typeof s === "string" && FECHA.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().startsWith(s);
const diasEntre = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export interface Ventana { desde: string; hasta: string; anteriorDesde: string; anteriorHasta: string }

/**
 * Pura. El período pedido (desde/hasta) o los últimos `dias` (30 por defecto),
 * siempre hasta AYER: el día de hoy está a medio sincronizar. Trae el período
 * anterior del mismo largo para comparar. null si viene al revés o pasa del año.
 */
export function ventanaInforme(a: { desde?: unknown; hasta?: unknown; dias?: unknown }, hoy: string): Ventana | null {
  const ayer = restarDias(hoy, 1);
  const hasta = valida(a.hasta) && a.hasta < ayer ? a.hasta : ayer;
  const dias = Math.min(366, Math.max(1, Math.round(n(a.dias)) || 30));
  const desde = valida(a.desde) ? a.desde : restarDias(hasta, dias - 1);
  if (desde > hasta || diasEntre(desde, hasta) >= 366) return null;
  const anteriorHasta = restarDias(desde, 1);
  return { desde, hasta, anteriorDesde: restarDias(anteriorHasta, diasEntre(desde, hasta)), anteriorHasta };
}

// ── datos ───────────────────────────────────────────────────────────────────

export interface Numeros { inversion: number | null; clics: number | null; impresiones: number | null; consultas: number | null; cpl: number | null; ventas: number | null }
export interface DatosInforme extends Ventana {
  cliente: string;
  moneda: string | null;
  total: Numeros;
  anterior: Numeros;
  plataformas: Array<Numeros & { plataforma: Plat; consultasNoConfiables: boolean; objetivoCpl: number | null }>;
  /** Por día hasta 62 días; más largo, por semana (desde = lunes o el primer día). */
  por: "dia" | "semana";
  serie: Array<{ desde: string; meta: number; google: number; consultas: number }>;
  campanas: Array<FilaPauta & { plataforma: Plat; estado: string | null; consultasNoConfiables: boolean; conjuntos: FilaPauta[] }>;
  notas: string[];
}

/** Una campaña o un conjunto (los conjuntos van solo si la campaña tiene más de uno: en hoteles, cada hotel). */
export interface FilaPauta { nombre: string; inversion: number; clics: number; consultas: number; cpl: number | null; noSeMidePorConsultas: string | null }

const OPTIMIZA: Record<string, string> = {
  LANDING_PAGE_VIEWS: "visitas a la web", LINK_CLICKS: "clics", PROFILE_VISIT: "visitas al perfil", REACH: "alcance",
  IMPRESSIONS: "impresiones", THRUPLAY: "reproducciones", POST_ENGAGEMENT: "interacción", OFFSITE_CONVERSIONS: "conversiones en la web", VALUE: "ventas",
};
/** Pura. El motivo técnico de metricas/campanas.ts en palabras para quien lee el informe. */
export function legible(motivo: string | null | undefined): string | null {
  if (!motivo) return null;
  const opt = /^optimiza ([A-Z_]+)/.exec(motivo)?.[1];
  if (opt) return `Busca ${OPTIMIZA[opt] ?? opt.toLowerCase().replace(/_/g, " ")}, no consultas: no se juzga por costo por consulta.`;
  return `${motivo.charAt(0).toUpperCase()}${motivo.slice(1).replace(/: el CPL no l[ao] mide$/, ": no se juzga por costo por consulta")}.`;
}

const VACIO: Numeros = { inversion: null, clics: null, impresiones: null, consultas: null, cpl: null, ventas: null };

/** Pura. Suma plataformas; consultas y costo por consulta solo de las confiables. */
export function sumar(ps: Array<{ m: MetricasCliente; dudosa: boolean }>, ventas: number | null): Numeros {
  const con = ps.filter((p) => p.m.inversion != null);
  if (!con.length) return VACIO;
  const suma = (f: (m: MetricasCliente) => number | null) => con.reduce((s, p) => s + (f(p.m) ?? 0), 0);
  const conf = con.filter((p) => !p.dudosa);
  const consultas = conf.length ? conf.reduce((s, p) => s + (p.m.leads ?? 0), 0) : null;
  return {
    inversion: suma((m) => m.inversion), clics: suma((m) => m.clics), impresiones: suma((m) => m.impresiones),
    consultas, cpl: razon(conf.reduce((s, p) => s + (p.m.inversion ?? 0), 0), consultas), ventas,
  };
}

/** Pura. Días sin fila = 0 (la pauta está conectada y no gastó); de 63 días para arriba, por semana. */
export function armarSerie(desde: string, hasta: string, rows: Array<{ fecha: string; plataforma: string; inversion: number; consultas: number }>, confiables: Set<string>): Pick<DatosInforme, "por" | "serie"> {
  const largo = diasEntre(desde, hasta) + 1;
  const por = largo > 62 ? "semana" : "dia";
  const serie: DatosInforme["serie"] = [];
  const indice = new Map<string, DatosInforme["serie"][number]>();
  for (let i = 0; i < largo; i++) {
    const f = restarDias(desde, -i);
    const lunes = new Date(`${f}T00:00:00Z`).getUTCDay() === 1;
    if (por === "dia" || i === 0 || lunes) serie.push({ desde: f, meta: 0, google: 0, consultas: 0 });
    indice.set(f, serie.at(-1)!);
  }
  for (const r of rows) {
    const b = indice.get(r.fecha);
    if (!b) continue;
    if (r.plataforma === "meta" || r.plataforma === "google") b[r.plataforma] += r.inversion;
    if (confiables.has(r.plataforma)) b.consultas += r.consultas;
  }
  return { por, serie };
}

const AVISO_GOOGLE = "Google cuenta como conversión acciones que no son consultas (más de un tercio de los clics «convierten»): sus consultas no entran en el total ni en el costo por consulta hasta corregir la medición en la cuenta.";

const fila = (nombre: string, x: { inversion: number; clics: number; leads: number; cpl: number | null }, motivo: string | null): FilaPauta => ({
  nombre: nombre.trim(), inversion: Math.round(x.inversion), clics: x.clics, consultas: x.leads, cpl: x.cpl == null ? null : Math.round(x.cpl), noSeMidePorConsultas: legible(motivo),
});

export async function datosInforme(db: Db, clientId: string, v: Ventana): Promise<DatosInforme> {
  const ahora = { desde: v.desde, hasta: v.hasta };
  const antes = { desde: v.anteriorDesde, hasta: v.anteriorHasta };
  const [meta, google, metaAntes, googleAntes, campanas, diarioR, monedaR, clienteR] = await Promise.all([
    metricasCliente(db, clientId, { ...ahora, plataforma: "meta" }),
    metricasCliente(db, clientId, { ...ahora, plataforma: "google" }),
    metricasCliente(db, clientId, { ...antes, plataforma: "meta" }),
    metricasCliente(db, clientId, { ...antes, plataforma: "google" }),
    metricasCampanas(db, clientId, ahora),
    db.execute(sql`select date::text fecha, platform plataforma, coalesce(sum(spend), 0) inversion, coalesce(sum(leads), 0) consultas
      from ads_insights where client_id = ${clientId} and date between ${v.desde} and ${v.hasta} group by 1, 2`),
    db.execute(sql`select distinct currency from ads_account_mappings where client_id = ${clientId} and currency is not null`),
    db.execute(sql`select name from clients where id = ${clientId}`),
  ]);
  const dudosa = google.leadsDudosos.length > 0;
  const plats = [{ plataforma: "meta" as const, m: meta, dudosa: false }, { plataforma: "google" as const, m: google, dudosa }].filter((p) => p.m.inversion != null);
  const monedas = filas(monedaR).map((r) => String(r.currency));
  const notas: string[] = [];
  if (!plats.length) notas.push("El cliente no tiene cuenta de pauta conectada: no se puede saber cuánto invirtió (no es que no haya invertido).");
  if (dudosa) notas.push(AVISO_GOOGLE);
  if (monedas.some((m) => m !== "ARS")) notas.push(`Hay cuentas en ${monedas.join(" y ")}: los montos están en la moneda de cada cuenta${monedas.length > 1 ? " y el total las mezcla" : ""}.`);
  for (const f of meta.frescura) {
    if (f.fuente === "organico" || f.estado === "ok" || f.estado === "sin_conexion") continue;
    notas.push(`${f.fuente === "meta_ads" ? "Meta" : "Google"}: los datos están ${f.estado.replace("_", " ")} (último dato ${f.ultimoDato?.slice(0, 10) ?? "sin fecha"}); los últimos días pueden estar incompletos.`);
  }
  if (meta.ventas == null && plats.length) notas.push("Ventas: no hay seguimiento de compras en la cuenta, así que no se miden.");
  const confiables = new Set(plats.filter((p) => !p.dudosa).map((p) => p.plataforma));
  return {
    ...v,
    cliente: String(filas(clienteR)[0]?.name ?? "").trim(),
    moneda: monedas.length === 1 ? monedas[0]! : monedas.length ? monedas.join("/") : null,
    total: sumar(plats, meta.ventas),
    anterior: sumar([{ m: metaAntes, dudosa: false }, { m: googleAntes, dudosa: googleAntes.leadsDudosos.length > 0 }], metaAntes.ventas),
    plataformas: plats.map((p) => ({ plataforma: p.plataforma, ...sumar([p], p.plataforma === "meta" ? meta.ventas : null), consultasNoConfiables: p.dudosa, objetivoCpl: p.m.objetivo.tcpl })),
    ...armarSerie(v.desde, v.hasta, filas(diarioR).map((r) => ({ fecha: String(r.fecha), plataforma: String(r.plataforma), inversion: n(r.inversion), consultas: n(r.consultas) })), confiables),
    campanas: (campanas ?? [])
      .filter((c) => c.inversion > 0)
      .sort((a, b) => b.inversion - a.inversion)
      .slice(0, 12)
      .map((c) => ({
        ...fila(c.nombre ?? c.campaignId, c, c.medicion), plataforma: c.plataforma, estado: c.estado, consultasNoConfiables: c.leadsDudosos,
        conjuntos: c.conjuntos.length > 1 ? c.conjuntos.filter((a) => a.inversion > 0).sort((a, b) => b.inversion - a.inversion).map((a) => fila(a.nombre ?? a.adsetId, a, a.noSeMide)) : [],
      })),
    notas,
  };
}

// ── HTML (puro) ─────────────────────────────────────────────────────────────

export interface TextoInforme { resumen: string; hallazgos: string[]; recomendaciones: string[] }

// Paleta de referencia (skill dataviz), validada para 2 series sobre blanco.
const COLOR: Record<Plat, string> = { meta: "#257de0", google: "#f47230" };
const NOMBRE: Record<Plat, string> = { meta: "Meta", google: "Google" };
const TINTA = "#191919", TINTA2 = "#666666", GRILLA = "#e7e7e7", EJE = "#c2c2c2", BIEN = "#006c10", MAL = "#b3261e";

const esc = (t: unknown) => String(t ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const entero = new Intl.NumberFormat("es-AR", { maximumFractionDigits: 0 });
const compacto = new Intl.NumberFormat("es-AR", { notation: "compact", maximumFractionDigits: 1 });
const fecha = (ymd: string, anio = false) => new Date(`${ymd}T12:00:00Z`).toLocaleDateString("es-AR", { timeZone: "UTC", day: "numeric", month: "long", ...(anio ? { year: "numeric" } : {}) });
const corta = (ymd: string) => `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;

function plata(v: number | null, moneda: string | null, chico = false): string {
  if (v == null) return "sin dato";
  const pre = !moneda || moneda === "ARS" ? "$" : `${moneda} `;
  return `${pre}${chico ? compacto.format(v) : entero.format(v)}`;
}
const cant = (v: number | null) => (v == null ? "sin dato" : entero.format(v));

/** Variación contra el período anterior; `menosEsMejor` para el costo por consulta. */
function delta(ahora: number | null, antes: number | null, menosEsMejor = false): string {
  if (ahora == null || antes == null) return `<span class="d">sin dato del período anterior</span>`;
  if (antes === 0) return `<span class="d">${ahora === 0 ? "igual que el período anterior" : "en el período anterior: 0"}</span>`;
  const p = (ahora - antes) / antes;
  if (Math.abs(p) < 0.005) return `<span class="d">igual que el período anterior</span>`;
  const bien = menosEsMejor ? p < 0 : p > 0;
  return `<span class="d" style="color:${bien ? BIEN : MAL}">${p > 0 ? "▲" : "▼"} ${entero.format(Math.abs(p) * 100)} % vs. período anterior</span>`;
}

function escalaY(max: number): number[] {
  if (max <= 0) return [0];
  const bruto = max / 4;
  const pot = 10 ** Math.floor(Math.log10(bruto));
  const paso = [1, 2, 2.5, 5, 10].map((k) => k * pot).find((k) => k >= bruto)!;
  return Array.from({ length: Math.ceil(max / paso) + 1 }, (_, i) => i * paso);
}

/** Barra con la punta redondeada y la base recta sobre el eje. */
const barra = (x: number, y: number, w: number, h: number, color: string, redonda: boolean) => {
  if (h <= 0) return "";
  const r = redonda ? Math.min(4, w / 2, h) : 0;
  return `<path d="M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z" fill="${color}"/>`;
};

/** Horizontal: la punta redondeada a la derecha. */
const barraH = (x: number, y: number, w: number, h: number, color: string) => {
  const r = Math.min(4, w / 2, h / 2);
  return `<path d="M${x},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h - r}Q${x + w},${y + h} ${x + w - r},${y + h}H${x}Z" fill="${color}"/>`;
};

/** Barras verticales (apiladas si hay más de una serie). Puro. */
export function svgBarras(serie: Array<{ etiqueta: string; valores: number[] }>, colores: string[], formato: (v: number) => string): string {
  const W = 680, H = 200, izq = 56, abajo = 22, arriba = 8;
  const max = Math.max(0, ...serie.map((s) => s.valores.reduce((a, b) => a + b, 0)));
  const ticks = escalaY(max);
  const tope = ticks.at(-1) || 1;
  const alto = H - abajo - arriba;
  const y = (v: number) => arriba + alto - (v / tope) * alto;
  const ancho = (W - izq) / Math.max(1, serie.length);
  const w = Math.max(1, Math.min(28, ancho - 2));
  const cada = Math.ceil(serie.length / 8);
  const partes = ticks.map((t) => `<line x1="${izq}" x2="${W}" y1="${y(t)}" y2="${y(t)}" stroke="${t === 0 ? EJE : GRILLA}" stroke-width="1"/><text x="${izq - 6}" y="${y(t) + 4}" text-anchor="end">${esc(formato(t))}</text>`);
  serie.forEach((s, i) => {
    const x = izq + i * ancho + (ancho - w) / 2;
    let base = 0;
    const ultima = s.valores.reduce((u, v, k) => (v > 0 ? k : u), -1);
    s.valores.forEach((v, k) => {
      const h = (v / tope) * alto;
      // 2px de superficie entre segmentos apilados.
      partes.push(barra(x, y(base + v), w, Math.max(0, h - (k < ultima ? 2 : 0)), colores[k]!, k === ultima));
      base += v;
    });
    if (i % cada === 0) partes.push(`<text x="${x + w / 2}" y="${H - 6}" text-anchor="middle">${esc(s.etiqueta)}</text>`);
  });
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img">${partes.join("")}</svg>`;
}

/** Barras horizontales, una por campaña. Puro. */
export function svgCampanas(c: DatosInforme["campanas"], moneda: string | null): string {
  const fila = 26, izq = 250, W = 680, der = 90;
  const max = Math.max(1, ...c.map((x) => x.inversion));
  const partes = c.map((x, i) => {
    const y = i * fila;
    const w = Math.max(2, ((W - izq - der) * x.inversion) / max);
    const nombre = x.nombre.length > 40 ? `${x.nombre.slice(0, 39)}…` : x.nombre;
    return `<text x="${izq - 8}" y="${y + 16}" text-anchor="end" fill="${TINTA}">${esc(nombre)}</text>${barraH(izq, y + 5, w, 15, COLOR[x.plataforma])}<text x="${izq + w + 6}" y="${y + 16}">${esc(plata(x.inversion, moneda, true))}</text>`;
  });
  return `<svg viewBox="0 0 ${W} ${c.length * fila}" width="100%" role="img">${partes.join("")}</svg>`;
}

const leyenda = (ps: Plat[]) => (ps.length < 2 ? "" : `<div class="ley">${ps.map((p) => `<span><i style="background:${COLOR[p]}"></i>${NOMBRE[p]}</span>`).join("")}</div>`);
const lista = (titulo: string, xs: string[]) => (xs.length ? `<h2>${titulo}</h2><ul>${xs.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>` : "");

const pct = (v: number | null) => (v == null ? "sin dato" : `${String(v).replace(".", ",")} %`);
const pos = (v: number | null) => (v == null ? "sin dato" : v.toFixed(1).replace(".", ","));
const tarjeta = (titulo: string, valor: string, dlt: string) => `<div class="kpi"><div class="t">${titulo}</div><div class="v">${valor}</div>${dlt}</div>`;
const ventanaTexto = (v: { desde: string; hasta: string }) => `del ${fecha(v.desde)} al ${fecha(v.hasta, true)}`;

/** La sección de la web: Search Console y Analytics, cada uno con su propia ventana. Pura. */
function seccionWeb(w: WebInforme | null | undefined): string {
  const g = w?.searchConsole;
  const a = w?.analytics;
  if (!g && !a) return "";
  const partes = [`<h2>La web</h2>`];
  if (g) {
    const busquedas = g.topBusquedas.slice(0, 6).map((b) => `<tr><td>${esc(b.consulta)}</td><td>${cant(b.clics)}</td><td>${cant(b.impresiones)}</td><td>${pos(b.posicion)}</td></tr>`).join("");
    partes.push(`<div class="bloque"><p class="sub">Google Search Console, ${ventanaTexto(g.ventana)}</p><div class="kpis">`
      + tarjeta("Clics desde Google", cant(g.clics), delta(g.clics, g.anterior.clics))
      + tarjeta("Veces que apareció", cant(g.impresiones), delta(g.impresiones, g.anterior.impresiones))
      // En posición, subir el número es bajar en Google: se dice con palabras, no con flechas.
      + tarjeta("Posición media", pos(g.posicionMedia), g.posicionMedia == null || g.anterior.posicionMedia == null ? "" : `<span class="d" style="color:${g.posicionMedia <= g.anterior.posicionMedia ? BIEN : MAL}">${g.posicionMedia < g.anterior.posicionMedia ? "mejoró" : g.posicionMedia > g.anterior.posicionMedia ? "bajó" : "igual"}: antes ${pos(g.anterior.posicionMedia)}</span>`)
      + tarjeta("CTR", pct(g.ctr), "")
      + `</div>${busquedas ? `<table style="margin-top:8px"><tr><th>Lo más buscado (últimos 28 días)</th><th>Clics</th><th>Apariciones</th><th>Posición</th></tr>${busquedas}</table>` : ""}</div>`);
  }
  if (a) {
    const canales = a.canales.slice(0, 6).map((c) => `<tr><td>${esc(c.canal)}</td><td>${cant(c.sesiones)}</td><td>${cant(c.eventosClave)}</td><td>${pct(c.interaccionPct)}</td></tr>`).join("");
    partes.push(`<div class="bloque"><p class="sub" style="margin-top:12px">Google Analytics, ${ventanaTexto(a.ventana)}</p><div class="kpis">`
      + tarjeta("Sesiones", cant(a.sesiones), delta(a.sesiones, a.anterior.sesiones))
      + tarjeta("Usuarios", cant(a.usuarios), delta(a.usuarios, a.anterior.usuarios))
      + tarjeta("Eventos clave", cant(a.eventosClave), delta(a.eventosClave, a.anterior.eventosClave))
      + tarjeta("Interacción", pct(a.tasaInteraccionPct), "")
      + `</div>${canales ? `<table style="margin-top:8px"><tr><th>De dónde llegan (últimos 28 días)</th><th>Sesiones</th><th>Eventos clave</th><th>Interacción</th></tr>${canales}</table>` : ""}`
      + (a.eventosClaveConfigurados.length ? "" : `<p class="nota">Analytics no tiene eventos clave que se disparen: no se puede saber cuántas visitas terminan en una consulta o una reserva.</p>`)
      + `</div>`);
  }
  return partes.join("");
}

/** El informe entero en HTML para imprimir en A4. Puro. */
export function htmlInforme(d: DatosInforme, t: TextoInforme, generado: string, web?: WebInforme | null): string {
  const { total: a, anterior: b, moneda } = d;
  const plats = d.plataformas.map((p) => p.plataforma);
  const etiqueta = (desde: string) => (d.por === "dia" ? corta(desde) : `sem. ${corta(desde)}`);
  const tarjeta = (titulo: string, valor: string, dlt: string) => `<div class="kpi"><div class="t">${titulo}</div><div class="v">${valor}</div>${dlt}</div>`;
  const filaPlat = (p: DatosInforme["plataformas"][number]) => `<tr><td><i style="background:${COLOR[p.plataforma]}"></i>${NOMBRE[p.plataforma]}</td><td>${plata(p.inversion, moneda)}</td><td>${cant(p.clics)}</td><td>${p.consultasNoConfiables ? "no confiables" : cant(p.consultas)}</td><td>${plata(p.cpl, moneda)}</td><td>${plata(p.objetivoCpl, moneda)}</td></tr>`;
  // El motivo se repite en casi todas las filas: va una vez, numerado, debajo de la tabla.
  const motivos = [...new Set(d.campanas.flatMap((c) => [c, ...c.conjuntos]).map((x) => x.noSeMidePorConsultas).filter((m): m is string => !!m))];
  const marca = (m: string) => `(${motivos.indexOf(m) + 1})`;
  const celdas = (x: FilaPauta, noConfiables = false) => `<td>${plata(x.inversion, moneda)}</td><td>${cant(x.clics)}</td><td>${noConfiables ? "no confiables" : cant(x.consultas)}</td><td>${x.noSeMidePorConsultas ? `<span class="d">no aplica ${marca(x.noSeMidePorConsultas)}</span>` : plata(x.cpl, moneda)}</td>`;
  const filaCamp = (c: DatosInforme["campanas"][number]) => `<tr><td><i style="background:${COLOR[c.plataforma]}"></i>${esc(c.nombre)}</td>${celdas(c, c.consultasNoConfiables)}</tr>${c.conjuntos.map((a) => `<tr class="sub"><td>${esc(a.nombre)}</td>${celdas(a)}</tr>`).join("")}`;
  return `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Informe de pauta · ${esc(d.cliente)}</title><style>
@page{size:A4;margin:14mm 14mm 16mm}
*{box-sizing:border-box}body{font:10.5pt/1.45 "Inter","Liberation Sans","Noto Sans",Arial,sans-serif;color:${TINTA};margin:0}
header{border-bottom:3px solid #c2185b;padding-bottom:8px;margin-bottom:14px}header .marca{color:#c2185b;font-weight:700;letter-spacing:.08em;font-size:9pt}
h1{font-size:18pt;margin:2px 0}h2{font-size:12pt;margin:18px 0 6px}.sub,.d,.nota,svg text{color:${TINTA2};fill:${TINTA2}}.sub{font-size:10pt}
.kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}.kpi{border:1px solid rgba(11,11,11,.1);border-radius:8px;padding:8px 10px}.kpi .t{font-size:8.5pt;color:${TINTA2}}.kpi .v{font-size:15pt;font-weight:700;margin:2px 0}
.d{font-size:8.5pt}svg{display:block}svg text{font-size:10px}
table{width:100%;border-collapse:collapse;font-size:9pt}th{text-align:left;color:${TINTA2};font-weight:600;border-bottom:1px solid ${EJE};padding:4px}td{border-bottom:1px solid ${GRILLA};padding:4px;vertical-align:top}td:not(:first-child),th:not(:first-child){text-align:right}
i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:6px}.ley{display:flex;gap:14px;font-size:9pt;color:${TINTA2};margin:2px 0 4px}
.bloque{break-inside:avoid}tr.sub td{color:${TINTA2};font-size:8.5pt}tr.sub td:first-child{padding-left:22px}ul{margin:4px 0;padding-left:18px}li{margin:3px 0}.resumen{font-size:11pt}
footer{margin-top:18px;border-top:1px solid ${GRILLA};padding-top:6px}.nota{font-size:8.5pt;margin:2px 0}
</style></head><body>
<header><div class="marca">LMTM · INFORME DE PAUTA</div><h1>${esc(d.cliente)}</h1>
<div class="sub">Del ${fecha(d.desde)} al ${fecha(d.hasta, true)} · comparado con el ${fecha(d.anteriorDesde)} al ${fecha(d.anteriorHasta, true)}</div></header>
<div class="kpis">${tarjeta("Inversión", plata(a.inversion, moneda), delta(a.inversion, b.inversion))}${tarjeta("Consultas", cant(a.consultas), delta(a.consultas, b.consultas))}${tarjeta("Costo por consulta", plata(a.cpl, moneda), delta(a.cpl, b.cpl, true))}${tarjeta("Clics", cant(a.clics), delta(a.clics, b.clics))}</div>
${t.resumen ? `<h2>Resumen</h2><p class="resumen">${esc(t.resumen)}</p>` : ""}
${d.serie.length && a.inversion ? `<div class="bloque"><h2>Inversión por ${d.por === "dia" ? "día" : "semana"}</h2>${leyenda(plats)}${svgBarras(d.serie.map((s) => ({ etiqueta: etiqueta(s.desde), valores: plats.map((p) => s[p]) })), plats.map((p) => COLOR[p]), (v) => plata(v, moneda, true))}</div>` : ""}
${a.consultas ? `<div class="bloque"><h2>Consultas por ${d.por === "dia" ? "día" : "semana"}</h2>${svgBarras(d.serie.map((s) => ({ etiqueta: etiqueta(s.desde), valores: [s.consultas] })), [COLOR.meta], (v) => compacto.format(v))}</div>` : ""}
${d.plataformas.length > 1 ? `<div class="bloque"><h2>Por plataforma</h2><table><tr><th>Plataforma</th><th>Inversión</th><th>Clics</th><th>Consultas</th><th>Costo por consulta</th><th>Objetivo</th></tr>${d.plataformas.map(filaPlat).join("")}</table></div>` : ""}
${d.campanas.length ? `<div class="bloque"><h2>Campañas por inversión</h2>${leyenda([...new Set(d.campanas.map((c) => c.plataforma))])}${svgCampanas(d.campanas, moneda)}</div>
<div class="bloque" style="margin-top:10px"><table><tr><th>Campaña</th><th>Inversión</th><th>Clics</th><th>Consultas</th><th>Costo por consulta</th></tr>${d.campanas.map(filaCamp).join("")}</table>${motivos.map((m) => `<p class="nota">${marca(m)} ${esc(m)}</p>`).join("")}</div>` : ""}
${seccionWeb(web)}
<div class="bloque">${lista("Lo que vemos", t.hallazgos)}${lista("Qué proponemos", t.recomendaciones)}</div>
<footer>${[...d.notas, ...(web?.falta ?? [])].map((x) => `<p class="nota">${esc(x)}</p>`).join("")}<p class="nota">Datos de Meta Ads, Google Ads${web?.searchConsole || web?.analytics ? ", Search Console y Google Analytics" : ""} sincronizados en LMTM-OS. Generado el ${esc(generado)}.</p></footer>
</body></html>`;
}

// ── PDF ─────────────────────────────────────────────────────────────────────

let chrome: string | null = null;

/** El Chrome que fija HyperFrames en la imagen (Dockerfile: `hyperframes browser ensure`). LMTM_CHROME lo pisa. */
async function rutaChrome(): Promise<string> {
  if (process.env.LMTM_CHROME) return process.env.LMTM_CHROME;
  if (chrome) return chrome;
  const { stdout } = await promisify(execFile)("hyperframes", ["browser", "path"], {
    env: { ...process.env, PATH: `/opt/node22/bin:${process.env.PATH ?? ""}`, HYPERFRAMES_NO_TELEMETRY: "1" },
    timeout: 30_000,
  });
  const ruta = stdout.trim().split("\n").at(-1)?.trim();
  if (!ruta) throw new Error("HyperFrames no devolvió la ruta de Chrome.");
  return (chrome = ruta);
}

export async function pdfDeHtml(html: string): Promise<Buffer> {
  const dir = await mkdtemp(join(tmpdir(), "informe-"));
  try {
    const entrada = join(dir, "informe.html");
    const salida = join(dir, "informe.pdf");
    await writeFile(entrada, html, "utf8");
    await promisify(execFile)(await rutaChrome(), [
      "--headless", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", `--user-data-dir=${join(dir, "perfil")}`,
      "--no-pdf-header-footer", "--print-to-pdf-no-header",
      `--print-to-pdf=${salida}`, pathToFileURL(entrada).href,
    ], { timeout: 60_000 });
    return await readFile(salida);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
