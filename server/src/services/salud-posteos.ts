// LMTM-OS: ¿se están publicando de verdad las cosas? (15/10)
//
// Pedido: "toda la revisión de scripts y de que realmente se posteen las cosas
// no funcionó bien: tuvimos errores estos días que no fueron notificados ni
// solucionados" (se arreglaron a mano en la sesión "Posteos Agencia").
//
// LO QUE PASÓ Y NADIE VIO
//   · 06/10: venció la conexión de LinkedIn de Make; Make apagó 7 escenarios.
//   · 01→09/10: Clean Unity apagado (YouTube muerto), 8 posts en la cola.
//   · Reno: videos que Instagram rechaza con [500] desde el 18/09.
//   · Carruseles con video o Thumbs.db: Facebook e Instagram los rechazan.
//   · Mundo Inflable: post que llegó vencido a ClickUp y nunca se disparó.
// Make mostraba todo en verde (los manejadores de error atrapan la falla) y lo
// que sí detectaban los monitores llegaba como UNA línea al final del resumen.
//
// QUÉ MIRA ESTO, CON SEÑALES QUE ALGUIEN TUVO QUE PRODUCIR
//   · conexiones de Make vencidas o por vencer, con cuántos escenarios ACTIVOS
//     las usan (si vence, Make los apaga a todos al próximo post);
//   · escenario del cliente apagado con posts en la cola o programados;
//   · ejecuciones incompletas (posts que fallaron), con el motivo en castellano;
//   · comentarios de falla que Make deja en la tarea de ClickUp;
//   · posts listos que pasaron su hora y nunca se dispararon;
//   · replays y corridas a mano (19/10: 3 videos viejos de RENO juntos).
// Lo grave sale como aviso propio (nivel 5), no en una línea del resumen, y
// entra a Hoy como decisión: el piloto automático la vuelve tarea en ClickUp.

import type { Db } from "@paperclipai/db";
import { clients } from "@paperclipai/db";
import { clienteReal } from "./intel-common.js";

const DIA = 86_400_000;

export type TipoHallazgo = "conexion_por_vencer" | "conexion_caida" | "escenario_apagado" | "posts_fallidos" | "post_no_disparado" | "republicado" | "planilla_no_llega";

export interface Hallazgo {
  tipo: TipoHallazgo;
  /** null = de la agencia (una conexión que usan muchos clientes). */
  clientId: string | null;
  cliente: string;
  grave: boolean;
  /** Lo que hay que hacer, en una frase. */
  que: string;
  detalle: string;
  /** Mismo hecho, misma clave: evita repetir el aviso. */
  clave: string;
}

/** Días antes del vencimiento en que se empieza a avisar; grave en los últimos 3. */
export const AVISO_VENCE_DIAS = 10;
export const GRAVE_VENCE_DIAS = 3;
/** Una incompleta más vieja que esto ya no es "estos días": va contada, no como alarma. */
export const FALLA_RECIENTE_DIAS = 7;

const fecha = (d: Date) => d.toLocaleDateString("es-AR", { day: "2-digit", month: "2-digit", timeZone: "America/Argentina/Buenos_Aires" });
const red = (accountName: string) =>
  ({ facebook: "Facebook/Instagram", linkedin2: "LinkedIn", linkedin: "LinkedIn", youtube: "YouTube", pinterest2: "Pinterest", "google-restricted": "Google Drive" } as Record<string, string>)[accountName] ?? accountName;

/**
 * Conexiones en riesgo que usan escenarios ACTIVOS. Pura.
 *   · no verifica (verificada === false): el primer post que la use apaga ese
 *     escenario entero; no es grave mientras no haya posts para esa red, y si
 *     pasa lo agarra "escenario_apagado", que sí lo es;
 *   · vence en ≤ 10 días y verifica: avisar antes (grave en los últimos 3).
 * Un `expire` pasado con la conexión verificando NO se acusa: Make la renueva.
 */
export function conexionesEnRiesgo(
  conexiones: Array<{ id: number; name: string; accountName: string; expire: string | null; scenarioUsages?: Array<{ id: number; name: string }>; verificada?: boolean | null }>,
  activos: Set<number>,
  ahora: Date,
): Hallazgo[] {
  const out: Hallazgo[] = [];
  for (const c of conexiones) {
    const usan = (c.scenarioUsages ?? []).filter((s) => activos.has(s.id));
    if (usan.length === 0) continue;
    const nombres = usan.slice(0, 5).map((s) => s.name).join(", ") + (usan.length > 5 ? ` y ${usan.length - 5} más` : "");
    const comoArreglar = `En Make → Connections → «${c.name}» → Reauthorize, entrando con la cuenta que administra las páginas de los clientes (si se entra con otra, la conexión anda pero no publica).`;
    if (c.verificada === false) {
      out.push({
        tipo: "conexion_caida", clientId: null, cliente: "Agencia", grave: false,
        que: `Reautorizar la conexión de ${red(c.accountName)} «${c.name}» en Make: no verifica y la usan ${usan.length} escenarios activos`,
        detalle: `Make la prueba y falla. Mientras esos clientes no programen posts para ${red(c.accountName)} no pasa nada; el primero que lo haga apaga su escenario entero (pasó con LinkedIn el 06/10: 7 clientes caídos). La usan: ${nombres}. ${comoArreglar}`,
        clave: `conexion:${c.id}:caida`,
      });
      continue;
    }
    if (!c.expire) continue;
    const dias = Math.floor((Date.parse(c.expire) - ahora.getTime()) / DIA);
    if (dias < 0 || dias > AVISO_VENCE_DIAS) continue;
    out.push({
      tipo: "conexion_por_vencer", clientId: null, cliente: "Agencia", grave: dias <= GRAVE_VENCE_DIAS,
      que: `Reautorizar la conexión de ${red(c.accountName)} «${c.name}» en Make antes del ${fecha(new Date(c.expire))}: la usan ${usan.length} escenarios activos`,
      detalle: `Vence en ${dias} ${dias === 1 ? "día" : "días"}. Si vence, Make apaga entero cada escenario que la usa en su próximo post (pasó con LinkedIn el 06/10: 7 clientes caídos). La usan: ${nombres}. ${comoArreglar}`,
      clave: `conexion:${c.id}:vence`,
    });
  }
  return out;
}

/** El motivo de Make, en castellano y con qué hacer. Pura. */
export function explicarFalla(reason: string | null): string {
  const r = reason ?? "";
  // 13/11: el texto anterior culpaba al archivo («no es JPG») y los JPG estaban bien. Instagram baja
  // la imagen del link del adjunto de ClickUp, y esos links pasaron a pedir login (devuelven HTML).
  // 14/11: los adjuntos volvieron a ser públicos; si vuelve a pasar, es que se cerraron de nuevo.
  if (/image format is not supported|36001/i.test(r)) return "Instagram no pudo leer la imagen: Make le pasa el link del adjunto de ClickUp y, cuando los adjuntos de ClickUp son privados, ese link devuelve una página de login en vez de la foto. No es el archivo: no cambiar las fotos. Los adjuntos volvieron a ser públicos el 14/11: se puede reprocesar. Si vuelve a pasar con posts nuevos, revisar que los adjuntos de ClickUp sigan públicos";
  // 15/11: el despachador manda a un webhook de cliente que ya no existe (Randstad, LMTM-6826).
  if (/410 Gone|webhook is no longer active/i.test(r)) return "El despachador mandó el post a un webhook de cliente que ya no existe (destino viejo en el datastore de Make). Reprocesar NO sirve: hay que corregir el destino del cliente en el datastore de destinos y volver a programar el post";
  // 19/10: "achicarlo o subirlo a mano" lo leyó un agente como permiso: pisó los
  // videos originales en el Drive y republicó con replay. El texto dice el cómo.
  if (/^\[5\d\d\]|internal error/i.test(r)) return "Instagram dio error interno al subir el archivo (casi siempre un video pesado o 4K); Make lo reintenta solo. Si se repite: pedir una versión liviana (1080p, menos de 25 MB) como archivo APARTE, sin pisar el original, y publicarla solo en Instagram. NO reprocesar ni hacer replay: republica en todas las redes";
  if (/media id is not available|9007/i.test(r)) return "Instagram no terminó de procesar el video a tiempo; reintentar o subirlo a mano";
  if (/task_id/i.test(r)) return "llegó un disparo sin la tarea de ClickUp (el escenario recibió un post vacío)";
  if (/token|session|expired|OAuthException.*(190|102)/i.test(r)) return "la conexión de la red dejó de tener permiso: reautorizarla en Make";
  return r.replace(/\s+/g, " ").slice(0, 160) || "sin motivo informado";
}

/** Las incompletas recientes de un escenario, agrupadas por motivo. Pura. */
export function fallasRecientes(incompletas: Array<{ created: string; resolved: boolean; reason: string | null }>, ahora: Date): { recientes: number; viejas: number; motivos: Array<{ motivo: string; veces: number; ultima: string }> } {
  const sin = incompletas.filter((i) => !i.resolved);
  const limite = ahora.getTime() - FALLA_RECIENTE_DIAS * DIA;
  const rec = sin.filter((i) => Date.parse(i.created) >= limite);
  const por = new Map<string, { veces: number; ultima: string }>();
  for (const i of rec) {
    const m = explicarFalla(i.reason);
    const x = por.get(m) ?? { veces: 0, ultima: i.created };
    x.veces += 1;
    if (i.created > x.ultima) x.ultima = i.created;
    por.set(m, x);
  }
  return {
    recientes: rec.length,
    viejas: sin.length - rec.length,
    motivos: [...por].map(([motivo, x]) => ({ motivo, ...x })).sort((a, b) => b.veces - a.veces),
  };
}

/** Ventana para avisar un replay o una corrida a mano: entra la madrugada (el monitor arranca a las 8). */
export const REPUBLICADO_HORAS = 24;

/**
 * Corridas que alguien disparó a mano —un replay o un "Run once"— y que pasaron
 * los filtros (más de 3 operaciones: con 3 o menos el escenario cortó antes de
 * publicar). Las dos publican de nuevo en TODAS las redes del escenario. El
 * 19/10 a las 02:42 un agente hizo replay de 3 corridas viejas de RENO y salieron
 * juntas; nadie se enteró hasta que lo vio el cliente. Pura.
 */
export function corridasAMano(
  logs: Array<{ id: string; timestamp: string; type?: string; replayOfExecutionId?: string | null; replayOfExecutionTimestamp?: string | null; operations?: number }>,
  ahora: Date,
): Array<{ id: string; cuando: string; replayDe: string | null }> {
  const desde = ahora.getTime() - REPUBLICADO_HORAS * 3600_000;
  return logs
    .filter((l) => (l.replayOfExecutionId || l.type === "manual") && (l.operations ?? 0) > 3 && Date.parse(l.timestamp) >= desde)
    .map((l) => ({ id: l.id, cuando: l.timestamp, replayDe: l.replayOfExecutionId ? (l.replayOfExecutionTimestamp ?? "") : null }));
}

/**
 * Qué decir de un escenario apagado con posts esperando. Si nunca corrió, no lo apagó una falla: es una copia de
 * la plantilla sin las redes del cliente conectadas, y prenderlo no publica nada (Randstad 08/12: el aviso pedía
 * «encenderlo» y el escenario tenía las cuentas de prueba de la plantilla, con página y cuentas vacías). Pura.
 */
export function avisoEscenarioApagado(
  nombre: string, escenario: string, cola: number | null, proximos: number | null, logs: Array<{ status?: unknown; type?: string }>,
): { que: string; detalle: string } {
  const nuncaCorrio = !logs.some((l) => typeof l.status === "number"); // las ediciones vienen sin estado
  const espera = `${cola ? ` y tiene ${cola} ${cola === 1 ? "post trabado" : "posts trabados"} en la cola` : ""}${proximos ? ` (${proximos} programados esta semana)` : ""}`;
  const juntos = cola && cola > 1 ? ` Al encenderlo salen los ${cola} de la cola juntos: si alguno ya no corresponde, borrarlo de la cola antes.` : "";
  if (nuncaCorrio) {
    return {
      que: `Configurar el escenario de ${nombre} en Make: nunca publicó${espera}`,
      detalle: `El escenario «${escenario}» nunca corrió: es una copia de la plantilla sin las redes de ${nombre} conectadas. Prenderlo así no publica. Hay que elegir en cada módulo la conexión y la cuenta del cliente (página de Facebook, Instagram, LinkedIn…) y recién ahí encenderlo.${juntos}`,
    };
  }
  return {
    que: `Encender el escenario de ${nombre} en Make: está apagado${espera}`,
    detalle: `El escenario «${escenario}» está apagado: lo que le manda el despachador queda en la cola y no se publica. Make lo apaga solo cuando falla una conexión. Revisar en su historial qué conexión falló, arreglarla y encenderlo.${juntos}`,
  };
}

/** Lo que dejó Make en la tarea cuando una red falló. Pura. */
export const FALLA_EN_COMENTARIO = /post was not succes|no se pudo publicar|failed to publish/i;

export async function revisarPosteos(db: Db, ahora = new Date()): Promise<{ hallazgos: Hallazgo[]; ciego: boolean }> {
  const make = await import("./make.js");
  if (!make.makeConfigured()) return { hallazgos: [], ciego: true };
  let escenarios: Awaited<ReturnType<typeof make.makeListScenarios>>;
  try {
    escenarios = await make.makeListScenarios();
  } catch (e) {
    console.warn("[salud-posteos] no se pudo leer Make:", e instanceof Error ? e.message : e);
    return { hallazgos: [], ciego: true };
  }
  const hallazgos: Hallazgo[] = [];

  // 1) Conexiones.
  const activos = new Set(escenarios.filter((s) => s.isActive).map((s) => s.id));
  try {
    const conexiones = await make.makeConexiones();
    // Se verifica en vivo solo lo que usa algún escenario activo.
    for (const c of conexiones as Array<Awaited<ReturnType<typeof make.makeConexiones>>[number] & { verificada?: boolean | null }>) {
      if ((c.scenarioUsages ?? []).some((s) => activos.has(s.id))) c.verificada = await make.makeConexionVerifica(c.id);
    }
    hallazgos.push(...conexionesEnRiesgo(conexiones, activos, ahora));
  } catch (e) {
    console.warn("[salud-posteos] no se pudieron leer las conexiones:", e instanceof Error ? e.message : e);
  }

  // 2-5) Cliente por cliente.
  const { getRedesCalendar, comentariosDeTarea } = await import("./clickup-sync.js");
  const { modoDe } = await import("./despacho.js");
  const lista = await db.select({ id: clients.id, name: clients.name, metadata: clients.metadata }).from(clients).where(clienteReal());
  for (const c of lista) {
    const nombre = c.name.trim();
    const sc = make.matchScenario(c.name, escenarios);

    let cal: Awaited<ReturnType<typeof getRedesCalendar>> = null;
    try {
      cal = await getRedesCalendar(db, c.id, ahora.getTime() - 3 * DIA, ahora.getTime() + 7 * DIA);
    } catch {
      cal = null;
    }
    const proximos = cal ? cal.filter((p) => Date.parse(p.date) > ahora.getTime() && p.readyToPublish).length : null;

    // Escenario apagado con posts esperando. Si publica LMTM-OS y solo en Facebook e Instagram, Make no hace falta: prenderlo
    // sacaría de golpe lo viejo que quedó en su cola.
    const sinMake = modoDe(c.metadata) === "directo" && (cal ?? []).every((p) => p.networks.every((n) => /^(facebook|instagram)$/i.test(n)));
    if (sc && !sc.isActive && !sinMake) {
      const cola = sc.hookId ? await make.makeColaDelWebhook(sc.hookId).catch(() => null) : null;
      if ((cola ?? 0) > 0 || (proximos ?? 0) > 0) {
        // Si no se pudo leer el historial, se asume que corrió alguna vez: queda el aviso de siempre.
        const logs = await make.makeScenarioLogs(sc.id, 50).catch(() => [{ status: 1 }]);
        hallazgos.push({
          tipo: "escenario_apagado", clientId: c.id, cliente: nombre, grave: true,
          ...avisoEscenarioApagado(nombre, sc.name, cola, proximos, logs),
          clave: `escenario_apagado:${c.id}`,
        });
      }
    }

    // Posts que fallaron (incompletas).
    if (sc && (sc.dlqCount ?? 0) > 0) {
      try {
        const f = fallasRecientes(await make.makeIncompletas(sc.id), ahora);
        if (f.recientes > 0) {
          const ult = f.motivos.map((m) => m.ultima).sort().at(-1)!;
          hallazgos.push({
            tipo: "posts_fallidos", clientId: c.id, cliente: nombre, grave: true,
            que: `${f.recientes} ${f.recientes === 1 ? "post de" : "posts de"} ${nombre} no ${f.recientes === 1 ? "salió" : "salieron"} (el último, ${fecha(new Date(ult))})`,
            detalle: f.motivos.map((m) => `${m.veces} × ${m.motivo}`).join("; ") + `.${f.viejas ? ` Además hay ${f.viejas} fallas sin resolver de antes.` : ""} Están en Make → «${sc.name}» → Ejecuciones incompletas.`,
            clave: `posts_fallidos:${c.id}:${ult.slice(0, 10)}`,
          });
        }
      } catch { /* no se pudo leer: no se acusa */ }
    }

    // Republicaciones a mano (replay o "Run once"): salen en todas las redes juntas.
    if (sc) {
      try {
        const manuales = corridasAMano(await make.makeScenarioLogs(sc.id, 30), ahora);
        if (manuales.length) {
          const replays = manuales.filter((m) => m.replayDe !== null);
          const hora = (s: string) => new Date(s).toLocaleString("es-AR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Argentina/Buenos_Aires" });
          const de = replays.filter((m) => m.replayDe).map((m) => fecha(new Date(m.replayDe!)));
          hallazgos.push({
            tipo: "republicado", clientId: c.id, cliente: nombre, grave: true,
            que: `Se ${replays.length ? "republicaron" : "corrieron a mano"} ${manuales.length} ${manuales.length === 1 ? "post" : "posts"} de ${nombre} en Make (${hora(manuales[manuales.length - 1].cuando)})`,
            detalle: `${replays.length ? `Replay de corridas viejas${de.length ? ` (${de.join(", ")})` : ""}.` : "Corrida manual."} Un replay o una corrida a mano publica otra vez en TODAS las redes del escenario. Si no fue a propósito: revisar en las redes de ${nombre} si quedaron posts duplicados o fuera de fecha, y quién lo hizo (Make → «${sc.name}» → History).`,
            clave: `republicado:${c.id}:${manuales.map((m) => m.id).sort().join(",").slice(0, 150)}`,
          });
        }
      } catch { /* no se pudo leer: no se acusa */ }
    }

    if (!cal) continue;
    // Posts listos que pasaron su hora y nunca se dispararon (Mundo Inflable 130).
    const vencidos = cal.filter((p) => {
      const t = Date.parse(p.date);
      return t < ahora.getTime() - 3600_000 && t > ahora.getTime() - 3 * DIA && !p.sentToMake && p.readyToPublish && !/publicad|complete|cerrad|closed/i.test(p.status);
    });
    if (vencidos.length) {
      const a4 = vencidos.filter((p) => new Date(p.date).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: "America/Argentina/Buenos_Aires" }) === "04:00").length;
      hallazgos.push({
        tipo: "post_no_disparado", clientId: c.id, cliente: nombre, grave: true,
        que: `Reprogramar ${vencidos.length === 1 ? "un post" : `${vencidos.length} posts`} de ${nombre} que ${vencidos.length === 1 ? "pasó su hora y no salió" : "pasaron su hora y no salieron"}`,
        detalle: vencidos.slice(0, 5).map((p) => `«${p.name}» (${fecha(new Date(p.date))})`).join(", ") +
          `. ClickUp no dispara un post cuya hora ya pasó: si se carga o se mueve para el mismo día, llega vencido (el script pasa la planilla a ClickUp una vez por día).` +
          (a4 ? ` ${a4 === vencidos.length ? "Están" : `${a4} están`} a las 04:00: la planilla de este cliente probablemente no tiene el encabezado "Horario" y todos sus posts salen a esa hora.` : ""),
        clave: `post_no_disparado:${c.id}:${vencidos.map((p) => p.id).sort().join(",")}`,
      });
    }

    // Fallas que Make dejó como comentario en la tarea (Facebook/LinkedIn).
    const disparados = cal.filter((p) => p.sentToMake && Date.parse(p.date) > ahora.getTime() - 2 * DIA && Date.parse(p.date) < ahora.getTime());
    const conFalla: string[] = [];
    for (const p of disparados.slice(0, 15)) {
      try {
        const coms = await comentariosDeTarea(p.id);
        const m = coms.find((x) => FALLA_EN_COMENTARIO.test(x.texto));
        if (m) conFalla.push(`«${p.name}»: ${m.texto.replace(/\s+/g, " ").slice(0, 80)}`);
      } catch { /* sin comentarios legibles: no se acusa */ }
    }
    if (conFalla.length) {
      hallazgos.push({
        tipo: "posts_fallidos", clientId: c.id, cliente: nombre, grave: true,
        que: `${conFalla.length === 1 ? "Un post" : `${conFalla.length} posts`} de ${nombre} no ${conFalla.length === 1 ? "salió" : "salieron"} en alguna red`,
        detalle: `${conFalla.join("; ")}. Make lo deja como comentario y marca la corrida en verde. Si es LinkedIn en varios clientes a la vez, la conexión se reautorizó con una cuenta que no administra las páginas.`,
        clave: `comentario_falla:${c.id}:${conFalla.join("|").slice(0, 200)}`,
      });
    }
  }
  return { hallazgos, ciego: false };
}

/** Caídas de la cadena que ya están en Hoy (las arma el motor a las 8:30) y también tienen que llegar. */
const CADENA_QUE_ES_FALLA = ["cadena:despachador_mudo", "cadena:destino_sin_escenario", "cadena:red_muda", "cadena:sin_destino"];

async function caidasDeLaCadena(db: Db): Promise<Hallazgo[]> {
  const { decisiones } = await import("@paperclipai/db");
  const { and, inArray } = await import("drizzle-orm");
  const filas = await db
    .select({ id: decisiones.id, clientId: decisiones.clientId, tipo: decisiones.tipo, que: decisiones.que, porque: decisiones.porque, clave: decisiones.clave })
    .from(decisiones)
    .where(and(inArray(decisiones.tipo, CADENA_QUE_ES_FALLA), inArray(decisiones.estado, ["abierta", "aprobada"])));
  const nombres = new Map((await db.select({ id: clients.id, name: clients.name }).from(clients)).map((c) => [c.id, c.name.trim()]));
  return filas.map((d) => ({
    tipo: "posts_fallidos" as const,
    clientId: d.clientId,
    cliente: nombres.get(d.clientId) ?? "Cliente",
    grave: d.tipo !== "cadena:sin_destino",
    que: d.que,
    detalle: (d.porque as { resumen?: string } | null)?.resumen ?? "",
    clave: `hoy:${d.clave}`,
  }));
}

/** ¿Este hecho ya se avisó por WhatsApp en los últimos 7 días? (marca en sync_logs) */
export async function yaAvisados(db: Db, claves: string[]): Promise<Set<string>> {
  if (claves.length === 0) return new Set();
  const { syncLogs } = await import("@paperclipai/db");
  const { and, gte, inArray } = await import("drizzle-orm");
  const filas = await db.select({ job: syncLogs.jobName }).from(syncLogs)
    .where(and(inArray(syncLogs.jobName, claves.map(marca)), gte(syncLogs.createdAt, new Date(Date.now() - 7 * DIA))));
  return new Set(filas.map((f) => f.job));
}
export const marca = (clave: string) => `aviso-publicacion:${clave}`.slice(0, 250);

/** Deja anotado que esto ya se avisó. */
export async function marcarAvisados(db: Db, claves: string[]): Promise<void> {
  if (!claves.length) return;
  const { syncLogs } = await import("@paperclipai/db");
  await db.insert(syncLogs).values(claves.map((c) => ({ jobName: marca(c), platform: "lmtm", status: "completed", completedAt: new Date() })));
}

/** Un mensaje por hecho NUEVO: el texto de lo que no sale y de lo que se va a caer. Puro. */
export function armarMensajes(nuevos: Hallazgo[], porMensaje = 8): Array<{ texto: string; items: Hallazgo[] }> {
  const graves = nuevos.filter((h) => h.grave);
  const avisos = nuevos.filter((h) => !h.grave);
  const linea = (h: Hallazgo) => `• *${h.cliente}* — ${h.que}.${h.detalle ? `\n  _${h.detalle.slice(0, 260)}${h.detalle.length > 260 ? "…" : ""}_` : ""}`;
  const bloques: Array<{ titulo: string; items: Hallazgo[] }> = [];
  for (let i = 0; i < graves.length; i += porMensaje) bloques.push({ titulo: "*🚨 Publicación: esto no está saliendo*", items: graves.slice(i, i + porMensaje) });
  for (let i = 0; i < avisos.length; i += porMensaje) bloques.push({ titulo: "*⚠️ Publicación: para que no se caiga*", items: avisos.slice(i, i + porMensaje) });
  return bloques.map((b) => ({ items: b.items, texto: [b.titulo, "", ...b.items.map(linea), "", "_También está en Hoy y como tarea en ClickUp._"].join("\n") }));
}

/**
 * Todo lo de publicación va a WhatsApp (pedido 15/10), graves y preventivos,
 * una sola vez por hecho: lo ya avisado en 7 días no se repite. Si un hecho
 * se agrava (la conexión pasa a vencer en ≤ 3 días), su clave cambia y vuelve.
 */
export async function avisarPosteos(db: Db, hallazgos: Hallazgo[]): Promise<number> {
  const todos = [...hallazgos, ...(await caidasDeLaCadena(db).catch(() => []))];
  const conClave = todos.map((h) => ({ ...h, clave: `${h.clave}${h.grave ? ":grave" : ""}` }));
  const ya = await yaAvisados(db, conClave.map((h) => h.clave));
  const nuevos = conClave.filter((h) => !ya.has(marca(h.clave)));
  if (nuevos.length === 0) return 0;
  const { avisarAlEquipo } = await import("./wa-embudo.js");
  let avisados = 0;
  for (const { texto, items: tanda } of armarMensajes(nuevos)) {
    const r = await avisarAlEquipo(db, {
      origen: "salud-posteos",
      nivel: 5,
      clave: `salud-posteos:${tanda.map((h) => h.clave).sort().join("|").slice(0, 400)}`,
      texto,
      // Un alta pendiente de un cliente que no publica no es una falla. El 03/12 fue lo primero que le llegó a Marcos.
      soloGrupo: tanda.every((h) => !h.grave && h.clave.startsWith("hoy:")),
    }).catch((e) => {
      console.warn("[salud-posteos] no se pudo avisar:", e instanceof Error ? e.message : e);
      return null;
    });
    // Solo se marca lo que de verdad salió: si el gateway falla, se reintenta en la próxima vuelta.
    if (r?.estado === "enviado") {
      await marcarAvisados(db, tanda.map((h) => h.clave));
      avisados += tanda.length;
    }
  }
  return avisados;
}

/** Lo roto que sigue roto hasta que alguien lo arregla. Un posteo que falló es otra cosa: se dice una vez. */
const SIGUE_ROTO: ReadonlySet<string> = new Set(["escenario_apagado", "conexion_caida", "conexion_por_vencer", "planilla_no_llega"]);
let ultima: { at: number; hallazgos: Hallazgo[] } | null = null;
let planillas: { dia: string; hallazgos: Hallazgo[] } = { dia: "", hallazgos: [] };

/** Lo grave que está roto ahora, con desde cuándo se viene avisando. Usa la última vuelta; si es vieja, revisa de nuevo. */
export async function loQueSigueRoto(db: Db): Promise<Array<{ cliente: string; que: string; desde: Date | null }>> {
  if (!ultima || Date.now() - ultima.at > 3 * 3600_000) {
    const r = await revisarPosteos(db);
    if (!r.ciego) ultima = { at: Date.now(), hallazgos: r.hallazgos };
  }
  const { calendarioPosteos, syncLogs } = await import("@paperclipai/db");
  const { and, gte, inArray, lte, sql } = await import("drizzle-orm");
  // Un destino sin escenario solo importa si hay algo programado: si no, sería el mismo renglón todos los días.
  const conPosteos = new Set((await db.selectDistinct({ id: calendarioPosteos.clientId }).from(calendarioPosteos)
    .where(and(gte(calendarioPosteos.fecha, new Date()), lte(calendarioPosteos.fecha, new Date(Date.now() + 10 * DIA))))).map((f) => f.id));
  const rotos = [
    ...[...(ultima?.hallazgos ?? []), ...planillas.hallazgos].filter((h) => h.grave && SIGUE_ROTO.has(h.tipo)),
    ...(await caidasDeLaCadena(db).catch(() => [])).filter((h) => h.grave && h.clientId && conPosteos.has(h.clientId)),
  ];
  if (!rotos.length) return [];
  const de = (h: Hallazgo) => marca(`${h.clave}:grave`);
  const desde = new Map((await db.select({ job: syncLogs.jobName, at: sql<string>`min(${syncLogs.createdAt})` }).from(syncLogs).where(inArray(syncLogs.jobName, rotos.map(de))).groupBy(syncLogs.jobName)).map((f) => [f.job, new Date(f.at)]));
  return rotos.map((h) => ({ cliente: h.cliente, que: h.que, desde: desde.get(de(h)) ?? null }));
}

let timer: ReturnType<typeof setInterval> | null = null;

/** Cada hora, de 8 a 22 (Buenos Aires). Era cada 3: un posteo que falla a las 13 se sabía a las 16. */
export function initSaludPosteos(db: Db): void {
  if (timer) return;
  const vuelta = async () => {
    const hora = Number(new Intl.DateTimeFormat("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: "America/Argentina/Buenos_Aires" }).format(new Date()));
    if (hora < 8 || hora > 22) return;
    const r = await revisarPosteos(db);
    if (r.ciego) return;
    ultima = { at: Date.now(), hallazgos: r.hallazgos };
    // Los scripts pasan las planillas a ClickUp entre las 10 y las 11: a las 12 lo que no llegó, no llegó.
    const { diaLocal } = await import("../avisos/politica.js");
    const dia = diaLocal(new Date());
    if (hora >= 12 && planillas.dia !== dia) {
      const { planillasQueNoLlegan } = await import("./planilla-no-llega.js");
      planillas = { dia, hallazgos: await planillasQueNoLlegan(db).catch((e) => { console.warn("[salud-posteos] planillas:", e instanceof Error ? e.message : e); return []; }) };
    }
    const avisados = await avisarPosteos(db, [...r.hallazgos, ...planillas.hallazgos]);
    console.log(`[salud-posteos] ${r.hallazgos.length} hallazgos (${r.hallazgos.filter((h) => h.grave).length} graves), ${avisados} avisados por WhatsApp`);
  };
  let corriendo = false;
  const correr = () => {
    if (corriendo) return;
    corriendo = true;
    void vuelta().catch((e) => console.warn("[salud-posteos] falló:", e instanceof Error ? e.message : e)).finally(() => { corriendo = false; });
  };
  setTimeout(correr, 12 * 60_000);
  timer = setInterval(correr, 3600_000);
}
