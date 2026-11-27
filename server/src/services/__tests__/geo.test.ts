import { describe, expect, it } from "vitest";
import { deteccion, variantesDeMarca, veredictoGeo } from "../geo.js";

describe("GEO: si la IA nombra al cliente (27/11, F4)", () => {
  it("las variantes sacan lo genérico y suman la raíz del dominio", () => {
    expect(variantesDeMarca("Nozzi Inmobiliaria", "https://www.nozzi.com.ar")).toEqual(["nozzi inmobiliaria", "nozzi"]);
    expect(variantesDeMarca("Crestale Propiedades S.A.", null)).toEqual(["crestale propiedades s a", "crestale"]);
  });

  it("detecta el lugar en la lista y si cita la web", () => {
    const texto = "Opciones en Rosario:\n\n- **Crestale Propiedades S.A.**\n- **Imperia Propiedades**\n- **Nozzi** Inmobiliaria\n\nTodas tienen buena reputación.";
    expect(deteccion(texto, ["https://nozzi.com.ar/propiedades"], ["nozzi"], "nozzi.com.ar")).toEqual({ nombrado: true, posicion: 3, citado: true });
    expect(deteccion(texto, [], ["panetta"], "panetta.com.ar")).toEqual({ nombrado: false, posicion: null, citado: false });
    // Una palabra dentro de otra no cuenta.
    expect(deteccion("Las imperiales del centro", [], ["imperia"], "").nombrado).toBe(false);
  });

  it("mejora si empieza a nombrarlo o sube de lugar", () => {
    expect(veredictoGeo({ nombrado: false, posicion: null }, { nombrado: true, posicion: 4 })).toBe("mejoro");
    expect(veredictoGeo({ nombrado: true, posicion: 4 }, { nombrado: true, posicion: 2 })).toBe("mejoro");
    expect(veredictoGeo({ nombrado: true, posicion: 2 }, { nombrado: false, posicion: null })).toBe("empeoro");
    expect(veredictoGeo({ nombrado: false, posicion: null }, { nombrado: false, posicion: null })).toBe("igual");
  });
});
