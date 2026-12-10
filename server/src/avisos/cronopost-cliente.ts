// LMTM-OS: el cronopost al grupo del cliente con lo que cambió (pedido de Marcos, 08/12: «el equipo carga el sheet y
// no le manda el cronopost al cliente»; «la actualización debería ser real, desde el último mensaje»).
// Cómo anda: L a V a las 11:30 (después del script de la planilla de las 10:05 y de la copia horaria de ClickUp) compara
// el calendario de cada cliente con la foto de lo último que se le mandó. Si cambió algo, le avisa al grupo del equipo con
// el mensaje armado y un código; recién cuando alguien responde «ok <código>» en ese grupo sale al grupo del cliente y se
// guarda la foto nueva. Sin cambios no se manda nada. Apagado salvo LMTM_CRONOPOST_CLIENTES (ids o «todos»).
import { randomInt } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clientContextCache, clients, waGroupConfig, waOutbox } from "@paperclipai/db";
import { and, eq, gte, sql } from "drizzle-orm";
import { sendWhatsAppToNumber } from "../services/agency-ops.js";
import { fechaDePost, sinHorario } from "../services/cadena-publicacion.js";
import { avisarAlEquipo } from "../services/wa-embudo.js";

/** Lo que importa de cada posteo para decirle al cliente qué cambió. Clave: el id de la tarea. */
export interface PosteoFoto { nombre: string; fecha: string; copy: string; formato?: string | null }
export type Foto = Record<string, PosteoFoto>;

export interface Cambios {
  nuevos: PosteoFoto[];
  movidos: Array<{ nombre: string; de: string; a: string }>;
  copy: PosteoFoto[];
  sacados: PosteoFoto[];
}

const igual = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

/**
 * Puro. Qué cambió en el calendario desde la última foto que se le mandó al cliente. Solo lo que sale de `desde` en
 * adelante: lo ya publicado no es novedad. Sin foto anterior, todo lo que viene cuenta como nuevo.
 */
export function cambiosDelCrono(antes: Foto | null, ahora: Foto, desde: Date): Cambios {
  const futuro = (p: PosteoFoto) => new Date(p.fecha).getTime() >= desde.getTime();
  const previo = antes ?? {};
  const c: Cambios = { nuevos: [], movidos: [], copy: [], sacados: [] };
  for (const [id, p] of Object.entries(ahora)) {
    const a = previo[id];
    if (!futuro(p) && !(a && futuro(a))) continue;
    if (!a) c.nuevos.push(p);
    else if (new Date(a.fecha).getTime() !== new Date(p.fecha).getTime()) c.movidos.push({ nombre: p.nombre, de: a.fecha, a: p.fecha });
    else if (!igual(a.copy, p.copy)) c.copy.push(p);
  }
  for (const [id, a] of Object.entries(previo)) if (!ahora[id] && futuro(a)) c.sacados.push(a);
  const porFecha = (x: PosteoFoto, y: PosteoFoto) => new Date(x.fecha).getTime() - new Date(y.fecha).getTime();
  c.nuevos.sort(porFecha);
  c.copy.sort(porFecha);
  c.sacados.sort(porFecha);
  c.movidos.sort((x, y) => new Date(x.a).getTime() - new Date(y.a).getTime());
  return c;
}

/**
 * Puro. El mensaje para el grupo del cliente, o null si no cambió nada (Marcos: si no hay novedades, no se manda).
 * `primero`: todavía no se le mandó ninguno, así que no hay «desde el último».
 */
export function mensajeCronopost(link: string, c: Cambios, primero = false): string | null {
  // 04:00 es «sin horario» en la planilla: se dice solo el día.
  const dia = (iso: string) => (sinHorario(iso) ? fechaDePost(iso).slice(0, -6) : fechaDePost(iso));
  const que = (p: { nombre: string; formato?: string | null }) => `${p.formato ? `${p.formato.trim().toLowerCase()} ` : ""}«${p.nombre}»`;
  const lineas = [
    ...c.nuevos.map((p) => `• ${primero ? "" : "Nuevo: "}${que(p)} para el ${dia(p.fecha)}`),
    ...c.movidos.map((m) => `• Cambió de fecha: «${m.nombre}» pasa del ${dia(m.de)} al ${dia(m.a)}`),
    ...c.copy.map((p) => `• Actualizamos el texto de ${que(p)} (${dia(p.fecha)})`),
    ...c.sacados.map((p) => `• Sacamos ${que(p)} del ${dia(p.fecha)}`),
  ];
  if (!lineas.length) return null;
  return ["¡Hola! Te dejamos el cronopost actualizado:", link, "", primero ? "Lo que viene:" : "Novedades desde el último que te pasamos:", ...lineas].join("\n");
}

// ── Lado con DB ───────────────────────────────────────────────────────────────

const FUENTE = "cronopost-cliente";
const ZONA = "America/Argentina/Buenos_Aires";

interface Pendiente { codigo: string; texto: string; foto: Foto; grupo: string; nombreGrupo: string | null; creadoAt: string }
interface Estado { foto?: Foto; enviadoAt?: string; pendiente?: Pendiente | null }

/** LMTM_CRONOPOST_CLIENTES: ids de clientes separados por coma, o «todos». Vacía: apagado (Naza 10/12: arrancar con 2). */
const elegidos = () => (process.env.LMTM_CRONOPOST_CLIENTES ?? "").split(",").map((s) => s.trim()).filter(Boolean);

async function leerEstado(db: Db, clientId: string): Promise<Estado> {
  const [r] = await db.select({ payload: clientContextCache.payload }).from(clientContextCache)
    .where(and(eq(clientContextCache.clientId, clientId), eq(clientContextCache.source, FUENTE))).limit(1);
  return (r?.payload ?? {}) as Estado;
}

async function guardarEstado(db: Db, clientId: string, estado: Estado): Promise<void> {
  const ahora = new Date();
  const valores = { externalId: clientId, payload: estado as Record<string, unknown>, fetchedAt: ahora, updatedAt: ahora };
  await db.insert(clientContextCache).values({ clientId, source: FUENTE, ...valores })
    .onConflictDoUpdate({ target: [clientContextCache.clientId, clientContextCache.source], set: valores });
}

/** Lo que viene en el calendario y tiene texto: una fila vacía de la planilla todavía no es un posteo para contarle al cliente. */
export async function fotoDeHoy(db: Db, clientId: string, desde: Date): Promise<Foto> {
  const filas = await db.select({ tareaId: calendarioPosteos.tareaId, nombre: calendarioPosteos.nombre, fecha: calendarioPosteos.fecha, copy: calendarioPosteos.copy, formato: calendarioPosteos.formato })
    .from(calendarioPosteos).where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, desde)));
  return Object.fromEntries(filas.filter((f) => f.copy?.trim()).map((f) => [f.tareaId, { nombre: f.nombre.trim(), fecha: f.fecha.toISOString(), copy: f.copy ?? "", formato: f.formato }]));
}

/**
 * El link de la planilla Cronopost: la que lee el script del cliente, como en planilla-no-llega. No se busca por nombre
 * (cronopostDe): mandarle a un cliente la planilla de otro sería grave.
 */
export async function linkDeLaPlanilla(redesScriptId: string): Promise<string | null> {
  const { scriptGetContent } = await import("@paperclipai/mcp-google");
  const s = (await scriptGetContent({ scriptId: redesScriptId })) as { files?: Array<{ type: string; source: string }> };
  const id = /spreadsheetId:\s*["']([\w-]{20,})["']/.exec((s.files ?? []).filter((f) => f.type === "SERVER_JS").map((f) => f.source).join("\n"))?.[1];
  return id ? `https://docs.google.com/spreadsheets/d/${id}` : null;
}

const nuevoCodigo = () => Array.from({ length: 4 }, () => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");

/** Arma el cronopost de un cliente y se lo pasa al equipo. Devuelve qué pasó, para el log. */
async function prepararUno(db: Db, c: { id: string; name: string; metadata: unknown }, ahora: Date): Promise<string> {
  const grupos = await db.select({ jid: waGroupConfig.groupJid, nombre: waGroupConfig.groupName }).from(waGroupConfig)
    .where(and(eq(waGroupConfig.clientId, c.id), eq(waGroupConfig.enabled, true)));
  // Con dos grupos no se sabe a cuál: no se adivina.
  if (grupos.length !== 1) return `${grupos.length} grupos con el bot: no se manda`;
  const scriptId = (c.metadata as { redesScriptId?: string } | null)?.redesScriptId;
  const link = scriptId ? await linkDeLaPlanilla(scriptId) : null;
  if (!link) return "no se encontró la planilla en su script";
  const estado = await leerEstado(db, c.id);
  const foto = await fotoDeHoy(db, c.id, ahora);
  const texto = mensajeCronopost(link, cambiosDelCrono(estado.foto ?? null, foto, ahora), !estado.foto);
  if (!texto) {
    if (estado.pendiente) await guardarEstado(db, c.id, { ...estado, pendiente: null });
    return "sin cambios";
  }
  if (estado.pendiente?.texto === texto) return `sigue esperando el ok ${estado.pendiente.codigo}`;
  const codigo = nuevoCodigo();
  const grupo = grupos[0]!;
  await guardarEstado(db, c.id, { ...estado, pendiente: { codigo, texto, foto, grupo: grupo.jid, nombreGrupo: grupo.nombre, creadoAt: ahora.toISOString() } });
  await avisarAlEquipo(db, {
    origen: FUENTE, clave: `cronopost:${c.id}:${codigo}`, nivel: 5, soloGrupo: true, clientId: c.id,
    texto: `📅 *Cronopost de ${c.name.trim()}* para su grupo «${(grupo.nombre ?? "sin nombre").trim()}». Si está bien, respondé acá *ok ${codigo}* y sale tal cual. Si no, no respondas: no sale.\n\n${texto}`,
  });
  return `aviso al equipo, código ${codigo}`;
}

/** Todos los clientes elegidos. Uno que falla no frena a los demás. */
export async function prepararCronoposts(db: Db, ahora = new Date()): Promise<string[]> {
  const lista = elegidos();
  if (!lista.length) return [];
  const todos = lista.includes("todos");
  const candidatos = await db.select({ id: clients.id, name: clients.name, metadata: clients.metadata }).from(clients)
    .where(and(eq(clients.status, "active"), sql`${clients.metadata}->>'redesScriptId' is not null`));
  const out: string[] = [];
  for (const c of candidatos.filter((x) => (todos ? x.name.trim().toUpperCase() !== "LMTM" : lista.includes(x.id)))) {
    try {
      out.push(`${c.name.trim()}: ${await prepararUno(db, c, ahora)}`);
    } catch (e) {
      out.push(`${c.name.trim()}: falló (${e instanceof Error ? e.message : String(e)})`);
    }
  }
  return out;
}

const enCurso = new Set<string>();

/**
 * Un mensaje del grupo del equipo. Si es «ok <código>» de un cronopost pendiente, lo manda al grupo del cliente, guarda la
 * foto y confirma en el grupo del equipo. Lo llama el webhook del bot solo con mensajes firmados por el gateway.
 */
export async function okDelEquipo(db: Db, texto: string): Promise<boolean> {
  const codigo = /^\s*ok\s+([a-z0-9]{4})\s*[.!]*\s*$/i.exec(texto)?.[1]?.toUpperCase();
  if (!codigo || enCurso.has(codigo)) return false;
  enCurso.add(codigo);
  try {
    const [fila] = await db.select({ clientId: clientContextCache.clientId, payload: clientContextCache.payload, nombre: clients.name })
      .from(clientContextCache).innerJoin(clients, eq(clients.id, clientContextCache.clientId))
      .where(and(eq(clientContextCache.source, FUENTE), sql`${clientContextCache.payload}->'pendiente'->>'codigo' = ${codigo}`)).limit(1);
    const estado = fila?.payload as Estado | undefined;
    const p = estado?.pendiente;
    if (!fila || !estado || !p) return false;
    const res = await sendWhatsAppToNumber(p.grupo, p.texto);
    await db.insert(waOutbox).values({
      destino: p.grupo, nivel: 5, origen: FUENTE, clave: `cronopost-cliente:${codigo}`, clientId: fila.clientId, texto: p.texto,
      ...(res.ok ? { estado: "enviado", enviadoAt: new Date() } : { estado: "error", motivo: `gateway: ${res.error ?? "?"}` }),
    });
    // Si no salió queda pendiente con el mismo código, para reintentar con el mismo «ok».
    if (res.ok) await guardarEstado(db, fila.clientId, { foto: p.foto, enviadoAt: new Date().toISOString() });
    const cliente = fila.nombre.trim();
    await avisarAlEquipo(db, {
      origen: FUENTE, clave: `cronopost-enviado:${codigo}:${res.ok}`, nivel: 5, soloGrupo: true, clientId: fila.clientId,
      texto: res.ok ? `✅ Cronopost de ${cliente} mandado a «${(p.nombreGrupo ?? "su grupo").trim()}».` : `❌ No salió el cronopost de ${cliente} (${res.error ?? "error del gateway"}). Para reintentar: *ok ${codigo}*.`,
    });
    return true;
  } finally {
    enCurso.delete(codigo);
  }
}

let reloj: ReturnType<typeof setInterval> | null = null;
let ultimoDia = "";

/** Revisa cada 10 minutos y corre una vez por día hábil desde las 11:30. Apagado sin LMTM_CRONOPOST_CLIENTES. */
export function initCronopostCliente(db: Db): void {
  if (reloj || !elegidos().length) return;
  const tick = () => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: ZONA, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date()).map((x) => [x.type, x.value]));
    const dia = `${p.year}-${p.month}-${p.day}`;
    const hora = Number(p.hour) * 60 + Number(p.minute);
    if (["Sat", "Sun"].includes(p.weekday ?? "") || hora < 11 * 60 + 30 || hora >= 13 * 60 || dia === ultimoDia) return;
    ultimoDia = dia;
    void prepararCronoposts(db)
      .then((r) => console.log(`[cronopost-cliente] ${r.join(" · ") || "nada"}`))
      .catch((e) => console.warn("[cronopost-cliente]", e instanceof Error ? e.message : e));
  };
  reloj = setInterval(tick, 10 * 60_000);
  reloj.unref?.();
  console.log(`[cronopost-cliente] programado (L a V 11:30) para ${elegidos().join(", ")}`);
}
