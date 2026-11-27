// LMTM-OS: bitácora de SEO y Google Ads por cliente (plan 27/11). Ver migración 0166_seo_registro.sql.

import { pgTable, uuid, text, jsonb, timestamp, index, uniqueIndex, date, numeric, integer, primaryKey } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { clients } from "./clients.js";
import { agents } from "./agents.js";
import { agentActions } from "./agent_actions.js";

export const seoRegistro = pgTable(
  "seo_registro",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    /** seo | google_ads | geo | web */
    area: text("area").notNull(),
    /** hallazgo (lo que se encontró) | accion (lo que se hizo) */
    tipo: text("tipo").notNull(),
    clave: text("clave").notNull(),
    titulo: text("titulo").notNull(),
    porque: text("porque"),
    datos: jsonb("datos").$type<Record<string, unknown>>().notNull().default({}),
    keywords: text("keywords").array().notNull().default([]),
    url: text("url"),
    gravedad: text("gravedad"),
    /** pendiente | hecho | descartado */
    estado: text("estado").notNull().default("pendiente"),
    /** analisis_seo | accion | agente | geo */
    fuente: text("fuente").notNull(),
    actionId: uuid("action_id").references(() => agentActions.id, { onDelete: "set null" }),
    agentId: uuid("agent_id").references(() => agents.id, { onDelete: "set null" }),
    medicion: jsonb("medicion").$type<Record<string, unknown>>(),
    resueltoAt: timestamp("resuelto_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    clienteClaveUq: uniqueIndex("seo_registro_cliente_clave_uq").on(t.clientId, t.clave),
    areaIdx: index("seo_registro_area_idx").on(t.area, t.createdAt),
  }),
);

/** Foto semanal de las búsquedas de Search Console de cada cliente (migración 0167). */
export const seoPosiciones = pgTable(
  "seo_posiciones",
  {
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    /** Lunes de la semana (date ISO). */
    semana: date("semana").notNull(),
    consulta: text("consulta").notNull(),
    pagina: text("pagina").notNull().default(""),
    posicion: numeric("posicion"),
    clics: integer("clics"),
    impresiones: integer("impresiones"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.clientId, t.semana, t.consulta, t.pagina], name: "seo_posiciones_pkey" }),
    consultaIdx: index("seo_posiciones_consulta_idx").on(t.clientId, t.consulta, t.semana),
  }),
);
