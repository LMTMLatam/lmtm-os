// Radiografía de marketing (plan 26/11): el cliente de datos propios que se le pasa a REM y lo que lista el panel.
import { beforeEach, describe, expect, it, vi } from "vitest";

const consultarRedes = vi.fn();
vi.mock("../redes.js", () => ({ consultarRedes: (...a: unknown[]) => consultarRedes(...a), redesConfigurado: () => null }));

const { DatosPropios, diaDeCliente, instagramParaRem, lesToca, paginaReconocida, paraGuardar, resumenDe, senalDe, sitioDe, tiktokParaRem, ultimoTurno } = await import("../radiografia.js");

const sinBase = {} as never;
beforeEach(() => consultarRedes.mockReset());

describe("DatosPropios: lo que REM le pide a ScrapeCreators sale de lo nuestro", () => {
  it("los anuncios de Meta con y sin orden son una sola carga, y los pedidos van de a uno", async () => {
    let enCurso = 0, maximo = 0;
    consultarRedes.mockImplementation(async (ruta: string) => {
      maximo = Math.max(maximo, ++enCurso);
      await new Promise((r) => setTimeout(r, 5));
      enCurso--;
      return { ok: true, datos: { ruta } };
    });
    const d = new DatosPropios(sinBase);
    const ruta = "/v1/facebook/adLibrary/company/ads";
    await Promise.all([
      d.get(ruta, { pageId: "1", status: "ALL", sort_by: "total_impressions" }),
      d.get(ruta, { pageId: "1", status: "ALL" }),
      d.get(ruta, { pageId: "1", status: "ACTIVE" }),
      d.get("/v1/google/company/ads", { domain: "x.com" }),
    ]);
    expect(consultarRedes).toHaveBeenCalledTimes(3);
    expect(maximo).toBe(1);
    expect(d.spent).toBe(3);
    expect(d.fallas).toEqual([]);
  });

  it("lo que lmtm-redes no lee falla sin llamar, y no cuenta como falla de anuncios", async () => {
    const d = new DatosPropios(sinBase);
    await expect(d.get("/v1/twitter/profile", { handle: "x" })).rejects.toThrow("lmtm-redes no lee /v1/twitter/profile");
    expect(consultarRedes).not.toHaveBeenCalled();
    expect(d.fallas).toEqual([]);
  });

  it("si lmtm-redes no contesta los anuncios, la corrida queda marcada como parcial", async () => {
    consultarRedes.mockResolvedValue({ ok: false, mensaje: "meta_ads frenó la lectura" });
    const d = new DatosPropios(sinBase);
    await expect(d.get("/v1/facebook/adLibrary/search/companies", { query: "x" })).rejects.toThrow("frenó");
    expect(d.fallas).toEqual(["/v1/facebook/adLibrary/search/companies"]);
  });

  it("TikTok: los videos se traducen y el perfil solo existe si los videos se leyeron", async () => {
    consultarRedes.mockResolvedValue({ ok: true, datos: { videos: [{ red: "tiktok", id: "7", url: "https://www.tiktok.com/@a/video/7", autor: "a", texto: "hola", fecha: "2026-11-20", vistas: 1500, me_gusta: 90, comentarios: null }] } });
    const d = new DatosPropios(sinBase);
    const [perfil, videos] = await Promise.all([d.get("/v1/tiktok/profile", { handle: "a" }), d.get("/v3/tiktok/profile/videos", { handle: "a", sort_by: "popular" })]);
    expect(perfil).toEqual({ user: {}, stats: {} });
    expect(videos.aweme_list[0]).toMatchObject({ aweme_id: "7", desc: "hola", statistics: { play_count: 1500, digg_count: 90, comment_count: undefined } });
    expect(consultarRedes).toHaveBeenCalledTimes(1);

    consultarRedes.mockResolvedValue({ ok: false, mensaje: "tiktok frenó la lectura" });
    await expect(new DatosPropios(sinBase).get("/v1/tiktok/profile", { handle: "a" })).rejects.toThrow("frenó");
  });

  it("la página de Meta ya reconocida no se vuelve a buscar; si REM no la reconoce, la segunda búsqueda sí sale", async () => {
    consultarRedes.mockResolvedValue({ ok: true, datos: { searchResults: [{ page_id: "9", name: "Otra" }] } });
    const guardada = { page_id: "22", name: "Pérez Propiedades", ig_username: "perezprop", page_alias: "perez.prop" };
    const d = new DatosPropios(sinBase, 20, guardada);
    const ruta = "/v1/facebook/adLibrary/search/companies";
    expect(await d.get(ruta, { query: "Pérez Propiedades" })).toEqual({ searchResults: [guardada] });
    expect(consultarRedes).not.toHaveBeenCalled();
    expect(d.spent).toBe(0);
    expect((await d.get(ruta, { query: "perezprop" })).searchResults[0].page_id).toBe("9");
    expect(consultarRedes).toHaveBeenCalledTimes(1);
    // De todas las que pasaron por el buscador, se guarda la que REM reconoció.
    const corrida = { evidence: [{ id: "E1", source: "meta_ads", title: "", data: { page: { id: 22 } } }] } as never;
    expect(paginaReconocida(corrida, d.candidatas)).toBe(guardada);
    expect(paginaReconocida({ evidence: [] } as never, d.candidatas)).toBeNull();
  });

  it("corta al llegar al tope de pedidos por sitio", async () => {
    consultarRedes.mockResolvedValue({ ok: true, datos: {} });
    const d = new DatosPropios(sinBase, 1);
    await d.get("/v1/google/company/ads", { domain: "a.com" });
    await expect(d.get("/v1/google/company/ads", { domain: "b.com" })).rejects.toThrow("tope de 1");
  });
});

describe("traducciones", () => {
  it("tiktokParaRem: la fecha va en segundos y lo que no vino queda sin definir, nunca en 0", () => {
    const v = tiktokParaRem({ videos: [{ red: "tiktok", id: "1", url: "u", autor: "a", fecha: "2026-11-20", vistas: null }] }).aweme_list[0];
    expect(v.create_time).toBe(Date.parse("2026-11-20") / 1000);
    expect(v.statistics.play_count).toBeUndefined();
  });

  it("instagramParaRem: formato, fecha y me gusta ocultos", () => {
    const r = instagramParaRem([
      { id: "1", texto: "a", formato: "reel", meGusta: 10, comentarios: 2, publicadoAt: new Date("2026-11-20T12:00:00Z"), permalink: "https://www.instagram.com/reel/x/" },
      { id: "2", texto: null, formato: "carousel", meGusta: null, comentarios: 0, publicadoAt: new Date("2026-11-10T12:00:00Z"), permalink: null },
    ], 1200);
    expect(r.user.follower_count).toBe(1200);
    expect(r.items.map((i) => i.product_type)).toEqual(["clips", "carousel_container"]);
    expect(r.items[0].taken_at).toBe(Date.parse("2026-11-20T12:00:00Z") / 1000);
    expect(r.items[1].like_count).toBeUndefined();
  });
});

describe("lo que lista el panel", () => {
  const canal = (channel: string, status: string, strength = 0, signal = "") => ({ channel, status, strength, signal, evidence: [] }) as never;
  const corrida = {
    brand: "Pérez Propiedades", generatedAt: "2026-11-26T10:00:00.000Z",
    evidence: [
      { id: "E1", source: "meta_ads", kind: "observation", title: "Meta ads: 40 ads", observedAt: "", data: { activeNow: 12, totalInLibrary: 40, launchedLast30d: 3 } },
      { id: "E2", source: "seo", kind: "observation", title: "Sitemap: 310 URLs", observedAt: "", data: { totalUrls: 310, blogPostsLast90d: 4 } },
    ],
    scorecard: [
      canal("paid_meta", "active", 2), canal("paid_google", "likely", 1), canal("organic_instagram", "unknown"), canal("seo", "active", 2),
      canal("founder_led", "unknown"), canal("lifecycle", "active", 1, "Email/lifecycle tools: Mailchimp"),
    ],
  } as never;

  it("la señal va en castellano con los números de la evidencia; sin dato no es «no lo hace»", () => {
    const r = resumenDe(corrida);
    expect(r.marca).toBe("Pérez Propiedades");
    // Solo los canales que se comparan, en su orden: los fundadores quedan en la evidencia.
    expect(r.canales.map((c) => c.canal)).toEqual(["paid_meta", "paid_google", "organic_instagram", "seo", "lifecycle"]);
    expect(r.canales[0]).toMatchObject({ nombre: "Anuncios en Meta", estado: "active", fuerza: 2, senal: "12 anuncios activos de 40 en la Biblioteca; 3 nuevos en 30 días" });
    expect(r.canales[1].senal).toContain("etiqueta de conversión de Google Ads");
    expect(r.canales[2]).toMatchObject({ estado: "unknown", senal: "Sin dato" });
    expect(r.canales[3].senal).toBe("310 páginas en el sitemap, 4 actualizadas en 90 días");
    expect(r.canales[4].senal).toBe("Herramientas de email: Mailchimp");
  });

  it("sin sitemap el SEO es sin dato, no «no hace SEO»", () => {
    const sinSitemap = { brand: "x", generatedAt: "", scorecard: [canal("seo", "none")], evidence: [{ id: "E1", source: "seo", kind: "observation", title: "No readable sitemap", observedAt: "", data: {} }] } as never;
    expect(resumenDe(sinSitemap).canales).toEqual([{ canal: "seo", nombre: "SEO", estado: "unknown", fuerza: 0, senal: "No publica un sitemap que se pueda leer" }]);
  });

  it("anuncios pausados: en la Biblioteca y ninguno activo", () => {
    expect(senalDe(canal("paid_meta", "dormant", 1), corrida)).toBe("40 anuncios en la Biblioteca, ninguno activo");
  });

  it("paraGuardar saca los links de video y recorta el contenido", () => {
    const b = { content: Array.from({ length: 100 }, (_, i) => ({ id: `x:${i}`, url: "u", video: "https://cdn/v.mp4", thumb: "t" })) } as never;
    const g = paraGuardar(b) as { content: Array<Record<string, unknown>> };
    expect(g.content).toHaveLength(80);
    expect(g.content[0]).toEqual({ id: "x:0", url: "u", thumb: "t" });
  });
});

describe("a qué sitios les toca", () => {
  it("sitioDe: un link de Instagram cargado como sitio no es un sitio", () => {
    expect(sitioDe("www.Perez.com.ar/inicio")).toEqual(["perez.com.ar", "https://www.Perez.com.ar/inicio"]);
    expect(sitioDe("https://instagram.com/perez")).toBeNull();
    expect(sitioDe("  ")).toBeNull();
  });

  // Jueves 26/11 a las 9:00 de Argentina.
  const ahora = Date.parse("2026-11-26T12:00:00Z");
  const hoy = new Date(ahora - 3 * 3600_000).getUTCDay();
  const hace = (horas: number) => new Date(ahora - horas * 3600_000);

  it("cada cliente tiene su día, siempre el mismo, y entre todos cubren la semana", () => {
    const dias = Array.from({ length: 70 }, (_, i) => diaDeCliente(`0b5f${i}c2e-7a41-4d7e-9c1a-${1000 + i * 37}`));
    expect(dias.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)).toBe(true);
    expect(new Set(dias).size).toBe(7);
    expect(diaDeCliente("abc")).toBe(diaDeCliente("abc"));
  });

  it("el turno empieza a las 00:00 de Argentina, no a las de UTC", () => {
    expect(new Date(ultimoTurno(hoy, ahora)).toISOString()).toBe("2026-11-26T03:00:00.000Z");
    expect(new Date(ultimoTurno((hoy + 6) % 7, ahora)).toISOString()).toBe("2026-11-25T03:00:00.000Z");
    // 02:30 UTC del 26 todavía es 25 a la noche en Argentina.
    expect(new Date(ultimoTurno((hoy + 6) % 7, Date.parse("2026-11-26T02:30:00Z"))).toISOString()).toBe("2026-11-25T03:00:00.000Z");
  });

  it("a cada sitio le toca el día de su cliente, una vez por semana; el atrasado va primero y el nuevo espera su día", () => {
    const ayer = (hoy + 6) % 7, manana = (hoy + 1) % 7;
    const sitios = new Map([
      ["nuevo-hoy.com", { url: "u1", dia: hoy }], ["nuevo-de-manana.com", { url: "u2", dia: manana }],
      ["leido-hoy.com", { url: "u3", dia: hoy }], ["atrasado.com", { url: "u4", dia: ayer }], ["al-dia.com", { url: "u5", dia: ayer }],
      ["semana-pasada.com", { url: "u6", dia: manana }],
    ]);
    const cola = lesToca(sitios, [
      { host: "leido-hoy.com", revisadoAt: hace(2) },
      { host: "atrasado.com", revisadoAt: hace(5 * 24) },
      { host: "al-dia.com", revisadoAt: hace(12) },
      // Se leyó en su turno de la semana pasada (hace 6 días): le toca recién mañana.
      { host: "semana-pasada.com", revisadoAt: hace(6 * 24 - 12) },
    ], ahora);
    expect(cola).toEqual([["atrasado.com", "u4"], ["nuevo-hoy.com", "u1"]]);
  });
});
