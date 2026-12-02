// Ideas que viven solo en LMTM-OS (plan 30/11, etapa 5). Para un cliente SIN lista «Super Redes» en ClickUp (los que
// se dan de alta desde LMTM-OS), las ideas del agente se muestran desde content_ideas y la revisión del equipo
// (aprobar, puntaje, devolución) se guarda ahí. Un cliente con lista en ClickUp no pasa por acá: sigue como siempre.
import { and, desc, eq, gte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { clients, contentIdeas, issues } from "@paperclipai/db";
import type { IdeaSuperRedes } from "./video-higgsfield.js";
import type { SrTask } from "./competitor-content.js";

const DIA = 86_400_000;
/** Lo mismo que la lista de ClickUp: pasado este tiempo sin revisar, la idea deja de mostrarse. */
export const VIGENCIA_DIAS = 30;

type Fila = typeof contentIdeas.$inferSelect;

/** Puro. Una idea guardada, con la forma que usa la ficha del cliente. */
export function ideaParaLaFicha(f: Fila): IdeaSuperRedes {
  return {
    id: f.id, nombre: f.title, url: null, status: null, creada: f.createdAt.toISOString(),
    tipo: f.format, estado: "IDEA", aprobacion: f.aprobacion ?? "PENDIENTE",
    copy: f.copy && f.copy.length > 900 ? `${f.copy.slice(0, 900)}…` : f.copy,
    pedida: false, generada: false, productor: null,
  };
}

/** Puro. La misma idea, con la forma que lee el circuito de aprendizaje (lo que aprueba y puntúa el equipo). */
export function ideaParaAprender(f: Fila, ahora = Date.now()): SrTask {
  const revisada = Boolean(f.aprobacion && f.aprobacion !== "PENDIENTE") || f.puntaje != null || Boolean(f.devolucion);
  return {
    id: f.id, name: f.title, ours: true, objetivo: null, estado: "IDEA",
    aprobacion: f.aprobacion ?? "PENDIENTE",
    enCurso: f.aprobacion === "REVISION", cerrada: f.aprobacion === "DESCARTADA",
    creada: f.createdAt.getTime(), pedida: false,
    vencida: !revisada && ahora - f.createdAt.getTime() > VIGENCIA_DIAS * DIA,
    score: f.puntaje, devolucion: f.devolucion,
  };
}

const vigentes = (clientId: string, ahora: number, dias: number) =>
  and(eq(contentIdeas.clientId, clientId), eq(contentIdeas.kind, "posteo"), gte(contentIdeas.createdAt, new Date(ahora - dias * DIA)));

/** Las ideas del cliente para su ficha: las de los últimos 30 días y las que alguien revisó en los últimos 90. */
export async function ideasPropias(db: Db, clientId: string, ahora = Date.now()): Promise<IdeaSuperRedes[]> {
  const filas = await db.select().from(contentIdeas).where(vigentes(clientId, ahora, 90)).orderBy(desc(contentIdeas.createdAt)).limit(200);
  const pedidos = await db.select({ identifier: issues.identifier, status: issues.status, description: issues.description }).from(issues)
    .where(and(eq(issues.clientId, clientId), sql`${issues.status} <> 'cancelled'`, sql`${issues.description} like '%<!-- idea:%'`));
  const porIdea = new Map(pedidos.flatMap((p) => {
    const id = /<!-- idea:([0-9a-f-]{36}) -->/.exec(p.description ?? "")?.[1];
    return id ? [[id, { identifier: p.identifier ?? "s/n", status: p.status }] as const] : [];
  }));
  return filas
    .filter((f) => f.aprobacion !== "DESCARTADA" && (f.revisadaAt != null || ahora - f.createdAt.getTime() <= VIGENCIA_DIAS * DIA))
    .map((f) => ({ ...ideaParaLaFicha(f), productor: porIdea.get(f.id) ?? null }));
}

/** El botón «Generar con el agente» en una idea propia: se la pide al Productor. La misma idea no se pide dos veces. */
export async function pedirPiezaDeIdea(db: Db, clientId: string, id: string): Promise<{ ok: boolean; mensaje: string }> {
  const [f] = await db.select({ idea: contentIdeas, cliente: clients.name }).from(contentIdeas).innerJoin(clients, eq(clients.id, contentIdeas.clientId))
    .where(and(eq(contentIdeas.id, id), eq(contentIdeas.clientId, clientId))).limit(1);
  if (!f) return { ok: false, mensaje: "Esa idea no es de este cliente." };
  const { encargarAlProductor } = await import("./video-agente.js");
  return encargarAlProductor(db, {
    companyId: f.idea.companyId, clientId, clienteNombre: f.cliente.trim(), aPedido: true, marca: `idea:${f.idea.id}`,
    titulo: `${f.idea.format ?? "Pieza"}: ${f.idea.title}`,
    pedido: [`Armá la pieza de esta idea (${f.idea.format ?? "formato a definir"}): ${f.idea.title}`, f.idea.copy, f.idea.devolucion ? `Devolución del equipo, aplicala: ${f.idea.devolucion}` : null].filter(Boolean).join("\n\n"),
  });
}

/** Las mismas ideas para el circuito de aprendizaje (180 días: lo descartado y lo vencido también enseñan). */
export async function ideasParaAprender(db: Db, clientId: string, ahora = Date.now()): Promise<SrTask[]> {
  const filas = await db.select().from(contentIdeas).where(vigentes(clientId, ahora, 180));
  return filas.map((f) => ideaParaAprender(f, ahora));
}

export const APROBACIONES = ["PENDIENTE", "APROBADO", "REVISION", "DESCARTADA"];

const clave = (t: string) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 200);

/**
 * Puro. Lo que el equipo revisó en ClickUp y todavía no está en nuestra base: aprobación, estrellas y devolución de cada
 * idea, apareadas por título. Así, el día que ClickUp se apague, ninguna revisión se pierde.
 */
export function revisionesParaEspejar(
  ideas: Array<{ id: string; title: string; aprobacion: string | null; puntaje: number | null; devolucion: string | null }>, tareas: SrTask[],
): Array<{ id: string; aprobacion: string | null; puntaje: number | null; devolucion: string | null }> {
  const porTitulo = new Map(tareas.filter((t) => t.ours).map((t) => [clave(t.name), t]));
  return ideas.flatMap((i) => {
    const t = porTitulo.get(clave(i.title));
    if (!t) return [];
    const marcada = (t.aprobacion ?? "").toUpperCase();
    const aprobacion = t.cerrada && !t.vencida && !t.pedida && marcada !== "APROBADO" ? "DESCARTADA" : ["APROBADO", "REVISION"].includes(marcada) ? marcada : i.aprobacion;
    const puntaje = t.score != null ? Math.round(t.score) : i.puntaje;
    const devolucion = t.devolucion ?? i.devolucion;
    return aprobacion === i.aprobacion && puntaje === i.puntaje && devolucion === i.devolucion ? [] : [{ id: i.id, aprobacion, puntaje, devolucion }];
  });
}

export async function espejarRevisiones(db: Db, clientId: string, tareas: SrTask[]): Promise<number> {
  const ideas = await db.select({ id: contentIdeas.id, title: contentIdeas.title, aprobacion: contentIdeas.aprobacion, puntaje: contentIdeas.puntaje, devolucion: contentIdeas.devolucion })
    .from(contentIdeas).where(and(eq(contentIdeas.clientId, clientId), eq(contentIdeas.kind, "posteo")));
  const cambios = revisionesParaEspejar(ideas, tareas);
  for (const { id, ...r } of cambios) await db.update(contentIdeas).set({ ...r, revisadaAt: new Date() }).where(eq(contentIdeas.id, id));
  return cambios.length;
}

/** El equipo revisa una idea propia: lo que antes escribía en los campos de la tarea de ClickUp. */
export async function revisarIdeaPropia(
  db: Db, clientId: string, id: string, r: { aprobacion?: string; puntaje?: number | null; devolucion?: string },
): Promise<{ ok: true; avisos: string[] } | { ok: false; motivo: string }> {
  if (r.aprobacion !== undefined && !APROBACIONES.includes(r.aprobacion.toUpperCase())) return { ok: false, motivo: `La aprobación tiene que ser una de: ${APROBACIONES.join(", ")}.` };
  const cambios = {
    ...(r.aprobacion !== undefined ? { aprobacion: r.aprobacion.toUpperCase() } : {}),
    ...(r.puntaje !== undefined ? { puntaje: r.puntaje } : {}),
    ...(r.devolucion !== undefined ? { devolucion: r.devolucion.trim() || null } : {}),
    revisadaAt: new Date(),
  };
  const filas = await db.update(contentIdeas).set(cambios).where(and(eq(contentIdeas.id, id), eq(contentIdeas.clientId, clientId))).returning({ id: contentIdeas.id });
  return filas.length ? { ok: true, avisos: [] } : { ok: false, motivo: "Esa idea no es de este cliente." };
}
