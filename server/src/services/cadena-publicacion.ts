// LMTM-OS: verificador de la cadena de publicación, punta a punta.
//
// La regla que ya estaba escrita en el mapa de la agencia pero no implementada
// en ningún lado: **para dar algo por funcionando hay que medir el EFECTO, no
// el estado de la corrida**. Siete sistemas distintos reportan verde sin haber
// hecho nada — Apps Script termina COMPLETED sin escribir una fila, Make marca
// SUCCESS con el filtro cortando todo aguas abajo, y la etiqueta "mandado a
// make" la pone ClickUp ANTES de que Make haga nada.
//
// El caso testigo: MAERS, 28/8 al 5/9/26. Escenario activo, ejecuciones en
// SUCCESS, etiqueta puesta en todas las tareas, cero misses en la auditoría —
// y ocho días sin publicar. `publication-monitor.ts` no lo podía ver porque
// trata la etiqueta como prueba de publicación ("never flag it").
//
// Acá se miran solo señales que alguien tuvo que producir de verdad:
//   destino     → el cliente está en el datastore que lee el despachador
//   despacho    → "Last sent date", que lo escribe MAKE al despachar
//   red         → organic_posts, que es lo que la red devuelve al sync
//
// Se reporta EL PRIMER eslabón roto, no todos: si no hay destino, que la red
// esté muda es consecuencia, no un problema aparte. Un diagnóstico por cliente.

import type { Db } from "@paperclipai/db";
import { clients, despachos, organicPostInsights, organicPosts } from "@paperclipai/db";
import { eq, inArray, sql } from "drizzle-orm";
import { clienteReal } from "./intel-common.js";
import { makeConfigured, makeDestinos, makeListScenarios, matchScenario } from "./make.js";
import { getRedesCalendar } from "./clickup-sync.js";
import { avisarAlEquipo } from "./wa-embudo.js";

const DIA = 86_400_000;

/** Sin despacho en este tiempo, el caño está frío. Nueve días cubre a un
 *  cliente de una publicación semanal sin acusarlo por un feriado largo. */
export const DIAS_SIN_DESPACHO = 9;
/** Make dice que despachó pero la red no muestra nada. Es el patrón MAERS.
 *  Más corto que el anterior a propósito: acá ya sabemos que hubo intento. */
export const DIAS_DESPACHO_SIN_RED = 5;

/** Nuestro propio sync orgánico dejó de traer datos de ese cliente. Sin esto,
 *  un sync parado se lee como "Make publicó y la red no lo muestra" y manda al
 *  equipo a revisar el escenario equivocado. Medido el 10/9/26: los tres
 *  candidatos a red_muda (Ikigai 70d, TAMARINDO 29d, HANSHI 9d sin sync) eran
 *  todos esto. No ver no es lo mismo que no haber pasado. */
export const DIAS_SYNC_CONFIABLE = 3;

// NO hay un umbral de "días de calendario por delante", y es a propósito.
//
// Existió como `DIAS_CALENDARIO_MINIMO = 7`, declarado y documentado, sin que
// ninguna función lo leyera nunca: decidía cero. Auditado el 16/9/26 se vio que
// cablearlo habría sido peor que dejarlo muerto — las planillas Cronopost se
// cargan UNA VEZ POR MES, así que los últimos días de cada mes TODOS los
// clientes tienen menos de 7 días cargados. El aviso diario habría traído los
// 59 cada fin de mes y habría tapado lo accionable, que es el modo en que estas
// listas se mueren (ver el patrón "cementerio" en los paneles).
//
// La pregunta útil no es "cuántos días le quedan" sino "¿ya está cargada la
// planilla del mes que viene?", que es otra señal y se mide en otro lado.
// `sin_calendario` sigue cubriendo el caso terminal: cero posts por delante.

export type Eslabon =
  | "sin_destino"
  | "destino_sin_escenario"
  | "sin_calendario"
  | "contenido_incompleto"
  | "despachador_mudo"
  | "despacho_sin_registro"
  | "red_muda"
  | "sync_ciego";

export interface CadenaRota {
  clientId: string;
  cliente: string;
  eslabon: Eslabon;
  detalle: string;
  /** Días desde la última señal honesta de ese eslabón. null = nunca hubo. */
  diasSin: number | null;
  /** Publicaciones que SÍ vimos en su red en 7 días. Un «sin calendario» que publicó esta semana publica por otra
   *  vía: no es una falla (22/11: de 18 sin calendario, tres habían publicado 10, 10 y 4 veces). */
  publicoEnLaSemana?: number;
}

/** Un post con fecha en los próximos días que hoy no pasaría las compuertas del despachador. */
export interface PostPorPerder {
  clientId: string;
  cliente: string;
  id: string;
  nombre: string;
  /** ISO, como viene de ClickUp. */
  fecha: string;
  falta: string[];
}

/**
 * Hasta cuándo se mira hacia adelante para avisar post por post. Lo hacía a mano la rutina «Detector diario de posts
 * no disparados» de Nicolas: 34 M de tokens por semana y 7 cortes en 11 corridas para leer lo que este módulo ya
 * tiene leído (24/11). Más de una semana no: las planillas se cargan una vez por mes y saldría todo el mes.
 */
export const DIAS_POR_PERDER = 7;

/** Para parear nombres entre ClickUp/Make/DB, que difieren en mayúsculas,
 *  acentos y espacios ("MA Desarrollos" vs "ma desarrollos"). */
const norm = (s: string) => s.toLowerCase().normalize("NFD").replace(/[^a-z0-9]/g, "");

const dias = (d: Date | null): number | null =>
  d ? Math.floor((Date.now() - d.getTime()) / DIA) : null;

export interface EstadoCliente {
  /** null = el cliente no figura en el datastore de Make. */
  diasDesdeDespacho: number | null | undefined;
  tieneDestino: boolean;
  /** ¿Hay un escenario ACTIVO detrás de ese destino? Una fila en el datastore
   *  no es un caño: se puede cargar un webhook sin escenario, o con el
   *  escenario apagado, y el destino queda de papel. null = no se pudo leer la
   *  lista de escenarios, y entonces no se acusa. */
  destinoConEscenario: boolean | null;
  /** false = el cliente no tiene sync orgánico; no se puede juzgar su red. */
  tieneSyncOrganico: boolean;
  diasDesdeSync: number | null;
  diasDesdeUltimoPost: number | null;
  /** Posts con fecha de acá en adelante. null = no se pudo leer ClickUp, y en
   *  ese caso no se acusa: no ver no es lo mismo que no haber. */
  postsFuturos: number | null;
  /** De esos, cuántos pasarían las compuertas hoy (aprobado + copy + pieza). */
  postsFuturosListos: number | null;
}

/**
 * El diagnóstico de un cliente: devuelve EL PRIMER eslabón roto, o null si la
 * cadena está sana. El orden importa — si no hay destino, que la red esté muda
 * es consecuencia y reportar las dos cosas manda a buscar donde no es.
 */
export function diagnosticar(e: EstadoCliente): Eslabon | null {
  if (!e.tieneDestino) return "sin_destino";
  // Tener fila en el datastore NO es tener caño. Medido el 20/9/26: de los 15
  // clientes que figuraban sin_destino el 13/9, doce quedaron "arreglados"
  // cargándoles la fila y nada más — nueve sin escenario y tres con el
  // escenario apagado. Como el verificador solo miraba la fila, esos doce
  // pasaron a sin_calendario, o sea que un problema técnico se reclasificó solo
  // como trabajo pendiente del CM. Se exige que NUNCA haya despachado para no
  // acusar por un nombre de escenario que no matchea: si despachó alguna vez,
  // algo hay detrás.
  // Y un post visto en la red estos días es un hecho que gana: el cliente
  // publica (a mano o por otro escenario), así que "nadie publica" sería falso.
  const publicaEnLaRed = e.diasDesdeUltimoPost !== null && e.diasDesdeUltimoPost <= DIAS_DESPACHO_SIN_RED;
  if (e.tieneDestino && e.destinoConEscenario === false && (e.diasDesdeDespacho === null || e.diasDesdeDespacho === undefined) && !publicaEnLaRed) {
    return "destino_sin_escenario";
  }
  // El contenido va ANTES del despacho porque es su causa: un despachador mudo
  // con el calendario vacío no es un problema de Make, y mandar a revisar el
  // escenario es hacer perder la tarde. Medido el 11/9/26: COSA PROPIEDADES
  // tenía 11 posts programados y ninguno completo — todos se iban a descartar
  // en silencio, con la tarea igual etiquetada como enviada.
  if (e.postsFuturos !== null) {
    if (e.postsFuturos === 0) return "sin_calendario";
    if (e.postsFuturosListos === 0) return "contenido_incompleto";
  }
  const d = e.diasDesdeDespacho;
  // "Nunca despachó" NO es "dejó de despachar", y hasta el 16/9/26 se reportaban
  // como lo mismo: el título del aviso decía "Make no despacha hace días" para un
  // cliente del que no tenemos NINGUNA fecha. Eso es anunciar una ignorancia como
  // si fuera una medición — la misma falla que ya está arreglada un renglón más
  // abajo con sync_ciego. Un registro vacío puede ser un cliente recién dado de
  // alta o un caño que nunca se conectó: son dos acciones distintas, así que van
  // separados y sin inventarles una antigüedad.
  if (d === null || d === undefined) return "despacho_sin_registro";
  if (d > DIAS_SIN_DESPACHO) return "despachador_mudo";
  if (!e.tieneSyncOrganico) return null;
  // No ver no es lo mismo que no haber pasado: se chequea ANTES que la red.
  if (e.diasDesdeSync === null || e.diasDesdeSync > DIAS_SYNC_CONFIABLE) return "sync_ciego";
  if (e.diasDesdeUltimoPost !== null && e.diasDesdeUltimoPost > DIAS_DESPACHO_SIN_RED && e.diasDesdeUltimoPost > d) {
    return "red_muda";
  }
  return null;
}

/**
 * Recorre la cadena de cada cliente activo y devuelve el primer eslabón roto.
 *
 * `ciego: true` cuando no se pudo leer Make: sin esa lectura NO se puede decir
 * que un cliente no tiene destino, y reportar "todo bien" estando ciego es
 * exactamente el verde mentiroso que este módulo existe para matar.
 */
export async function revisarCadena(db: Db): Promise<{ rotas: CadenaRota[]; revisados: number; ciego: boolean; porPerder: PostPorPerder[] }> {
  if (!makeConfigured()) return { rotas: [], revisados: 0, ciego: true, porPerder: [] };

  let destinos: Awaited<ReturnType<typeof makeDestinos>>;
  try {
    destinos = await makeDestinos();
  } catch (e) {
    console.warn("[cadena] no se pudo leer el datastore de Make:", e instanceof Error ? e.message : e);
    return { rotas: [], revisados: 0, ciego: true, porPerder: [] };
  }
  if (destinos.length === 0) return { rotas: [], revisados: 0, ciego: true, porPerder: [] };

  const porCliente = new Map(destinos.map((d) => [norm(d.cliente), d]));

  // Los escenarios, para saber si detrás del destino hay un caño de verdad.
  // Si no se pueden leer queda null y el eslabón no se evalúa: no poder mirar
  // no habilita a acusar (es la misma regla que sync_ciego).
  let escenarios: Awaited<ReturnType<typeof makeListScenarios>> | null = null;
  try {
    escenarios = await makeListScenarios();
  } catch (e) {
    console.warn("[cadena] no se pudo listar los escenarios de Make:", e instanceof Error ? e.message : e);
  }

  const activos = await db
    .select({ id: clients.id, name: clients.name, metadata: clients.metadata })
    .from(clients)
    .where(clienteReal());

  // Los que despacha LMTM-OS: su último despacho está acá y su escenario de Make puede estar apagado.
  const { modoDe } = await import("./despacho.js");
  const propios = new Map((await db
    .select({ clientId: despachos.clientId, ultimo: sql<string>`max(${despachos.fecha})` })
    .from(despachos)
    .where(inArray(despachos.estado, ["publicado", "parcial", "enviado"]))
    .groupBy(despachos.clientId)).map((d) => [d.clientId, new Date(d.ultimo)]));

  // Última publicación REAL por cliente y cuándo corrió el sync que la trajo.
  // Las dos fechas juntas separan "la red no muestra nada" de "no estamos
  // mirando": sin el synced_at, un sync parado se lee como outage del cliente.
  const red = await db
    .select({
      clientId: organicPosts.clientId,
      ultimo: sql<string | null>`max(${organicPosts.createdTime})`,
      ultimoSync: sql<string | null>`max(${organicPosts.syncedAt})`,
      enLaSemana: sql<number>`(count(*) filter (where ${organicPosts.createdTime} > now() - interval '7 days'))::int`,
    })
    .from(organicPosts)
    .groupBy(organicPosts.clientId);
  // El synced_at del post solo avanza cuando entra uno nuevo (insert ON CONFLICT
  // DO NOTHING): un cliente que no publicó en 4 días salía "sync parado". La
  // última vez que de verdad leímos la página es cuando se reescribieron las
  // métricas de sus posts, que pasa en cada sync.
  const lecturas = await db
    .select({ clientId: organicPosts.clientId, at: sql<string | null>`max(${organicPostInsights.syncedAt})` })
    .from(organicPostInsights)
    .innerJoin(organicPosts, eq(organicPosts.id, organicPostInsights.postId))
    .groupBy(organicPosts.clientId);
  const leidaEl = new Map(lecturas.filter((l) => l.clientId && l.at).map((l) => [l.clientId!, new Date(l.at!)]));
  const ultimoEnRed = new Map<string, Date | null>();
  const ultimoSync = new Map<string, Date | null>();
  const publicoEnLaSemana = new Map<string, number>();
  for (const r of red) {
    if (!r.clientId) continue;
    publicoEnLaSemana.set(r.clientId, Number(r.enLaSemana ?? 0));
    ultimoEnRed.set(r.clientId, r.ultimo ? new Date(r.ultimo) : null);
    const insertado = r.ultimoSync ? new Date(r.ultimoSync) : null;
    const leida = leidaEl.get(r.clientId) ?? null;
    ultimoSync.set(r.clientId, leida && (!insertado || leida > insertado) ? leida : insertado);
  }

  const rotas: CadenaRota[] = [];
  const porPerder: PostPorPerder[] = [];
  for (const c of activos) {
    const destino = porCliente.get(norm(c.name));

    const propio = modoDe(c.metadata) === "directo";
    const dDespacho = (propio ? dias(propios.get(c.id) ?? null) : null) ?? (destino ? dias(destino.ultimoEnvio) : null);

    // Qué hay en Make detrás del destino. Se distingue "apagado" de "no existe"
    // porque son dos acciones distintas: encenderlo o crearlo.
    let conEscenario: boolean | null = null;
    let queEscenario: string | null = null;
    if (destino && escenarios && !propio) {
      const sc = matchScenario(c.name, escenarios);
      conEscenario = Boolean(sc?.isActive);
      queEscenario = sc
        ? (sc.isActive ? null : `el escenario "${sc.name}" está APAGADO`)
        : "no existe ningún escenario a su nombre";
    }
    const tieneSync = ultimoEnRed.has(c.id);
    const dSync = tieneSync ? dias(ultimoSync.get(c.id) ?? null) : null;
    const dRed = tieneSync ? dias(ultimoEnRed.get(c.id) ?? null) : null;

    // Lo que viene: sin esto solo se ve el pasado, y un cliente con el
    // calendario vacío o con los posts a medio cargar aparece sano hasta que
    // deja de publicar. Si ClickUp falla queda en null y NO se acusa.
    let futuros: number | null = null;
    let listos: number | null = null;
    let proximo: string | null = null;
    let falta: string[] = [];
    let incompletosPronto: PostPorPerder[] = [];
    try {
      const cal = await getRedesCalendar(db, c.id, Date.now(), Date.now() + 30 * DIA);
      if (cal) {
        futuros = cal.length;
        const ok = cal.filter((p) => p.readyToPublish);
        listos = ok.length;
        proximo = cal[0]?.date?.slice(0, 10) ?? null;
        falta = [...new Set(cal.flatMap((p) => p.missing))];
        incompletosPronto = postsPorPerder(cal, { clientId: c.id, cliente: c.name.trim() });
      }
    } catch (e) {
      console.warn(`[cadena] no se pudo leer el calendario de ${c.name}:`, e instanceof Error ? e.message : e);
    }

    const eslabon = diagnosticar({
      tieneDestino: Boolean(destino) || propio,
      destinoConEscenario: conEscenario,
      diasDesdeDespacho: dDespacho,
      tieneSyncOrganico: tieneSync,
      diasDesdeSync: dSync,
      diasDesdeUltimoPost: dRed,
      postsFuturos: futuros,
      postsFuturosListos: listos,
    });
    // Sin destino no publica nada, completo o no: sus posts a medio cargar son consecuencia, no un aviso aparte.
    if (eslabon !== "sin_destino" && eslabon !== "destino_sin_escenario") porPerder.push(...incompletosPronto);
    if (!eslabon) continue;
    // Si publica LMTM-OS, que Make no tenga despachos es lo esperado. Cuando falla, el despacho propio avisa en el momento.
    if (propio && (eslabon === "despacho_sin_registro" || eslabon === "despachador_mudo")) continue;

    const diasSin = eslabon === 'sin_destino' || eslabon === 'sin_calendario' || eslabon === 'contenido_incompleto' || eslabon === 'despacho_sin_registro' ? null
      : eslabon === 'despachador_mudo' ? dDespacho
      : eslabon === 'sync_ciego' ? dSync : dRed;
    rotas.push({
      clientId: c.id, cliente: c.name, eslabon, diasSin,
      detalle: DETALLE[eslabon]({ dDespacho, dSync, dRed, futuros, listos, proximo, falta, escenario: queEscenario }),
      ...(eslabon === "sin_calendario" ? { publicoEnLaSemana: publicoEnLaSemana.get(c.id) ?? 0 } : {}),
    });
  }

  porPerder.sort((a, b) => a.fecha.localeCompare(b.fecha));
  return { rotas, revisados: activos.length, ciego: false, porPerder };
}

/** Puro. Los posts del calendario con fecha en los próximos DIAS_POR_PERDER días que no están completos. */
export function postsPorPerder(
  cal: Array<{ id: string; name: string; date: string; readyToPublish: boolean; missing: string[] }>,
  c: { clientId: string; cliente: string },
  ahora = Date.now(),
): PostPorPerder[] {
  const hasta = ahora + DIAS_POR_PERDER * DIA;
  return cal
    .filter((p) => !p.readyToPublish && Date.parse(p.date) >= ahora && Date.parse(p.date) <= hasta)
    .map((p) => ({ ...c, id: p.id, nombre: p.name, fecha: p.date, falta: p.missing }));
}

interface Contexto {
  dDespacho: number | null; dSync: number | null; dRed: number | null;
  futuros?: number | null; listos?: number | null; proximo?: string | null; falta?: string[];
  /** Qué se encontró en Make para ese cliente: "el escenario X está apagado" o
   *  "no hay escenario". Sin esto el aviso no dice si hay que encender o crear. */
  escenario?: string | null;
}

/** El detalle dice QUÉ mirar, no solo que algo falla: cada eslabón se arregla
 *  en un lugar distinto y sin esto el equipo abre el escenario equivocado. */
const DETALLE: Record<Eslabon, (c: Contexto) => string> = {
  sin_destino: () =>
    "No está en el datastore de Make: el despachador no tiene a dónde mandarle los posts. Todo lo que se le programe se descarta en silencio.",
  destino_sin_escenario: (c) =>
    `Tiene el destino cargado en el datastore pero ${c.escenario ?? "no hay un escenario activo"} detrás, y nunca despachó un post. La fila sola no publica: el despachador manda el post a ese webhook y no lo recibe nadie. Hay que crear o encender el escenario del cliente en Make — cargarle la fila no alcanza.`,
  sin_calendario: (c) =>
    `No tiene ningún post con fecha de acá en adelante${c.dDespacho !== null ? ` (el último despacho fue hace ${c.dDespacho} días)` : ""}. No hay nada que publicar: se carga en la planilla del cliente, no en ClickUp — el script nocturno pisa lo que se edite acá.`,
  contenido_incompleto: (c) =>
    `Tiene ${c.futuros} posts programados y ninguno va a salir: les falta ${c.falta?.length ? c.falta.join(" / ") : "aprobación, copy o pieza"}. El primero es el ${c.proximo ?? "próximo"}. Al llegar la fecha el despachador los descarta en silencio y la tarea igual queda etiquetada como enviada — hay que completarlos ANTES, aprobar después no sirve.`,
  despachador_mudo: (c) =>
    `Make no despacha hace ${c.dDespacho} días y sí hay contenido listo por delante: el problema está en el caño, no en la carga.`,
  despacho_sin_registro: () =>
    "Tiene destino y contenido listo, pero Make no tiene registrado NINGÚN despacho para este cliente. Puede ser un alta reciente que todavía no llegó a su primera fecha, o un escenario que nunca se conectó: no lo sabemos, y por eso no se declara hace cuánto. Mirar la automatización de ClickUp de su lista de Redes y cuándo cae su próxima fecha.",
  sync_ciego: (c) =>
    `El sync orgánico de este cliente no trae datos hace ${c.dSync ?? "siempre"} días. No sabemos si publica o no — arreglar el sync antes de sacar conclusiones (suele ser el token o el permiso de la página).`,
  red_muda: (c) =>
    `Make despachó hace ${c.dDespacho} días y el sync está al día, pero en la red no aparece nada hace ${c.dRed}. Make dice que salió y no salió: revisar los adjuntos de la tarea y el escenario del cliente.`,
};

const TITULO: Record<Eslabon, string> = {
  sin_destino: "🚫 Sin destino en Make — lo que se les programe no va a ningún lado",
  destino_sin_escenario: "🪧 Destino de papel — la fila está cargada pero no hay escenario que publique",
  sin_calendario: "📭 Sin calendario cargado — se quedan sin publicar",
  contenido_incompleto: "⏳ Tienen calendario pero ningún post está completo",
  despachador_mudo: "🔇 Make no despacha hace días",
  despacho_sin_registro: "❔ Sin ningún despacho registrado — puede ser alta nueva o caño sin conectar",
  red_muda: "👻 Make dice que publicó y en la red no está",
  sync_ciego: "🙈 Sync orgánico parado — no estamos viendo si publican",
};

// ── Precondición: no producir hacia un caño roto ───────────────────────────
//
// Un colega no escribe posts todo el mes para un cliente cuyo canal de
// publicación no existe: arregla el caño primero. Hoy la flota le genera
// contenido a 15 clientes que no tienen destino en Make, y ese contenido se
// descarta en silencio. Esto se consulta ANTES de producir.

/** El listado de destinos cambia poco y la precondición se consulta una vez por
 *  cliente: sin este caché, generar para 59 clientes son 59 llamadas a Make. */
const CACHE_MS = 5 * 60_000;
let cacheDestinos: { at: number; valor: Awaited<ReturnType<typeof makeDestinos>> } | null = null;

async function destinosCacheados(): Promise<Awaited<ReturnType<typeof makeDestinos>>> {
  if (cacheDestinos && Date.now() - cacheDestinos.at < CACHE_MS) return cacheDestinos.valor;
  const valor = await makeDestinos();
  cacheDestinos = { at: Date.now(), valor };
  return valor;
}

export interface Precondicion {
  listo: boolean;
  motivo: string;
  /** null cuando la cadena está sana o cuando no se pudo verificar. */
  eslabon: Eslabon | null;
  /** true = no se pudo comprobar. Se deja producir: frenar la agencia entera
   *  porque Make no contesta sería peor que el problema que esto evita. */
  sinVerificar: boolean;
}

/**
 * ¿Tiene sentido producir contenido para este cliente?
 *
 * Solo mira el eslabón que hace inútil producir: si no hay destino, lo que se
 * genere se descarta. Que el despachador esté callado o que el sync esté ciego
 * NO frena la producción — son problemas a resolver, pero el contenido que se
 * genere mientras tanto sí va a salir cuando se destrabe.
 */
export async function puedeProducir(db: Db, clientId: string): Promise<Precondicion> {
  if (!makeConfigured()) {
    return { listo: true, motivo: "Make no está configurado: no se puede verificar, se deja producir.", eslabon: null, sinVerificar: true };
  }
  const [c] = await db.select({ name: clients.name, metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (!c) return { listo: false, motivo: "No existe ese cliente.", eslabon: null, sinVerificar: false };
  if ((await import("./despacho.js")).modoDe(c.metadata) === "directo") return { listo: true, motivo: "Lo publica LMTM-OS, sin Make.", eslabon: null, sinVerificar: false };

  let destinos: Awaited<ReturnType<typeof makeDestinos>>;
  try {
    destinos = await destinosCacheados();
  } catch (e) {
    console.warn("[cadena] precondición sin verificar:", e instanceof Error ? e.message : e);
    return { listo: true, motivo: "No se pudo leer Make: se deja producir.", eslabon: null, sinVerificar: true };
  }
  if (destinos.length === 0) {
    return { listo: true, motivo: "El datastore de Make vino vacío: se deja producir.", eslabon: null, sinVerificar: true };
  }

  const objetivo = norm(c.name);
  if (destinos.some((d) => norm(d.cliente) === objetivo)) {
    return { listo: true, motivo: "Tiene destino de publicación configurado.", eslabon: null, sinVerificar: false };
  }
  return {
    listo: false,
    eslabon: "sin_destino",
    sinVerificar: false,
    motivo: `${c.name} no tiene destino de publicación en Make: cualquier contenido que se le genere se va a descartar en silencio al llegar su fecha. Antes de producir hay que darlo de alta en el datastore de destinos (y crearle el escenario si no lo tiene).`,
  };
}

/** Orden de lectura del aviso: primero lo que miente (Make dice que publicó y no
 *  está), después lo que no estamos viendo, después los caños rotos y al final la
 *  carga. Es un Record y no un array a propósito: hasta el 16/9/26 era un array
 *  suelto con cuatro eslabones, y cuando se sumaron sin_calendario y
 *  contenido_incompleto nadie los agregó — el aviso diario los omitió en silencio.
 *  Un `as Eslabon[]` no avisa de lo que falta; un Record sin una clave no compila. */
const ORDEN_AVISO: Record<Eslabon, number> = {
  red_muda: 1,
  sync_ciego: 2,
  sin_destino: 3,
  destino_sin_escenario: 4,
  despachador_mudo: 5,
  despacho_sin_registro: 6,
  contenido_incompleto: 7,
  sin_calendario: 8,
};

/** «mar 25/11 10:00» en hora de Argentina (UTC−3, sin horario de verano). Puro. */
export function fechaDePost(iso: string): string {
  const d = new Date(Date.parse(iso) - 3 * 3_600_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${["dom", "lun", "mar", "mié", "jue", "vie", "sáb"][d.getUTCDay()]} ${p(d.getUTCDate())}/${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/**
 * Puro. Un post a las 04:00 en punto de Argentina no tiene horario: verificado el 09/11/2026 (SKYGARDEN, IKIGAI), el
 * script de la planilla deja esa hora fija cuando la celda «Horario» de la fila está vacía. Es un dato que falta, no
 * una hora elegida: el 24/11 eran 9 de los 19 posts por perderse.
 */
export const sinHorario = (iso: string) => / 04:00$/.test(fechaDePost(iso));

/**
 * Puro. El aviso diario de publicación, ordenado por lo que se pierde primero (24/11). Las partes son las del
 * mensaje que armaba el agente (skill lmtm-ejemplos-alertas): lo que se pierde si no se completa, con su fecha;
 * lo que está roto, por eslabón; y lo que parece roto y no lo está. null si no hay nada para decir.
 */
export function armarAvisoCadena(rotas: CadenaRota[], porPerder: PostPorPerder[]): string | null {
  // Publicó esta semana sin calendario cargado: publica por otra vía. Se dice, para que nadie salga a arreglarlo.
  const noEsFalla = rotas.filter((r) => r.eslabon === "sin_calendario" && (r.publicoEnLaSemana ?? 0) > 0);
  const rotasDeVerdad = rotas.filter((r) => !noEsFalla.includes(r));
  if (rotasDeVerdad.length === 0 && porPerder.length === 0) return null;

  const ordenados = [...porPerder].sort((a, b) => a.fecha.localeCompare(b.fecha));
  const n = (c: number, uno: string, varios: string) => `${c} ${c === 1 ? uno : varios}`;
  // El resumen de las 9:00 muestra solo los primeros 140 caracteres de cada aviso: lo que importa va en el título.
  const titulo = [
    ordenados.length > 0 ? `${n(ordenados.length, "post se pierde", "posts se pierden")} en ${DIAS_POR_PERDER} días si no se completan (el primero, ${fechaDePost(ordenados[0].fecha)}: ${ordenados[0].cliente})` : "",
    rotasDeVerdad.length > 0 ? `${n(rotasDeVerdad.length, "cliente", "clientes")} con la cadena rota` : "",
  ].filter(Boolean).join(" · ");
  const lineas: string[] = [`*${titulo}*`, ""];
  if (ordenados.length > 0) {
    lineas.push(`*⏳ Se pierden si no se completan antes (próximos ${DIAS_POR_PERDER} días)*`);
    for (const p of ordenados.slice(0, 20)) {
      lineas.push(`• ${fechaDePost(p.fecha)} · ${p.cliente} — «${Array.from(p.nombre).slice(0, 70).join("")}»: falta ${[...p.falta, ...(sinHorario(p.fecha) ? ["horario"] : [])].join(" / ") || "completar"}`);
    }
    if (ordenados.length > 20) lineas.push(`• …y ${ordenados.length - 20} más`);
    if (ordenados.some((p) => sinHorario(p.fecha))) lineas.push("_Los de las 04:00 no tienen horario: la celda «Horario» de la planilla está vacía y el post queda a esa hora fija._");
    lineas.push("_Al llegar la fecha el despachador los descarta en silencio: hay que completarlos ANTES, aprobar después no sirve._", "");
  }
  const orden = (Object.keys(ORDEN_AVISO) as Eslabon[]).sort((a, b) => ORDEN_AVISO[a] - ORDEN_AVISO[b]);
  for (const eslabon of orden) {
    const grupo = rotasDeVerdad.filter((r) => r.eslabon === eslabon);
    if (grupo.length === 0) continue;
    lineas.push(`*${TITULO[eslabon]}*`);
    for (const r of grupo.slice(0, 15)) lineas.push(`• ${r.cliente}${r.diasSin !== null ? ` — ${r.diasSin}d` : ""}`);
    if (grupo.length > 15) lineas.push(`• …y ${grupo.length - 15} más`);
    lineas.push("");
  }
  if (noEsFalla.length > 0) {
    lineas.push("*✅ No es falla: sin calendario cargado, pero publican por otra vía*");
    for (const r of noEsFalla.slice(0, 15)) lineas.push(`• ${r.cliente} — ${r.publicoEnLaSemana} ${r.publicoEnLaSemana === 1 ? "publicación" : "publicaciones"} en 7 días`);
    lineas.push("");
  }
  lineas.push("_Medido sobre efecto real (calendario de ClickUp, datastore de Make y posts en la red), no sobre etiquetas._");
  return lineas.join("\n");
}

/** Firma corta de un conjunto, para que el aviso se repita cuando cambia lo que dice y no antes. */
const firma = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return (h >>> 0).toString(36); };

/** Aviso diario. Corre a las 8:30 con el motor de decisiones, para entrar fresco al resumen de las 9:00. */
export async function avisarCadenaRota(db: Db): Promise<{ rotas: number; porPerder: number; entregado: boolean }> {
  const { rotas, ciego, porPerder } = await revisarCadena(db);
  if (ciego) {
    console.warn("[cadena] ciego (Make no respondió) — no se reporta nada para no decir que está todo bien");
    return { rotas: 0, porPerder: 0, entregado: false };
  }
  const texto = armarAvisoCadena(rotas, porPerder);
  if (!texto) return { rotas: rotas.length, porPerder: 0, entregado: false };

  // Nivel 4: una cadena de publicacion rota significa que el cliente no esta
  // recibiendo lo que paga. Interrumpe, con tope.
  const r = await avisarAlEquipo(db, {
    origen: "cadena-publicacion",
    nivel: 4,
    clave: `cadena-rota:${rotas.map((x) => x.cliente ?? "?").sort().join(",")}:${firma(porPerder.map((p) => p.id).sort().join(","))}`,
    texto,
  });
  return { rotas: rotas.length, porPerder: porPerder.length, entregado: r.estado === "enviado" };
}
