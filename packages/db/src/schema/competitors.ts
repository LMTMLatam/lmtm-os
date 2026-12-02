// LMTM-OS: competitor library + generated content ideas. See migration
// 0108_competitors_content.sql.

import { pgTable, uuid, text, jsonb, timestamp, index, integer, boolean } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { clients } from "./clients.js";

// ── Competitors: manually-curated per client ──────────────────────────────────
export const competitors = pgTable(
  "competitors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    fbPageUrl: text("fb_page_url"),
    igHandle: text("ig_handle"),
    website: text("website"),
    notes: text("notes"),
    // Pasted ad copies / links the team observed from this competitor.
    sampleAds: jsonb("sample_ads").$type<Array<{ text?: string; url?: string }>>().notNull().default([]),
    // Lo que contestó Instagram al medirlo (competencia-ig.ts): "ok", "no_encontrada", "no_es_empresa" o el error.
    igEstado: text("ig_estado"),
    igSeguidores: integer("ig_seguidores"),
    igRevisadoAt: timestamp("ig_revisado_at", { withTimezone: true }),
    /** Lectura de su Facebook con ScrapeCreators (migración 0157). */
    fbEstado: text("fb_estado"),
    fbRevisadoAt: timestamp("fb_revisado_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ clientIdx: index("competitors_client_idx").on(t.clientId) }),
);
export type Competitor = typeof competitors.$inferSelect;
export type NewCompetitor = typeof competitors.$inferInsert;

// Publicaciones públicas de la competencia en Instagram (migración 0155). Por
// usuario, no por fila de competidor: dos clientes pueden compartirlo.
export const competenciaPosts = pgTable(
  "competencia_posts",
  {
    id: text("id").primaryKey(),
    usuario: text("usuario").notNull(),
    texto: text("texto"),
    formato: text("formato"),
    /** null = la cuenta oculta los me gusta: no se mide. */
    meGusta: integer("me_gusta"),
    comentarios: integer("comentarios"),
    publicadoAt: timestamp("publicado_at", { withTimezone: true }).notNull(),
    permalink: text("permalink"),
    angulo: text("angulo"),
    anguloAt: timestamp("angulo_at", { withTimezone: true }),
    /** Tipo de video (slug de video_tipos, "otro" o "sin-texto"); lo pone video-tipos.ts. Migración 0161. */
    tipoVideo: text("tipo_video"),
    tipoVideoAt: timestamp("tipo_video_at", { withTimezone: true }),
    syncedAt: timestamp("synced_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ usuarioIdx: index("competencia_posts_usuario_idx").on(t.usuario, t.publicadoAt) }),
);

// La portada de la web de cada competidor (migración 0164, competencia-web.ts). Por dominio.
export const competenciaWebs = pgTable("competencia_webs", {
  host: text("host").primaryKey(),
  titulo: text("titulo"),
  descripcion: text("descripcion"),
  /** Los h1 y h2 de la portada. */
  encabezados: jsonb("encabezados").$type<string[]>().notNull().default([]),
  /** "ok" o por qué no se pudo leer. */
  estado: text("estado").notNull(),
  revisadoAt: timestamp("revisado_at", { withTimezone: true }).notNull().defaultNow(),
});

// La radiografía de marketing de cada sitio (migración 0165, radiografia.ts). Por dominio.
export const radiografias = pgTable("radiografias", {
  host: text("host").primaryKey(),
  /** "ok" o por qué no se pudo armar. */
  estado: text("estado").notNull(),
  /** true = los anuncios no se pudieron leer (lmtm-redes sin conectar o frenada): se reintenta al día siguiente. */
  parcial: boolean("parcial").notNull().default(false),
  /** Lo que lista el panel: marca y canales (ResumenRadiografia en radiografia.ts). */
  resumen: jsonb("resumen").$type<Record<string, unknown>>(),
  /** Las dos últimas corridas que salieron bien, como las entrega REM. */
  actual: jsonb("actual").$type<Record<string, unknown>>(),
  anterior: jsonb("anterior").$type<Record<string, unknown>>(),
  /** El informe escrito, a pedido. */
  informe: text("informe"),
  informeAt: timestamp("informe_at", { withTimezone: true }),
  revisadoAt: timestamp("revisado_at", { withTimezone: true }).notNull().defaultNow(),
});

// ── Content ideas: AI-generated, split pauta (paid) vs posteo (organic) ───────
export const contentIdeas = pgTable(
  "content_ideas",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
    clientId: uuid("client_id").notNull().references(() => clients.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // pauta | posteo
    format: text("format"),
    title: text("title").notNull(),
    copy: text("copy"),
    rationale: text("rationale"),
    source: text("source"),
    batchId: uuid("batch_id"),
    /** La revisión del equipo cuando la idea vive solo en LMTM-OS (migración 0172): PENDIENTE, APROBADO, REVISION o DESCARTADA. */
    aprobacion: text("aprobacion"),
    puntaje: integer("puntaje"),
    devolucion: text("devolucion"),
    revisadaAt: timestamp("revisada_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({ clientIdx: index("content_ideas_client_idx").on(t.clientId, t.kind) }),
);
export type ContentIdea = typeof contentIdeas.$inferSelect;
export type NewContentIdea = typeof contentIdeas.$inferInsert;
