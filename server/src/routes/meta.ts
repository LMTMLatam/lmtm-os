import { Router } from "express";
import { z } from "zod";
import { eq, and, inArray, desc, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { metaConnections, metaAdAccountMappings, adsAccountMappings } from "@paperclipai/db";
import { validate } from "../middleware/validate.js";
import { badRequest, notFound, unauthorized, forbidden } from "../errors.js";
import { assertAuthenticated, assertCompanyAccess, getActorInfo } from "./authz.js";

const GRAPH = "https://graph.facebook.com/v21.0";

const createManualSchema = z.object({
  label: z.string().trim().min(1).max(80),
  accessToken: z.string().trim().min(20),
  tokenType: z.enum(["user", "system", "page", "app"]).default("system"),
  businessId: z.string().trim().optional(),
  pageId: z.string().trim().optional(),
  adAccountId: z.string().trim().optional(),
  scopes: z.array(z.string()).optional(),
  expiresAt: z.string().datetime().optional(),
});

const updateSchema = createManualSchema.partial();

const createMappingSchema = z.object({
  connectionId: z.string().uuid(),
  adAccountId: z.string().trim().min(1),
  label: z.string().trim().max(120).optional(),
});

const insightsQuerySchema = z.object({
  company: z.string().uuid(),
  adAccount: z.string().trim().min(1).optional(),
  connection: z.string().uuid().optional(),
  since: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  fields: z.string().optional(),
  datePreset: z
    .enum([
      "today",
      "yesterday",
      "this_week_mon_today",
      "this_month",
      "last_7d",
      "last_14d",
      "last_28d",
      "last_30d",
      "last_90d",
    ])
    .optional(),
});

/** Los permisos para publicar en Facebook e Instagram (services/publicar-meta.ts). */
const PERMISOS_PUBLICAR = ["pages_manage_posts", "instagram_content_publish", "publish_video"];

const oauthStartSchema = z.object({
  companyId: z.string().uuid(),
  label: z.string().trim().min(1).max(80).optional(),
});

interface InsightsRow {
  date_start?: string;
  date_stop?: string;
  spend?: string;
  impressions?: string;
  clicks?: string;
  ctr?: string;
  cpc?: string;
  reach?: string;
  actions?: Array<{ action_type: string; value: string }>;
  [key: string]: unknown;
}

/**
 * Puro. Qué conexión de Meta toca al entrar un usuario de Facebook (02/12: Marcos tiene los clientes repartidos en dos
 * usuarios). Cada usuario tiene la suya; reconectar refresca la propia y nunca pisa la de otro (el 01/12 un login con
 * otro usuario pisó el token de toda la agencia). `usuario` null = no se pudo saber de quién es ese token (vencido).
 */
export function conexionQueToca(existentes: Array<{ id: string; usuario: string | null }>, yo: string | null): { actualizar: string } | { crear: "primera" | "otra" } {
  if (existentes.length === 0) return { crear: "primera" };
  // Sin saber quién entra, como siempre: se refresca la más nueva.
  if (!yo) return { actualizar: existentes[0]!.id };
  const mia = existentes.find((e) => e.usuario === yo);
  if (mia) return { actualizar: mia.id };
  // Una sola y con el token muerto: es la reconexión de siempre.
  if (existentes.length === 1 && existentes[0]!.usuario === null) return { actualizar: existentes[0]!.id };
  return { crear: "otra" };
}

/** Las cuentas publicitarias que alcanza un token: las propias y las de sus Business Manager. */
async function cuentasAlAlcance(token: string): Promise<Array<{ id: string; account_id: string; name: string; currency: string }>> {
  type AdAcc = { id: string; account_id: string; name: string; currency: string };
  const accountMap = new Map<string, AdAcc>();
  try {
    const direct = (await graphGet("/me/adaccounts", { access_token: token, fields: "id,account_id,name,currency", limit: "200" })) as { data?: AdAcc[] };
    for (const acc of direct.data ?? []) accountMap.set(acc.id, acc);
  } catch { /* sigue con las de los negocios */ }
  try {
    const bizRes = (await graphGet("/me/businesses", { access_token: token, fields: "id,name", limit: "50" })) as { data?: Array<{ id: string; name: string }> };
    for (const biz of bizRes.data ?? []) {
      for (const endpoint of ["owned_ad_accounts", "client_ad_accounts"]) {
        try {
          const bizAccs = (await graphGet(`/${biz.id}/${endpoint}`, { access_token: token, fields: "id,account_id,name,currency", limit: "200" })) as { data?: AdAcc[] };
          for (const acc of bizAccs.data ?? []) accountMap.set(acc.id, acc);
        } catch { /* ese negocio no tiene ese listado */ }
      }
    }
  } catch { /* el usuario no tiene negocios */ }
  return Array.from(accountMap.values());
}

/** De quién es un token. null si Meta no contesta (token vencido o revocado). */
async function usuarioDe(token: string): Promise<{ id: string; name: string } | null> {
  const me = (await graphGet("/me", { access_token: token, fields: "id,name" }).catch(() => null)) as { id?: string; name?: string } | null;
  return me?.id ? { id: me.id, name: me.name ?? me.id } : null;
}

async function graphGet(path: string, params: Record<string, string>) {
  const url = new URL(`${GRAPH}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, v);
  }
  const r = await fetch(url.toString(), { method: "GET" });
  const json = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  if (!r.ok) {
    const err = (json as { error?: { message?: string; type?: string } }).error;
    throw new Error(
      `Meta Graph ${path} failed (${r.status}): ${err?.message ?? JSON.stringify(json).slice(0, 300)}`,
    );
  }
  return json;
}

async function exchangeForLongLivedUserToken(shortToken: string) {
  const appId = process.env.META_APP_ID?.trim();
  const appSecret = process.env.META_APP_SECRET?.trim();
  if (!appId || !appSecret) throw new Error("META_APP_ID/META_APP_SECRET not configured");
  const data = (await graphGet("/oauth/access_token", {
    grant_type: "fb_exchange_token",
    client_id: appId,
    client_secret: appSecret,
    fb_exchange_token: shortToken,
  })) as { access_token?: string; expires_in?: number };
  if (!data.access_token) throw new Error("Meta did not return access_token");
  return {
    accessToken: data.access_token,
    expiresAt: data.expires_in ? new Date(Date.now() + data.expires_in * 1000) : null,
  };
}

function accessibleCompanyIds(req: import("express").Request): string[] | "all" {
  if (req.actor.type === "board") {
    if (req.actor.source === "local_implicit" || req.actor.isInstanceAdmin) return "all";
    return req.actor.companyIds ?? [];
  }
  if (req.actor.type === "agent" && req.actor.companyId) return [req.actor.companyId];
  return [];
}

export function metaRoutes(db: Db) {
  const router = Router();

  // ----- List ALL connections the caller can access across companies -----
  router.get("/meta/connections", async (req, res) => {
    assertAuthenticated(req);
    const ids = accessibleCompanyIds(req);
    if (Array.isArray(ids) && ids.length === 0) {
      res.json([]);
      return;
    }
    // metaConnections aliases the shared ads_connections table (ALL platforms),
    // so always constrain to platform=meta — otherwise this "Meta connections"
    // list leaks Google/other connections (and the "all" branch returned
    // literally every connection of every platform).
    const metaOnly = eq(metaConnections.platform, "meta");
    const where = ids === "all" ? metaOnly : and(inArray(metaConnections.companyId, ids), metaOnly);
    const rows = await db
      .select({
        id: metaConnections.id,
        companyId: metaConnections.companyId,
        label: metaConnections.label,
        businessId: metaConnections.businessId,
        pageId: metaConnections.pageId,
        adAccountId: metaConnections.adAccountId,
        tokenType: metaConnections.tokenType,
        scopes: metaConnections.scopes,
        status: metaConnections.status,
        expiresAt: metaConnections.expiresAt,
        lastCheckAt: metaConnections.lastCheckAt,
        lastError: metaConnections.lastError,
        createdAt: metaConnections.createdAt,
      })
      .from(metaConnections)
      .where(where);
    res.json(rows);
  });

  // ----- OAuth start (redirect) -----
  router.get("/meta/oauth/start", async (req, res) => {
    const parsed = oauthStartSchema.safeParse({
      companyId: req.query.companyId,
      label: req.query.label,
    });
    if (!parsed.success) {
      throw badRequest("companyId is required (uuid)");
    }
    assertCompanyAccess(req, parsed.data.companyId);

    const appId = process.env.META_APP_ID?.trim();
    const redirectUri = process.env.META_REDIRECT_URI?.trim();
    if (!appId || !redirectUri) {
      throw badRequest("META_APP_ID / META_REDIRECT_URI not configured");
    }
    const scope = [
      "public_profile",
      "email",
      "pages_show_list",
      "pages_read_engagement",
      // Sin esto Meta da (#10) al leer las publicaciones de algunas páginas de clientes (DUNOD).
      "pages_read_user_content",
      // Instagram organic reads: the meta-organic sweep hits /{ig-user}/media
      // (needs instagram_basic) and per-media insights (instagram_manage_insights).
      // Without these the IG sync fails with "(#10) does not have permission".
      // NOTE: both require App Review approval on the Meta app for production
      // pages the user doesn't own — the scope here is necessary but not enough.
      "instagram_basic",
      "instagram_manage_insights",
      "leads_retrieval",
      "ads_read",
      "ads_management",
      // Needed to list Pages the user reaches through a Business Manager
      // (agency model) — /me/accounts only returns Pages with a direct role,
      // so client Pages like DUNOD were invisible without this.
      "business_management",
      // Publicar (plan 30/11, etapa 6). Solo con ?publicar=1: si la app todavía no tiene estos permisos
      // agregados en Meta, el login entero falla por «scopes inválidos» y la reconexión de siempre no puede romperse.
      ...(req.query.publicar === "1" ? PERMISOS_PUBLICAR : []),
    ].join(",");

    const state = Buffer.from(
      JSON.stringify({
        companyId: parsed.data.companyId,
        publicar: req.query.publicar === "1",
        label: parsed.data.label ?? "Meta Ads",
        ts: Date.now(),
      }),
    ).toString("base64url");

    const url = new URL("https://www.facebook.com/v21.0/dialog/oauth");
    url.searchParams.set("client_id", appId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", scope);
    url.searchParams.set("state", state);
    // Force Facebook to re-show the permission + page-selection screen so the
    // user can grant access to client Pages they previously skipped.
    url.searchParams.set("auth_type", "rerequest");
    res.redirect(url.toString());
  });

  // ----- OAuth callback -----
  const panelBase = () => (process.env.LMTM_PANEL_URL?.trim() ?? "").replace(/\/$/, "");
  const oauthFail = (res: import("express").Response, reason: string) => {
    const base = panelBase();
    const q = `meta_error=${encodeURIComponent(reason)}`;
    res.redirect(base ? `${base}/company/settings/integrations/ads?${q}` : `/company/settings/integrations/ads?${q}`);
  };

  router.get("/meta/oauth/callback", async (req, res) => {
    const code = typeof req.query.code === "string" ? req.query.code : "";
    const stateRaw = typeof req.query.state === "string" ? req.query.state : "";

    // Facebook redirects back with error params when the user cancels or denies
    // (e.g. access_denied), or with neither code nor error on a stale/refreshed
    // callback. Surface a readable reason in the panel instead of raw JSON.
    const fbError = typeof req.query.error === "string" ? req.query.error : "";
    const fbErrorDesc = typeof req.query.error_description === "string" ? req.query.error_description : "";
    if (fbError) return oauthFail(res, fbErrorDesc || fbError);
    if (!code) return oauthFail(res, "No se recibió el código de autorización de Meta. Reintentá la conexión.");

    let state: { companyId?: string; label?: string; publicar?: boolean } = {};
    try {
      state = JSON.parse(Buffer.from(stateRaw, "base64url").toString());
    } catch {
      return oauthFail(res, "Estado de OAuth inválido. Reintentá desde Configuración.");
    }
    if (!state.companyId) return oauthFail(res, "Estado de OAuth sin companyId. Reintentá desde Configuración.");

    const appId = process.env.META_APP_ID?.trim();
    const appSecret = process.env.META_APP_SECRET?.trim();
    const redirectUri = process.env.META_REDIRECT_URI?.trim();
    if (!appId || !appSecret || !redirectUri) {
      return oauthFail(res, "Variables de entorno de Meta no configuradas en el servidor.");
    }

    let ll: Awaited<ReturnType<typeof exchangeForLongLivedUserToken>>;
    try {
      // 1) Exchange code -> short-lived token
      const codeRes = (await graphGet("/oauth/access_token", {
        client_id: appId,
        client_secret: appSecret,
        redirect_uri: redirectUri,
        code,
      })) as { access_token?: string };
      if (!codeRes.access_token) return oauthFail(res, "Meta no devolvió un access_token.");

      // 2) Short-lived -> long-lived (~60d)
      ll = await exchangeForLongLivedUserToken(codeRes.access_token);
    } catch (e) {
      return oauthFail(res, `Error al intercambiar el código con Meta: ${String((e as Error).message ?? e)}`);
    }

    // 3) Persist. Reconnect must REFRESH the existing connection's token rather
    //    than insert a new row — mappings reference a connectionId, and a fresh
    //    row would orphan the new token (with newly-granted page access) from
    //    every mapping. Upsert by companyId: update the existing connection if
    //    one exists, else insert.
    const scopes = [
      "public_profile",
      "email",
      "pages_show_list",
      "pages_read_engagement",
      "pages_read_user_content",
      "instagram_basic",
      "instagram_manage_insights",
      "leads_retrieval",
      "ads_read",
      "ads_management",
      "business_management",
      ...(state.publicar === true ? PERMISOS_PUBLICAR : []),
    ];
    // CRITICAL: filter by platform. metaConnections is an alias of the shared
    // ads_connections table (ALL platforms), so filtering only by companyId would
    // pick the company's most-recent connection of ANY platform. If that was a
    // Google Ads connection, the Meta re-auth would overwrite ITS token and
    // redirect the operator into a Google inventory load that dies with
    // DEVELOPER_TOKEN_INVALID (Meta and Google getting crossed). Meta re-auth
    // must only ever find/update Meta rows.
    // Una conexión por usuario de Facebook (tenantId guarda su id). A las que todavía no lo tienen se les pregunta a Meta.
    const yo = await usuarioDe(ll.accessToken);
    const existentes = await db
      .select({ id: metaConnections.id, usuario: metaConnections.tenantId, token: metaConnections.accessToken })
      .from(metaConnections)
      .where(and(eq(metaConnections.companyId, state.companyId), eq(metaConnections.platform, "meta")))
      .orderBy(desc(metaConnections.createdAt));
    for (const e of existentes) {
      if (e.usuario) continue;
      e.usuario = (await usuarioDe(e.token))?.id ?? null;
      if (e.usuario) await db.update(metaConnections).set({ tenantId: e.usuario }).where(eq(metaConnections.id, e.id));
    }
    const toca = conexionQueToca(existentes, yo?.id ?? null);

    let connectionId: string | undefined;
    if ("actualizar" in toca) {
      connectionId = toca.actualizar;
      await db.update(metaConnections).set({
        ...(yo ? { tenantId: yo.id } : {}),
        accessToken: ll.accessToken,
        expiresAt: ll.expiresAt ?? null,
        scopes,
        status: "active",
        lastError: null,
        tokenType: "user",
        updatedAt: new Date(),
      }).where(eq(metaConnections.id, connectionId));
    } else {
      const inserted = await db
        .insert(metaConnections)
        .values({
          companyId: state.companyId,
          platform: "meta",
          // La etiqueta es única por empresa: la segunda conexión lleva el nombre de quien entró.
          label: toca.crear === "primera" ? (state.label ?? "Meta Ads") : `${state.label ?? "Meta Ads"} · ${yo!.name} (${yo!.id.slice(-4)})`,
          tenantId: yo?.id ?? null,
          tokenType: "user",
          accessToken: ll.accessToken,
          expiresAt: ll.expiresAt ?? null,
          scopes,
          status: "active",
          createdByUserId: null,
        })
        .returning({ id: metaConnections.id });
      connectionId = inserted[0]?.id;
    }

    // Auto-heal: si en algún momento se borró una conexión vieja, sus mappings
    // quedaron huérfanos (connection_id NULL por el FK) y el sync diario los
    // SALTEA — los datos del cliente se congelan en silencio y disparan falsas
    // alarmas (24 clientes el 2026-07-08, caso MAERS). Toda reconexión de Meta
    // re-adopta los huérfanos de la company.
    if (connectionId) {
      try {
        // Con más de una conexión, cada huérfano va a la que alcanza su cuenta: esta adopta solo los suyos.
        const alcance = existentes.some((e) => e.id !== connectionId) ? new Set((await cuentasAlAlcance(ll.accessToken)).map((a) => a.account_id)) : null;
        const huerfanos = await db.select({ id: adsAccountMappings.id, cuenta: adsAccountMappings.adAccountId }).from(adsAccountMappings)
          .where(and(eq(adsAccountMappings.companyId, state.companyId), eq(adsAccountMappings.platform, "meta"), isNull(adsAccountMappings.connectionId)));
        const mios = huerfanos.filter((h) => !alcance || alcance.has(h.cuenta.replace(/^act_/, ""))).map((h) => h.id);
        const adopted = mios.length === 0 ? [] : await db
          .update(adsAccountMappings)
          .set({ connectionId, updatedAt: new Date() })
          .where(inArray(adsAccountMappings.id, mios))
          .returning({ id: adsAccountMappings.id });
        if (adopted.length > 0) console.log(`[meta oauth] re-adoptados ${adopted.length} mappings huérfanos a la conexión ${connectionId}`);
      } catch (e) {
        console.warn("[meta oauth] re-adopción de mappings falló:", e);
      }
    }

    const panel = panelBase();
    const target = panel
      ? `${panel}/connect-ads?connectionId=${connectionId}`
      : `/connect-ads?connectionId=${connectionId}`;
    res.redirect(target);
  });

  // ----- List connections for a company -----
  router.get("/companies/:companyId/meta/connections", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const rows = await db
      .select({
        id: metaConnections.id,
        label: metaConnections.label,
        businessId: metaConnections.businessId,
        pageId: metaConnections.pageId,
        adAccountId: metaConnections.adAccountId,
        tokenType: metaConnections.tokenType,
        scopes: metaConnections.scopes,
        status: metaConnections.status,
        expiresAt: metaConnections.expiresAt,
        lastCheckAt: metaConnections.lastCheckAt,
        lastError: metaConnections.lastError,
        createdAt: metaConnections.createdAt,
      })
      .from(metaConnections)
      .where(and(eq(metaConnections.companyId, companyId), eq(metaConnections.platform, "meta")));
    res.json(rows);
  });

  // ----- Manual System User token paste -----
  router.post(
    "/companies/:companyId/meta/connections",
    validate(createManualSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const body = req.body as z.infer<typeof createManualSchema>;
      const actor = getActorInfo(req);
      const rows = await db
        .insert(metaConnections)
        .values({
          companyId,
          label: body.label,
          tokenType: body.tokenType,
          accessToken: body.accessToken,
          businessId: body.businessId ?? null,
          pageId: body.pageId ?? null,
          adAccountId: body.adAccountId ?? null,
          scopes: body.scopes ?? [],
          expiresAt: body.expiresAt ? new Date(body.expiresAt) : null,
          status: "active",
          createdByUserId: actor.actorId ?? null,
        })
        .returning({ id: metaConnections.id });
      res.status(201).json({ id: rows[0]?.id });
    },
  );

  // ----- Patch / Delete -----
  router.patch("/meta/connections/:id", validate(updateSchema), async (req, res) => {
    const id = req.params.id as string;
    const existing = await db.query.metaConnections.findFirst({
      where: eq(metaConnections.id, id),
    });
    if (!existing) throw notFound("Connection not found");
    assertCompanyAccess(req, existing.companyId);
    const body = req.body as Partial<z.infer<typeof createManualSchema>>;
    await db
      .update(metaConnections)
      .set({
        label: body.label ?? existing.label,
        accessToken: body.accessToken ?? existing.accessToken,
        tokenType: body.tokenType ?? existing.tokenType,
        businessId: body.businessId ?? existing.businessId,
        pageId: body.pageId ?? existing.pageId,
        adAccountId: body.adAccountId ?? existing.adAccountId,
        scopes: body.scopes ?? existing.scopes,
        expiresAt: body.expiresAt ? new Date(body.expiresAt) : existing.expiresAt,
        updatedAt: new Date(),
      })
      .where(eq(metaConnections.id, id));
    res.status(204).end();
  });

  router.delete("/meta/connections/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await db.query.metaConnections.findFirst({
      where: eq(metaConnections.id, id),
    });
    if (!existing) throw notFound("Connection not found");
    assertCompanyAccess(req, existing.companyId);
    await db.delete(metaConnections).where(eq(metaConnections.id, id));
    res.status(204).end();
  });

  // ----- Probe: list ad accounts the token can see -----
  // Fetches from /me/adaccounts (owned) + Business Manager owned/client accounts
  router.get("/meta/connections/:id/ad-accounts", async (req, res) => {
    const id = req.params.id as string;
    const rows = await db.select().from(metaConnections).where(eq(metaConnections.id, id)).limit(1);
    const conn = rows[0] ?? null;
    if (!conn) throw notFound("Connection not found");
    assertCompanyAccess(req, conn.companyId);
    try {
      res.json({ data: await cuentasAlAlcance(conn.accessToken) });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      res.status(502).json({ error: msg, data: [] });
    }
  });

  // ----- Mappings: company → (connection, adAccount) -----
  router.get("/companies/:companyId/meta/mappings", async (req, res) => {
    const companyId = req.params.companyId as string;
    assertCompanyAccess(req, companyId);
    const rows = await db
      .select({
        id: metaAdAccountMappings.id,
        companyId: metaAdAccountMappings.companyId,
        connectionId: metaAdAccountMappings.connectionId,
        adAccountId: metaAdAccountMappings.adAccountId,
        label: metaAdAccountMappings.label,
        createdAt: metaAdAccountMappings.createdAt,
        connectionLabel: metaConnections.label,
        connectionStatus: metaConnections.status,
      })
      .from(metaAdAccountMappings)
      .leftJoin(metaConnections, eq(metaConnections.id, metaAdAccountMappings.connectionId))
      .where(eq(metaAdAccountMappings.companyId, companyId));
    res.json(rows);
  });

  router.post(
    "/companies/:companyId/meta/mappings",
    validate(createMappingSchema),
    async (req, res) => {
      const companyId = req.params.companyId as string;
      assertCompanyAccess(req, companyId);
      const body = req.body as z.infer<typeof createMappingSchema>;
      // Validate connection exists AND caller can access the connection's company.
      const conn = await db.query.metaConnections.findFirst({
        where: eq(metaConnections.id, body.connectionId),
      });
      if (!conn) throw notFound("Connection not found");
      const ids = accessibleCompanyIds(req);
      if (ids !== "all" && !ids.includes(conn.companyId)) {
        throw forbidden("You cannot use a connection from a company you don't have access to");
      }
      const adAccount = body.adAccountId.startsWith("act_")
        ? body.adAccountId
        : `act_${body.adAccountId}`;
      const rows = await db
        .insert(metaAdAccountMappings)
        .values({
          companyId,
          connectionId: body.connectionId,
          adAccountId: adAccount,
          label: body.label ?? null,
        })
        .returning({ id: metaAdAccountMappings.id });
      res.status(201).json({ id: rows[0]?.id, adAccountId: adAccount });
    },
  );

  router.get("/meta/mappings/:id", async (req, res) => {
    const id = req.params.id as string;
    const rows = await db
      .select({
        id: metaAdAccountMappings.id,
        companyId: metaAdAccountMappings.companyId,
        connectionId: metaAdAccountMappings.connectionId,
        adAccountId: metaAdAccountMappings.adAccountId,
        pageId: metaAdAccountMappings.pageId,
        label: metaAdAccountMappings.label,
        createdAt: metaAdAccountMappings.createdAt,
        connectionLabel: metaConnections.label,
        connectionStatus: metaConnections.status,
      })
      .from(metaAdAccountMappings)
      .leftJoin(metaConnections, eq(metaConnections.id, metaAdAccountMappings.connectionId))
      .where(eq(metaAdAccountMappings.id, id))
      .limit(1);
    if (!rows[0]) throw notFound("Mapping not found");
    assertCompanyAccess(req, rows[0].companyId);
    res.json(rows[0]);
  });

  // PATCH /api/meta/mappings/:id — update pageId (and/or label)
  router.patch("/meta/mappings/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await db.query.metaAdAccountMappings.findFirst({ where: eq(metaAdAccountMappings.id, id) });
    if (!existing) throw notFound("Mapping not found");
    assertCompanyAccess(req, existing.companyId);
    const { pageId, label } = req.body as { pageId?: string | null; label?: string };
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (pageId !== undefined) updates.pageId = pageId || null;
    if (label !== undefined) updates.label = label;
    await db.update(metaAdAccountMappings).set(updates).where(eq(metaAdAccountMappings.id, id));
    res.json({ ok: true });
  });

  // GET /api/meta/connections/:id/pages — list pages accessible via this connection's token
  router.get("/meta/connections/:id/pages", async (req, res) => {
    assertAuthenticated(req);
    const connId = req.params.id as string;
    const conn = await db.query.metaConnections.findFirst({ where: eq(metaConnections.id, connId) });
    if (!conn) throw notFound("Connection not found");
    const url = new URL(`https://graph.facebook.com/v21.0/me/accounts`);
    url.searchParams.set("access_token", conn.accessToken);
    url.searchParams.set("fields", "id,name");
    url.searchParams.set("limit", "200");
    const r = await fetch(url.toString());
    const json = await r.json() as { data?: Array<{ id: string; name: string }>; error?: { message: string } };
    if (!r.ok) throw new Error(json.error?.message ?? "Graph error");
    res.json(json.data ?? []);
  });

  router.delete("/meta/mappings/:id", async (req, res) => {
    const id = req.params.id as string;
    const existing = await db.query.metaAdAccountMappings.findFirst({
      where: eq(metaAdAccountMappings.id, id),
    });
    if (!existing) throw notFound("Mapping not found");
    assertCompanyAccess(req, existing.companyId);
    await db.delete(metaAdAccountMappings).where(eq(metaAdAccountMappings.id, id));
    res.status(204).end();
  });

  // ----- Insights -----
  router.get("/meta/insights", async (req, res) => {
    const parsed = insightsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      throw badRequest("Invalid query: " + parsed.error.issues.map((i) => i.message).join("; "));
    }
    const q = parsed.data;
    assertCompanyAccess(req, q.company);

    // Resolve (connection, adAccount). Three paths:
    //   1) explicit `connection` param → use that, with optional adAccount override
    //   2) no `connection` → look up a mapping for this company. If `adAccount`
    //      provided, find the mapping matching it. Else, use the single active
    //      mapping (error if 0 or >1 without filter).
    //   3) legacy fallback: company has a connection with adAccountId set on it.
    let conn: typeof metaConnections.$inferSelect | null = null;
    let resolvedAdAccount: string | null = null;

    if (q.connection) {
      conn =
        (await db.query.metaConnections.findFirst({
          where: eq(metaConnections.id, q.connection),
        })) ?? null;
      if (!conn) throw notFound("Connection not found");
      const ids = accessibleCompanyIds(req);
      if (ids !== "all" && !ids.includes(conn.companyId)) {
        throw forbidden("You cannot use that connection");
      }
      resolvedAdAccount = q.adAccount ?? conn.adAccountId ?? null;
    } else {
      // Try mappings first
      const mappingFilters = [eq(metaAdAccountMappings.companyId, q.company)];
      if (q.adAccount) {
        const wanted = q.adAccount.startsWith("act_") ? q.adAccount : `act_${q.adAccount}`;
        mappingFilters.push(eq(metaAdAccountMappings.adAccountId, wanted));
      }
      const mappings = await db
        .select({
          adAccountId: metaAdAccountMappings.adAccountId,
          connectionId: metaAdAccountMappings.connectionId,
        })
        .from(metaAdAccountMappings)
        .where(and(...mappingFilters));
      if (mappings.length > 1 && !q.adAccount) {
        throw badRequest(
          `Company has ${mappings.length} mappings. Pass adAccount=act_xxx to disambiguate.`,
        );
      }
      if (mappings.length === 1) {
        const m = mappings[0];
        conn = m.connectionId
          ? (await db.query.metaConnections.findFirst({
              where: eq(metaConnections.id, m.connectionId),
            })) ?? null
          : null;
        resolvedAdAccount = m.adAccountId;
      } else {
        // Legacy: connection with adAccountId on the company itself
        const rows = await db
          .select()
          .from(metaConnections)
          .where(and(eq(metaConnections.companyId, q.company), eq(metaConnections.status, "active"), eq(metaConnections.platform, "meta")))
          .limit(1);
        conn = rows[0] ?? null;
        resolvedAdAccount = q.adAccount ?? conn?.adAccountId ?? null;
      }
    }

    if (!conn) throw notFound("No Meta connection / mapping found for this company");
    if (!resolvedAdAccount) throw badRequest("adAccount is required (no mapping, no override)");
    const account = resolvedAdAccount.startsWith("act_")
      ? resolvedAdAccount
      : `act_${resolvedAdAccount}`;

    const fields =
      q.fields ??
      "spend,impressions,clicks,ctr,cpc,cpm,reach,frequency,actions,cost_per_action_type,date_start,date_stop";

    const params: Record<string, string> = {
      access_token: conn.accessToken,
      fields,
      level: "account",
      time_increment: "1",
    };
    if (q.datePreset) {
      params.date_preset = q.datePreset;
    } else if (q.since && q.until) {
      params.time_range = JSON.stringify({ since: q.since, until: q.until });
    } else {
      params.date_preset = "last_30d";
    }

    try {
      const data = (await graphGet(`/${account}/insights`, params)) as {
        data?: InsightsRow[];
      };
      await db
        .update(metaConnections)
        .set({ lastCheckAt: new Date(), lastError: null, status: "active" })
        .where(eq(metaConnections.id, conn.id));
      res.json({
        adAccount: account,
        rows: data.data ?? [],
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await db
        .update(metaConnections)
        .set({ lastCheckAt: new Date(), lastError: message.slice(0, 500), status: "error" })
        .where(eq(metaConnections.id, conn.id));
      throw badRequest(message);
    }
  });

  return router;
}
