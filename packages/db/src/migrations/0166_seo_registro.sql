-- Bitácora de SEO y Google Ads (plan 27/11): por cliente, lo que se encontró (hallazgo) y lo que se hizo (accion),
-- con el porqué, las palabras clave y la medición. Se llena sola: cada análisis SEO guarda sus problemas, cada acción
-- de Google Ads o de web de agent_actions entra con su justificación, y los agentes anotan con lmtmRegistrarSeo.
-- `clave` evita duplicados por cliente: el mismo problema en el mismo sitio es una sola fila.
CREATE TABLE IF NOT EXISTS "seo_registro" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "company_id" uuid NOT NULL REFERENCES "companies"("id") ON DELETE CASCADE,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "area" text NOT NULL,
  "tipo" text NOT NULL,
  "clave" text NOT NULL,
  "titulo" text NOT NULL,
  "porque" text,
  "datos" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "keywords" text[] DEFAULT '{}'::text[] NOT NULL,
  "url" text,
  "gravedad" text,
  "estado" text DEFAULT 'pendiente' NOT NULL,
  "fuente" text NOT NULL,
  "action_id" uuid REFERENCES "agent_actions"("id") ON DELETE SET NULL,
  "agent_id" uuid REFERENCES "agents"("id") ON DELETE SET NULL,
  "medicion" jsonb,
  "resuelto_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS "seo_registro_cliente_clave_uq" ON "seo_registro" ("client_id", "clave");
CREATE INDEX IF NOT EXISTS "seo_registro_area_idx" ON "seo_registro" ("area", "created_at");
