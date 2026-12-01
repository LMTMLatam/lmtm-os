import { pgTable, uuid, text, timestamp, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { clients } from "./clients.js";

/**
 * Lo que LMTM-OS decidió hacer con cada posteo al llegar su hora (plan 30/11, etapas 4 y 6). Una fila por posteo:
 * esa unicidad es el anti-duplicado (el de Make era por cliente y en 2 minutos, y perdía el segundo posteo).
 *
 * modo:   sombra (solo anota qué habría hecho) | make (le pide a Make que publique) | directo (publica LMTM-OS).
 * estado: sombra | descartado (no salió: `decision.descartes` dice por qué) | enviado | publicado | parcial | fallo.
 */
export const despachos = pgTable(
  "despachos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    /** Id de la tarea de ClickUp (o del posteo propio): el posteo puede borrarse de la copia, el registro queda. */
    tareaId: text("tarea_id").notNull(),
    nombre: text("nombre").notNull(),
    /** La hora en la que tenía que salir. */
    fecha: timestamp("fecha", { withTimezone: true }).notNull(),
    modo: text("modo").notNull(),
    estado: text("estado").notNull(),
    /** { destinos: [{ red, forma }], descartes: [{ red, motivo }] } */
    decision: jsonb("decision").$type<Record<string, unknown>>().notNull(),
    /** Por red: { ok, id?, link?, error? }. */
    resultado: jsonb("resultado").$type<Record<string, unknown>>(),
    creadoAt: timestamp("creado_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    tareaUq: uniqueIndex("despachos_tarea_uq").on(t.clientId, t.tareaId),
    fechaIdx: index("despachos_fecha_idx").on(t.fecha),
  }),
);
