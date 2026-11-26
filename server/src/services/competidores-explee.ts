// LMTM-OS: los competidores reales de cada cliente, descubiertos por el Explee propio (conexión C2 del plan 26/11).
//
// De la competencia cargada a mano, 145 de 171 usuarios de Instagram no existían (11/10): se cargaban a ojo. El Explee
// propio (Projects/outbound, servicio `outbound` de Railway) lee el sitio del cliente, busca empresas del mismo rubro
// en la misma ciudad, lee el sitio de cada una y deja pasar solo las que su modelo ve como competidoras. Acá se le
// pide eso para cada cliente, una vez por semana, el día que le toca (el mismo día que su radiografía), y lo que
// vuelve se carga DIRECTO en `competitors` (decisión de Naza, 26/11: «que los mande de una»).
//
// Lo que entra: un sitio que el Explee propio pudo leer, con el Instagram que ese sitio enlaza. Nada adivinado.
// Docs: docs/rediseno/plan-2611-rem/PLAN.md.

import type { Db } from "@paperclipai/db";
import { clients, competitors } from "@paperclipai/db";
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { usuarioDeCompetidor, usuarioDeInstagram } from "./competencia-ig.js";
import { resolveCompanyId } from "./intel-common.js";
import { diaDeCliente, sitioDe, ultimoTurno } from "./radiografia.js";

/** Competidores nuevos por cliente y por semana, y a partir de cuántos cargados ya no se suman más. */
const NUEVOS_POR_SEMANA = 5;
const TOPE_POR_CLIENTE = 40;
/** Cuánto se espera a que el Explee propio termine: lee y ficha hasta 20 sitios, dos llamadas al modelo cada uno. */
const ESPERA_MS = 25 * 60_000;

const URL_EXPLEE = () => (process.env.EXPLEE_URL?.trim() || "").replace(/\/+$/, "");
export const expleeConfigurado = () => !!URL_EXPLEE() && !!process.env.EXPLEE_KEY;

/** Un competidor como lo devuelve el Explee propio (POST /competitors/find). */
export interface CompetidorHallado { domain: string; name: string | null; city?: string | null; instagram?: string | null; facebook?: string | null; score?: number; why?: string }
export interface RespuestaExplee {
  client: { domain: string; name: string | null; industry: string | null; city: string | null };
  competitors: CompetidorHallado[];
  checked: number;
  /** Por qué no hay ninguno cuando no se pudo buscar: "no_profile" (sin rubro o sin ciudad), "no_search_results". */
  reason?: string;
}

const soloLetras = (s: string | null | undefined) => (s ?? "").toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

/**
 * Puro: de lo que halló el Explee propio, lo que se carga. Fuera el propio cliente, los que ya están (por sitio, por
 * nombre o por Instagram) y los que son clientes de la agencia: en este panel un competidor es siempre externo.
 */
export function competidoresNuevos(
  hallados: CompetidorHallado[],
  cargados: Array<{ name: string; website: string | null; igHandle: string | null }>,
  deLaAgencia: Array<{ name: string; websiteUrl: string | null }>,
  cuantos = NUEVOS_POR_SEMANA,
): Array<{ name: string; website: string; igHandle: string | null; fbPageUrl: string | null; notes: string }> {
  const hosts = new Set([...cargados.map((c) => sitioDe(c.website)?.[0]), ...deLaAgencia.map((c) => sitioDe(c.websiteUrl)?.[0])].filter(Boolean));
  const nombres = new Set([...cargados, ...deLaAgencia].map((c) => soloLetras(c.name)).filter(Boolean));
  const usuarios = new Set(cargados.map((c) => usuarioDeCompetidor({ ig: c.igHandle, web: c.website })).filter(Boolean));
  const nuevos: ReturnType<typeof competidoresNuevos> = [];
  for (const h of hallados) {
    const host = sitioDe(h.domain)?.[0];
    const nombre = (h.name ?? "").trim().slice(0, 200);
    const usuario = usuarioDeInstagram(h.instagram);
    if (!host || !nombre || hosts.has(host) || nombres.has(soloLetras(nombre)) || (usuario && usuarios.has(usuario))) continue;
    hosts.add(host); nombres.add(soloLetras(nombre)); if (usuario) usuarios.add(usuario);
    nuevos.push({
      name: nombre, website: `https://${host}`, igHandle: usuario, fbPageUrl: h.facebook?.slice(0, 500) ?? null,
      notes: `Descubierto por el Explee propio${h.city ? ` (${h.city})` : ""}: ${(h.why ?? "mismo rubro y ciudad").slice(0, 300)}`,
    });
    if (nuevos.length >= cuantos) break;
  }
  return nuevos;
}

async function pedir(ruta: string, cuerpo?: unknown): Promise<any> {
  const r = await fetch(URL_EXPLEE() + ruta, {
    method: cuerpo ? "POST" : "GET", signal: AbortSignal.timeout(30_000),
    headers: { "X-API-Key": process.env.EXPLEE_KEY ?? "", ...(cuerpo ? { "content-type": "application/json" } : {}) },
    ...(cuerpo ? { body: JSON.stringify(cuerpo) } : {}),
  });
  if (!r.ok) throw new Error(`el Explee propio respondió ${r.status}`);
  return r.json();
}

/** Le pide al Explee propio los competidores de un sitio y espera a que termine su trabajo. */
export async function hallarCompetidores(dominio: string, esperaMs = ESPERA_MS): Promise<RespuestaExplee> {
  const { job_id: trabajo } = await pedir("/competitors/find", { domain: dominio, limit: NUEVOS_POR_SEMANA * 2 });
  const hasta = Date.now() + esperaMs;
  while (Date.now() < hasta) {
    await new Promise((ok) => setTimeout(ok, 20_000));
    const j = await pedir(`/jobs/${trabajo}`);
    if (j.status === "done") return j.result as RespuestaExplee;
    if (j.status === "failed") throw new Error(`el Explee propio no pudo: ${String(j.error ?? "sin detalle").slice(0, 200)}`);
  }
  throw new Error(`el Explee propio no terminó en ${Math.round(esperaMs / 60_000)} minutos`);
}

export interface EstadoExplee {
  analizadoAt: string; estado: string; rubro?: string | null; ciudad?: string | null; hallados?: number; cargados?: number;
  /** true = no se pudo hablar con el Explee propio o no terminó: se reintenta al día siguiente, no a la semana. */
  fallo?: boolean;
}

/** Descubre y carga los competidores de UN cliente. Lo que pasó queda en `clients.metadata.explee`. */
export async function descubrirCompetidores(db: Db, clientId: string): Promise<EstadoExplee> {
  const [cliente] = await db.select({ nombre: clients.name, web: clients.websiteUrl }).from(clients).where(eq(clients.id, clientId));
  const propio = sitioDe(cliente?.web);
  let estado: EstadoExplee = { analizadoAt: new Date().toISOString(), estado: "sin sitio" };
  if (propio) {
    try {
      const r = await hallarCompetidores(propio[0]);
      const cargados = await db.select({ name: competitors.name, website: competitors.website, igHandle: competitors.igHandle }).from(competitors).where(eq(competitors.clientId, clientId));
      const deLaAgencia = await db.select({ name: clients.name, websiteUrl: clients.websiteUrl }).from(clients).where(eq(clients.status, "active"));
      const companyId = await resolveCompanyId(db, clientId);
      const nuevos = companyId && cargados.length < TOPE_POR_CLIENTE ? competidoresNuevos(r.competitors, cargados, deLaAgencia) : [];
      if (companyId && nuevos.length) await db.insert(competitors).values(nuevos.map((n) => ({ ...n, companyId, clientId })));
      estado = {
        ...estado, rubro: r.client.industry, ciudad: r.client.city, hallados: r.competitors.length, cargados: nuevos.length,
        estado: r.reason === "no_profile" ? "el sitio no dice el rubro o la ciudad" : r.reason === "no_search_results" ? "el buscador no devolvió nada" : "ok",
      };
    } catch (e) {
      estado = { ...estado, fallo: true, estado: (e instanceof Error ? e.message : String(e)).slice(0, 200) };
    }
  }
  // Solo la clave `explee`: otros servicios escriben en metadata al mismo tiempo.
  await db.update(clients).set({ metadata: sql`coalesce(${clients.metadata}, '{}'::jsonb) || ${JSON.stringify({ explee: estado })}::jsonb` }).where(eq(clients.id, clientId));
  return estado;
}

/**
 * Puro: a qué cliente le toca, el más atrasado primero. Como la radiografía: una vez por semana, en su día. Uno al
 * que le falló la corrida vuelve a la cola al día siguiente: una caída del Explee propio no le cuesta la semana.
 */
export function clienteQueToca(lista: Array<{ id: string; analizadoAt: string | null; fallo?: boolean }>, ahora = Date.now()): string | null {
  const cola = lista.flatMap((c) => {
    const turno = ultimoTurno(diaDeCliente(c.id), ahora);
    const antes = c.analizadoAt ? Date.parse(c.analizadoAt) : null;
    if (antes != null && c.fallo) return antes + 86_400_000 <= ahora ? [{ id: c.id, turno: antes + 86_400_000 }] : [];
    return (antes == null ? ahora - turno < 86_400_000 : antes < turno) ? [{ id: c.id, turno }] : [];
  });
  return cola.sort((a, b) => a.turno - b.turno)[0]?.id ?? null;
}

let corriendo = false;

/** Una vuelta del reloj: un cliente. */
export async function descubrirPendiente(db: Db): Promise<{ cliente: string; estado: EstadoExplee } | null> {
  if (corriendo || !expleeConfigurado()) return null;
  corriendo = true;
  try {
    const filas = await db.select({ id: clients.id, nombre: clients.name, metadata: clients.metadata }).from(clients)
      .where(and(eq(clients.status, "active"), isNotNull(clients.websiteUrl)));
    const id = clienteQueToca(filas.map((f) => {
      const e = (f.metadata as Record<string, any> | null)?.explee as EstadoExplee | undefined;
      return { id: f.id, analizadoAt: e?.analizadoAt ?? null, fallo: e?.fallo };
    }));
    if (!id) return null;
    return { cliente: filas.find((f) => f.id === id)!.nombre, estado: await descubrirCompetidores(db, id) };
  } finally {
    corriendo = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Cada 30 minutos, un cliente de los que les toca ese día. Sin EXPLEE_URL y EXPLEE_KEY no hace nada. */
export function initCompetidoresExplee(db: Db): void {
  if (timer || !expleeConfigurado()) return;
  const vuelta = () => {
    void descubrirPendiente(db)
      .then((r) => { if (r) console.log(`[competidores-explee] ${r.cliente}: ${r.estado.estado}, ${r.estado.cargados ?? 0} cargados de ${r.estado.hallados ?? 0} hallados`); })
      .catch((e) => console.warn("[competidores-explee] falló:", e instanceof Error ? e.message : e));
  };
  setTimeout(vuelta, 14 * 60_000);
  timer = setInterval(vuelta, 30 * 60_000);
}
