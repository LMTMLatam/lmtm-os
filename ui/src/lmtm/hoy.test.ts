import { describe, expect, it } from "vitest";
import type { Decision } from "../api/decisiones";
import { agruparUrgentes, MAX_SUGERENCIAS, repartirHoy, semanaContraAnterior } from "./hoy";

describe("lo urgente, agrupado", () => {
  it("cada urgente cae en su grupo y los grupos vacíos no aparecen", () => {
    const g = agruparUrgentes([d("1", "saldo:bajo"), d("2", "saldo:frenada"), d("3", "cadena:conexion_caida")]);
    expect(g.map((x) => [x.titulo, x.items.length])).toEqual([["Saldos por agotarse", 2], ["Publicación cortada", 1]]);
  });
});

const d = (id: string, tipo: string, arsPorDia: number | null = null) => ({ id, tipo, arsPorDia }) as unknown as Decision;

describe("Hoy: urgente, sugerencias y lo que solo se cuenta", () => {
  it("saldo y publicación cortada son urgentes; conexiones y esperas no ensucian las sugerencias", () => {
    const r = repartirHoy(
      [d("1", "saldo:bajo", 5000), d("2", "cadena:conexion_caida"), d("3", "cobertura:sin_meta"), d("4", "cola:esperando_persona"), d("5", "web:sin_conversiones")],
      [],
    );
    expect(r.urgentes.map((x) => x.id)).toEqual(["1", "2"]);
    expect(r.sugerencias.map((x) => x.id)).toEqual(["5"]);
    expect(r.conexiones).toHaveLength(1);
    expect(r.esperan).toHaveLength(1);
  });
  it("sugiere primero lo que tiene plata, después las oportunidades, y no más de 5", () => {
    const r = repartirHoy(
      [d("a", "web:x"), d("b", "pauta:landing", 100), d("c", "pauta:sumar_keywords", 900), ...["d", "e", "f", "g"].map((id) => d(id, "contenido:angulo"))],
      [d("op", "oportunidad:upsell")],
    );
    expect(r.sugerencias.map((x) => x.id).slice(0, 3)).toEqual(["c", "b", "op"]);
    expect(r.sugerencias).toHaveLength(MAX_SUGERENCIAS);
  });
});

describe("la semana contra la anterior", () => {
  const dias = (spend: number, leads: number, n = 7) => Array.from({ length: n }, () => ({ spend, leads }));
  it("compara los últimos 7 días con los 7 de antes (el costo, con las sumas: no promedia promedios)", () => {
    const c = semanaContraAnterior([...dias(999, 9, 3), ...dias(1000, 10), ...dias(1100, 5)]);
    expect(c.inversion).toBeCloseTo(0.1);
    expect(c.consultas).toBeCloseTo(-0.5);
    expect(c.costo).toBeCloseTo(1.2); // 100 → 220 por consulta
  });
  it("sin dos semanas o con la anterior en 0, no hay comparación", () => {
    expect(semanaContraAnterior(dias(1000, 10, 13)).inversion).toBeNull();
    expect(semanaContraAnterior([...dias(1000, 0), ...dias(1000, 5)]).consultas).toBeNull();
    expect(semanaContraAnterior([...dias(1000, 0), ...dias(1000, 5)]).costo).toBeNull();
  });
});
