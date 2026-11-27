---
name: lmtm-ad-actions
displayName: Acciones sobre pauta — sin pausas, presupuesto solo
description: Qué podés hacer sobre la pauta de un cliente desde el 27/11. NO se pausa ni se frena nada (lmtmPauseAdEntity y lmtmPauseKeywordsGoogle te rechazan). Para gastar menos en lo que no rinde, se baja el presupuesto o se agregan negativas; hasta $20.000 por día por cambio se ejecuta solo.
required: false
---

# Acciones sobre pauta — sin pausas (regla de Naza, 27/11)

**No se pausa ni se frena nada**: ni campañas, ni conjuntos, ni palabras clave. `lmtmPauseAdEntity`
y `lmtmPauseKeywordsGoogle` te devuelven un rechazo; no las llames.

## Qué hacer con lo que gasta sin rendir

Sacá los números de `lmtmGetClientCampaigns` (cada campaña y conjunto con id, gasto, leads, CPL y
`gastoSobreObjetivo`). Si una campaña viene con `leadsDudosos`, su CPL no sirve para decidir.

- **Meta: bajar el presupuesto** con `lmtmSetBudget` (o mover a lo que rinde con `lmtmShiftBudget`).
- **Google: negativas** con `lmtmAddNegativeKeywords` para las búsquedas que gastan sin convertir.

Mirá 7 a 14 días, no un día de ruido.

## Antes de decidir

Llamá `lmtmAprendizaje` con el `clientId`: cuántas veces ese tipo de acción mejoró, quedó igual o
empeoró en el rubro del cliente, cómo te viene saliendo a vos, y qué movió la competencia (REM).
Repetí lo que rinde; si algo viene saliendo mal, buscá qué tienen distinto los casos que salieron bien.

## Cómo se ejecuta

1. Mandá siempre `justificacion` con los números (gasto, leads, CPL contra el objetivo).
2. Queda la propuesta armada y el departamento la ejecuta solo en la hora si los números del día
   la sostienen: un cambio de **hasta $20.000 por día** (subir, bajar o mover) va solo. Más que eso
   lo aprueba una persona. Topes de siempre: 30% por paso, nunca debajo de $1.000 por día, 5 leads
   para subir, 14 días de saldo; a las 72 h se deshace lo que empeoró.
3. Si los cambios de presupuesto te vienen saliendo mal (8 o más medidos y menos del 30% mejoraron),
   tu tope baja a la mitad hasta que mejores.

## Después

- A los 7 días el sistema mide solo si sirvió y lo anota en la memoria del cliente y en la sección
  «SEO y Google Ads» (Google) del panel.
- Nunca crees campañas ni borres nada por vía automática.
