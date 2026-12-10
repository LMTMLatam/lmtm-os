// LMTM-OS: el parte de las 9:00 a Marcos, por privado o en el grupo según LMTM_AVISOS_MARCOS (pedido 03/12: «lo que no publica, o lo que falle en make y todo lo
// demás sea avisado por wspp a marcos»). Las fallas nuevas ya le llegan en el momento, como copia del aviso al grupo
// (wa-embudo). Esto es lo que faltaba: cada falla se decía una sola vez y nadie insistía (MUNDO INFLABLE estuvo tres días
// apagado con el aviso dado), y lo que se pierde por falta de aprobación o pieza era un renglón cortado del resumen.
//
// QUÉ DICE, Y CON QUÉ PRUEBA
//   · No salieron: el despacho anotó qué le faltaba a su hora; o estaba completo y, después de volver a leer la red, no hay
//     ningún posteo con ese texto. La etiqueta «mandado a make» no prueba nada: ClickUp la pone igual. Cada uno, una vez.
//   · Sigue roto: lo que está roto AHORA en Make o en las planillas, todos los días hasta que se arregle.
//   · Por perderse: lo que sale hoy o mañana y todavía no está completo.
//   · Además: los incidentes abiertos y los saldos que se terminan en 3 días o menos.
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clients, despachos, organicPosts, syncLogs, waOutbox } from "@paperclipai/db";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { datosDeHoy } from "../decisiones/hoy.js";
import { fechaDePost } from "../services/cadena-publicacion.js";
import { horaDeSalida, queLeFalta, type Decision } from "../services/despacho.js";
import { clienteReal } from "../services/intel-common.js";
import { mismoTexto } from "../services/pieza-metricas.js";
import { loQueSigueRoto, marcarAvisados, yaAvisados } from "../services/salud-posteos.js";
import { avisarAMarcos, hayDestinoDeMarcos } from "../services/wa-embudo.js";
import { urlDeHoy } from "./incidentes.js";
import { diaLocal } from "./politica.js";
import { fechaLarga, tocaResumen } from "./resumen.js";

const HORA = 3_600_000;
const DIA = 24 * HORA;
const ORIGEN = "parte-marcos";

interface Posteo { redes: string[]; formato: string | null; aprobacion: string | null; copy: string | null; piezaLink: string | null; fecha: Date }

/** No faltaba nada y no está: falló Make o el despacho. Van primero, son los que nadie sabe. */
const COMPLETO = "está completo y no aparece en Facebook ni en Instagram";

/** Puro. Una fila a medio escribir, sin redes ni copy: es una idea de un agente, no un posteo que se perdió. */
export const esBorrador = (p: Posteo) => !p.redes.length && !(p.copy ?? "").trim();

/**
 * Puro. Por qué no salió un posteo cuya hora ya pasó. null: salió, o todavía no se puede saber (la red no se volvió a leer
 * desde entonces, o no tiene texto para buscarlo). Solo mira Facebook e Instagram, que son las redes que se leen.
 */
export function porQueNoSalio(p: Posteo, decision: Decision | null, publicados: Array<{ message: string | null; createdTime: Date | null }>, leido: Date | null): string | null {
  const t = p.fecha.getTime();
  const enLaRed = publicados.some((x) => x.createdTime && mismoTexto(p.copy, x.message) && x.createdTime.getTime() > t - 15 * DIA && x.createdTime.getTime() < t + 3 * DIA);
  if (enLaRed) return null;
  const todo = decision?.destinos.length ? null : decision?.descartes.find((d) => d.red === null)?.motivo;
  if (todo) return todo.replace(/\.$/, "").replace(/^./, (c) => c.toLowerCase());
  const falta = decision ? [] : queLeFalta(p);
  if (falta.length) return `le faltaba ${falta.join(" y ")}`;
  if (!p.redes.some((r) => /^(facebook|instagram)$/i.test(r)) || mismoTexto(p.copy, p.copy) === null) return null;
  return leido && leido.getTime() > t + 2 * HORA ? COMPLETO : null;
}

export interface Parte {
  noSalieron: Array<{ clave: string; cliente: string; nombre: string; fecha: Date; motivo: string }>;
  sigueRoto: Array<{ cliente: string; que: string; desde: Date | null }>;
  porPerderse: Array<{ cliente: string; nombre: string; fecha: Date; falta: string[] }>;
  /** Venían publicando y no tienen nada cargado para la semana que viene (pedido de Marcos 08/12: «eso es alerta»). */
  sinCargar?: Array<{ cliente: string; ultimo: Date }>;
  ademas: string[];
  url: string;
  ahora: Date;
}

const corto = (s: string, n: number) => { const x = Array.from(s.replace(/\s+/g, " ").trim()); return x.length > n ? `${x.slice(0, n - 1).join("")}…` : x.join(""); };
const TOPE = 12;

/** Puro. El texto, tal como se lee en el celular. Si no hay nada, lo dice: un silencio también puede ser el bot caído. */
export function armarParte(p: Parte): string {
  const seccion = (titulo: string, lineas: string[]) => (lineas.length ? ["", titulo, ...lineas.slice(0, TOPE), ...(lineas.length > TOPE ? [`_y ${lineas.length - TOPE} más_`] : [])] : []);
  const cuerpo = [
    ...seccion(`❌ *No ${p.noSalieron.length === 1 ? "salió" : "salieron"} (${p.noSalieron.length})*`, p.noSalieron.map((x) => `• *${x.cliente}* «${corto(x.nombre, 45)}» (${fechaDePost(x.fecha.toISOString())}): ${x.motivo}`)),
    ...seccion(`🔧 *Sigue roto (${p.sigueRoto.length})*`, p.sigueRoto.map((x) => `• *${x.cliente}*: ${corto(x.que, 190)}${x.desde ? ` · avisado desde el ${fechaDePost(x.desde.toISOString()).slice(4, 9)}` : ""}`)),
    ...seccion(`⏳ *Se pierden si nadie los completa (${p.porPerderse.length})*`, p.porPerderse.map((x) => `• ${fechaDePost(x.fecha.toISOString())} · *${x.cliente}* «${corto(x.nombre, 40)}»: falta ${x.falta.join(" y ")}`)),
    ...(p.porPerderse.length ? ["_Lo que se corrige en la planilla llega a ClickUp a eso de las 10. Después de esa hora, corregilo en ClickUp._"] : []),
    ...seccion(`📭 *Sin nada cargado para los próximos 7 días (${p.sinCargar?.length ?? 0})*`, (p.sinCargar ?? []).map((x) => `• *${x.cliente}*: el último fue el ${fechaDePost(x.ultimo.toISOString()).slice(4, 9)}`)),
    ...seccion("🔴 *Además*", p.ademas),
  ];
  return [`*Publicación y fallas · ${fechaLarga(p.ahora)}*`, ...(cuerpo.length ? cuerpo : ["", "✅ Lo de ayer salió y no hay nada roto ni por perderse."]), "", p.url].join("\n");
}

/**
 * Los que publicaron algo en los últimos 30 días y no tienen nada cargado para los próximos 7. Solo los que venían
 * publicando: a los que no se les hacen redes (Randstad, Criser…) no se los nombra (Marcos 08/12).
 */
async function sinNadaCargado(db: Db, ahora: Date): Promise<Array<{ cliente: string; ultimo: Date }>> {
  const en7 = new Date(ahora.getTime() + 7 * DIA);
  const recientes = await db.select({ id: calendarioPosteos.clientId, cliente: clients.name, ultimo: sql<string>`max(${calendarioPosteos.fecha})` })
    .from(calendarioPosteos).innerJoin(clients, eq(clients.id, calendarioPosteos.clientId))
    .where(and(clienteReal(), gte(calendarioPosteos.fecha, new Date(ahora.getTime() - 30 * DIA)), lte(calendarioPosteos.fecha, ahora)))
    .groupBy(calendarioPosteos.clientId, clients.name);
  const conProximos = new Set((await db.selectDistinct({ id: calendarioPosteos.clientId }).from(calendarioPosteos)
    .where(and(gte(calendarioPosteos.fecha, ahora), lte(calendarioPosteos.fecha, en7)))).map((f) => f.id));
  return recientes.filter((r) => !conProximos.has(r.id)).map((r) => ({ cliente: r.cliente.trim(), ultimo: new Date(r.ultimo) }))
    .sort((a, b) => a.ultimo.getTime() - b.ultimo.getTime());
}

export async function datosDelParte(db: Db, ahora = new Date()): Promise<Parte> {
  const filas = await db.select({ p: calendarioPosteos, cliente: clients.name, decision: despachos.decision, despachado: despachos.fecha })
    .from(calendarioPosteos).innerJoin(clients, eq(clients.id, calendarioPosteos.clientId))
    .leftJoin(despachos, and(eq(despachos.clientId, calendarioPosteos.clientId), eq(despachos.tareaId, calendarioPosteos.tareaId)))
    .where(and(clienteReal(), gte(calendarioPosteos.fecha, new Date(ahora.getTime() - 3 * DIA)), lte(calendarioPosteos.fecha, new Date(ahora.getTime() + 3 * DIA + 9 * HORA))))
    .orderBy(calendarioPosteos.fecha);
  const pasados = filas.filter((f) => !esBorrador(f.p)).filter((f) => f.p.fecha.getTime() < ahora.getTime() - HORA);
  const ids = [...new Set(pasados.map((f) => f.p.clientId))];
  const [posts, lecturas] = ids.length
    ? await Promise.all([
        db.select({ clientId: organicPosts.clientId, message: organicPosts.message, createdTime: organicPosts.createdTime }).from(organicPosts)
          .where(and(inArray(organicPosts.clientId, ids), gte(organicPosts.createdTime, new Date(ahora.getTime() - 18 * DIA)))),
        // Cuándo se leyó la red por última vez. El synced_at de los posteos no sirve: solo se mueve si hay uno nuevo.
        db.select({ clientId: syncLogs.clientId, at: sql<string>`max(${syncLogs.completedAt})` }).from(syncLogs)
          .where(and(inArray(syncLogs.clientId, ids), eq(syncLogs.jobName, "ads-autosync"), eq(syncLogs.platform, "meta"), eq(syncLogs.status, "completed"), gte(syncLogs.createdAt, new Date(ahora.getTime() - 4 * DIA)), sql`not coalesce(${syncLogs.metadata}->'partesFallidas' ? 'organico', false)`))
          .groupBy(syncLogs.clientId),
      ])
    : [[], []];
  const leido = new Map(lecturas.map((l) => [l.clientId, new Date(l.at)]));
  const candidatos = pasados.flatMap((f) => {
    // La decisión vale si es la de esta fecha: uno movido de día tiene anotada la anterior.
    const decision = f.despachado && Math.abs(f.despachado.getTime() - f.p.fecha.getTime()) < 6 * HORA ? (f.decision as unknown as Decision) : null;
    const motivo = porQueNoSalio(f.p, decision, posts.filter((x) => x.clientId === f.p.clientId), leido.get(f.p.clientId) ?? null);
    return motivo ? [{ clave: `no-salio:${f.p.id}:${f.p.fecha.toISOString().slice(0, 10)}`, cliente: f.cliente.trim(), nombre: f.p.nombre, fecha: f.p.fecha, motivo }] : [];
  });
  const dichos = await yaAvisados(db, candidatos.map((c) => c.clave));
  const { marca } = await import("../services/salud-posteos.js");

  const hoy = await datosDeHoy(db);
  const saldos = hoy.decisiones.filter((d) => d.tipo === "saldo:bajo").flatMap((d) => {
    const dias = Number(d.porque?.datos?.find((x) => x.etiqueta === "Días hasta frenarse")?.valor ?? NaN);
    return dias <= 3 ? [`• *${d.cliente}*: se le termina el saldo de ${d.que.includes("Google") ? "Google" : "Meta"} ${dias < 1 ? "hoy" : `en ${dias} ${dias === 1 ? "día" : "días"}`}`] : [];
  });
  return {
    noSalieron: candidatos.filter((c) => !dichos.has(marca(c.clave))).sort((a, b) => Number(b.motivo === COMPLETO) - Number(a.motivo === COMPLETO)),
    sigueRoto: await loQueSigueRoto(db),
    // Uno con fecha y nada cargado también se pierde: el 03/12 Ramasco Padilla tenía uno a las 12 y no figuró.
    sinCargar: await sinNadaCargado(db, ahora),
    porPerderse: filas.filter((f) => f.p.fecha.getTime() > ahora.getTime()).map((f) => ({ cliente: f.cliente.trim(), nombre: f.p.nombre, fecha: horaDeSalida(f.p.fecha), falta: esBorrador(f.p) ? ["cargar todo"] : queLeFalta(f.p) })).filter((f) => f.falta.length),
    ademas: [...hoy.incidentes.map((i) => `• *${i.cliente}*: ${corto(i.que, 150)}${i.estado === "ejecutada" ? " (marcado como hecho, sin confirmar)" : ""}`), ...saldos],
    url: await urlDeHoy(db),
    ahora,
  };
}

async function mandarParte(db: Db, ahora: Date): Promise<{ enviado: boolean; motivo?: string }> {
  const clave = `${ORIGEN}:${diaLocal(ahora)}`;
  const [ya] = await db.select({ id: waOutbox.id }).from(waOutbox).where(and(eq(waOutbox.clave, clave), eq(waOutbox.estado, "enviado"))).limit(1);
  if (ya) return { enviado: false, motivo: "ya salió hoy" };
  const d = await datosDelParte(db, ahora);
  const r = await avisarAMarcos(db, { origen: ORIGEN, clave, nivel: 3, texto: armarParte(d) });
  if (r.enviado) await marcarAvisados(db, d.noSalieron.map((x) => x.clave));
  return r;
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** A las 9:00, después del motor de decisiones de las 8:30. Si el WhatsApp está caído reintenta cada 10 minutos hasta las 12. */
export function initParteMarcos(db: Db): void {
  if (reloj || !hayDestinoDeMarcos()) return;
  let corriendo = false;
  const tick = async () => {
    const ahora = new Date();
    const hora = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "America/Argentina/Buenos_Aires", hour: "2-digit", hourCycle: "h23" }).format(ahora));
    if (corriendo || !tocaResumen(hora)) return;
    corriendo = true;
    const r = await mandarParte(db, ahora).catch((e) => ({ enviado: false, motivo: e instanceof Error ? e.message : String(e) })).finally(() => { corriendo = false; });
    if (r.enviado || r.motivo !== "ya salió hoy") console.log(`[parte-marcos] ${r.enviado ? "enviado" : `no salió: ${r.motivo}`}`);
  };
  setTimeout(() => void tick(), 3 * 60_000);
  reloj = setInterval(() => void tick(), 10 * 60_000);
  console.log("[parte-marcos] programado (9:00 de Buenos Aires)");
}
