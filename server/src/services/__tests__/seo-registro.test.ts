import { describe, expect, it } from "vitest";
import { areaDeAccion, entradaDeAccion, validarEntrada } from "../seo-registro.js";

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
