-- Historia de posiciones en Google por cliente (plan 27/11, F2). web_ranking se reemplaza en cada sincronización y no
-- deja historia; acá queda una foto por semana (la última ventana de 28 días de Search Console de esa semana) de cada
-- búsqueda y página. Con esto se mide si una acción o un hallazgo de SEO mejoró la posición y los clics.
CREATE TABLE IF NOT EXISTS "seo_posiciones" (
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "semana" date NOT NULL,
  "consulta" text NOT NULL,
  "pagina" text DEFAULT '' NOT NULL,
  "posicion" numeric,
  "clics" integer,
  "impresiones" integer,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  PRIMARY KEY ("client_id", "semana", "consulta", "pagina")
);
CREATE INDEX IF NOT EXISTS "seo_posiciones_consulta_idx" ON "seo_posiciones" ("client_id", "consulta", "semana");
