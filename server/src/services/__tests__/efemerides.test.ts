import { describe, expect, it } from "vitest";
import { EFEMERIDES, fechaEn, prioridadEfemeride, upcomingEfemerides } from "../efemerides.js";

const de = (n: string) => EFEMERIDES.find((e) => e.name.startsWith(n))!;

describe("efemérides", () => {
  it("las fechas móviles caen en el día correcto de cada año", () => {
    expect(fechaEn(de("Black Friday"), 2026)).toBe("11-27");
    expect(fechaEn(de("Black Friday"), 2027)).toBe("11-26");
    expect(fechaEn(de("Día del Padre"), 2026)).toBe("06-21");
    expect(fechaEn(de("Día del Niño"), 2027)).toBe("08-15");
    expect(fechaEn(de("Día de la Madre"), 2026)).toBe("10-18");
    expect(fechaEn(de("Nochebuena"), 2026)).toBe("12-24");
  });

  it("la tarea nace con anticipación, no el mismo día", () => {
    expect(prioridadEfemeride(14)).toBeLessThan(70);
    expect(prioridadEfemeride(10)).toBe(70);
    expect(prioridadEfemeride(3)).toBe(70);
    expect(prioridadEfemeride(2)).toBeLessThan(70);
    expect(prioridadEfemeride(0)).toBeLessThan(70);
  });

  it("cruza el fin de año", () => {
    const u = upcomingEfemerides(new Date("2026-12-20T12:00:00Z"), 14);
    expect(u.map((x) => x.date)).toEqual(["2026-12-24", "2026-12-31"]);
  });
});
