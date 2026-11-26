# REM, copiado

Copia de [reverse-engineer-marketing](https://github.com/dansugc/reverse-engineer-marketing) (Daniel Hangan, MIT, ver
`LICENSE`), commit `5b78198`. Está copiado y no instalado porque el paquete no está publicado en npm (plan 26/11, D4).

De un sitio arma cómo consigue clientes esa empresa: píxeles, SEO, anuncios, redes, con cada dato atado a una evidencia
y lo que no se pudo ver anotado como «sin dato», nunca como «no lo hace».

Lo usa `server/src/services/radiografia.ts`. Plan: `docs/rediseno/plan-2611-rem/PLAN.md`.

## Qué se sacó

`cli.ts`, `mcp.ts`, `web/`, `setup.ts`, `config.ts`, `runs.ts`, `engines.ts` (línea de comandos, servidor MCP y web
propios de REM) y `analyze/synthesize.ts` (escribía el informe llamando a la API de Anthropic, en inglés: el informe
de LMTM sale por el camino de modelos del servidor). Con eso se fueron `zod`, `@anthropic-ai/sdk` y
`@modelcontextprotocol/sdk`. Los tests de REM no se copiaron.

## Qué se cambió (buscar «LMTM:» en el código)

- `index.ts`: `reverseEngineer` acepta `opts.sc`, el cliente de datos pagos ya armado. Sin eso REM llamaría a
  ScrapeCreators, que no se paga (D1): el servidor le pasa uno que lee de `lmtm-redes` y de la base. Se exporta además
  `ScrapeCreators`, `diffRuns`, `loadHarness`, `systemPrompt` y `assertPublicHost`.
- `http.ts`: antes de cada pedido se mira a qué IP resuelve el dominio y se corta si es privada (`assertPublicHost`).
  REM solo miraba la dirección escrita.

- `report/validate.ts`: `validateReport` acepta los títulos de las secciones (`opts`), porque el informe de LMTM va
  en castellano y con menos secciones.

## Actualizar a una versión nueva de REM

Copiar `src/` y `harness/` del repositorio nuevo, volver a sacar los archivos de arriba y rehacer los tres cambios.
`harness/` tiene que quedar al lado de `src/` y de `dist/`: `harness.ts` lo busca un nivel arriba suyo.
