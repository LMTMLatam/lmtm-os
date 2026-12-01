// Calendario propio (plan 30/11, etapa 1). LMTM-OS guarda los posteos de cada cliente, copiados de ClickUp,
// y de esa copia lee el calendario que el cliente ve en su link (solo lectura, apagado hasta prenderlo por
// cliente con metadata.calendarioPorLink). Sigue mandando ClickUp: acá no se escribe nada hacia afuera.
import { and, eq, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { calendarioPosteos, clients, organicPosts } from "@paperclipai/db";
import { getRedesCalendar, type RedesCalendarItem } from "./clickup-sync.js";
import { posteoDeLaTarea } from "./pieza-metricas.js";

const DIA = 86_400_000;
/** Cuánto se copia en cada vuelta. Lo anterior a la ventana queda guardado como historia y no se vuelve a tocar. */
const ATRAS = 180 * DIA;
const ADELANTE = 120 * DIA;
/** Hasta cuándo se sigue buscando el posteo real de una pieza ya salida. */
const BUSCAR_POSTEO = 45 * DIA;

export type EstadoCliente = "publicado" | "aprobado" | "en revisión" | "pendiente";

/** Puro. El estado que ve el cliente: sale de «Aprobación de cliente» (lo marca el equipo) y de si ya se publicó. */
export function estadoParaCliente(p: { publicado: boolean; aprobacion: string | null }): EstadoCliente {
  if (p.publicado) return "publicado";
  if (/aprobad/i.test(p.aprobacion ?? "")) return "aprobado";
  if (/revisi/i.test(p.aprobacion ?? "")) return "en revisión";
  return "pendiente";
}

/** Puro. La fila que se guarda por cada tarea del calendario de ClickUp. */
export function filaDeTarea(clientId: string, t: RedesCalendarItem, sincronizadoAt: Date) {
  return {
    clientId, tareaId: t.id, nombre: t.name.trim(), fecha: new Date(t.date), redes: t.networks, formato: t.format, objetivo: t.objective,
    estado: t.status, aprobacion: t.aprobacion, copy: t.copy, piezaLink: t.pieza, publicado: t.published, sincronizadoAt,
  };
}

/** Puro. Los límites de un mes «AAAA-MM» en hora de Buenos Aires (UTC-3, sin horario de verano). null si está mal escrito. */
export function limitesDelMes(mes: string): { desde: Date; hasta: Date } | null {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(mes);
  if (!m) return null;
  const [a, n] = [Number(m[1]), Number(m[2])];
  return { desde: new Date(Date.UTC(a, n - 1, 1, 3)), hasta: new Date(Date.UTC(a, n, 1, 3)) };
}

const esVideo = (formato: string | null) => /reel|video|clip/i.test(formato ?? "");

/**
 * Copia el calendario de un cliente desde ClickUp. null si el cliente no tiene lista de Redes.
 * Si ClickUp falla tira antes de tocar la tabla: una lectura a medias no borra nada.
 */
export async function sincronizarCalendario(db: Db, clientId: string, ahora = Date.now()): Promise<{ posteos: number; borrados: number; vinculados: number } | null> {
  const desde = new Date(ahora - ATRAS);
  const hasta = new Date(ahora + ADELANTE);
  const items = await getRedesCalendar(db, clientId, desde.getTime(), hasta.getTime(), { todas: true });
  if (!items) return null;
  const marca = new Date(ahora);
  for (let i = 0; i < items.length; i += 200) {
    await db.insert(calendarioPosteos).values(items.slice(i, i + 200).map((t) => filaDeTarea(clientId, t, marca)))
      .onConflictDoUpdate({
        target: [calendarioPosteos.clientId, calendarioPosteos.tareaId],
        set: {
          nombre: sql`excluded.nombre`, fecha: sql`excluded.fecha`, redes: sql`excluded.redes`, formato: sql`excluded.formato`, objetivo: sql`excluded.objetivo`,
          estado: sql`excluded.estado`, aprobacion: sql`excluded.aprobacion`, copy: sql`excluded.copy`, piezaLink: sql`excluded.pieza_link`,
          publicado: sql`excluded.publicado`, sincronizadoAt: marca,
        },
      });
  }
  // Lo que estaba en la ventana y ClickUp ya no trae (tarea borrada o movida de fecha) se va de la copia.
  const borrados = await db.delete(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, desde), lte(calendarioPosteos.fecha, hasta), lt(calendarioPosteos.sincronizadoAt, marca)))
    .returning({ id: calendarioPosteos.id });
  return { posteos: items.length, borrados: borrados.length, vinculados: await vincularPosteos(db, clientId, ahora) };
}

/** A cada pieza ya salida le busca su posteo real, con la misma regla que las métricas: uno solo en la ventana o nada. */
async function vincularPosteos(db: Db, clientId: string, ahora: number): Promise<number> {
  const corte = new Date(ahora - BUSCAR_POSTEO);
  const filas = await db.select({ id: calendarioPosteos.id, fecha: calendarioPosteos.fecha, formato: calendarioPosteos.formato }).from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), eq(calendarioPosteos.publicado, true), sql`${calendarioPosteos.postId} is null`, gte(calendarioPosteos.fecha, corte), lte(calendarioPosteos.fecha, new Date(ahora))));
  if (!filas.length) return 0;
  const posts = await db.select({ id: organicPosts.id, createdTime: organicPosts.createdTime, postType: organicPosts.postType }).from(organicPosts)
    .where(and(eq(organicPosts.clientId, clientId), gte(organicPosts.createdTime, new Date(corte.getTime() - DIA)), sql`${organicPosts.permalinkUrl} like '%instagram.com%'`));
  const tomados = new Set((await db.select({ postId: calendarioPosteos.postId }).from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), isNotNull(calendarioPosteos.postId)))).map((r) => r.postId));
  let n = 0;
  for (const f of filas) {
    const post = posteoDeLaTarea(posts, f.fecha, esVideo(f.formato));
    if (!post || tomados.has(post.id)) continue;
    await db.update(calendarioPosteos).set({ postId: post.id }).where(eq(calendarioPosteos.id, f.id));
    tomados.add(post.id);
    n++;
  }
  return n;
}

/** Todos los clientes activos con lista de Redes, de a uno. Un cliente que falla no frena a los demás. */
export async function sincronizarCalendarios(db: Db): Promise<{ clientes: number; posteos: number; fallaron: string[] }> {
  const lista = await db.select({ id: clients.id, name: clients.name }).from(clients).where(and(eq(clients.status, "active"), isNotNull(clients.clickupListRedesId)));
  const out = { clientes: 0, posteos: 0, fallaron: [] as string[] };
  for (const c of lista) {
    try {
      const r = await sincronizarCalendario(db, c.id);
      if (r) { out.clientes++; out.posteos += r.posteos; }
    } catch (e) {
      out.fallaron.push(c.name.trim());
      console.warn(`[calendario-propio] ${c.name.trim()}:`, e instanceof Error ? e.message : e);
    }
  }
  return out;
}

export interface PosteoPublico {
  id: string; nombre: string; fecha: string; redes: string[]; formato: string | null; estado: EstadoCliente;
  copy: string | null; postUrl: string | null;
  /** "post": la imagen del posteo real. "pieza": la miniatura de Drive, que se pide aparte. null: no hay. */
  imagen: { tipo: "post"; url: string } | { tipo: "pieza" } | null;
}

/** El mes de un cliente tal como lo ve en su link. Sale de la copia propia: no llama a ClickUp. */
export async function calendarioDelMes(db: Db, clientId: string, mes: string): Promise<PosteoPublico[] | null> {
  const l = limitesDelMes(mes);
  if (!l) return null;
  const filas = await db.select().from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, l.desde), lt(calendarioPosteos.fecha, l.hasta)))
    .orderBy(calendarioPosteos.fecha);
  const ids = filas.map((f) => f.postId).filter((x): x is string => !!x);
  const posts = ids.length
    ? await db.select({ id: organicPosts.id, url: organicPosts.permalinkUrl, foto: organicPosts.fullPicture }).from(organicPosts).where(inArray(organicPosts.id, ids))
    : [];
  const porId = new Map(posts.map((p) => [p.id, p]));
  return filas.map((f) => {
    const post = f.postId ? porId.get(f.postId) : undefined;
    return {
      id: f.id, nombre: f.nombre, fecha: f.fecha.toISOString(), redes: f.redes, formato: f.formato, estado: estadoParaCliente(f),
      copy: f.copy, postUrl: post?.url ?? null,
      imagen: post?.foto ? { tipo: "post", url: post.foto } : idDePieza(f.piezaLink) ? { tipo: "pieza" } : null,
    };
  });
}

/** Puro. El id de Drive de la pieza y si es carpeta (un carrusel) o archivo. null si el link no es de Drive. */
export function idDePieza(link: string | null): { id: string; carpeta: boolean } | null {
  const s = link ?? "";
  const carpeta = /\/folders\/([\w-]{10,})/.exec(s)?.[1];
  if (carpeta) return { id: carpeta, carpeta: true };
  const archivo = /\/d\/([\w-]{10,})/.exec(s)?.[1] ?? /[?&]id=([\w-]{10,})/.exec(s)?.[1];
  return archivo ? { id: archivo, carpeta: false } : null;
}

/** La miniatura de la pieza de un posteo de ESE cliente. De una carpeta, la del primer archivo por nombre. */
export async function miniaturaDelPosteo(db: Db, clientId: string, posteoId: string): Promise<{ bytes: Buffer; mime: string } | null> {
  if (!/^[0-9a-f-]{36}$/i.test(posteoId)) return null;
  const [f] = await db.select({ piezaLink: calendarioPosteos.piezaLink }).from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.id, posteoId), eq(calendarioPosteos.clientId, clientId))).limit(1);
  const pieza = idDePieza(f?.piezaLink ?? null);
  if (!pieza) return null;
  const { drive, miniaturaDeDrive } = await import("./contenido-drive.js");
  let fileId = pieza.id;
  if (pieza.carpeta) {
    const q = encodeURIComponent(`'${pieza.id}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`);
    const r = await drive<{ files?: Array<{ id: string }> }>(`files?q=${q}&orderBy=name&pageSize=1&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true`);
    if (!r.files?.[0]) return null;
    fileId = r.files[0].id;
  }
  return miniaturaDeDrive(fileId, 640);
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** Copia todos los calendarios cada hora. Se apaga con LMTM_CALENDARIO_PROPIO=off. */
export function initCalendarioPropio(db: Db): void {
  if (reloj || process.env.LMTM_CALENDARIO_PROPIO === "off") return;
  const tick = () => sincronizarCalendarios(db)
    .then((r) => console.log(`[calendario-propio] ${r.clientes} clientes, ${r.posteos} posteos${r.fallaron.length ? `, fallaron: ${r.fallaron.join(", ")}` : ""}`))
    .catch((e) => console.warn("[calendario-propio] falló:", e instanceof Error ? e.message : e));
  setTimeout(() => { void tick(); }, 6 * 60_000).unref?.();
  reloj = setInterval(() => { void tick(); }, 60 * 60_000);
  reloj.unref?.();
}
