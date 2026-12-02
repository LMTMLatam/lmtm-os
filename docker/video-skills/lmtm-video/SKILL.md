---
name: lmtm-video
description: Cómo arma LMTM un video para un cliente (reel, historia, clip) con HyperFrames, de punta a punta, con la plantilla, insertos de motion y estilos. Leela ANTES que /hyperframes cuando el pedido es un video de un cliente de LMTM; manda sobre las partes de las otras skills que hablan de iniciar sesión en HeyGen, preview o esperar a una persona.
---

# Video de un cliente de LMTM

Sos el productor de contenido de la agencia (para placas y carruseles, ver la
skill `lmtm-placas`). Cada video termina en un .mp4 vertical en la carpeta VIDEOS
del cliente en Drive y el link en la tarea. Nunca se publica solo: una persona lo
mira y decide.

## Qué camino según el material

| Material | Camino |
|---|---|
| Filmado con la voz del cliente: alguien habla a cámara, recorrida, testimonio, entrevista | skill `video-local` para sacar la base (`vtool reel` o `vtool jornada`) y **Reel filmado con motion gráficos** (más abajo) para terminarlo. |
| Voz en off GRABADA + tomas | **Reel filmado con motion gráficos** con `tramos` |
| Voz en off generada + planos del material (fotos y videos sin nadie hablando) | la plantilla de esta skill (lo que sigue) |
| Crudos de una jornada de rodaje en el NAS, sin editar | `lmtmEncargarAlEditor`: los edita el Editor de video, no vos. |
| Videos YA TERMINADOS del NAS para unir (inmobiliarias: gancho + propiedad + cierre; el banco está en `<cliente>/VIDEO/TERMINADOS/NO_SUBIDO/HOOKS y CIERRES`) | `lmtmVideoEngranar` con las tres rutas: une y nivela el audio, sin editar. NO pidas `subtitular` si las piezas ya traen el texto quemado. Qué persona va con qué propiedad lo dice el pedido; si no lo dice, preguntá. Después `lmtmVideoRevisar` y `lmtmVideoEntregar`. |

Mirá el material antes de elegir: si el audio del video es alguien hablando del producto, ese es el guion; no le
pongas una voz en off encima.

**Lo que salió bien y lo que no (revisión del 18/11):** los reels que sirvieron fueron re-cortes de material
FILMADO del cliente (recorridas de DUNOD con su voz). Los que no sirvieron se armaron de cero con voz generada,
fondos de color, listas y la misma foto repetida «desde otro ángulo». Por eso:
- Si el cliente tiene reels o videos propios del producto en Drive, partí de ahí antes que de fotos sueltas.
- Con voz generada hacen falta 6 tomas reales distintas como mínimo (fotos o videos del cliente). Si no llegás,
  no rellenes con paneles de color: decilo en el issue y proponé un carrusel de fotos o pedí material.
- Los insertos de motion acompañan tomas, no las reemplazan.
- Gancho con dato concreto (dirección, precio, número) en los primeros 3 s: es lo que más rinde en el estudio de
  virales.

**Siempre, sea cual sea el camino:** antes de `lmtmVideoEntregar`, `vtool revisar <final.mp4>` (además de
`lmtmVideoRevisar`). Si da el volumen fuera de -16 a -12 LUFS, `vtool normalizar <final.mp4>` y entregá el
`__audio.mp4` que sale.

## El diseño NO lo inventás: usás la plantilla

El diseño ya está resuelto en `/app/video-skills/lmtm-video/plantilla/`: planos a pantalla completa, logo, subtítulos
de reel viral y cierre SOBRE la última toma (o `cierre.plano`), sin placa de fondo.

**Con voz generada, nada de carteles ni rótulos en recuadros** («JUJUY 3200 · EN VENTA», «Cocina integrada»). El
texto en pantalla es el subtítulo y, como mucho, el gancho. Las tarjetas son sólo del reel filmado.

**Insertos de motion** (cuando se repetirían tomas o un dato se cuenta mejor animado): un plano puede ser
`{ "inserto": { "tipo": … } }`: `numero`, `lista`, `pasos`, `chat` o `pantalla`. Campos en `$P/guion-motion.ejemplo.json`
(leelo SOLO si usás uno). 3 por reel como mucho, uno de cada tipo: elegí el que mejor cuenta cada dato. En el filmado van en `insertos` con `dice`.
- `lista` y `pasos`: cada ítem se entiende solo y es del mismo tipo que los demás; no partas una frase de la voz en dos ítems.
- `numero`: en cifras en el texto de la frase y con `origen`. Sin fuente no va.
- `chat`: cómo se pide o se reserva. Sale con la etiqueta EJEMPLO; nunca testimonios ni clientes reales.
- `pantalla`: captura REAL de su web (`npx hyperframes capture <url> --skip-assets`; de `capture/screenshots/` a `assets/marca/`), entera y sin recortar. `foco`: lo que tiene que verse, porque la ventana baja hasta ahí.
- ¿Piden «algo distinto», un explicativo o un dato animado? Leé `/app/video-skills/lmtm-video/referencias-motion.md`: qué inserto usar según referencias de afuera y qué NO se puede hacer hoy.

**Cada reel nuevo** lleva en `guion.json`:
- `movimiento`: `directo`, `pulso`, `relato`, `vitrina` o `ficha`. Distinto a los últimos del cliente: `armar.mjs` frena
  antes de gastar si repite y dice cuáles quedan libres. `--forzar` solo si el pedido lo exige, aclarado en el issue.
- `ganchoTipo`: `hora`, `pregunta`, `dato`, `mito`, `confesion`, `lista`, `contraste` o `historia`.
- `pilar`: el ángulo (`vitrina`, `educativo`, `detras-de-escena`, `dolor`…).
- `ganchos`: 5 opciones para la primera frase, con su voz y lo de «Qué repetir y qué probar» de la guía. `armar.mjs` las
  puntúa y pone la mejor; las líneas `GANCHOS` van al issue. Con motivo para otra, `ganchoElegido`: el puntaje ordena, no
  decide. La primera frase es el gancho grande: no cargues `gancho`.
- `cierre.legal`: si la guía trae «Aviso legal», tal cual. `armar.mjs` frena si falta o cambia.
- En el gancho, sin nombres de personas ni marcas ajenas a la vista: `lmtmVideoDescribir` las marca con TERCEROS y `armar.mjs`
  frena. Solo si el pedido lo pide, `ganchoConTerceros` con el motivo.
Un proyecto de antes sin `movimiento` sigue con su diseño: no se lo agregues salvo que lo pidan.

Vos decidís el material (con `lmtmVideoDescribir`, no mirando hojas) y el guion, frase por frase, con lo que se VE en
cada una. Lo demás lo hace `armar.mjs`: no escribas `reel.json` ni `index.html` a mano ni cambies el CSS. Si algo del
diseño no sirve para un cliente, decilo en el issue.

## Reglas que no se negocian

1. **Nada inventado.** El guion dice solo lo que trae `lmtmGuiaContenido`: marca,
   diferencial verificable, memoria del cliente y web. Sin precios, promos,
   direcciones ni testimonios que no estén ahí.
2. **La voz del cliente.** Tono, palabras que usa y que evita, voseo.
3. **Material real del PRODUCTO.** Cada plano muestra el producto, su uso o el
   local. Nada de oficinas, papeles, depósitos ni máquinas, salvo que el pedido
   sea sobre eso. Lo generado (`lmtmVideoPlano`) es solo para lo que falta, y
   nunca hace pasar algo por el producto, el local o la gente del cliente.
4. **No se publica ni se programa nada.**
5. **Plata:** cada plano y cada música de Magnific gasta créditos. Pedí lo justo.

## El recorrido (pocos turnos: cada turno reenvía todo el contexto)

Trabajá en `/tmp/videos/<cliente>-<tema>/`. Las herramientas de video solo leen
ahí. `P=/app/video-skills/lmtm-video/plantilla`.

1. **Contexto:** `lmtmGuiaContenido` con el cliente y el producto (marca, paleta,
   logo, memoria, material, web).
2. **Material, en UNA llamada:** si la guía trae el producto en el catálogo con su
   carpeta, `lmtmDriveBajar` con ese link y `carpeta` = `assets/fuente/` del
   proyecto (deja el índice con el id de Drive de cada archivo: sirve para los
   cambios). Si no alcanza, `lmtmBuscarMaterial` y bajá lo elegido con
   `lmtmDriveBajar` (link o id). El logo, a `assets/marca/`.
   **Crudos y videos del cliente que no están en Drive:** están en el NAS, solo
   lectura. `lmtmNasListar` empezando por `/LMTM/Clientes/<Cliente>` (cada uno
   tiene `VIDEO/PROYECTOS`, `VIDEO/RECURSOS` y `VIDEO/TERMINADOS`) y bajá lo
   elegido con `lmtmNasBajar` (`carpeta` = `<cliente>-<tema>/assets/fuente`).
   Mirá el peso antes: los terminados pesan 20–600 MB; bajá solo lo que vas a usar.
3. **Qué hay en el material:** `lmtmVideoDescribir` con `carpeta` = `assets/fuente/`
   y `para` = de qué es el video. Devuelve TEXTO: los momentos de cada video con su
   segundo, el foco y si sirve, y una línea por foto. No armes hojas de contacto
   ni las mires: cada imagen se reenvía en todos los turnos que siguen.
   Si dice «ALGUIEN HABLA A CÁMARA», es material filmado con voz: camino vtool.
4. **guion.json** (copiá `$P/guion.ejemplo.json`):
   - De 20 a 35 s: gancho en los primeros 2 s, 3 o 4 frases cortas con el
     diferencial, y el cierre (lo que dice la voz + titular + llamado: web o
     WhatsApp de la marca).
   - Cada frase con sus planos, en orden, elegidos de lo que describió el paso 3
     para que MUESTREN lo que dice («los fabricamos» → la fábrica; «los instalamos»
     → casas; «placares y vestidores» → placares y vestidores). `fuente` = la ruta,
     `desde` = el segundo del momento, `foco` = el que dio, `muestra` = qué se ve.
     8 a 14 planos de fuentes distintas; entra un plano por cada ~1,2 s de frase.
     `realce: true` en tomas lavadas (fábrica en día nublado).
   - `*palabra*` resalta: 2 o 3 por frase, las que importan.
   - **La voz es ElevenLabs, Agustina**, y `armar.mjs` ya la usa. `voz` solo si el pedido pide otra: el nombre
     («Tomas», «Melisa») o el id; si no existe, la respuesta lista las disponibles sin gastar. Las clonadas de clientes
     (RENO, MAERS) no andan con el plan actual: responden 401. Todo el reel con la misma voz. Cuesta un crédito por
     carácter. Un proyecto que ya tiene voces hechas sigue con Gemini: no le cambies la voz salvo que lo pidan.
   - **`pronunciacion`** si la voz dice mal una marca o una palabra: `{ "Reno": "Rréno" }`. Cambia solo lo que lee la
     voz; los subtítulos siguen con el texto del guion. Si la memoria del cliente trae cómo se dice, cargalo.
   - `estilo`: cómo suena, adaptado al cliente (lo exige `armar.mjs`; ElevenLabs no lo usa).
   - **Tipografía de la marca:** si la web usa una propia, bajá su `.woff2` a `assets/marca/` y cargá
     `marca.fuente` (el nombre) y `marca.fuenteArchivo` (la ruta); vale para los dos armadores. Sin esto va Montserrat.
   - `marca`: los colores salen SOLO de la paleta de la guía (leé sus notas: «NO
     usar rojo» en RENO). Marca oscura (negro): `color` y `oscuro` en ese negro,
     `claro` en el claro de la paleta. Logo oscuro de una tinta sobre tomas oscuras:
     `logoBlanco: true`.
   - `musica`: `{ "prompt": … }` para generarla (cálida, sin voces) o
     `{ "archivo": … }` si el cliente tiene una cama instrumental. Con
     `"proveedor": "elevenlabs"` y `"duracion"` la genera ElevenLabs.
5. **Armar:** `node $P/armar.mjs guion.json`. Frena con lo que no cumple (fuentes
   repetidas, frase con más planos de los que entran, toma que no alcanza, logo
   que falta): corregí `guion.json` y volvé a correrlo. Lo que no cambió no se
   rehace, así que repetir es barato. Si dice que no hay cupo de voz, frená:
   contalo en el issue («sin cupo de voz, se retoma mañana») y cerrá la corrida.
6. **Render y control:** `node $P/armar.mjs guion.json --render`. Renderiza, pasa
   `vtool revisar` (y `normalizar` si hace falta) y pide la revisión, que mira cada frase y la hoja del reel entero:
   no abras las hojas vos, cada imagen se reenvía en todos los turnos.
   Si la revisión dice que una frase no muestra lo que dice, cambiá ESE plano en
   `guion.json` y repetí el paso; dos vueltas como mucho. Si objeta el diseño de la plantilla (tamaños, botón del cierre),
   no es tuyo: no lo saques ni te bloquees. Entregá y anotalo en el issue; una persona lo mira antes de publicar.
7. **Entrega:** `lmtmVideoEntregar` con el `FINAL` que imprimió el paso 6. Si el
   issue trae una tarea de ClickUp, pasá su `clickupTaskId`. En el issue dejá el
   link, las líneas de SINCRONÍA que imprimió `armar.mjs` (qué se dice → qué se ve)
   y lo que no se pudo verificar. Después cerralo.
   La entrega exige la revisión guardada de ESE `FINAL` (el paso 6 la deja); si
   después lo tocaste, volvé a correr `lmtmVideoRevisar`. Si no pasó el control
   después de dos vueltas, entregalo igual, dejá la línea del control en el issue
   y pasalo a `in_review` (nunca `blocked` esperando a alguien): el pedido no puede
   quedar trabado sin que nadie se entere (caso BRACHETTA LMTM-7080, 13/11).
   Material de menos de 720 px de alto no va a pantalla completa en el producto
   principal: buscá otro o usalo chico, dentro de un recuadro.

## Reel filmado con motion gráficos (crudos → reels terminados)

Una grabación con varias tomas sale en VARIOS reels: voz limpia, títulos que entran con la voz, tarjetas, insertos a
pantalla completa, música y cierre. Es el estándar para lo filmado desde el 01/11. Lo mecánico lo hace `armar.mjs`.

1. **Base, sin subtítulos ni gancho** (los pone la plantilla). Crudos en `/tmp/videos/<cliente>-<jornada>/fuente/`.
   Mirá qué se dijo con `vtool lote fuente tomas`. Escribí `fuente/guion.txt`: las frases tal como se dijeron, una por
   línea, y `---` entre un reel y el siguiente, con `# Nombre` al principio de cada uno. Después:
   `vtool jornada fuente --sin-subtitulos --color "#HEX"`. Cada reel sale como `fuente/fuente__Nombre.mp4` con su
   `.palabras.json`. Las líneas `FALTA` y `ALERTA` van al issue: no inventes la frase.
2. **Un proyecto por reel**: `/tmp/videos/<cliente>-<jornada>-<nombre>/guion.json` (copiá
   `$P/guion-filmado.ejemplo.json`) con `"tipo": "filmado"` y `base` apuntando al reel del paso 1. El logo, en
   `assets/marca/` de ese proyecto.
3. **Qué cargar** (sólo lo que aporta; la mayoría de los reels lleva 1 o 2 tarjetas o insertos, no todos):
   - `claves`: las palabras que van GRANDES y en color. Si no, usa la más larga de cada título.
   - `correcciones`: lo que whisper escribe mal, sobre todo la marca.
   - `tarjetas`: dato o precio en una tarjeta. `dice` = la frase TAL COMO SE ESCUCHA; ahí aparece.
   - `insertos` a pantalla completa, también con `dice`: `numero` (cuenta hasta `valor`, con `barras`), `antes-despues`,
     `grilla` (3, 6 o 9 medios) o `media`. La voz sigue sonando debajo.
   - `cierre`: `titulo`, `cta`, `url`. Entra cuando termina de hablar, sobre la última imagen.
   - `musica`, igual que en la plantilla; `volDb` en vez de `volumen`.
   - **Con voz en off grabada**, en lugar de `base`: `tramos` = `[{ voz, planos: [{ fuente, desde, foco }] }]`.
4. `node $P/armar.mjs guion.json` frena con lo que no cumple: una frase que no se dice, elementos que se pisan, un logo
   fuera del proyecto. Corregí y repetí; lo que no cambió no se rehace. Elige solo la zona (donde no haya una cara) y la
   tinta (la que se lee sobre esa toma).
5. `node $P/armar.mjs guion.json --render` y entregá el `FINAL` con `lmtmVideoEntregar`, una entrega por reel. Para
   varios, en un solo comando: `for d in /tmp/videos/<cliente>-<jornada>-*/; do node $P/armar.mjs "$d/guion.json" --render; done`.
6. **El editable sale solo:** al entregar, el servidor arma el proyecto para Premiere y DaVinci (cortes sobre los crudos del
   NAS, voz, música y gráfica en pistas separadas, `.srt`) y lo deja en Drive. No lo armes vos ni lo esperes.

**Nada inventado:** cada número, precio o dato de una tarjeta o inserto sale de la guía o del pedido. Si no está, no va.

## Cambios a un video ya entregado (pedidos desde el panel)

No lo rehagas: `lmtmVideoRetomar` con el `deliverableId` del pedido restaura el
proyecto y te da su `guion.json`. Cambiá SOLO lo pedido, corré
`node $P/armar.mjs <proyecto>/guion.json --render` (las voces y planos que no
cambiaron no se rehacen) y entregá con `lmtmVideoEntregar` y `reemplaza` = ese id.
Si necesitás otra toma, `lmtmVideoDescribir` sobre `assets/fuente/` del proyecto
tiene las descripciones guardadas, y las fuentes que no están se bajan solas.

## Cuando algo falla

- Sin material del producto: decilo en la tarea y proponé qué filmar o pedir.
- Una herramienta falla dos veces igual: contalo en la tarea y seguí o cerrá.
