// LMTM-OS: aviso al equipo cuando un cliente escribe en su grupo y nadie le contesta en 2 horas (pedido de Marcos,
// 08/12: «el cliente pregunta algo y nadie le contesta… después de dos horas sin contestar, que avise»).
// Solo lee wa_group_messages (lo que el bot ya guarda de los grupos) y le avisa al grupo del equipo: al cliente no le
// llega nada. Apagado salvo LMTM_AVISO_SIN_CONTESTAR=on (regla: lo nuevo, apagado hasta probarlo).
import type { Db } from "@paperclipai/db";
import { clients, waGroupConfig, waGroupMessages } from "@paperclipai/db";
import { and, eq, gte, isNotNull } from "drizzle-orm";
import { avisarAlEquipo } from "../services/wa-embudo.js";

const MIN = 60_000;
const HORA = 60 * MIN;
const ESPERA = 2 * HORA;
/** Más viejo que esto ya no se avisa: es de otro día y alguien lo habrá visto. */
const VENCE = 8 * HORA;
const ZONA = "America/Argentina/Buenos_Aires";

export interface Mensaje { id: string; grupo: string; nombreGrupo: string | null; remitente: string; nombre: string | null; texto: string; ts: Date }

const sinTildes = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * Puro. No espera respuesta: emojis o signos solos, o un mensaje corto (hasta 3 palabras, sin «?») de cierre, risa o
 * saludo. Con la semana del 03 al 10/12: «Una maravilla», «Muchas gracias», «eso seguro jajajaja», «Gracias Carooooo».
 */
export function esCierre(t: string): boolean {
  const s = sinTildes(t.trim());
  if (/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f\p{P}\s]*$/u.test(s)) return true;
  if (s.includes("?")) return false;
  // Promete volver: la pelota la tiene el cliente («cuando esten te aviso», SRP 10/12). «Te aviso que no anda» sí espera.
  if (/\b(cuando|apenas|despues|luego|ya|manana|en un rato)\b.{0,60}\b(te|les|le) (aviso|confirmo|paso|mando|escribo)\b|\b(te|les) (aviso|confirmo) (cuando|apenas|despues|luego|manana|en un rato)\b/.test(s)) return true;
  if (s.split(/\s+/).length > 3) return false;
  return /(^|[^a-z])(ok|oki|dale|si+\b|sip|claro|bueno|gra+cias|genia|perfect|buenisim|joya|listo|barbaro|maravill|excelente|espectacular|tremend|ja+j|je+j|ji+j|hola|buen dia|buenos dias|buenas)/.test(s);
}

/**
 * Puro. El último mensaje le habla a otra persona del cliente y no al equipo: la arroba, o la nombra al principio o al
 * final. Es charla entre ellos («Les avisás vos martin?», «@Gaby cuando matias comparta…», MA DESARROLLOS 04 y 09/12).
 * Una arroba a alguien que no es del equipo cuenta como del cliente.
 */
export function entreEllos(ultimo: Mensaje, lista: Mensaje[], equipo: Set<string>): boolean {
  const txt = sinTildes(ultimo.texto.trim());
  const arrobas = [...txt.matchAll(/@(\d{6,})/g)].map((x) => x[1]);
  const delEquipo = (d: string) => [...equipo].some((e) => e.split("@")[0] === d);
  const nombra = (m: Mensaje, todas: boolean) => {
    const palabras = sinTildes(m.nombre ?? "").split(/\s+/).map((p) => p.replace(/[^a-z]/g, "")).filter((p) => p.length >= 3);
    return (todas ? palabras : palabras.slice(0, 1)).some((p) => new RegExp(`^@?${p}\\b|\\b${p}[\\s?!.,]*$`).test(txt));
  };
  const otros = lista.filter((m) => m.remitente !== ultimo.remitente);
  const aCliente = arrobas.some((d) => !delEquipo(d)) || otros.some((m) => !equipo.has(m.remitente) && nombra(m, false));
  const aEquipo = arrobas.some(delEquipo) || otros.some((m) => equipo.has(m.remitente) && nombra(m, true));
  return aCliente && !aEquipo;
}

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
    const tanda = lista.slice(ultimoEquipo + 1);
    // Después de 8 h de silencio arranca un hilo nuevo: si no, una pregunta nueva quedaba atada a un hilo viejo y no se
    // avisaba nunca (SRP 09/12), o el mismo hilo se volvía a avisar con un mensaje posterior (SRP 04/12, «M2»).
    const corte = tanda.reduce((i, m, k) => (k > 0 && m.ts.getTime() - tanda[k - 1].ts.getTime() >= VENCE ? k : i), 0);
    const hilo = tanda.slice(corte);
    const pendiente = hilo.find((m) => !esCierre(m.texto) && enHorario(m.ts));
    // Lo que decide si es charla entre ellos es el último mensaje con contenido: un «Si obvio» de la otra persona no cuenta.
    const ultimo = [...hilo].reverse().find((m) => !esCierre(m.texto));
    if (!pendiente || (ultimo && entreEllos(ultimo, lista, equipo))) continue;
    const edad = ahora.getTime() - pendiente.ts.getTime();
    if (edad >= ESPERA && edad < VENCE) out.push(pendiente);
  }
  return out;
}

async function revisar(db: Db, ahora = new Date()): Promise<number> {
  const filas = await db.select({ m: waGroupMessages, clientId: waGroupConfig.clientId, cliente: clients.name }).from(waGroupMessages)
    .innerJoin(waGroupConfig, eq(waGroupConfig.groupJid, waGroupMessages.groupJid)).innerJoin(clients, eq(clients.id, waGroupConfig.clientId))
    .where(and(gte(waGroupMessages.timestamp, new Date(ahora.getTime() - 30 * 24 * HORA)), eq(waGroupConfig.enabled, true), isNotNull(waGroupConfig.clientId))); // solo grupos de cliente: el del equipo no
  // shortcut: «equipo» = quien escribe en 3 grupos o más en 30 días (Marcos, Esteban, Caro, Máximo al 08/12). Alguien
  // del equipo que está en 1 o 2 grupos cuenta como cliente; si da falsos avisos, pasar a una lista configurada.
  const grupos = new Map<string, Set<string>>();
  for (const { m } of filas) grupos.set(m.senderJid, (grupos.get(m.senderJid) ?? new Set()).add(m.groupJid));
  const equipo = new Set([...grupos].filter(([, g]) => g.size >= 3).map(([s]) => s));
  // Los grupos de la ficha LMTM son del equipo («Redes by LMTM»: Nadia escribe todo el día y no es una clienta).
  // 3 días y no 9 horas: con la ventana corta la respuesta del equipo se caía de la lista y el mismo hilo se volvía a
  // avisar con un mensaje posterior (SRP 04/12: «M2» a las 23:30). Lo que tiene más de 8 h no se avisa igual.
  const recientes = filas.filter(({ m, cliente }) => m.timestamp.getTime() > ahora.getTime() - 3 * 24 * HORA && cliente.trim().toUpperCase() !== "LMTM");
  const cliente = new Map(recientes.map(({ m, clientId }) => [m.groupJid, clientId]));
  const mensajes: Mensaje[] = recientes.map(({ m }) => ({ id: m.id, grupo: m.groupJid, nombreGrupo: m.groupName, remitente: m.senderJid, nombre: m.senderName, texto: m.body, ts: m.timestamp }));
  const pendientes = sinContestar(mensajes, equipo, ahora);
  for (const p of pendientes) {
    // Lo que escribió el cliente desde ahí, no solo el primero («Si», «Tema organización»: la pregunta venía después).
    const dijo = mensajes.filter((m) => m.grupo === p.grupo && m.ts >= p.ts && !equipo.has(m.remitente)).map((m) => m.texto.replace(/\s+/g, " ").trim()).join(" / ");
    const hace = Math.floor((ahora.getTime() - p.ts.getTime()) / HORA);
    const hora = new Intl.DateTimeFormat("es-AR", { timeZone: ZONA, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(p.ts);
    await avisarAlEquipo(db, {
      origen: "sin-contestar", clave: `sin-contestar:${p.id}`, nivel: 5, soloGrupo: true, clientId: cliente.get(p.grupo) ?? null,
      texto: `💬 *${(p.nombreGrupo ?? "Grupo de cliente").trim()}*: ${p.nombre ?? "el cliente"} escribió a las ${hora} y hace ${hace} h que nadie le contesta:\n«${dijo.length > 300 ? `${dijo.slice(0, 299)}…` : dijo}»`,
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
