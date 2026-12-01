-- Calendario propio (plan 30/11/2026, etapa 1): LMTM-OS guarda los posteos, copiados de ClickUp.
-- Tabla nueva: no toca nada de lo que existe.
CREATE TABLE IF NOT EXISTS "calendario_posteos" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "tarea_id" text NOT NULL,
  "nombre" text NOT NULL,
  "fecha" timestamp with time zone NOT NULL,
  "redes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "formato" text,
  "objetivo" text,
  "estado" text,
  "aprobacion" text,
  "copy" text,
  "pieza_link" text,
  "publicado" boolean DEFAULT false NOT NULL,
  "post_id" text,
  "sincronizado_at" timestamp with time zone DEFAULT now() NOT NULL,
  "creado_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "calendario_posteos_tarea_uq" ON "calendario_posteos" ("client_id", "tarea_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "calendario_posteos_fecha_idx" ON "calendario_posteos" ("client_id", "fecha");
