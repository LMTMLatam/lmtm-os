// LMTM-OS: automatic daily ads sync.
//
// Until now ad data only refreshed when someone hit "Sincronizar" by hand, so
// dashboards for less-active clients froze for months. This service walks every
// ad-account mapping once a day and pulls campaigns + insights, sequentially and
// gently (small delay between accounts) to stay under Meta's rate limits on the
// 512MB box. Mirrors the defensive scheduler pattern in agency-ops.

import type { Db } from "@paperclipai/db";
import { adsAccountMappings, adsConnections, clients, syncLogs } from "@paperclipai/db";
import { and, eq, gte, sql } from "drizzle-orm";
import { adsAggregator } from "./ads/aggregator.js";

const DAY = 24 * 60 * 60 * 1000;
/** Errores que significan "el token murió, hace falta re-autorizar a mano". */
const AUTH_DEAD_RE = /\b401\b|UNAUTHENTICATED|invalid_grant|OAuth ?2? access token|access token.*(expired|revoked)|Session has expired/i;

export interface AutoSyncResult {
  mappings: number;
  ok: number;
  failed: number;
  records: number;
  errors: Array<{ mappingId: string; error: string }>;
}

/**
 * La causa primero: drizzle envuelve el error de Postgres en «Failed query: <SQL de 13.000 caracteres>», y con el
 * recorte a 300 la causa no llegaba nunca al registro (RENO, creativos, 21/11 → 28/11).
 */
export function mensajeDe(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  const causa = (e as { cause?: unknown } | null)?.cause;
  return causa instanceof Error ? `${causa.message} | ${msg}` : msg;
}

/** Cuenta (o «pagina:<id>») de un cliente en el registro del sync: lo que ya se trajo hoy no se vuelve a pedir. */
export const claveSync = (clientId: string | null, cuenta: string | null) => `${clientId}|${cuenta}`;

/**
 * Sync campaigns + insights for every mapping over the last `sinceDays`.
 * `saltear`: claves (claveSync) que ya están hechas hoy; el ciclo diario retoma sin repetirlas.
 */
export async function runAllAdsSync(db: Db, opts?: { sinceDays?: number; saltear?: Set<string> }): Promise<AutoSyncResult> {
  const sinceDays = opts?.sinceDays ?? 90;
  const until = new Date();
  const since = new Date(Date.now() - sinceDays * DAY);
  const mappings = await db.select().from(adsAccountMappings);

  let ok = 0;
  let failed = 0;
  let records = 0;
  const errors: Array<{ mappingId: string; error: string }> = [];

  for (const m of mappings) {
    // Skip orphaned mappings (connection deleted/replaced → connection_id NULL).
    if (!m.connectionId) continue;
    if (opts?.saltear?.has(claveSync(m.clientId, m.adAccountId))) continue;
    const base = { connectionId: m.connectionId, mappingId: m.id, since, until };
    let mRecords = 0;
    let mErr: string | null = null;
    // Las partes best-effort (creativos, audiencia, orgánico) no voltean el
    // sync, y por eso fallaban sin dejar rastro: solo un console.warn que nadie
    // lee. Ahora quedan en la metadata del log; la salud de fuentes las lee.
    const partesFallidas: Record<string, string> = {};
    const anotar = (parte: string, e: unknown) => {
      const msg = mensajeDe(e);
      partesFallidas[parte] = msg.slice(0, 300);
      console.warn(`[ads-autosync] ${parte} ${m.id} failed: ${msg}`);
    };
    try {
      mRecords += await adsAggregator.syncCampaigns(db, { ...base, jobName: "campaigns" });
      // Conjuntos (nombre, estado y presupuesto de cada ad set). Tampoco estaban
      // en el ciclo diario: el 06/10, 79 conjuntos con gasto no tenían fila
      // ("el conjunto sin nombre (1202…)" en Hoy) y el resto tenía estado y
      // presupuesto de mediados de agosto, que es lo que leen el motor de
      // decisiones, el evaluador y el media buyer. Best-effort, como creativos.
      try {
        mRecords += await adsAggregator.syncAdsets(db, { ...base, jobName: "adsets" });
      } catch (e) {
        anotar("conjuntos", e);
      }
      // Creativos (nombre + miniatura de cada anuncio). Faltaba en el ciclo
      // diario: solo se refrescaban con el botón manual, así que 19 cuentas
      // tenían creativos congelados desde junio/julio mientras los insights
      // seguían frescos — el reporte del cliente mostraba "Anuncio" sin imagen
      // para los anuncios nuevos (11/8). Best-effort: no puede voltear el sync.
      try {
        mRecords += await adsAggregator.syncCreatives(db, { ...base, jobName: "creatives" });
      } catch (e) {
        anotar("creativos", e);
      }
      mRecords += await adsAggregator.syncInsights(db, { ...base, jobName: "insights" });
      // Demographics snapshot (age/gender/platform/device) — Meta-only, two
      // light account-level Graph calls. Best-effort: it never throws, so a
      // breakdown permission gap can't fail the mapping's core sync.
      try {
        mRecords += await adsAggregator.syncAudience(db, { ...base, jobName: "audience" });
      } catch (e) {
        anotar("audiencia", e);
      }
      // Organic posts (FB + IG) with inline engagement. Best-effort: mappings
      // without a pageId (or pages without access) must not fail the ad sync.
      try {
        mRecords += await adsAggregator.syncOrganic(db, { ...base, jobName: "organic" });
      } catch (e) {
        anotar("organico", e);
      }
      ok++;
    } catch (e) {
      failed++;
      mErr = mensajeDe(e);
      errors.push({ mappingId: m.id, error: mErr.slice(0, 300) });
      console.warn(`[ads-autosync] mapping ${m.id} failed: ${mErr}`);
    }
    records += mRecords;
    // Persist a per-account sync status so the niche panel can tell "sin pauta
    // real" (sync ok, 0 spend) apart from "cuenta con error de sync / sin acceso
    // del token" (sync failed) — otherwise a failed account looks identical to
    // one that simply didn't spend, and shows a silent false "sin pauta activa".
    try {
      await db.insert(syncLogs).values({
        companyId: m.companyId,
        clientId: m.clientId,
        connectionId: m.connectionId,
        platform: m.platform,
        jobName: "ads-autosync",
        status: mErr ? "failed" : "completed",
        completedAt: new Date(),
        recordsSynced: mRecords,
        error: mErr ? mErr.slice(0, 500) : null,
        metadata: {
          adAccountId: m.adAccountId,
          ...(Object.keys(partesFallidas).length > 0 ? { partesFallidas } : {}),
        },
      });
    } catch (e) {
      console.warn(`[ads-autosync] sync-log write for ${m.id} failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    // Token muerto = la conexión queda marcada, no solo el log. Google Ads
    // estuvo 12 días sin sincronizar con status 'active' y last_error vacío
    // porque nadie escribía el estado: en el panel se veía sana (11/8). Meta ya
    // hace esto en su health-check; acá faltaba para el resto.
    if (mErr && AUTH_DEAD_RE.test(mErr)) {
      try {
        await db.update(adsConnections)
          .set({ status: "error", lastError: mErr.slice(0, 500), lastCheckAt: new Date() })
          .where(eq(adsConnections.id, m.connectionId));
      } catch { /* marcar es best-effort */ }
    }
    // Be gentle with Meta's rate limits between accounts.
    await new Promise((r) => setTimeout(r, 1500));
  }

  // NOTE: the old syncPagePosts sweep (meta-sync.ts) was removed from this
  // path: it wrote to meta_page_posts / meta_post_insights, tables that don't
  // exist in prod — every page WITH posts errored, and the ~600 per-post
  // insight calls burned Meta's app rate-limit budget for nothing. Organic now
  // syncs per mapping above via adsAggregator.syncOrganic (organic_posts +
  // organic_post_insights, the tables the dashboard actually reads).

  // 27/11: clientes sin cuenta de anuncios con su página en metadata.paginaMeta (el mapeo exige cuenta). Solo orgánico,
  // por la conexión de Meta activa; si la página ya está en un mapeo, la trae ese.
  // La más vieja: con una sola conexión da igual, con dos no cambia de un día a otro.
  const [meta] = await db.select({ id: adsConnections.id, companyId: adsConnections.companyId }).from(adsConnections)
    .where(sql`${adsConnections.platform} = 'meta' and ${adsConnections.status} = 'active'`).orderBy(adsConnections.createdAt).limit(1);
  if (meta) {
    const mapeadas = new Set(mappings.map((m) => m.pageId).filter(Boolean));
    const sueltas = await db.select({ id: clients.id, pagina: sql<string>`${clients.metadata}->>'paginaMeta'` }).from(clients)
      .where(sql`${clients.status} = 'active' and ${clients.metadata}->>'paginaMeta' is not null`);
    for (const c of sueltas.filter((s) => !mapeadas.has(s.pagina) && !opts?.saltear?.has(claveSync(s.id, `pagina:${s.pagina}`)))) {
      let n = 0;
      let err: string | null = null;
      try {
        n = await adsAggregator.syncOrganicDePagina(db, { connectionId: meta.id, clientId: c.id, pageId: c.pagina, since, until });
        records += n;
      } catch (e) {
        err = (e instanceof Error ? e.message : String(e)).slice(0, 300);
        console.warn(`[ads-autosync] orgánico de la página ${c.pagina} falló: ${err}`);
      }
      // Como los mapeos: la falla queda donde la lee la salud de fuentes (cuenta «pagina:<id>», parte «organico»).
      try {
        await db.insert(syncLogs).values({
          companyId: meta.companyId, clientId: c.id, connectionId: meta.id, platform: "meta", jobName: "ads-autosync",
          status: "completed", completedAt: new Date(), recordsSynced: n, error: null,
          metadata: { adAccountId: `pagina:${c.pagina}`, ...(err ? { partesFallidas: { organico: err } } : {}) },
        });
      } catch (e) {
        console.warn(`[ads-autosync] sync-log de la página ${c.pagina} falló: ${e instanceof Error ? e.message : String(e)}`);
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
  }

  console.log(`[ads-autosync] done: ${ok} ok, ${failed} failed, ${records} records across ${mappings.length} mappings`);
  return { mappings: mappings.length, ok, failed, records, errors };
}

let syncTimer: ReturnType<typeof setInterval> | null = null;
let lastSyncDay = "";

/** Se anota solo cuando el ciclo del día terminó entero. */
const FIN = "ads-autosync:fin";

/**
 * El día del último ciclo COMPLETO, leído del registro y no de la memoria: con la
 * memoria, cada deploy volvía a correr el sync completo (el 06/10 fueron ~12
 * syncs de todas las cuentas en un día, contra los límites de Meta y Google).
 * Antes valía la primera cuenta anotada: el 28/11 un deploy cortó el ciclo en la
 * 9ª de 59, el día quedó «hecho» y 30 cuentas de Meta y las páginas sueltas no se leyeron.
 */
async function ultimoDiaDeSync(db: Db): Promise<string> {
  const [r] = await db
    .select({ at: sql<string | null>`max(${syncLogs.completedAt})` })
    .from(syncLogs)
    .where(eq(syncLogs.jobName, FIN))
    .catch(() => [{ at: null }]);
  return r?.at ? new Date(r.at).toISOString().slice(0, 10) : "";
}

/** Lo que el sync ya anotó desde las 00:00 UTC de `day`: al retomar un ciclo cortado, no se repite. */
async function hechasDelDia(db: Db, day: string): Promise<Set<string>> {
  const filas = await db
    .select({ cliente: syncLogs.clientId, cuenta: sql<string | null>`${syncLogs.metadata}->>'adAccountId'` })
    .from(syncLogs)
    .where(and(eq(syncLogs.jobName, "ads-autosync"), gte(syncLogs.completedAt, new Date(`${day}T00:00:00Z`))));
  return new Set(filas.map((f) => claveSync(f.cliente, f.cuenta)));
}

export function initAdsAutoSync(db: Db): void {
  if (syncTimer) return;
  const tick = async () => {
    const day = new Date().toISOString().slice(0, 10);
    if (!lastSyncDay) lastSyncDay = await ultimoDiaDeSync(db);
    if (day === lastSyncDay) return; // once per day
    lastSyncDay = day;
    try {
      const saltear = await hechasDelDia(db, day);
      if (saltear.size > 0) console.log(`[ads-autosync] retomando el ciclo de hoy: ${saltear.size} ya hechas`);
      const r = await runAllAdsSync(db, { saltear });
      await db.insert(syncLogs).values({
        platform: "lmtm", jobName: FIN, status: "completed", completedAt: new Date(), recordsSynced: r.records,
        metadata: { cuentas: r.mappings, ok: r.ok, fallidas: r.failed, yaHechas: saltear.size },
      });
    } catch (e) {
      console.warn("[ads-autosync] run failed:", e);
    }
  };
  // First run 6 min after boot (let the server settle), then check every 3h
  // and fire at most once per calendar day.
  setTimeout(() => { void tick(); }, 6 * 60 * 1000);
  syncTimer = setInterval(() => { void tick(); }, 3 * 3600 * 1000);
  console.log("[ads-autosync] scheduled daily ads sync");
}
