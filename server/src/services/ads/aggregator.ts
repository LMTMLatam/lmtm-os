// LMTM-OS: AdsAggregator
// The platform-agnostic sync orchestrator. Takes a connection + mapping,
// dispatches to the right AdsProvider, and persists the normalized
// results into the platform-agnostic DB tables.
//
// This is the function the scheduled routines call, the manual sync
// button calls, and the Dashboard Builder agent calls when a new client
// is provisioned.

import type { Db } from "@paperclipai/db";
import {
  adsAccountMappings,
  adsAdsets,
  adsCampaigns,
  adsConnections,
  adsCreatives,
  adsInsights,
  audienceDemographics,
  organicPostInsights,
  organicPosts,
  syncLogs,
} from "@paperclipai/db";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { getAdsProvider, isKnownAdsPlatform } from "./registry.js";
import { withFreshAccessToken } from "./token-refresh.js";
import { fetchMetaAudience } from "./providers/meta.js";
import type { AdsPlatform } from "./types.js";

export interface SyncJobResult {
  jobName: string;
  platform: AdsPlatform;
  connectionId: string;
  mappingId: string;
  status: "completed" | "partial" | "failed";
  recordsSynced: number;
  error?: string;
  startedAt: Date;
  completedAt: Date;
}

export interface SyncOptions {
  jobName: string;
  connectionId: string;
  mappingId: string;
  since: Date;
  until: Date;
}

async function logJobStart(
  db: Db,
  opts: { companyId: string; connectionId: string; clientId: string | null; platform: AdsPlatform; jobName: string },
): Promise<{ logId: string }> {
  const [row] = await db.insert(syncLogs).values({
    companyId: opts.companyId,
    connectionId: opts.connectionId,
    clientId: opts.clientId,
    platform: opts.platform,
    jobName: opts.jobName,
    status: "running",
  }).returning({ id: syncLogs.id });
  return { logId: row.id };
}

// Postgres acepta 65534 parametros de bind por sentencia. Con ~24 columnas,
// un insert de una sola tanda revienta pasadas las ~2.700 filas. El sync de
// Distrillantas (90 dias a nivel anuncio) viene fallando todas las noches
// desde el 21/09 con MAX_PARAMETERS_EXCEEDED.
//
// Y el agujero real no es la falla sino el orden: el delete y el insert no
// estaban en la misma transaccion, asi que cada falla borraba 90 dias y no
// reponia nada. El cliente veia sus 122 campanas listadas con todo en cero
// hasta el siguiente sync manual. Se perdieron julio y agosto enteros asi.
export const MAX_BIND_PARAMS = 65534;

/** Cuantas filas entran en un solo insert sin pasarse de parametros. */
export function filasPorTanda(columnas: number): number {
  return Math.max(1, Math.floor(MAX_BIND_PARAMS / Math.max(1, columnas)));
}

/**
 * Reemplaza las filas que matchean `where` por `rows`: todo dentro de una
 * transaccion, y el insert partido en tandas que respetan el limite de
 * parametros. Si algo falla, la tabla queda como estaba — nunca vacia.
 */
async function replaceRows(
  db: Db,
  table: any,
  where: any,
  rows: Array<Record<string, unknown>>,
  opts?: { ignoreConflicts?: boolean },
): Promise<void> {
  const tanda = filasPorTanda(Object.keys(rows[0] ?? {}).length);
  await db.transaction(async (tx: any) => {
    await tx.delete(table).where(where);
    for (let i = 0; i < rows.length; i += tanda) {
      const q = tx.insert(table).values(rows.slice(i, i + tanda));
      await (opts?.ignoreConflicts ? q.onConflictDoNothing() : q);
    }
  });
}

async function logJobEnd(
  db: Db,
  logId: string,
  status: "completed" | "failed" | "partial",
  recordsSynced: number,
  error?: string,
): Promise<void> {
  await db.update(syncLogs)
    .set({ status, completedAt: new Date(), recordsSynced, error: error ?? null })
    .where(eq(syncLogs.id, logId));
}

async function syncCampaigns(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  const provider = getAdsProvider(resolvePlatform(connection));
  const campaigns = await provider.syncCampaigns(connection, mapping, opts.since, opts.until);
  if (campaigns.length === 0) return 0;
  // Delete existing rows for this platform/adAccount, then insert fresh.
  // Simpler than per-row upsert in this Drizzle version, and OK for an
  // agency-scale dataset (40 clients * 100s of campaigns each).
  // NOTA: el scope es (platform, adAccountId) y NO connectionId — si una
  // conexión se borra/reemplaza, las filas viejas quedan con connection_id
  // NULL y un delete por conexión no las toca → el insert choca con la PK
  // (26 mappings fallando en silencio, 2026-07-08). La cuenta identifica
  // los datos, la conexión es solo el credencial que los trajo.
  await replaceRows(
    db,
    adsCampaigns,
    and(eq(adsCampaigns.platform, connection.platform), eq(adsCampaigns.adAccountId, mapping.adAccountId)),
    campaigns.map((c) => ({
      id: c.id,
      companyId: connection.companyId,
      clientId: mapping.clientId ?? null,
      connectionId: connection.id,
      platform: connection.platform,
      adAccountId: mapping.adAccountId,
      name: c.name,
      status: c.status,
      objective: c.objective ?? null,
      dailyBudget: c.dailyBudget?.toString() ?? null,
      lifetimeBudget: c.lifetimeBudget?.toString() ?? null,
      startTime: c.startTime ?? null,
      stopTime: c.stopTime ?? null,
      syncedAt: new Date(),
      raw: c.raw,
    })),
  );
  return campaigns.length;
}

async function syncAdsets(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  const provider = getAdsProvider(resolvePlatform(connection));
  const allAdsets = await provider.syncAdSets(connection, mapping, opts.since, opts.until);
  if (allAdsets.length === 0) return 0;
  // Apply the Make.com-style "included adsets" filter from the mapping.
  // Empty array = include all (default for backward compat).
  const includeSet = Array.isArray(mapping.includedAdsets) && mapping.includedAdsets.length > 0
    ? new Set(mapping.includedAdsets)
    : null;
  const adsets = includeSet
    ? allAdsets.filter((a) => includeSet.has(a.id))
    : allAdsets;
  if (adsets.length === 0) return 0;
  // If a filter is set, only delete the rows for the included adset IDs to
  // avoid wiping data the user is excluding on purpose.
  const alcance = includeSet
    ? and(
        eq(adsAdsets.platform, connection.platform),
        eq(adsAdsets.adAccountId, mapping.adAccountId),
        inArray(adsAdsets.id, Array.from(includeSet)),
      )
    : and(eq(adsAdsets.platform, connection.platform), eq(adsAdsets.adAccountId, mapping.adAccountId));
  await replaceRows(
    db,
    adsAdsets,
    alcance,
    adsets.map((a) => ({
      id: a.id,
      companyId: connection.companyId,
      clientId: mapping.clientId ?? null,
      connectionId: connection.id,
      platform: connection.platform,
      campaignId: a.campaignId,
      adAccountId: mapping.adAccountId,
      name: a.name,
      status: a.status,
      dailyBudget: a.dailyBudget?.toString() ?? null,
      lifetimeBudget: a.lifetimeBudget?.toString() ?? null,
      syncedAt: new Date(),
      raw: a.raw,
    })),
  );
  return adsets.length;
}

async function syncCreatives(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  const provider = getAdsProvider(resolvePlatform(connection));
  // Un id repetido en la tanda (en Google, el mismo anuncio en dos grupos) tumba el insert entero: RENO no
  // tuvo nunca un creativo (falla diaria desde el 21/11). Queda uno por id.
  const ads = [...new Map((await provider.syncAds(connection, mapping, opts.since, opts.until)).map((a) => [a.id, a])).values()];
  if (ads.length === 0) return 0;
  await replaceRows(
    db,
    adsCreatives,
    and(eq(adsCreatives.platform, connection.platform), eq(adsCreatives.adAccountId, mapping.adAccountId)),
    ads.map((a) => ({
      id: a.id,
      companyId: connection.companyId,
      clientId: mapping.clientId ?? null,
      connectionId: connection.id,
      platform: connection.platform,
      adsetId: a.adsetId ?? null,
      campaignId: a.campaignId ?? null,
      adAccountId: mapping.adAccountId,
      name: a.name,
      status: a.status,
      creativeId: a.creativeId ?? null,
      syncedAt: new Date(),
      raw: a.raw,
    })),
  );
  return ads.length;
}

async function syncInsights(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  const provider = getAdsProvider(resolvePlatform(connection));
  const allInsights = await provider.syncInsights(connection, mapping, opts.since, opts.until);
  if (allInsights.length === 0) return 0;
  // Apply the Make.com-style "included adsets" filter from the mapping.
  // Empty array = include all (default for backward compat).
  const includeSet = Array.isArray(mapping.includedAdsets) && mapping.includedAdsets.length > 0
    ? new Set(mapping.includedAdsets)
    : null;
  const insights = includeSet
    ? allInsights.filter((i) => i.adsetId != null && includeSet.has(i.adsetId))
    : allInsights;
  if (insights.length === 0) return 0;
  // Idempotent: delete the existing rows for this (platform, adAccount, date range)
  // then insert fresh. The unique index on ads_insights_uniq would reject duplicates
  // anyway, but deleting-then-inserting is faster than conflict resolution at scale.
  // Sin connectionId en el scope (ver nota en syncCampaigns).
  await replaceRows(
    db,
    adsInsights,
    and(
      eq(adsInsights.platform, connection.platform),
      eq(adsInsights.adAccountId, mapping.adAccountId),
      gte(adsInsights.date, opts.since.toISOString().slice(0, 10)),
      lte(adsInsights.date, opts.until.toISOString().slice(0, 10)),
    ),
    insights.map((i) => ({
      companyId: connection.companyId,
      clientId: mapping.clientId ?? null,
      connectionId: connection.id,
      platform: connection.platform,
      adAccountId: mapping.adAccountId,
      campaignId: i.campaignId ?? null,
      campaignName: i.campaignName ?? null,
      adsetId: i.adsetId ?? null,
      adId: i.adId ?? null,
      date: i.date.toISOString().slice(0, 10),
      impressions: i.impressions,
      clicks: i.clicks,
      spend: i.spend.toString(),
      reach: i.reach ?? 0,
      ctr: i.ctr?.toString() ?? null,
      cpc: i.cpc?.toString() ?? null,
      cpm: i.cpm?.toString() ?? null,
      leads: i.leads ?? 0,
      conversions: i.conversions ?? 0,
      conversionValue: i.conversionValue?.toString() ?? null,
      videoViews: i.videoViews ?? 0,
      raw: i.raw,
    })),
    { ignoreConflicts: true },
  ).catch((e: any) => {
    // Drizzle's PostgresError is at e.cause. Surface it loudly.
    const cause = e?.cause;
    const causeStr = cause
      ? `${cause.code ?? "?"} ${cause.severity ?? "?"} ${cause.message ?? cause}`
      : String(e);
    console.error("[syncInsights] insert failed (full cause):", causeStr);
    console.error("[syncInsights] first row:", JSON.stringify(insights[0] ?? {}).slice(0, 1000));
    // Build a new error with the cause message as the main message.
    const e2 = new Error(`DB: ${causeStr.slice(0, 1200)} | sample: ${JSON.stringify(insights[0] ?? {}).slice(0, 500)}`);
    throw e2;
  });
  return insights.length;
}

async function syncOrganic(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  if (!mapping.pageId) return 0;
  return guardarOrganico(db, connection, mapping, opts.since, opts.until);
}

/**
 * 27/11: el orgánico de un cliente sin cuenta de anuncios. El mapeo exige una cuenta, así que 20 páginas de clientes
 * activos que la agencia administra quedaban sin leer; la página va en clients.metadata.paginaMeta. El proveedor
 * de Meta solo usa pageId del mapeo.
 */
async function syncOrganicDePagina(db: Db, opts: { connectionId: string; clientId: string; pageId: string; since: Date; until: Date }): Promise<number> {
  const connection = await db.query.adsConnections.findFirst({ where: eq(adsConnections.id, opts.connectionId) });
  if (!connection) throw new Error(`ads connection ${opts.connectionId} not found`);
  const mapping = { pageId: opts.pageId, clientId: opts.clientId } as typeof adsAccountMappings.$inferSelect;
  return guardarOrganico(db, await withFreshAccessToken(db, connection), mapping, opts.since, opts.until);
}

async function guardarOrganico(
  db: Db, connection: typeof adsConnections.$inferSelect, mapping: typeof adsAccountMappings.$inferSelect, since: Date, until: Date,
): Promise<number> {
  const provider = getAdsProvider(resolvePlatform(connection));
  const posts = await provider.syncOrganicPosts(connection, mapping, since, until);
  if (posts.length === 0) return 0;
  await db.insert(organicPosts)
    .values(posts.map((p) => ({
      id: p.id,
      companyId: connection.companyId,
      clientId: mapping.clientId ?? null,
      connectionId: connection.id,
      platform: connection.platform,
      pageId: p.pageId,
      message: p.message ?? null,
      story: p.story ?? null,
      fullPicture: p.fullPicture ?? null,
      // ON CONFLICT DO NOTHING: the same page can be mapped to multiple
      // LMTM clients, and the post id (pageid_postid) is the natural
      // primary key — the first sync wins, subsequent syncs are no-ops.
      // The endpoint falls back to page-id based lookup anyway, so
      // missing-clientId rows are still discoverable.
      permalinkUrl: p.permalinkUrl ?? null,
      createdTime: p.createdTime ?? null,
      postType: p.postType ?? null,
      syncedAt: new Date(),
      raw: p.raw,
    })))
    .onConflictDoNothing({ target: organicPosts.id });
  // Engagement metrics arrive inline with each post (fetched via the post
  // object's own fields — Meta deprecated post-level /insights, which is why
  // the old per-post fetch never populated organic_post_insights). No extra
  // API calls, so every post gets its metrics, not just the last 20.
  const rows = posts.flatMap((post) =>
    (post.metrics ?? []).map((m) => ({
      companyId: connection.companyId,
      postId: post.id,
      metric: m.metric,
      value: m.value.toString(),
      syncedAt: new Date(),
    })),
  );
  for (const row of rows) {
    await db.insert(organicPostInsights)
      .values(row)
      .onConflictDoUpdate({
        target: [organicPostInsights.postId, organicPostInsights.metric],
        set: { value: row.value, syncedAt: new Date() },
      })
      .catch(() => { /* best-effort: one bad metric row must not fail the sync */ });
  }
  return posts.length;
}

async function loadConnectionAndMapping(
  db: Db,
  connectionId: string,
  mappingId: string,
): Promise<[typeof adsConnections.$inferSelect, typeof adsAccountMappings.$inferSelect]> {
  const connection = await db.query.adsConnections.findFirst({ where: eq(adsConnections.id, connectionId) });
  if (!connection) throw new Error(`ads connection ${connectionId} not found`);
  const mapping = await db.query.adsAccountMappings.findFirst({ where: eq(adsAccountMappings.id, mappingId) });
  if (!mapping) throw new Error(`ads account mapping ${mappingId} not found`);
  // Google access tokens expire in ~1h; refresh here so every sync path below
  // works with a live credential (no-op for Meta and friends).
  return [await withFreshAccessToken(db, connection), mapping];
}

// La plataforma sale de la CONEXIÓN. El placeholder anterior devolvía "meta"
// hardcodeado → toda conexión google/tiktok/linkedin sincronizaba contra la
// Graph API de Meta y fallaba en silencio (visto 23/7 con Google Ads).
function resolvePlatform(connection: { platform: string }): AdsPlatform {
  if (!isKnownAdsPlatform(connection.platform)) {
    throw new Error(`unknown ads platform on connection: ${connection.platform}`);
  }
  return connection.platform;
}

/**
 * Sync demographic breakdowns (age/gender/publisher_platform/device) into the
 * audience_demographics snapshot. Meta-only — other platforms are no-ops. The
 * snapshot is replaced per (client, connection) each run so stale keys don't
 * linger. Best-effort: never throws, so it can't break the daily sweep.
 */
async function syncAudience(db: Db, opts: SyncOptions): Promise<number> {
  const [connection, mapping] = await loadConnectionAndMapping(db, opts.connectionId, opts.mappingId);
  if (connection.platform !== "meta") return 0;
  // The snapshot is keyed by client and /audience filters by clientId, so an
  // unmapped account has nowhere to land — skip it (also avoids unbounded
  // NULL-client rows that the unique index can never dedupe: Postgres treats
  // NULLs as distinct).
  const clientId = mapping.clientId;
  if (!clientId) return 0;
  if (!mapping.pageId && !mapping.adAccountId) return 0;
  const rows = await fetchMetaAudience(connection, mapping, opts.since, opts.until);
  // Don't wipe a good snapshot on a transient fetch failure: fetchMetaAudience
  // swallows Graph errors and returns [], so an empty result is indistinguishable
  // from "Meta is down". Only replace when we actually have fresh data.
  if (rows.length === 0) return 0;
  // Replace this connection's snapshot for the client (scoped by connection so a
  // second ad account for the same client doesn't wipe the first one's rows).
  // En una transacción: si el insert falla, la pestaña Audiencia del cliente no
  // puede quedar vacía. Mismo motivo que replaceRows, pero acá el insert lleva
  // onConflictDoUpdate propio y las filas son decenas, no miles.
  const since = opts.since.toISOString().slice(0, 10);
  const until = opts.until.toISOString().slice(0, 10);
  await db.transaction(async (tx: any) => {
    await tx.delete(audienceDemographics).where(and(
      eq(audienceDemographics.clientId, clientId),
      eq(audienceDemographics.connectionId, connection.id),
    ));
    await tx.insert(audienceDemographics).values(rows.map((r) => ({
      companyId: connection.companyId,
      clientId,
      connectionId: connection.id,
      platform: connection.platform,
      adAccountId: mapping.adAccountId ?? null,
      dimension: r.dimension,
      dimKey: r.key,
      impressions: r.impressions,
      clicks: r.clicks,
      spend: r.spend.toFixed(2),
      leads: r.leads,
      reach: r.reach,
      periodSince: since,
      periodUntil: until,
      syncedAt: new Date(),
    }))).onConflictDoUpdate({
      target: [audienceDemographics.clientId, audienceDemographics.connectionId, audienceDemographics.dimension, audienceDemographics.dimKey],
      set: {
        impressions: sql`excluded.impressions`,
        clicks: sql`excluded.clicks`,
        spend: sql`excluded.spend`,
        leads: sql`excluded.leads`,
        reach: sql`excluded.reach`,
        periodSince: sql`excluded.period_since`,
        periodUntil: sql`excluded.period_until`,
        syncedAt: new Date(),
      },
    });
  });
  return rows.length;
}

export const adsAggregator = {
  syncCampaigns,
  syncAdsets,
  syncCreatives,
  syncInsights,
  syncOrganic,
  syncOrganicDePagina,
  syncAudience,
};
