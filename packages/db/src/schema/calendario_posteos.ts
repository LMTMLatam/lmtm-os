import { pgTable, uuid, text, timestamp, jsonb, boolean, index, uniqueIndex } from "drizzle-orm/pg-core";
import { clients } from "./clients.js";

/**
 * El calendario de posteos guardado en LMTM-OS (plan 30/11, etapa 1). Hasta acá se leía en vivo de ClickUp y no
 * quedaba nada. Es una COPIA: manda ClickUp (y sobre ClickUp, la planilla). La llena `services/calendario-propio.ts`
 * y de acá lee el calendario que el cliente ve en su link.
 */
export const calendarioPosteos = pgTable(
  "calendario_posteos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    /** Id de la tarea de ClickUp de la que se copió. */
    tareaId: text("tarea_id").notNull(),
    nombre: text("nombre").notNull(),
    fecha: timestamp("fecha", { withTimezone: true }).notNull(),
    redes: jsonb("redes").$type<string[]>().notNull().default([]),
    formato: text("formato"),
    objetivo: text("objetivo"),
    /** Estado de la tarea y valor de «Aprobación de cliente», tal como están en ClickUp. */
    estado: text("estado"),
    aprobacion: text("aprobacion"),
    copy: text("copy"),
    /** «Enlace de publicacion»: el archivo o la carpeta de Drive con la pieza. */
    piezaLink: text("pieza_link"),
    publicado: boolean("publicado").notNull().default(false),
    /** El posteo real (organic_posts.id), si se pudo reconocer con certeza. */
    postId: text("post_id"),
    /** Todas las columnas de la planilla, por su clave (COPY_OY_SUBTITULO, HORARIO…), como texto. Etapa 3. */
    campos: jsonb("campos").$type<Record<string, string>>().notNull().default({}),
    /** Se editó en LMTM-OS y todavía no llegó a ClickUp; `errorSubir` dice por qué, si falló. */
    pendienteSubir: boolean("pendiente_subir").notNull().default(false),
    errorSubir: text("error_subir"),
    sincronizadoAt: timestamp("sincronizado_at", { withTimezone: true }).notNull().defaultNow(),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tareaUq: uniqueIndex("calendario_posteos_tarea_uq").on(t.clientId, t.tareaId),
    fechaIdx: index("calendario_posteos_fecha_idx").on(t.clientId, t.fecha),
  }),
);

/** Quién cambió qué en un posteo cargado desde LMTM-OS (lo que en la planilla era el historial de versiones). */
export const calendarioCambios = pgTable(
  "calendario_cambios",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    posteoId: uuid("posteo_id").notNull().references(() => calendarioPosteos.id, { onDelete: "cascade" }),
    quien: text("quien").notNull(),
    campo: text("campo").notNull(),
    antes: text("antes"),
    despues: text("despues"),
    at: timestamp("at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ posteoIdx: index("calendario_cambios_posteo_idx").on(t.posteoId, t.at) }),
);
