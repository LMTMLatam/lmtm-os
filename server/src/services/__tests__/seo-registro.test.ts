import { describe, expect, it } from "vitest";
import { areaDeAccion, entradaDeAccion, semanaDe, validarEntrada, veredictoSeo } from "../seo-registro.js";

describe("bitácora de SEO y Google Ads (27/11)", () => {
  it("solo entran Google Ads y web; el presupuesto, solo si es de Google", () => {
    expect(areaDeAccion("add_keywords", {})).toBe("google_ads");
    expect(areaDeAccion("add_negative_keywords", {})).toBe("google_ads");
    expect(areaDeAccion("set_budget", { plataforma: "google" })).toBe("google_ads");
    expect(areaDeAccion("set_budget", { plataforma: "meta" })).toBeNull();
    expect(areaDeAccion("web_actualizar_plugins", {})).toBe("web");
    expect(areaDeAccion("pause_ad_entity", {})).toBeNull();
  });

  it("arma el título, las palabras clave y el estado desde el detalle real", () => {
    const k = entradaDeAccion("add_keywords", { agregadas: ["nozzi inmobiliaria", "panetta propiedades"], plataforma: "google" });
    expect(k.titulo).toBe("Sumar 2 palabra(s) clave que convertían: «nozzi inmobiliaria», «panetta propiedades»");
    expect(k.keywords).toEqual(["nozzi inmobiliaria", "panetta propiedades"]);
    expect(k.estado).toBe("hecho");
    const n = entradaDeAccion("add_negative_keywords", { name: "Barrios Cerrados", terminos: ["siciliano inmobiliaria"] });
    expect(n.titulo).toBe("Negativas en «Barrios Cerrados»: «siciliano inmobiliaria»");
    const w = entradaDeAccion("web_actualizar_plugins", { accion: { plugins: ["litespeed-cache"] }, justificacion: "XSS en 7.9.2" });
    expect(w).toMatchObject({ titulo: "Web: actualizar plugins (litespeed-cache)", porque: "XSS en 7.9.2" });
    expect(entradaDeAccion("web_reemplazar_texto", { ok: false }).estado).toBe("fallo");
  });

  it("lo que anota un agente necesita área, tipo, título y un porqué", () => {
    const base = { clientId: "c1", area: "seo", tipo: "hallazgo", titulo: "Falta página de barrio", porque: "La competencia rankea 3° con «casas en funes» y nosotros no aparecemos." };
    expect(validarEntrada(base)).toMatchObject({ ok: true, e: { estado: "pendiente" } });
    expect(validarEntrada({ ...base, tipo: "accion" })).toMatchObject({ ok: true, e: { estado: "hecho" } });
    expect(validarEntrada({ ...base, area: "tiktok" }).ok).toBe(false);
    expect(validarEntrada({ ...base, porque: "porque sí" }).ok).toBe(false);
  });
});

describe("historia de posiciones (F2)", () => {
  it("la semana es el lunes", () => {
    expect(semanaDe("2026-11-27")).toBe("2026-11-23"); // viernes
    expect(semanaDe("2026-11-23")).toBe("2026-11-23"); // lunes
    expect(semanaDe("2026-11-29")).toBe("2026-11-23"); // domingo
  });

  it("mejora = subir 2 lugares o más; si no, mandan los clics", () => {
    const f = (semana: string, posicion: number | null, clics: number) => ({ semana, posicion, clics, impresiones: 100 });
    expect(veredictoSeo(f("2026-11-02", 8.4, 10), f("2026-11-23", 5.1, 9))).toBe("mejoro");
    expect(veredictoSeo(f("2026-11-02", 5, 10), f("2026-11-23", 7.5, 12))).toBe("empeoro");
    expect(veredictoSeo(f("2026-11-02", 5, 10), f("2026-11-23", 5.5, 20))).toBe("mejoro");
    expect(veredictoSeo(f("2026-11-02", 5, 10), f("2026-11-23", 5.5, 12))).toBe("igual");
    expect(veredictoSeo(f("2026-11-23", 5, 10), f("2026-11-23", 2, 30))).toBe("sin_datos");
    expect(veredictoSeo(null, f("2026-11-23", 2, 30))).toBe("sin_datos");
  });
});
