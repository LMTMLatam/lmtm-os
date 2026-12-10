// LMTM-OS: aviso al equipo cuando un cliente escribe en su grupo y nadie le contesta en 2 horas (pedido de Marcos,
// 08/12: «el cliente pregunta algo y nadie le contesta… después de dos horas sin contestar, que avise»).
// Solo lee wa_group_messages (lo que el bot ya guarda de los grupos) y le avisa al grupo del equipo: al cliente no le
// llega nada. Apagado salvo LMTM_AVISO_SIN_CONTESTAR=on (regla: lo nuevo, apagado hasta probarlo).
import type { Db } from "@paperclipai/db";
import { waGroupConfig, waGroupMessages } from "@paperclipai/db";
import { and, eq, gte, isNotNull } from "drizzle-orm";
import { avisarAlEquipo } from "../services/wa-embudo.js";

const MIN = 60_000;
const HORA = 60 * MIN;
const ESPERA = 2 * HORA;
/** Más viejo que esto ya no se avisa: es de otro día y alguien lo habrá visto. */
const VENCE = 8 * HORA;
const ZONA = "America/Argentina/Buenos_Aires";

export interface Mensaje { id: string; grupo: string; nombreGrupo: string | null; remitente: string; nombre: string | null; texto: string; ts: Date }

/** Puro. Un «ok», un «gracias» o un emoji solo no esperan respuesta. */
export const esCierre = (t: string) => /^(ok[aey]*|dale|gracias|mil gracias|genial|perfecto|buen[ií]simo|joya|listo|b[aá]rbaro|jaj[ajs]*|[\p{Extended_Pictographic}\s]+)[!.¡ ]*$/iu.test(t.trim());

/** Puro. Lunes a viernes de 9 a 17 (hora de Buenos Aires): lo que se escribe fuera de eso no corre el reloj de 2 horas. */
export function enHorario(d: Date): boolean {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: ZONA, weekday: "short", hour: "2-digit", hourCycle: "h23" }).formatToParts(d).map((x) => [x.type, x.value]));
  return !["Sat", "Sun"].includes(p.weekday ?? "") && Number(p.hour) >= 9 && Number(p.hour) < 17;
}

/**
 * Puro. Los mensajes de cliente que llevan más de 2 horas sin que nadie del equipo escriba después en ese grupo.
 * Uno por grupo (el primero de la tanda sin responder). `equipo`: remitentes del equipo.
 */
export function sinContestar(mensajes: Mensaje[], equipo: Set<string>, ahora: Date): Mensaje[] {
  const porGrupo = new Map<string, Mensaje[]>();
  for (const m of [...mensajes].sort((a, b) => a.ts.getTime() - b.ts.getTime())) porGrupo.set(m.grupo, [...(porGrupo.get(m.grupo) ?? []), m]);
  const out: Mensaje[] = [];
  for (const lista of porGrupo.values()) {
    const ultimoEquipo = lista.reduce((i, m, k) => (equipo.has(m.remitente) ? k : i), -1);
    const pendiente = lista.slice(ultimoEquipo + 1).find((m) => !esCierre(m.texto) && enHorario(m.ts));
    if (!pendiente) continue;
    const edad = ahora.getTime() - pendiente.ts.getTime();
    if (edad >= ESPERA && edad < VENCE) out.push(pendiente);
  }
  return out;
}

async function revisar(db: Db, ahora = new Date()): Promise<number> {
  const filas = await db.select({ m: waGroupMessages, clientId: waGroupConfig.clientId }).from(waGroupMessages)
    .innerJoin(waGroupConfig, eq(waGroupConfig.groupJid, waGroupMessages.groupJid))
    .where(and(gte(waGroupMessages.timestamp, new Date(ahora.getTime() - 30 * 24 * HORA)), eq(waGroupConfig.enabled, true), isNotNull(waGroupConfig.clientId))); // solo grupos de cliente: el del equipo no
  // shortcut: «equipo» = quien escribe en 3 grupos o más en 30 días (Marcos, Esteban, Caro, Máximo al 08/12). Alguien
  // del equipo que está en 1 o 2 grupos cuenta como cliente; si da falsos avisos, pasar a una lista configurada.
  const grupos = new Map<string, Set<string>>();
  for (const { m } of filas) grupos.set(m.senderJid, (grupos.get(m.senderJid) ?? new Set()).add(m.groupJid));
  const equipo = new Set([...grupos].filter(([, g]) => g.size >= 3).map(([s]) => s));
  const recientes = filas.filter(({ m }) => m.timestamp.getTime() > ahora.getTime() - VENCE - HORA);
  const cliente = new Map(recientes.map(({ m, clientId }) => [m.groupJid, clientId]));
  const pendientes = sinContestar(recientes.map(({ m }) => ({ id: m.id, grupo: m.groupJid, nombreGrupo: m.groupName, remitente: m.senderJid, nombre: m.senderName, texto: m.body, ts: m.timestamp })), equipo, ahora);
  for (const p of pendientes) {
    const hace = Math.floor((ahora.getTime() - p.ts.getTime()) / HORA);
    const hora = new Intl.DateTimeFormat("es-AR", { timeZone: ZONA, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(p.ts);
    await avisarAlEquipo(db, {
      origen: "sin-contestar", clave: `sin-contestar:${p.id}`, nivel: 3, clientId: cliente.get(p.grupo) ?? null,
      texto: `💬 *${(p.nombreGrupo ?? "Grupo de cliente").trim()}*: ${p.nombre ?? "el cliente"} escribió a las ${hora} y hace ${hace} h que nadie le contesta:\n«${p.texto.slice(0, 200)}»`,
    }).catch((e) => console.warn("[sin-contestar] no se pudo avisar:", e instanceof Error ? e.message : e));
  }
  return pendientes.length;
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** Cada 15 minutos. Apagado salvo LMTM_AVISO_SIN_CONTESTAR=on. El dedupe por mensaje lo hace avisarAlEquipo. */
export function initSinContestar(db: Db): void {
  if (reloj || process.env.LMTM_AVISO_SIN_CONTESTAR !== "on") return;
  reloj = setInterval(() => void revisar(db).catch((e) => console.warn("[sin-contestar]", e instanceof Error ? e.message : e)), 15 * MIN);
  console.log("[sin-contestar] programado (cada 15 min)");
}
