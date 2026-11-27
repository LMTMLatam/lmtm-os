# Plan 27/11 — Sección SEO y Google Ads por cliente, y agentes que aprenden de lo que sale

Pedido de Naza (27/11):
1. «Que no haya más de pausar ni de frenar campañas. Presupuesto, Google Ads, SEO: que lo hagan solos, siempre que no sea un número muy alto.»
2. «Una sección SEO y Google Ads donde quede todo anotado, separado por cliente: lo que se hace, con palabras clave, y que mida mejoras. Posicionamiento, GEO, todo.»
3. «Lo más importante: que los agentes se especialicen con el tiempo, con datos para comparar, REM para la competencia; que aprendan de lo que sale bien y mal y vayan mejorando.»

## Hecho (27/11, commit `338dd44`)

- Sin pausas: `pause_ad_entity` y `pause_keywords_google` rechazan a los agentes (una persona con firma sigue pudiendo); `validarAccion` no acepta `pausar`/`pausar_keywords`; la regla de keywords ya no propone pausas; el motor de decisiones no inserta una pausa aunque una regla vieja la arme. Se rechazaron 2 aprobaciones y se descartaron 3 decisiones abiertas.
- Presupuesto: la optimización horaria (`pauta-optimiza-sola.ts`) ejecuta sola subir, bajar o mover hasta **$20.000 por día por cambio** (`OPTIMIZA.maxCambioDiario`); más que eso espera a una persona. Siguen los topes de antes (30% por paso, piso $1.000, 5 leads para subir, 14 días de saldo, deshace a las 72 h si empeoró).
- Google Ads (negativas, sumar keywords) y web/SEO (textos, spam, redirecciones, SSL, cache, plugins y WordPress menor) ya iban solos desde el 20/11 (`agentes/autonomia.ts`).

## Lo que hay y lo que falta (medido el 27/11)

| Pieza | Hay | Falta |
|---|---|---|
| Acciones | `agent_actions` registra cada acción (pauta, keywords, web) | Las de Google Ads y web no se miden: 0 de 107 tienen resultado |
| Posicionamiento | `web_diario` (clics, impresiones y posición diaria de Search Console, 29 clientes); `web_ranking` (consultas con posición) | `web_ranking` guarda solo la ventana actual: no hay historia por palabra clave, no se puede decir «subió del 14 al 6» |
| Hallazgos SEO | `get_analisis_seo` los calcula | No se guardan: cada análisis se pierde |
| GEO (respuestas de IA) | Nada | Todo |
| Aprendizaje | `action-outcomes` deja el resultado de pausas y presupuesto en la memoria del cliente; `learning-engine` saca patrones por rubro; lecciones del equipo; REM con la radiografía de la competencia | Nadie junta «qué hizo cada agente → cómo salió» por tipo de acción y rubro, ni se lo da al agente antes de decidir |

## Fases

**F1 — Bitácora SEO y Google Ads (datos).** Tabla `seo_registro` por cliente: área (`seo`, `google_ads`, `geo`, `web`), tipo (`hallazgo` o `accion`), qué, por qué, datos, palabras clave, estado (pendiente, hecho, descartado), la acción de `agent_actions` si la hay, y la medición (antes y después). Se llena sola:
- cada `get_analisis_seo` guarda sus problemas como hallazgos (uno por problema y por URL, sin duplicar);
- cada acción de Google Ads o web que se ejecuta queda como entrada `accion` con el porqué que mandó el agente;
- herramienta `lmtmRegistrarSeo` para que el agente anote lo que encontró a mano.

**F2 — Historia de posiciones y medición.** Foto semanal de las consultas de Search Console de cada cliente (`seo_posiciones`: consulta, página, posición, clics, impresiones, semana). Con eso, cada acción SEO o de Google Ads se mide a los 14 y 28 días: posición y clics de sus palabras clave antes y después, y conversiones y CPC para Google Ads. El resultado (mejoró, igual, empeoró) se guarda en la acción y en la bitácora.

**F3 — La sección en el panel.** Pestaña «SEO y Google Ads» en la ficha del cliente (`ui/src/app/cliente/Seo.tsx`) y una vista de todos los clientes con filtro: qué se encontró, qué se hizo, por qué, con qué palabras clave, y si mejoró. Gráfico de posición y clics por palabra clave en el tiempo.

**F4 — GEO.** Una vez por semana, por cliente, 5 a 10 preguntas del rubro y la zona («mejor inmobiliaria en Rosario») a un modelo con búsqueda, y se anota si nombra al cliente o a sus competidores. Cuesta llamadas a un modelo: decidir proveedor y tope antes de prenderlo.

**F5 — Agentes que aprenden y se especializan.** Con las acciones ya medidas (F2):
- historial por agente, por tipo de acción y por rubro: cuántas hizo, cuántas mejoraron, qué tenían en común las que salieron bien y las que salieron mal;
- antes de proponer, el agente recibe en su contexto el historial de ese tipo de acción en ese rubro («en inmobiliarias, sumar keywords de barrio mejoró 7 de 9; bajar presupuesto en conjuntos de remarketing empeoró 3 de 4»), junto con lo de la competencia (REM: qué cambió en sus anuncios y su web);
- cada semana se escriben como lecciones del equipo las reglas con evidencia (mínimo de casos), y se borran las que dejaron de cumplirse;
- la confianza de cada agente por tipo de acción sube o baja el tope de lo que hace solo (un agente que acierta en presupuesto puede mover más; uno que falla, menos).

## Orden

F1 → F2 → F3 → F5 → F4. F1 y F2 son la base: sin registro y sin medición no hay de qué aprender.
