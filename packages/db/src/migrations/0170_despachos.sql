-- Despacho propio (plan 30/11/2026, etapas 4 y 6): qué decidió LMTM-OS con cada posteo al llegar su hora.
-- Tabla nueva: no toca nada de lo que existe. Una fila por posteo = anti-duplicado por tarea.
CREATE TABLE IF NOT EXISTS "despachos" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "client_id" uuid NOT NULL REFERENCES "clients"("id") ON DELETE CASCADE,
  "tarea_id" text NOT NULL,
  "nombre" text NOT NULL,
  "fecha" timestamp with time zone NOT NULL,
  "modo" text NOT NULL,
  "estado" text NOT NULL,
  "decision" jsonb NOT NULL,
  "resultado" jsonb,
  "creado_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "despachos_tarea_uq" ON "despachos" ("client_id", "tarea_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "despachos_fecha_idx" ON "despachos" ("fecha");
