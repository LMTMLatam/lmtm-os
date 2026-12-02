import { describe, expect, it } from "vitest";
import { ideaParaAprender, ideaParaLaFicha, revisionesParaEspejar, VIGENCIA_DIAS } from "../ideas-propias.js";

const DIA = 86_400_000;
const ahora = Date.parse("2026-12-02T12:00:00Z");
const base = {
  id: "11111111-1111-4111-8111-111111111111", companyId: "c", clientId: "k", kind: "posteo", format: "Carrusel", title: "Tres pasos para ordenar el patrimonio",
  copy: "COPY DEL POSTEO: hola", rationale: null, source: "ai-daily", batchId: null,
  aprobacion: null, puntaje: null, devolucion: null, revisadaAt: null, createdAt: new Date(ahora - 2 * DIA),
};

describe("ideas que viven en LMTM-OS", () => {
  it("una idea sin revisar se muestra como pendiente", () => {
    expect(ideaParaLaFicha(base)).toMatchObject({ id: base.id, nombre: base.title, tipo: "Carrusel", aprobacion: "PENDIENTE", url: null, pedida: false });
  });

  it("el aprendizaje lee la revisión igual que la de ClickUp", () => {
    expect(ideaParaAprender(base, ahora)).toMatchObject({ ours: true, aprobacion: "PENDIENTE", cerrada: false, vencida: false, score: null });
    expect(ideaParaAprender({ ...base, aprobacion: "APROBADO", puntaje: 4, devolucion: "bien el tono" }, ahora)).toMatchObject({ aprobacion: "APROBADO", score: 4, devolucion: "bien el tono" });
    expect(ideaParaAprender({ ...base, aprobacion: "DESCARTADA" }, ahora).cerrada).toBe(true);
    expect(ideaParaAprender({ ...base, aprobacion: "REVISION" }, ahora).enCurso).toBe(true);
  });

  it("trae de ClickUp lo que el equipo revisó, sin pisar lo que no cambió", () => {
    const idea = { id: base.id, title: base.title, aprobacion: null, puntaje: null, devolucion: null };
    const tarea = { ...ideaParaAprender(base, ahora), name: "Tres pasos para ORDENAR el patrimonio ", aprobacion: "PENDIENTE" };
    expect(revisionesParaEspejar([idea], [tarea])).toEqual([]);
    expect(revisionesParaEspejar([idea], [{ ...tarea, score: 3, devolucion: "repetitivo" }])).toEqual([{ id: base.id, aprobacion: null, puntaje: 3, devolucion: "repetitivo" }]);
    expect(revisionesParaEspejar([idea], [{ ...tarea, aprobacion: "APROBADO" }])[0]?.aprobacion).toBe("APROBADO");
    // Cerrada por el equipo = descartada; cerrada por vencida, no.
    expect(revisionesParaEspejar([idea], [{ ...tarea, cerrada: true }])[0]?.aprobacion).toBe("DESCARTADA");
    expect(revisionesParaEspejar([idea], [{ ...tarea, cerrada: true, vencida: true }])).toEqual([]);
    expect(revisionesParaEspejar([{ ...idea, puntaje: 3 }], [{ ...tarea, score: 3 }])).toEqual([]);
  });

  it("vence la que nadie revisó en un mes; la revisada no vence", () => {
    const vieja = { ...base, createdAt: new Date(ahora - (VIGENCIA_DIAS + 1) * DIA) };
    expect(ideaParaAprender(vieja, ahora).vencida).toBe(true);
    expect(ideaParaAprender({ ...vieja, puntaje: 2 }, ahora).vencida).toBe(false);
  });
});
