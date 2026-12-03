import { describe, expect, it } from "vitest";
import { EFEMERIDES, aplicaAlRubro, efemeridesProximasPorRubro, fechaEn, prioridadEfemeride, upcomingEfemerides } from "../efemerides.js";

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
    expect(u.filter((x) => aplicaAlRubro(de(x.name).rubros, null)).map((x) => x.date)).toEqual(["2026-12-24", "2026-12-31"]);
  });

  it("Carnaval y Semana Santa se corren con la Pascua", () => {
    expect([2026, 2027, 2028].map((a) => fechaEn(de("Carnaval"), a))).toEqual(["02-16", "02-08", "02-28"]);
    expect([2026, 2027, 2028].map((a) => fechaEn(de("Semana Santa"), a))).toEqual(["04-02", "03-25", "04-13"]);
  });

  it("el caso de Marcos: a una inmobiliaria se le avisa el 1/12, no el 26/9", () => {
    const en = (d: string) => efemeridesProximasPorRubro("inmobiliaria", 14, new Date(`${d}T12:00:00Z`)).map((e) => e.name);
    expect(en("2026-11-23")).toContain("Día del Corredor Inmobiliario");
    expect(en("2026-09-18")).not.toContain("Día del Corredor Inmobiliario");
  });

  it("ninguna queda tapada: cada una entra entre las 3 más próximas de su rubro algún día de los que se vuelve tarea", () => {
    const rubros = [...new Set(EFEMERIDES.flatMap((e) => e.rubros ?? []))];
    const tapadas = new Set<string>();
    for (const rubro of rubros) for (const e of EFEMERIDES.filter((x) => aplicaAlRubro(x.rubros, rubro))) {
      const dia = new Date(`2027-${fechaEn(e, 2027)}T12:00:00Z`).getTime();
      const entra = [10, 9, 8, 7, 6, 5, 4, 3].some((n) => efemeridesProximasPorRubro(rubro, 14, new Date(dia - n * 86_400_000)).slice(0, 3).some((x) => x.name === e.name));
      if (!entra) tapadas.add(`${rubro}: ${e.name}`);
    }
    expect([...tapadas]).toEqual([]);
    expect(new Set(EFEMERIDES.map((e) => e.name)).size).toBe(EFEMERIDES.length); // se buscan por nombre
  });
});
