-- Radiografía de marketing de cada sitio (plan 26/11, REM): cómo consigue clientes esa empresa, canal por canal, con
-- evidencia. Por dominio, no por cliente: el sitio de un cliente y el de un competidor compartido se leen una vez.
-- `actual` y `anterior` son las dos últimas corridas que salieron bien; `resumen` es lo que lista el panel.
CREATE TABLE IF NOT EXISTS "radiografias" (
  "host" text PRIMARY KEY,
  "estado" text NOT NULL,
  "parcial" boolean DEFAULT false NOT NULL,
  "resumen" jsonb,
  "actual" jsonb,
  "anterior" jsonb,
  "informe" text,
  "informe_at" timestamp with time zone,
  "revisado_at" timestamp with time zone DEFAULT now() NOT NULL
);
