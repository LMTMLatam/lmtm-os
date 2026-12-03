// Calendario propio (plan 30/11, etapa 1). LMTM-OS guarda los posteos de cada cliente, copiados de ClickUp,
// y de esa copia lee el calendario que el cliente ve en su link (solo lectura, apagado hasta prenderlo por
// cliente con metadata.calendarioPorLink). Sigue mandando ClickUp: acá no se escribe nada hacia afuera.
import { and, eq, gte, inArray, isNotNull, lt, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { calendarioCambios, calendarioPosteos, clients, despachos, organicPosts } from "@paperclipai/db";
import { archivarTarea, columnasDeRedes, escribirPosteoRedes, getRedesCalendar, type RedesCalendarItem } from "./clickup-sync.js";
import { mismoTexto, posteoDeLaTarea } from "./pieza-metricas.js";

const DIA = 86_400_000;
/** Cuánto se copia en cada vuelta. Lo anterior a la ventana queda guardado como historia y no se vuelve a tocar. */
const ATRAS = 180 * DIA;
const ADELANTE = 120 * DIA;
/** Hasta cuándo se sigue buscando el posteo real de una pieza ya salida. */
const BUSCAR_POSTEO = 45 * DIA;

export type EstadoCliente = "publicado" | "aprobado" | "en revisión" | "pendiente";

/**
 * Puro. El estado que ve el cliente: sale de «Aprobación de cliente» (lo marca el equipo) y de si ya se publicó.
 * La etiqueta «mandado a make» sola no alcanza: ClickUp la pone aunque el despachador descarte el posteo. Medido el
 * 02/12: de 4 sin aprobar con la etiqueta puesta, ninguno había salido. Vale si está aprobado o si hay posteo real. Y uno
 * que no salió y el equipo pasó a otra fecha conserva la etiqueta: hasta esa fecha no está publicado.
 */
export function estadoParaCliente(p: { publicado: boolean; aprobacion: string | null; postId?: string | null; fecha?: Date }): EstadoCliente {
  const aprobado = /aprobad/i.test(p.aprobacion ?? "");
  if (p.postId || (p.publicado && aprobado && !(p.fecha && p.fecha.getTime() > Date.now()))) return "publicado";
  if (aprobado) return "aprobado";
  if (/revisi/i.test(p.aprobacion ?? "")) return "en revisión";
  return "pendiente";
}

/**
 * Puro. El título que ve el cliente. «post 108» o «N86» son nombres de trabajo: se muestra cómo empieza el copy. Y los
 * corchetes del principio («[Caro · 2026-08-17] …») son notas internas.
 */
export function tituloParaCliente(nombre: string, copy: string | null): string {
  const limpio = nombre.replace(/^\s*(\[[^\]]*\]\s*)+/, "").trim();
  if (limpio && !/^(posteo|post|placa|reel|carrusel|clip|video|historia|story|n)?\s*[#º°.-]*\s*\d*$/i.test(limpio)) return limpio;
  const primera = (copy ?? "").split("\n").map((l) => l.trim()).find((l) => l.length > 3) ?? "";
  if (!primera) return "Publicación";
  return primera.length <= 80 ? primera : `${primera.slice(0, 80).replace(/\s+\S*$/, "")}…`;
}

/** Puro. La fila que se guarda por cada tarea del calendario de ClickUp. */
export function filaDeTarea(clientId: string, t: RedesCalendarItem, sincronizadoAt: Date) {
  return {
    clientId, tareaId: t.id, nombre: t.name.trim(), fecha: new Date(t.date), redes: t.networks, formato: t.format, objetivo: t.objective,
    estado: t.status, aprobacion: t.aprobacion, copy: t.copy, piezaLink: t.pieza, publicado: t.published, campos: t.campos, sincronizadoAt,
  };
}

/** Puro. El cliente carga su calendario en LMTM-OS (etapa 3): ahí manda LMTM-OS y ClickUp recibe. */
export const cargaPropia = (metadata: unknown) => (metadata as { cargaPropia?: unknown } | null)?.cargaPropia === true;

/**
 * Las columnas de la grilla para un cliente SIN lista en ClickUp (alta desde LMTM-OS, etapa 5): su calendario vive
 * solo acá. Las opciones son las que el equipo ya usa en las listas de Redes (leídas de la copia el 01/12).
 */
export const COLUMNAS_PROPIAS: Array<{ clave: string; nombre: string; tipo: string; opciones: string[] }> = [
  { clave: "APROBACION_DE_CLIENTE", nombre: "Aprobación de cliente", tipo: "drop_down", opciones: ["PENDIENTE", "REVISION", "APROBADO"] },
  { clave: "TIPO_DE_CONTENIDO", nombre: "Tipo de Contenido", tipo: "labels", opciones: ["Post", "Carrusel", "Clip corto", "Reel", "Video Largo", "Story", "Articulo"] },
  { clave: "PLATAFORMAS", nombre: "Plataformas", tipo: "labels", opciones: ["Instagram", "Facebook", "LinkedIn", "Google", "YouTube", "Tiktok", "Pinterest"] },
  { clave: "COPY_OY_SUBTITULO", nombre: "Copy o/y Subtitulo", tipo: "text", opciones: [] },
  { clave: "ENLACE_DE_PUBLICACION", nombre: "Enlace de publicación", tipo: "text", opciones: [] },
  { clave: "ESTADO_DE_PRODUCCION", nombre: "Estado de producción", tipo: "drop_down", opciones: ["IDEA", "PRODUCCION DE CONTENIDO", "PROGRAMACION"] },
  { clave: "COMENTARIO_DE_CLIENTE", nombre: "Comentario de cliente", tipo: "text", opciones: [] },
];

/** Puro. Las columnas con nombre propio en la tabla, sacadas de las de la planilla. */
export function tipadosDe(campos: Record<string, string>) {
  const lista = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return {
    redes: lista(campos.PLATAFORMAS), formato: lista(campos.TIPO_DE_CONTENIDO)[0] ?? null, objetivo: campos.OBJETIVO_DE_CONTENIDO?.trim() || null,
    aprobacion: campos.APROBACION_DE_CLIENTE?.trim() || null, copy: campos.COPY_OY_SUBTITULO?.trim() || null, piezaLink: campos.ENLACE_DE_PUBLICACION?.trim() || null,
  };
}

/** Puro. Qué cambió entre lo guardado y lo que llega: una entrada por campo, para el historial. */
export function cambiosDe(
  antes: { nombre: string; fecha: Date; estado: string | null; campos: Record<string, string> } | null,
  despues: { nombre: string; fecha: Date; estado: string | null; campos: Record<string, string> },
): Array<{ campo: string; antes: string | null; despues: string | null }> {
  const out: Array<{ campo: string; antes: string | null; despues: string | null }> = [];
  const ver = (campo: string, a: string | null | undefined, d: string | null | undefined) => {
    if ((a ?? "").trim() !== (d ?? "").trim()) out.push({ campo, antes: a?.trim() || null, despues: d?.trim() || null });
  };
  ver("NOMBRE", antes?.nombre, despues.nombre);
  ver("FECHA", antes?.fecha.toISOString(), despues.fecha.toISOString());
  ver("ESTADO", antes?.estado, despues.estado);
  for (const k of new Set([...Object.keys(antes?.campos ?? {}), ...Object.keys(despues.campos)])) ver(k, antes?.campos[k], despues.campos[k]);
  return out;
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
  const [cliente] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (cargaPropia(cliente?.metadata)) {
    // Acá manda LMTM-OS: de ClickUp solo se trae si la tarea ya se mandó a publicar y las tareas que alguien creó allá.
    // No se pisa ni se borra nada de lo cargado.
    for (const t of items) {
      await db.insert(calendarioPosteos).values(filaDeTarea(clientId, t, marca))
        .onConflictDoUpdate({ target: [calendarioPosteos.clientId, calendarioPosteos.tareaId], set: { publicado: sql`${calendarioPosteos.publicado} or excluded.publicado`, sincronizadoAt: marca } });
    }
    await subirPendientes(db, clientId);
    return { posteos: items.length, borrados: 0, vinculados: await vincularPosteos(db, clientId, ahora) };
  }
  for (let i = 0; i < items.length; i += 200) {
    await db.insert(calendarioPosteos).values(items.slice(i, i + 200).map((t) => filaDeTarea(clientId, t, marca)))
      .onConflictDoUpdate({
        target: [calendarioPosteos.clientId, calendarioPosteos.tareaId],
        set: {
          nombre: sql`excluded.nombre`, fecha: sql`excluded.fecha`, redes: sql`excluded.redes`, formato: sql`excluded.formato`, objetivo: sql`excluded.objetivo`,
          estado: sql`excluded.estado`, aprobacion: sql`excluded.aprobacion`, copy: sql`excluded.copy`, piezaLink: sql`excluded.pieza_link`, campos: sql`excluded.campos`,
          publicado: sql`${calendarioPosteos.publicado} or excluded.publicado`, sincronizadoAt: marca,
        },
      });
  }
  // Lo que estaba en la ventana y ClickUp ya no trae (tarea borrada o movida de fecha) se va de la copia.
  const borrados = await db.delete(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, desde), lte(calendarioPosteos.fecha, hasta), lt(calendarioPosteos.sincronizadoAt, marca)))
    .returning({ id: calendarioPosteos.id });
  return { posteos: items.length, borrados: borrados.length, vinculados: await vincularPosteos(db, clientId, ahora) };
}

/**
 * A cada posteo cuya fecha ya llegó le busca el real, con la misma regla que las métricas. Sin la etiqueta «mandado a make»
 * solo vale el texto: 27 de 32 sin etiqueta habían salido igual (02/12). Un vínculo con otro texto se suelta.
 */
async function vincularPosteos(db: Db, clientId: string, ahora: number): Promise<number> {
  const corte = new Date(ahora - BUSCAR_POSTEO);
  const filas = await db.select({ id: calendarioPosteos.id, fecha: calendarioPosteos.fecha, formato: calendarioPosteos.formato, copy: calendarioPosteos.copy, publicado: calendarioPosteos.publicado, postId: calendarioPosteos.postId }).from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, corte), lte(calendarioPosteos.fecha, new Date(ahora)))).orderBy(calendarioPosteos.fecha);
  if (!filas.length) return 0;
  const posts = await db.select({ id: organicPosts.id, createdTime: organicPosts.createdTime, postType: organicPosts.postType, message: organicPosts.message }).from(organicPosts)
    .where(and(eq(organicPosts.clientId, clientId), gte(organicPosts.createdTime, new Date(corte.getTime() - 15 * DIA)), sql`${organicPosts.permalinkUrl} like '%instagram.com%'`));
  const ajenos = filas.filter((f) => f.postId && mismoTexto(f.copy, posts.find((p) => p.id === f.postId)?.message) === false);
  if (ajenos.length) await db.update(calendarioPosteos).set({ postId: null }).where(inArray(calendarioPosteos.id, ajenos.map((f) => f.id)));
  const tomados = new Set((await db.select({ postId: calendarioPosteos.postId }).from(calendarioPosteos)
    .where(and(eq(calendarioPosteos.clientId, clientId), isNotNull(calendarioPosteos.postId)))).map((r) => r.postId));
  let n = 0;
  for (const f of filas) {
    if (f.postId && !ajenos.includes(f)) continue;
    const post = posteoDeLaTarea(posts, f.fecha, esVideo(f.formato), f.copy);
    if (!post || tomados.has(post.id) || (!f.publicado && !mismoTexto(f.copy, post.message))) continue;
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
    // ClickUp corta a las 100 llamadas por minuto, y ese cupo lo comparten los agentes: de a un cliente por segundo.
    await new Promise((ok) => setTimeout(ok, 1000));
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
      id: f.id, nombre: tituloParaCliente(f.nombre, f.copy), fecha: f.fecha.toISOString(), redes: f.redes, formato: f.formato, estado: estadoParaCliente(f),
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

// ── Carga desde LMTM-OS (etapa 3) ───────────────────────────────────────────

/** Manda a ClickUp un posteo editado acá. Si falla queda pendiente con el motivo, y se reintenta en la próxima vuelta. */
async function subir(db: Db, f: typeof calendarioPosteos.$inferSelect, soloCampos?: string[]): Promise<string | null> {
  const [c] = await db.select({ lista: clients.clickupListRedesId }).from(clients).where(eq(clients.id, f.clientId)).limit(1);
  if (!c?.lista) {
    // Cliente sin ClickUp: el posteo vive solo acá, no hay nada que subir.
    await db.update(calendarioPosteos).set({ pendienteSubir: false, errorSubir: null }).where(eq(calendarioPosteos.id, f.id));
    return null;
  }
  try {
    const campos = soloCampos && !f.tareaId.startsWith("os-") ? Object.fromEntries(soloCampos.map((k) => [k, f.campos[k] ?? ""])) : f.campos;
    const r = await escribirPosteoRedes(db, f.clientId, f.tareaId.startsWith("os-") ? null : f.tareaId, { nombre: f.nombre, fechaMs: f.fecha.getTime(), estado: f.estado, campos });
    await db.update(calendarioPosteos).set({ tareaId: r.tareaId, pendienteSubir: false, errorSubir: r.avisos.length ? r.avisos.join(" · ") : null }).where(eq(calendarioPosteos.id, f.id));
    // Si ya se había despachado con el id provisorio, el registro sigue al id nuevo: si no, saldría dos veces.
    if (r.tareaId !== f.tareaId) await db.update(despachos).set({ tareaId: r.tareaId }).where(and(eq(despachos.clientId, f.clientId), eq(despachos.tareaId, f.tareaId)));
    return r.avisos.length ? r.avisos.join(" · ") : null;
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    await db.update(calendarioPosteos).set({ pendienteSubir: true, errorSubir: error.slice(0, 500) }).where(eq(calendarioPosteos.id, f.id));
    return error;
  }
}

async function subirPendientes(db: Db, clientId: string): Promise<void> {
  const filas = await db.select().from(calendarioPosteos).where(and(eq(calendarioPosteos.clientId, clientId), eq(calendarioPosteos.pendienteSubir, true)));
  for (const f of filas) await subir(db, f);
}

export interface EntradaPosteo { nombre?: string; fecha?: string; estado?: string | null; campos?: Record<string, string> }

/**
 * Guarda un posteo cargado en LMTM-OS (id null = nuevo), anota quién cambió qué y lo manda a ClickUp.
 * Solo para clientes con la carga propia prendida: en los demás sigue mandando la planilla.
 */
export async function guardarPosteo(db: Db, clientId: string, id: string | null, e: EntradaPosteo, quien: string): Promise<{ ok: true; id: string; aviso: string | null } | { ok: false; motivo: string }> {
  const [c] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (!cargaPropia(c?.metadata)) return { ok: false, motivo: "Este cliente todavía carga su calendario en la planilla. Prendé la carga en LMTM-OS desde su ficha." };
  const [actual] = id ? await db.select().from(calendarioPosteos).where(and(eq(calendarioPosteos.id, id), eq(calendarioPosteos.clientId, clientId))).limit(1) : [];
  if (id && !actual) return { ok: false, motivo: "No encuentro ese posteo." };
  const nombre = (e.nombre ?? actual?.nombre ?? "").trim();
  const fecha = e.fecha ? new Date(e.fecha) : actual?.fecha;
  if (!nombre) return { ok: false, motivo: "Falta el nombre." };
  if (!fecha || Number.isNaN(fecha.getTime())) return { ok: false, motivo: "Falta la fecha y la hora de publicación." };
  const campos = { ...(actual?.campos ?? {}), ...Object.fromEntries(Object.entries(e.campos ?? {}).map(([k, v]) => [k, String(v ?? "").trim()])) };
  for (const k of Object.keys(campos)) if (!campos[k]) delete campos[k];
  const nuevo = { nombre, fecha, estado: e.estado === undefined ? actual?.estado ?? null : e.estado, campos };
  const cambios = cambiosDe(actual ?? null, nuevo);
  if (actual && !cambios.length) return { ok: true, id: actual.id, aviso: null };
  const valores = { ...nuevo, ...tipadosDe(campos), pendienteSubir: true, errorSubir: null };
  const [fila] = actual
    ? await db.update(calendarioPosteos).set(valores).where(eq(calendarioPosteos.id, actual.id)).returning()
    : await db.insert(calendarioPosteos).values({ ...valores, clientId, tareaId: `os-${crypto.randomUUID()}` }).returning();
  await db.insert(calendarioCambios).values(cambios.map((x) => ({ ...x, posteoId: fila!.id, quien })));
  // A ClickUp va solo lo que cambió (un posteo nuevo, todo).
  const aviso = await subir(db, fila!, actual ? cambios.map((x) => x.campo).filter((k) => !["NOMBRE", "FECHA", "ESTADO"].includes(k)) : undefined);
  return { ok: true, id: fila!.id, aviso };
}

/**
 * Saca un posteo del calendario: archiva su tarea en ClickUp (se puede recuperar allá) y borra la fila.
 * Uno que ya salió no se saca. Si ClickUp falla no se borra nada.
 */
export async function quitarPosteo(db: Db, clientId: string, id: string): Promise<{ ok: true } | { ok: false; motivo: string }> {
  const [c] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
  if (!cargaPropia(c?.metadata)) return { ok: false, motivo: "Este cliente todavía carga su calendario en la planilla." };
  const [f] = await db.select().from(calendarioPosteos).where(and(eq(calendarioPosteos.id, id), eq(calendarioPosteos.clientId, clientId))).limit(1);
  if (!f) return { ok: false, motivo: "No encuentro ese posteo." };
  if (f.publicado) return { ok: false, motivo: "Ese posteo ya salió: no se saca del calendario." };
  if (!f.tareaId.startsWith("os-")) await archivarTarea(f.tareaId);
  await db.delete(calendarioPosteos).where(eq(calendarioPosteos.id, f.id));
  return { ok: true };
}

/** El mes de un cliente para la grilla de carga: todas las columnas, lo pendiente de subir y las opciones de cada campo. */
export async function calendarioParaCargar(db: Db, clientId: string, mes: string) {
  const l = limitesDelMes(mes);
  if (!l) return null;
  const [c] = await db.select({ metadata: clients.metadata }).from(clients).where(eq(clients.id, clientId)).limit(1);
  const [filas, columnas] = await Promise.all([
    db.select().from(calendarioPosteos).where(and(eq(calendarioPosteos.clientId, clientId), gte(calendarioPosteos.fecha, l.desde), lt(calendarioPosteos.fecha, l.hasta))).orderBy(calendarioPosteos.fecha),
    columnasDeRedes(db, clientId).catch(() => null),
  ]);
  return {
    editable: cargaPropia(c?.metadata), mes, columnas: columnas ?? COLUMNAS_PROPIAS,
    posteos: filas.map((f) => ({ id: f.id, nombre: f.nombre, fecha: f.fecha.toISOString(), estado: f.estado, campos: f.campos, publicado: f.publicado, pendienteSubir: f.pendienteSubir, errorSubir: f.errorSubir })),
  };
}

/** El historial de un posteo, lo más nuevo primero. */
export async function historialDePosteo(db: Db, clientId: string, id: string) {
  return db.select({ quien: calendarioCambios.quien, campo: calendarioCambios.campo, antes: calendarioCambios.antes, despues: calendarioCambios.despues, at: calendarioCambios.at })
    .from(calendarioCambios).innerJoin(calendarioPosteos, eq(calendarioPosteos.id, calendarioCambios.posteoId))
    .where(and(eq(calendarioCambios.posteoId, id), eq(calendarioPosteos.clientId, clientId))).orderBy(sql`${calendarioCambios.at} desc`).limit(200);
}

let reloj: ReturnType<typeof setInterval> | null = null;

/** Copia todos los calendarios cada hora. Se apaga con LMTM_CALENDARIO_PROPIO=off. */
export function initCalendarioPropio(db: Db): void {
  // Con ClickUp apagado no hay de dónde copiar: el calendario ya es el de acá.
  if (reloj || process.env.LMTM_CALENDARIO_PROPIO === "off" || process.env.LMTM_CLICKUP_LEER === "off") return;
  const tick = () => sincronizarCalendarios(db)
    .then((r) => console.log(`[calendario-propio] ${r.clientes} clientes, ${r.posteos} posteos${r.fallaron.length ? `, fallaron: ${r.fallaron.join(", ")}` : ""}`))
    .catch((e) => console.warn("[calendario-propio] falló:", e instanceof Error ? e.message : e));
  setTimeout(() => { void tick(); }, 6 * 60_000).unref?.();
  reloj = setInterval(() => { void tick(); }, 60 * 60_000);
  reloj.unref?.();
}
