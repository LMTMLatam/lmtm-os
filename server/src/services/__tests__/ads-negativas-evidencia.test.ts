import { describe, expect, it } from "vitest";
import { planNegativas } from "../ads-actions.js";
import { clicsParaJuzgar, faltaEvidencia, pisaKeywordPropia, type EvidenciaCampana } from "../ads-keywords.js";

// Casos reales (nov-dic 2026) de negativas que el agente puso solo y no debía.
describe("negativas: cuándo los números alcanzan", () => {
  const barriosCerrados = { clics: 134, conversiones: 18 }; // COSA, 14 días

  it("se exige la regla de tres con la tasa de SU campaña, nunca menos que el piso", () => {
    expect(clicsParaJuzgar(barriosCerrados)).toBe(23);
    expect(clicsParaJuzgar({ clics: 100, conversiones: 60 })).toBe(8);
  });

  it("«ramasco padilla propiedades» con 4 clics no prueba nada (8/12)", () => {
    expect(faltaEvidencia({ clics: 4, conversiones: 0 }, barriosCerrados)).toContain("hacen falta 23");
    expect(faltaEvidencia({ clics: 30, conversiones: 0 }, barriosCerrados)).toBeNull();
  });

  it("si la campaña no convierte no se juzga ningún término, y lo que convirtió no se toca", () => {
    expect(clicsParaJuzgar({ clics: 500, conversiones: 0 })).toBeNull();
    expect(faltaEvidencia({ clics: 200, conversiones: 0 }, { clics: 500, conversiones: 0 })).toContain("medición");
    expect(faltaEvidencia({ clics: 200, conversiones: 1 }, barriosCerrados)).toBe("trajo conversiones");
  });
});

describe("negativas: no apagar una keyword propia", () => {
  it("una negativa en frase con todas las palabras de la keyword la apaga", () => {
    expect(pisaKeywordPropia("vender casa", ["vender casa rosario", "tasacion"])).toBe(true);
    expect(pisaKeywordPropia("Vender  Casa", ["vender casa"])).toBe(true);
    expect(pisaKeywordPropia("siciliano inmobiliaria", ["inmobiliaria rosario"])).toBe(false);
  });
});

describe("planNegativas", () => {
  const ev: EvidenciaCampana = {
    clics: 134,
    conversiones: 18,
    terminos: new Map([
      ["alquiler temporario", { clics: 40, conversiones: 0 }],
      ["ramasco padilla propiedades", { clics: 4, conversiones: 0 }],
      ["barrios cerrados", { clics: 60, conversiones: 0 }],
    ]),
    keywords: ["barrios cerrados funes"],
    negativas: new Set(["service lavarropas samsung rosario"]),
  };
  const pedidos = ["alquiler temporario", "ramasco padilla propiedades", "disco", "Service Lavarropas Samsung Rosario", "barrios cerrados"];

  it("sin persona: solo lo que los números prueban, sin inventar ni repetir (BOERO 20/11, Criser 2/12)", () => {
    const p = planNegativas(pedidos, ev, false);
    expect(p.aplicar).toEqual(["alquiler temporario"]);
    expect(p.yaEstaban).toEqual(["Service Lavarropas Samsung Rosario"]);
    expect(p.frenados.map((f) => f.termino)).toEqual(["ramasco padilla propiedades", "disco", "barrios cerrados"]);
    expect(p.frenados[1].motivo).toContain("no sale de la auditoría");
    expect(p.frenados[2].motivo).toContain("keyword propia");
  });

  it("con firma humana pasa lo de pocos clics, pero nunca lo que apaga una keyword ni lo repetido", () => {
    const p = planNegativas(pedidos, ev, true);
    expect(p.aplicar).toEqual(["alquiler temporario", "ramasco padilla propiedades", "disco"]);
    expect(p.yaEstaban).toEqual(["Service Lavarropas Samsung Rosario"]);
    expect(p.frenados.map((f) => f.termino)).toEqual(["barrios cerrados"]);
  });
});
