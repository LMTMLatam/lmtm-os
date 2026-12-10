// LMTM-OS: platform-agnostic ads routes.
// Replaces routes/meta.ts and routes/meta-sync.ts gradually. Endpoints
// dispatch to the right AdsProvider based on the connection.platform
// column, not on hardcoded "meta" in the path.
//
// NOTE: the URL prefix is "/integrations" (NOT "/ads"). Browser ad blockers
// block any URL containing the "ads" path segment, which silently broke these
// XHR calls in the panel. Keep these paths free of "ads"/"adset" tokens.
//
//   GET    /api/integrations/connections
//   GET    /api/integrations/connections/:id
//   POST   /api/integrations/connections     (manual token paste; platform-specific)
//   PATCH  /api/integrations/connections/:id
//   DELETE /api/integrations/connections/:id
//   GET    /api/integrations/connections/:id/accounts
//   GET    /api/integrations/connections/:id/pages
//   GET    /api/integrations/oauth/start?platform=meta&companyId=...
//   GET    /api/integrations/oauth/callback
//
//   GET    /api/integrations/mappings
//   GET    /api/integrations/mappings/:id
//   POST   /api/integrations/mappings
//   PATCH  /api/integrations/mappings/:id
//   DELETE /api/integrations/mappings/:id
//
//   POST   /api/ads/sync/:job            (job: campaigns|adsets|ads|insights|organic|all)
//   GET    /api/clients                  (list of LMTM clients)
//   POST   /api/clients
//   GET    /api/clients/:id/dashboard

import { Router, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { adsAccountMappings, adsAdsets, adsAlerts, adsCampaigns, adsConnections, adsCreatives, adsInsights, adsInventoryCache, audienceDemographics, clients, clientMemory, contentPerformance, hooks, learnings, organicPosts, organicPostInsights, publicDashboards, syncLogs, accountScores, issues, opportunities, trends, videoReferences, type AdsAccountMapping } from "@paperclipai/db";
import { and, desc, eq, gte, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import { getAdsProvider, isKnownAdsPlatform } from "../services/ads/registry.js";
import { trendMatchesIndustry } from "../services/niche-slugs.js";
import { googleAdsProviderScopes } from "../services/ads/providers/google.js";
import { microCache, invalidateMicroCache } from "../services/micro-cache.js";
import { tiktokAdsProviderScopes } from "../services/ads/providers/tiktok.js";
import { linkedinAdsProviderScopes } from "../services/ads/providers/linkedin.js";
import { logActivity } from "../services/activity-log.js";
import { assertAdminEmpresa, assertCompanyAccess, getActorInfo } from "./authz.js";
import { badRequest, unprocessable, unauthorized } from "../errors.js";
import { adsAggregator } from "../services/ads/aggregator.js";
import { withFreshAccessToken } from "../services/ads/token-refresh.js";
import type { AdAccountSummary, AdSetSummary } from "../services/ads/types.js";
import { detectClientClickUpLists, refreshEnfoqueTecnicoContext, getEnfoqueTecnicoContext, getRedesScheduledContent, getRedesCalendar, createRedesPost } from "../services/clickup-sync.js";
import { aiNarrative, generateClientAlerts, runClientAlerts, sendWhatsAppToNumber, runPortfolioBrief } from "../services/agency-ops.js";
import { avisarAlEquipo } from "../services/wa-embudo.js";
import { esPropuestaViva, resumirPropuesta } from "../services/propuestas-cliente.js";
import { computeClientScore, runClientScores, getLatestScore, getScoreHistory, scoreVisible } from "../services/account-scoring.js";
import { cuentaEnPesos } from "../metricas/index.js";
import { getClientBrain, refreshClientBrain, upsertMemory } from "../services/customer-brain.js";
import { generateClientOpportunities, listOpportunities } from "../services/opportunities-engine.js";
import { autoDetectClientSheet, setClientSheet, clearClientSheet } from "../services/sheets-mapping.js";
import { listFeedback, ingestFeedback } from "../services/feedback-agent.js";
import { runOperationalAudit } from "../services/auditor.js";
import { mineLearnings } from "../services/learning-engine.js";
import { rebuildClientContent, topContent } from "../services/knowledge-graph.js";
import { runAllAdsSync } from "../services/ads-autosync.js";
import { fetchAccountBalances, runBalanceCheck } from "../services/balance-monitor.js";
import { competitors, contentIdeas, nicheReports, interventions, googleWebConexiones } from "@paperclipai/db";
import { generateContentPlan } from "../services/competitor-content.js";
import { resolveCompanyId } from "../services/intel-common.js";
import { diaLocal } from "../avisos/politica.js";
import { pasarCuentasAntesDeBorrar, vincularCuentasSueltas } from "../services/ads/mappings-sueltos.js";
import { paginasDelCliente } from "../services/paginas-cliente.js";

// Per-platform OAuth configuration. The start route redirects the user
// to the platform's auth URL with a base64url-encoded `state` payload
// (companyId + label + ts); the callback decodes it, exchanges the
// code for tokens via the provider, and persists an `ads_connections`
// row tagged with the right platform.
type PlatformOAuthConfig = {
  authUrl: string;
  clientIdEnv: string;
  redirectUriEnv: string;
  scope: string[];
  extraAuthParams?: Record<string, string>;
};

const OAUTH_CONFIGS: Record<"google" | "tiktok" | "linkedin", PlatformOAuthConfig> = {
  google: {
    authUrl: "https://accounts.google.com/o/oauth2/v2/auth",
    clientIdEnv: "GOOGLE_ADS_CLIENT_ID",
    redirectUriEnv: "GOOGLE_ADS_REDIRECT_URI",
    scope: googleAdsProviderScopes,
    extraAuthParams: {
      access_type: "offline", // required to get a refresh_token
      prompt: "consent",       // force Google to re-issue refresh_token
      include_granted_scopes: "true",
    },
  },
  tiktok: {
    authUrl: "https://www.tiktok.com/v2/auth/authorize/",
    clientIdEnv: "TIKTOK_APP_ID",
    redirectUriEnv: "TIKTOK_REDIRECT_URI",
    scope: tiktokAdsProviderScopes,
  },
  linkedin: {
    authUrl: "https://www.linkedin.com/oauth/v2/authorization",
    clientIdEnv: "LINKEDIN_CLIENT_ID",
    redirectUriEnv: "LINKEDIN_REDIRECT_URI",
    scope: linkedinAdsProviderScopes,
  },
};

function panelUrl(): string {
  return (process.env.LMTM_PANEL_URL?.trim() ?? "").replace(/\/$/, "");
}

function oauthFailRedirect(res: Response, platform: string, reason: string): void {
  const base = panelUrl();
  const qs = `${platform}_error=${encodeURIComponent(reason)}`;
  // Back to the ads-integrations page (la ruta /integrations/:platform no
  // existe en el panel — mandaba a "Page not found", visto 22/7).
  const page = `/company/settings/integrations/ads?${qs}`;
  res.redirect(base ? `${base}${page}` : page);
}

function encodeState(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ ...payload, ts: Date.now() })).toString("base64url");
}

function decodeState<T extends Record<string, unknown>>(raw: string): T | null {
  try {
    return JSON.parse(Buffer.from(raw, "base64url").toString()) as T;
  } catch {
    return null;
  }
}

// Strip ad-platform secrets before serializing a connection to the client.
// The UI only needs label/status/platform/metadata — never the tokens.
const CONNECTION_SECRET_FIELDS = ["accessToken", "refreshToken", "clientSecret", "developerToken"] as const;
function toPublicConnection<T extends Record<string, unknown>>(row: T): Partial<T> {
  const safe: Record<string, unknown> = { ...row };
  for (const f of CONNECTION_SECRET_FIELDS) delete safe[f];
  return safe as Partial<T>;
}

// Cooldown de sync manual por cliente+rango (pedido 27/7): re-sincronizar lo
// mismo cada vez que alguien toca las fechas hace esperar minutos por datos
// que ya están en la DB.
const SYNC_COOLDOWN_MS = 30 * 60_000;
const syncCooldowns = new Map<string, number>();

export function adsRoutes(db: Db): Router {
  const router = Router();
  // Lecturas pesadas del dashboard: cache 3 min (se invalida al syncear).
  const dashCache = microCache(3 * 60_000);

  // Single-flight guard for the heavy "pages-with-sets" inventory build. Several
  // page loads / retries used to each spawn a full build (listPages ~50 Graph
  // calls + listAdSets across every ad account). Stacked concurrent builds spiked
  // memory and OOM-killed the 512MB instance. We keep at most ONE in-flight build
  // per connection; concurrent requests await the same promise.
  const inventoryBuilds = new Map<string, Promise<Record<string, unknown>>>();

  // Auth boundary — DEFAULT DENY. Every route on this router requires an
  // authenticated actor unless its path is on the explicit public allowlist.
  // This is deliberately default-deny (not opt-in per prefix): a new route
  // added to this file is protected automatically, instead of being born
  // anonymous until someone remembers to add a guard. Mirrors the same pattern
  // used by wa-bot.ts (PUBLIC_WA_PATHS).
  //
  // The ONLY public paths are the OAuth start/callback routes — the ad platform
  // redirects the user to them without a Paperclip session. Everything else
  // (clients, integrations, growth, ops) exposes ad-platform tokens, agency
  // data, or spend/LLM-firing actions and must never be anonymous.
  //
  // NOTE: the ad-platform prefix is deliberately "/integrations" NOT "/ads" —
  // browser ad blockers (uBlock/AdGuard/etc.) block any URL containing the "ads"
  // path segment with net::ERR_BLOCKED_BY_CLIENT, which silently broke the
  // connections lookup in the panel. Keep ad-platform XHR paths free of
  // "ads"/"adset" tokens.
  //
  // Scoping: this router is mounted at the /api root (api.use(adsRoutes(db))),
  // so its middleware also sees requests destined for sibling routers mounted
  // after it (finance, /public dashboards, etc.). We must therefore act ONLY on
  // the prefixes this router actually serves — otherwise we'd reject anonymous
  // requests to public sibling routes. Adding a NEW top-level prefix to this
  // file means adding it here too.
  // VERIFICADO EL 5/10/26 CONTRA PRODUCCIÓN, no deducido del código: faltaban
  // cuatro prefijos de este mismo router y los tres que existen respondían 200
  // SIN autenticación, con datos reales:
  //
  //   /cartera              → los 59 clientes con nombre, inversión, leads y CPL
  //   /dashboard            → el triage con nombres, salud y problemas por cliente
  //   /clients-ads-metrics  → gasto, leads y CPL por cliente
  //   /licitaciones         → la cartera de licitaciones
  //
  // El comentario de arriba ya avisaba que un prefijo nuevo hay que sumarlo acá.
  // No alcanzó: el aviso está en el lugar correcto pero nada falla si se ignora,
  // y el default de un prefijo no listado es QUEDAR ABIERTO. Por eso ahora hay
  // un test que compara los prefijos reales del router contra esta lista
  // (`__tests__/ads-prefijos-protegidos.test.ts`) y falla si aparece uno nuevo.
  //
  // OJO con el matcheo: es por segmento, así que "/clients" NO cubre
  // "/clients-ads-metrics" — son dos prefijos distintos y van los dos.
  const OWNED_PREFIXES = [
    "/clients",
    "/clients-ads-metrics",
    "/integrations",
    "/growth",
    "/ops",
    "/cartera",
    "/dashboard",
    "/licitaciones",
    // El test de prefijos encontró éste, que las pruebas a mano no: `GET /hooks`
    // da 404 (no existe), pero PATCH, DELETE y POST /hooks/:id sí existen y
    // estaban abiertos. Eran tres rutas de ESCRITURA públicas — cualquiera podía
    // editar o borrar los ganchos del baúl. Verificado que ningún router hermano
    // sirva /hooks, así que cerrarlo no rompe ningún webhook.
    "/hooks",
  ];
  const isPublicAdsPath = (req: Request): boolean =>
    req.originalUrl.includes("/integrations/oauth/");
  router.use((req, _res, next) => {
    const owned = OWNED_PREFIXES.some((p) => req.path === p || req.path.startsWith(p + "/"));
    if (!owned) return next();               // foreign path → let it fall through
    if (isPublicAdsPath(req)) return next();  // OAuth start/callback
    if (req.actor.type === "none") throw unauthorized("Authentication required");
    next();
  });

  // ---- Connections ----

  router.get("/integrations/connections", async (req, res) => {
    const companyId = (req.query.companyId as string) ?? null;
    const platform = (req.query.platform as string) ?? null;
    // A companyId is required so we only ever return connections for a company
    // the actor can access (and never leak the whole table).
    if (!companyId) return res.status(400).json({ error: "companyId required" });
    assertCompanyAccess(req, companyId);
    const conditions = [eq(adsConnections.companyId, companyId)];
    if (platform && isKnownAdsPlatform(platform)) {
      conditions.push(eq(adsConnections.platform, platform));
    }
    // Las de publicar (LinkedIn, Google, YouTube) no son de anuncios: se ven en Despacho de posteos.
    const rows = (await db.select().from(adsConnections).where(and(...conditions))).filter((r) => !r.platform.startsWith("publicar_"));
    res.json({ connections: rows.map(toPublicConnection) });
  });

  // Server-level wiring status for the pipeline integrations (Google
  // Workspace, Make, ClickUp). These credentials live in env vars / the
  // agents' adapter configs — NOT in company secrets — so without this the
  // Integrations page showed "Connect" for integrations that are already
  // working. Booleans only; never the values.
  router.get("/integrations/pipeline-status", async (_req, res) => {
    const makeRows = await db.execute(sql`select count(*)::int as n from agents where adapter_config::text ilike '%mcp__make%'`) as unknown as Array<{ n: number }> & { rows?: Array<{ n: number }> };
    const makeAgents = Number((makeRows.rows ?? makeRows)[0]?.n ?? 0);
    res.json({
      google: Boolean(process.env.GOOGLE_OAUTH_REFRESH_TOKEN),
      clickup: Boolean(process.env.CLICKUP_API_TOKEN?.trim()),
      make: makeAgents > 0,
    });
  });

  router.get("/integrations/connections/:id", async (req, res) => {
    const [row] = await db.select().from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!row) return res.status(404).json({ error: "connection not found" });
    assertCompanyAccess(req, row.companyId);
    res.json(toPublicConnection(row));
  });

  router.post("/integrations/connections", async (req, res) => {
    const body = req.body ?? {};
    if (!body.companyId || !body.platform || !body.label || !body.accessToken) {
      return res.status(400).json({ error: "missing required fields: companyId, platform, label, accessToken" });
    }
    if (!isKnownAdsPlatform(body.platform)) {
      return res.status(400).json({ error: `unknown platform: ${body.platform}` });
    }
    assertCompanyAccess(req, body.companyId);
    const [row] = await db.insert(adsConnections).values({
      companyId: body.companyId,
      clientId: body.clientId ?? null,
      platform: body.platform,
      label: body.label,
      accessToken: body.accessToken,
      refreshToken: body.refreshToken ?? null,
      developerToken: body.developerToken ?? null,
      clientIdText: body.clientIdText ?? null,
      clientSecret: body.clientSecret ?? null,
      businessId: body.businessId ?? null,
      pageId: body.pageId ?? null,
      adAccountId: body.adAccountId ?? null,
      managerAccountId: body.managerAccountId ?? null,
      merchantId: body.merchantId ?? null,
      appId: body.appId ?? null,
      tenantId: body.tenantId ?? null,
      tokenType: body.tokenType ?? "user",
      scopes: body.scopes ?? [],
      status: body.status ?? "active",
      expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
    }).returning();
    res.status(201).json(toPublicConnection(row));
  });

  router.patch("/integrations/connections/:id", async (req, res) => {
    const body = req.body ?? {};
    const update: Record<string, unknown> = { updatedAt: new Date() };
    for (const k of ["label", "accessToken", "refreshToken", "developerToken", "clientIdText", "clientSecret", "status", "lastError", "businessId", "pageId", "adAccountId", "managerAccountId", "merchantId", "appId", "tenantId", "tokenType"]) {
      if (k in body) update[k] = body[k];
    }
    if ("expiresAt" in body) update.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if ("scopes" in body) update.scopes = body.scopes;
    const [existing] = await db.select({ companyId: adsConnections.companyId }).from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!existing) return res.status(404).json({ error: "connection not found" });
    assertCompanyAccess(req, existing.companyId);
    const [row] = await db.update(adsConnections).set(update).where(eq(adsConnections.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "connection not found" });
    res.json(toPublicConnection(row));
  });

  router.delete("/integrations/connections/:id", async (req, res) => {
    const [existing] = await db.select({ companyId: adsConnections.companyId }).from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!existing) return res.status(204).end();
    assertCompanyAccess(req, existing.companyId);
    // Las cuentas no quedan sueltas si hay otra conexión de la misma plataforma
    // (13/10: borrar la vieja después de reconectar dejó sin datos a 20 clientes).
    const pasadas = await pasarCuentasAntesDeBorrar(db, req.params.id);
    if (pasadas > 0) console.log(`[ads] conexión ${req.params.id} borrada: ${pasadas} cuentas pasaron a la otra conexión activa.`);
    await db.delete(adsConnections).where(eq(adsConnections.id, req.params.id));
    res.status(204).end();
  });

  router.get("/integrations/connections/:id/accounts", async (req, res) => {
    const [row] = await db.select().from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!row) return res.status(404).json({ error: "connection not found" });
    if (!isKnownAdsPlatform(row.platform)) return res.status(400).json({ error: `unsupported platform: ${row.platform}` });
    const provider = getAdsProvider(row.platform);
    try {
      const conn = await withFreshAccessToken(db, row);
      const accounts = await provider.listAdAccounts(conn.accessToken);
      res.json({ accounts });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  router.get("/integrations/connections/:id/pages", async (req, res) => {
    const [row] = await db.select().from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!row) return res.status(404).json({ error: "connection not found" });
    if (!isKnownAdsPlatform(row.platform)) return res.status(400).json({ error: `unsupported platform: ${row.platform}` });
    const provider = getAdsProvider(row.platform);
    try {
      const conn = await withFreshAccessToken(db, row);
      const pages = await provider.listPages(conn.accessToken);
      res.json({ pages });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Make.com-style: pages + linked ad accounts + ad sets ----
  // Returns one record per page with the ad accounts linked to that page
  // and the ad sets under each ad account. The UI uses this to let the
  // user pick a subset of ad sets per (page, ad_account, client) mapping.
  router.get("/integrations/connections/:id/pages-with-sets", async (req, res) => {
    const [row] = await db.select().from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!row) return res.status(404).json({ error: "connection not found" });
    if (!isKnownAdsPlatform(row.platform)) return res.status(400).json({ error: `unsupported platform: ${row.platform}` });
    const provider = getAdsProvider(row.platform);
    const conn = await withFreshAccessToken(db, row);

    // ---- Cache layer ----
    // Building this payload hits the Meta Graph API ~50+ times (every Business
    // Manager's owned_pages + client_pages, plus ad accounts and ad sets). Doing
    // that on every page load hangs the screen AND trips Meta's app-level rate
    // limit (HTTP 403 "(#4) Application request limit reached"). So we cache the
    // payload per connection and only rebuild when it's stale or ?refresh=1.
    // When a rebuild fails (typically because Meta is throttling), we serve the
    // last known-good payload (flagged stale) instead of hanging or 502-ing.
    const TTL_MS = 15 * 60 * 1000; // 15 minutes
    // Bounded-concurrency build is ~16-20s; give margin so the first load
    // finishes and populates the cache (subsequent loads are instant). The
    // single-flight guard means a timeout here doesn't abandon the build — it
    // keeps running in the background and caches when done.
    const BUILD_TIMEOUT_MS = 35_000;
    const force = req.query.refresh === "1" || req.query.refresh === "true";

    const [cached] = await db
      .select()
      .from(adsInventoryCache)
      .where(eq(adsInventoryCache.connectionId, conn.id));
    const cacheAgeMs = cached ? Date.now() - new Date(cached.fetchedAt).getTime() : Infinity;

    if (cached && !force && cacheAgeMs < TTL_MS) {
      return res.json({
        ...(cached.payload as Record<string, unknown>),
        cached: true,
        stale: false,
        fetchedAt: cached.fetchedAt,
      });
    }

    const buildInventory = async () => {
      // ---- Step 1: fetch pages + ad accounts in parallel (independent calls) ----
      const [pages, allAccounts] = await Promise.all([
        provider.listPages(conn.accessToken),
        provider.listAdAccounts(conn.accessToken),
      ]);

      // ---- Step 2: fetch ad sets for ad accounts with BOUNDED concurrency ----
      // Firing listAdSets for all ~38 ad accounts at once (on top of listPages'
      // ~50 calls) burst Meta's rate limit AND spiked memory enough to OOM the
      // 512MB instance. A worker pool of 4 keeps peak memory + call rate sane.
      // We filter by effective_status here (drop DELETED/ARCHIVED noise).
      const adSetsByAcc: Record<string, AdSetSummary[]> = {};
      if (provider.listAdSets) {
        const ADSET_CONCURRENCY = 4;
        let idx = 0;
        const worker = async () => {
          while (idx < allAccounts.length) {
            const acc = allAccounts[idx++];
            let raw: AdSetSummary[] = [];
            try {
              raw = await provider.listAdSets!(acc.id, conn.accessToken);
            } catch {
              raw = [];
            }
            adSetsByAcc[acc.id] = raw.filter((s) => {
              const eff = (s.raw as { effective_status?: string }).effective_status ?? s.status;
              return eff !== "DELETED" && eff !== "ARCHIVED";
            });
          }
        };
        await Promise.all(
          Array.from({ length: Math.min(ADSET_CONCURRENCY, allAccounts.length) }, () => worker()),
        );
      }

      // ---- Step 3: build per-page rows (DB lookup only) ----
      // NOTE: we deliberately do NOT call listAdAccountsForPage per page. Every
      // page offers the full ad-account list and the operator picks the right one.
      // CRITICAL: adAccounts + adSets are returned ONCE at the top level, NOT per
      // page. They're identical for every page, so attaching them to each of ~63
      // page rows made JSON.stringify expand the full account/adset maps 63× —
      // that ballooned the response and OOM-killed the 512MB instance. The UI
      // re-attaches the shared maps client-side (cheap object refs in memory).
      const perPage = await Promise.all(pages.map(async (p) => {
        const [existing] = await db.select().from(adsAccountMappings).where(
          and(
            eq(adsAccountMappings.companyId, conn.companyId),
            eq(adsAccountMappings.connectionId, conn.id),
            eq(adsAccountMappings.pageId, p.id),
          ),
        );
        return {
          page: { id: p.id, name: p.name },
          existingMapping: existing ?? null,
        };
      }));

      return { pages: perPage, adAccounts: allAccounts, adSetsByAccount: adSetsByAcc };
    };

    // Rebuild, bounded by a timeout so the request never hangs for minutes
    // (the Graph helper retries rate-limits with exponential backoff, which can
    // otherwise stall the response). On any failure we fall back to cache.
    // Single-flight: if a build for this connection is already running, await it
    // instead of starting a second heavy build (prevents the OOM from stacking).
    try {
      let build = inventoryBuilds.get(conn.id);
      if (!build) {
        build = buildInventory().finally(() => inventoryBuilds.delete(conn.id));
        inventoryBuilds.set(conn.id, build);
      }
      const payload = await Promise.race([
        build,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("inventory build timed out")), BUILD_TIMEOUT_MS),
        ),
      ]);
      // Persist the fresh payload as the new known-good cache.
      await db
        .insert(adsInventoryCache)
        .values({ connectionId: conn.id, companyId: conn.companyId, payload })
        .onConflictDoUpdate({
          target: adsInventoryCache.connectionId,
          set: { companyId: conn.companyId, payload, fetchedAt: new Date() },
        });
      return res.json({ ...payload, cached: false, stale: false, fetchedAt: new Date() });
    } catch (err) {
      // Build failed (usually Meta throttling). Serve the last known-good
      // payload if we have one, so the screen still loads.
      if (cached) {
        return res.json({
          ...(cached.payload as Record<string, unknown>),
          cached: true,
          stale: true,
          fetchedAt: cached.fetchedAt,
          warning: err instanceof Error ? err.message : String(err),
        });
      }
      return res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // ---- Diagnostic endpoint: returns counts and per-ad-account errors
  // so the user can see exactly which ad accounts failed and why.
  // GET /api/ads/connections/:id/pages-with-sets/diagnostics
  router.get("/integrations/connections/:id/pages-with-sets/diagnostics", async (req, res) => {
    const [row] = await db.select().from(adsConnections).where(eq(adsConnections.id, req.params.id));
    if (!row) return res.status(404).json({ error: "connection not found" });
    if (!isKnownAdsPlatform(row.platform)) return res.status(400).json({ error: `unsupported platform: ${row.platform}` });
    const provider = getAdsProvider(row.platform);
    const conn = await withFreshAccessToken(db, row);
    const out: {
      pages: number;
      adAccounts: number;
      adSetsByAdAccount: Record<string, { total: number; active: number; paused: number; other: number; error?: string }>;
      errors: string[];
    } = {
      pages: 0,
      adAccounts: 0,
      adSetsByAdAccount: {},
      errors: [],
    };
    try {
      // Pages
      let pages: Awaited<ReturnType<typeof provider.listPages>> = [];
      try {
        pages = await provider.listPages(conn.accessToken);
        out.pages = pages.length;
      } catch (e) {
        out.errors.push(`listPages: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Ad accounts
      let allAccounts: Awaited<ReturnType<typeof provider.listAdAccounts>> = [];
      try {
        allAccounts = await provider.listAdAccounts(conn.accessToken);
        out.adAccounts = allAccounts.length;
      } catch (e) {
        out.errors.push(`listAdAccounts: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Ad sets per ad account
      if (provider.listAdSets) {
        const settled = await Promise.allSettled(
          allAccounts.map((acc) => provider.listAdSets!(acc.id, conn.accessToken)),
        );
        for (let i = 0; i < allAccounts.length; i += 1) {
          const acc = allAccounts[i];
          const r = settled[i];
          if (r.status === "rejected") {
            out.adSetsByAdAccount[acc.id] = {
              total: 0, active: 0, paused: 0, other: 0,
              error: r.reason instanceof Error ? r.reason.message : String(r.reason),
            };
            out.errors.push(`listAdSets[${acc.id}]: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
            continue;
          }
          const raw = r.value;
          let active = 0, paused = 0, other = 0;
          for (const s of raw) {
            const eff = (s.raw as { effective_status?: string }).effective_status ?? s.status;
            if (eff === "ACTIVE") active++;
            else if (eff === "PAUSED") paused++;
            else other++;
          }
          out.adSetsByAdAccount[acc.id] = {
            total: raw.length, active, paused, other,
          };
        }
      }
      res.json(out);
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err), partial: out });
    }
  });

  // ---- Mappings ----

  router.get("/integrations/mappings", async (req, res) => {
    const companyId = (req.query.companyId as string) ?? null;
    const clientId = (req.query.clientId as string) ?? null;
    const conditions = [];
    if (companyId) conditions.push(eq(adsAccountMappings.companyId, companyId));
    if (clientId) conditions.push(eq(adsAccountMappings.clientId, clientId));
    const rows = await db.select().from(adsAccountMappings).where(conditions.length ? and(...conditions) : undefined);
    res.json({ mappings: rows });
  });

  router.post("/integrations/mappings", async (req, res) => {
    const body = req.body ?? {};
    if (!body.companyId || !body.connectionId || !body.adAccountId) {
      return res.status(400).json({ error: "missing required fields: companyId, connectionId, adAccountId" });
    }
    // Always include ALL campaigns/adsets of a mapped account — never a subset.
    // An empty includedAdsets means "all" in the sync filter; forcing it here
    // (ignoring whatever the UI sent) guarantees a newly-mapped account pulls
    // every campaign automatically, no manual selection.
    const includedAdsets: string[] = [];
    const adAccountId = body.adAccountId.startsWith("act_") ? body.adAccountId : `act_${body.adAccountId}`;
    // The unique key is (company_id, ad_account_id) — one mapping per ad account.
    const [existing] = await db
      .select()
      .from(adsAccountMappings)
      .where(and(eq(adsAccountMappings.companyId, body.companyId), eq(adsAccountMappings.adAccountId, adAccountId)));
    if (existing) {
      const [row] = await db.update(adsAccountMappings).set({
        connectionId: body.connectionId,
        clientId: body.clientId ?? existing.clientId,
        pageId: body.pageId ?? existing.pageId,
        includedAdsets: includedAdsets as unknown as string[],
        label: body.label ?? existing.label,
        updatedAt: new Date(),
      }).where(eq(adsAccountMappings.id, existing.id)).returning();
      return res.status(200).json({ mapping: row, skipped: false, updated: true });
    }
    const [row] = await db.insert(adsAccountMappings).values({
      companyId: body.companyId,
      connectionId: body.connectionId,
      clientId: body.clientId ?? null,
      platform: body.platform ?? "meta",
      adAccountId,
      pageId: body.pageId ?? null,
      label: body.label ?? null,
      includedAdsets: includedAdsets as unknown as string[],
    }).onConflictDoUpdate({
      target: [adsAccountMappings.companyId, adsAccountMappings.adAccountId],
      set: {
        connectionId: body.connectionId,
        clientId: body.clientId ?? null,
        pageId: body.pageId ?? null,
        label: body.label ?? null,
        includedAdsets: includedAdsets as unknown as string[],
        updatedAt: new Date(),
      },
    }).returning();
    res.status(201).json({ mapping: row, skipped: false, updated: false });
  });

  // ---- Bulk create mappings (Make.com-style) ----
  // Body: { companyId, connectionId, mappings: [{ adAccountId, pageId, clientId, includedAdsets: string[] }, ...] }
  // Skip any (companyId, adAccountId, pageId) that already exists.
  router.post("/integrations/mappings/bulk", async (req, res) => {
    const body = req.body ?? {};
    if (!body.companyId || !body.connectionId || !Array.isArray(body.mappings)) {
      return res.status(400).json({ error: "missing required fields: companyId, connectionId, mappings[]" });
    }
    const results: { created: AdsAccountMapping[]; updated: AdsAccountMapping[]; skipped: number } = {
      created: [],
      updated: [],
      skipped: 0,
    };
    // Dedup the incoming payload by ad account FIRST. The unique constraint is
    // (company_id, ad_account_id) — one mapping per ad account — but the UI is
    // page-centric and several pages can default to the same ad account, which
    // used to produce duplicate inserts → unique violation → 500. We collapse
    // to one row per account, preferring the entry that carries a clientId.
    const byAccount = new Map<string, typeof body.mappings[number]>();
    for (const m of body.mappings) {
      if (!m.adAccountId) { results.skipped += 1; continue; }
      const adAccountId = m.adAccountId.startsWith("act_") ? m.adAccountId : `act_${m.adAccountId}`;
      const prev = byAccount.get(adAccountId);
      // Prefer the mapping that assigns a client (the meaningful one).
      if (!prev || (!prev.clientId && m.clientId)) byAccount.set(adAccountId, { ...m, adAccountId });
    }

    for (const m of byAccount.values()) {
      const adAccountId = m.adAccountId as string;
      const includedAdsets: string[] = []; // always all campaigns — never a subset
      // Existing mapping for this account (the real unique key), regardless of page.
      const [existing] = await db
        .select()
        .from(adsAccountMappings)
        .where(and(eq(adsAccountMappings.companyId, body.companyId), eq(adsAccountMappings.adAccountId, adAccountId)));
      if (existing) {
        const [row] = await db.update(adsAccountMappings).set({
          connectionId: body.connectionId,
          clientId: m.clientId ?? existing.clientId,
          pageId: m.pageId ?? existing.pageId,
          includedAdsets: includedAdsets as unknown as string[],
          label: m.label ?? existing.label,
          updatedAt: new Date(),
        }).where(eq(adsAccountMappings.id, existing.id)).returning();
        results.updated.push(row);
        continue;
      }
      // Insert; on the off-chance of a concurrent insert, upsert on the unique key.
      const [row] = await db.insert(adsAccountMappings).values({
        companyId: body.companyId,
        connectionId: body.connectionId,
        clientId: m.clientId ?? null,
        platform: m.platform ?? "meta",
        adAccountId,
        pageId: m.pageId ?? null,
        label: m.label ?? null,
        includedAdsets: includedAdsets as unknown as string[],
      }).onConflictDoUpdate({
        target: [adsAccountMappings.companyId, adsAccountMappings.adAccountId],
        set: {
          connectionId: body.connectionId,
          clientId: m.clientId ?? null,
          pageId: m.pageId ?? null,
          label: m.label ?? null,
          includedAdsets: includedAdsets as unknown as string[],
          updatedAt: new Date(),
        },
      }).returning();
      results.created.push(row);
    }
    res.status(201).json(results);
  });

  router.patch("/integrations/mappings/:id", async (req, res) => {
    const body = req.body ?? {};
    const update: Record<string, unknown> = { updatedAt: new Date() };
    for (const k of ["pageId", "label", "clientId"]) {
      if (k in body) update[k] = body[k];
    }
    const [row] = await db.update(adsAccountMappings).set(update).where(eq(adsAccountMappings.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "mapping not found" });
    res.json(row);
  });

  router.delete("/integrations/mappings/:id", async (req, res) => {
    await db.delete(adsAccountMappings).where(eq(adsAccountMappings.id, req.params.id));
    res.status(204).end();
  });

  // ---- OAuth start (per platform) ----
  //
  // GET /api/ads/oauth/start?platform=google|tiktok|linkedin&companyId=...&label=...
  // Builds the platform's authorization URL with a base64url-encoded
  // state payload and 302-redirects the browser. After the user
  // grants access, the platform sends them back to /api/ads/oauth/callback.
  router.get("/integrations/oauth/start", async (req, res) => {
    const platform = String(req.query.platform ?? "");
    // Search Console + Analytics: mismo cliente OAuth y misma vuelta que Google
    // Ads, pero solo lectura y sin heredar el permiso de Ads (sin include_granted_scopes).
    if (platform === "google_web") {
      const companyId = String(req.query.companyId ?? "");
      if (!companyId) throw badRequest("companyId is required");
      assertCompanyAccess(req, companyId);
      const clientId = (process.env.GOOGLE_ADS_CLIENT_ID ?? "").trim();
      const redirectUri = (process.env.GOOGLE_ADS_REDIRECT_URI ?? "").trim();
      if (!clientId || !redirectUri) throw unprocessable("GOOGLE_ADS_CLIENT_ID / GOOGLE_ADS_REDIRECT_URI no configurados");
      const { SCOPES_WEB } = await import("../services/google-web.js");
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.searchParams.set("client_id", clientId);
      url.searchParams.set("redirect_uri", redirectUri);
      url.searchParams.set("response_type", "code");
      url.searchParams.set("scope", SCOPES_WEB.join(" "));
      url.searchParams.set("access_type", "offline");
      url.searchParams.set("prompt", "consent select_account");
      url.searchParams.set("state", encodeState({ companyId, platform }));
      return res.redirect(url.toString());
    }
    // Permiso para publicar en LinkedIn, en las fichas de Google o en un canal de YouTube (publicar-redes.ts).
    if (platform.startsWith("publicar_")) {
      assertAdminEmpresa(req);
      const companyId = String(req.query.companyId ?? "");
      if (!companyId) throw badRequest("companyId is required");
      assertCompanyAccess(req, companyId);
      const { esRedPropia, urlParaConectar } = await import("../services/publicar-redes.js");
      const red = platform.slice("publicar_".length);
      if (!esRedPropia(red)) throw badRequest(`red desconocida: ${red}`);
      return res.redirect(await urlParaConectar(red, companyId).catch((e) => { throw unprocessable(e instanceof Error ? e.message : String(e)); }));
    }
    if (!isKnownAdsPlatform(platform) || platform === "meta") {
      // Meta uses the legacy /api/meta/oauth/start route for now.
      throw badRequest(`unsupported platform for this route: ${platform}`);
    }
    const cfg = OAUTH_CONFIGS[platform as "google" | "tiktok" | "linkedin"];
    const companyId = String(req.query.companyId ?? "");
    if (!companyId) throw badRequest("companyId is required");
    assertCompanyAccess(req, companyId);
    const label = typeof req.query.label === "string" ? req.query.label : `${platform} Ads`;

    const clientId = (process.env[cfg.clientIdEnv] ?? "").trim();
    const redirectUri = (process.env[cfg.redirectUriEnv] ?? "").trim();
    if (!clientId || !redirectUri) {
      throw unprocessable(
        `${cfg.clientIdEnv} / ${cfg.redirectUriEnv} not configured in Render env`,
      );
    }

    const url = new URL(cfg.authUrl);
    url.searchParams.set("client_id", clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set(
      "scope",
      cfg.scope.join(platform === "linkedin" ? " " : " "),
    );
    url.searchParams.set("state", encodeState({ companyId, label, platform }));
    if (cfg.extraAuthParams) {
      for (const [k, v] of Object.entries(cfg.extraAuthParams)) {
        url.searchParams.set(k, v);
      }
    }
    res.redirect(url.toString());
  });

  // ---- OAuth callback (per platform) ----
  //
  // GET /api/ads/oauth/callback?code=...&state=...
  // Exchanges the code for tokens via the provider, persists an
  // `ads_connections` row, and redirects the user back to the
  // integrations page.
  router.get("/integrations/oauth/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";
    const errorParam = typeof req.query.error === "string" ? req.query.error : "";
    const errorDesc = typeof req.query.error_description === "string"
      ? req.query.error_description
      : "";

    const state = decodeState<{ companyId?: string; label?: string; platform?: string }>(stateRaw);
    if (!state || !state.platform) {
      return oauthFailRedirect(res, "ads", "Estado de OAuth inválido.");
    }
    if (state.platform.startsWith("publicar_")) {
      const volver = (clave: "conectado" | "error", texto: string) => res.redirect(`/contenido/despacho?${clave}=${encodeURIComponent(texto.slice(0, 240))}`);
      const { guardarConexion, leerEstado } = await import("../services/publicar-redes.js");
      const e = leerEstado(state);
      if (!e) return volver("error", "El pedido de conexión venció. Volvé a tocar Conectar.");
      if (errorParam || !code) return volver("error", errorDesc || errorParam || "No se dio el permiso.");
      return guardarConexion(db, e.red, e.companyId, code).then((cuenta) => volver("conectado", cuenta), (x) => volver("error", x instanceof Error ? x.message : String(x)));
    }
    if (state.platform === "google_web") {
      if (errorParam || !code || !state.companyId) return oauthFailRedirect(res, "google_web", errorDesc || errorParam || "Google no devolvió el código.");
      try {
        const { canjearCodigo, sincronizarWeb } = await import("../services/google-web.js");
        const t = await canjearCodigo(code, (process.env.GOOGLE_ADS_REDIRECT_URI ?? "").trim());
        if (!t.refreshToken) return oauthFailRedirect(res, "google_web", "Google no entregó un permiso duradero: volvé a conectar.");
        const faltan = ["webmasters.readonly", "analytics.readonly"].filter((s) => !t.scopes.some((x) => x.endsWith(s)));
        const email = t.email ?? "cuenta de Google";
        await db.insert(googleWebConexiones)
          .values({ companyId: state.companyId, email, refreshToken: t.refreshToken, scopes: t.scopes, estado: "activa" })
          .onConflictDoUpdate({
            target: [googleWebConexiones.companyId, googleWebConexiones.email],
            set: { refreshToken: t.refreshToken, scopes: t.scopes, estado: "activa", ultimoError: null, updatedAt: new Date() },
          });
        // La primera sincronización arranca sola; la pantalla la muestra al volver.
        void sincronizarWeb(db).then((r) => console.log(`[web-google] conexión de ${email}: ${r.conGsc} clientes con Search Console, ${r.conGa} con Analytics, ${r.sincronizados} sincronizados`))
          .catch((e) => console.warn("[web-google] primera sincronización falló:", e instanceof Error ? e.message : e));
        const base = panelUrl();
        const qs = faltan.length ? `google_web_error=${encodeURIComponent(`Falta el permiso de ${faltan.join(" y ")}: tildalo al conectar.`)}` : "google_web=ok";
        return res.redirect(`${base}/company/settings/integrations/ads?${qs}`);
      } catch (e) {
        return oauthFailRedirect(res, "google_web", (e instanceof Error ? e.message : String(e)).slice(0, 240));
      }
    }
    const platform = state.platform as "google" | "tiktok" | "linkedin";
    if (!isKnownAdsPlatform(platform)) {
      return oauthFailRedirect(res, "ads", `Plataforma no soportada: ${platform}`);
    }
    if (errorParam) {
      return oauthFailRedirect(res, platform, errorDesc || errorParam);
    }
    if (!code) {
      return oauthFailRedirect(res, platform, "No se recibió el código de autorización.");
    }
    if (!state.companyId) {
      return oauthFailRedirect(res, platform, "Estado de OAuth sin companyId.");
    }

    const cfg = OAUTH_CONFIGS[platform];
    const redirectUri = (process.env[cfg.redirectUriEnv] ?? "").trim();
    const provider = getAdsProvider(platform);

    try {
      const tokenSet = await provider.exchangeOAuthCode(code, redirectUri);
      // Persist the connection. We let the user pick the ad account
      // mapping after the fact — /api/ads/connections/:id/ad-accounts
      // calls provider.listAdAccounts() once they hit the UI.
      // El navegador a veces dispara el callback DOS veces (visto 22/7 con
      // Google): el segundo insert chocaba el unique (company_id, label) y el
      // usuario veía un error aunque la conexión ya estaba guardada. Upsert:
      // si el label ya existe, se refrescan los tokens de esa fila.
      // Reconectar sin nombre propio refresca la conexión que ya existe de esa
      // plataforma: con el nombre por defecto ("google Ads") no coincidía con
      // "Google Ads (MCC LMTM Global)" y se creaba una SEGUNDA conexión (13/10).
      const [yaExiste] = state.label
        ? []
        : await db.select({ label: adsConnections.label }).from(adsConnections)
            .where(and(eq(adsConnections.companyId, state.companyId), eq(adsConnections.platform, platform)))
            .orderBy(desc(adsConnections.updatedAt)).limit(1);
      const label = state.label ?? yaExiste?.label ?? `${platform} Ads`;
      const [row] = await db
        .insert(adsConnections)
        .values({
          companyId: state.companyId,
          clientId: null,
          platform,
          label,
          accessToken: tokenSet.accessToken,
          refreshToken: tokenSet.refreshToken ?? null,
          developerToken: process.env.GOOGLE_ADS_DEVELOPER_TOKEN ?? null, // only used for google
          clientIdText: process.env[cfg.clientIdEnv] ?? null,
          clientSecret: null, // we don't store app secrets server-side; OAuth flow uses env var directly
          managerAccountId: process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID ?? null,
          tokenType: "user",
          scopes: tokenSet.scopes,
          status: "active",
          expiresAt: tokenSet.expiresAt ?? null,
        })
        .onConflictDoUpdate({
          target: [adsConnections.companyId, adsConnections.label],
          set: {
            accessToken: tokenSet.accessToken,
            refreshToken: tokenSet.refreshToken ?? null,
            scopes: tokenSet.scopes,
            status: "active",
            expiresAt: tokenSet.expiresAt ?? null,
            // Reconectar SANA la conexión: si no se limpia, el error viejo
            // sigue en rojo en la pantalla de Integraciones aunque ya funcione
            // y parece que la reconexión falló (pasó con Google el 14/8).
            lastError: null,
            lastCheckAt: new Date(),
            updatedAt: new Date(),
          },
        })
        .returning();

      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: state.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: actor.agentId,
        runId: actor.runId,
        action: "ads.connection_connected",
        entityType: "ads_connection",
        entityId: row?.id ?? "",
        details: { platform, source: "oauth_callback" },
      });
      // Reconectar recupera las cuentas que hayan quedado sueltas de esta plataforma.
      const vinculadas = await vincularCuentasSueltas(db, { platform }).catch((e) => {
        console.warn("[ads] no se pudieron re-vincular las cuentas sueltas:", e instanceof Error ? e.message : e);
        return {} as Record<string, number>;
      });
      if (vinculadas[platform]) console.log(`[ads] reconexión de ${platform}: ${vinculadas[platform]} cuentas sueltas vueltas a vincular.`);

      const base = panelUrl();
      const params = new URLSearchParams({ connectionId: row?.id ?? "" });
      res.redirect(base ? `${base}/connect-ads?${params}` : `/connect-ads?${params}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return oauthFailRedirect(res, platform, msg.slice(0, 240));
    }
  });

  // ---- Clients (LMTM) ----

  router.get("/clients", async (req, res) => {
    const status = (req.query.status as string) ?? null;
    const conditions = [];
    if (status) conditions.push(eq(clients.status, status));
    const rows = await db.select().from(clients).where(conditions.length ? and(...conditions) : undefined);
    res.json({ clients: rows });
  });

  // POST /clients/alta { name } — cliente nuevo creado en LMTM-OS, sin pasar por ClickUp (plan 30/11, etapa 5).
  router.post("/clients/alta", async (req, res) => {
    assertAdminEmpresa(req);
    const { altaDeCliente } = await import("../services/clickup-provisioning.js");
    const r = await altaDeCliente(db, typeof req.body?.name === "string" ? req.body.name : "");
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.status(201).json(r);
  });

  // POST /clients/:id/clickup/desvincular { conservar: boolean } — el cliente deja de usar ClickUp (etapa 5). En ClickUp no
  // se toca nada. `conservar: false` borra acá lo que vino de ClickUp. Hay que decirlo explícito. Solo admin.
  router.post("/clients/:id/clickup/desvincular", async (req, res) => {
    assertAdminEmpresa(req);
    if (typeof req.body?.conservar !== "boolean") return res.status(400).json({ error: "Falta «conservar»: true (se queda con lo copiado) o false (se borra lo que vino de ClickUp)." });
    const c = await resolveClient(String(req.params.id), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    const { desvincularClickUp } = await import("../services/clickup-provisioning.js");
    const r = await desvincularClickUp(db, c.id, req.body.conservar);
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.json(r);
  });

  // POST /clients/:id/archivar { activo?: true } — baja (o vuelta) de un cliente creado en LMTM-OS. No borra nada. Los que
  // tienen carpeta en ClickUp se siguen dando de baja allá: si no, los dos lados dirían cosas distintas.
  router.post("/clients/:id/archivar", async (req, res) => {
    assertAdminEmpresa(req);
    const c = await resolveClient(String(req.params.id), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    const [d] = await db.select({ folder: clients.clickupFolderId }).from(clients).where(eq(clients.id, c.id)).limit(1);
    if (d?.folder) return res.status(400).json({ error: "Este cliente tiene carpeta en ClickUp: la baja se hace sacando la carpeta de «Clientes»." });
    const status = req.body?.activo === true ? "active" : "archived";
    await db.update(clients).set({ status, updatedAt: new Date(), offboardedAt: status === "archived" ? new Date() : null }).where(eq(clients.id, c.id));
    res.json({ ok: true, status });
  });

  router.post("/clients", async (req, res) => {
    const body = req.body ?? {};
    if (!body.name || !body.slug) {
      return res.status(400).json({ error: "missing required fields: name, slug" });
    }
    const [row] = await db.insert(clients).values({
      slug: body.slug,
      name: body.name,
      legalName: body.legalName ?? null,
      taxId: body.taxId ?? null,
      status: body.status ?? "active",
      tier: body.tier ?? "standard",
      ownerAgentId: body.ownerAgentId ?? null,
      primaryContactName: body.primaryContactName ?? null,
      primaryContactEmail: body.primaryContactEmail ?? null,
      primaryContactPhone: body.primaryContactPhone ?? null,
      websiteUrl: body.websiteUrl ?? null,
      industry: body.industry ?? null,
      monthlyRetainerCents: body.monthlyRetainerCents ?? 0,
      currency: body.currency ?? "ARS",
      crmExternalId: body.crmExternalId ?? null,
      planillaSource: body.planillaSource ?? null,
      planillaExternalId: body.planillaExternalId ?? null,
      onboardedAt: body.onboardedAt ? new Date(body.onboardedAt) : null,
    }).returning();
    res.status(201).json(row);
  });

  // PATCH /clients/:id — edit a client's niche (industry). Assigning a niche
  // that no client had yet "creates" it (niches are just the distinct set of
  // industry values). Empty/blank clears it. idOrSlug like GET /clients/:id.
  router.patch("/clients/:id", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const body = req.body ?? {};
    const tocaIndustry = "industry" in body;
    const tocaDecisor = "decisor" in body;
    // 21/11: lo vendido en plata y avisos (metadata.cotizado) y el abono. Es plata: solo admin.
    const tocaCotizado = "cotizado" in body;
    const tocaAbono = "abonoMes" in body;
    // El cliente aprueba piezas desde su link: toca a clientes, lo prende un admin.
    const tocaAprobacion = "aprobacionPorLink" in body;
    // 30/11: el cliente ve su calendario de posteos desde su link (solo lectura). Toca a clientes: lo prende un admin.
    const tocaCalendario = "calendarioPorLink" in body;
    // 30/11: quién despacha los posteos de este cliente: "sombra" (nadie: solo se anota), "make" o "directo".
    const tocaDespacho = "despacho" in body;
    // 30/11: el equipo carga el calendario de este cliente en LMTM-OS y LMTM-OS escribe en ClickUp (antes: la planilla).
    const tocaCarga = "cargaPropia" in body;
    if (tocaDespacho && !["sombra", "make", "directo"].includes(body.despacho)) return res.status(400).json({ error: "despacho tiene que ser «sombra», «make» o «directo»" });
    // 27/11: la página de Meta de un cliente SIN cuenta de anuncios (el mapeo exige una): con esto el sync diario trae su orgánico.
    const tocaPagina = "paginaMeta" in body;
    // 02/12: la carpeta de Drive con el kit de marca, cuando su nombre no alcanza para encontrarla.
    const tocaAssets = "assetsCarpeta" in body;
    if (!tocaIndustry && !tocaDecisor && !tocaCotizado && !tocaAbono && !tocaAprobacion && !tocaCalendario && !tocaDespacho && !tocaCarga && !tocaPagina && !tocaAssets) return res.status(400).json({ error: "nothing to update" });
    if (tocaAssets && body.assetsCarpeta !== null && !(typeof body.assetsCarpeta === "string" && /^[A-Za-z0-9_-]{15,60}$/.test(body.assetsCarpeta))) return res.status(400).json({ error: "assetsCarpeta tiene que ser el id de la carpeta de Drive o null" });
    if (tocaCotizado || tocaAbono || tocaAprobacion || tocaCalendario || tocaDespacho || tocaCarga || tocaPagina || tocaAssets) assertAdminEmpresa(req);
    // Como texto: un id de 18 dígitos mandado como número JSON llega redondeado y pasaría la validación.
    if (tocaPagina && body.paginaMeta !== null && !(typeof body.paginaMeta === "string" && /^\d{5,25}$/.test(body.paginaMeta))) return res.status(400).json({ error: "paginaMeta tiene que ser el id de la página como texto (\"123…\") o null" });

    const cambios: Record<string, unknown> = { updatedAt: new Date() };

    if (tocaIndustry) {
      const raw = typeof body.industry === "string" ? body.industry.trim() : "";
      cambios.industry = raw.length ? raw : null;
    }

    // El decisor vive en metadata, así que hay que leer lo que ya está: un
    // `set` plano del jsonb pisaría cplObjetivo, notifyWhatsapp y todo lo demás
    // que guarda ese mismo campo.
    if (tocaAbono) {
      const n = body.abonoMes === null || body.abonoMes === "" ? 0 : Number(body.abonoMes);
      if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: "abonoMes tiene que ser un número" });
      cambios.monthlyRetainerCents = Math.round(n * 100);
    }
    if (tocaCotizado || tocaAprobacion || tocaCalendario || tocaDespacho || tocaCarga || tocaPagina || tocaAssets) {
      const [actual] = await db.select({ metadata: clients.metadata }).from(clients).where(condition).limit(1);
      if (!actual) return res.status(404).json({ error: "client not found" });
      const meta = { ...((actual.metadata as Record<string, unknown> | null) ?? {}) };
      if (tocaAprobacion) { if (body.aprobacionPorLink === true) meta.aprobacionPorLink = true; else delete meta.aprobacionPorLink; }
      if (tocaCarga) { if (body.cargaPropia === true) meta.cargaPropia = true; else delete meta.cargaPropia; }
      if (tocaDespacho) { if (body.despacho === "sombra") delete meta.despacho; else meta.despacho = body.despacho; }
      if (tocaCalendario) { if (body.calendarioPorLink === true) meta.calendarioPorLink = true; else delete meta.calendarioPorLink; }
      if (tocaAssets) { if (body.assetsCarpeta) meta.assetsCarpeta = body.assetsCarpeta; else delete meta.assetsCarpeta; }
      if (tocaPagina) { if (body.paginaMeta) meta.paginaMeta = String(body.paginaMeta); else delete meta.paginaMeta; }
      cambios.metadata = meta;
    }
    if (tocaCotizado) {
      const meta = { ...(cambios.metadata as Record<string, unknown>) };
      const limpio: Record<string, number> = {};
      for (const k of ["metaMes", "googleMes", "avisosMes"] as const) {
        const v = (body.cotizado ?? {})[k];
        if (v === null || v === undefined || v === "") continue;
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: `${k} tiene que ser un número` });
        limpio[k] = n;
      }
      if (Object.keys(limpio).length) meta.cotizado = limpio; else delete meta.cotizado;
      cambios.metadata = meta;
    }
    if (tocaDecisor) {
      const [actual] = await db.select({ metadata: clients.metadata }).from(clients).where(condition).limit(1);
      if (!actual) return res.status(404).json({ error: "client not found" });
      // Si en el mismo pedido se tocó lo cotizado, se parte de eso para no pisarlo.
      const meta = { ...((cambios.metadata as Record<string, unknown> | undefined) ?? (actual.metadata as Record<string, unknown> | null) ?? {}) };
      const d = body.decisor;
      if (d === null) {
        delete meta.decisor;
      } else if (typeof d === "object") {
        const campos = ["quien", "queLeImporta", "queLoFrena", "comoHablarle", "canal"] as const;
        const limpio: Record<string, string> = {};
        for (const c of campos) {
          const v = (d as Record<string, unknown>)[c];
          if (typeof v === "string" && v.trim()) limpio[c] = v.trim().slice(0, 500);
        }
        if (Object.keys(limpio).length === 0) delete meta.decisor;
        else meta.decisor = limpio;
      } else {
        return res.status(400).json({ error: "decisor tiene que ser un objeto o null" });
      }
      cambios.metadata = meta;
    }

    const [row] = await db.update(clients).set(cambios).where(condition).returning();
    if (!row) return res.status(404).json({ error: "client not found" });
    if (tocaCotizado) {
      // Si no, los meses cerrados seguían mostrando «sin cargar» hasta 6 h después de guardar (visto en el navegador, 21/11).
      const { olvidarMesesCerrados } = await import("../services/cotizado.js");
      olvidarMesesCerrados();
      invalidateMicroCache("/growth/cuenta");
    }

    // El brain lo lee de acá, así que se refresca ya: si no, el agente sigue
    // diciendo "NO CARGADO" hasta el próximo tick y el equipo cree que no sirvió.
    if (tocaDecisor) {
      const { refreshClientBrain } = await import("../services/customer-brain.js");
      await refreshClientBrain(db, row.id).catch(() => {});
    }
    res.json(row);
  });

  // GET /api/clients/scores — latest health/ops score per client (bulk, for cards).
  // Registered before /clients/:id so the static path wins over the dynamic one.
  router.get("/clients/scores", async (_req, res) => {
    const since = new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10);
    const rows = await db.select({ clientId: accountScores.clientId, date: accountScores.date, healthScore: accountScores.healthScore, opsScore: accountScores.opsScore, components: accountScores.components })
      .from(accountScores).where(gte(accountScores.date, since)).orderBy(sql`${accountScores.date} DESC`);
    const map: Record<string, { health: number | null; ops: number | null }> = {};
    for (const r of rows.map(scoreVisible)) if (!map[r.clientId]) map[r.clientId] = { health: r.healthScore, ops: r.opsScore };
    res.json(map);
  });

  router.get("/clients/:id", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(row);
  });

  // POST /clients/:id/brain/note — banco de información: el equipo carga
  // contexto durable del cliente a mano (novedades, stock, catálogos, docs,
  // "cosas que quieren reventar") directo al brain que leen los agentes.
  router.post("/clients/:id/brain/note", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const b = req.body ?? {};
    const content = typeof b.content === "string" ? b.content.trim().slice(0, 4000) : "";
    if (!content) return res.status(400).json({ error: "missing content" });
    const KINDS = ["context", "fact", "preference", "event", "risk"];
    const kind = KINDS.includes(b.kind) ? b.kind : "context";
    const key = (typeof b.key === "string" && b.key.trim()
      ? b.key.trim()
      : content.slice(0, 40).toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, "-").replace(/^-|-$/g, ""))
      .slice(0, 120);
    const companyId = (await resolveCompanyId(db, row.id)) ?? undefined;
    if (!companyId) return res.status(500).json({ error: "company not resolved" });
    // Pinned: una nota cargada a mano por el equipo es conocimiento humano
    // explícito — siempre debe entrar en el contexto antes que lo derivado.
    await upsertMemory(db, { companyId, clientId: row.id, kind, key, content, source: "panel", pinned: true });
    res.status(201).json({ ok: true, kind, key });
  });

  // GET /clients/:idOrSlug/content-calendar?month=YYYY-MM — the client's "Redes
  // Sociales" list as a monthly calendar. Publish date = start_date, networks =
  // "Plataformas" custom field. Read live from ClickUp, so always in sync.
  router.get("/clients/:idOrSlug/content-calendar", async (req, res) => {
    const { idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const [client] = await db.select({ id: clients.id, slug: clients.slug, name: clients.name })
      .from(clients).where(isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug));
    if (!client) return res.status(404).json({ error: "client not found" });
    const monthStr = typeof req.query.month === "string" && /^\d{4}-\d{2}$/.test(req.query.month)
      ? req.query.month
      : new Date().toISOString().slice(0, 7);
    const [y, m] = monthStr.split("-").map(Number);
    const PAD = 3 * 86400000; // tz padding so month-edge posts aren't dropped
    const sinceMs = Date.UTC(y, m - 1, 1) - PAD;
    const untilMs = Date.UTC(y, m, 1) + PAD;
    try {
      const items = await getRedesCalendar(db, client.id, sinceMs, untilMs);
      res.json({ client, month: monthStr, hasRedesList: items !== null, items: items ?? [] });
    } catch (e) {
      res.status(502).json({ error: "clickup", detail: (e as Error).message.slice(0, 300) });
    }
  });

  // GET /clients/:idOrSlug/propuesta-cm — la última "Propuesta CM" del cliente:
  // el cruce ideas+ganchos+competidores+tendencias+memoria+contenido que arma
  // la rutina mensual (pedido 18/7: decidir como un CM experto, no unidades
  // sueltas). Es un deliverable kind=plan con título "Propuesta CM ...".
  router.get("/clients/:idOrSlug/propuesta-cm", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const { agentDeliverables } = await import("@paperclipai/db");
    const [row] = await db.select({ id: agentDeliverables.id, title: agentDeliverables.title, content: agentDeliverables.content, createdAt: agentDeliverables.createdAt })
      .from(agentDeliverables)
      .where(and(eq(agentDeliverables.clientId, client.id), eq(agentDeliverables.kind, "plan"), sql`${agentDeliverables.title} ilike 'Propuesta CM%'`))
      .orderBy(desc(agentDeliverables.createdAt)).limit(1);
    res.json({ propuesta: row ?? null });
  });

  // Plan de acción del cliente (pedido 20/7): triage + reporte estratégico
  // semanal del agente. B3 lo había retirado; vuelve en la fase C (pedido de
  // Nazareno 06/10: "mantener cada sección del cliente, como plan de acción").
  // El botón "Regenerar" abre un issue a Luna y la despierta.
  router.get("/clients/:idOrSlug/plan-accion", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const { planAccionCliente } = await import("../services/plan-accion.js");
    const { analisisProfundo } = await import("../services/ads-deep-analysis.js");
    const [plan, profundo] = await Promise.all([
      planAccionCliente(db, client.id),
      analisisProfundo(db, { id: client.id, industry: client.industry ?? null }).catch(() => null),
    ]);
    res.json({ plan, profundo });
  });

  // Narrativa estilo IA de Meta (23/7): el estratega LLM escribe el análisis
  // sobre los datos duros por conjunto/edad/formato. Cache 12h; puede tardar
  // unos segundos la primera vez — la UI la pide aparte con su skeleton.
  router.get("/clients/:idOrSlug/analisis-narrativa", dashCache, async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    try {
      const { narrativaPauta } = await import("../services/ads-deep-analysis.js");
      res.json(await narrativaPauta(db, { id: client.id, name: client.name, industry: client.industry ?? null }));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.post("/clients/:idOrSlug/plan-accion/regenerar", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    try {
      const { agents: agentsTable } = await import("@paperclipai/db");
      const { resolveCompanyId } = await import("../services/intel-common.js");
      const { issueService } = await import("../services/issues.js");
      const { heartbeatService } = await import("../services/heartbeat.js");
      const { PLAN_ACCION_SPEC } = await import("../services/plan-accion.js");
      const companyId = await resolveCompanyId(db, client.id);
      if (!companyId) return res.status(400).json({ error: "cliente sin company" });
      const roster = await db.select({ id: agentsTable.id, name: agentsTable.name }).from(agentsTable).where(eq(agentsTable.companyId, companyId));
      const luna = roster.find((a) => /luna/i.test(a.name)) ?? roster.find((a) => /caro/i.test(a.name)) ?? null;
      if (!luna) return res.status(400).json({ error: "no hay agente para asignar" });
      const created = await issueService(db).create(companyId, {
        title: `[${client.name.toUpperCase()}] Plan de acción — regenerar ahora`.slice(0, 200),
        description: [
          `El equipo pidió regenerar YA el plan de acción estratégico de **${client.name}**.`,
          "",
          "Relevá primero: lmtmGetClientContentMatrix (orgánico y cumplimiento), lmtmGetClientCampaigns (pauta campaña por campaña), lmtmGetClientMarketingPlan (estrategia acordada), lmtmGetClientBrain (voz, público, restricciones), lmtmGetClientCompetitors y lmtmGetNicheIntel del rubro (benchmark + RADAR con referentes externos y links).",
          "",
          PLAN_ACCION_SPEC,
          "",
          `Guardalo con lmtmSaveDeliverable kind=plan, título exacto: "Plan de acción ${new Date().toISOString().slice(0, 10)} — ${client.name}".`,
        ].join("\n"),
        status: "todo",
        priority: "high",
        clientId: client.id,
        originKind: "manual",
        createdByAgentId: null,
        assigneeAgentId: luna.id,
      });
      const issueId = String(created.id ?? "");
      if (issueId) {
        await heartbeatService(db).wakeup(luna.id, {
          source: "automation", triggerDetail: "system", reason: "plan_accion_regenerar", payload: { issueId },
        }).catch(() => {});
      }
      res.json({ ok: true, issueId });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Consultas IA del equipo (ChatGPT/Gemini) → brain del cliente (pedido 20/7):
  // se pega la conversación, queda como documento y un issue de destilación
  // despierta al agente para extraer memorias reales.
  router.post("/clients/:idOrSlug/consultas-ia", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const { guardarConsultaIA, esFuenteIA } = await import("../services/consultas-ia.js");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const fuente = esFuenteIA(b.fuente) ? b.fuente : "otro";
    const r = await guardarConsultaIA(db, {
      clientId: client.id,
      fuente,
      texto: typeof b.texto === "string" ? b.texto : undefined,
      url: typeof b.url === "string" ? b.url : undefined,
      titulo: typeof b.titulo === "string" ? b.titulo : undefined,
    });
    if (!r.ok) return res.status(400).json(r);
    res.json(r);
  });

  router.get("/clients/:idOrSlug/consultas-ia", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const { listarConsultasIA } = await import("../services/consultas-ia.js");
    res.json({ consultas: await listarConsultasIA(db, client.id) });
  });

  // GET /clients/:idOrSlug/analisis-estrategico — la capa de ANÁLISIS arriba de
  // los datos (pedido 18/7): en lenguaje de cliente, con recomendación de
  // reinversión ("podrías lograr ~X leads más si...") y avisos fatigados
  // (>90 días corriendo). Determinista, sale de adsInsights — sin LLM.
  router.get("/clients/:idOrSlug/analisis-estrategico", dashCache, async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const d90 = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10);
    const d30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const d7 = new Date(Date.now() - 7 * 86_400_000).toISOString().slice(0, 10);

    const rows = await db.select({
      campaign: adsInsights.campaignName,
      date: adsInsights.date,
      spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric,0)`,
      impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
      clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
      leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
    }).from(adsInsights)
      .where(and(eq(adsInsights.clientId, client.id), gte(adsInsights.date, d90), isNotNull(adsInsights.campaignName)))
      .groupBy(adsInsights.campaignName, adsInsights.date);

    type Camp = { name: string; firstSeen: string; spend30: number; imp30: number; clicks30: number; leads30: number; activeLast7: boolean };
    const camps = new Map<string, Camp>();
    for (const r of rows) {
      const name = r.campaign!;
      const c = camps.get(name) ?? { name, firstSeen: r.date, spend30: 0, imp30: 0, clicks30: 0, leads30: 0, activeLast7: false };
      if (r.date < c.firstSeen) c.firstSeen = r.date;
      if (r.date >= d30) { c.spend30 += Number(r.spend); c.imp30 += r.impressions; c.clicks30 += r.clicks; c.leads30 += r.leads; }
      if (r.date >= d7 && Number(r.spend) > 0) c.activeLast7 = true;
      camps.set(name, c);
    }
    const activas = [...camps.values()].filter((c) => c.activeLast7);
    const conGasto = activas.filter((c) => c.spend30 > 0);
    const fatigadas = activas.filter((c) => c.firstSeen <= d90);

    const cpl = (c: Camp) => (c.leads30 > 0 ? c.spend30 / c.leads30 : null);
    const ctr = (c: Camp) => (c.imp30 > 0 ? c.clicks30 / c.imp30 : 0);
    const conLeads = conGasto.filter((c) => c.leads30 > 0).sort((a, b) => cpl(a)! - cpl(b)!);
    const mejor = conLeads[0] ?? null;
    const peores = conGasto.filter((c) => c !== mejor && (cpl(c) === null || (mejor && cpl(c)! > cpl(mejor)! * 1.8))).sort((a, b) => b.spend30 - a.spend30);
    const peor = peores[0] ?? null;

    const resumen: string[] = [];
    const totalSpend = conGasto.reduce((s, c) => s + c.spend30, 0);
    const totalLeads = conGasto.reduce((s, c) => s + c.leads30, 0);
    resumen.push(`En los últimos 30 días se invirtieron $${Math.round(totalSpend).toLocaleString("es-AR")} en ${conGasto.length} campaña(s) activa(s), que generaron ${totalLeads} consulta(s).`);
    if (fatigadas.length) resumen.push(`${fatigadas.length} campaña(s) llevan más de 90 días corriendo — los anuncios se fatigan: el público ya los vio muchas veces y rinden cada vez menos. Conviene renovar creatividades o mensaje: ${fatigadas.slice(0, 3).map((c) => `"${c.name.slice(0, 40)}"`).join(", ")}.`);
    let reinversion: { texto: string; extraLeads: number } | null = null;
    if (mejor && peor && cpl(mejor)) {
      const extra = Math.max(0, Math.floor(peor.spend30 / cpl(mejor)! - peor.leads30));
      if (extra >= 3) {
        reinversion = {
          extraLeads: extra,
          texto: `Podrías lograr ~${extra} consulta(s) más al mes moviendo el presupuesto de "${peor.name.slice(0, 45)}" (${peor.leads30} consultas con $${Math.round(peor.spend30).toLocaleString("es-AR")}) hacia "${mejor.name.slice(0, 45)}", que consigue una consulta cada $${Math.round(cpl(mejor)!).toLocaleString("es-AR")}.`,
        };
        resumen.push(reinversion.texto);
      }
    }
    if (!conGasto.length) resumen.push("Sin pauta activa en los últimos 30 días.");

    // Análisis profundo (23/7, estilo IA de Meta): benchmark del rubro,
    // cuello de botella de formatos y eficiencia por edad.
    const { analisisProfundo } = await import("../services/ads-deep-analysis.js");
    const profundo = await analisisProfundo(db, { id: client.id, industry: client.industry ?? null }).catch(() => null);
    if (profundo) resumen.push(...profundo.resumen);

    res.json({
      resumen,
      profundo,
      fatigadas: fatigadas.map((c) => ({ name: c.name, desde: c.firstSeen, spend30: c.spend30 })),
      reinversion,
      campanias: conGasto.sort((a, b) => b.spend30 - a.spend30).slice(0, 8).map((c) => ({
        name: c.name, spend30: Math.round(c.spend30), ctr: ctr(c), cpl: cpl(c) != null ? Math.round(cpl(c)!) : null, leads30: c.leads30, fatigada: c.firstSeen <= d90,
      })),
    });
  });

  // POST /clients/:idOrSlug/content-calendar/compose — Community Manager: crea
  // el posteo en la lista Redes con las convenciones del calendario (start_date
  // + Plataformas + Tipo de Contenido). Si no viene copy, lo genera la IA a
  // partir del gancho/ángulo. El flujo de Make lo publica como cualquier tarea.
  router.post("/clients/:idOrSlug/content-calendar/compose", async (req, res) => {
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const b = req.body ?? {};
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 200) : "";
    const date = typeof b.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.date) ? b.date : "";
    const platforms: string[] = Array.isArray(b.platforms) ? b.platforms.map(String).slice(0, 8) : [];
    if (!name || !date) return res.status(400).json({ error: "faltan name o date (YYYY-MM-DD)" });

    let copy = typeof b.copy === "string" ? b.copy.trim() : "";
    const gancho = typeof b.gancho === "string" ? b.gancho.trim() : "";
    const angulo = typeof b.angulo === "string" ? b.angulo.trim() : "";
    if (!copy && (gancho || angulo)) {
      const ai = await aiNarrative(
        "Sos el community manager de una agencia argentina. Escribí el caption/copy final de un posteo de redes: arrancá con el gancho, desarrollá el ángulo en 2-4 líneas cercanas (voseo, sin humo corporativo), cerrá con un llamado a la acción concreto y 3-5 hashtags relevantes. Devolvé SOLO el caption, listo para pegar.",
        `Cliente: ${client.name} (rubro: ${client.industry ?? "?"})\nPosteo: ${name}\nFormato: ${typeof b.format === "string" ? b.format : "?"}\nPlataformas: ${platforms.join(", ") || "?"}\nGancho: ${gancho || "(proponelo vos)"}\nÁngulo: ${angulo || "(el natural del posteo)"}`,
      );
      copy = ai?.trim() || [gancho, angulo].filter(Boolean).join("\n\n");
    }

    try {
      const r = await createRedesPost(db, client.id, {
        name,
        description: copy,
        startDateMs: Date.parse(`${date}T12:00:00-03:00`), // mediodía ART, fecha estable
        platforms,
        format: typeof b.format === "string" ? b.format : undefined,
      });
      res.status(201).json({ ...r, copy });
    } catch (e) {
      res.status(502).json({ error: "clickup", detail: (e as Error).message.slice(0, 300) });
    }
  });

  // ---- Per-client tasks panel ----
  // Everything actionable for one client in one place: agent/routine-created
  // issues tagged to the client, the ClickUp scheduled content, and the posting
  // status (planned vs actually published on the real network).
  router.get("/clients/:idOrSlug/tasks", async (req, res) => {
    const { idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const [client] = await db.select().from(clients).where(isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug));
    if (!client) return res.status(404).json({ error: "client not found" });

    const now = Date.now();

    // 1) Tasks (issues) tagged to this client.
    const taskRows = await db
      .select({
        id: issues.id,
        identifier: issues.identifier,
        title: issues.title,
        status: issues.status,
        priority: issues.priority,
        originKind: issues.originKind,
        description: issues.description,
        createdAt: issues.createdAt,
      })
      .from(issues)
      .where(eq(issues.clientId, client.id))
      .orderBy(desc(issues.createdAt))
      .limit(100);
    const tasks = taskRows
      // Una propuesta vencida o fuera de tema no va a NINGUNA de las dos listas.
      // Sacarla solo de "Para aprobar" la mandaba a "Tareas activas", que pasaba
      // de 12 a 199 filas: el mismo cementerio, mudado de estante.
      .filter((t) => t.originKind !== "agent_proposed" || t.status !== "backlog"
        || esPropuestaViva({ originKind: t.originKind, status: t.status, title: t.title, createdAt: t.createdAt }))
      .map(({ description, ...t }) => ({
        ...t,
        ...resumirPropuesta(description),
        needsApproval: t.originKind === "agent_proposed" && t.status === "backlog",
      }));

    // 2) Scheduled content from ClickUp (7d back → 14d ahead).
    const scheduled = (await getRedesScheduledContent(db, client.id, now - 7 * 86_400_000, now + 14 * 86_400_000).catch(() => null)) ?? [];

    // 3) Real posting status: organic posts actually published in the last 7d.
    const pageIds = await paginasDelCliente(db, client.id);
    const since7 = new Date(now - 7 * 86_400_000);
    const match = pageIds.length
      ? or(eq(organicPosts.clientId, client.id), inArray(organicPosts.pageId, pageIds))
      : eq(organicPosts.clientId, client.id);
    const organicRows = await db
      .select({ platform: organicPosts.platform, createdTime: organicPosts.createdTime })
      .from(organicPosts)
      .where(and(gte(organicPosts.createdTime, since7), match));
    const publishedLast7 = organicRows.length;
    const hasNetwork = pageIds.length > 0;
    const plannedPast = scheduled.filter((s) => s.plannedDate && new Date(s.plannedDate).getTime() <= now && !s.published).length;

    let postingStatus: "ok" | "warn" | "unverifiable";
    let postingDetail: string;
    if (!hasNetwork) {
      postingStatus = "unverifiable";
      postingDetail = "Sin red de Meta conectada para verificar.";
    } else if (publishedLast7 === 0 && organicRows.length === 0) {
      postingStatus = scheduled.length > 0 ? "warn" : "unverifiable";
      postingDetail = scheduled.length > 0
        ? "Hay contenido planeado pero no se detectan publicaciones reales en 7 días."
        : "Sin publicaciones sincronizadas todavía.";
    } else {
      postingStatus = plannedPast > 0 ? "warn" : "ok";
      postingDetail = plannedPast > 0
        ? `${publishedLast7} publicado(s) en 7d, pero ${plannedPast} planeado(s) sin salir.`
        : `${publishedLast7} publicación(es) reflejada(s) en la red (7d).`;
    }

    // 4) Suggestions: pending opportunities not yet materialized as issues.
    //    We list both converted (link to issue) and pending so the UI can show
    //    "ya creada" badges. Only suggestions still NEW (no issue yet) need an
    //    accept/reject action.
    const oppRows = await db
      .select({
        id: opportunities.id,
        kind: opportunities.kind,
        title: opportunities.title,
        rationale: opportunities.rationale,
        suggestedAction: opportunities.suggestedAction,
        priority: opportunities.priority,
        status: opportunities.status,
        convertedIssueId: opportunities.convertedIssueId,
        createdAt: opportunities.createdAt,
      })
      .from(opportunities)
      .where(eq(opportunities.clientId, client.id))
      .orderBy(desc(opportunities.priority), desc(opportunities.createdAt))
      .limit(20);
    const suggestions = oppRows
      .filter((o) => !o.convertedIssueId)
      .map((o) => ({
        id: o.id,
        kind: o.kind,
        title: o.title,
        rationale: o.rationale,
        suggestedAction: o.suggestedAction,
        priority: o.priority,
        status: o.status,
        createdAt: o.createdAt.toISOString(),
      }));

    res.json({
      client: { id: client.id, name: client.name, slug: client.slug },
      tasks,
      suggestions,
      scheduled,
      posting: { status: postingStatus, detail: postingDetail, publishedLast7, plannedPastDue: plannedPast, hasNetwork },
    });
  });

  // POST /api/clients/:id/suggestions/:oppId/:action
  // Convert an opportunity into an issue now (accept) or drop it (dismiss).
  router.post("/clients/:id/suggestions/:oppId/:action", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const action = req.params.action;
    if (action !== "accept" && action !== "dismiss") return res.status(400).json({ error: "action must be accept|dismiss" });
    const oppId = req.params.oppId;
    const [opp] = await db.select().from(opportunities).where(eq(opportunities.id, oppId));
    if (!opp || opp.clientId !== row.id) return res.status(404).json({ error: "opportunity not found" });
    if (action === "dismiss") {
      await db.update(opportunities).set({ status: "dismissed", convertedAt: new Date() }).where(eq(opportunities.id, oppId));
      return res.json({ ok: true, status: "dismissed" });
    }
    // accept → materialize as issue
    const companyId = await resolveCompanyId(db, row.id);
    if (!companyId) return res.status(400).json({ error: "client has no company" });
    const { materializeOpportunityAsIssue } = await import("../services/opportunities-engine.js");
    const issueId = await materializeOpportunityAsIssue(db, {
      clientId: row.id,
      clientName: row.name,
      companyId,
      title: opp.title,
      rationale: opp.rationale ?? "",
      suggestedAction: opp.suggestedAction ?? "",
      basis: (opp.basis as Record<string, unknown>) ?? {},
      priority: opp.priority,
      kind: opp.kind,
    });
    if (!issueId) return res.status(500).json({ error: "could not materialize opportunity" });
    const [created] = await db
      .select({ id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, priority: issues.priority })
      .from(issues)
      .where(eq(issues.id, issueId));
    res.json({ ok: true, issue: created });
  });

  // Approve a proposed (external) task → activate it. Or dismiss → cancel it.
  router.post("/clients/tasks/:issueId/:action", async (req, res) => {
    const { issueId, action } = req.params;
    if (action !== "approve" && action !== "dismiss") return res.status(400).json({ error: "action must be approve|dismiss" });
    const newStatus = action === "approve" ? "todo" : "cancelled";
    const [row] = await db
      .update(issues)
      .set({ status: newStatus, originKind: action === "approve" ? "agent_detected" : "agent_proposed", updatedAt: new Date() })
      .where(eq(issues.id, issueId))
      .returning({ id: issues.id, identifier: issues.identifier, status: issues.status });
    if (!row) return res.status(404).json({ error: "task not found" });
    res.json({ ok: true, task: row });
  });

  // ---- Client-scoped ads summary (for the ClientDashboard "Paid Media" tab + Overview KPIs) ----
  // Returns the Meta + Google connection state, linked ad accounts, campaign counts and the
  // last-30-day rollup of spend, impressions, clicks, leads. If the client has no ad
  // accounts linked, returns an empty `accounts` list — the UI then renders the
  // "Connect Meta" CTA.
  // Métricas 30d por cliente para las cards del listado (review 27/7: las
  // cards no mostraban nada útil). Una sola query agrupada, cache 10 min.
  router.get("/clients-ads-metrics", microCache(10 * 60_000), async (_req, res) => {
    try {
      const d30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const rows = await db
        .select({
          clientId: adsInsights.clientId,
          spend: sql<string>`coalesce(sum(${adsInsights.spend}),0)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        })
        .from(adsInsights)
        .where(and(isNotNull(adsInsights.clientId), gte(adsInsights.date, d30)))
        .groupBy(adsInsights.clientId);
      const out: Record<string, { spend: number; leads: number; cpl: number | null }> = {};
      for (const r of rows) {
        if (!r.clientId) continue;
        const spend = Number(r.spend);
        out[r.clientId] = { spend, leads: r.leads, cpl: r.leads > 0 ? spend / r.leads : null };
      }
      res.json(out);
    } catch (e) {
      res.status(500).json({ error: "Internal server error", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.get("/clients/:idOrSlug/ads-summary", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const debugInfo: Record<string, unknown> = {};
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const clientCondition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
      const [client] = await db.select({ id: clients.id, slug: clients.slug, name: clients.name, metadata: clients.metadata })
        .from(clients).where(clientCondition);
      if (!client) return res.status(404).json({ error: "client not found" });
      debugInfo.step1_client = { id: client.id, name: client.name };
      // Stamped daily by the balance monitor. Lets the dashboard explain an
      // empty window (account halted for debt / out of budget) instead of
      // showing unexplained zeros.
      const accountHealth = (client.metadata as Record<string, unknown> | null)?.adsAccountHealth ?? null;

      // Linked ad accounts (the "what is this client connected to?" map)
      const mappings = await db.select().from(adsAccountMappings).where(eq(adsAccountMappings.clientId, client.id));
      debugInfo.step2_mappings = { count: mappings.length };

      // Distinct (connection, adAccount) pairs the client touches
      const connectionIds = Array.from(new Set(mappings.map((m) => m.connectionId).filter((id): id is string => Boolean(id))));
      const connections = connectionIds.length
        ? await db.select().from(adsConnections).where(inArray(adsConnections.id, connectionIds))
        : [];
      debugInfo.step3_connections = { count: connections.length };
      const connectionById = new Map(connections.map((c) => [c.id, c]));

    const accounts = mappings.map((m) => {
      const conn = m.connectionId ? connectionById.get(m.connectionId) : undefined;
      return {
        mappingId: m.id,
        connectionId: m.connectionId,
        platform: conn?.platform ?? m.platform,
        adAccountId: m.adAccountId,
        mappingLabel: m.label ?? null,
        pageId: m.pageId ?? null,
        connectionLabel: conn?.label ?? null,
        connectionStatus: conn?.status ?? "unknown",
        businessId: conn?.businessId ?? null,
      };
    });

    // Campaign counts per (platform, status)
    const campaignRows = await db
      .select({
        platform: adsCampaigns.platform,
        status: adsCampaigns.status,
        n: sql<number>`count(*)::int`,
      })
      .from(adsCampaigns)
      .where(eq(adsCampaigns.clientId, client.id))
      .groupBy(adsCampaigns.platform, adsCampaigns.status);
    debugInfo.step4_campaigns = { count: campaignRows.length };
    const campaigns = {
      total: campaignRows.reduce((a, r) => a + (r.n ?? 0), 0),
      byStatus: campaignRows.reduce<Record<string, number>>((acc, r) => {
        const key = `${r.platform}:${r.status ?? "unknown"}`;
        acc[key] = (acc[key] ?? 0) + (r.n ?? 0);
        return acc;
      }, {}),
      byPlatform: campaignRows.reduce<Record<string, number>>((acc, r) => {
        acc[r.platform] = (acc[r.platform] ?? 0) + (r.n ?? 0);
        return acc;
      }, {}),
    };

    // Last-30-day rollup of insights. Note: we intentionally only select
    // columns that exist in the live DB (no `conversions` / `video_views`).
    const since = new Date();
    since.setUTCDate(since.getUTCDate() - 30);
    const sinceDate = since.toISOString().slice(0, 10);
    const insightRows = await db
      .select({
        platform: adsInsights.platform,
        impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
        clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
        spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
        leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        days: sql<number>`count(distinct ${adsInsights.date})::int`,
      })
      .from(adsInsights)
      .where(and(eq(adsInsights.clientId, client.id), gte(adsInsights.date, sinceDate)))
      .groupBy(adsInsights.platform);
    debugInfo.step5_insights = { count: insightRows.length };
    // Google que cuenta como conversión más de un tercio de los clics: esos
    // "leads" no entran al total (misma regla que objetivos e informes).
    const { conversionesDudosas } = await import("../metricas/index.js");
    const dudosa = (r: { platform: string; leads: number; clicks: number }) => conversionesDudosas(r.platform, Number(r.leads ?? 0), Number(r.clicks ?? 0));

    const insights = {
      since: sinceDate,
      byPlatform: insightRows.reduce<Record<string, {
        platform: string; impressions: number; clicks: number; spend: number; leads: number; leadsDudosos: boolean; days: number; ctr: number; cpc: number;
      }>>((acc, r) => {
        const impressions = Number(r.impressions ?? 0);
        const clicks = Number(r.clicks ?? 0);
        const spend = Number(r.spend ?? 0);
        acc[r.platform] = {
          platform: r.platform,
          impressions,
          clicks,
          spend,
          leads: Number(r.leads ?? 0),
          leadsDudosos: dudosa(r),
          days: Number(r.days ?? 0),
          ctr: impressions > 0 ? clicks / impressions : 0,
          cpc: clicks > 0 ? spend / clicks : 0,
        };
        return acc;
      }, {}),
      totals: insightRows.reduce(
        (acc, r) => {
          acc.impressions += Number(r.impressions ?? 0);
          acc.clicks += Number(r.clicks ?? 0);
          acc.spend += Number(r.spend ?? 0);
          if (dudosa(r)) acc.leadsExcluidos += Number(r.leads ?? 0);
          else acc.leads += Number(r.leads ?? 0);
          acc.days = Math.max(acc.days, Number(r.days ?? 0));
          return acc;
        },
        { impressions: 0, clicks: 0, spend: 0, leads: 0, leadsExcluidos: 0, days: 0, ctr: 0, cpc: 0 },
      ),
    };

    // Moneda de la plata de esta ficha: la de sus cuentas si es una sola
    // conocida (GALA: USD). Mezcladas → null y el panel lo dice.
    // Solo las cuentas que gastaron en la ventana: una vieja en otra moneda no
    // vuelve "mezclada" la ficha (IMPERIA tiene una en rupias sin gasto).
    const conGasto = await db.selectDistinct({ cuenta: sql<string>`regexp_replace(${adsInsights.adAccountId}, '^act_|-', '', 'g')` })
      .from(adsInsights)
      .where(and(eq(adsInsights.clientId, client.id), gte(adsInsights.date, sinceDate), sql`${adsInsights.spend} > 0`));
    const gastaron = new Set(conGasto.map((r) => r.cuenta));
    const monedas = [...new Set(mappings
      .filter((m) => gastaron.has(m.adAccountId.replace(/^act_|-/g, "")))
      .map((m) => m.currency).filter((c): c is string => !!c))];
    const moneda = monedas.length === 1 ? monedas[0] : monedas.length > 1 ? null : undefined;
    insights.totals.ctr = insights.totals.impressions > 0 ? insights.totals.clicks / insights.totals.impressions : 0;
    insights.totals.cpc = insights.totals.clicks > 0 ? insights.totals.spend / insights.totals.clicks : 0;

    // "Meta is connected" means EITHER the env vars are set (so a fresh
    // OAuth flow could be initiated) OR there's already an active Meta
    // ads_connection row for this company. The second branch matters
    // because a user may have connected Meta previously and then revoked
    // the env vars on a different deploy — the connection itself is still
    // valid for the picker flow.
    const metaConnectionRows = await db
      .select({ id: adsConnections.id, status: adsConnections.status, companyId: adsConnections.companyId })
      .from(adsConnections)
      .where(eq(adsConnections.platform, "meta"));
    const metaConfigured = Boolean(process.env.META_APP_ID && process.env.META_APP_SECRET);
    const metaCompanyId = mappings[0]?.companyId ?? connections[0]?.companyId ?? metaConnectionRows[0]?.companyId;
    const metaHasActiveConnection = metaConnectionRows.some(
      (c) => c.status === "active" && (!metaCompanyId || c.companyId === metaCompanyId),
    );
    const metaReady = metaConfigured || metaHasActiveConnection;
    debugInfo.step5_metaReady = {
      envVars: metaConfigured,
      hasActiveConnection: metaHasActiveConnection,
      totalMetaConnections: metaConnectionRows.length,
    };
    const companyId = metaCompanyId ?? (req.actor.type === "board"
      ? req.actor.source === "local_implicit" || req.actor.isInstanceAdmin
        ? "00000000-0000-4000-8000-000000000001"
        : (req.actor.companyIds ?? [])[0] ?? null
      : null);

    res.json({
      client: { id: client.id, slug: client.slug, name: client.name },
      accountHealth,
      accounts,
      campaigns,
      insights: { ...insights, moneda },
      oauthReady: {
        meta: metaReady,
      },
      oauthStartUrl: metaReady && companyId
        ? `/api/meta/oauth/start?companyId=${companyId}&label=${encodeURIComponent(client.name)}`
        : null,
      debug: debugInfo,
    });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const stack = e instanceof Error ? e.stack : "";
      const cause = e instanceof Error && (e as any).cause ? (e as any).cause : null;
      const causeMsg = cause ? (cause instanceof Error ? cause.message : String(cause)) : null;
      console.error("[ads-summary] failed for", idOrSlug, msg, stack);
      if (cause) console.error("[ads-summary] cause:", causeMsg);
      res.status(500).json({
        error: "Internal server error",
        detail: msg.slice(0, 500),
        cause: causeMsg ? causeMsg.slice(0, 500) : null,
        debug: debugInfo,
      });
    }
  });

  // ---- Sync trigger ----
  //
  // POST /api/ads/sync/:job
  //   job: "campaigns" | "adsets" | "ads" | "insights" | "organic" | "all"
  //   body: { connectionId, mappingId, since?, until? }
  //
  // Runs the actual aggregator synchronously and returns the per-job record
  // counts. For "all" we run campaigns + adsets + ads + insights in sequence
  // (organic is opt-in via "organic" job because it requires a page mapping
  // and is slower).
  router.post("/integrations/sync/:job", async (req, res, next) => {
    const job = req.params.job;
    // "background" tiene su propia ruta más abajo — sin este next() el
    // parámetro :job la tapaba y devolvía "unknown job" (bug latente, 23/7).
    if (job === "background") return next();
    if (!["campaigns", "adsets", "ads", "insights", "organic", "all"].includes(job)) {
      return res.status(400).json({ error: `unknown job: ${job}` });
    }
    const { connectionId, mappingId, since, until } = req.body ?? {};
    if (!connectionId || !mappingId) {
      return res.status(400).json({ error: "missing connectionId or mappingId" });
    }
    // Authorize: actor must have access to the connection's company.
    const [conn] = await db.select().from(adsConnections).where(eq(adsConnections.id, connectionId));
    if (!conn) return res.status(404).json({ error: "connection not found" });
    assertCompanyAccess(req, conn.companyId);

    const sinceDate = since ? new Date(since) : new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const untilDate = until ? new Date(until) : new Date();
    const opts = { jobName: job, connectionId, mappingId, since: sinceDate, until: untilDate };

    const runJob = async (name: string) => {
      const startedAt = new Date();
      try {
        let n = 0;
        if (name === "campaigns") n = await adsAggregator.syncCampaigns(db, opts);
        else if (name === "adsets") n = await adsAggregator.syncAdsets(db, opts);
        else if (name === "ads") n = await adsAggregator.syncCreatives(db, opts);
        else if (name === "insights") n = await adsAggregator.syncInsights(db, opts);
        else if (name === "organic") n = await adsAggregator.syncOrganic(db, opts);
        return { job: name, status: "completed" as const, recordsSynced: n, startedAt, completedAt: new Date() };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const cause = e instanceof Error ? (e as any).cause : null;
        const causeMsg = cause ? (cause instanceof Error ? cause.message : String(cause)) : null;
        // La causa adelante: el mensaje de drizzle trae el SQL entero y el recorte se comía la causa.
        const full = causeMsg ? `cause: ${causeMsg} | ${msg}` : msg;
        return { job: name, status: "failed" as const, error: full.slice(0, 1500), startedAt, completedAt: new Date() };
      }
    };

    const jobsToRun = job === "all"
      ? ["campaigns", "adsets", "ads", "insights", "organic"]
      : [job];
    const results = await Promise.all(jobsToRun.map(runJob));
    const total = results.reduce((acc, r) => acc + (r.recordsSynced ?? 0), 0);
    const failed = results.filter((r) => r.status === "failed");
    res.json({
      ok: failed.length === 0,
      job,
      connectionId,
      mappingId,
      since: sinceDate.toISOString().slice(0, 10),
      until: untilDate.toISOString().slice(0, 10),
      totalRecords: total,
      results,
    });
  });

  // ---- Background sync (fire-and-forget) ----
  //
  // POST /api/ads/sync/background  { connectionId, mappingIds?: string[], sinceDays? }
  //
  // Kicks off campaigns+insights+organic sync for the given mappings (or every
  // mapping on the connection) WITHOUT blocking. Used right after the operator
  // saves account mappings: the mappings persist instantly, and the heavy
  // Meta-rate-limited pull happens in the background so the dashboards fill in
  // over the next minutes instead of hanging the save (and timing out / hitting
  // the app rate limit, which used to make the whole save look like it failed).
  router.post("/integrations/sync/background", async (req, res) => {
    const { connectionId, mappingIds, sinceDays } = req.body ?? {};
    if (!connectionId) return res.status(400).json({ error: "missing connectionId" });
    const [conn] = await db.select().from(adsConnections).where(eq(adsConnections.id, connectionId));
    if (!conn) return res.status(404).json({ error: "connection not found" });
    assertCompanyAccess(req, conn.companyId);

    const ids = Array.isArray(mappingIds) && mappingIds.length > 0 ? (mappingIds as string[]) : null;
    const maps = ids
      ? await db.select().from(adsAccountMappings).where(and(eq(adsAccountMappings.connectionId, connectionId), inArray(adsAccountMappings.id, ids)))
      : await db.select().from(adsAccountMappings).where(eq(adsAccountMappings.connectionId, connectionId));

    const days = typeof sinceDays === "number" && sinceDays > 0 ? Math.min(365, sinceDays) : 90;
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
    const until = new Date();

    // Respond immediately; run the sync detached.
    res.status(202).json({ ok: true, started: maps.length, sinceDays: days });

    void (async () => {
      for (const m of maps) {
        const opts = { connectionId, mappingId: m.id, since, until };
        for (const fn of [adsAggregator.syncCampaigns, adsAggregator.syncCreatives, adsAggregator.syncInsights, adsAggregator.syncOrganic]) {
          try {
            await fn(db, { ...opts, jobName: "background" });
          } catch (e) {
            console.warn(`[ads-bg-sync] mapping ${m.id} ${fn.name} failed:`, e instanceof Error ? e.message : e);
          }
        }
        // Gentle pacing to stay under Meta's app rate limit.
        await new Promise((r) => setTimeout(r, 1500));
      }
      console.log(`[ads-bg-sync] done: ${maps.length} mapping(s) on connection ${connectionId}`);
    })();
  });

  // ---- Detailed campaigns view for the ClientDashboard ----
  //
  // GET /api/clients/:idOrSlug/campaigns?since=YYYY-MM-DD&until=YYYY-MM-DD
  //
  // Returns the per-campaign rollup needed to render the Meta-style
  // campaigns table: name, id, status, objective, daily budget, and the
  // sum of (impressions, clicks, spend, leads) per campaign inside the
  // date window. Also returns the 4 top-line KPIs.
  router.get("/clients/:idOrSlug/campaigns", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const sinceParam = (req.query.since as string) || (() => {
      const d = new Date(); d.setUTCDate(d.getUTCDate() - 30); return d.toISOString().slice(0, 10);
    })();
    const untilParam = (req.query.until as string) || new Date().toISOString().slice(0, 10);
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const clientCondition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
      const [client] = await db.select({ id: clients.id, slug: clients.slug, name: clients.name, currency: clients.currency })
        .from(clients).where(clientCondition);
      if (!client) return res.status(404).json({ error: "client not found" });

      // Campaigns linked to this client (any mapping that touches it)
      const mappings = await db.select().from(adsAccountMappings).where(eq(adsAccountMappings.clientId, client.id));
      const mappingIds = mappings.map((m) => m.id);
      if (mappingIds.length === 0) {
        return res.json({
          client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency },
          since: sinceParam, until: untilParam,
          totals: { spend: 0, impressions: 0, clicks: 0, leads: 0, ctr: 0, cpc: 0, cpm: 0 },
          campaigns: [],
        });
      }

      // Per-campaign rows
      const campaignRows = await db
        .select({
          id: adsCampaigns.id,
          name: adsCampaigns.name,
          status: adsCampaigns.status,
          objective: adsCampaigns.objective,
          dailyBudget: adsCampaigns.dailyBudget,
          lifetimeBudget: adsCampaigns.lifetimeBudget,
          platform: adsCampaigns.platform,
          adAccountId: adsCampaigns.adAccountId,
        })
        .from(adsCampaigns)
        .where(and(
          eq(adsCampaigns.clientId, client.id),
          inArray(adsCampaigns.id, (await db
            .select({ id: adsCampaigns.id })
            .from(adsCampaigns)
            .where(eq(adsCampaigns.clientId, client.id))).map((r) => r.id)),
        ));

      // Per-campaign insights rollup
      const insightRows = await db
        .select({
          campaignId: adsInsights.campaignId,
          campaignName: adsInsights.campaignName,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, sinceParam),
          lte(adsInsights.date, untilParam),
        ))
        .groupBy(adsInsights.campaignId, adsInsights.campaignName);

      const byCampaign = new Map<string, { impressions: number; clicks: number; spend: number; leads: number }>();
      for (const r of insightRows) {
        const id = r.campaignId ?? "";
        byCampaign.set(id, {
          impressions: Number(r.impressions ?? 0),
          clicks: Number(r.clicks ?? 0),
          spend: Number(r.spend ?? 0),
          leads: Number(r.leads ?? 0),
        });
      }

      // Merge: every campaign in the DB gets a row, with 0s if no insights.
      const rows = campaignRows.map((c) => {
        const m = byCampaign.get(c.id) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
        const ctr = m.impressions > 0 ? m.clicks / m.impressions : 0;
        const cpc = m.clicks > 0 ? m.spend / m.clicks : 0;
        const cpm = m.impressions > 0 ? (m.spend / m.impressions) * 1000 : 0;
        const cpl = m.leads > 0 ? m.spend / m.leads : 0;
        return {
          id: c.id,
          name: c.name,
          status: c.status ?? "unknown",
          objective: c.objective ?? null,
          platform: c.platform,
          adAccountId: c.adAccountId,
          dailyBudget: c.dailyBudget ? Number(c.dailyBudget) : null,
          lifetimeBudget: c.lifetimeBudget ? Number(c.lifetimeBudget) : null,
          ...m,
          ctr, cpc, cpm, cpl,
        };
      }).sort((a, b) => b.spend - a.spend);

      const totals = rows.reduce(
        (acc, r) => {
          acc.spend += r.spend;
          acc.impressions += r.impressions;
          acc.clicks += r.clicks;
          acc.leads += r.leads;
          return acc;
        },
        { spend: 0, impressions: 0, clicks: 0, leads: 0, ctr: 0, cpc: 0, cpm: 0 },
      );
      totals.ctr = totals.impressions > 0 ? totals.clicks / totals.impressions : 0;
      totals.cpc = totals.clicks > 0 ? totals.spend / totals.clicks : 0;
      totals.cpm = totals.impressions > 0 ? (totals.spend / totals.impressions) * 1000 : 0;

      res.json({
        client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency },
        since: sinceParam,
        until: untilParam,
        totals,
        campaigns: rows,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client campaigns] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ---- CSV export for the campaigns table ----
  // GET /api/clients/:idOrSlug/campaigns.csv?since=...&until=...
  router.get("/clients/:idOrSlug/campaigns.csv", async (req, res) => {
    const { idOrSlug } = req.params;
    const sinceParam = (req.query.since as string) || (() => {
      const d = new Date(); d.setUTCDate(d.getUTCDate() - 30); return d.toISOString().slice(0, 10);
    })();
    const untilParam = (req.query.until as string) || new Date().toISOString().slice(0, 10);
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
      const clientCondition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
      const [client] = await db.select({ id: clients.id, slug: clients.slug, name: clients.name })
        .from(clients).where(clientCondition);
      if (!client) return res.status(404).json({ error: "client not found" });

      const campaignRows = await db
        .select({
          id: adsCampaigns.id, name: adsCampaigns.name, status: adsCampaigns.status,
          objective: adsCampaigns.objective, platform: adsCampaigns.platform,
          adAccountId: adsCampaigns.adAccountId, dailyBudget: adsCampaigns.dailyBudget,
        })
        .from(adsCampaigns)
        .where(eq(adsCampaigns.clientId, client.id));

      const insightRows = await db
        .select({
          campaignId: adsInsights.campaignId,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, sinceParam),
          lte(adsInsights.date, untilParam),
        ))
        .groupBy(adsInsights.campaignId);

      const byCampaign = new Map(insightRows.map((r) => [r.campaignId ?? "", r]));
      const merged = campaignRows.map((c) => {
        const m: any = byCampaign.get(c.id) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
        const impr = Number(m.impressions ?? 0);
        const clicks = Number(m.clicks ?? 0);
        const spend = Number(m.spend ?? 0);
        const leads = Number(m.leads ?? 0);
        return {
          id: c.id, name: c.name, status: c.status, objective: c.objective,
          platform: c.platform, adAccountId: c.adAccountId, dailyBudget: c.dailyBudget,
          impressions: impr, clicks, spend, leads,
          ctr: impr > 0 ? (clicks / impr) : 0,
          cpc: clicks > 0 ? (spend / clicks) : 0,
          cpm: impr > 0 ? (spend / impr * 1000) : 0,
          cpl: leads > 0 ? (spend / leads) : 0,
        };
      });

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="campaigns-${client.slug}-${sinceParam}-to-${untilParam}.csv"`);
      const header = "id,name,status,objective,platform,ad_account_id,daily_budget,impressions,clicks,spend,ctr,cpc,cpm,leads,cpl";
      const lines = merged.map((r) => [
        r.id, JSON.stringify(r.name), r.status, r.objective ?? "", r.platform, r.adAccountId,
        r.dailyBudget ?? "",
        r.impressions, r.clicks, r.spend.toFixed(2),
        (r.ctr * 100).toFixed(4) + "%",
        r.cpc.toFixed(2), r.cpm.toFixed(2),
        r.leads, r.cpl > 0 ? r.cpl.toFixed(2) : "",
      ].join(","));
      res.send([header, ...lines].join("\n"));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client campaigns.csv] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  //   EXTENDED DASHBOARD ENDPOINTS
  //   ------------------------------------
  //   All these endpoints power the new per-client dashboard with
  //   13 sections (Resumen Ejecutivo, Presupuesto, Campañas, etc.).
  //   They share a common `since`/`until` query string. All return
  //   {client, since, until, ...} so the client can validate the
  //   query echoed back.
  //
  //   Helper: parse window + resolve the LMTM client row once.
  // ============================================================
  function defaultSince(): string {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() - 30);
    return d.toISOString().slice(0, 10);
  }
  function defaultUntil(): string {
    return new Date().toISOString().slice(0, 10);
  }
  function parseWindow(req: Request): { since: string; until: string } {
    return {
      since: (req.query.since as string) || defaultSince(),
      until: (req.query.until as string) || defaultUntil(),
    };
  }
  async function resolveClient(idOrSlug: string, db: Db) {
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const cond = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [c] = await db.select({ id: clients.id, slug: clients.slug, name: clients.name, currency: clients.currency, industry: clients.industry })
      .from(clients).where(cond);
    return c || null;
  }

  // ============================================================
  // 1) DAILY TIME-SERIES
  // GET /clients/:idOrSlug/ads-split — totales por plataforma del rango
  // (la tira "Meta vs Google" del dashboard combinado, pedido 23/7).
  router.get("/clients/:idOrSlug/ads-split", dashCache, async (req, res) => {
    const { since, until } = parseWindow(req);
    const client = await resolveClient(req.params.idOrSlug, db);
    if (!client) return res.status(404).json({ error: "client not found" });
    const rows = await db
      .select({
        platform: adsInsights.platform,
        spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric,0)`,
        impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
        clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
        leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
      })
      .from(adsInsights)
      .where(and(eq(adsInsights.clientId, client.id), gte(adsInsights.date, since), lte(adsInsights.date, until)))
      .groupBy(adsInsights.platform);
    res.json({
      since, until,
      platforms: rows.map((r) => ({
        platform: r.platform,
        spend: Number(r.spend),
        impressions: Number(r.impressions),
        clicks: Number(r.clicks),
        leads: Number(r.leads),
        ctr: Number(r.impressions) > 0 ? Number(r.clicks) / Number(r.impressions) : 0,
        cpl: Number(r.leads) > 0 ? Number(r.spend) / Number(r.leads) : 0,
      })),
    });
  });

  // GET /api/clients/:idOrSlug/timeseries?since&until&metric=spend
  // Returns: { client, since, until, series: [{date, impressions, clicks, spend, leads, conversions, ctr, cpc, cpm, cpl, reach, videoViews}] }
  // ============================================================
  router.get("/clients/:idOrSlug/timeseries", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const { since, until } = parseWindow(req);
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      // ?platform=meta|google filtra la serie; sin el param suma todas
      // (dashboard combinado, pedido 23/7).
      const platformQ = typeof req.query.platform === "string" && ["meta", "google", "tiktok", "linkedin"].includes(req.query.platform)
        ? req.query.platform : null;
      const rows = await db
        .select({
          date: adsInsights.date,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
          conversions: sql<number>`coalesce(sum(${adsInsights.conversions}),0)::int`,
          reach: sql<number>`coalesce(sum(${adsInsights.reach}),0)::int`,
          videoViews: sql<number>`coalesce(sum(${adsInsights.videoViews}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, since),
          lte(adsInsights.date, until),
          ...(platformQ ? [eq(adsInsights.platform, platformQ)] : []),
        ))
        .groupBy(adsInsights.date)
        .orderBy(adsInsights.date);
      const series = rows.map((r) => {
        const imp = Number(r.impressions);
        const clk = Number(r.clicks);
        const sp = Number(r.spend);
        const ld = Number(r.leads);
        return {
          date: String(r.date),
          impressions: imp,
          clicks: clk,
          spend: sp,
          leads: ld,
          conversions: Number(r.conversions),
          reach: Number(r.reach),
          videoViews: Number(r.videoViews),
          ctr: imp > 0 ? clk / imp : 0,
          cpc: clk > 0 ? sp / clk : 0,
          cpm: imp > 0 ? (sp / imp) * 1000 : 0,
          cpl: ld > 0 ? sp / ld : 0,
        };
      });
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, since, until, series });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client timeseries] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 2) AD SETS rollup
  // GET /api/clients/:idOrSlug/adsets?since&until
  // Returns per-adset {id, name, status, campaignId, campaignName, dailyBudget, lifetimeBudget, impressions, clicks, spend, leads, ctr, cpc, cpm, cpl}
  // ============================================================
  router.get("/clients/:idOrSlug/adsets", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const { since, until } = parseWindow(req);
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const adsetRows = await db
        .select({
          id: adsAdsets.id,
          name: adsAdsets.name,
          status: adsAdsets.status,
          campaignId: adsAdsets.campaignId,
          adAccountId: adsAdsets.adAccountId,
          dailyBudget: adsAdsets.dailyBudget,
          lifetimeBudget: adsAdsets.lifetimeBudget,
          platform: adsAdsets.platform,
        })
        .from(adsAdsets)
        .where(eq(adsAdsets.clientId, client.id));
      const insightRows = await db
        .select({
          adsetId: adsInsights.adsetId,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
          conversions: sql<number>`coalesce(sum(${adsInsights.conversions}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, since),
          lte(adsInsights.date, until),
        ))
        .groupBy(adsInsights.adsetId);
      const byAdset = new Map(insightRows.map((r) => [r.adsetId ?? "", r]));
      const campaignNames = new Map<string, string>();
      const campNames = await db
        .select({ id: adsCampaigns.id, name: adsCampaigns.name })
        .from(adsCampaigns)
        .where(eq(adsCampaigns.clientId, client.id));
      for (const c of campNames) campaignNames.set(c.id, c.name);
      const merged = adsetRows.map((a) => {
        const m: any = byAdset.get(a.id) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0, conversions: 0 };
        const imp = Number(m.impressions);
        const clk = Number(m.clicks);
        const sp = Number(m.spend);
        const ld = Number(m.leads);
        return {
          id: a.id,
          name: a.name,
          status: a.status ?? "unknown",
          campaignId: a.campaignId,
          campaignName: a.campaignId ? campaignNames.get(a.campaignId) ?? null : null,
          adAccountId: a.adAccountId,
          dailyBudget: a.dailyBudget ? Number(a.dailyBudget) : null,
          lifetimeBudget: a.lifetimeBudget ? Number(a.lifetimeBudget) : null,
          impressions: imp, clicks: clk, spend: sp, leads: ld,
          conversions: Number(m.conversions),
          ctr: imp > 0 ? clk / imp : 0,
          cpc: clk > 0 ? sp / clk : 0,
          cpm: imp > 0 ? (sp / imp) * 1000 : 0,
          cpl: ld > 0 ? sp / ld : 0,
        };
      }).sort((a, b) => b.spend - a.spend);
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, since, until, adsets: merged });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client adsets] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 3) CREATIVES (ads) rollup
  // GET /api/clients/:idOrSlug/creatives?since&until
  // Returns per-creative {id, name, status, adsetId, adsetName, campaignId, campaignName, imageUrl, videoId, impressions, clicks, spend, leads, ...}
  // ============================================================
  router.get("/clients/:idOrSlug/creatives", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const { since, until } = parseWindow(req);
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const creativeRows = await db
        .select()
        .from(adsCreatives)
        .where(eq(adsCreatives.clientId, client.id));
      const insightRows = await db
        .select({
          adId: adsInsights.adId,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
          conversions: sql<number>`coalesce(sum(${adsInsights.conversions}),0)::int`,
          reach: sql<number>`coalesce(sum(${adsInsights.reach}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, since),
          lte(adsInsights.date, until),
        ))
        .groupBy(adsInsights.adId);
      const byAd = new Map(insightRows.map((r) => [r.adId ?? "", r]));
      const adsetNames = new Map<string, string>();
      const an = await db.select({ id: adsAdsets.id, name: adsAdsets.name }).from(adsAdsets).where(eq(adsAdsets.clientId, client.id));
      for (const a of an) adsetNames.set(a.id, a.name);
      const campaignNames = new Map<string, string>();
      const cn = await db.select({ id: adsCampaigns.id, name: adsCampaigns.name }).from(adsCampaigns).where(eq(adsCampaigns.clientId, client.id));
      for (const c of cn) campaignNames.set(c.id, c.name);
      const merged = creativeRows.map((cr) => {
        const m: any = byAd.get(cr.id) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0, conversions: 0, reach: 0 };
        const imp = Number(m.impressions);
        const clk = Number(m.clicks);
        const sp = Number(m.spend);
        const ld = Number(m.leads);
        const raw: any = cr.raw ?? {};
        // The Meta sync stores the ad row with the creative NESTED (fields=
        // "...,creative{thumbnail_url,image_url,...}") — the thumbnail lives at
        // raw.creative.*, not at the top level, which is why every card
        // rendered imageless. Keep the flat fallbacks for older rows.
        const creative: any = raw.creative ?? {};
        const imageUrl: string | null = creative.image_url ?? creative.thumbnail_url ?? raw.image_url ?? raw.picture ?? raw.thumbnail_url ?? null;
        const videoId: string | null = creative.video_id ?? raw.video_id ?? null;
        return {
          id: cr.id,
          name: cr.name,
          status: cr.status ?? "unknown",
          adsetId: cr.adsetId,
          adsetName: cr.adsetId ? adsetNames.get(cr.adsetId) ?? null : null,
          campaignId: cr.campaignId,
          campaignName: cr.campaignId ? campaignNames.get(cr.campaignId) ?? null : null,
          adAccountId: cr.adAccountId,
          imageUrl,
          videoId,
          impressions: imp, clicks: clk, spend: sp, leads: ld,
          conversions: Number(m.conversions),
          reach: Number(m.reach),
          ctr: imp > 0 ? clk / imp : 0,
          cpc: clk > 0 ? sp / clk : 0,
          cpm: imp > 0 ? (sp / imp) * 1000 : 0,
          cpl: ld > 0 ? sp / ld : 0,
        };
      }).sort((a, b) => b.spend - a.spend);
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, since, until, creatives: merged });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client creatives] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 4) ORGANIC POSTS + insights
  // GET /api/clients/:idOrSlug/organic?since&until
  // Returns per-post: {id, message, postType, createdTime, permalinkUrl, fullPicture, reactions, comments, shares, postImpressions, postEngagedUsers, videoViews, engagementRate}
  // ============================================================
  router.get("/clients/:idOrSlug/organic", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    parseWindow(req); // window kept for symmetry, but organic posts aren't bucketed by day
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      // First, posts directly tagged with this client.
      let posts = await db
        .select()
        .from(organicPosts)
        .where(eq(organicPosts.clientId, client.id));
      // Fallback: include any organic posts whose pageId is mapped to this
      // client (catches the case where posts were synced before the
      // mapping got a clientId, or for orphan mappings).
      if (posts.length === 0) {
        const mappedPages = await db
          .select({ pageId: adsAccountMappings.pageId })
          .from(adsAccountMappings)
          .where(eq(adsAccountMappings.clientId, client.id));
        const pageIds = Array.from(new Set(mappedPages.map((m) => m.pageId).filter(Boolean) as string[]));
        if (pageIds.length > 0) {
          const orCond = or(...pageIds.map((p) => eq(organicPosts.pageId, p)));
          if (orCond) {
            posts = await db.select().from(organicPosts).where(orCond);
          }
        }
      }
      // Pull insights for these posts in one go
      const postIds = posts.map((p) => p.id);
      let metrics: any[] = [];
      if (postIds.length > 0) {
        metrics = await db
          .select()
          .from(organicPostInsights)
          .where(inArray(organicPostInsights.postId, postIds));
      }
      const byPost = new Map<string, Record<string, number>>();
      for (const m of metrics) {
        const row = byPost.get(m.postId) ?? {};
        row[m.metric] = Number(m.value);
        byPost.set(m.postId, row);
      }
      const merged = posts.map((p) => {
        const m = byPost.get(p.id) ?? {};
        const impressions = m["post_impressions"] ?? m["post_impressions_unique"] ?? 0;
        const engaged = m["post_engaged_users"] ?? m["post_engaged_fan"] ?? 0;
        const reactions = m["post_reactions_by_type_total"] ?? m["post_clicks"] ?? 0;
        const comments = m["comments"] ?? m["post_comments"] ?? 0;
        const shares = m["shares"] ?? m["post_shares"] ?? 0;
        const clicks = m["post_clicks"] ?? 0;
        const videoViews = m["post_video_views"] ?? m["video_views"] ?? 0;
        const engRate = impressions > 0 ? engaged / impressions : 0;
        const raw: any = p.raw ?? {};
        return {
          id: p.id,
          pageId: p.pageId,
          message: p.message ?? p.story ?? "",
          postType: p.postType ?? "unknown",
          createdTime: p.createdTime,
          permalinkUrl: p.permalinkUrl,
          fullPicture: p.fullPicture,
          reactions, comments, shares, clicks, videoViews,
          impressions, engaged,
          engagementRate: engRate,
          score: (reactions * 1) + (comments * 3) + (shares * 5) + (clicks * 2),
          metadata: raw,
        };
      }).sort((a, b) => Number(b.createdTime ? new Date(b.createdTime).getTime() : 0) - Number(a.createdTime ? new Date(a.createdTime).getTime() : 0));
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, posts: merged });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client organic] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 5) ALERTS feed
  // GET /api/clients/:idOrSlug/alerts
  // Returns: {client, alerts: [{id, severity, title, description, metric, currentValue, thresholdValue, recommendation, entityType, entityId, status, createdAt}]}
  // ============================================================
  // GET /clients/alerts/summary — alertas ABIERTAS agrupadas por cliente, para
  // el grid de Clientes (badge por card + orden alertados-primero). Un solo
  // fetch para toda la cartera. Registrada ANTES de /clients/:idOrSlug/alerts.
  router.get("/clients/alerts/summary", async (_req, res) => {
    const rows = await db
      .select({ clientId: adsAlerts.clientId, severity: adsAlerts.severity, title: adsAlerts.title, createdAt: adsAlerts.createdAt })
      .from(adsAlerts)
      .where(and(isNotNull(adsAlerts.clientId), inArray(adsAlerts.status, ["pending", "acknowledged"])))
      .orderBy(desc(adsAlerts.createdAt))
      .limit(1000);
    const out: Record<string, { total: number; critical: number; warn: number; top: string }> = {};
    for (const r of rows) {
      const id = r.clientId!;
      const e = out[id] ?? { total: 0, critical: 0, warn: 0, top: r.title };
      e.total += 1;
      if (r.severity === "critical") e.critical += 1;
      else if (r.severity === "warn") e.warn += 1;
      // rows llegan por createdAt desc → la primera crítica manda como "top".
      if (r.severity === "critical" && e.critical === 1) e.top = r.title;
      out[id] = e;
    }
    res.json(out);
  });

  router.get("/clients/:idOrSlug/alerts", async (req, res) => {
    const { idOrSlug } = req.params;
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const rows = await db
        .select()
        .from(adsAlerts)
        .where(and(
          eq(adsAlerts.clientId, client.id),
          inArray(adsAlerts.status, ["pending", "acknowledged"] as any),
        ))
        .orderBy(sql`${adsAlerts.createdAt} DESC`)
        .limit(50);
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, alerts: rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client alerts] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 6) AUDIENCE breakdown
  // GET /api/clients/:idOrSlug/audience?since&until
  // Returns aggregated breakdown from ads_insights.raw (or as a fallback
  // returns empty arrays so the UI renders "Sin datos" rather than crashing).
  // ============================================================
  router.get("/clients/:idOrSlug/audience", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const { since, until } = parseWindow(req);
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });

      // Preferred source: the audience_demographics snapshot populated by the
      // Meta breakdowns pass (age/gender/publisher_platform/device). Falls back
      // to the legacy ads_insights.raw tally below only if the snapshot is empty.
      const demo = await db
        .select({
          dimension: audienceDemographics.dimension,
          key: audienceDemographics.dimKey,
          impressions: audienceDemographics.impressions,
          clicks: audienceDemographics.clicks,
          spend: audienceDemographics.spend,
          leads: audienceDemographics.leads,
          reach: audienceDemographics.reach,
          periodSince: audienceDemographics.periodSince,
          periodUntil: audienceDemographics.periodUntil,
        })
        .from(audienceDemographics)
        .where(eq(audienceDemographics.clientId, client.id));
      if (demo.length > 0) {
        // The snapshot covers the last sync's window, NOT the caller's since/until
        // (it's a current-state snapshot, not a time-range query). Report the
        // snapshot's real period so the UI doesn't mislabel it with the request
        // window it didn't actually apply.
        const periodSince = demo.map((d) => d.periodSince).filter(Boolean).sort()[0] ?? null;
        const periodUntil = demo.map((d) => d.periodUntil).filter(Boolean).sort().at(-1) ?? null;
        const pick = (dim: string) =>
          demo
            .filter((d) => d.dimension === dim)
            .map((d) => {
              const impressions = Number(d.impressions ?? 0);
              const clicks = Number(d.clicks ?? 0);
              const spend = Number(d.spend ?? 0);
              const leads = Number(d.leads ?? 0);
              return {
                key: d.key,
                impressions,
                clicks,
                spend,
                leads,
                reach: Number(d.reach ?? 0),
                ctr: impressions > 0 ? clicks / impressions : 0,
                cpc: clicks > 0 ? spend / clicks : 0,
                cpl: leads > 0 ? spend / leads : 0,
              };
            })
            .sort((a, b) => b.impressions - a.impressions);
        return res.json({
          client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency },
          since: periodSince ?? since,
          until: periodUntil ?? until,
          source: "demographics",
          age: pick("age"),
          gender: pick("gender"),
          platform: pick("publisher_platform"),
          device: pick("device"),
        });
      }

      // Legacy fallback for clients whose demographics snapshot hasn't synced
      // yet: aggregate from ads_insights.raw where Meta sometimes stores
      // age/gender breakdowns. Returns empty arrays when nothing matches.
      const rows = await db
        .select({
          raw: adsInsights.raw,
          impressions: adsInsights.impressions,
          clicks: adsInsights.clicks,
          spend: adsInsights.spend,
          leads: adsInsights.leads,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, since),
          lte(adsInsights.date, until),
        ))
        .limit(2000);
      // Tally age/gender from raw breakdown if present
      const ageBuckets = new Map<string, { impressions: number; clicks: number; spend: number; leads: number }>();
      const genders = new Map<string, { impressions: number; clicks: number; spend: number; leads: number }>();
      const platforms = new Map<string, { impressions: number; clicks: number; spend: number; leads: number }>();
      const devices = new Map<string, { impressions: number; clicks: number; spend: number; leads: number }>();
      for (const r of rows) {
        const raw: any = r.raw ?? {};
        const ageBreakdown = raw.age_breakdown ?? raw.age ?? raw.age_gender_breakdown;
        if (Array.isArray(ageBreakdown)) {
          for (const a of ageBreakdown) {
            const k = a.age_range ?? a.age ?? "unknown";
            const cur = ageBuckets.get(String(k)) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
            cur.impressions += Number(a.impressions ?? r.impressions ?? 0);
            cur.clicks += Number(a.clicks ?? r.clicks ?? 0);
            cur.spend += Number(a.spend ?? r.spend ?? 0);
            cur.leads += Number(a.leads ?? r.leads ?? 0);
            ageBuckets.set(String(k), cur);
          }
        }
        const genderBreakdown = raw.gender_breakdown ?? raw.gender;
        if (Array.isArray(genderBreakdown)) {
          for (const a of genderBreakdown) {
            const k = a.gender ?? "unknown";
            const cur = genders.get(String(k)) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
            cur.impressions += Number(a.impressions ?? r.impressions ?? 0);
            cur.clicks += Number(a.clicks ?? r.clicks ?? 0);
            cur.spend += Number(a.spend ?? r.spend ?? 0);
            cur.leads += Number(a.leads ?? r.leads ?? 0);
            genders.set(String(k), cur);
          }
        }
        const pubBreakdown = raw.publisher_platform_breakdown ?? raw.publisher_platform;
        if (Array.isArray(pubBreakdown)) {
          for (const a of pubBreakdown) {
            const k = a.publisher_platform ?? a.platform ?? "unknown";
            const cur = platforms.get(String(k)) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
            cur.impressions += Number(a.impressions ?? r.impressions ?? 0);
            cur.clicks += Number(a.clicks ?? r.clicks ?? 0);
            cur.spend += Number(a.spend ?? r.spend ?? 0);
            cur.leads += Number(a.leads ?? r.leads ?? 0);
            platforms.set(String(k), cur);
          }
        }
        const devBreakdown = raw.device_platform_breakdown ?? raw.device_platform;
        if (Array.isArray(devBreakdown)) {
          for (const a of devBreakdown) {
            const k = a.device_platform ?? a.device ?? "unknown";
            const cur = devices.get(String(k)) ?? { impressions: 0, clicks: 0, spend: 0, leads: 0 };
            cur.impressions += Number(a.impressions ?? r.impressions ?? 0);
            cur.clicks += Number(a.clicks ?? r.clicks ?? 0);
            cur.spend += Number(a.spend ?? r.spend ?? 0);
            cur.leads += Number(a.leads ?? r.leads ?? 0);
            devices.set(String(k), cur);
          }
        }
      }
      const toArray = (m: Map<string, any>) => Array.from(m.entries()).map(([k, v]) => ({
        key: k,
        ...v,
        ctr: v.impressions > 0 ? v.clicks / v.impressions : 0,
        cpc: v.clicks > 0 ? v.spend / v.clicks : 0,
        cpl: v.leads > 0 ? v.spend / v.leads : 0,
      })).sort((a, b) => b.spend - a.spend);
      res.json({
        client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency },
        since, until,
        age: toArray(ageBuckets),
        gender: toArray(genders),
        platform: toArray(platforms),
        device: toArray(devices),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client audience] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  // 7) FUNNEL
  // GET /api/clients/:idOrSlug/funnel?since&until
  // Returns {impressions, clicks, landingVisits, leads, conversions,
  //   conversionRateClickToLead, conversionRateLeadToSale, ...}
  // landingVisits falls back to clicks*0.6 if absent in raw.
  // ============================================================
  router.get("/clients/:idOrSlug/funnel", dashCache, async (req, res) => {
    const { idOrSlug } = req.params;
    const { since, until } = parseWindow(req);
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const [agg] = await db
        .select({
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
          conversions: sql<number>`coalesce(sum(${adsInsights.conversions}),0)::int`,
          conversionValue: sql<string>`coalesce(sum(${adsInsights.conversionValue})::numeric, 0::numeric)`,
          reach: sql<number>`coalesce(sum(${adsInsights.reach}),0)::int`,
        })
        .from(adsInsights)
        .where(and(
          eq(adsInsights.clientId, client.id),
          gte(adsInsights.date, since),
          lte(adsInsights.date, until),
        ));
      const impressions = Number(agg?.impressions ?? 0);
      const clicks = Number(agg?.clicks ?? 0);
      const leads = Number(agg?.leads ?? 0);
      const conversions = Number(agg?.conversions ?? 0);
      const spend = Number(agg?.spend ?? 0);
      const revenue = Number(agg?.conversionValue ?? 0);
      // Landing visits: estimate as 60% of clicks (industry standard) since
      // the platform doesn't always report landing-page views in insights.
      const landingVisits = Math.round(clicks * 0.6);
      const data = {
        impressions,
        clicks,
        landingVisits,
        leads,
        conversions,
        spend,
        revenue,
        reach: Number(agg?.reach ?? 0),
        rates: {
          ctr: impressions > 0 ? clicks / impressions : 0,
          clickToLanding: clicks > 0 ? landingVisits / clicks : 0,
          landingToLead: landingVisits > 0 ? leads / landingVisits : 0,
          clickToLead: clicks > 0 ? leads / clicks : 0,
          leadToSale: leads > 0 ? conversions / leads : 0,
          clickToSale: clicks > 0 ? conversions / clicks : 0,
        },
        cpls: {
          cpc: clicks > 0 ? spend / clicks : 0,
          cpl: leads > 0 ? spend / leads : 0,
          cpa: conversions > 0 ? spend / conversions : 0,
          roas: spend > 0 ? revenue / spend : 0,
        },
      };
      res.json({ client: { id: client.id, slug: client.slug, name: client.name, currency: client.currency }, since, until, funnel: data });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client funnel] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  //   PUBLIC DASHBOARD MANAGEMENT (admin-only)
  //   ------------------------------------
  //   The agency creates a public link for a client. The link is a
  //   /public/dashboards/:slug URL the client can open without a login.
  //   No expiration by design — revoke by deleting the row or toggling
  //   `enabled` to false.
  // ============================================================

  function randomSlug(bytes = 16): string {
    // URL-safe random string. Uses Node's built-in crypto.
    // Imported at top of file; no require() because the runtime is ESM.
    return randomBytes(bytes).toString("base64url");
  }

  // POST /api/clients/:idOrSlug/public-dashboard
  // body: { label?: string }
  // returns: { id, slug, url, enabled, createdAt }
  router.post("/clients/:idOrSlug/public-dashboard", async (req, res) => {
    const { idOrSlug } = req.params;
    const { label } = (req.body ?? {}) as { label?: string };
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      // One active public dashboard per client. If one already exists,
      // return it instead of creating a duplicate.
      const [existing] = await db
        .select()
        .from(publicDashboards)
        .where(eq(publicDashboards.clientId, client.id));
      if (existing) {
        return res.json({
          id: existing.id,
          slug: existing.slug,
          url: `${panelUrl()}/public/dashboards/${existing.slug}`,
          enabled: existing.enabled,
          label: existing.label,
          createdAt: existing.createdAt,
        });
      }
      // Resolve the companyId via the first mapping for this client.
      // Fall back to the LMTM OS company if the client has no mapping yet.
      const [mappingRow] = await db
        .select({ companyId: adsAccountMappings.companyId })
        .from(adsAccountMappings)
        .where(eq(adsAccountMappings.clientId, client.id))
        .limit(1);
      const companyId = mappingRow?.companyId ?? "00000000-0000-4000-8000-000000000001";
      const [created] = await db
        .insert(publicDashboards)
        .values({
          clientId: client.id,
          companyId,
          slug: randomSlug(),
          label: label ?? client.name,
          enabled: true,
          createdByUserId: req.actor && "userId" in req.actor ? req.actor.userId : null,
        })
        .returning();
      res.status(201).json({
        id: created.id,
        slug: created.slug,
        url: `${panelUrl()}/public/dashboards/${created.slug}`,
        enabled: created.enabled,
        label: created.label,
        createdAt: created.createdAt,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[public-dashboard create] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /api/clients/:idOrSlug/public-dashboard
  // returns: { id, slug, url, enabled, label, createdAt, lastViewedAt } | null
  router.get("/clients/:idOrSlug/public-dashboard", async (req, res) => {
    const { idOrSlug } = req.params;
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const [row] = await db.select().from(publicDashboards).where(eq(publicDashboards.clientId, client.id));
      if (!row) return res.json(null);
      res.json({
        id: row.id,
        slug: row.slug,
        url: `${panelUrl()}/public/dashboards/${row.slug}`,
        enabled: row.enabled,
        label: row.label,
        createdAt: row.createdAt,
        lastViewedAt: row.lastViewedAt,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[public-dashboard get] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // PATCH /api/clients/:idOrSlug/public-dashboard
  // body: { enabled?: boolean, label?: string }
  router.patch("/clients/:idOrSlug/public-dashboard", async (req, res) => {
    const { idOrSlug } = req.params;
    const { enabled, label } = (req.body ?? {}) as { enabled?: boolean; label?: string };
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const updates: Record<string, unknown> = {};
      if (typeof enabled === "boolean") updates.enabled = enabled;
      if (typeof label === "string") updates.label = label;
      if (Object.keys(updates).length === 0) return res.json({ ok: true, noop: true });
      const [updated] = await db
        .update(publicDashboards)
        .set(updates)
        .where(eq(publicDashboards.clientId, client.id))
        .returning();
      if (!updated) return res.status(404).json({ error: "no public dashboard for this client" });
      res.json({ ok: true, slug: updated.slug, enabled: updated.enabled, label: updated.label });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[public-dashboard patch] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // DELETE /api/clients/:idOrSlug/public-dashboard
  // Revokes the link.
  router.delete("/clients/:idOrSlug/public-dashboard", async (req, res) => {
    const { idOrSlug } = req.params;
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      const result = await db.delete(publicDashboards).where(eq(publicDashboards.clientId, client.id));
      res.json({ ok: true, deleted: true       });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[public-dashboard delete] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ============================================================
  //   BULK SYNC — sync ALL mappings for a client
  //   ------------------------------------
  //   POST /api/clients/:idOrSlug/sync
  //   body: { jobs?: Array<"campaigns"|"adsets"|"ads"|"insights"|"organic">, since?, until? }
  //   returns: { client, results: [{ mappingId, label, adAccountId, status, ... }] }
  //
  //   This is the endpoint the ClientDashboard "Sincronizar" button
  //   should call. It iterates every ad_account_mapping for the client
  //   and runs the requested jobs sequentially with a 1s sleep between
  //   ad accounts to stay under Meta's per-app rate limit.
  // ============================================================
  router.post("/clients/:idOrSlug/sync", async (req, res) => {
    const { idOrSlug } = req.params;
    const body = (req.body ?? {}) as {
      jobs?: Array<"campaigns" | "adsets" | "ads" | "insights" | "organic">;
      since?: string;
      until?: string;
      force?: boolean;
    };
    const jobs = body.jobs && body.jobs.length > 0 ? body.jobs : ["campaigns", "adsets", "ads", "insights", "organic"];
    try {
      const client = await resolveClient(idOrSlug, db);
      if (!client) return res.status(404).json({ error: "client not found" });
      // Cooldown (pedido 27/7): si este cliente+rango ya se sincronizó hace
      // poco, no volver a pegarle a Meta/Google — el dato ya está en la DB y
      // el usuario espera minutos por nada. `force: true` lo saltea.
      const cdKey = `${client.id}:${body.since ?? ""}:${body.until ?? ""}`;
      const last = syncCooldowns.get(cdKey);
      if (!body.force && last && Date.now() - last < SYNC_COOLDOWN_MS) {
        const min = Math.ceil((SYNC_COOLDOWN_MS - (Date.now() - last)) / 60_000);
        return res.json({
          client: { id: client.id, slug: client.slug, name: client.name },
          cached: true,
          mappings: -1,
          results: [],
          note: `Sincronizado hace poco — datos ya frescos (próximo sync en ~${min} min, o forzalo).`,
        });
      }
      const mappings = await db
        .select({
          id: adsAccountMappings.id,
          adAccountId: adsAccountMappings.adAccountId,
          pageId: adsAccountMappings.pageId,
          label: adsAccountMappings.label,
          connectionId: adsAccountMappings.connectionId,
        })
        .from(adsAccountMappings)
        .where(eq(adsAccountMappings.clientId, client.id));
      if (mappings.length === 0) {
        return res.json({
          client: { id: client.id, slug: client.slug, name: client.name },
          mappings: 0,
          results: [],
          note: "No mappings for this client. Use the picker at /connect-ads.",
        });
      }
      const sinceDate = body.since ? new Date(body.since) : new Date(Date.now() - 365 * 24 * 60 * 60 * 1000);
      const untilDate = body.until ? new Date(body.until) : new Date();
      const since = sinceDate.toISOString().slice(0, 10);
      const until = untilDate.toISOString().slice(0, 10);
      const results: any[] = [];
      // For each mapping, run jobs sequentially. Between mappings, sleep 2s.
      for (const m of mappings) {
        // A mapping whose connection was deleted/replaced (connection_id NULL
        // after the SET NULL FK) can't be synced — no token. Skip it; the user
        // re-links it in /connect-ads.
        if (!m.connectionId) {
          results.push({ mappingId: m.id, label: m.label, adAccountId: m.adAccountId, job: "all", status: "skipped", note: "mapping has no connection (re-link in Conectar ad account)", startedAt: new Date(), completedAt: new Date() });
          continue;
        }
        for (const job of jobs) {
          const startedAt = new Date();
          try {
            const opts = { jobName: job, connectionId: m.connectionId, mappingId: m.id, since: sinceDate, until: untilDate };
            let n = 0;
            if (job === "campaigns") n = await adsAggregator.syncCampaigns(db, opts);
            else if (job === "adsets") n = await adsAggregator.syncAdsets(db, opts);
            else if (job === "ads") n = await adsAggregator.syncCreatives(db, opts);
            else if (job === "insights") n = await adsAggregator.syncInsights(db, opts);
            else if (job === "organic") n = await adsAggregator.syncOrganic(db, opts);
            results.push({ mappingId: m.id, label: m.label, adAccountId: m.adAccountId, job, status: "completed", recordsSynced: n, startedAt, completedAt: new Date() });
            console.log(`[bulk-sync] ${client.slug} ${m.label} ${job} -> ${n}`);
          } catch (e) {
            const msg = e instanceof Error ? e.message : String(e);
            const cause = e instanceof Error ? (e as any).cause : null;
            const causeMsg = cause ? (cause instanceof Error ? cause.message : String(cause)) : null;
            const full = causeMsg ? `${msg} | cause: ${causeMsg}` : msg;
            results.push({ mappingId: m.id, label: m.label, adAccountId: m.adAccountId, job, status: "failed", error: full.slice(0, 500), startedAt, completedAt: new Date() });
            console.log(`[bulk-sync] ${client.slug} ${m.label} ${job} FAILED: ${full.slice(0, 200)}`);
          }
          // Brief pause between jobs within the same account
          await new Promise((r) => setTimeout(r, 500));
        }
        // 2s pause between ad accounts
        await new Promise((r) => setTimeout(r, 2000));
      }
      const total = results.reduce((acc, r) => acc + (r.recordsSynced ?? 0), 0);
      const failed = results.filter((r) => r.status === "failed").length;
      // Marcar el cooldown y tirar el micro-cache de lecturas de este cliente
      // para que el panel vea el dato recién sincronizado.
      syncCooldowns.set(cdKey, Date.now());
      invalidateMicroCache(`/${client.slug}/`);
      invalidateMicroCache(client.id);
      res.json({
        client: { id: client.id, slug: client.slug, name: client.name },
        mappings: mappings.length,
        since, until,
        jobs,
        ok: failed === 0,
        totalRecords: total,
        failedCount: failed,
        results,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[client bulk-sync] failed", idOrSlug, msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // ── ClickUp sync ────────────────────────────────────────────────
  // POST /api/clients/:id/clickup/sync — detect the 3 standard lists
  // (Redes Sociales, Produção de video, Enfoque Técnico) and persist
  // their IDs on the client row. Also sets the folder ID for the
  // dashboard button.
  router.post("/clients/:id/clickup/sync", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const result = await detectClientClickUpLists(db, row.id);
      // Sync the Customer Brain so it picks up the (now-detected) Enfoque Técnico doc.
      await refreshClientBrain(db, row.id).catch((e) => console.warn("[clickup-sync] brain refresh failed:", e));
      res.json(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[clickup-sync]", row.id, msg);
      res.status(500).json({ error: msg });
    }
  });

  // POST /api/clients/:id/clickup/enfoque-tecnico/refresh — fetch
  // the Enfoque Técnico list contents and cache them.
  router.post("/clients/:id/clickup/enfoque-tecnico/refresh", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const result = await refreshEnfoqueTecnicoContext(db, row.id);
      // Push the freshly-fetched Enfoque Técnico into the Customer Brain.
      await refreshClientBrain(db, row.id).catch((e) => console.warn("[clickup-enfoque-refresh] brain refresh failed:", e));
      res.json(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[clickup-enfoque-refresh]", row.id, msg);
      res.status(500).json({ error: msg });
    }
  });

  // GET /api/clients/:id/clickup/enfoque-tecnico — get cached
  // Enfoque Técnico context (auto-refreshes if stale).
  router.get("/clients/:id/clickup/enfoque-tecnico", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const opts = { forceRefresh: req.query.forceRefresh === "true", maxAgeMs: req.query.maxAgeMs ? Number(req.query.maxAgeMs) : undefined };
      const result = await getEnfoqueTecnicoContext(db, row.id, opts);
      res.json(result);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[clickup-enfoque-get]", row.id, msg);
      res.status(500).json({ error: msg });
    }
  });

  // GET /api/clients/:id/assets?refrescar=1 — el kit de marca que el equipo arma en Drive (carpetas «Assets_<cliente>»), por grupo.
  router.get("/clients/:id/assets", async (req, res) => {
    const c = await resolveClient(String(req.params.id), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    const { indiceDrive } = await import("../services/guia-contenido.js");
    const { kitDeMarca } = await import("../services/assets-marca.js");
    const { indice, error } = await indiceDrive(db, c.id, req.query.refrescar === "1");
    if (!indice) return res.status(502).json({ error: `No se pudo leer Drive: ${error ?? "sin datos"}` });
    res.json({ kit: kitDeMarca(indice), leidoAt: indice.generadoAt, aviso: error ?? null });
  });
  // La miniatura de un archivo de ESE cliente (tipografías y algunos SVG no tienen: 404).
  router.get("/clients/:id/assets/:fileId/miniatura", async (req, res) => {
    const c = await resolveClient(String(req.params.id), db);
    const fileId = String(req.params.fileId);
    const { archivoDelCliente } = await import("../services/guia-contenido.js");
    if (!c || !/^[A-Za-z0-9_-]{10,80}$/.test(fileId) || !(await archivoDelCliente(db, c.id, fileId))) return res.status(404).json({ error: "not found" });
    const { bajarDeDrive, miniaturaDeDrive } = await import("../services/contenido-drive.js");
    // La miniatura de Drive pierde la transparencia (un logo blanco queda un bloque blanco): los PNG y SVG chicos se achican acá.
    const propia = req.query.transparente === "1"
      ? await bajarDeDrive(fileId).then(async ({ bytes }) => ({ bytes: await (await import("sharp")).default(bytes).resize(320, 320, { fit: "inside" }).png().toBuffer(), mime: "image/png" })).catch(() => null)
      : null;
    const m = propia ?? await miniaturaDeDrive(fileId, 320).catch(() => null);
    if (!m) return res.status(404).json({ error: "sin miniatura" });
    res.set({ "Content-Type": m.mime, "Cache-Control": "private, max-age=86400" }).send(m.bytes);
  });

  // PUT /api/clients/:id/enfoque { markdown } — el Enfoque Técnico editado en LMTM-OS (plan 30/11, etapa 5). Desde ahí
  // el documento de ClickUp deja de leerse para ese cliente; con texto vacío se vuelve a ClickUp. Solo admin.
  router.put("/clients/:id/enfoque", async (req, res) => {
    assertAdminEmpresa(req);
    const id = String(req.params.id);
    const [c] = await db.select({ id: clients.id }).from(clients).where(/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(id) ? eq(clients.id, id) : eq(clients.slug, id)).limit(1);
    if (!c) return res.status(404).json({ error: "client not found" });
    if (typeof req.body?.markdown !== "string" || req.body.markdown.length > 400_000) return res.status(400).json({ error: "Falta el texto, o es demasiado largo." });
    const { guardarEnfoquePropio } = await import("../services/clickup-sync.js");
    res.json(await guardarEnfoquePropio(db, c.id, req.body.markdown));
  });

  // ── WhatsApp alerts ──────────────────────────────────────────────
  // PUT /api/clients/:id/notify — set the WhatsApp number that receives
  // this client's automated alerts. Stored in clients.metadata.notifyWhatsapp.
  router.put("/clients/:id/notify", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    const raw = (req.body?.whatsapp ?? "").toString().trim();
    const metadata = { ...(row.metadata ?? {}), notifyWhatsapp: raw || undefined };
    if (!raw) delete (metadata as Record<string, unknown>).notifyWhatsapp;
    await db.update(clients).set({ metadata, updatedAt: new Date() }).where(eq(clients.id, row.id));
    res.json({ ok: true, notifyWhatsapp: raw || null });
  });

  // POST /api/clients/:id/alerts/run — compute + deliver this client's alerts now.
  router.post("/clients/:id/alerts/run", async (req, res) => {
    const { id: idOrSlug } = req.params;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(idOrSlug);
    const condition = isUuid ? eq(clients.id, idOrSlug) : eq(clients.slug, idOrSlug);
    const [row] = await db.select().from(clients).where(condition);
    if (!row) return res.status(404).json({ error: "client not found" });
    const alerts = await generateClientAlerts(db, row.id);
    let delivery: { estado: string; motivo?: string } | null = null;
    if (alerts.length > 0) {
      const icon = (s: string) => (s === "critical" ? "🔴" : s === "warn" ? "🟠" : "🔵");
      const body = [`*Alertas — ${row.name}*`, "", ...alerts.map((a) => `${icon(a.severity)} *${a.title}*\n${a.description}\n→ ${a.recommendation}`)].join("\n");
      // Disparo MANUAL: alguien apreto el boton, tiene que salir. Nivel 5 (no
      // tiene tope) y la clave lleva la hora para que el dedupe de 24h no
      // bloquee un reenvio pedido a proposito. Igual queda registrado.
      delivery = await avisarAlEquipo(db, {
        origen: "alertas-cliente (manual)",
        nivel: 5,
        clave: `alertas-manual:${row.slug}:${Date.now()}`,
        clientId: row.id,
        texto: body,
      });
    }
    res.json({
      client: row.slug,
      alerts,
      delivered: delivery?.estado === "enviado",
      teamConfigured: delivery?.estado !== "error",
      deliveryError: delivery?.motivo ?? null,
    });
  });

  // POST /api/clients/alerts/run-all — run the alert sweep across all clients.
  router.post("/clients/alerts/run-all", async (_req, res) => {
    const result = await runClientAlerts(db);
    res.json(result);
  });

  // POST /api/clients/whatsapp/test — send a message to the team alerts number,
  // to verify the WhatsApp gateway can deliver end-to-end. Optional body
  // { text } overrides the default test message.
  router.post("/clients/whatsapp/test", async (req, res) => {
    const custom = typeof req.body?.text === "string" ? req.body.text.trim() : "";
    const text = custom || `🔔 *LMTM-OS — mensaje de prueba*\nEl gateway de WhatsApp está funcionando. Las alertas de las cuentas llegarán a este número.\n\n${new Date().toLocaleString("es-AR", { timeZone: "America/Argentina/Buenos_Aires" })}`;
    // Prueba del gateway: nivel 5 + clave con timestamp, asi probar dos veces
    // seguidas funciona de verdad en vez de caer en el dedupe.
    const r = await avisarAlEquipo(db, {
      origen: "prueba-gateway",
      nivel: 5,
      clave: `prueba:${Date.now()}`,
      texto: text,
    });
    res
      .status(r.estado === "enviado" ? 200 : 502)
      .json({ ok: r.estado === "enviado", error: r.motivo ?? null, estado: r.estado });
  });

  // (Rediseño B3) El reporte semanal a ClickUp (/clients/:id/report/run y
  // /clients/reports/run-all) se retiró: el informe de la semana sale de
  // /api/informes, con números de `metricas` y auditado.

  // POST /api/clients/reports/run-monthly — 30-day monthly report sweep.
  router.post("/clients/reports/run-monthly", async (_req, res) => {
    const { runMonthlyClientReports } = await import("../services/agency-ops.js");
    res.json(await runMonthlyClientReports(db));
  });

  // POST /api/clients/portfolio/brief — cross-client brief (delivers to LMTM_TEAM_WHATSAPP).
  router.post("/clients/portfolio/brief", async (_req, res) => {
    res.json(await runPortfolioBrief(db));
  });

  // ── Intelligence layer ───────────────────────────────────────────
  // GET /api/clients/:id/intel — combined intelligence panel payload.
  router.get("/clients/:id/intel", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });

    // Extra ClickUp fields for the Enfoque Técnico deep-link.
    const [detail] = await db.select({
      clickupListEnfoqueTecnicoId: clients.clickupListEnfoqueTecnicoId,
      metadata: clients.metadata,
    }).from(clients).where(eq(clients.id, row.id)).limit(1);

    // Auto-sync Enfoque Técnico into the brain if stale (> 30 min since last update).
    const [enfoqueEntry] = await db.select({ updatedAt: clientMemory.updatedAt })
      .from(clientMemory)
      .where(and(eq(clientMemory.clientId, row.id), eq(clientMemory.key, "enfoque-tecnico")))
      .limit(1);
    if (!enfoqueEntry || Date.now() - enfoqueEntry.updatedAt.getTime() > 30 * 60 * 1000) {
      await refreshClientBrain(db, row.id).catch(() => {});
    }

    const [score, brain, opps, feedback, content] = await Promise.all([
      getLatestScore(db, row.id),
      getClientBrain(db, row.id),
      listOpportunities(db, row.id),
      listFeedback(db, { clientId: row.id }),
      topContent(db, row.id, 8),
    ]);

    const teamId = (detail?.metadata?.clickupTeamId as string | undefined) ?? null;
    const docId = detail?.clickupListEnfoqueTecnicoId ?? null;
    const enfoqueTecnicoUrl = teamId && docId ? `https://app.clickup.com/${teamId}/v/dc/${docId}` : null;

    res.json({ client: { id: row.id, slug: row.slug, name: row.name, enfoqueTecnicoUrl }, score, brain, opportunities: opps, feedback, topContent: content });
  });

  router.get("/clients/:id/score", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json({ latest: await getLatestScore(db, row.id), history: await getScoreHistory(db, row.id) });
  });
  router.post("/clients/:id/score/run", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(scoreVisible(await computeClientScore(db, row.id)));
  });
  router.post("/clients/:id/brain/refresh", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(await refreshClientBrain(db, row.id));
  });
  router.post("/clients/:id/opportunities/run", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(await generateClientOpportunities(db, row.id));
  });

  // GET /api/clients/:id/opportunities — list the suggestions (including any
  // already materialized to an issue, so the UI can link back).
  router.get("/clients/:id/opportunities", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const list = await listOpportunities(db, row.id);
    res.json({
      client: { id: row.id, slug: row.slug, name: row.name },
      opportunities: list.map((o) => ({
        id: o.id,
        kind: o.kind,
        title: o.title,
        rationale: o.rationale,
        suggestedAction: o.suggestedAction,
        priority: o.priority,
        status: o.status,
        convertedIssueId: o.convertedIssueId,
        convertedAt: o.convertedAt?.toISOString() ?? null,
        createdAt: o.createdAt.toISOString(),
      })),
    });
  });

  // POST /api/clients/:id/sheets/refresh — re-run Drive auto-detection for the
  // client's planning Sheet. Returns candidates + the auto-picked mapping.
  router.post("/clients/:id/sheets/refresh", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const r = await autoDetectClientSheet(db, row.id);
      res.json({
        ok: true,
        spreadsheetId: r.spreadsheetId,
        source: r.source,
        candidates: r.candidates,
        error: r.error ?? null,
      });
    } catch (e) {
      res.status(500).json({ ok: false, spreadsheetId: null, error: e instanceof Error ? e.message : String(e) });
    }
  });

  // PUT /api/clients/:id/sheets — operator override of the Sheet mapping.
  router.put("/clients/:id/sheets", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const id = typeof (req.body as { spreadsheetId?: unknown })?.spreadsheetId === "string"
      ? (req.body as { spreadsheetId: string }).spreadsheetId.trim()
      : "";
    if (!id) return res.status(400).json({ ok: false, error: "spreadsheetId required" });
    await setClientSheet(db, row.id, id);
    res.json({ ok: true, spreadsheetId: id });
  });

  // DELETE /api/clients/:id/sheets — clear the mapping.
  router.delete("/clients/:id/sheets", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    await clearClientSheet(db, row.id);
    res.json({ ok: true });
  });
  router.post("/clients/:id/content/rebuild", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(await rebuildClientContent(db, row.id));
  });

  // ── Competitors + content generation (pauta vs posteo) ───────────────────
  router.get("/clients/:id/competitors", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const rows = await db.select().from(competitors).where(eq(competitors.clientId, row.id)).orderBy(competitors.name);
    res.json({ competitors: rows });
  });

  // GET /clients/:id/competencia — el cliente contra sus competidores: lo último que publicaron, la mejor de cada
  // uno, los ángulos que les rinden y él no usa, y los términos que trabajan en su web. Solo lectura.
  router.get("/clients/:id/competencia", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const { competenciaDeCliente } = await import("../services/competencia-cliente.js");
      res.json(await competenciaDeCliente(db, row.id, 30));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // GET /clients/:id/radiografia — cómo consigue clientes el cliente y cada competidor, canal por canal (plan 26/11).
  router.get("/clients/:id/radiografia", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const { radiografiaDeCliente } = await import("../services/radiografia.js");
      res.json(await radiografiaDeCliente(db, row.id));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // GET /clients/:id/radiografia/:host — un sitio con toda su evidencia. Solo los sitios de ese cliente.
  router.get("/clients/:id/radiografia/:host", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const { radiografiaDeSitio, sitioParaMostrar, sitiosDeCliente } = await import("../services/radiografia.js");
      if (!(await sitiosDeCliente(db, row.id)).has(req.params.host)) return res.status(404).json({ error: "Ese sitio no es del cliente ni de sus competidores." });
      const sitio = await radiografiaDeSitio(db, req.params.host);
      res.json({ sitio: sitio ? sitioParaMostrar(sitio) : null });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // POST /clients/:id/radiografia/:host/analizar — «Analizar ahora». Arranca y vuelve: tarda de segundos a minutos.
  router.post("/clients/:id/radiografia/:host/analizar", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const { radiografiarAhora, sitiosDeCliente } = await import("../services/radiografia.js");
    const url = (await sitiosDeCliente(db, row.id)).get(req.params.host);
    if (!url) return res.status(404).json({ error: "Ese sitio no es del cliente ni de sus competidores." });
    if (!radiografiarAhora(db, req.params.host, url)) return res.status(409).json({ error: "Ya hay una radiografía corriendo. Probá en unos minutos." });
    res.status(202).json({ ok: true });
  });

  // POST /clients/:id/radiografia/:host/informe — el informe escrito, a pedido: es una llamada al modelo.
  router.post("/clients/:id/radiografia/:host/informe", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    try {
      const { escribirInforme, sitiosDeCliente } = await import("../services/radiografia.js");
      if (!(await sitiosDeCliente(db, row.id)).has(req.params.host)) return res.status(404).json({ error: "Ese sitio no es del cliente ni de sus competidores." });
      const r = await escribirInforme(db, req.params.host);
      if (!r.ok) return res.status(422).json({ error: r.mensaje });
      res.json({ informe: r.informe });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.post("/clients/:id/competitors", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const companyId = await resolveCompanyId(db, row.id);
    if (!companyId) return res.status(400).json({ error: "client has no company" });
    const b = req.body ?? {};
    if (!b.name || typeof b.name !== "string") return res.status(400).json({ error: "name required" });
    const [created] = await db.insert(competitors).values({
      companyId, clientId: row.id, name: b.name.trim(),
      fbPageUrl: b.fbPageUrl ?? null, igHandle: b.igHandle ?? null, website: b.website ?? null,
      notes: b.notes ?? null, sampleAds: Array.isArray(b.sampleAds) ? b.sampleAds : [],
    }).returning();
    res.status(201).json(created);
  });

  router.patch("/clients/:id/competitors/:cid", async (req, res) => {
    const b = req.body ?? {};
    const update: Record<string, unknown> = { updatedAt: new Date() };
    for (const k of ["name", "fbPageUrl", "igHandle", "website", "notes"]) if (k in b) update[k] = b[k];
    if ("sampleAds" in b && Array.isArray(b.sampleAds)) update.sampleAds = b.sampleAds;
    const [row] = await db.update(competitors).set(update).where(eq(competitors.id, req.params.cid)).returning();
    if (!row) return res.status(404).json({ error: "competitor not found" });
    res.json(row);
  });

  router.delete("/clients/:id/competitors/:cid", async (req, res) => {
    await db.delete(competitors).where(eq(competitors.id, req.params.cid));
    res.status(204).end();
  });

  // ── Baúl de Ganchos ─────────────────────────────────────────────────────────
  // Reusable hook vault: the client's own hooks + global hooks of its niche.

  router.get("/clients/:id/hooks", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const list = await db.select().from(hooks)
      .where(or(eq(hooks.clientId, row.id), row.industry ? and(isNull(hooks.clientId), eq(hooks.niche, row.industry)) : sql`false`))
      .orderBy(desc(hooks.pinned), desc(hooks.timesUsed), desc(hooks.createdAt)).limit(500);
    res.json({ client: { id: row.id, slug: row.slug, name: row.name }, hooks: list });
  });

  router.post("/clients/:id/hooks", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const b = req.body ?? {};
    const text = typeof b.text === "string" ? b.text.trim() : "";
    if (!text) return res.status(400).json({ error: "missing text" });
    const [created] = await db.insert(hooks).values({
      clientId: b.global === true ? null : row.id,
      niche: typeof b.niche === "string" && b.niche.trim() ? b.niche.trim() : row.industry,
      text,
      sourceKind: typeof b.sourceKind === "string" ? b.sourceKind : "manual",
      sourceRef: typeof b.sourceRef === "string" ? b.sourceRef : null,
      format: typeof b.format === "string" ? b.format : null,
      views: Number.isFinite(Number(b.views)) && b.views != null ? Number(b.views) : null,
    }).returning();
    res.status(201).json(created);
  });

  // "Usar este": bumps the counter so the vault ranks proven hooks first.
  router.post("/hooks/:id/use", async (req, res) => {
    const [row] = await db.update(hooks)
      .set({ timesUsed: sql`${hooks.timesUsed} + 1` })
      .where(eq(hooks.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "hook not found" });
    res.json(row);
  });

  router.patch("/hooks/:id", async (req, res) => {
    const b = req.body ?? {};
    const update: Record<string, unknown> = {};
    for (const k of ["text", "niche", "format", "sourceRef"]) if (typeof b[k] === "string") update[k] = b[k];
    if (typeof b.pinned === "boolean") update.pinned = b.pinned;
    if (!Object.keys(update).length) return res.status(400).json({ error: "nothing to update" });
    const [row] = await db.update(hooks).set(update).where(eq(hooks.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "hook not found" });
    res.json(row);
  });

  router.delete("/hooks/:id", async (req, res) => {
    await db.delete(hooks).where(eq(hooks.id, req.params.id));
    res.status(204).end();
  });

  // ── Semáforo master de pauta (pedido 18/7) ─────────────────────────────────
  // Un tablero: cada cliente con pauta en verde/amarillo/rojo (salud de pauta
  // minada a diario) + sus oportunidades abiertas + texto listo para reenviar
  // al cliente (copy-paste, sale del análisis estratégico determinista).
  // ── Licitaciones de Mercado Público (pedido 22/7) ─────────────────────────
  router.get("/licitaciones", async (req, res) => {
    assertAdminEmpresa(req);
    try {
      const { listarLicitaciones } = await import("../services/licitaciones.js");
      const estados = typeof req.query.estado === "string" && req.query.estado
        ? req.query.estado.split(",")
        : ["util", "candidata"];
      res.json({ licitaciones: await listarLicitaciones(db, estados) });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.patch("/licitaciones/:codigo", async (req, res) => {
    assertAdminEmpresa(req);
    try {
      const { marcarLicitacion } = await import("../services/licitaciones.js");
      const b = (req.body ?? {}) as { estado?: string; relevancia?: string };
      if (!["util", "descartada", "candidata"].includes(b.estado ?? "")) {
        return res.status(400).json({ error: "estado debe ser util | descartada | candidata" });
      }
      const ok = await marcarLicitacion(db, req.params.codigo, b.estado as "util" | "descartada" | "candidata", b.relevancia);
      if (!ok) return res.status(404).json({ error: "licitación no encontrada" });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.post("/licitaciones/sync", async (req, res) => {
    assertAdminEmpresa(req);
    try {
      const { syncLicitaciones } = await import("../services/licitaciones.js");
      res.json(await syncLicitaciones(db));
    } catch (e) {
      res.status(502).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // (Rediseño B3) La cartera vieja (cada cliente contra el ideal de su rubro)
  // se retiró: GET /api/cartera la sirve ahora decisiones/cartera.ts, con
  // `metricas` y el objetivo de cada cliente.

  // ── Embudo de WhatsApp ──────────────────────────────────────────────────
  // El reporte con el que se decide qué apagar: cuánto mandó cada módulo y
  // cuánto se descartó. Antes del embudo esto no se podía ni preguntar.
  router.get("/ops/wa/ruido", async (req, res) => {
    try {
      const { reporteDeRuido } = await import("../services/wa-embudo.js");
      const dias = Math.min(Math.max(Number(req.query.dias) || 7, 1), 90);
      const filas = await reporteDeRuido(db, dias);
      const porOrigen = new Map<string, Record<string, number>>();
      for (const f of filas) {
        const o = porOrigen.get(f.origen) ?? {};
        o[f.estado] = f.n;
        porOrigen.set(f.origen, o);
      }
      res.json({
        dias,
        total: filas.reduce((a, f) => a + f.n, 0),
        porOrigen: [...porOrigen.entries()]
          .map(([origen, estados]) => ({
            origen,
            estados,
            total: Object.values(estados).reduce((a, b) => a + b, 0),
          }))
          .sort((a, b) => b.total - a.total),
      });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Fuerza el digest ahora. El camino normal es que viaje en el resumen de
  // las 9:00 (avisos/resumen.ts); esto es para probarlo y para vaciar la cola a mano.
  router.post("/ops/wa/digest", async (_req, res) => {
    try {
      const { enviarDigest } = await import("../services/wa-embudo.js");
      res.json(await enviarDigest(db));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Re-corre el vigilante de salud a demanda (además del tick diario) — útil
  // tras cambiar la fórmula o mapear cuentas, para refrescar el triage ya.
  router.post("/ops/vigilantes/salud/run", async (_req, res) => {
    try {
      const { runVigilanteSaludCliente } = await import("../services/vigilantes.js");
      res.json(await runVigilanteSaludCliente(db));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Estado de la cartera para el dashboard principal: semáforo y la serie de
  // 30 días. Lo accionable (la cola humana y las alertas que vivían acá) se
  // mudó a Hoy (GET /api/hoy), con su plata y su botón (rediseño B2).
  // El pulso de la agencia para Operación. El semáforo de cartera (triage de
  // plan-accion) y /growth/triage se retiraron en el rediseño B3: la Cartera
  // (GET /api/cartera) ordena por plata en riesgo contra el objetivo de cada
  // cliente, no contra el ideal del rubro.
  router.get("/dashboard/accion", microCache(2 * 60_000), async (_req, res) => {
    try {
      // Serie diaria de TODA la cartera (30 días) para los gráficos.
      const serie = await db.select({
        date: adsInsights.date,
        spend: sql<string>`coalesce(sum(${adsInsights.spend}),0)`,
        leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
      }).from(adsInsights)
        .where(gte(adsInsights.date, new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10)))
        .groupBy(adsInsights.date).orderBy(adsInsights.date);
      res.json({ serie: serie.map((s) => ({ date: String(s.date), spend: Number(s.spend), leads: s.leads })) });
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Triage general rojo/amarillo/verde (pedido 20/7): la vista principal de
  // Growth. Cada cliente con sus problemas y su plan corto para salir del rojo.
  // B3 lo había retirado; vuelve en la fase C.
  router.get("/growth/triage", async (_req, res) => {
    try {
      const { triageGrowth } = await import("../services/plan-accion.js");
      res.json(await triageGrowth(db));
    } catch (e) {
      res.status(500).json({ error: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.get("/growth/semaforo-pauta", async (_req, res) => {
    const { accountScores: scores, opportunities: opps } = await import("@paperclipai/db");
    const { clienteReal } = await import("../services/intel-common.js");
    const { OPORTUNIDAD_CERRADA, semaforoDe } = await import("../services/semaforo-pauta.js");
    const activos = await db.select({ id: clients.id, name: clients.name, slug: clients.slug, industry: clients.industry })
      .from(clients).where(clienteReal());
    const hoy = new Date(Date.now() - 3 * 86_400_000).toISOString().slice(0, 10);
    const scoreRows = await db.select().from(scores).where(gte(scores.date, hoy)).orderBy(desc(scores.date));
    const latest = new Map<string, number | null>();
    // Un cliente SIN pauta puntúa 0 y se pintaba de rojo junto a los que sí
    // tienen pauta andando mal: 40 de 58 en rojo con 0/100 (18/8). No es lo
    // mismo "la pauta va mal" que "no hay pauta" — el segundo no es un problema
    // a atender en Paid Media, es un cliente que no contrató el servicio.
    const sinPauta = new Set<string>();
    for (const s of scoreRows) {
      if (latest.has(s.clientId)) continue;
      latest.set(s.clientId, s.healthScore == null ? null : Number(s.healthScore));
      if ((s.components as { noAds?: boolean } | null)?.noAds === true) sinPauta.add(s.clientId);
    }
    const oppRows = await db.select({ clientId: opps.clientId, title: opps.title, priority: opps.priority })
      .from(opps).where(notInArray(opps.status, [...OPORTUNIDAD_CERRADA])).orderBy(desc(opps.priority)).limit(300);
    const oppsByClient = new Map<string, string[]>();
    for (const o of oppRows) {
      if (!o.clientId) continue;
      const arr = oppsByClient.get(o.clientId) ?? [];
      if (arr.length < 3) arr.push(o.title);
      oppsByClient.set(o.clientId, arr);
    }
    const rows = activos
      .filter((c) => latest.has(c.id))
      .map((c) => {
        // Sin pauta no hay score: un 0 se leía como "pauta pésima".
        const score = sinPauta.has(c.id) ? null : latest.get(c.id) ?? null;
        return {
          id: c.id, name: c.name, slug: c.slug, industry: c.industry,
          score,
          sinPauta: sinPauta.has(c.id),
          semaforo: semaforoDe(score, sinPauta.has(c.id)),
          oportunidades: oppsByClient.get(c.id) ?? [],
        };
      })
      .sort((a, b) => (a.score ?? 999) - (b.score ?? 999));
    res.json({ clientes: rows });
  });

  // ── Cotizado vs realizado (planilla del equipo × datos reales) ─────────────
  router.get("/growth/cotizado", async (req, res) => {
    try {
      const { cotizadoVsRealizado } = await import("../services/cotizado.js");
      const months = Number(req.query.months) || 1; // 3 = vista trimestral
      res.json(await cotizadoVsRealizado(db, { months }));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(502).json({ error: "No se pudo leer la planilla de cotizado", detail: msg.slice(0, 300) });
    }
  });

  // ── La cuenta del cliente (plan 21/11): trimestre, señal de cobro, salud ────
  // La ve el equipo (como cotizado vs realizado); el abono y la edición, solo admin. Guardado 10 min.
  router.get("/growth/cuenta", microCache(10 * 60_000), async (_req, res) => {
    try {
      const { cuentaCartera } = await import("../services/cuenta.js");
      res.json(await cuentaCartera(db));
    } catch (e) {
      res.status(502).json({ error: "No se pudo armar la cuenta", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });
  // ── La carga del calendario en LMTM-OS (plan 30/11, etapa 3) ──────────────
  // GET: el mes con todas las columnas. POST/PATCH: guarda un posteo, anota quién cambió qué y lo manda a ClickUp;
  // solo si el cliente tiene la carga propia prendida (services/calendario-propio.ts lo verifica).
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const idDeCliente = async (id: string) => (await db.select({ id: clients.id }).from(clients).where(UUID.test(id) ? eq(clients.id, id) : eq(clients.slug, id)).limit(1))[0]?.id ?? null;
  router.get("/clients/:id/calendario-propio", async (req, res) => {
    const clientId = await idDeCliente(req.params.id);
    if (!clientId) return res.status(404).json({ error: "client not found" });
    const { calendarioParaCargar } = await import("../services/calendario-propio.js");
    const d = await calendarioParaCargar(db, clientId, String(req.query.mes ?? ""));
    if (!d) return res.status(400).json({ error: "Mes inválido: usá AAAA-MM." });
    res.json(d);
  });
  router.get("/clients/:id/calendario-propio/:posteoId/cambios", async (req, res) => {
    const clientId = await idDeCliente(req.params.id);
    if (!clientId || !UUID.test(req.params.posteoId)) return res.status(404).json({ error: "not found" });
    const { historialDePosteo } = await import("../services/calendario-propio.js");
    res.json({ cambios: await historialDePosteo(db, clientId, req.params.posteoId) });
  });
  const guardarPosteoDe = async (req: Request, res: Response, posteoId: string | null) => {
    const clientId = await idDeCliente(String(req.params.id));
    if (!clientId || (posteoId && !UUID.test(posteoId))) return res.status(404).json({ error: "not found" });
    const actor = getActorInfo(req);
    const { guardarPosteo } = await import("../services/calendario-propio.js");
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await guardarPosteo(db, clientId, posteoId, {
      ...(typeof b.nombre === "string" ? { nombre: b.nombre } : {}), ...(typeof b.fecha === "string" ? { fecha: b.fecha } : {}),
      ...(b.campos && typeof b.campos === "object" ? { campos: Object.fromEntries(Object.entries(b.campos as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])) } : {}),
    }, actor.actorType === "agent" ? `agente:${actor.actorId}` : `tablero:${actor.actorId}`);
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.json(r);
  };
  router.delete("/clients/:id/calendario-propio/:posteoId", async (req, res) => {
    const clientId = await idDeCliente(req.params.id);
    if (!clientId || !UUID.test(req.params.posteoId)) return res.status(404).json({ error: "not found" });
    getActorInfo(req);
    const { quitarPosteo } = await import("../services/calendario-propio.js");
    const r = await quitarPosteo(db, clientId, req.params.posteoId);
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.json(r);
  });
  router.post("/clients/:id/calendario-propio", (req, res) => guardarPosteoDe(req, res, null));
  router.patch("/clients/:id/calendario-propio/:posteoId", (req, res) => guardarPosteoDe(req, res, req.params.posteoId));

  // Tareas de video y plan de marketing (etapa 5): `cual` es «videos» o «plan». Se edita solo en un cliente sin ClickUp.
  router.get("/clients/:id/listas/:cual", async (req, res) => {
    const { esLista, listaPropia } = await import("../services/listas-propias.js");
    const clientId = await idDeCliente(req.params.id);
    if (!clientId || !esLista(req.params.cual)) return res.status(404).json({ error: "not found" });
    res.json(await listaPropia(db, clientId, req.params.cual));
  });
  const guardarTareaDe = async (req: Request, res: Response, tareaId: string | null) => {
    const { esLista, guardarTarea } = await import("../services/listas-propias.js");
    const clientId = await idDeCliente(String(req.params.id));
    const cual = String(req.params.cual);
    if (!clientId || !esLista(cual)) return res.status(404).json({ error: "not found" });
    getActorInfo(req);
    const b = (req.body ?? {}) as Record<string, unknown>;
    const r = await guardarTarea(db, clientId, cual, tareaId, {
      ...(typeof b.nombre === "string" ? { nombre: b.nombre } : {}), ...(typeof b.estado === "string" ? { estado: b.estado } : {}), ...(typeof b.texto === "string" ? { texto: b.texto } : {}),
      ...(typeof b.vence === "string" || b.vence === null ? { vence: b.vence } : {}),
      ...(b.campos && typeof b.campos === "object" ? { campos: Object.fromEntries(Object.entries(b.campos as Record<string, unknown>).map(([k, v]) => [k, String(v ?? "")])) } : {}),
    });
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.json(r);
  };
  router.post("/clients/:id/listas/:cual", (req, res) => guardarTareaDe(req, res, null));
  router.patch("/clients/:id/listas/:cual/:tareaId", (req, res) => guardarTareaDe(req, res, req.params.tareaId));
  router.delete("/clients/:id/listas/:cual/:tareaId", async (req, res) => {
    const { esLista, quitarTarea } = await import("../services/listas-propias.js");
    const clientId = await idDeCliente(req.params.id);
    if (!clientId || !esLista(req.params.cual)) return res.status(404).json({ error: "not found" });
    getActorInfo(req);
    const r = await quitarTarea(db, clientId, req.params.cual, req.params.tareaId);
    if (!r.ok) return res.status(400).json({ error: r.motivo });
    res.json(r);
  });

  router.get("/clients/:id/cuenta", async (req, res) => {
    try {
      const { id } = req.params;
      const esUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
      const [c] = await db.select({ id: clients.id }).from(clients).where(esUuid ? eq(clients.id, id) : eq(clients.slug, id)).limit(1);
      if (!c) return res.status(404).json({ error: "client not found" });
      const { cuentaDeCliente, textoInformeTrimestral } = await import("../services/cuenta.js");
      const d = await cuentaDeCliente(db, c.id);
      // El abono es de finanzas: el equipo ve la cuenta, no lo que paga el cliente.
      let admin = true;
      try { assertAdminEmpresa(req); } catch { admin = false; }
      const visible = admin ? d : { ...d, abonoMes: null, margen: null };
      res.json({ ...visible, puedeEditar: admin, informe: textoInformeTrimestral(visible) });
    } catch (e) {
      res.status(502).json({ error: "No se pudo armar la cuenta", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // Carga del equipo: cuántas cuentas atiende cada persona y en qué rol
  // (columnas "Responsable de atención" de PLANILLA GENERAL).
  router.get("/growth/carga-equipo", async (_req, res) => {
    try {
      const { cargaEquipo } = await import("../services/cotizado.js");
      res.json(await cargaEquipo());
    } catch (e) {
      res.status(502).json({ error: "No se pudo leer la carga del equipo", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  router.get("/growth/responsables", async (_req, res) => {
    try {
      const { leerResponsables } = await import("../services/cotizado.js");
      res.json({ responsables: await leerResponsables() });
    } catch (e) {
      res.status(502).json({ error: "No se pudo leer la pestaña RESPONSABLES", detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) });
    }
  });

  // ── Centro de Inteligencia: intervenciones de los vigilantes ────────────────
  // Nivel 5 = crítico (WhatsApp) · 4 = atención (WA agrupado) · 3 = brief
  // diario · 2 = dashboard · 1 = historial. status: open|sent|resolved|dismissed.
  router.get("/growth/interventions", async (req, res) => {
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status.split(",") : ["open", "sent"];
    // Vencimiento por antigüedad: había 380 abiertas, 76 de más de un mes. Una
    // alerta de hace 30 días o ya se resolvió sola o dejó de importar, y en el
    // medio tapa a las de esta semana — que son las accionables. Mismo criterio
    // que "Para aprobar" y que las oportunidades (18/8).
    const VIGENCIA_DIAS = 21;
    const corte = new Date(Date.now() - VIGENCIA_DIAS * 86_400_000);
    const rows = await db.select().from(interventions)
      .where(and(inArray(interventions.status, status), gte(interventions.createdAt, corte)))
      .orderBy(desc(interventions.level), desc(interventions.updatedAt)).limit(120);
    res.json({ interventions: rows });
  });

  // Salud /100 de cada cliente (estampada a diario por el vigilante).
  router.get("/growth/salud-clientes", async (_req, res) => {
    const rows = await db.select({ id: clients.id, name: clients.name, slug: clients.slug, industry: clients.industry, metadata: clients.metadata })
      .from(clients).where(eq(clients.status, "active"));
    const out = rows.map((r) => {
      const salud = ((r.metadata as Record<string, unknown>)?.salud ?? null) as { score?: number; razones?: string[]; checkedAt?: string } | null;
      return { id: r.id, name: r.name, slug: r.slug, industry: r.industry, salud };
    }).sort((a, b) => (a.salud?.score ?? 999) - (b.salud?.score ?? 999));
    res.json({ clientes: out });
  });

  router.patch("/growth/interventions/:id", async (req, res) => {
    const next = (req.body as { status?: string } | null)?.status;
    if (!next || !["resolved", "dismissed", "open"].includes(next)) return res.status(400).json({ error: "status inválido (resolved|dismissed|open)" });
    const [row] = await db.update(interventions)
      .set({ status: next, updatedAt: new Date() })
      .where(eq(interventions.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "not found" });
    res.json(row);
  });

  // ── Tendencias ──────────────────────────────────────────────────────────────
  // Daily external news mined by the agents, tagged by content potential.
  // ?niche= filters to trends applicable to that niche (or untagged ones).

  router.get("/growth/trends", async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 60);
    const since = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    let list = await db.select().from(trends).where(gte(trends.day, since))
      .orderBy(desc(trends.day), desc(trends.createdAt)).limit(300);
    const niche = typeof req.query.niche === "string" ? req.query.niche.trim() : "";
    if (niche) list = list.filter((t) => trendMatchesIndustry(t.niches, niche));
    res.json({ since, trends: list });
  });

  router.post("/growth/trends", async (req, res) => {
    const b = req.body ?? {};
    const title = typeof b.title === "string" ? b.title.trim() : "";
    if (!title) return res.status(400).json({ error: "missing title" });
    const [created] = await db.insert(trends).values({
      day: typeof b.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(b.day) ? b.day : new Date().toISOString().slice(0, 10),
      title,
      url: typeof b.url === "string" ? b.url : null,
      source: typeof b.source === "string" ? b.source : null,
      tag: ["potencial-de-gancho", "explicativo", "ignorar"].includes(b.tag) ? b.tag : "potencial-de-gancho",
      niches: Array.isArray(b.niches) ? b.niches.map(String) : [],
      summary: typeof b.summary === "string" ? b.summary : null,
    }).returning();
    res.status(201).json(created);
  });

  router.patch("/growth/trends/:id", async (req, res) => {
    const b = req.body ?? {};
    const update: Record<string, unknown> = {};
    if (["potencial-de-gancho", "explicativo", "ignorar"].includes(b.tag)) update.tag = b.tag;
    if (Array.isArray(b.niches)) update.niches = b.niches.map(String);
    if (!Object.keys(update).length) return res.status(400).json({ error: "nothing to update" });
    const [row] = await db.update(trends).set(update).where(eq(trends.id, req.params.id)).returning();
    if (!row) return res.status(404).json({ error: "trend not found" });
    res.json(row);
  });

  // POST /clients/:id/content/generate — AI plan split into pauta vs posteo.
  router.post("/clients/:id/content/generate", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    res.json(await generateContentPlan(db, row.id));
  });

  // POST /growth/roundtable/run — manual trigger for the weekly growth
  // roundtable (normally fires automatically on LMTM_ROUNDTABLE_DOW).
  router.post("/growth/roundtable/run", async (_req, res) => {
    const { runGrowthRoundtable } = await import("../services/growth-roundtable.js");
    res.json(await runGrowthRoundtable(db));
  });

  // POST /growth/roundtable/followup — manual trigger for the monthly
  // close-the-loop digest (normally fires on the 1st).
  router.post("/growth/roundtable/followup", async (_req, res) => {
    const { runRoundtableFollowup } = await import("../services/growth-roundtable.js");
    res.json(await runRoundtableFollowup(db));
  });

  // POST /ops/alerts/run — manual trigger for the ads-alert sweep (normally
  // runs every 6h). Flushes any alert stuck at "pending" (e.g. from a
  // WhatsApp gateway outage) without waiting for the next cycle.
  router.post("/ops/alerts/run", async (_req, res) => {
    res.json(await runClientAlerts(db));
  });

  // GET /growth/overview — agency-wide growth panel: ad spend/leads trend,
  // weekly issue throughput, and the growth-roundtable debates + their
  // follow-up proposals (see services/growth-roundtable.ts — proposals are
  // real child issues via issues.parentId, not text-matched).
  router.get("/growth/overview", async (_req, res) => {
    try {
      const since30 = defaultSince();
      const since56 = new Date(Date.now() - 56 * 86_400_000);
      // Hoy está a medio sincronizar: en la tendencia se veía como una caída.
      // En Buenos Aires: de 21 a 24 h el día UTC ya es mañana.
      const hoyDia = diaLocal(new Date());
      const { clienteReal } = await import("../services/intel-common.js");

      // Independent reads — run concurrently (5 round-trips → 1).
      const [
        [activeClientsRow],
        currencyRows,
        spendRows,
        createdRows,
        doneRows,
        roundtables,
      ] = await Promise.all([
        // Sin clientes de prueba ni plantillas.
        db.select({ n: sql<number>`count(*)::int` }).from(clients).where(clienteReal()),
        db.selectDistinct({ currency: clients.currency }).from(clients).where(eq(clients.status, "active")),
        db.select({
          date: adsInsights.date,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0::numeric)`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        }).from(adsInsights).where(and(gte(adsInsights.date, since30), sql`${adsInsights.date} < ${hoyDia}`, cuentaEnPesos(adsInsights.adAccountId))).groupBy(adsInsights.date).orderBy(adsInsights.date),
        db.select({
          week: sql<string>`to_char(date_trunc('week', ${issues.createdAt}), 'YYYY-MM-DD')`,
          n: sql<number>`count(*)::int`,
        }).from(issues).where(gte(issues.createdAt, since56)).groupBy(sql`1`).orderBy(sql`1`),
        db.select({
          // completed_at, no updated_at: cualquier comentario sobre una tarea
          // cerrada la volvía a contar como cerrada esa semana.
          week: sql<string>`to_char(date_trunc('week', ${issues.completedAt}), 'YYYY-MM-DD')`,
          n: sql<number>`count(*)::int`,
        }).from(issues).where(and(eq(issues.status, "done"), gte(issues.completedAt, since56))).groupBy(sql`1`).orderBy(sql`1`),
        db.select({
          id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, createdAt: issues.createdAt,
        }).from(issues).where(sql`${issues.title} ilike '[MESA REDONDA]%'`).orderBy(desc(issues.createdAt)).limit(12),
      ]);

      // Current week's Monday (UTC) — matches Postgres date_trunc('week') bucket
      // keys (Monday-start), so "this week" lines up with a real bucket instead
      // of guessing with the last populated one (which could be a quiet week ago).
      const nowUtc = new Date();
      const dow = nowUtc.getUTCDay(); // 0=Sun..6=Sat
      const monday = new Date(Date.UTC(nowUtc.getUTCFullYear(), nowUtc.getUTCMonth(), nowUtc.getUTCDate() + (dow === 0 ? -6 : 1 - dow)));
      const currentWeek = monday.toISOString().slice(0, 10);

      const spendTrend = spendRows.map((r) => ({ date: String(r.date), spend: Number(r.spend), leads: Number(r.leads) }));
      const spend30d = spendTrend.reduce((a, r) => a + r.spend, 0);
      const leads30d = spendTrend.reduce((a, r) => a + r.leads, 0);

      const weekMap = new Map<string, { week: string; created: number; done: number }>();
      for (const r of createdRows) weekMap.set(r.week, { week: r.week, created: Number(r.n), done: 0 });
      for (const r of doneRows) {
        const existing = weekMap.get(r.week);
        if (existing) existing.done = Number(r.n);
        else weekMap.set(r.week, { week: r.week, created: 0, done: Number(r.n) });
      }
      const issuesThroughput = [...weekMap.values()].sort((a, b) => a.week.localeCompare(b.week));
      // Spend is summed across clients; it's only a meaningful single number if
      // they all bill in one currency. Report that currency (or null if mixed)
      // so the UI doesn't mislabel e.g. ARS totals as USD.
      const currencies = currencyRows.map((r) => r.currency).filter(Boolean);
      const spendCurrency = currencies.length === 1 ? currencies[0] : null;

      const roundtableIds = roundtables.map((r) => r.id);
      const proposalRows = roundtableIds.length ? await db.select({
        id: issues.id, identifier: issues.identifier, title: issues.title, status: issues.status, createdAt: issues.createdAt, parentId: issues.parentId,
      }).from(issues).where(inArray(issues.parentId, roundtableIds)).orderBy(desc(issues.createdAt)) : [];

      const roundtablesWithProposals = roundtables.map((rt) => ({
        ...rt,
        category: rt.title.replace(/^\[MESA REDONDA\]\s*/, ""),
        proposals: proposalRows.filter((p) => p.parentId === rt.id),
      }));

      res.json({
        kpis: {
          activeClients: Number(activeClientsRow?.n ?? 0),
          spend30d,
          leads30d,
          spendCurrency,
          issuesDoneThisWeek: weekMap.get(currentWeek)?.done ?? 0,
        },
        spendTrend,
        issuesThroughput,
        roundtables: roundtablesWithProposals,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[growth overview] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /growth/video-thumb?url= — resolve + proxy a video's preview image so
  // the niche panel shows thumbnails instead of bare links. TikTok/YouTube via
  // public oEmbed (no auth); Instagram via Meta's instagram_oembed (needs the
  // app's oEmbed Read feature — lights up once Meta perms are approved). We
  // proxy the bytes (same-origin, CSP-safe) and re-resolve every few hours so
  // IG's expiring CDN URLs stay fresh. Any miss → 404, UI falls back to the link.
  const videoThumbCache = new Map<string, { thumb: string | null; at: number }>();
  const VIDEO_THUMB_TTL_MS = 6 * 3600_000;
  const resolveVideoThumb = async (url: string): Promise<string | null> => {
    const cached = videoThumbCache.get(url);
    if (cached && Date.now() - cached.at < VIDEO_THUMB_TTL_MS) return cached.thumb;
    let thumb: string | null = null;
    try {
      if (/(youtube\.com|youtu\.be)/i.test(url)) {
        const m = url.match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([A-Za-z0-9_-]{11})/);
        if (m) thumb = `https://img.youtube.com/vi/${m[1]}/hqdefault.jpg`;
      } else if (/tiktok\.com/i.test(url)) {
        const r = await fetch(`https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`);
        if (r.ok) thumb = ((await r.json()) as { thumbnail_url?: string }).thumbnail_url ?? null;
      } else if (/instagram\.com/i.test(url)) {
        const appId = process.env.META_APP_ID?.trim();
        const appSecret = process.env.META_APP_SECRET?.trim();
        if (appId && appSecret) {
          const token = encodeURIComponent(`${appId}|${appSecret}`);
          const r = await fetch(`https://graph.facebook.com/v21.0/instagram_oembed?omitscript=true&fields=thumbnail_url&access_token=${token}&url=${encodeURIComponent(url)}`);
          if (r.ok) thumb = ((await r.json()) as { thumbnail_url?: string }).thumbnail_url ?? null;
        }
      }
    } catch {
      thumb = null;
    }
    videoThumbCache.set(url, { thumb, at: Date.now() });
    return thumb;
  };
  router.get("/growth/video-thumb", async (req, res) => {
    const url = typeof req.query.url === "string" ? req.query.url : "";
    if (!/^https?:\/\//.test(url)) return res.status(400).end();
    const thumb = await resolveVideoThumb(url);
    if (!thumb) return res.status(404).end();
    try {
      const img = await fetch(thumb);
      if (!img.ok) return res.status(404).end();
      res.setHeader("Content-Type", img.headers.get("content-type") ?? "image/jpeg");
      res.setHeader("Cache-Control", "public, max-age=21600");
      return res.end(Buffer.from(await img.arrayBuffer()));
    } catch {
      return res.status(404).end();
    }
  });

  // GET /growth/niches — per-niche intelligence: aggregated ads performance,
  // mined benchmark (avg vs best-quartile "ideal"), winning format, suggested
  // cross-niche experiment, top content and the niche's competitor landscape.
  // Same data the agents consume via get_niche_intel — one source of truth
  // (the learning engine) for humans and agents.
  router.get("/growth/niches", async (_req, res) => {
    try {
      const since30 = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const hoyNichos = diaLocal(new Date());
      const EXCLUDED = ["interno-test", "agencia-marketing"];

      const clientRows = await db.select({ id: clients.id, name: clients.name, slug: clients.slug, industry: clients.industry })
        .from(clients).where(and(eq(clients.status, "active"), isNotNull(clients.industry)));
      const byNiche = new Map<string, typeof clientRows>();
      for (const c of clientRows) {
        if (!c.industry || EXCLUDED.includes(c.industry)) continue;
        const arr = byNiche.get(c.industry) ?? [];
        arr.push(c);
        byNiche.set(c.industry, arr);
      }

      const [perClientRows, campaignRows, hookRows, trendRows, videoRefRows, allLearnings, topContentRows, compRows, syncLogRows] = await Promise.all([
        // Per-client × plataforma, 30 días completos — the cross-view: each
        // client vs its niche's achievable ideal (best quartile). Por plataforma
        // para comparar CTR solo en Meta y dejar afuera del costo por resultado
        // las conversiones dudosas de Google (7/10, ver desglosarPorCliente).
        db.select({
          clientId: adsInsights.clientId,
          platform: adsInsights.platform,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0)`,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        }).from(adsInsights)
          .innerJoin(clients, eq(adsInsights.clientId, clients.id))
          .where(and(gte(adsInsights.date, since30), sql`${adsInsights.date} < ${hoyNichos}`, cuentaEnPesos(adsInsights.adAccountId), eq(clients.status, "active"), isNotNull(clients.industry)))
          .groupBy(adsInsights.clientId, adsInsights.platform),
        // Best real campaigns of the niche (30d, min volume) — "qué funcionó".
        db.select({
          industry: clients.industry,
          clientName: clients.name,
          campaignName: adsInsights.campaignName,
          spend: sql<string>`coalesce(sum(${adsInsights.spend})::numeric, 0)`,
          impressions: sql<number>`coalesce(sum(${adsInsights.impressions}),0)::int`,
          clicks: sql<number>`coalesce(sum(${adsInsights.clicks}),0)::int`,
          leads: sql<number>`coalesce(sum(${adsInsights.leads}),0)::int`,
        }).from(adsInsights)
          .innerJoin(clients, eq(adsInsights.clientId, clients.id))
          // Solo Meta: una campaña de búsqueda de Google siempre gana por CTR.
          .where(and(gte(adsInsights.date, since30), sql`${adsInsights.date} < ${hoyNichos}`, eq(adsInsights.platform, "meta"), cuentaEnPesos(adsInsights.adAccountId), eq(clients.status, "active"), isNotNull(clients.industry), isNotNull(adsInsights.campaignName)))
          .groupBy(clients.industry, clients.name, adsInsights.campaignName)
          .having(sql`sum(${adsInsights.impressions}) >= 500`),
        // Ideas del baúl y tendencias del nicho (recién sembrados — crecen solos).
        db.select().from(hooks).where(isNotNull(hooks.niche)).orderBy(desc(hooks.pinned), desc(hooks.timesUsed)).limit(200),
        db.select().from(trends).orderBy(desc(trends.day)).limit(120),
        // Perfil de videos: referencias curadas de todos los clientes del nicho,
        // etiquetables con tipo (Blanda/VSL/Comercial/Engagement) y concepto
        // (Cinemático/UGC/...). Guían la creación de contenido en Super Redes.
        db.select({
          id: videoReferences.id,
          url: videoReferences.url,
          categorias: videoReferences.categorias,
          comentario: videoReferences.comentario,
          industry: clients.industry,
          clientName: clients.name,
        }).from(videoReferences)
          .innerJoin(clients, eq(videoReferences.clientId, clients.id))
          .where(and(eq(clients.status, "active"), isNotNull(clients.industry)))
          .orderBy(desc(videoReferences.createdAt)),
        db.select().from(learnings).where(inArray(learnings.scope, ["niche", "niche_benchmark", "niche_experiment", "niche_ads_format", "niche_actions"])),
        db.select({
          industry: clients.industry, clientName: clients.name,
          title: contentPerformance.title, format: contentPerformance.format,
          score: contentPerformance.score,
        }).from(contentPerformance)
          .innerJoin(clients, eq(contentPerformance.clientId, clients.id))
          .where(and(eq(clients.status, "active"), isNotNull(clients.industry)))
          .orderBy(desc(contentPerformance.score)).limit(200),
        db.select({ industry: clients.industry, name: competitors.name, clientName: clients.name })
          .from(competitors)
          .innerJoin(clients, eq(competitors.clientId, clients.id))
          .where(and(eq(clients.status, "active"), isNotNull(clients.industry))),
        // Latest per-client ads-autosync status: lets the panel tell a real
        // "sin pauta" (sync ok, 0 spend) from a sync error (token can't access
        // the account) instead of a silent false negative.
        db.select({ clientId: syncLogs.clientId, status: syncLogs.status, error: syncLogs.error })
          .from(syncLogs)
          .where(and(eq(syncLogs.jobName, "ads-autosync"), isNotNull(syncLogs.clientId)))
          .orderBy(desc(syncLogs.createdAt))
          .limit(500),
      ]);

      const { desglosarPorCliente } = await import("../services/learning-engine.js");
      const { conversionesDudosas, clientesEnOtraMoneda } = await import("../metricas/index.js");
      const otraMoneda = await clientesEnOtraMoneda(db);
      const industriaDe = new Map(clientRows.map((c) => [c.id, c.industry]));
      const filasCliente = perClientRows.filter((r) => r.clientId).map((r) => ({ ...r, clientId: r.clientId as string, industry: industriaDe.get(r.clientId as string) ?? null }));
      const desglose = new Map(desglosarPorCliente(filasCliente).map((d) => [d.clientId, d]));
      type Suma = { spend: number; impressions: number; leads: number; spendConfiable: number; metaImp: number; metaClicks: number };
      const sumar = (filas: typeof filasCliente): Suma => {
        const t: Suma = { spend: 0, impressions: 0, leads: 0, spendConfiable: 0, metaImp: 0, metaClicks: 0 };
        for (const r of filas) {
          const spend = Number(r.spend), leads = Number(r.leads), clicks = Number(r.clicks), imp = Number(r.impressions);
          t.spend += spend; t.impressions += imp;
          if (r.platform === "meta") { t.metaImp += imp; t.metaClicks += clicks; }
          if (!conversionesDudosas(r.platform, leads, clicks)) { t.leads += leads; t.spendConfiable += spend; }
        }
        return t;
      };
      const learningByNiche = (scope: string) =>
        new Map(allLearnings.filter((l) => l.scope === scope).map((l) => [l.scopeKey ?? "", l]));
      const benchmarks = learningByNiche("niche_benchmark");
      const formats = learningByNiche("niche");
      const adsFormats = learningByNiche("niche_ads_format");
      const experiments = learningByNiche("niche_experiment");
      const actionPlans = learningByNiche("niche_actions");

      // CTR de Meta (null sin Meta); resultados y costo por resultado sin las
      // conversiones dudosas de Google; inversión total.
      const perClient = new Map([...new Set(filasCliente.map((r) => r.clientId))].map((id) => {
        const t = sumar(filasCliente.filter((r) => r.clientId === id));
        return [id, {
          spend: t.spend, leads: t.leads, impressions: t.impressions,
          ctr: t.metaImp > 0 ? t.metaClicks / t.metaImp : null,
          cpl: desglose.get(id)?.cpl ?? null,
          leadsDudosos: desglose.get(id)?.leadsDudosos ?? false,
        }];
      }));

      const syncByClient = new Map<string, { status: string; error: string | null }>();
      for (const r of syncLogRows) {
        if (r.clientId && !syncByClient.has(r.clientId)) syncByClient.set(r.clientId, { status: r.status, error: r.error });
      }

      // Último radar por rubro (informe semanal del agente).
      const reportRows = await db.select().from(nicheReports).orderBy(desc(nicheReports.week), desc(nicheReports.updatedAt)).limit(100);
      const reportByNiche = new Map<string, { week: string; sections: unknown; updatedAt: Date }>();
      for (const r of reportRows) {
        if (!reportByNiche.has(r.niche)) reportByNiche.set(r.niche, { week: r.week, sections: r.sections, updatedAt: r.updatedAt });
      }

      const niches = [...byNiche.entries()].map(([niche, members]) => {
        const ids = new Set(members.map((m) => m.id));
        const agg = sumar(filasCliente.filter((r) => ids.has(r.clientId)));
        const bench = benchmarks.get(niche);
        const fmt = formats.get(niche);
        const fmtAds = adsFormats.get(niche);
        const exp = experiments.get(niche);
        const topCampaigns = campaignRows
          .filter((c) => c.industry === niche)
          .map((c) => {
            const cImp = Number(c.impressions);
            const cSpend = Number(c.spend);
            const cLeads = Number(c.leads);
            return {
              name: c.campaignName ?? "(sin nombre)", clientName: c.clientName,
              spend: cSpend, leads: cLeads,
              ctr: cImp > 0 ? Number(c.clicks) / cImp : 0,
              cpl: cLeads > 0 ? cSpend / cLeads : null,
            };
          })
          .sort((a, b) => b.ctr - a.ctr)
          .slice(0, 3);
        return {
          niche,
          clients: members.map((m) => ({ id: m.id, slug: m.slug, name: m.name, ads30d: perClient.get(m.id) ?? null, syncStatus: syncByClient.get(m.id) ?? null, monedaCuenta: otraMoneda.get(m.id) ?? null })),
          ads30d: {
            spend: agg.spend, leads: agg.leads,
            ctr: agg.metaImp > 0 ? agg.metaClicks / agg.metaImp : null,
            cpl: agg.leads > 0 ? agg.spendConfiable / agg.leads : null,
          },
          benchmark: bench ? { pattern: bench.pattern, evidence: bench.evidence } : null,
          winningFormat: fmt ? { pattern: fmt.pattern, evidence: fmt.evidence } : null,
          winningFormatAds: fmtAds ? { pattern: fmtAds.pattern, evidence: fmtAds.evidence } : null,
          experiment: exp ? { pattern: exp.pattern, evidence: exp.evidence } : null,
          actions: ((actionPlans.get(niche)?.evidence as { actions?: unknown[] } | null)?.actions ?? []),
          topCampaigns,
          hooks: hookRows.filter((h) => h.niche === niche).slice(0, 3)
            .map((h) => ({ text: h.text, format: h.format, timesUsed: h.timesUsed })),
          trends: trendRows.filter((t) => t.tag !== "ignorar" && (t.niches ?? []).includes(niche)).slice(0, 3)
            .map((t) => ({ title: t.title, tag: t.tag, url: t.url })),
          videoReferences: videoRefRows.filter((v) => v.industry === niche).slice(0, 12)
            .map((v) => ({ id: v.id, url: v.url, categorias: v.categorias ?? [], comentario: v.comentario, clientName: v.clientName })),
          topContent: topContentRows.filter((t) => t.industry === niche).slice(0, 5)
            .map((t) => ({ title: t.title, format: t.format, score: Number(t.score ?? 0), clientName: t.clientName })),
          competitors: compRows.filter((c) => c.industry === niche).slice(0, 15)
            .map((c) => ({ name: c.name, clientName: c.clientName })),
          // Radar accionable de la semana (informe de agente: análisis cruzado
          // + referentes externos con links + ideas con referencia + plan por
          // cliente). Pedido del equipo 2026-07-17: dirección, no solo datos.
          report: reportByNiche.get(niche) ?? null,
        };
      }).sort((a, b) => b.clients.length - a.clients.length);

      res.json({ niches });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[growth niches] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /clients/:id/video-references — perfil de videos del cliente: sus
  // referencias curadas con etiquetas (tipo + concepto). El panel del cliente
  // las etiqueta; refreshClientBrain deriva el perfil dominante al brain.
  router.get("/clients/:id/video-references", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const refs = await db.select({
      id: videoReferences.id, url: videoReferences.url,
      categorias: videoReferences.categorias, comentario: videoReferences.comentario,
    }).from(videoReferences).where(eq(videoReferences.clientId, row.id)).orderBy(desc(videoReferences.createdAt));
    res.json({ references: refs });
  });

  // PATCH /growth/video-references/:id — etiquetar una referencia de video con
  // el vocabulario del equipo: tipo (Blanda/VSL/Comercial/Engagement) y
  // concepto (Cinemático/UGC/Viral/...). Las etiquetas guían al agente al
  // crear contenido en Super Redes (videoRefsBlock las inyecta al prompt).
  router.patch("/growth/video-references/:id", async (req, res) => {
    const raw = (req.body as { categorias?: unknown } | null)?.categorias;
    if (!Array.isArray(raw)) return res.status(400).json({ error: "categorias (array) requerido" });
    const categorias = raw
      .filter((c): c is string => typeof c === "string")
      .map((c) => c.trim()).filter(Boolean).slice(0, 10)
      .map((c) => c.slice(0, 40));
    const [row] = await db.update(videoReferences)
      .set({ categorias })
      .where(eq(videoReferences.id, req.params.id))
      .returning({ id: videoReferences.id, categorias: videoReferences.categorias });
    if (!row) return res.status(404).json({ error: "referencia no encontrada" });
    res.json(row);
  });

  // POST /growth/niches/rename — rename a niche across every client that has it.
  // This is how you "edit" a niche as an entity: all its clients move together.
  // Blank `to` clears the niche on those clients. { from, to }.
  router.post("/growth/niches/rename", async (req, res) => {
    const from = typeof req.body?.from === "string" ? req.body.from.trim() : "";
    const toRaw = typeof req.body?.to === "string" ? req.body.to.trim() : "";
    if (!from) return res.status(400).json({ error: "missing 'from'" });
    const to = toRaw.length ? toRaw : null;
    const rows = await db.update(clients)
      .set({ industry: to, updatedAt: new Date() })
      .where(eq(clients.industry, from)).returning({ id: clients.id });
    res.json({ renamed: rows.length, from, to });
  });

  // GET /growth/readiness — onboarding/coverage matrix per active client. Makes
  // the system's own gaps visible (which clients are "dark": no Meta mapping →
  // empty dashboard, no rubro, no location, missing script/sheet) instead of
  // discovering them by accident. Pure DB, fast.
  router.get("/growth/readiness", async (_req, res) => {
    try {
      const rows = await db.select({
        id: clients.id, slug: clients.slug, name: clients.name,
        industry: clients.industry, metadata: clients.metadata,
        planillaExternalId: clients.planillaExternalId,
      }).from(clients).where(eq(clients.status, "active"));

      // Por plataforma: un mapeo SOLO de Google marcaba "Cuenta Meta ✓" y
      // escondía que al cliente le falta Meta entero (11/8).
      const mappingRows = await db.select({ clientId: adsAccountMappings.clientId, platform: adsAccountMappings.platform, adAccountId: adsAccountMappings.adAccountId, pageId: adsAccountMappings.pageId })
        .from(adsAccountMappings);
      const mapByClient = new Map<string, { adAccount: boolean; google: boolean; page: boolean }>();
      for (const m of mappingRows) {
        if (!m.clientId) continue;
        const e = mapByClient.get(m.clientId) ?? { adAccount: false, google: false, page: false };
        if (m.adAccountId && m.platform === "google") e.google = true;
        else if (m.adAccountId) e.adAccount = true;
        if (m.pageId) e.page = true;
        mapByClient.set(m.clientId, e);
      }
      const brainRows = await db.select({ clientId: clientMemory.clientId }).from(clientMemory)
        .where(inArray(clientMemory.kind, ["context", "fact"] as never));
      const brainSet = new Set(brainRows.map((r) => r.clientId));

      const clientsOut = rows.map((c) => {
        const meta = (c.metadata as Record<string, unknown> | null) ?? {};
        const map = mapByClient.get(c.id) ?? { adAccount: false, google: false, page: false };
        const checks = {
          metaAdAccount: map.adAccount,
          googleAdAccount: map.google,
          metaPage: map.page,
          rubro: c.industry != null,
          location: typeof meta.location === "string" && !!meta.location,
          sheetRedes: c.planillaExternalId != null,
          scriptRedes: typeof meta.redesScriptId === "string",
          sheetProduccion: typeof meta.produccionSheetId === "string",
          brain: brainSet.has(c.id),
        };
        const missing = Object.entries(checks).filter(([, v]) => !v).map(([k]) => k);
        // "Dark" = ninguna cuenta de pauta NI página → tablero vacío, sin datos.
        const dark = !checks.metaAdAccount && !checks.googleAdAccount && !checks.metaPage;
        const total = Object.keys(checks).length;
        return { id: c.id, slug: c.slug, name: c.name, industry: c.industry, checks, missing, dark, readyPct: Math.round(((total - missing.length) / total) * 100) };
      }).sort((a, b) => a.readyPct - b.readyPct);

      const totals = { clients: clientsOut.length, dark: clientsOut.filter((c) => c.dark).length } as Record<string, number>;
      for (const key of ["metaAdAccount", "googleAdAccount", "metaPage", "rubro", "location", "sheetRedes", "scriptRedes", "sheetProduccion", "brain"]) {
        totals[key] = clientsOut.filter((c) => (c.checks as Record<string, boolean>)[key]).length;
      }
      res.json({ totals, clients: clientsOut });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[growth readiness] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // POST /ops/action-outcomes/run — force the pause-outcome evaluation now
  // (normally daily). GET /growth/actions — the ledger with verdicts for the UI.
  router.post("/ops/action-outcomes/run", async (_req, res) => {
    const { evaluatePauseOutcomes } = await import("../services/action-outcomes.js");
    res.json(await evaluatePauseOutcomes(db));
  });
  router.get("/growth/actions", async (_req, res) => {
    try {
      const rows = await db.execute(sql`
        select aa.kind, aa.entity_type, aa.entity_id, aa.detail, aa.outcome, aa.created_at,
               c.name as client_name, a.name as agent_name
        from agent_actions aa
        left join clients c on c.id = aa.client_id
        left join agents a on a.id = aa.agent_id
        order by aa.created_at desc limit 100
      `);
      res.json({ actions: (rows as unknown as { rows: unknown[] }).rows });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /growth/profitability — per-client agent cost (from cost_events joined
  // through the issue's client) over 30d vs the client's monthly retainer, so
  // the agency sees which clients cost more in agent time than they pay for.
  // Margin only shown where a retainer is loaded (clients.monthly_retainer_cents).
  router.get("/growth/profitability", async (_req, res) => {
    try {
      const rows = await db.execute(sql`
        select c.id, c.name, c.currency, c.monthly_retainer_cents as retainer_cents,
               coalesce(sum(ce.cost_cents), 0)::bigint as agent_cost_cents,
               count(distinct ce.id)::int as cost_events
        from clients c
        left join issues i on i.client_id = c.id
        left join cost_events ce on ce.issue_id = i.id and ce.occurred_at >= now() - interval '30 days'
        where c.status = 'active'
        group by c.id, c.name, c.currency, c.monthly_retainer_cents
        order by coalesce(sum(ce.cost_cents),0) desc
      `);
      // postgres.js returns the array directly; node-postgres wraps it in {rows}.
      const list = (rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? (rows as unknown as Array<Record<string, unknown>>);
      const clients = list.map((r) => {
        const retainer = Number(r.retainer_cents ?? 0) / 100;
        const agentCost = Number(r.agent_cost_cents ?? 0) / 100;
        return {
          id: r.id, name: r.name, currency: r.currency,
          retainer, agentCostUsd: agentCost,
          margin: retainer > 0 ? retainer - agentCost : null,
          costEvents: Number(r.cost_events ?? 0),
        };
      });
      const anyRetainer = clients.some((c) => c.retainer > 0);
      res.json({ clients, retainersLoaded: anyRetainer, note: anyRetainer ? null : "Cargá los retainers (clients.monthly_retainer_cents) para ver margen; por ahora solo se muestra el costo de agentes." });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[profitability] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /growth/agent-efficiency — split of agent runs between REAL client work
  // and self-maintenance (recovery, productivity-review, liveness). Shows
  // whether the maxTurns fix reduced the recovery cascade and where effort goes.
  router.get("/growth/agent-efficiency", async (req, res) => {
    try {
      const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
      // ISO string, not Date: drizzle's execute + postgres.js can't serialize a
      // Date param ("must be of type string... Received an instance of Date").
      const since = new Date(Date.now() - days * 86_400_000).toISOString();
      const MAINT_KINDS = ["stranded_issue_recovery", "issue_productivity_review", "stale_active_run_evaluation", "harness_liveness_escalation"];
      const rows = await db.execute(sql`
        select coalesce(a.name, 'sistema') as agent,
               case when i.origin_kind in ${MAINT_KINDS} then 'maintenance' else 'real' end as bucket,
               count(*)::int as runs,
               count(*) filter (where r.status = 'failed')::int as failed
        from heartbeat_runs r
        left join issues i on i.id::text = r.context_snapshot->>'issueId'
        left join agents a on a.id = r.agent_id
        where r.started_at > ${since}
        group by 1, 2
      `);
      const list = (rows as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? (rows as unknown as Array<Record<string, unknown>>);
      let realRuns = 0, maintRuns = 0, failedRuns = 0;
      const byAgent = new Map<string, { agent: string; real: number; maintenance: number; failed: number }>();
      for (const r of list) {
        const agent = String(r.agent);
        const bucket = String(r.bucket);
        const runs = Number(r.runs);
        const failed = Number(r.failed);
        const e = byAgent.get(agent) ?? { agent, real: 0, maintenance: 0, failed: 0 };
        if (bucket === "maintenance") { e.maintenance += runs; maintRuns += runs; } else { e.real += runs; realRuns += runs; }
        e.failed += failed; failedRuns += failed;
        byAgent.set(agent, e);
      }
      const total = realRuns + maintRuns;
      res.json({
        days,
        totals: { total, realRuns, maintenanceRuns: maintRuns, failedRuns, maintenancePct: total > 0 ? Math.round((maintRuns / total) * 100) : 0, failedPct: total > 0 ? Math.round((failedRuns / total) * 100) : 0 },
        byAgent: [...byAgent.values()].sort((a, b) => (b.real + b.maintenance) - (a.real + a.maintenance)),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[agent-efficiency] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // POST /ops/publication/check — run the overdue-content check + WhatsApp now.
  // Add ?dry=1 to compute the buckets and return them WITHOUT sending WhatsApp,
  // so the new bucketing can be verified against live ClickUp without spamming.
  router.post("/ops/publication/check", async (req, res) => {
    const { runPublicationCheck, runInactivityCheck, runDiversificationCheck } = await import("../services/publication-monitor.js");
    const { runMakeHealthCheck } = await import("../services/make.js");
    const dryRun = req.query.dry != null;
    const publication = await runPublicationCheck(db, { dryRun });
    const inactivity = await runInactivityCheck(db, { dryRun });
    const diversification = await runDiversificationCheck(db, { dryRun });
    const make = await runMakeHealthCheck(db, { dryRun });
    res.json({ ...publication, inactivity, diversification, make });
  });

  // GET /growth/niches/:niche/sales-kit — commercial one-pager for prospecting
  // a new client in a niche where LMTM already delivers, grounded in real
  // benchmarks. Under the /growth auth boundary.
  router.get("/growth/niches/:niche/sales-kit", async (req, res) => {
    try {
      const { generateSalesKit } = await import("../services/sales-kit.js");
      const kit = await generateSalesKit(db, req.params.niche);
      if (!kit) return res.status(404).json({ error: "niche sin clientes activos" });
      res.json(kit);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.error("[sales-kit] failed", msg);
      res.status(500).json({ error: "Internal server error", detail: msg.slice(0, 500) });
    }
  });

  // GET /clients/:id/content-ideas — latest generated ideas (optionally ?kind=).
  router.get("/clients/:id/content-ideas", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const kind = typeof req.query.kind === "string" ? req.query.kind : null;
    const conds = [eq(contentIdeas.clientId, row.id)];
    if (kind === "pauta" || kind === "posteo") conds.push(eq(contentIdeas.kind, kind));
    const rows = await db.select().from(contentIdeas).where(and(...conds)).orderBy(desc(contentIdeas.createdAt)).limit(100);
    res.json({ ideas: rows });
  });

  // GET /clients/:id/content-ideas.csv — export the content plan as a spreadsheet.
  router.get("/clients/:id/content-ideas.csv", async (req, res) => {
    const row = await resolveClient(req.params.id, db);
    if (!row) return res.status(404).json({ error: "client not found" });
    const rows = await db.select().from(contentIdeas).where(eq(contentIdeas.clientId, row.id)).orderBy(contentIdeas.kind, desc(contentIdeas.createdAt)).limit(500);
    const esc = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const header = ["tipo", "formato", "titulo", "copy", "rationale", "fecha"];
    const lines = [header.join(",")];
    for (const r of rows) {
      lines.push([r.kind === "pauta" ? "Pauta" : "Posteo", r.format, r.title, r.copy, r.rationale, r.createdAt.toISOString().slice(0, 10)].map(esc).join(","));
    }
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${row.slug}-contenido.csv"`);
    res.send("﻿" + lines.join("\n"));
  });

  // GET /api/clients/ads/balances — current spend-cap headroom per Meta account.
  router.get("/clients/ads/balances", async (_req, res) => {
    res.json({ balances: await fetchAccountBalances(db) });
  });
  // POST /api/clients/ads/balance-check — run the low-balance check + WhatsApp now.
  router.post("/clients/ads/balance-check", async (req, res) => {
    const threshold = Number(req.body?.threshold) || undefined;
    res.json(await runBalanceCheck(db, threshold));
  });

  // POST /api/clients/ads/sync-all — sync campaigns+insights for every mapping
  // now (used to backfill clients whose data went stale). Optional body
  // { sinceDays } to widen the window. Runs under the /clients auth boundary.
  router.post("/clients/ads/sync-all", async (req, res) => {
    const sinceDays = Number(req.body?.sinceDays) || undefined;
    res.json(await runAllAdsSync(db, { sinceDays }));
  });

  // Cross-client / agency-wide intelligence runs (kept under /clients auth boundary).
  router.post("/clients/intel/scores", async (_req, res) => { res.json(await runClientScores(db)); });
  router.post("/clients/intel/audit", async (_req, res) => { res.json(await runOperationalAudit(db)); });
  router.post("/clients/intel/feedback", async (_req, res) => { res.json(await ingestFeedback(db)); });
  router.post("/clients/intel/learnings", async (_req, res) => { res.json(await mineLearnings(db)); });

  // POST /ops/learning/run — full mining pass now (formats orgánico+ads,
  // benchmarks, experiments) sin esperar el ciclo de 24h.
  router.post("/ops/learning/run", async (_req, res) => {
    const { runLearningPass } = await import("../services/learning-engine.js");
    res.json(await runLearningPass(db));
  });

  // POST /ops/content/push-ideas/run — backfill: TODAS las ideas de la DB a la
  // lista Super Redes de cada cliente (dedup por nombre; crea la lista si falta).
  router.post("/ops/content/push-ideas/run", async (_req, res) => {
    const { backfillIdeasToSuperRedes } = await import("../services/competitor-content.js");
    res.json(await backfillIdeasToSuperRedes(db));
  });

  const pruebasDeIdeas = new Map<string, Record<string, unknown>>();
  // POST /ops/ideas-v2/prueba { clientId, modelo? } — genera UNA idea con las reglas nuevas (02/12) para verla, sin guardarla ni
  // mandarla a ClickUp. Es la forma de probar antes de prender LMTM_IDEAS_V2 para un cliente.
  router.post("/ops/ideas-v2/prueba", async (req, res) => {
    assertAdminEmpresa(req);
    const id = String(req.body?.clientId ?? "");
    const [c] = await db.select({ id: clients.id, name: clients.name }).from(clients)
      .where(/^[0-9a-f-]{36}$/i.test(id) ? eq(clients.id, id) : eq(clients.slug, id)).limit(1);
    if (!c) return res.status(404).json({ error: "client not found" });
    // Son varias llamadas al modelo (2 a 5 minutos): corre de fondo y el resultado se lee con el GET de abajo.
    pruebasDeIdeas.set(c.id, { cliente: c.name, estado: "corriendo", desde: new Date().toISOString() });
    void import("../services/competitor-content.js")
      .then(({ generateDailyIdeaForClient }) => generateDailyIdeaForClient(db, c.id, { prueba: true, ...(typeof req.body?.modelo === "string" ? { modelo: req.body.modelo } : {}) }))
      .then((r) => pruebasDeIdeas.set(c.id, {
        cliente: c.name, estado: "lista", paso: r.paso === true,
        idea: r.idea ?? null, notas: r.notas ?? [],
      }))
      .catch((e) => pruebasDeIdeas.set(c.id, { cliente: c.name, estado: "falló", error: e instanceof Error ? e.message : String(e) }));
    res.status(202).json({ cliente: c.name, estado: "corriendo" });
  });
  // GET /ops/ideas-v2/prueba — los resultados de las pruebas en seco de este arranque (se pierden con un deploy).
  router.get("/ops/ideas-v2/prueba", (req, res) => {
    assertAdminEmpresa(req);
    res.json({ pruebas: [...pruebasDeIdeas.values()] });
  });

  // GET /ops/despacho?dias=14 — lo que decidió el despacho propio con cada posteo, al lado de lo que hizo Make
  // (plan 30/11, etapa 4). `difiere` marca dónde no coinciden: es lo que se mira antes de sacar a un cliente de la sombra.
  router.get("/ops/despacho", async (req, res) => {
    assertAdminEmpresa(req);
    const { compararSombra } = await import("../services/despacho.js");
    const filas = await compararSombra(db, Math.min(90, Math.max(1, Number(req.query.dias) || 14)));
    res.json({ total: filas.length, difieren: filas.filter((f) => f.difiere).length, filas });
  });

  // GET /ops/publicar?companyId= — qué redes puede publicar LMTM-OS por cada cliente, preguntándole a cada red y sin publicar nada.
  // Es lo que se mira antes de pasar un cliente a «directo».
  router.get("/ops/publicar", async (req, res) => {
    assertAdminEmpresa(req);
    const companyId = String(req.query.companyId ?? "");
    assertCompanyAccess(req, companyId);
    const { permisosDeMeta } = await import("../services/publicar-meta.js");
    const { appLista, dondePublica, REDES_PROPIAS } = await import("../services/publicar-redes.js");
    const { modoDe } = await import("../services/despacho.js");
    const activos = await db.select({ id: clients.id, slug: clients.slug, name: clients.name, metadata: clients.metadata }).from(clients).where(eq(clients.status, "active")).orderBy(clients.name);
    const conexiones = await db.select({ id: adsConnections.id, platform: adsConnections.platform, label: adsConnections.label, status: adsConnections.status, error: adsConnections.lastError })
      .from(adsConnections).where(and(eq(adsConnections.companyId, companyId), inArray(adsConnections.platform, REDES_PROPIAS.map((r) => `publicar_${r}`))));
    const vistos = new Map();
    const filas: unknown[] = [];
    for (let i = 0; i < activos.length; i += 6) {
      filas.push(...await Promise.all(activos.slice(i, i + 6).map(async (c) => ({
        id: c.id, slug: c.slug, nombre: c.name.trim(), modo: modoDe(c.metadata), ...(await permisosDeMeta(db, c.id, vistos)), propias: dondePublica(c.metadata),
      }))));
    }
    res.json({ redes: REDES_PROPIAS.map((red) => ({ red, appLista: appLista(red), conexiones: conexiones.filter((x) => x.platform === `publicar_${red}`).map(({ platform: _p, ...x }) => x) })), clientes: filas });
  });
  // GET /ops/publicar/destinos?companyId=&red=linkedin — las páginas, fichas o canales que se pueden elegir.
  router.get("/ops/publicar/destinos", async (req, res) => {
    assertAdminEmpresa(req);
    const companyId = String(req.query.companyId ?? "");
    assertCompanyAccess(req, companyId);
    const { destinosPosibles, esRedPropia } = await import("../services/publicar-redes.js");
    if (!esRedPropia(req.query.red)) return res.status(400).json({ error: "red tiene que ser linkedin, google, youtube o tiktok" });
    res.json(await destinosPosibles(db, companyId, req.query.red));
  });
  // POST /ops/publicar/ensayo { clientId, forma, piezaLink, pagina? } — todo el camino de publicar en Facebook e Instagram
  // menos el último paso: la pieza sale de Drive y Meta la acepta, pero no se publica (en Facebook se borra al terminar).
  router.post("/ops/publicar/ensayo", async (req, res) => {
    assertAdminEmpresa(req);
    const b = (req.body ?? {}) as { clientId?: unknown; forma?: unknown; piezaLink?: unknown; pagina?: unknown; red?: unknown; copy?: unknown };
    const c = await resolveClient(String(b.clientId ?? ""), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    const forma = (["foto", "carrusel", "video", "story"] as const).find((f) => f === b.forma);
    if (!forma || typeof b.piezaLink !== "string") return res.status(400).json({ error: "forma (foto, carrusel, video o story) y piezaLink son obligatorios" });
    // { red: "youtube" }: sube el video al canal elegido en la ficha, en privado. Hay que borrarlo a mano después.
    if (b.red === "youtube") {
      const { publicarEnRedes } = await import("../services/publicar-redes.js");
      const [fila] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, c.id)).limit(1);
      return res.json(await publicarEnRedes(db, fila?.metadata, [{ red: "YouTube", forma: "video", via: "propia" }], { copy: typeof b.copy === "string" && b.copy.trim() ? b.copy : "Ensayo de LMTM-OS. No publicar.", piezaLink: b.piezaLink, ensayo: true }));
    }
    const { publicarEnMeta } = await import("../services/publicar-meta.js");
    const destinos = (forma === "story" ? ["Instagram"] : ["Facebook", "Instagram"]).map((red) => ({ red, forma, via: "meta" as const }));
    const r = await publicarEnMeta(db, c.id, destinos, { copy: "Ensayo de LMTM-OS. No publicar.", piezaLink: b.piezaLink, largo: false, ensayo: true, pagina: typeof b.pagina === "string" && /^\d{5,25}$/.test(b.pagina) ? b.pagina : undefined });
    console.log(`[ensayo] ${c.name.trim()} ${forma}: ${Object.entries(r).map(([red, x]) => `${red} ${x.ok ? "ok" : x.error}`).join(" · ")}`);
    res.json(r);
  });
  // GET /ops/publicar/tiktok/creador?clientId= — la cuenta de TikTok del cliente y lo que TikTok le deja elegir hoy.
  router.get("/ops/publicar/tiktok/creador", async (req, res) => {
    assertAdminEmpresa(req);
    const c = await resolveClient(String(req.query.clientId ?? ""), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    const { creadorDeTiktok } = await import("../services/publicar-redes.js");
    const [fila] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, c.id)).limit(1);
    res.json(await creadorDeTiktok(db, fila?.metadata).catch((e) => { throw unprocessable(e instanceof Error ? e.message : String(e)); }));
  });
  // POST /ops/publicar/tiktok { clientId, piezaLink, copy, opciones } — publica un video en TikTok con lo que la persona
  // eligió en la pantalla. TikTok exige esa pantalla antes de cada posteo: por eso no sale solo desde el despacho.
  router.post("/ops/publicar/tiktok", async (req, res) => {
    assertAdminEmpresa(req);
    const b = (req.body ?? {}) as { clientId?: unknown; piezaLink?: unknown; copy?: unknown; opciones?: Record<string, unknown> };
    const c = await resolveClient(String(b.clientId ?? ""), db);
    if (!c) return res.status(404).json({ error: "client not found" });
    if (typeof b.piezaLink !== "string" || typeof b.copy !== "string" || !b.copy.trim()) return res.status(400).json({ error: "piezaLink y copy son obligatorios" });
    const { creadorDeTiktok, opcionesInvalidas, publicarEnRedes } = await import("../services/publicar-redes.js");
    const [fila] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, c.id)).limit(1);
    const o = b.opciones ?? {};
    const opciones = { privacidad: String(o.privacidad ?? ""), comentarios: o.comentarios === true, duo: o.duo === true, stitch: o.stitch === true, marcaPropia: o.marcaPropia === true, pagado: o.pagado === true };
    const creador = await creadorDeTiktok(db, fila?.metadata).catch((e) => { throw unprocessable(e instanceof Error ? e.message : String(e)); });
    const mal = opcionesInvalidas(opciones, creador.privacidades);
    if (mal) return res.status(422).json({ error: mal });
    // Lo que la cuenta tiene apagado no se puede prender desde acá.
    Object.assign(opciones, { comentarios: opciones.comentarios && !creador.sinComentarios, duo: opciones.duo && !creador.sinDuo, stitch: opciones.stitch && !creador.sinStitch });
    const r = await publicarEnRedes(db, fila?.metadata, [{ red: "TikTok", forma: "video", via: "propia" }], { copy: b.copy, piezaLink: b.piezaLink, tiktok: opciones });
    console.log(`[tiktok] ${c.name.trim()}: ${r.TikTok?.ok ? "publicado" : r.TikTok?.error}`);
    res.json(r.TikTok);
  });
  // PUT /clients/:id/publicar/:red { conexion, id } | { id: null } — en qué página, ficha o canal publica ese cliente.
  router.put("/clients/:id/publicar/:red", async (req, res) => {
    assertAdminEmpresa(req);
    const c = await resolveClient(String(req.params.id), db);
    const companyId = c && await resolveCompanyId(db, c.id);
    const { destinosPosibles, esRedPropia } = await import("../services/publicar-redes.js");
    const red = req.params.red;
    if (!c || !companyId) return res.status(404).json({ error: "client not found" });
    if (!esRedPropia(red)) return res.status(400).json({ error: "red tiene que ser linkedin, google, youtube o tiktok" });
    const { conexion, id } = (req.body ?? {}) as { conexion?: unknown; id?: unknown };
    // Se guarda solo algo que esa conexión alcanza de verdad: un id escrito a mano publicaría en cualquier lado.
    const d = id === null ? null : (await destinosPosibles(db, companyId, red)).destinos.find((x) => x.conexion === conexion && x.id === id);
    if (d === undefined) return res.status(422).json({ error: "Esa página no está entre las que administra la conexión." });
    const valor = d ? JSON.stringify({ [red]: { conexion: d.conexion, id: d.id, nombre: d.nombre } }) : "{}";
    await db.update(clients).set({
      metadata: sql`jsonb_set(coalesce(${clients.metadata}, '{}'::jsonb), '{publicarEn}', (coalesce(${clients.metadata}->'publicarEn', '{}'::jsonb) - ${red}::text) || ${valor}::jsonb)`,
      updatedAt: new Date(),
    }).where(eq(clients.id, c.id));
    res.json({ ok: true, red, nombre: d?.nombre ?? null });
  });

  // POST /ops/content/feedback/run — Super Redes feedback pass now (what the
  // team approved/discarded of the agent ideas → pinned client memory). Body
  // {clientId} limits it to one client; empty body sweeps all active clients.
  router.post("/ops/content/feedback/run", async (req, res) => {
    const { runSuperRedesFeedback, sweepSuperRedesFeedback } = await import("../services/competitor-content.js");
    const clientId = (req.body as { clientId?: string } | null)?.clientId;
    if (clientId) return res.json(await runSuperRedesFeedback(db, clientId));
    res.json(await sweepSuperRedesFeedback(db));
  });

  return router;
}

