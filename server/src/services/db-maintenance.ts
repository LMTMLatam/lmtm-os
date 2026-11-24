// LMTM-OS: DB retention sweeper.
//
// agent_wakeup_requests is an operational queue: the heartbeat scheduler logs
// every wake decision, including ~15k/day of "skipped" no-ops. Nothing prunes
// it, so it became the single largest table (241k rows / 132MB, 26% of the DB,
// 2026-07-11 review). Dedup lookups only ever read live statuses
// (queued/claimed/deferred_issue_execution — see heartbeat.ts), so terminal
// rows are pure telemetry with a short useful life.
import type { Db } from "@paperclipai/db";
import { agentWakeupRequests, heartbeatRuns } from "@paperclipai/db";
import { and, inArray, lt, notExists, sql } from "drizzle-orm";

const DAY = 86_400_000;
// Scheduler no-ops: nothing ever reads them back; keep a week for debugging.
const NOISE_STATUSES = ["skipped", "coalesced"];
const NOISE_RETENTION_MS = 7 * DAY;
// Real executions that ended: keep a month for postmortems.
const TERMINAL_STATUSES = ["completed", "failed", "timed_out", "cancelled"];
const TERMINAL_RETENTION_MS = 30 * DAY;

export async function runWakeupRetention(db: Db): Promise<{ noise: number; terminal: number }> {
  const sweep = async (statuses: string[], cutoff: Date): Promise<number> => {
    const where = and(
      inArray(agentWakeupRequests.status, statuses),
      lt(agentWakeupRequests.createdAt, cutoff),
      // heartbeat_runs.wakeup_request_id references this table without
      // ON DELETE — rows that became a run must outlive the run history.
      notExists(
        db.select({ one: sql`1` }).from(heartbeatRuns)
          .where(sql`${heartbeatRuns.wakeupRequestId} = ${agentWakeupRequests.id}`),
      ),
    );
    const [c] = await db.select({ n: sql<number>`count(*)::int` }).from(agentWakeupRequests).where(where);
    if (c?.n) await db.delete(agentWakeupRequests).where(where);
    return c?.n ?? 0;
  };
  const noise = await sweep(NOISE_STATUSES, new Date(Date.now() - NOISE_RETENTION_MS));
  const terminal = await sweep(TERMINAL_STATUSES, new Date(Date.now() - TERMINAL_RETENTION_MS));
  return { noise, terminal };
}

/**
 * Historial de corridas (auditoría 20/11): heartbeat_runs pesaba 282 MB y sus eventos 185 MB, sin borrado nunca. Los
 * eventos de más de 30 días no los referencia nadie: se borran. Las corridas no se borran (cost_events, finance_events,
 * activity_log y agent_task_sessions las referencian sin cascada, y el historial de costos se queda): a las de más de 90
 * días se les vacía la salida guardada, que es lo que pesa. De a tandas, para no trabar la base.
 */
const TANDA_HISTORIAL = 5_000;
export async function runRunHistoryRetention(db: Db): Promise<{ eventos: number; salidas: number }> {
  const filas = (r: unknown) => (Array.isArray(r) ? r : ((r as { rows?: unknown[] }).rows ?? [])).length;
  const eventos = await db.execute(sql`delete from heartbeat_run_events where id in (
      select id from heartbeat_run_events where created_at < now() - interval '30 days' limit ${TANDA_HISTORIAL}) returning id`);
  const salidas = await db.execute(sql`update heartbeat_runs set stdout_excerpt = null, stderr_excerpt = null where id in (
      select id from heartbeat_runs where created_at < now() - interval '90 days'
        and (stdout_excerpt is not null or stderr_excerpt is not null) limit ${TANDA_HISTORIAL}) returning id`);
  return { eventos: filas(eventos), salidas: filas(salidas) };
}

let timer: ReturnType<typeof setInterval> | null = null;
export function initDbMaintenance(db: Db): void {
  if (timer) return;
  const tick = async () => {
    // El intervalo es diario pero el primer tick va a los 25 min de cada arranque:
    // sin esto, cada deploy repetía todos los avisos de abajo.
    const { tocaHoy } = await import("./una-vez-por-dia.js");
    if (!(await tocaHoy(db, "monitor:db-maintenance"))) return;
    await runWakeupRetention(db)
      .then((r) => {
        if (r.noise || r.terminal) console.log(`[db-maintenance] wakeups purgados: ${r.noise} noise (>7d), ${r.terminal} terminal (>30d)`);
      })
      .catch((e) => console.warn("[db-maintenance] wakeup retention failed:", e));
    await runRunHistoryRetention(db)
      .then((r) => {
        if (r.eventos || r.salidas) console.log(`[db-maintenance] historial de corridas: ${r.eventos} eventos (>30d) borrados, ${r.salidas} salidas (>90d) vaciadas`);
      })
      .catch((e) => console.warn("[db-maintenance] historial de corridas failed:", e));
    // Lo bloqueado tampoco se acumula sin fecha: lo que espera a una persona
    // sube a la cola humana, lo que nadie tocó en 21 días se cierra.
    await import("./cola-humana.js")
      .then(({ barrerColaHumana }) => barrerColaHumana(db))
      .then((r) => {
        if (r.escalados || r.vencidos) {
          console.log(`[db-maintenance] bloqueados: ${r.escalados} escalados a la cola humana, ${r.vencidos} vencidos`);
        }
      })
      .catch((e) => console.warn("[db-maintenance] barrido de bloqueados failed:", e));
    // La cadena de publicación medida por EFECTO y no por estado: quién no
    // tiene destino en Make, a quién dejó de despachar, y de quién no estamos
    // viendo la red. Es lo único que habría cazado los 8 días de MAERS.
    await import("./cadena-publicacion.js")
      .then(({ avisarCadenaRota }) => avisarCadenaRota(db))
      .then((r) => {
        if (r.rotas || r.porPerder) console.log(`[db-maintenance] cadena de publicación: ${r.rotas} eslabones rotos, ${r.porPerder} posts por perderse en 7 días${r.entregado ? " (avisados)" : ""}`);
      })
      .catch((e) => console.warn("[db-maintenance] verificador de cadena failed:", e));
    // Publicaciones que salieron dos veces en la misma red. Las corridas de
    // Make figuran en verde igual, así que si no se mira acá se entera el
    // cliente antes que nosotros (MAERS, 26/8/26).
    await import("./publicaciones-duplicadas.js")
      .then(({ avisarDuplicados }) => avisarDuplicados(db))
      .then((r) => {
        if (r.encontrados) console.log(`[db-maintenance] publicaciones duplicadas: ${r.encontrados} detectadas, ${r.avisados} avisadas`);
      })
      .catch((e) => console.warn("[db-maintenance] detector de duplicados failed:", e));
    // El detector de arriba compara posts sincronizados de Meta, y 34 de los 59
    // clientes activos no tienen la página mapeada: para ellos es ciego. Las
    // corridas de Make están para todos, así que este segundo detector es el
    // que cubre la cartera entera (Ikigai, 30/8/26).
    await import("./make-disparos.js")
      .then(({ avisarDisparosRepetidos }) => avisarDisparosRepetidos(db))
      .then((r) => {
        if (r.rafagas || r.solapes) {
          console.log(`[db-maintenance] disparos de Make: ${r.rafagas} ráfagas, ${r.solapes} solapes${r.avisado ? " (avisado)" : ""}`);
        }
      })
      .catch((e) => console.warn("[db-maintenance] detector de disparos de Make failed:", e));
    // Los números de pauta, recalculados desde lo que dijo Meta. Es el chequeo
    // que encontró los leads inflados 43%: si algo vuelve a escribir con otra
    // fórmula, se sabe al día siguiente.
    await import("../metricas/consistencia.js")
      .then(({ avisarSiNoCierra }) => avisarSiNoCierra(db))
      .then((r) => {
        if (r.leadsMal || r.conversionesMal || r.huerfanas) {
          console.log(`[db-maintenance] consistencia: ${r.leadsMal} leads, ${r.conversionesMal} ventas, ${r.huerfanas} huérfanas de ${r.filas}${r.avisado ? " (avisado)" : ""}`);
        }
      })
      .catch((e) => console.warn("[db-maintenance] chequeo de consistencia failed:", e));
    // Lo escrito para un cliente que nombra a otro: la red de abajo después de
    // cerrar las tres fugas que llevaron una inmobiliaria a Distrillantas.
    await import("../ingest/contaminacion.js")
      .then(({ avisarContaminacion }) => avisarContaminacion(db))
      .then((r) => {
        if (r.hallazgos) console.log(`[db-maintenance] contaminación entre clientes: ${r.hallazgos} casos en 24 h${r.avisado ? " (al resumen)" : ""}`);
      })
      .catch((e) => console.warn("[db-maintenance] escaneo de contaminación failed:", e));
  };
  setTimeout(() => { void tick(); }, 25 * 60 * 1000); // 25 min after boot (off-peak vs other init ticks)
  timer = setInterval(() => { void tick(); }, 24 * 3600 * 1000); // daily
  console.log("[db-maintenance] scheduled daily wakeup retention");
}
