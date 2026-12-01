import { describe, expect, it } from "vitest";
import { diaDe, horaDe, moverMes, nombreDelMes, porDia, semanasDelMes } from "./calendario";

describe("calendario del cliente", () => {
  it("arma las semanas de lunes a domingo", () => {
    const s = semanasDelMes("2026-12"); // el 1/12/2026 es martes
    expect(s[0]).toEqual([null, "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05", "2026-12-06"]);
    expect(s.at(-1)).toEqual(["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", null, null, null]);
    expect(semanasDelMes("2026-11")[0]![6]).toBe("2026-11-01"); // el 1/11/2026 es domingo
    expect(semanasDelMes("2027-02").flat().filter(Boolean)).toHaveLength(28);
  });

  it("el día y la hora son los de Buenos Aires", () => {
    expect(diaDe("2026-12-01T01:30:00.000Z")).toBe("2026-11-30");
    expect(horaDe("2026-12-01T12:00:00.000Z")).toBe("09:00");
    expect([...porDia([{ fecha: "2026-12-01T01:30:00.000Z" }, { fecha: "2026-12-01T12:00:00.000Z" }]).keys()]).toEqual(["2026-11-30", "2026-12-01"]);
  });

  it("se mueve de mes cruzando el año", () => {
    expect(moverMes("2026-12", 1)).toBe("2027-01");
    expect(moverMes("2027-01", -1)).toBe("2026-12");
    expect(nombreDelMes("2026-12")).toBe("Diciembre 2026");
  });
});
