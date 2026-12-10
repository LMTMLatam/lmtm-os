// Lo que estos tests protegen: el SEO automático solo toca lo que tiene arreglo sin diseño, no instala un plugin de
// SEO encima de otro, no escribe textos fuera de largo y encuentra en la biblioteca las imágenes que salen sin alt.
import { describe, expect, it } from "vitest";
import { altEnDivi, arregloDe, baseDeArchivo, esFallaPermanente, imagenesSinAlt, pluginSeoActivo, textoDeHtml, textosValidos } from "../seo-solo.js";

describe("arregloDe", () => {
  it("separa lo que se arregla solo de lo que es tarea", () => {
    expect(arregloDe("Sin descripción")).toBe("descripcion");
    expect(arregloDe("Título largo")).toBe("titulo");
    expect(arregloDe("23 de 24 imágenes sin texto alternativo")).toBe("alt");
    expect(arregloDe("Sin Open Graph")).toBe("plugin");
    expect(arregloDe("2 H1")).toBeNull();
    expect(arregloDe("Lenta en celular")).toBeNull();
    expect(arregloDe("«hotel en funes» en la posición 7.3")).toBeNull();
  });
});

describe("pluginSeoActivo", () => {
  it("ve el plugin activo por su carpeta y no cuenta los apagados", () => {
    expect(pluginSeoActivo([{ plugin: "wordpress-seo/wp-seo", status: "active" }])).toBe("wordpress-seo");
    expect(pluginSeoActivo([{ plugin: "all-in-one-seo-pack/all_in_one_seo_pack", status: "inactive" }, { plugin: "akismet/akismet", status: "active" }])).toBeNull();
    expect(pluginSeoActivo([])).toBeNull();
  });
});

describe("textosValidos", () => {
  it("acepta el largo de Google y rechaza lo demás", () => {
    const d = "Departamentos y casas en venta y alquiler en Rosario y Funes. Tasaciones sin cargo y atención personalizada. Consultanos.";
    expect(textosValidos({ titulo: " Inmobiliaria en Rosario y Funes | Dunod ", descripcion: d })).toEqual({ titulo: "Inmobiliaria en Rosario y Funes | Dunod", descripcion: d });
    expect(textosValidos({ titulo: "Corto", descripcion: d })).toBeNull();
    expect(textosValidos({ titulo: "Inmobiliaria en Rosario y Funes | Dunod", descripcion: "corta" })).toBeNull();
    expect(textosValidos({ titulo: "Inmobiliaria <script> en Rosario y Funes", descripcion: d })).toBeNull();
  });
});

describe("imagenesSinAlt", () => {
  const sitio = "https://www.hotel.com.ar/";
  it("toma las de la biblioteca sin alt (también las diferidas) y deja las que tienen alt, las externas y los data:", () => {
    const html = [
      '<img src="/wp-content/uploads/2025/01/pileta-1024x683.jpg" alt="">',
      '<img data-src="https://hotel.com.ar/wp-content/uploads/2025/01/spa.jpg?v=2" src="data:image/gif;base64,R0">',
      '<img src="/wp-content/uploads/2025/01/logo.png" alt="Logo del hotel">',
      '<img src="https://cdn.otro.com/wp-content/uploads/x.jpg">',
      '<img src="/wp-content/themes/divi/flecha.svg">',
      '<img src="/wp-content/uploads/2025/01/pileta-1024x683.jpg">',
      '<img src="/storage/2026/11/fachada-980x327.png" alt="">',
      '<img src="/wp-content/plugins/slider/flecha.png">',
    ].join("");
    expect(imagenesSinAlt(html, sitio)).toEqual([
      "https://www.hotel.com.ar/wp-content/uploads/2025/01/pileta-1024x683.jpg",
      "https://hotel.com.ar/wp-content/uploads/2025/01/spa.jpg",
      "https://www.hotel.com.ar/storage/2026/11/fachada-980x327.png",
    ]);
  });
});

describe("baseDeArchivo", () => {
  it("llega al nombre del original desde cualquier tamaño", () => {
    expect(baseDeArchivo("https://x.com/wp-content/uploads/2025/01/Pileta-Climatizada-1024x683.jpg")).toBe("pileta-climatizada");
    expect(baseDeArchivo("https://x.com/wp-content/uploads/2025/01/fachada-scaled.jpeg")).toBe("fachada");
    expect(baseDeArchivo("https://x.com/wp-content/uploads/2025/01/habitaci%C3%B3n.webp")).toBe("habitación");
  });
});

describe("textoDeHtml", () => {
  it("deja el texto visible, sin scripts ni estilos", () => {
    expect(textoDeHtml("<style>a{}</style><h1>Hotel</h1><script>x()</script><p>Pileta&nbsp;climatizada</p>")).toBe("Hotel Pileta climatizada");
  });
});

describe("altEnDivi", () => {
  const alts = new Map([["pileta", "Pileta climatizada con reposeras"], ["logo", 'Logo del "Hotel" [MDP]']]);
  it("pone el alt de la biblioteca en los módulos de imagen sin alt y deja los que ya tienen", () => {
    const c = [
      '[et_pb_image src="https://h.com/storage/2025/01/pileta-1024x683.jpg" alt="" _builder_version="4.16"][/et_pb_image]',
      '[et_pb_fullwidth_image src="https://h.com/storage/logo.svg"][/et_pb_fullwidth_image]',
      '[et_pb_image src="https://h.com/storage/2025/01/pileta.jpg" alt="Ya tenía"][/et_pb_image]',
      '[et_pb_image src="https://h.com/storage/otra.jpg"][/et_pb_image]',
    ].join("");
    const r = altEnDivi(c, alts);
    expect(r.cambios).toBe(2);
    expect(r.contenido).toContain('[et_pb_image src="https://h.com/storage/2025/01/pileta-1024x683.jpg" alt="Pileta climatizada con reposeras" _builder');
    expect(r.contenido).toContain('[et_pb_fullwidth_image alt="Logo del Hotel MDP" src=');
    expect(r.contenido).toContain('alt="Ya tenía"');
    expect(r.contenido).toContain('[et_pb_image src="https://h.com/storage/otra.jpg"]');
    expect(altEnDivi(r.contenido, alts).cambios).toBe(0); // idempotente: así se verifica al releer
  });
  it("sin Divi no toca nada", () => {
    expect(altEnDivi('<img src="pileta.jpg"> [vc_single_image image="34"]', alts)).toEqual({ contenido: '<img src="pileta.jpg"> [vc_single_image image="34"]', cambios: 0 });
  });
});

describe("esFallaPermanente", () => {
  it("no reintenta lo que es de persona y sí lo pasajero", () => {
    expect(esFallaPermanente("SEO automático: WordPress no deja ver los plugins (404).")).toBe(true);
    expect(esFallaPermanente('No se pudo instalar All in One SEO (500): {"code":"incompatible_php_required_version"}')).toBe(true);
    expect(esFallaPermanente("WordPress no deja ver los plugins (503).")).toBe(false);
    expect(esFallaPermanente("WordPress dijo que lo activó pero su API no aparece.")).toBe(false);
  });
});
