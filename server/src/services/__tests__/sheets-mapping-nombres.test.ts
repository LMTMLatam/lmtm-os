import { describe, expect, it } from "vitest";
import { elegirPlanilla, score } from "../sheets-mapping.js";

describe("la planilla de cada cliente", () => {
  it("un nombre que está dentro de otra palabra no es el mismo cliente", () => {
    expect(score("grupo ma", "GRUPO MADERO - PRODUCCIÓN")).toBeLessThan(0.85);
    expect(score("grupo ma", "GRUPO MA 2026")).toBe(0.85);
    expect(score("reno", "Amoblamientos Reno 2026")).toBe(0.85);
    expect(score("rosario burletes", "ROSARIO_BURLETES")).toBe(1);
    expect(score("empresariosxfunes", "empresariosxfunes_Cronopost")).toBe(0.85);
  });

  it("no cambia una planilla asignada por otra que empata, y sí por una mejor", () => {
    const dos = [{ id: "servicios", score: 0.85 }, { id: "cronopost", score: 0.85 }, { id: "madero", score: 0.7 }];
    expect(elegirPlanilla(dos, "cronopost")).toBe("cronopost");
    expect(elegirPlanilla(dos, "madero")).toBe("servicios");
    expect(elegirPlanilla(dos, null)).toBe("servicios");
    expect(elegirPlanilla([{ id: "x", score: 0 }], "y")).toBeNull();
  });
});
