import { describe, expect, it } from "vitest";
import { factorConfianza, lineaDeGrupo, reglas, resumir, type Medida, type V } from "../aprendizaje.js";

const m = (tipo: string, rubro: string, v: V, que = "x", fecha = "2026-11-01"): Medida => ({ tipo, rubro, agentId: "a1", v, que, fecha, clientId: "c1" });

describe("aprendizaje de resultados (27/11, F5)", () => {
  it("agrupa por tipo y rubro, con ejemplos de lo que salió bien y mal", () => {
    const g = resumir([
      m("set_budget", "inmobiliario", "mejoro", "Ventas Genérico", "2026-11-10"),
      m("set_budget", "inmobiliario", "empeoro", "Remarketing", "2026-11-05"),
      m("set_budget", "inmobiliario", "igual"),
      m("add_negative_keywords", "automotor", "mejoro"),
    ]);
    expect(g[0]).toMatchObject({ tipo: "set_budget", rubro: "inmobiliario", n: 3, mejoro: 1, igual: 1, empeoro: 1, bien: ["Ventas Genérico"], mal: ["Remarketing"] });
    expect(lineaDeGrupo(g[0])).toBe("cambios de presupuesto en inmobiliario: 3 medidas, 1 mejoraron (33%), 1 igual, 1 empeoraron (salió bien: «Ventas Genérico»; salió mal: «Remarketing»)");
  });

  it("solo hay regla con 5 casos o más: rinde con 60% de mejoras, sale mal con 40% de empeoras", () => {
    const rinde = Array.from({ length: 5 }, (_, i) => m("add_keywords", "inmobiliario", i < 3 ? "mejoro" : "igual"));
    const mal = Array.from({ length: 5 }, (_, i) => m("set_budget", "gastronomia", i < 2 ? "empeoro" : "igual"));
    const poco = Array.from({ length: 4 }, () => m("set_budget", "salud", "mejoro"));
    const rs = reglas(resumir([...rinde, ...mal, ...poco]));
    expect(rs.map((r) => [r.rubro, r.tipo])).toEqual([["inmobiliario", "add_keywords"], ["gastronomia", "set_budget"]]);
    expect(rs[0].texto).toMatch(/RINDE/);
    expect(rs[1].texto).toMatch(/VIENE SALIENDO MAL/);
  });

  it("el tope del agente solo baja, y solo con evidencia", () => {
    expect(factorConfianza(Array.from({ length: 7 }, () => ({ v: "empeoro" as V })))).toBe(1);
    expect(factorConfianza(Array.from({ length: 8 }, (_, i) => ({ v: (i < 2 ? "mejoro" : "empeoro") as V })))).toBe(0.5);
    expect(factorConfianza(Array.from({ length: 8 }, () => ({ v: "mejoro" as V })))).toBe(1);
  });
});
