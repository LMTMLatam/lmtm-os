# Absorber la publicación en LMTM-OS (30/11/2026)

Pedido del usuario (30/11): que LMTM-OS maneje la publicación, no que solo la vigile. Meta de fondo: agentes con acceso a todo y una agencia de 2 personas.

## Lo que condiciona el plan

LMTM-OS **no puede publicar en ninguna red**. Su app de Meta pide solo lectura (`routes/meta.ts`: `pages_read_engagement`, `instagram_basic`, `instagram_manage_insights`, ads). Los permisos de publicar en Facebook, Instagram, LinkedIn, YouTube, Pinterest y TikTok los tienen las conexiones de Make. Tenerlos propios es una revisión de app por red.

Por eso son dos tramos: primero LMTM-OS reemplaza lo frágil (el despachador y después los Apps Scripts) y Make queda como último tramo; después, red por red, la publicación directa.

## Especificación del despachador `1427144`

Leída del blueprint y de ejecuciones del 26 al 30/11 (solo lectura). Lo marcado «sin confirmar» no se vio en una ejecución.

**Disparador.** Módulo 25, webhook `610263`. El payload trae la tarea de ClickUp entera (`id`, `name`, `folder.name`, `start_date`, `attachments`, `custom_fields[]`). No vuelve a pedir la tarea. Quién llama al webhook no se ve desde Make (sin confirmar: una automatización de ClickUp).

**Router 900, dos rutas.**
- Ruta A (hora de Buenos Aires menor a 7): módulo 901 pone `start_date` = hoy 09:00 y 902 comenta «Este post no tiene horario en la planilla… Lo pasé a las 09:00». No mira la aprobación.
- Ruta B:
  - 31: filtro hora ≥ 7 **y** «Aprobación de cliente» (campo `f7103b6e-…`) con orderindex 2 (0 PENDIENTE, 1 REVISION, 2 APROBADO).
  - 34: itera Plataformas. Filtro: «Copy o/y Subtitulo» existe y APROBADO.
  - 59 y 60: traducen Plataformas y Tipo de Contenido a texto separado por coma.
  - 72: busca en el data store `19767` el registro con `Client name` = nombre de la carpeta de ClickUp (sin distinguir mayúsculas). Sin registro, corta.
  - 73: POST al webhook del cliente, con el filtro anti-duplicado.
  - 74: escribe `Last sent date = now` en ese registro.

**Variables de 31.** `Platforms` (campo `333fef61-0bc6-4288-ab92-e64557e2378c`), `Client` (`trim(folder.name)`), `Content Types` (campo «Tipo de Contenido»), `Copy o/y Subtitulo`, `CUTaskID`, `Publish Date` (campo `fe5075a0-…` «Dia de publicacion»), `Client Post Status`, `driveLink` (campo `45215b02-…` «Enlace de publicacion»).

**Plataformas** (UUID de la lista `901306778138`; sin confirmar que valgan en las listas de todos los clientes).

| UUID | ClickUp | Sale como |
|---|---|---|
| `db88b659-6992-43e0-836c-0f06011f9187` | Facebook | Facebook |
| `c7cfda8c-df95-415b-a8c6-154df1e2085c` | Instagram | Instagram |
| `08746a3e-0538-410b-a549-833f8bec16a9` | LinkedIn | LinkedIn |
| `15741f99-e01e-4acc-97cf-14c01d1c5eb0` | Tiktok | TikTok |
| `ed598575-c788-4cf3-a66c-f0cba6403a26` | Snapchat | SnapChat |
| `caea6ce4-1d54-486b-a284-1c3233a36a9e` | Pinterest | Pinterest |
| `ba272323-09dc-4a1a-a980-2c09441c1d11` | YouTube | Youtube |
| `a0f6c027-314a-492e-a1ab-83bb0baf4fa9` | Google | Google |
| `31fbaf1d-b471-4a85-aeb7-27abbd104259` | (ya no existe) | Twitter |
| `bca3e9ef-dc20-4f5f-b87c-19230e564be2` | WhatsApp | se pierde |
| `c254518a-a4ba-459f-b5a3-7fcfbc6789ab` | Reddit | se pierde |

**Tipo de Contenido.**

| UUID | ClickUp | Sale como |
|---|---|---|
| `9ba598c4-49c7-47bd-a285-e34dc1d3528e` | Post | Post |
| `a5b0e16e-7d81-4fcc-8776-3a5082373e3b` | Story | Story |
| `e3e12264-9468-4db8-a59d-7660cd8d399d` | Articulo | Article |
| `898b0dd1-cc04-4aa4-8085-ac4ab14a6eeb` | Blog | Blog |
| `df807b57-8bb1-4a60-8cb0-42618ad1ba1c` | Tips y Trucos | Tips |
| `26d06ae0-2233-46d9-82c7-920a3d74ddec` | Clip corto | Video_Clip |
| `9e7aa5c3-06fd-41ae-9aa7-4643df082e19` | Video Largo | Video_Large |
| `1424af28-e83c-4e9f-8489-289d09afe8d0` | (ya no existe) | Carousel |
| `26d6d2ca-17f9-4648-8010-b071abbbd2e8` | Carrusel | Carousel |
| `280c28ab-14a0-4936-85e2-d5d0b1576e5a` | Photo Post | Photo_Post |
| `51c3b6b4-8f77-4ddb-badc-cc6373c460dc` | Guia | se pierde |
| `0ab4c270-bbcf-43a4-8c77-198065cea948` | Vivo | se pierde |
| `6abeedfd-6ffe-40ab-817c-c2ec0390eba5` | Reel | se pierde |

El `switch` no tiene valor por defecto: lo que no está en la tabla sale vacío.

**Data store `19767`** (72 registros). Campos: `Client name`, `webhook`, `Last sent date`, `Last sent task ID` (este último no lo usa nadie). El webhook de cada cliente es secreto: no va en este archivo ni en el vault.

**Anti-duplicado (filtro de 73).** Pasa si `now` es mayor que `Last sent date` + 2 minutos. La clave es el cliente, no la tarea: dos posts distintos del mismo cliente con menos de 2 minutos de diferencia, el segundo se pierde sin rastro.

**Payload al escenario del cliente.** POST JSON, timeout 40 s, autenticado con una clave guardada en Make (keychain `249923`):

```
taskID              ← id de la tarea
Client              ← nombre de la carpeta
Content Types       ← tipos traducidos, separados por coma
Platforms           ← plataformas traducidas, separadas por coma
Copy o/y Subtitulo  ← el literal "map from CU task"
Publish Date        ← fecha + "T" + Horario + ":00"
Client Post Status  ← APROBADO
driveLink           ← «Enlace de publicacion», o "No Link Found"
```

`Horario` no existe entre las variables de 31: en la ejecución del 30/11 17:00 UTC salió `"Publish Date": "2026-11-30T:00"`. No rompe nada porque la plantilla del cliente no usa ese campo.

**Fallos.** El despachador no tiene manejador de error ni pone etiquetas. Si 73 falla, 74 no corre. El 30/11 tenía 5 ejecuciones incompletas.

## El escenario del cliente (plantilla `1670709`)

- Del payload usa `taskID`, `Content Types`, `Platforms` y `driveLink`. Vuelve a pedir la tarea a ClickUp (módulo 64) y de ahí saca el copy.
- Ramifica comparando texto («contiene») sobre `Platforms` y `Content Types`.
- Solo texto: tipo `Article`, a Facebook o LinkedIn.
- Con pieza: si `driveLink` es de archivo, baja el archivo y lo sube como adjunto de la tarea; esa URL es la pública para Instagram, video de Facebook y Pinterest. Si es de carpeta, lista todos los archivos.
- Foto: `Photo_Post`, o exactamente `Post` con mime de imagen. Video: `Video_Clip` (YouTube lo sube como short) y `Video_Large`. Carrusel: carpeta con más de un archivo, solo Instagram y Facebook, ordenado por nombre.
- Errores: comentario en la tarea para Facebook, LinkedIn, Pinterest y YouTube, solo si `error.type` contiene «Error». Instagram reintenta 3 veces y no comenta.

## Por dónde un post se pierde sin rastro (lo que el reemplazo tiene que avisar)

1. No APROBADO al llegar la hora.
2. Copy vacío.
3. La carpeta no tiene registro en el data store.
4. Ventana de 2 minutos por cliente.
5. Plataformas o tipos vacíos, o con un valor sin traducción (WhatsApp, Reddit, Guia, Vivo, Reel).
6. En el escenario del cliente: TikTok, Twitter, SnapChat y Google no tienen rama; Story, Blog y Tips tampoco; `Post` con carpeta; `Carousel` con un solo archivo o hacia LinkedIn, Pinterest o YouTube; carpeta con varios archivos sin `Carousel`; mime que no coincide con el tipo; sin link de Drive.
7. Antes de las 7:00 se reprograma a las 9:00 aunque no esté aprobado (sin confirmar que ClickUp vuelva a disparar).

## Fases

Cada fase se prueba antes de pasar a la siguiente. Ninguna publica nada distinto de lo que hoy sale hasta la fase 3.

| Fase | Qué | Publica | Se vuelve atrás |
|---|---|---|---|
| 0 | Especificación (este archivo) | no | — |
| 1 | Despacho en sombra: función pura `decidirDespacho(tarea, cliente, ahora)` con las reglas de arriba, corriendo sobre el calendario que ya lee `clickup-sync.ts`. Guarda qué habría despachado y por qué no. Se compara contra `Last sent date` del data store y contra lo que aparece en la red | no | apagar el reloj |
| 2 | Cada descarte, con su motivo, a Hoy y al resumen de las 9:00, post por post. Reemplaza lo que hoy es silencio | no | apagar el aviso |
| 3 | Piloto con la cuenta de la agencia: LMTM-OS llama al webhook del cliente. El despachador deja de verlo (se le saca su registro del data store). Anti-duplicado por tarea, guardado en la base | sí, 1 cuenta | devolver el registro |
| 4 | Cliente por cliente; al final se apaga `1427144` | sí | prender `1427144` y devolver registros |
| 5 | La planilla → ClickUp la hace LMTM-OS; se retiran los Apps Scripts | no cambia | reactivar los scripts |
| 6 | Publicación directa por red, con app propia aprobada. Meta primero | sí | volver al webhook de Make |

## Decisiones que toma el usuario antes de la fase 3

- Qué hacer con lo que hoy se pierde: Reel, Guia y Vivo (¿Reel va como `Video_Clip`?), y las redes sin rama.
- Un post aprobado tarde: ¿sale cuando lo aprueban, o se avisa y espera a una persona?
- La clave con la que se autentica el POST a los webhooks de cliente (keychain `249923` de Make): LMTM-OS la necesita en sus variables.

## Sin confirmar

- Quién dispara el webhook del despachador y con qué condición.
- Que los UUID de Plataformas y Tipo valgan en todas las listas.
- Los escenarios reales de cada cliente: se leyó solo la plantilla.
- Ninguna ejecución reciente cortada por el anti-duplicado.
