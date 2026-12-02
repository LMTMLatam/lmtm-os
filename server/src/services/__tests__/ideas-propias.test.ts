import { describe, expect, it } from "vitest";
import { ideaParaAprender, ideaParaLaFicha, VIGENCIA_DIAS } from "../ideas-propias.js";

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

  it("vence la que nadie revisó en un mes; la revisada no vence", () => {
    const vieja = { ...base, createdAt: new Date(ahora - (VIGENCIA_DIAS + 1) * DIA) };
    expect(ideaParaAprender(vieja, ahora).vencida).toBe(true);
    expect(ideaParaAprender({ ...vieja, puntaje: 2 }, ahora).vencida).toBe(false);
  });
});
