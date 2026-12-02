-- La revisión de una idea en LMTM-OS (plan 30/11/2026, etapa 5): aprobar, puntuar y dejar la devolución sin pasar por
-- ClickUp. Columnas nuevas, todas opcionales: no cambia nada de lo que ya se guarda.
ALTER TABLE "content_ideas" ADD COLUMN IF NOT EXISTS "aprobacion" text;
--> statement-breakpoint
ALTER TABLE "content_ideas" ADD COLUMN IF NOT EXISTS "puntaje" integer;
--> statement-breakpoint
ALTER TABLE "content_ideas" ADD COLUMN IF NOT EXISTS "devolucion" text;
--> statement-breakpoint
ALTER TABLE "content_ideas" ADD COLUMN IF NOT EXISTS "revisada_at" timestamp with time zone;
