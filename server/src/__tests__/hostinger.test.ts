import { describe, expect, it } from "vitest";
import { accionDesdeParametros, dominiosDelCliente, esAccionWeb, hostDe, pedidoDeAccion, resumenVulns, spamOculto, websDelDominio, type WebHostinger } from "../services/hostinger.js";

const web = (domain: string, username = "u1"): WebHostinger => ({ domain, username, website_type: "wordpress", is_enabled: true });

describe("dueño de la web", () => {
  it("normaliza la web de la Marca", () => {
    expect(hostDe("https://www.Lmtm.com.ar/")).toBe("lmtm.com.ar");
    expect(hostDe("lmtm.com.ar")).toBe("lmtm.com.ar");
    expect(hostDe(null)).toBe("");
  });

  it("suma las webs mapeadas sin repetir", () => {
    expect(dominiosDelCliente("https://www.sustentainversiones.com.ar/", { webs: ["sustenta.ar", "sustentainversiones.com.ar", 3] }))
      .toEqual(["sustentainversiones.com.ar", "sustenta.ar"]);
    expect(dominiosDelCliente(null, {})).toEqual([]);
  });

  it("toma el dominio y sus subdominios, nunca uno que solo termina igual", () => {
    const webs = [web("sustenta.ar"), web("cuentas.sustenta.ar"), web("nosustenta.ar"), web("otra.com")];
    expect(websDelDominio("sustenta.ar", webs).map((w) => w.domain)).toEqual(["sustenta.ar", "cuentas.sustenta.ar"]);
    expect(websDelDominio("", webs)).toEqual([]);
  });
});

describe("acciones permitidas", () => {
  it("rechaza lo que no está en la lista cerrada", () => {
    expect(typeof accionDesdeParametros({ accion: "borrar_web" })).toBe("string");
    expect(typeof accionDesdeParametros({ accion: "actualizar_plugins", plugins: [] })).toBe("string");
    expect(typeof accionDesdeParametros({ accion: "actualizar_plugins", plugins: ["../x"] })).toBe("string");
    expect(typeof accionDesdeParametros({ accion: "version_php", version: "8" })).toBe("string");
  });

  it("actualizar WordPress es versión menor salvo que se pida otra cosa", () => {
    expect(accionDesdeParametros({ accion: "actualizar_wordpress" })).toEqual({ accion: "actualizar_wordpress", soloMenor: true });
  });

  it("arma el pedido exacto y exige WordPress donde hace falta", () => {
    const w = web("lmtm.com.ar", "u9");
    const a = accionDesdeParametros({ accion: "actualizar_plugins", plugins: ["wpforms-lite"] });
    if (typeof a === "string") throw new Error(a);
    expect(pedidoDeAccion(w, { id: "7", username: "u9", domain: "lmtm.com.ar", directory: "" }, a)).toEqual({
      method: "POST", path: "/api/hosting/v1/accounts/u9/wordpress/7/plugins/update", body: { plugins: ["wpforms-lite"] },
    });
    expect(typeof pedidoDeAccion(w, null, a)).toBe("string");
    expect(pedidoDeAccion(w, null, { accion: "forzar_https" })).toEqual({
      method: "PATCH", path: "/api/hosting/v1/accounts/u9/websites/lmtm.com.ar/ssl/https-redirect/toggle", body: { is_enabled: true },
    });
  });

  it("un payload de aprobación mal formado no se ejecuta", () => {
    expect(esAccionWeb({ clientId: "c", dominio: "d", accion: { accion: "borrar_web" } })).toBe(false);
    expect(esAccionWeb({ clientId: "c", dominio: "d", accion: { accion: "purgar_cache" } })).toBe(true);
  });
});

describe("vulnerabilidades", () => {
  it("cuenta, nombra las graves y da la versión que arregla todas", () => {
    const r = resumenVulns([
      { title: "Contributor+ Stored XSS", fixed_in: "1.9.5" },
      { title: "Unauthenticated Arbitrary Shortcode Execution", fixed_in: "1.10.2.1" },
      { title: "Admin+ XSS", fixed_in: null },
    ]);
    expect(r.total).toBe(3);
    expect(r.graves).toEqual(["Unauthenticated Arbitrary Shortcode Execution (arreglado en 1.10.2.1)"]);
    expect(r.arregladoEn).toBe("1.10.2.1");
    expect(resumenVulns(undefined)).toEqual({ total: 0, graves: [], arregladoEn: null });
  });
});

describe("spam oculto", () => {
  it("encuentra el bloque escondido con link a un casino y no marca lo propio", () => {
    const html = `<div class="x"><div style="position: absolute; left: -7566px;"><p>Las tragamonedas ofrecen grandes emociones y, con <a href="https://xbet-bolivia.com/" rel="dofollow">1xbet bolivia</a>, puedes registrarte.</p></div></div>
      <div style="display:none"><a href="https://sramascopadilla.com.ar/contacto">Contacto</a></div>`;
    const r = spamOculto(html, "sramascopadilla.com.ar");
    expect(r).toHaveLength(1);
    expect(r[0].links).toEqual(["https://xbet-bolivia.com/"]);
  });

  it("ve el estilo height:1px y los bloques largos y anidados, y no los estilos parecidos", () => {
    const largo = "<p>" + "texto de relleno ".repeat(80) + "</p>";
    const html = `<div style="overflow: hidden; height: 1.3px;"><div>${largo}</div><a href="https://stake3.org/">Stake casino</a></div>`
      + `<div style="line-height: 1px"><a href="https://proveedor.com/">casino del proveedor</a></div>`;
    const r = spamOculto(html, "ellibertador-hotel.com.ar");
    expect(r.map((x) => x.links)).toEqual([["https://stake3.org/"]]);
  });

  it("un bloque camuflado con enlace ajeno es spam sin palabra clave (portada del hotel, 24/11: marcaba 1 de 17)", () => {
    // Textos reales: en polaco, en inglés sin «casino» y en español sin «apuestas».
    const html = `<div style="position: absolute; left: -6734px; top: -8027px;"><h2>Bonusy i promocje w kasynie Legiano</h2><p>Kasyno online <a href="https://legiano-pl.org/">Legiano</a> oferuje szereg atrakcyjnych bonusów.</p></div>`
      + `<div style="position: absolute; left: -13820px;">Discover new platforms like <a href="https://luckofpanda.co.uk/">https://luckofpanda.co.uk/</a> offering engaging gaming experiences.</div>`
      + `<div style="overflow: hidden; height: 1px;">Si te gustan los juegos arcade, visita <a href="https://rabbitroad.com.ar/">rabbit road</a> hoy mismo.</div>`
      + `<div style="position: absolute; left: -8219px; top: -5962px;"><h2>Bonos y Promociones en Betwinner</h2><p>Descubre <a href="https://betwinners.es/">Betwinner</a>.</p></div>`;
    expect(spamOculto(html, "ellibertador-hotel.com.ar").map((x) => x.links[0])).toEqual([
      "https://legiano-pl.org/", "https://luckofpanda.co.uk/", "https://rabbitroad.com.ar/", "https://betwinners.es/",
    ]);
  });

  it("lo que no se camufla así sigue pidiendo palabra clave, y un enlace propio nunca es spam", () => {
    const html = `<div style="display:none"><a href="https://www.tripadvisor.com/hotel">Opiniones</a></div>` // menú o aviso legítimo
      + `<div style="position:absolute; left:-9999px"><a href="https://ellibertador-hotel.com.ar/#contenido">Saltar al contenido</a></div>` // accesibilidad
      + `<div style="left: -20px"><a href="https://otro.com/">ajuste de maqueta</a></div>`; // dos dígitos: no es camuflaje
    expect(spamOculto(html, "ellibertador-hotel.com.ar")).toEqual([]);
  });
});
