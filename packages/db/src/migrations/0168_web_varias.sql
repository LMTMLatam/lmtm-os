-- Varias webs por cliente (30/11/2026): web_propiedades pasa a tener una fila por web (client_id, web).
-- web_diario y web_ranking siguen por cliente: la sincronización suma las webs del cliente.
-- Las filas que ya estaban quedan con el dominio de la web de Marca (o, si no hay, el del sitio de Search Console).
ALTER TABLE "web_propiedades" ADD COLUMN IF NOT EXISTS "web" text;
--> statement-breakpoint
UPDATE "web_propiedades" p SET "web" = coalesce(
  nullif(lower(regexp_replace(regexp_replace(regexp_replace(c.website_url, '^[a-z]+://', '', 'i'), '^www\.', '', 'i'), '[/:?#].*$', '')), ''),
  nullif(lower(regexp_replace(regexp_replace(regexp_replace(p.gsc_sitio, '^(sc-domain:|[a-z]+://)', '', 'i'), '^www\.', '', 'i'), '[/:?#].*$', '')), ''),
  '')
FROM "clients" c WHERE c.id = p.client_id AND p.web IS NULL;
--> statement-breakpoint
UPDATE "web_propiedades" SET "web" = '' WHERE "web" IS NULL;
--> statement-breakpoint
ALTER TABLE "web_propiedades" ALTER COLUMN "web" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "web_propiedades" DROP CONSTRAINT IF EXISTS "web_propiedades_pkey";
--> statement-breakpoint
ALTER TABLE "web_propiedades" ADD CONSTRAINT "web_propiedades_pkey" PRIMARY KEY ("client_id", "web");
