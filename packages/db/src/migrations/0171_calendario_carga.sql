-- Carga del calendario en LMTM-OS (plan 30/11/2026, etapa 3): todas las columnas de la planilla y el historial.
-- Columnas nuevas con valor por defecto y una tabla nueva: no cambia nada de lo que ya se guarda.
ALTER TABLE "calendario_posteos" ADD COLUMN IF NOT EXISTS "campos" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendario_posteos" ADD COLUMN IF NOT EXISTS "pendiente_subir" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "calendario_posteos" ADD COLUMN IF NOT EXISTS "error_subir" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "calendario_cambios" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "posteo_id" uuid NOT NULL REFERENCES "calendario_posteos"("id") ON DELETE CASCADE,
  "quien" text NOT NULL,
  "campo" text NOT NULL,
  "antes" text,
  "despues" text,
  "at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "calendario_cambios_posteo_idx" ON "calendario_cambios" ("posteo_id", "at");
