// Copia de lo que vive en ClickUp y no es el calendario (plan 30/11, etapa 5): tareas de video, plan de marketing e
// ideas de cada cliente, enteras, una vez por día. Solo LEE ClickUp. Sirve para dos cosas: si ClickUp no contesta se
// responde con la copia, y el día que se suspenda alcanza con LMTM_CLICKUP_LEER=off para que LMTM-OS lea solo de acá.
// El Enfoque Técnico ya se guardaba en la misma tabla (client_context_cache). Se apaga con LMTM_COPIA_CLICKUP=off.
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { clients, clientContextCache } from "@paperclipai/db";

const HORA = 3_600_000;

/** Puro. Con LMTM_CLICKUP_LEER=off nada se lee de ClickUp: todo sale de lo que LMTM-OS ya tiene. */
export const leeDeClickUp = (env: string | undefined = process.env.LMTM_CLICKUP_LEER): boolean => env !== "off";

/**
 * Puro. Un cliente que no usa ClickUp (creado en LMTM-OS, o desvinculado). A estos no se les busca carpeta ni planilla por
 * nombre: el 02/12 un alta de prueba llamada «… LMTM …» quedó con la carpeta, la lista y el Enfoque Técnico de LMTM.
 */
export const sinClickUp = (metadata: unknown): boolean => (metadata as { sinClickUp?: unknown } | null)?.sinClickUp === true;

/** Puro. La metadata de un cliente que deja ClickUp: guarda de qué carpeta venía y saca lo que apuntaba allá. */
export function metadataSinClickUp(metadata: Record<string, unknown> | null, ids: Record<string, string | null>): Record<string, unknown> {
  const { superRedesListId, clickupTeamId, clickupSpaceId, ...resto } = metadata ?? {};
  return { ...resto, sinClickUp: true, cargaPropia: true, clickupAnterior: { ...ids, superRedesListId, clickupTeamId, clickupSpaceId } };
}

export interface TareaCopiada {
  id: string; nombre: string; estado: string; cerrada: boolean;
  creada: string | null; actualizada: string | null; vence: string | null;
  url: string | null; texto: string; etiquetas: string[]; campos: Record<string, string>;
}
export type Fuente = "clickup-videos" | "clickup-plan-marketing" | "clickup-ideas";

export async function leerCopia(db: Db, clientId: string, fuente: Fuente): Promise<TareaCopiada[] | null> {
  const [f] = await db.select({ payload: clientContextCache.payload }).from(clientContextCache)
    .where(and(eq(clientContextCache.clientId, clientId), eq(clientContextCache.source, fuente))).limit(1);
  const tareas = (f?.payload as { tareas?: TareaCopiada[] } | undefined)?.tareas;
  return Array.isArray(tareas) ? tareas : null;
}

export async function guardarCopia(db: Db, clientId: string, fuente: Fuente, listaId: string, tareas: TareaCopiada[]): Promise<void> {
  const ahora = new Date();
  const payload = { tareas } as unknown as Record<string, unknown>;
  await db.insert(clientContextCache).values({ clientId, source: fuente, externalId: listaId, payload, fetchedAt: ahora, updatedAt: ahora })
    .onConflictDoUpdate({ target: [clientContextCache.clientId, clientContextCache.source], set: { externalId: listaId, payload, fetchedAt: ahora, updatedAt: ahora } });
}

/** Lee de ClickUp; si ClickUp falla (o está apagado) responde con la copia. Sin copia, el error sigue como siempre. */
export async function deClickUpOCopia<T>(db: Db, clientId: string, fuente: Fuente, leer: () => Promise<T[] | null>, deCopia: (t: TareaCopiada[]) => T[]): Promise<T[] | null> {
  if (!leeDeClickUp()) return deCopia((await leerCopia(db, clientId, fuente)) ?? []);
  try {
    const r = await leer();
    if (r) return r;
    // Sin lista en ClickUp: un cliente desvinculado sigue teniendo lo que se copió.
    const guardada = await leerCopia(db, clientId, fuente);
    return guardada ? deCopia(guardada) : null;
  } catch (e) {
    const copia = await leerCopia(db, clientId, fuente).catch(() => null);
    if (!copia) throw e;
    console.warn(`[clickup-copia] ClickUp no contestó (${fuente}): se responde con la copia. ${e instanceof Error ? e.message : e}`);
    return deCopia(copia);
  }
}

/** Puro. Qué lista de la carpeta del cliente corresponde a cada copia. */
export function listasParaCopiar(listas: Array<{ id: string; name: string }>): Array<{ fuente: Fuente; id: string }> {
  const de = (re: RegExp) => listas.find((l) => re.test(l.name))?.id;
  return ([
    ["clickup-videos", de(/producci[oó]n\s*de\s*video/i)],
    ["clickup-plan-marketing", de(/plan\s*de\s*m(arketing|kt)/i)],
    ["clickup-ideas", de(/super\s*redes/i)],
  ] as Array<[Fuente, string | undefined]>).flatMap(([fuente, id]) => (id ? [{ fuente, id }] : []));
}

/** Copia las listas de un cliente. Una lista que falla no pisa la copia anterior. */
export async function copiarCliente(db: Db, clientId: string, folderId: string): Promise<{ tareas: number; fallaron: string[] }> {
  const { listasDeLaCarpeta, tareasCompletas } = await import("./clickup-sync.js");
  let tareas = 0;
  const fallaron: string[] = [];
  for (const l of listasParaCopiar(await listasDeLaCarpeta(folderId))) {
    try {
      const t = await tareasCompletas(l.id);
      await guardarCopia(db, clientId, l.fuente, l.id, t);
      tareas += t.length;
    } catch (e) {
      fallaron.push(`${l.fuente}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  return { tareas, fallaron };
}

/** Los clientes activos cuya copia tiene más de 20 horas, de a uno y despacio (ClickUp corta en 100 pedidos por minuto). */
export async function copiarClickUp(db: Db): Promise<{ clientes: number; tareas: number; fallaron: string[] }> {
  const activos = await db.select({ id: clients.id, name: clients.name, folder: clients.clickupFolderId }).from(clients)
    .where(and(eq(clients.status, "active"), isNotNull(clients.clickupFolderId)));
  const frescas = new Set((await db.select({ id: clientContextCache.clientId }).from(clientContextCache)
    .where(and(inArray(clientContextCache.source, ["clickup-videos", "clickup-plan-marketing", "clickup-ideas"]), sql`${clientContextCache.fetchedAt} > now() - interval '20 hours'`))).map((r) => r.id));
  let clientes = 0;
  let tareas = 0;
  const fallaron: string[] = [];
  for (const c of activos) {
    if (frescas.has(c.id)) continue;
    try {
      const r = await copiarCliente(db, c.id, c.folder!);
      clientes++;
      tareas += r.tareas;
      if (r.fallaron.length) fallaron.push(`${c.name.trim()} (${r.fallaron.join("; ")})`);
    } catch (e) {
      fallaron.push(`${c.name.trim()} (${e instanceof Error ? e.message : String(e)})`);
    }
    await new Promise((r) => setTimeout(r, 4_000));
  }
  return { clientes, tareas, fallaron };
}

let reloj: ReturnType<typeof setInterval> | null = null;
export function initCopiaClickUp(db: Db): void {
  if (reloj || process.env.LMTM_COPIA_CLICKUP === "off" || !leeDeClickUp()) return;
  let corriendo = false;
  const tick = async () => {
    if (corriendo) return;
    corriendo = true;
    try {
      const r = await copiarClickUp(db);
      if (r.clientes || r.fallaron.length) console.log(`[clickup-copia] ${r.clientes} clientes, ${r.tareas} tareas${r.fallaron.length ? `, fallaron: ${r.fallaron.join(" | ").slice(0, 600)}` : ""}`);
    } catch (e) {
      console.warn("[clickup-copia] falló:", e instanceof Error ? e.message : e);
    } finally {
      corriendo = false;
    }
  };
  setTimeout(() => { void tick(); }, 25 * 60_000).unref?.();
  // Cada 3 horas mira cuáles pasaron las 20: los deploys no la hacen correr de más ni la dejan sin correr.
  reloj = setInterval(() => { void tick(); }, 3 * HORA);
  reloj.unref?.();
}
