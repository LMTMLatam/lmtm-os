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
    sincronizadoAt: timestamp("sincronizado_at", { withTimezone: true }).notNull().defaultNow(),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tareaUq: uniqueIndex("calendario_posteos_tarea_uq").on(t.clientId, t.tareaId),
    fechaIdx: index("calendario_posteos_fecha_idx").on(t.clientId, t.fecha),
  }),
);
