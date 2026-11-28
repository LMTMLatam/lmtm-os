// Lo que estos tests protegen: el informe en PDF que pide Marcos por WhatsApp
// muestra el período correcto (hasta ayer, contra el anterior del mismo largo),
// no cuenta como consultas las conversiones de Google que no lo son, y lo que
// viene de afuera (nombres de campaña, texto del modelo) no se vuelve HTML.
import { describe, expect, it } from "vitest";
import type { MetricasCliente } from "../../metricas/index.js";
import { armarSerie, htmlInforme, legible, sumar, ventanaInforme, type DatosInforme } from "../informe-pdf.js";

describe("ventanaInforme", () => {
  it("por defecto: los últimos 30 días hasta ayer, contra los 30 anteriores", () => {
    expect(ventanaInforme({}, "2026-11-27")).toEqual({ desde: "2026-10-28", hasta: "2026-11-26", anteriorDesde: "2026-09-28", anteriorHasta: "2026-10-27" });
  });

  it("un mes pedido que todavía no terminó corta en ayer", () => {
    expect(ventanaInforme({ desde: "2026-11-01", hasta: "2026-11-30" }, "2026-11-27")).toMatchObject({ desde: "2026-11-01", hasta: "2026-11-26", anteriorDesde: "2026-10-06", anteriorHasta: "2026-10-31" });
  });

  it("fechas mal escritas se ignoran; al revés o más de un año, null", () => {
    expect(ventanaInforme({ desde: "2026-02-30", dias: 7 }, "2026-11-27")).toMatchObject({ desde: "2026-11-20", hasta: "2026-11-26" });
    expect(ventanaInforme({ desde: "2026-11-20", hasta: "2026-11-10" }, "2026-11-27")).toBeNull();
    expect(ventanaInforme({ desde: "2025-01-01", hasta: "2026-11-01" }, "2026-11-27")).toBeNull();
  });
});

const m = (inversion: number | null, leads: number, clics = 100): MetricasCliente => ({ inversion, leads, clics, impresiones: 1000 } as MetricasCliente);

describe("sumar", () => {
  it("las consultas de Google dudosas no entran en consultas ni en el costo por consulta", () => {
    const r = sumar([{ m: m(1000, 10), dudosa: false }, { m: m(500, 400), dudosa: true }], null);
    expect(r).toMatchObject({ inversion: 1500, consultas: 10, cpl: 100, clics: 200 });
  });

  it("sin pauta conectada todo es null, no cero", () => {
    expect(sumar([{ m: m(null, 0), dudosa: false }], null)).toMatchObject({ inversion: null, consultas: null, cpl: null });
  });
});

describe("armarSerie", () => {
  it("rellena días sin gasto y solo suma consultas de plataformas confiables", () => {
    const r = armarSerie("2026-11-01", "2026-11-03", [
      { fecha: "2026-11-01", plataforma: "meta", inversion: 100, consultas: 2 },
      { fecha: "2026-11-03", plataforma: "google", inversion: 50, consultas: 30 },
    ], new Set(["meta"]));
    expect(r.por).toBe("dia");
    expect(r.serie).toEqual([
      { desde: "2026-11-01", meta: 100, google: 0, consultas: 2 },
      { desde: "2026-11-02", meta: 0, google: 0, consultas: 0 },
      { desde: "2026-11-03", meta: 0, google: 50, consultas: 0 },
    ]);
  });

  it("de 63 días para arriba agrupa por semana desde el lunes", () => {
    const r = armarSerie("2026-09-03", "2026-11-26", [{ fecha: "2026-09-08", plataforma: "meta", inversion: 10, consultas: 1 }], new Set(["meta"]));
    expect(r.por).toBe("semana");
    expect(r.serie[0]!.desde).toBe("2026-09-03"); // jueves: el primer tramo es corto
    expect(r.serie[1]).toEqual({ desde: "2026-09-07", meta: 10, google: 0, consultas: 1 }); // lunes
  });
});

describe("htmlInforme", () => {
  it("escapa lo que viene de Meta y del modelo", () => {
    const d: DatosInforme = {
      desde: "2026-11-01", hasta: "2026-11-02", anteriorDesde: "2026-10-30", anteriorHasta: "2026-10-31",
      cliente: "Cliente <b>", moneda: "ARS",
      total: { inversion: 100, clics: 5, impresiones: 50, consultas: 1, cpl: 100, ventas: null },
      anterior: { inversion: 50, clics: 5, impresiones: 50, consultas: 1, cpl: 50, ventas: null },
      plataformas: [{ plataforma: "meta", inversion: 100, clics: 5, impresiones: 50, consultas: 1, cpl: 100, ventas: null, consultasNoConfiables: false, objetivoCpl: null }],
      por: "dia", serie: [{ desde: "2026-11-01", meta: 100, google: 0, consultas: 1 }, { desde: "2026-11-02", meta: 0, google: 0, consultas: 0 }],
      campanas: [{ plataforma: "meta", nombre: "<script>x</script>", estado: "ACTIVE", inversion: 100, clics: 5, consultas: 1, cpl: 100, noSeMidePorConsultas: null, consultasNoConfiables: false, conjuntos: [] }],
      notas: [],
    };
    const html = htmlInforme(d, { resumen: "<img src=x>", hallazgos: ["a & b"], recomendaciones: [] }, "hoy");
    expect(html).not.toContain("<script>x");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&#60;script&#62;x");
    expect(html).toContain("a &#38; b");
    expect(html).toContain("▲ 100 %"); // la inversión se duplicó
  });
});

describe("legible", () => {
  it("traduce el motivo técnico de metricas/campanas.ts", () => {
    expect(legible("optimiza LANDING_PAGE_VIEWS, no consultas: el CPL no lo mide")).toBe("Busca visitas a la web, no consultas: no se juzga por costo por consulta.");
    expect(legible("optimiza NUEVO_OBJETIVO (X), no consultas: el CPL no lo mide")).toContain("Busca nuevo objetivo");
    expect(legible("no registra ninguna conversión: primero hay que revisar la medición, no la campaña")).toBe("No registra ninguna conversión: primero hay que revisar la medición, no la campaña.");
    expect(legible(null)).toBeNull();
  });
});
