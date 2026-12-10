import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { decidirDespacho } from "../despacho.js";
import { paginaParaPublicar, permisoAlcanza } from "../publicar-meta.js";
import { dondePublica, hastaBytes, leerEstado, noEntra, opcionesInvalidas, publicarEnRedes, seguirDesde, textoParaLinkedin, tituloParaYoutube, urlParaConectar } from "../publicar-redes.js";

vi.mock("../contenido-drive.js", () => ({
  token: async () => "t-drive",
  drive: async (path: string) => (path.includes("fields=size") ? { size: String(20 * 1024 * 1024), mimeType: "video/mp4" } : { id: "1AbCdEfGhIjKlMnOpQrStUv", mimeType: "video/mp4" }),
  bajarDeDrive: async () => ({ bytes: Buffer.from("foto"), mime: "image/png" }),
}));

const base = { redes: ["LinkedIn", "Google", "YouTube", "Instagram"], formato: "Reel", aprobacion: "APROBADO", copy: "hola", piezaLink: "https://drive.google.com/file/d/1AbCdEfGhIjKlMnOpQrStUv/view" };

beforeAll(() => {
  process.env.PAPERCLIP_AGENT_JWT_SECRET ??= "secreto-de-prueba";
  process.env.LINKEDIN_PUBLICAR_CLIENT_ID = "li";
  process.env.LINKEDIN_PUBLICAR_CLIENT_SECRET = "li-s";
});
afterEach(() => { vi.unstubAllGlobals(); });

describe("qué publica LMTM-OS directo", () => {
  it("LinkedIn, Google y YouTube siguen por Make hasta que el cliente las tenga elegidas", () => {
    const via = (elegidas: string[], modo: "directo" | "make" = "directo") => decidirDespacho(base, modo, elegidas).destinos.map((d) => `${d.red}:${d.via}`);
    expect(via([])).toEqual(["LinkedIn:make", "YouTube:make", "Instagram:meta"]);
    expect(via(["linkedin", "youtube"])).toEqual(["LinkedIn:propia", "YouTube:propia", "Instagram:meta"]);
    expect(via(["linkedin", "youtube"], "make")).toEqual(["LinkedIn:make", "YouTube:make", "Instagram:make"]);
  });

  it("un posteo que solo vive en LMTM-OS sale en una red elegida, sin pasar por Make", () => {
    expect(decidirDespacho({ ...base, tareaId: "os-1", redes: ["LinkedIn"] }, "directo", ["linkedin"]).destinos).toEqual([{ red: "LinkedIn", forma: "video", via: "propia" }]);
  });

  it("lee lo elegido en la ficha e ignora lo incompleto", () => {
    expect(dondePublica({ publicarEn: { linkedin: { conexion: "c", id: "urn:li:organization:1", nombre: "Hotel" }, google: { id: "x" }, snapchat: { conexion: "c", id: "y" } } })).toEqual({ linkedin: { conexion: "c", id: "urn:li:organization:1", nombre: "Hotel" } });
    expect(dondePublica(null)).toEqual({});
  });
});

describe("en qué página de Meta se publica", () => {
  it("con dos páginas y ninguna elegida no adivina", () => {
    expect(paginaParaPublicar(["1", "1", null], {})).toEqual({ pagina: "1" });
    expect(paginaParaPublicar(["1", "2"], {})).toMatchObject({ motivo: expect.stringMatching(/2 páginas/) });
    expect(paginaParaPublicar(["1", "2"], { paginaMeta: "2" })).toEqual({ pagina: "2" });
    expect(paginaParaPublicar([], {})).toMatchObject({ motivo: expect.stringMatching(/no tiene una página/) });
  });

  it("un permiso dado solo para algunas páginas no alcanza a las otras", () => {
    const d = { scopes: ["pages_manage_posts"], granular_scopes: [{ scope: "pages_manage_posts", target_ids: ["1"] }] };
    expect(permisoAlcanza(d, "pages_manage_posts", "1")).toBe(true);
    expect(permisoAlcanza(d, "pages_manage_posts", "2")).toBe(false);
    expect(permisoAlcanza({ scopes: ["pages_manage_posts"] }, "pages_manage_posts", "2")).toBe(true);
    expect(permisoAlcanza({}, "pages_manage_posts", "1")).toBe(false);
  });
});

describe("textos por red", () => {
  it("LinkedIn: escapa sus marcas y deja los hashtags", () => {
    expect(textoParaLinkedin("Hola (Rosario) * @lmtm #Modelo_Funes nº #1 [ok]")).toBe("Hola \\(Rosario\\) \\* \\@lmtm #Modelo_Funes nº #1 \\[ok\\]");
  });

  it("YouTube: la primera línea con letras es el título, sin < > ni hashtags, hasta 100", () => {
    expect(tituloParaYoutube("🔥🔥\n<Así> se hace una matriz #SERRAT\nmás")).toBe("Así se hace una matriz");
    const largo = tituloParaYoutube("palabra ".repeat(30));
    expect(largo.length).toBeLessThanOrEqual(100);
    expect(largo.endsWith("palabra")).toBe(true);
    expect(tituloParaYoutube("🔥")).toBe("");
  });

  it("un copy que no entra se avisa y no se recorta", () => {
    expect(noEntra("google", "a".repeat(1501))).toMatch(/1501/);
    expect(noEntra("linkedin", "a".repeat(3000))).toBeNull();
    expect(Buffer.byteLength(hastaBytes("ñ".repeat(4000), 5000))).toBeLessThanOrEqual(5000);
  });

  it("YouTube: sigue desde el byte siguiente al último recibido", () => {
    expect(seguirDesde("bytes=0-999999")).toBe(1_000_000);
    expect(seguirDesde(null)).toBe(0);
  });
});

describe("conectar una cuenta", () => {
  it("solo acepta el estado que firmó este servidor, para esa red, y por media hora", async () => {
    const ahora = 1_800_000_000_000;
    const url = new URL(await urlParaConectar("linkedin", "empresa", ahora));
    expect(url.searchParams.get("scope")).toBe("w_organization_social rw_organization_admin");
    const e = JSON.parse(Buffer.from(url.searchParams.get("state")!, "base64url").toString());
    expect(leerEstado(e, ahora)).toEqual({ red: "linkedin", companyId: "empresa" });
    expect(leerEstado({ ...e, companyId: "otra" }, ahora)).toBeNull();
    expect(leerEstado({ ...e, platform: "publicar_youtube" }, ahora)).toBeNull();
    expect(leerEstado(e, ahora + 31 * 60_000)).toBeNull();
  });
});

/** Una base que solo sabe devolver la conexión, con el permiso vigente. */
const db = { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ id: "c", label: "x", accessToken: "t", refreshToken: null, expiresAt: new Date(Date.now() + 3_600_000) }] }) }) }) } as never;

describe("publicar", () => {
  it("YouTube: sube de a pedazos, sigue después de un corte y no repite lo recibido", async () => {
    const MB = 1024 * 1024;
    const rangos: string[] = [];
    let cortes = 0;
    vi.stubGlobal("fetch", async (url: string, init: { method?: string; headers: Record<string, string> }) => {
      if (url.includes("drive/v3")) { const [a, b] = init.headers.Range!.slice(6).split("-").map(Number); return new Response(new Uint8Array(b! - a! + 1), { status: 206 }); }
      if (init.method === "POST") return new Response("", { status: 200, headers: { location: "https://subida" } });
      const rango = init.headers["Content-Range"]!;
      rangos.push(rango);
      if (rango.startsWith(`bytes ${16 * MB}-`)) return cortes++ === 0 ? new Response("", { status: 503 }) : new Response(JSON.stringify({ id: "vid" }), { status: 201 });
      return new Response(null, { status: 308, headers: { range: `bytes=0-${16 * MB - 1}` } });
    });
    vi.useFakeTimers({ shouldAdvanceTime: true, advanceTimeDelta: 500 });
    const r = await publicarEnRedes(db, { publicarEn: { youtube: { conexion: "c", id: "UC1", nombre: "Canal" } } }, [{ red: "YouTube", forma: "video", via: "propia" }], { copy: "Así se hace\n#x", piezaLink: base.piezaLink });
    vi.useRealTimers();
    expect(r).toEqual({ YouTube: { ok: true, via: "propia", id: "vid", link: "https://youtu.be/vid" } });
    expect(rangos).toEqual([`bytes 0-${16 * MB - 1}/${20 * MB}`, `bytes ${16 * MB}-${20 * MB - 1}/${20 * MB}`, `bytes */${20 * MB}`, `bytes ${16 * MB}-${20 * MB - 1}/${20 * MB}`]);
  });

  it("una red que falla no frena a la otra, y la que no está elegida se avisa", async () => {
    const cuerpos: unknown[] = [];
    vi.stubGlobal("fetch", async (url: string, init: { body?: string }) => {
      if (url.endsWith("/localPosts")) return new Response(JSON.stringify({ error: { message: "sin cupo" } }), { status: 429 });
      cuerpos.push(JSON.parse(init.body!));
      return new Response(null, { status: 201, headers: { "x-restli-id": "urn:li:share:9" } });
    });
    const r = await publicarEnRedes(db, { publicarEn: { linkedin: { conexion: "c", id: "urn:li:organization:1", nombre: "Hotel" }, google: { conexion: "c", id: "accounts/1/locations/2", nombre: "Ficha" } } },
      [{ red: "Google", forma: "texto", via: "propia" }, { red: "LinkedIn", forma: "texto", via: "propia" }, { red: "YouTube", forma: "video", via: "propia" }], { copy: "Hola", piezaLink: null });
    expect(r.Google).toMatchObject({ ok: false, error: expect.stringMatching(/429.*sin cupo/) });
    expect(r.LinkedIn).toEqual({ ok: true, via: "propia", id: "urn:li:share:9", link: "https://www.linkedin.com/feed/update/urn:li:share:9" });
    expect(r.YouTube).toMatchObject({ ok: false, error: expect.stringMatching(/no está elegida/) });
    expect(cuerpos).toEqual([expect.objectContaining({ author: "urn:li:organization:1", commentary: "Hola", lifecycleState: "PUBLISHED" })]);
  });
});

describe("TikTok", () => {
  const o = { privacidad: "PUBLIC_TO_EVERYONE", comentarios: false, duo: false, stitch: false, marcaPropia: false, pagado: false };
  it("no publica sin que alguien elija la privacidad, ni con una que la cuenta no permite", () => {
    expect(opcionesInvalidas(undefined)).toMatch(/Falta elegir/);
    expect(opcionesInvalidas({ ...o, privacidad: "" })).toMatch(/Falta elegir/);
    expect(opcionesInvalidas(o, ["SELF_ONLY"])).toMatch(/no permite/);
    expect(opcionesInvalidas(o, ["PUBLIC_TO_EVERYONE"])).toBeNull();
  });
  it("el contenido pagado no puede ser privado", () => {
    expect(opcionesInvalidas({ ...o, privacidad: "SELF_ONLY", pagado: true })).toMatch(/no puede ser privado/);
    expect(opcionesInvalidas({ ...o, privacidad: "SELF_ONLY", marcaPropia: true })).toBeNull();
  });
});
