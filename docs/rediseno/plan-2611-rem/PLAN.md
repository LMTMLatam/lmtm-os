# Plan 26/11 — Radiografía de marketing (REM) sobre todos los clientes, con nuestro propio ScrapeCreators

Pedido de Naza (26/11): integrar REM (`dansugc/reverse-engineer-marketing`) al panel, que funcione sobre **todos los
clientes**, «para potenciar lo que ya tenemos». ScrapeCreators **no se paga**: se entiende cómo funciona (con REA) y
se desarrolla el propio.

## Decisiones

| # | Decisión | Quién |
|---|---|---|
| D1 | **No se paga ScrapeCreators.** Los datos pagos de REM (anuncios, redes, fundadores) salen de `lmtm-redes`, ampliada | Naza |
| D2 | **Alcance:** cada cliente activo y sus competidores, en automático | Naza |
| D3 | **Informe escrito:** una llamada del servidor a pedido (botón, con confirmación porque gasta), por el camino de modelos que el servidor ya tiene. No un agente de la flota: su cuota semanal ya está justa y esto es una sola llamada | Claude |
| D4 | REM entra **copiado al repo** (`packages/rem`, commit `5b78198`, MIT): no está publicado en npm (`npx reverse-engineer-marketing` da 404) | Claude |
| D5 | REM se suma a `competencia-web.ts` y `competencia-ig.ts`; no los reemplaza | Claude |
| D6 | **Todo se complementa con el Explee propio** (`Projects\outbound`) y se potencian entre sí: ver la sección de abajo | Naza |
| D8 | **Los análisis de REM y del Explee propio se reparten en la semana, para todos los clientes.** Cada cliente tiene su día y cada sitio se relee todas las semanas (antes: una vez por mes) | Naza, 26/11 |
| D9 | La radiografía **es parte del trabajo de los agentes**: la herramienta va en los roles (Estratega y Media buyer) | Naza, 26/11 |
| D10 | Los competidores que descubra el Explee propio (C2) **entran directo** a `competitors`, sin que nadie los acepte. Tiene que funcionar bien | Naza, 26/11 |
| D7 | `lmtm-redes` es la **única** fuente de redes y anuncios. La consumen los dos: REM (en LMTM-OS) y el Explee propio. Ninguno lee Meta, Google, TikTok o Instagram por su cuenta | Claude |

## Los tres sistemas y cómo se potencian (D6, 26/11)

| Sistema | Qué sabe hacer | Dónde corre |
|---|---|---|
| `lmtm-redes` («nuestro ScrapeCreators») | Leer redes y anuncios públicos: TikTok, Instagram, anuncios de Google y de Meta | NAS de la oficina |
| Explee propio (`Projects\outbound`) | Encontrar empresas por rubro y zona, leer su sitio, encontrar personas y emails, puntuar y exportar leads | Sin desplegar (va a Railway) |
| REM (radiografía, en LMTM-OS) | De un sitio, armar cómo consigue clientes esa empresa, canal por canal | Sin integrar todavía |

La clave común es el **dominio**. Conexiones, en el orden en que conviene hacerlas:

| # | Conexión | Qué potencia | Estado |
|---|---|---|---|
| C1 | El Explee propio le pregunta a `lmtm-redes` si cada empresa pauta en Google | El puntaje de cada lead se hace con evidencia («invierte en publicidad») y el CSV sale con píxeles y anuncios | **Hecha el 26/11, sin desplegar** |
| C2 | El Explee propio descubre los competidores reales de cada cliente (mismo rubro y zona), con el sitio y las redes leídos del sitio, y los carga en `competitors` | La competencia del panel: hoy 145 de 171 usuarios de Instagram dan «no encontrada» porque se cargaron a ojo. Con competidores bien cargados rinden la radiografía, Instagram de la competencia y las ideas | **Hecha el 26/11** (ver Estado) |
| C3 | REM usa al Explee propio para no construir dos veces: personas y decisores (S3) en lugar de las rutas de LinkedIn, y un solo buscador (SearXNG) para `/v1/google/search` y para S2 y S3 | Cierra 3 de las rutas que faltan sin escribir lectores nuevos | Por hacer |
| C4 | La radiografía de cada lead entra al mensaje y al CSV («tu competidor tiene 12 avisos activos, vos ninguno») | La prospección, sobre todo la de LMTM para vender sus servicios | Por hacer (necesita la fase 2) |
| C5 | Anuncios de Meta en el Explee propio, solo para la lista corta de leads | Igual que C1, con Meta | **Hecha el 26/11, sin desplegar.** Solo las empresas que encajan fuerte, una cada 15 minutos, tope de 20 por día (`META_ADS_DAILY_LIMIT`) |

Lo que traba todo, y no es código:
- `lmtm-redes` 1.2 no está en el NAS (lo sube una persona con admin).
- El Explee propio no está desplegado (22/11: falta el token de Railway, su Postgres, el modelo y el buscador).
- Desde Railway no se llega al NAS sin Tailscale. LMTM-OS ya tiene el túnel; el Explee propio no. Al desplegarlo hay que
  elegir: sumarle Tailscale o que pase por LMTM-OS. `REDES_URL` y `REDES_TOKEN` ya son variables: el código no cambia.
- El buscador (SearXNG) conviene probarlo en el NAS antes que en Railway: los buscadores suelen frenar a los servidores
  en la nube, como hicieron Instagram y TikTok. No está probado.

## Universo (medido el 26/11 con `lmtmSql`)

60 clientes activos, 51 con web. 486 competidores de 56 clientes; 434 con sitio, **182 sitios distintos**. Unos 233
sitios en total.

## Qué le pide REM a ScrapeCreators

REM llama a `https://api.scrapecreators.com` con el header `x-api-key` (el mismo header que usa `lmtm-redes`). Son 18
rutas. Para apuntarlo a lo nuestro alcanza con cambiar la base y que cada ruta devuelva los campos que REM lee.

| Ruta que pide REM | De dónde sale el dato | Estado al 26/11 |
|---|---|---|
| `/v1/facebook/adLibrary/company/ads` | Biblioteca de Anuncios de Meta | **Hecha** (26/11, sin desplegar). Navegador; los 30 más mostrados y el total |
| `/v1/facebook/adLibrary/search/companies` | Biblioteca de Anuncios de Meta (su buscador) | **Hecha** (26/11, sin desplegar). Id, nombre, alias, Instagram y seguidores |
| `/v1/google/company/ads` | Centro de Transparencia de Google | **Hecha** (26/11, sin desplegar). Pedido directo, sin navegador; primera página (40) |
| `/v1/linkedin/ads/search` | Biblioteca de Anuncios de LinkedIn | Bloqueado: 403 de Cloudflare al navegador oculto. Falta probar con navegador visible |
| `/v3/tiktok/profile/videos` | TikTok | **Hecha.** Ya existía en `lmtm-redes` con otro formato: el servidor la traduce (`tiktokParaRem`) |
| `/v1/tiktok/profile` | TikTok | **Resuelta en el servidor:** `lmtm-redes` no trae seguidores; el perfil va vacío si los videos se leyeron |
| `/v1/tiktok/search/users` | TikTok | Sin hacer: solo se mide el TikTok que el sitio enlaza |
| `/v2/instagram/user/posts` | Instagram | **Hecha sin leer Instagram de nuevo:** sale de lo que ya mide `competencia-ig.ts` por la API oficial (`competencia_posts`). El Instagram del propio cliente no está ahí: queda «sin dato» |
| `/v1/youtube/channel`, `/v1/youtube/channel-videos` | YouTube | **Hechas** (26/11, `lmtm-redes` 1.3, sin desplegar). yt-dlp: suscriptores y los últimos 30 videos por vistas |
| `/v1/google/search` (9 usos) | Buscador | Espera al buscador del Explee propio (C3). Sin esto REM no descubre las cuentas que el sitio no enlaza |
| `/v1/twitter/profile`, `/v1/twitter/user-tweets` | X | Sin investigar |
| `/v1/linkedin/company`, `/v1/linkedin/profile` | LinkedIn | Sin investigar |
| `/v1/reddit/search`, `/v1/reddit/subreddit/details`, `/v1/reddit/post/comments` | Reddit | Sin investigar; poco peso para clientes argentinos |

## Lo que mostró REA (26/11, desde la PC `nachi`, sin iniciar sesión)

Herramienta: `npx -y rea-agents@latest capture-browser-scenario` (REA 6.10.1, Chrome oculto con perfil temporal).
ScrapeCreators es un servidor: su código no se puede ver. Lo que se observó es **la fuente pública** que lee, y lo que
REM espera recibir. Muestras reales en `redes/muestras/` (`meta_adlibrary_*`, `google_ads_search_creatives.json`).

### Meta — Biblioteca de Anuncios
1. El primer pedido a `facebook.com/ads/library/?…` devuelve **403** con una página de 481 bytes cuyo script hace
   `POST /__rd_verify_<token>?challenge=3` y recarga. Recién ahí llega la página (856 KB). Por eso un pedido suelto no
   sirve: hace falta un navegador que corra ese script. No hay captcha ni inicio de sesión.
2. Los primeros **30** anuncios vienen dentro de la página (un `<script type="application/json">` con
   `search_results_connection`: `count` = total de la biblioteca, `edges` y `page_info`). Al bajar, la página pide
   `POST /api/graphql/` → `AdLibrarySearchPaginationQuery`, de a **10 anuncios**, con `cursor`. Variables que importan:
   `activeStatus` (`active`/`all`), `countries` (`["AR"]` o `["ALL"]`), `queryString`, `searchType`
   (`keyword_unordered` o `page`), `viewAllPageID` (la página del anunciante) y `sortData`.
3. `AdLibraryFilterContextProviderQuery` devuelve las páginas que coinciden con la búsqueda (id, nombre, cantidad de
   anuncios) y los idiomas.
4. **Los campos de cada anuncio son los mismos que REM lee de ScrapeCreators:** `ad_archive_id`, `collation_count`,
   `is_active`, `start_date`, `end_date`, `publisher_platform`, `page_name` y `snapshot` (`body.text`, `title`,
   `cta_text`, `link_url`, `display_format`, `cards`, `images`, `videos`, `page_like_count`). Inferencia: ScrapeCreators
   devuelve el anuncio de Meta casi sin tocar y le agrega `results`, `searchResultsCount`, `cursor`, `url` y las
   fechas en texto.
5. El buscador de anunciantes: al escribir en `input[type="search"]` la página pide
   `useAdLibraryTypeaheadSuggestionDataSourceQuery` y recibe `typeahead_suggestions.page_results` con `page_id`,
   `name`, `likes`, `ig_username`, `ig_followers`, `page_alias` y `verification`: los mismos campos que REM lee de
   `/search/companies`. En la portada sin búsqueda el campo no se deja escribir: hay que abrir ya con `q=`.
6. La página abre ordenada por `total_impressions` (de más a menos mostrados), con búsqueda o con página. No se vio
   otro orden: «los más nuevos» no está disponible todavía.
7. Una página sin anuncios trae igual la lista, con `count: 0`: se distingue «0 anuncios» de «no cargó».
8. Los `doc_id` de las consultas cambian con cada versión de Meta. **No se copian al código:** el navegador abre la
   página, baja y se leen las respuestas que la propia página pide.

### Google — Centro de Transparencia de Anuncios
`POST https://adstransparency.google.com/anji/_/rpc/SearchService/SearchCreatives` con
`f.req={"2":40,"3":{"12":{"1":"<dominio>","2":true}},"7":{"1":1,"2":0,"3":2032}}`. Contesta **a un pedido directo**
(sin navegador, sin clave): 40 anuncios por página, token de página siguiente y un estimado del total. Por anuncio:
id del anunciante, id del creativo, formato (código), primera y última vez visto, nombre del anunciante, dominio y el
contenido (imagen o vista previa). Cubre todo lo que REM lee de `/v1/google/company/ads`.

### LinkedIn — Biblioteca de Anuncios
403 «Attention Required» de Cloudflare al navegador oculto. Sin datos todavía.

### Lo que no se probó
- Desde el NAS ni desde Railway: todo salió de la PC `nachi`. El bloqueo depende de la IP.
- Cuántos pedidos seguidos aguanta Meta antes de frenar.

## Reglas (las mismas de `lmtm-redes`)

Solo datos públicos. Sin iniciar sesión con ninguna cuenta. Sin rotar IP ni resolver captchas. A ritmo de persona, con
tope por día. Si aparece un freno: 429 «bloqueado», se corta y se reintenta más tarde. Se estudia la estrategia; no se
republican anuncios ni piezas de la competencia.

## Fases

0. **Probar REM en Node 20.** Copiarlo a `packages/rem`, compilar, correr sin claves contra 3 sitios reales. Si no
   anda, se frena acá.
1. **Nuestro ScrapeCreators** (`redes/redes.py`), cada ruta con test sobre las muestras guardadas:
   1. `/v1/google/company/ads` (pedido directo).
   2. `/v1/facebook/adLibrary/company/ads` y `/search/companies` (navegador; es lo de más valor).
   3. `/v1/google/search` sobre el buscador que ya existe.
   4. `/v2/instagram/user/posts`, `/v1/tiktok/profile`, YouTube.
   5. El resto, según lo que rinda.
   - REM usa `fetch` y `lmtm-redes` se alcanza por el proxy de Tailscale (`NAS_PROXY`): hace falta un adaptador chico
     en el cliente de REM para salir por ese proxy y leer la base de `REDES_URL`.
   - Lo que una ruta no puede leer se devuelve como error: REM lo anota como «no se pudo ver», nunca como «no lo hace».
   - **Al conectar REM (fase 0):** su cliente corta cada pedido a los 45 s y pide los anuncios de Meta de a tres en
     paralelo. `lmtm-redes` atiende Meta de a uno, con 20–40 s entre cargas: hay que subir ese corte o pedir de a uno.
     REM pide dos veces lo mismo (`status=ALL` con y sin `sort_by`): si salen juntos, son dos cargas a Meta; conviene
     sacar el pedido repetido del lado de REM.
2. **Recolección sobre todos.** Migración 0165 (tabla por dominio, corrida actual y anterior). Servicio con reloj: una
   tanda por hora, de a un sitio, cada sitio cada 30 días; apagable con una variable. Sitios: `clients.website_url` de
   los activos y los de `competitors`, con el filtro de `competencia-web.ts`. REM bloquea direcciones privadas
   escritas pero no dominios que resuelven a una: se agrega ese chequeo (el servidor tiene el proxy de Tailscale en
   localhost).
3. **Panel.** `ui/src/app/cliente/Competencia.tsx`: el cliente contra sus competidores por canal; cada competidor se
   abre con su evidencia y link; «sin dato» aparte; botón «Analizar ahora».
4. **Agentes.** `lmtmRadiografiaMarketing` en `agent-tools.ts` y `packages/mcp-server/src/tools.ts`.
5. **Informe escrito** en español, a pedido, validado con el validador de REM (D3).

## Estado

- 26/11: plan aprobado con D1–D3. Investigación con REA hecha para Meta y Google; muestras guardadas. Skills
  `reverse-engineer-anything` y `reverse-engineer-marketing` instaladas en `~/.claude/skills/` de la PC `nachi`.
- 26/11: **fase 1.1 escrita, sin desplegar.** `/v1/google/company/ads` en `redes/redes.py` (versión 1.1): devuelve
  `ads` (anunciante, creativo, formato, primera y última vez visto, link, imagen) y `number_of_ads_estimate`. Probada
  en vivo desde la PC `nachi` (40 anuncios de un dominio grande) y con test sobre la muestra. Solo la primera página.
  Probarla: `python redes.py /v1/google/company/ads domain=<dominio>` (en Git Bash, con `MSYS_NO_PATHCONV=1` adelante:
  si no, la ruta se convierte en una carpeta de Windows). Tests: `python -m unittest test_redes.py` desde `redes/`
  (2 de `Rotacion` fallan en esta PC porque no tiene `curl_cffi`; ya fallaban antes).
- 26/11: **fase 1.2 escrita, sin desplegar** (`redes.py` versión 1.2). Las dos rutas de Meta:
  - `/v1/facebook/adLibrary/company/ads?pageId=…&status=ALL|ACTIVE[&country=AR]`: los 30 anuncios más mostrados de la
    página, como los da Meta, más `url` y las fechas en texto; `searchResultsCount` = total de la biblioteca;
    `cursor` siempre vacío (no pagina). `sort_by` no se lee: la página ya abre por más mostrados.
  - `/v1/facebook/adLibrary/search/companies?query=…[&country=AR]`: las páginas que sugiere el buscador.
  - Probadas en vivo desde la PC `nachi` con Chromium oculto: 30 anuncios y total 947 de una página grande (24 s);
    15 páginas para un nombre (9 s); una página sin anuncios activos devuelve `results: []` y total 0.
  - Si la Biblioteca no carga en 30 s (verificación, inicio de sesión o cambio de página) se frena `meta_ads`
    (30 min, y duplica). Ritmo: 20–40 s entre cargas, tope 120 por día (`REDES_TOPE_META_ADS`).
  - Tests: 24 de 24 con las dependencias de `requirements.txt` instaladas; 7 nuevos sobre muestras reales.
- **Falta para que corra en producción:** que una persona con admin del NAS reemplace `redes.py` en
  `Container/lmtm-redes` y reinicie el contenedor (`redes/LEEME.md` → Actualizar). `/salud` tiene que decir 1.3
  (la 1.3 suma YouTube a la 1.2). No hay dependencias nuevas. Mientras el NAS tenga la versión vieja, cada
  radiografía sale sin anuncios y queda marcada como parcial: se reintenta sola al día siguiente.
- Sin commit: los cambios están en la carpeta de trabajo de `main`.
- 26/11: **C1 escrita, sin desplegar ni commitear** (repo `C:\Users\nachi\Projects\outbound`). `companies/ads.py` pide
  `/v1/google/company/ads` a `lmtm-redes`; la ficha guarda `ads` (migración `0002_ads.sql`); la tarjeta con que se
  puntúa suma píxeles y anuncios; el CSV suma `pixels`, `google_ads` y `google_ads_last_shown`. Sin `REDES_URL`, o si
  `lmtm-redes` no contesta, queda vacío («no se sabe»); 0 es un dato. Probada de punta a punta contra un `lmtm-redes`
  local: un dominio grande dio 80.000 y uno sin anuncios dio 0. Tests: 255 pasan, 3 nuevos.
  - En ese repo `tests/test_e2e.py::test_recorrido_completo` ya fallaba antes del cambio: el reloj de las pruebas está
    fijo en el 23/11 y los trabajos se encolan con la hora real, así que desde el 24/11 nunca «vencen». No se tocó.
  - El `.venv` de ese repo no arranca en la PC `nachi`: Control de aplicaciones de Windows bloquea su `python.exe`.
    Los tests corren con el Python 3.12 de uv y `PYTHONPATH` = repo + `.venv\Lib\site-packages`.
- 26/11 (tarde): **fases 0, 2, 3, 4 y 5 escritas y probadas en esta PC. Sin commit, sin desplegar.**
  - **Fase 0, pasó.** REM copiado a `packages/rem` (`@paperclipai/rem`, ver su `LEEME.md`), compila con el TypeScript
    del repo y corre en Node 20.20: 3 sitios reales de clientes en 4 a 9 s cada uno, sin claves. Tres cambios al código
    de REM, marcados «LMTM:»: acepta el cliente de datos ya armado, mira a qué IP resuelve cada dominio antes de pedir,
    y el validador acepta títulos de sección en castellano. Dependencia nueva: `node-html-parser` (cambió
    `pnpm-lock.yaml`).
  - **Fase 2.** Migración `0165_radiografias` (por dominio: `resumen`, `actual`, `anterior`, `informe`).
    `server/src/services/radiografia.ts`: el cliente `DatosPropios` (lo que REM le pediría a ScrapeCreators sale de
    `lmtm-redes` y de la base; pedidos de a uno; Meta con y sin orden es una sola carga), el reloj (un sitio por hora,
    cada sitio cada 30 días, los parciales al día siguiente; se apaga con `RADIOGRAFIA_APAGADA=1`) y la lectura para la
    ficha. Solo se piden a REM sitio, SEO, historia, pauta y redes: apps, fundadores y comunidad quedan afuera.
    Con Meta a 3 o 4 cargas por sitio, un sitio por hora usa unas 80 de las 120 cargas diarias.
  - **Fase 3.** `ui/src/app/cliente/Radiografia.tsx`, dentro de Competencia: tabla del cliente contra sus competidores
    por canal; cada fila se abre con señales, cambios contra la lectura anterior, muestra de anuncios, evidencia con
    link y lo que no se pudo ver; «Analizar ahora» y «Escribir informe».
  - **Fase 4.** Herramienta `get_radiografia_marketing` (`lmtmRadiografiaMarketing` en el MCP), en la lista de solo
    lectura y en el conector del equipo. **No se agregó a ningún rol de agente** (`server/src/agentes/roles/`): es
    decisión del equipo, por la cuota.
  - **Fase 5.** `escribirInforme`: una llamada por el camino de modelos del servidor (`aiNarrative`), en castellano,
    con las reglas de evidencia de REM. No se guarda si cita evidencias que no existen, le falta una sección o pone
    montos de inversión. **Sin probar con un modelo real** (esta PC no tiene las claves).
  - **Probado de punta a punta** (`server/scripts/probar-radiografia.ts` contra un `lmtm-redes` 1.3 local): el sitio
    de un cliente dio 3 anuncios activos en Meta, unos 12 en Google, 216 suscriptores en YouTube y 1.302 páginas en el
    sitemap, en 99 s y 7 pedidos; la corrida pesa 38 KB.
  - Tests: 18 nuevos en el servidor, 1 ampliado en la interfaz, 26 de 26 en `lmtm-redes`. La suite completa del
    servidor da 151 fallas en esta PC, ninguna de lo tocado: falta el binario de `sqlite3` desde el 17/11 y Postgres
    embebido no arranca.
  - La migración `0165` corre bien en un Postgres 16 embebido (producción es 17), dos veces seguidas, con el
    guardado que hace el servicio.
  - **No se probó:** el panel en un navegador, el servidor levantado con el reloj corriendo, ni nada desde Railway
    o el NAS.
- 26/11 (tarde): **C5 escrita, sin desplegar ni commitear** (repo `Projects\outbound`). `companies/ads.py`:
  `meta_signal` reconoce la página de Meta de la empresa por el Instagram que enlaza su sitio (por el nombre solo no
  se adivina: hay homónimos) y cuenta sus anuncios activos; `meta_ads_tick` es una tarea del trabajador, cada 15
  minutos, una empresa por vuelta, solo las que encajan fuerte (`match = 3`) en alguna campaña. El CSV suma
  `meta_ads_active`. Probada en vivo contra el `lmtm-redes` local: una empresa real, página reconocida, 3 anuncios
  activos, igual que la radiografía. Tests: 257 pasan, 2 nuevos (más el viejo que falla por fecha).
  - **Las cargas de Meta se reparten:** 120 por día en `lmtm-redes` para todos. La radiografía usa unas 80 y el Explee
    propio hasta 40 (20 empresas). Si los dos corren a pleno no queda margen para «Analizar ahora»: bajar
    `META_ADS_DAILY_LIMIT` o subir `REDES_TOPE_META_ADS` cuando se sepa cuánto aguanta Meta desde el NAS.
- 26/11 (noche): **reparto semanal y roles (D8, D9).** `radiografia.ts`: cada cliente tiene su día de la semana
  (sale de su id: `diaDeCliente`), y su sitio y los de sus competidores se releen ese día, todas las semanas, de a 3
  por hora. Un sitio nunca leído espera a su día: la primera pasada también queda repartida. Ya no hay reintento al
  día siguiente para los parciales: se releen a la semana (con el NAS en la versión vieja todos salen parciales, y
  releerlos a diario era cargar los sitios para nada). Para no gastar las cargas de Meta, la página reconocida se
  guarda (`resumen.paginaMeta`) y no se vuelve a buscar: en régimen son unas 2 cargas por sitio y por semana.
  `lmtmRadiografiaMarketing` quedó en los roles Estratega y Media buyer, con sus reglas (sin dato no es «no lo
  hace»; no se habla de inversión). Los competidores que también son clientes de LMTM salen marcados
  (`esClienteDeLaAgencia`). Tests: 21 de la radiografía.
- 26/11 20:30 UTC: **LMTM-OS DESPLEGADO** (deploy `e86d44c2`, commits `0b7a233` y `4eb0f2c` en `main`, desde una
  copia limpia). Salud OK, migración `0165_radiografias` aplicada. El anterior, por si hay que volver: `3b8639bc`.
  - **En producción `lmtm-redes` NO está conectado:** el servicio `lmtm-os` de Railway no tiene `REDES_URL` ni
    `REDES_TOKEN`. Hasta que estén, la radiografía sale solo con lo gratis (sitio, píxeles, SEO, historia) y queda
    marcada como parcial: sin anuncios de Meta ni de Google, sin YouTube ni TikTok. Faltan los pasos de
    `redes/LEEME.md` (instalarlo en el NAS con la versión 1.3 y cargar las dos variables), que hace una persona.
  - `railway ssh` pide registrar una llave SSH en la cuenta de Railway: no se hizo (es un cambio en la cuenta).
  - OpenStreetMap no sirve para descubrir competidores acá: devuelve 1 inmobiliaria con sitio en todo Rosario. C2
    necesita un buscador de verdad.
- 26/11 (noche): **el Explee propio quedó desplegado en Railway y C2 escrita.**
  - Servicios nuevos en el proyecto de LMTM-OS: `outbound` (el Explee propio) y `searxng` (su buscador, solo por la red
    privada). La base es el servicio `Postgres` que ya existía, vacío. Modelo: MiniMax-M3 con la clave de LMTM-OS.
  - En el Explee propio: `POST /competitors/find {domain}` (`companies/competitors.py`). Ficha el sitio del cliente,
    busca «rubro ciudad», lee y ficha hasta 20 candidatos, y deja pasar solo los de la misma ciudad que el modelo
    puntúa 4 de 5 o más como competidor directo. Devuelve cada uno con el Instagram que enlaza su propio sitio.
  - En LMTM-OS: `server/src/services/competidores-explee.ts`. Un cliente cada 30 minutos, en su día de la semana (el
    mismo de su radiografía). Carga directo (D10) hasta 5 nuevos por semana; no suma si el cliente ya tiene 40. No
    entran el propio cliente, los que ya están (por sitio, nombre o Instagram) ni los clientes de la agencia. Lo que
    pasó queda en `clients.metadata.explee`. Se prende con `EXPLEE_URL` y `EXPLEE_KEY`.
  - El buscador desde Railway contesta por Google CSE (DuckDuckGo pide captcha): «inmobiliaria rosario» devolvió 20
    sitios reales de inmobiliarias de Rosario.
  - **Probada en vivo contra el Explee propio de Railway (26/11):**
    - Inmobiliaria de Rosario: 6 inmobiliarias de Rosario, cada una con su sitio y el Instagram de su sitio, en 105 s
      (76 candidatos, 12 fichados). Las 6 son competidores reales.
    - Casa de climatización de Rosario: 1 competidor, correcto, en 4 min 21 s (75 candidatos, 19 fichados). Encontró
      pocos porque el modelo le puso de rubro «comercio_mayorista» y la mitad de las búsquedas salió con eso. Se
      corrigió: ahora busca primero por lo que vende y al final por el rubro. Con eso, el mismo cliente dio 6
      competidores de climatización de Rosario en 74 s.
    - Casa de baterías para autos: 6 casas de baterías de Rosario, 168 s. Fábrica de revestimientos antidesgaste:
      4 fabricantes del mismo nicho en Rosario, 251 s.
    - En las cinco corridas no entró ninguno que no correspondiera: 23 de 23, en cuatro rubros. Son 4 clientes de 51,
      los cuatro de Rosario: falta verlo en otras ciudades y en rubros donde la competencia no es local (turismo).
    - La primera corrida del segundo caso quedó colgada más de 15 minutos por un sitio candidato. Ahora cada sitio tiene
      75 s y la búsqueda entera 8 minutos; lo hecho se guarda candidato por candidato y se ve en `/jobs/{id}`.
  - **`MiniMax-M2` ya no existe** en MiniMax («no longer available»). El Explee propio usa `MiniMax-M3`. LMTM-OS tenía
    `MiniMax-M2` como valor por defecto de su respaldo y no tenía `MINIMAX_MODEL` cargada: ese respaldo no contestaba.
    Arreglado el 26/11 a pedido de Naza (commit `b2b6c71`): `MiniMax-M3` en el servidor, `MiniMax-M3.1-Flash` en los
    agentes.
  - Segundo despliegue de LMTM-OS con esto: commit `6315502`, deploy `f81bf1ef`. Explee propio: commits `085f7ce` y
    `f2804bc`.
- 26/11 (noche): el panel se vio andando en producción con Chrome (ficha de un cliente → Competencia): la tabla, el
  día que le toca, los competidores que también son clientes de LMTM. Dos ajustes salieron de mirar producción
  (commit `19f10fb`): un sitio sin sitemap ya no figura con SEO «No» sino «sin dato», y si el Explee propio falla con
  un cliente se reintenta al día siguiente en vez de a la semana.
- 26/11 21:31 UTC: **primera corrida automática en producción, completa.** LMTM-OS le pidió al Explee propio, por la red
  privada, los competidores de un cliente inmobiliario: 10 hallados, 5 cargados (los que ya tenía no se duplicaron),
  cada uno con su sitio y su Instagram.
  - **Uno de esos 5 era un portal de avisos**, y en la prueba de un hotel de Bariloche había entrado un portal de
    hoteles: para el modelo un portal «vende lo mismo». Se agregó una segunda pregunta («¿es un portal, directorio,
    comparador o medio que lista a otras empresas?») y con 3 de 5 o más queda afuera. Vuelto a probar: los dos portales
    ya no salen. El registro que había entrado se borró de producción (quedaron 4).
  - Calidad medida hasta acá: 6 clientes de 5 rubros y 2 ciudades, unos 36 competidores, 2 errores, los dos portales,
    ya filtrados. **No se midió cuántos competidores reales se pierde**, ni se probaron los 51 clientes.
  - Tercer despliegue de LMTM-OS (`19f10fb`, deploy `aaa061a0`). Explee propio en `7577f9b` (deploy `d52fa075`).
  - Los dominios públicos de prueba del Explee propio y de su buscador se borraron: quedan solo en la red privada.
- 26/11 22:10 UTC: **modelos y primer informe escrito con un modelo real.**
  - Decisión de Naza: `MiniMax-M3` es el modelo principal del servidor y `MiniMax-M3.1-Flash` el de los agentes. Se
    cargaron `MINIMAX_MODEL` y `LMTM_RUNNER_MODELO` en Railway y el valor por defecto del código pasó a M3 (commit
    `b2b6c71`, deploy `681e6a44`). Los agentes de MiniMax ya estaban en M3.1-Flash; Milo (Claude con login de Anthropic)
    y los dos de video (`lmtm-video-sol`) no se tocaron.
  - El informe escrito se pidió para un cliente: la primera vez el modelo lo escribió entero pero quedó a un paso sin
    cita de pasar la revisión. Con un reintento que le dice qué falló (commit `44410c9`, deploy `64483d82`) pasó y se
    guardó. Calidad: estructura, citas y «sin dato» bien; pero leyó «sin sitemap» como «SEO nulo» (el resumen de ese
    sitio era de antes del arreglo) y escribió un par de inferencias sin «Probablemente». Es un informe sobre evidencia
    parcial (sin anuncios).
- **Sigue sin hacer:** C3 y C4, la búsqueda (`/v1/google/search`), LinkedIn, X y Reddit.
  - C2 (competidores reales de cada cliente) y C3 (personas y buscador) necesitan el Explee propio corriendo con su
    buscador: hoy no está desplegado y no hay con qué probarlos. C2 del lado de LMTM-OS es chico: pedir
    `/companies/discover` y `/companies/search` con el rubro y la ciudad del cliente y cargar lo nuevo en
    `competitors`. Queda la decisión de si entran solos o como sugerencia para que alguien los acepte.
  - C4 (la radiografía de cada lead en el mensaje y el CSV): los leads no son sitios de clientes ni de competidores,
    así que hace falta que el Explee propio le pida a LMTM-OS una radiografía a demanda. Con C1 y C5 el CSV ya lleva
    píxeles, anuncios de Google y anuncios activos de Meta, que es lo que más pesa de esa radiografía.
- Trampa de pruebas: con `MSYS_NO_PATHCONV=1` Git Bash tampoco convierte `REDES_DATOS`: si vale `/c/Users/…`, Python
  escribe en `C:\c\Users\…`. Pasar esa variable como ruta de Windows (`C:/Users/…`).
