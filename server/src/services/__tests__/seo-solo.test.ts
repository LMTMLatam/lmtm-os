// Lo que estos tests protegen: el SEO automático solo toca lo que tiene arreglo sin diseño, no instala un plugin de
// SEO encima de otro, no escribe textos fuera de largo y encuentra en la biblioteca las imágenes que salen sin alt.
import { describe, expect, it } from "vitest";
import { arregloDe, baseDeArchivo, imagenesSinAlt, pluginSeoActivo, textoDeHtml, textosValidos } from "../seo-solo.js";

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
    ].join("");
    expect(imagenesSinAlt(html, sitio)).toEqual([
      "https://www.hotel.com.ar/wp-content/uploads/2025/01/pileta-1024x683.jpg",
      "https://hotel.com.ar/wp-content/uploads/2025/01/spa.jpg",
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
