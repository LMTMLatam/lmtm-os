// LMTM-OS: auto-provision / deprovision clients from ClickUp.
//
// In ClickUp, each client is a FOLDER inside the "Clientes" space
// (90131985551). When a folder is created there, this provisions the client's
// content-pipeline scaffolding: it copies the per-pipeline planning Sheet
// template into the right Drive folder, ensures an LMTM client record exists,
// and files a task for the pipeline agent to finish the Apps Script + Make
// scenario (the parts that need judgment). When a folder is deleted, it
// archives the client (never hard-deletes the Sheet — that's reversible via
// Drive trash) and deactivates the LMTM client.
//
// Triggered by the ClickUp webhook (routes/clickup-webhook.ts).

import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clientContextCache, clientMemory, clients, companies } from "@paperclipai/db";
import { and, eq, inArray, like, not, sql } from "drizzle-orm";
import { metadataSinClickUp, sinClickUp } from "./clickup-copia.js";
import {
  driveCopy,
  driveMove,
  scriptCreate,
  scriptDeployWebApp,
  scriptGetContent,
  scriptUpdateContent,
} from "@paperclipai/mcp-google";
import { createClientTask } from "./client-tasks.js";
import { configuracionDesdeClickUp, inyectarConfig } from "./apps-script-config.js";
import { carpetasDe, type CarpetasCliente } from "./contenido-drive.js";
import { crearEscenarioCliente, makeConfigured, type EscenarioCliente } from "./make.js";

export const CLIENTES_SPACE_ID = "90131985551";

// Real Drive IDs (see skill lmtm-pipeline + memory lmtm-os-pipeline-integraciones).
const REDES = {
  template: "1D21iXNcBYxez0Mpd4B4BR6aZlVgoERSTyRbMAWJUXRY", // "Plantilla _Cronopost"
  folder: "15ZkCu9M2MTi-f3YPTbC1ttNv0DbBcnVQ", // "Redes -> Click Up"
  scripts: "1nbhnzZYjeKdlrIGWYBPLyFTFUC16r5pk", // "scripts redes" folder
  scriptTemplate: "14H0_s9ozhWfqlA49_rWDbuwSj8udq8EWqZw8T8Ef1P9MmQ-RK0NHLLC4", // "PLANILLA SCRIPT REDES"
};

// Producción de video: mismo pipeline que Redes (pedido 24/7) — sheet
// "<CLIENTE> - PRODUCCIÓN" + Apps Script que la sincroniza con la lista
// "Produccion de video" del folder de ClickUp del cliente.
const VIDEO = {
  template: "1niOnE8Vss05mBsCdO4CTnmIC39i7UyUXdXOP2Z775Kw", // "Plantilla _Produccion de video"
  folder: "1Rmbx5DJSAsFrNBpZhKsDP4LsmBA0_NKp", // carpeta raíz de sheets de producción
  scripts: "11CzUXYbr4ltaSgIxPfFGqENRhB18H7nX", // subcarpeta "Scripts"
  scriptTemplate: "1J_wD4I2If94mGsMWL2QPmomeit34X8iN26ggyVN1c2FJmnZibWFL5K5O", // "Planilla script redes" (versión video)
};

const CU_API = "https://api.clickup.com/api/v2";

/** Find the "Redes Sociales" list inside a client's ClickUp folder (the list the
 * Cronopost script feeds). Returns its id, or null if the folder has no such list. */
async function findListId(folderId: string, re: RegExp): Promise<string | null> {
  const token = process.env.CLICKUP_API_TOKEN;
  if (!token) return null;
  try {
    const r = await fetch(`${CU_API}/folder/${folderId}/list?archived=false`, {
      headers: { Authorization: token },
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { lists?: Array<{ id: string; name: string }> };
    const hit = (j.lists ?? []).find((l) => re.test(l.name));
    return hit?.id ?? null;
  } catch {
    return null;
  }
}
const findRedesListId = (folderId: string) => findListId(folderId, /redes\s*sociales/i);
const findVideoListId = (folderId: string) => findListId(folderId, /produ\S*\s+de\s+v[ií]deos?/i);

interface ScriptProvision {
  scriptId: string | null;
  scriptUrl: string | null;
  triggerInstalled: boolean;
  /** Link de 1 clic: abierto por la cuenta dueña autoriza el script e instala el trigger. */
  triggerUrl?: string;
  note: string;
}

/** Despliega el script como web app privada para que el trigger se instale
 *  abriendo un link (la plantilla trae la rama ?accion=trigger en su doGet).
 *  Best-effort: si falla queda el camino viejo, abrir el editor y correr la función. */
async function conLinkDeTrigger(out: ScriptProvision): Promise<void> {
  if (!out.scriptId) return;
  try {
    const url = await scriptDeployWebApp({ scriptId: out.scriptId, description: "lmtm trigger v1" });
    if (url) out.triggerUrl = `${url}?accion=trigger`;
  } catch {
    /* sin link: queda el paso manual en el editor */
  }
}

/** Línea de la tarea de onboarding para instalar el trigger de un script. */
function pasoTrigger(s: ScriptProvision, funcion: string): string {
  return s.triggerUrl
    ? `  ⚠️ Falta 1 clic, con la cuenta dueña de los scripts: abrir ${s.triggerUrl} → Review permissions → Seleccionar todos → Continuar, y volver a abrir el link. Tiene que decir «ok trigger».\n`
    : `  ⚠️ Falta 1 clic: abrir el script y correr la función *${funcion}* (instala el trigger diario).\n`;
}

/**
 * Auto-create the per-client Cronopost→ClickUp Apps Script from the template,
 * pointed at the new Sheet + the client's "Redes Sociales" list, and file it in
 * the scripts folder. The time-based trigger can't be installed via the API
 * (Apps Script requires a code run for installable triggers, which needs a GCP
 * association + runtime scopes we don't have), so it stays a 1-click step:
 * open the script and run crearTriggerDiario() once.
 */
/**
 * Reescribe la config del script clonado con los ids REALES de la lista del
 * cliente nuevo y las columnas reales de su planilla.
 *
 * Sin esto el cliente hereda los ids de la plantilla, que son los de otro
 * cliente: los campos que ClickUp define por carpeta (OKR) apuntan a la lista
 * equivocada y el script escribe en el vacío. Es el bug que la auditoría del
 * 25/8/26 encontró en 41 clientes.
 */
async function conConfigDelCliente(
  files: Array<{ name: string; type: "SERVER_JS" | "HTML" | "JSON"; source: string }>,
  args: { clientName: string; sheetId: string; clickUpListId: string; sheetName: string; pipeline: "redes" | "video" },
): Promise<{ files: typeof files; avisos: string[] }> {
  try {
    const cfg = await configuracionDesdeClickUp({
      listId: args.clickUpListId,
      spreadsheetId: args.sheetId,
      sheetName: args.sheetName,
      pipeline: args.pipeline,
    });
    const cabecera =
      `/* ===== CONFIG GENERADA DESDE CLICKUP en el onboarding — no editar a mano =====\n` +
      ` * Cliente: ${args.clientName} · lista ${args.clickUpListId} · pestaña "${args.sheetName}"\n` +
      ` * Los ids salen de la API de ClickUp y COLUMNS del header de la planilla.\n` +
      ` */`;
    return {
      files: files.map((f) => (f.type === "SERVER_JS" ? { ...f, source: inyectarConfig(f.source, cfg, cabecera) } : f)),
      avisos: cfg.avisos,
    };
  } catch (e) {
    // Si ClickUp o Sheets no responden preferimos dejar el script con la config
    // de la plantilla y avisarlo, antes que no crear nada.
    return {
      files,
      avisos: [
        `NO se pudo generar la config desde ClickUp (${e instanceof Error ? e.message : String(e)}): el script queda creado pero NO va a sincronizar hasta que se le carguen los ids de campo.`,
      ],
    };
  }
}

async function provisionScriptForClient(args: {
  clientName: string;
  sheetId: string;
  clickUpListId: string;
}): Promise<ScriptProvision> {
  const out: ScriptProvision = { scriptId: null, scriptUrl: null, triggerInstalled: false, note: "" };
  // 1. Read the template's files (code + manifest).
  const tpl = (await scriptGetContent({ scriptId: REDES.scriptTemplate })) as {
    files?: Array<{ name: string; type: "SERVER_JS" | "HTML" | "JSON"; source: string }>;
  };
  const files = tpl.files ?? [];
  if (files.length === 0) {
    out.note = "no se pudo leer la plantilla de script";
    return out;
  }
  // 2. Parameterize the PROJECTS config in the SERVER_JS file.
  const parameterized = files.map((f) => {
    if (f.type !== "SERVER_JS") return f;
    let s = f.source;
    s = s.replace(/projectName:\s*"CLIENTE"/g, `projectName: ${JSON.stringify(args.clientName)}`);
    s = s.replace(/clickUpListId:\s*"ID LISTA DE CLICKUP"/g, `clickUpListId: ${JSON.stringify(args.clickUpListId)}`);
    s = s.replace(/spreadsheetId:\s*"ID DEL SHEET"/g, `spreadsheetId: ${JSON.stringify(args.sheetId)}`);
    return { name: f.name, type: f.type, source: s };
  });
  // 3. Create the project, set its content, move it into the scripts folder.
  const created = (await scriptCreate({ title: `${args.clientName} - Redes` })) as { scriptId?: string };
  const scriptId = created.scriptId;
  if (!scriptId) {
    out.note = "scriptCreate no devolvió scriptId";
    return out;
  }
  out.scriptId = scriptId;
  out.scriptUrl = `https://script.google.com/d/${scriptId}/edit`;
  const conf = await conConfigDelCliente(parameterized, { ...args, sheetName: "Cronopost", pipeline: "redes" });
  await scriptUpdateContent({ scriptId, files: conf.files as never });
  try {
    await driveMove({ fileId: scriptId, addParentId: REDES.scripts, removeParentId: "root" });
  } catch {
    /* move is cosmetic; the script works wherever it lives */
  }
  await conLinkDeTrigger(out);
  out.note = "script creado y configurado; falta instalar el trigger (1 clic: abrir el script y correr crearTriggerDiario)";
  if (conf.avisos.length) out.note += ` · revisar: ${conf.avisos.join("; ")}`;
  return out;
}

/** Igual que provisionScriptForClient pero para el pipeline de Producción de
 *  video (placeholders y trigger distintos: la plantilla usa "ID DEL SHEETS" /
 *  "ID DE LA LISTA DE CLICKUP" y el trigger es crearTriggerDiarioMedianoche). */
async function provisionVideoScriptForClient(args: {
  clientName: string;
  sheetId: string;
  clickUpListId: string;
}): Promise<ScriptProvision> {
  const out: ScriptProvision = { scriptId: null, scriptUrl: null, triggerInstalled: false, note: "" };
  const tpl = (await scriptGetContent({ scriptId: VIDEO.scriptTemplate })) as {
    files?: Array<{ name: string; type: "SERVER_JS" | "HTML" | "JSON"; source: string }>;
  };
  const files = tpl.files ?? [];
  if (files.length === 0) {
    out.note = "no se pudo leer la plantilla de script de video";
    return out;
  }
  const parameterized = files.map((f) => {
    if (f.type !== "SERVER_JS") return f;
    let s = f.source;
    s = s.replace(/projectName:\s*"CLIENTE"/g, `projectName: ${JSON.stringify(args.clientName)}`);
    s = s.replace(/clickUpListId:\s*"ID DE LA LISTA DE CLICKUP"/g, `clickUpListId: ${JSON.stringify(args.clickUpListId)}`);
    s = s.replace(/spreadsheetId:\s*"ID DEL SHEETS?"/g, `spreadsheetId: ${JSON.stringify(args.sheetId)}`);
    return { name: f.name, type: f.type, source: s };
  });
  const created = (await scriptCreate({ title: `${args.clientName} - Video` })) as { scriptId?: string };
  const scriptId = created.scriptId;
  if (!scriptId) {
    out.note = "scriptCreate no devolvió scriptId";
    return out;
  }
  out.scriptId = scriptId;
  out.scriptUrl = `https://script.google.com/d/${scriptId}/edit`;
  const conf = await conConfigDelCliente(parameterized, { ...args, sheetName: "Produccion de videos", pipeline: "video" });
  await scriptUpdateContent({ scriptId, files: conf.files as never });
  try {
    await driveMove({ fileId: scriptId, addParentId: VIDEO.scripts, removeParentId: "root" });
  } catch {
    /* move is cosmetic */
  }
  await conLinkDeTrigger(out);
  out.note = "script de video creado y configurado; falta instalar el trigger (1 clic: correr crearTriggerDiarioMedianoche)";
  if (conf.avisos.length) out.note += ` · revisar: ${conf.avisos.join("; ")}`;
  return out;
}

function slugify(name: string): string {
  return name
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
}

/**
 * Alta de un cliente desde LMTM-OS, sin ClickUp, planilla ni script (plan 30/11, etapa 5): el calendario se carga
 * acá y vive solo acá. Lo que no se crea: escenario de Make (un posteo sin tarea de ClickUp no puede ir por Make).
 */
export async function altaDeCliente(db: Db, nombre: string): Promise<{ ok: true; id: string; slug: string; avisos: string[] } | { ok: false; motivo: string }> {
  const name = nombre.trim().replace(/\s+/g, " ").slice(0, 80);
  const slug = slugify(name);
  if (name.length < 2 || !slug) return { ok: false, motivo: "Falta el nombre del cliente." };
  const [ya] = await db.select({ status: clients.status }).from(clients).where(eq(clients.slug, slug)).limit(1);
  if (ya) return { ok: false, motivo: `Ya hay un cliente con ese nombre${ya.status === "active" ? "" : " (está archivado)"}.` };
  const [row] = await db.insert(clients)
    .values({ slug, name, status: "active", tier: "standard", currency: "ARS", monthlyRetainerCents: 0, onboardedAt: new Date(), metadata: { cargaPropia: true, sinClickUp: true } } as never)
    .returning({ id: clients.id });
  const avisos: string[] = [];
  await carpetasDe(db, row!.id, name, ["PLACAS", "VIDEOS", "PRODUCTOS"]).catch((e) => avisos.push(`No pude crear su carpeta de contenido en Drive: ${e instanceof Error ? e.message : String(e)}`));
  return { ok: true, id: row!.id, slug, avisos };
}

/**
 * Un cliente deja de usar ClickUp (etapa 5). `conservar`: se queda con todo lo copiado (calendario, ideas, video, plan y
 * Enfoque Técnico) y desde ahí manda LMTM-OS. Sin conservar: se borra lo que vino de ClickUp, para un cliente que quedó
 * pegado a la carpeta de otro. En ClickUp no se toca nada, y la carpeta anterior queda anotada en la metadata.
 */
export async function desvincularClickUp(db: Db, clientId: string, conservar: boolean): Promise<{ ok: true; carpetaAnterior: string | null } | { ok: false; motivo: string }> {
  const [c] = await db.select().from(clients).where(eq(clients.id, clientId)).limit(1);
  if (!c) return { ok: false, motivo: "No encuentro ese cliente." };
  const deClickUp = and(eq(clientContextCache.clientId, clientId), like(clientContextCache.source, "clickup-%"));
  await db.transaction(async (tx) => {
    await tx.update(clients).set({
      clickupFolderId: null, clickupListRedesId: null, clickupListVideoId: null, clickupListEnfoqueTecnicoId: null, clickupListsSyncedAt: null,
      planillaSource: null, planillaExternalId: null, crmExternalId: null, updatedAt: new Date(),
      ...(conservar ? {} : { sheetsSpreadsheetId: null, sheetsDetectedAt: null }),
      metadata: metadataSinClickUp(c.metadata as Record<string, unknown> | null, {
        folderId: c.clickupFolderId, redes: c.clickupListRedesId, video: c.clickupListVideoId, enfoque: c.clickupListEnfoqueTecnicoId, crmExternalId: c.crmExternalId,
      }),
    }).where(eq(clients.id, clientId));
    if (conservar) {
      await tx.update(clientContextCache).set({ payload: sql`${clientContextCache.payload} || '{"propio":true}'::jsonb` })
        .where(and(eq(clientContextCache.clientId, clientId), eq(clientContextCache.source, "clickup-enfoque-tecnico")));
    } else {
      await tx.delete(clientContextCache).where(deClickUp);
      // También lo que los agentes dedujeron leyendo esa carpeta (la revisión de sus posteos y de sus ideas).
      await tx.delete(clientMemory).where(and(eq(clientMemory.clientId, clientId), inArray(clientMemory.source, ["clickup", "content-review", "super-redes-feedback"])));
      await tx.delete(calendarioPosteos).where(and(eq(calendarioPosteos.clientId, clientId), not(like(calendarioPosteos.tareaId, "os-%"))));
    }
  });
  return { ok: true, carpetaAnterior: c.clickupFolderId };
}

async function defaultCompanyId(db: Db): Promise<string | null> {
  const [c] = await db.select({ id: companies.id }).from(companies).limit(1);
  return c?.id ?? null;
}

export interface ProvisionResult {
  client: { id: string; slug: string; name: string; created: boolean } | null;
  redesSheet: { id: string; url: string | null } | null;
  script: ScriptProvision | null;
  videoSheet: { id: string; url: string | null } | null;
  videoScript: ScriptProvision | null;
  superRedes: CarpetasCliente | null;
  make: EscenarioCliente | null;
  errors: string[];
}

/** Provision a brand-new client folder coming from ClickUp. Idempotent on slug. */
export async function provisionClientFromClickUp(
  db: Db,
  input: { folderId: string; folderName: string },
): Promise<ProvisionResult> {
  const name = (input.folderName ?? "").trim();
  const out: ProvisionResult = { client: null, redesSheet: null, script: null, videoSheet: null, videoScript: null, superRedes: null, make: null, errors: [] };
  if (!name) {
    out.errors.push("folderName vacío");
    return out;
  }
  const year = new Date().getFullYear();
  const slug = slugify(name);
  const [propio] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.slug, slug)).limit(1);
  if (propio && sinClickUp(propio.metadata)) {
    out.errors.push("ya existe en LMTM-OS y no usa ClickUp: no se le crea planilla ni script");
    return out;
  }

  // 1. Copy the Redes (Cronopost) Sheet template into the Redes folder.
  let sheetId: string | null = null;
  try {
    const copy = (await driveCopy({
      fileId: REDES.template,
      name: `${name} ${year}`,
      parentFolderId: REDES.folder,
    })) as { id?: string; webViewLink?: string };
    if (copy?.id) {
      sheetId = copy.id;
      out.redesSheet = { id: copy.id, url: copy.webViewLink ?? null };
    } else {
      out.errors.push("drive_copy no devolvió id");
    }
  } catch (e) {
    out.errors.push(`sheet redes: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 1b. Copy the Producción de video Sheet template (pedido 24/7: video se
  // provisiona igual que Redes).
  let videoSheetId: string | null = null;
  try {
    const copy = (await driveCopy({
      fileId: VIDEO.template,
      name: `${name.toUpperCase()} - PRODUCCIÓN`,
      parentFolderId: VIDEO.folder,
    })) as { id?: string; webViewLink?: string };
    if (copy?.id) {
      videoSheetId = copy.id;
      out.videoSheet = { id: copy.id, url: copy.webViewLink ?? null };
    } else {
      out.errors.push("drive_copy (video) no devolvió id");
    }
  } catch (e) {
    out.errors.push(`sheet video: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 2. Ensure an LMTM client record (so it shows in the panel with all sections).
  let clientId: string;
  const [existing] = await db.select().from(clients).where(eq(clients.slug, slug)).limit(1);
  if (existing) {
    clientId = existing.id;
    out.client = { id: existing.id, slug: existing.slug, name: existing.name, created: false };
    // Backfill what the existing row is missing. crmExternalId matters for
    // deprovisioning: folderDeleted matches by folder id first, and clients
    // seeded before this webhook existed have none — without it the delete
    // only works while the folder name still matches the slug.
    const patch: Record<string, unknown> = {};
    if (!existing.crmExternalId) patch.crmExternalId = input.folderId;
    if (sheetId && !existing.planillaExternalId) {
      patch.planillaSource = "google_sheets";
      patch.planillaExternalId = sheetId;
    }
    if (Object.keys(patch).length > 0) {
      await db.update(clients).set({ ...patch, updatedAt: new Date() } as never).where(eq(clients.id, existing.id));
    }
  } else {
    const [row] = await db
      .insert(clients)
      .values({
        slug,
        name,
        status: "active",
        tier: "standard",
        currency: "ARS",
        monthlyRetainerCents: 0,
        crmExternalId: input.folderId,
        planillaSource: sheetId ? "google_sheets" : null,
        planillaExternalId: sheetId,
      } as never)
      .returning();
    clientId = (row as { id: string }).id;
    out.client = { id: clientId, slug, name, created: true };
  }

  // 2b. Carpeta del cliente en "super redes" (PLACAS/VIDEOS/PRODUCTOS), donde
  // los agentes guardan lo que generan. Antes aparecía recién con la primera
  // entrega (pedido 29/10: que exista desde el alta).
  try {
    out.superRedes = await carpetasDe(db, clientId, name, ["PLACAS", "VIDEOS", "PRODUCTOS"]);
  } catch (e) {
    out.errors.push(`carpeta super redes: ${e instanceof Error ? e.message : String(e)}`);
  }

  // 3. Auto-create the Cronopost→ClickUp Apps Script (pointed at the new Sheet
  //    + the client's "Redes Sociales" list). Best-effort: needs both the sheet
  //    and the list to exist. When a folder is created from a ClickUp template
  //    its lists can lag the folderCreated event by a moment, so we retry the
  //    lookup for a few seconds before giving up.
  let listId: string | null = null;
  for (let attempt = 0; attempt < 6 && !listId; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 3000));
    listId = await findRedesListId(input.folderId);
  }
  if (sheetId && listId) {
    try {
      out.script = await provisionScriptForClient({ clientName: name, sheetId, clickUpListId: listId });
      // Remember the script id on the client so the health monitor can resolve
      // it directly (instead of matching by name).
      if (out.script?.scriptId) {
        const [row] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
        const meta = {
          ...((row?.metadata as Record<string, unknown>) ?? {}),
          redesScriptId: out.script.scriptId,
          ...(out.script.triggerUrl ? { redesTriggerUrl: out.script.triggerUrl } : {}),
        };
        await db.update(clients).set({ metadata: meta as never, updatedAt: new Date() }).where(eq(clients.id, clientId));
      }
    } catch (e) {
      out.errors.push(`script: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (!listId) {
    out.errors.push("lista 'Redes Sociales' no encontrada en el folder → script no creado");
  }

  // 3b. Apps Script de Producción de video (sheet de producción + lista
  // "Produccion de video" del folder). Mismo best-effort que Redes.
  const videoListId = await findVideoListId(input.folderId);
  if (videoSheetId && videoListId) {
    try {
      out.videoScript = await provisionVideoScriptForClient({ clientName: name, sheetId: videoSheetId, clickUpListId: videoListId });
      const [row] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
      const meta = {
        ...((row?.metadata as Record<string, unknown>) ?? {}),
        ...(out.videoScript?.scriptId ? { videoScriptId: out.videoScript.scriptId } : {}),
        ...(out.videoScript?.triggerUrl ? { videoTriggerUrl: out.videoScript.triggerUrl } : {}),
        videoSheetId,
      };
      await db.update(clients).set({ metadata: meta as never, updatedAt: new Date() }).where(eq(clients.id, clientId));
    } catch (e) {
      out.errors.push(`script video: ${e instanceof Error ? e.message : String(e)}`);
    }
  } else if (!videoListId) {
    out.errors.push("lista 'Produccion de video' no encontrada en el folder → script de video no creado");
  }

  // 3c. Escenario de Make del cliente: copia de la plantilla, APAGADO. Cuentas,
  // redes, prenderlo y el datastore del despachador quedan para el equipo.
  if (makeConfigured()) {
    try {
      out.make = await crearEscenarioCliente(name);
      const [row] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
      const meta = { ...((row?.metadata as Record<string, unknown>) ?? {}), makeScenarioId: out.make.scenarioId };
      await db.update(clients).set({ metadata: meta as never, updatedAt: new Date() }).where(eq(clients.id, clientId));
    } catch (e) {
      out.errors.push(`escenario Make: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 4. File a task for the remaining manual/agent steps (trigger + Make).
  try {
    const fallbackCompanyId = (await defaultCompanyId(db)) ?? undefined;
    const scriptLine = out.script?.scriptUrl
      ? `• Apps Script creado y configurado: ${out.script.scriptUrl}\n` + pasoTrigger(out.script, "crearTriggerDiario")
      : `• Apps Script: ⚠️ no se pudo crear (${out.errors.join("; ") || "revisar"}). Crear a mano desde la plantilla.\n`;
    const videoLine =
      (out.videoSheet?.url ? `• Sheet de Producción de video: ${out.videoSheet.url}\n` : `• Sheet de Producción de video: ⚠️ no se pudo crear, revisar\n`) +
      (out.videoScript?.scriptUrl
        ? `• Apps Script de video creado: ${out.videoScript.scriptUrl}\n` + pasoTrigger(out.videoScript, "crearTriggerDiarioMedianoche")
        : `• Apps Script de video: ⚠️ no se pudo crear. Crear a mano desde la plantilla del folder Scripts.\n`);
    await createClientTask(db, {
      clientId,
      title: `Onboarding ${name}: trigger + scenario Make`,
      description:
        `Cliente nuevo detectado en ClickUp (folder ${input.folderId}). Provisión automática:\n` +
        `• Sheet de Redes: ${out.redesSheet?.url ?? "⚠️ no se pudo crear, revisar"}\n` +
        `• Carpeta de contenido (super redes): ${out.superRedes ? `https://drive.google.com/drive/folders/${out.superRedes.carpeta}` : "⚠️ no se pudo crear, se crea con la primera entrega"}\n` +
        scriptLine +
        videoLine +
        (out.make
          ? `• Escenario de Make ${out.make.creado ? "creado" : "ya existía"} (APAGADO): ${out.make.url}\n`
          : `• Escenario de Make: ⚠️ no se pudo crear. Copiar a mano «AutoPoster: Plantilla Clientes» (1670709).\n`) +
        `Falta para terminar el pipeline (ver skill lmtm-pipeline):\n` +
        `1) Instalar los triggers de AMBOS scripts (1 clic cada uno, ver arriba).\n` +
        `2) Make (equipo): cargar la página de Facebook, la cuenta de Instagram y la empresa de LinkedIn del cliente (vienen vacías), ` +
        `sacar las redes que no use (un dato vacío hace que Make apague el escenario), probarlo, prenderlo y recién ahí anotarlo ` +
        `en el datastore del despachador (19767) con el link de su webhook. Si se anota antes, los posts se apilan y salen todos juntos.\n` +
        `3) Probar una fila de punta a punta y guardar los IDs en el brain del cliente.`,
      taskType: "internal",
      priority: "high",
      source: "clickup-webhook",
      fallbackCompanyId,
    });
  } catch (e) {
    out.errors.push(`tarea onboarding: ${e instanceof Error ? e.message : String(e)}`);
  }

  return out;
}

export interface DeprovisionResult {
  client: { id: string; slug: string; name: string } | null;
  deactivated: boolean;
  note: string;
}

/** Deactivate a client whose ClickUp folder was deleted. Reversible by design. */
export async function deprovisionClientFromClickUp(
  db: Db,
  input: { folderId: string; folderName?: string },
): Promise<DeprovisionResult> {
  // Prefer matching by the stored ClickUp folder id; fall back to slug by name.
  let row =
    (await db.select().from(clients).where(eq(clients.crmExternalId, input.folderId)).limit(1))[0] ?? null;
  if (!row && input.folderName) {
    row = (await db.select().from(clients).where(eq(clients.slug, slugify(input.folderName))).limit(1))[0] ?? null;
  }
  if (!row) {
    return { client: null, deactivated: false, note: "no se encontró cliente LMTM para ese folder" };
  }
  // Ya no usa ClickUp: borrar su carpeta vieja no lo da de baja (la baja se hace desde su ficha).
  if (sinClickUp(row.metadata)) return { client: { id: row.id, slug: row.slug, name: row.name }, deactivated: false, note: "el cliente no usa ClickUp: no se toca" };
  await db
    .update(clients)
    .set({ status: "archived", updatedAt: new Date() })
    .where(eq(clients.id, row.id));
  // We intentionally do NOT delete the Drive Sheet/Script or the Make scenario:
  // they hold history and are trivially restorable. The team can purge manually.
  return {
    client: { id: row.id, slug: row.slug, name: row.name },
    deactivated: true,
    note: "cliente archivado; Sheet/Script/Make se conservan (baja reversible)",
  };
}

/**
 * Reconciliación diaria: el space "Clientes" de ClickUp es la fuente de verdad
 * de qué clientes están activos en el panel. MOVER una carpeta a otro space
 * (ej. "Proyecto undido") no dispara ningún webhook — solo folderCreated /
 * folderDeleted existen — así que los clientes movidos seguían activos
 * (detectado 2026-07-07: 6 clientes "hundidos" seguían en el panel). Regla:
 * cliente activo cuyo folder ya NO está en "Clientes" → archived. Solo esa
 * dirección: reactivar es decisión humana (evita resucitar archivados a mano).
 * Nunca archiva en masa por un fallo transitorio de la API (lista vacía o
 * error → no toca nada).
 */
export async function reconcileClientsWithClickUp(db: Db): Promise<{ archived: number; names: string[] } | null> {
  const token = process.env.CLICKUP_API_TOKEN;
  // LMTM_CLICKUP_RECONCILIAR=off: ClickUp deja de decidir qué clientes están activos (plan 30/11, etapa 5).
  // Hay que ponerlo ANTES de vaciar o suspender ClickUp: si no, una carpeta que falta archiva al cliente.
  if (!token || process.env.LMTM_CLICKUP_RECONCILIAR === "off") return null;
  let folderIds: Set<string>;
  try {
    const r = await fetch(`${CU_API}/space/${CLIENTES_SPACE_ID}/folder?archived=false`, { headers: { Authorization: token } });
    if (!r.ok) return null;
    const json = (await r.json()) as { folders?: Array<{ id: string }> };
    if (!Array.isArray(json.folders) || json.folders.length === 0) return null; // vacío = sospechoso, no tocar
    folderIds = new Set(json.folders.map((f) => String(f.id)));
  } catch {
    return null;
  }

  const rows = await db
    .select({ id: clients.id, name: clients.name, status: clients.status, folderId: clients.clickupFolderId })
    .from(clients)
    .where(eq(clients.status, "active"));
  let archived = 0;
  const names: string[] = [];
  for (const c of rows) {
    if (!c.folderId || folderIds.has(c.folderId)) continue;
    await db.update(clients).set({ status: "archived", updatedAt: new Date() }).where(eq(clients.id, c.id));
    console.log(`[clickup-reconcile] archivado: ${c.name} (su folder ya no está en el space Clientes)`);
    archived += 1;
    names.push(c.name);
  }
  return { archived, names };
}

let reconcileTimer: ReturnType<typeof setInterval> | null = null;
export function initClickUpReconciliation(db: Db): void {
  if (reconcileTimer) return;
  const run = () =>
    reconcileClientsWithClickUp(db)
      .then((r) => { if (r && r.archived > 0) console.log(`[clickup-reconcile] ${r.archived} archivados: ${r.names.join(", ")}`); })
      .catch((e) => console.warn("[clickup-reconcile] failed:", e));
  setTimeout(run, 10 * 60 * 1000);
  reconcileTimer = setInterval(run, 12 * 3600 * 1000);
  console.log("[clickup-reconcile] scheduled folder reconciliation every 12h");
}
