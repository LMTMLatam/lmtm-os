// Radiografía de marketing (plan 26/11): qué cambió entre dos lecturas y la revisión del informe escrito.
import { describe, expect, it, vi } from "vitest";

vi.mock("../redes.js", () => ({ consultarRedes: vi.fn(), redesConfigurado: () => null }));
const { cambiosDe, evidenciaParaInforme, revisarInforme } = await import("../radiografia.js");

describe("cambiosDe", () => {
  it("solo lo que se movió, en castellano; lo que antes no se había podido ver queda sin «antes»", () => {
    const c = cambiosDe({
      from: { generatedAt: "2026-10-26T10:00:00.000Z", harness: "a" }, to: { generatedAt: "2026-11-26T10:00:00.000Z", harness: "a" }, brand: "Pérez",
      metrics: [
        { name: "Meta ads live now", before: 4, after: 12, delta: 8 },
        { name: "Google ads (estimate)", before: null, after: 1200, delta: null },
        { name: "Instagram followers", before: 900, after: 900, delta: 0 },
        { name: "X followers", before: 10, after: 20, delta: 10 },
      ],
      channels: [], positioning: { before: "Alquileres en Funes", after: "Venta de lotes" },
      content: [{ platform: "meta_ads", added: [{ title: "Lotes desde…", url: "https://www.facebook.com/ads/library/?id=1" }], removed: 2 }],
    });
    expect(c.desde).toBe("2026-10-26T10:00:00.000Z");
    expect(c.cambios).toEqual([
      { que: "Anuncios de Meta activos", antes: "4", ahora: "12" },
      { que: "Anuncios de Google (estimado)", antes: null, ahora: "1.200" },
      { que: "Título de la portada", antes: "Alquileres en Funes", ahora: "Venta de lotes" },
    ]);
    expect(c.nuevos).toEqual([{ red: "meta_ads", url: "https://www.facebook.com/ads/library/?id=1", texto: "Lotes desde…" }]);
  });
});

describe("el informe escrito", () => {
  const corrida = {
    evidence: [1, 2, 3, 4, 5, 6].map((n) => ({ id: `E${n}`, source: "website", kind: "observation", title: `t${n}`, observedAt: "", data: {} })),
    unknowns: [{ channel: "organic_tiktok", reason: "No account linked" }],
  } as never;
  const informe = (extra = "") => [
    "## Resumen", "- Pauta en Meta con 12 anuncios activos [E1].", "- Publica 3 veces por semana [E2].", "- Tiene blog activo [E3].",
    "## Canales", "Meta: fuerte [E1].", "## Pauta", `Anuncios de venta de lotes [E1]. ${extra}`, "## Redes y contenido", "Instagram [E2].", "## SEO y sitio", "Sitemap [E3].",
    "## Qué aprender", "1. Probar anuncios de lotes [E1].", "2. Subir la frecuencia [E2].", "3. Abrir un blog [E3].", "4. Medir con píxel [E4].", "5. Usar carruseles [E5].",
    "## Sin dato", "TikTok no se pudo ver.",
  ].join("\n");

  it("pasa cuando cada cita existe y están todas las secciones", () => {
    expect(revisarInforme(informe(), corrida)).toEqual({ ok: true, fallas: [] });
  });

  it("no pasa si cita una evidencia que no existe", () => {
    const r = revisarInforme(informe("Además lanzan seguido [E99]."), corrida);
    expect(r.ok).toBe(false);
    expect(r.fallas.join(" ")).toContain("E99");
  });

  it("no pasa si pone un monto de inversión: no es público", () => {
    expect(revisarInforme(informe("Tienen $ 500.000 de inversión mensual [E1]."), corrida).fallas).toContain("habla de montos de inversión, que no son públicos");
  });

  it("no pasa si falta una sección", () => {
    expect(revisarInforme(informe().replace("## Sin dato", "## Otros"), corrida).ok).toBe(false);
  });

  it("los motivos van en castellano: se le muestran a quien pidió el informe y al modelo para que lo rehaga", () => {
    const sinCitas = informe().replace("4. Medir con píxel [E4].", "4. Medir con píxel.").replace("5. Usar carruseles [E5].", "5. Usar carruseles.");
    expect(revisarInforme(sinCitas, corrida).fallas).toEqual(["en «Qué aprender» tiene que haber al menos 5 pasos numerados y casi todos con su cita entre corchetes (tiene 3/5 con cita)"]);
    expect(revisarInforme(informe("Lanzan seguido [E99]."), corrida).fallas).toEqual(["cita evidencias que no existen (E99)"]);
  });

  it("al modelo le van los datos de cada evidencia recortados", () => {
    const b = { brand: "Pérez", generatedAt: "2026-11-26T10:00:00.000Z", discovered: { socials: { instagram: "perez" } }, unknowns: [], evidence: [{ id: "E1", source: "meta_ads", title: "Meta ads", url: "u", data: { texto: "x".repeat(9000) } }] } as never;
    const j = JSON.parse(evidenciaParaInforme("perez.com.ar", b, { marca: "Pérez", generado: "", canales: [] }));
    expect(j).toMatchObject({ sitio: "perez.com.ar", fecha: "2026-11-26", redes: { instagram: "perez" } });
    expect(j.evidencia[0].datos.length).toBe(3000);
  });
});
