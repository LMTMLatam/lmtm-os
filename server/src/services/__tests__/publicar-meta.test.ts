import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publicarEnMeta } from "../publicar-meta.js";

vi.mock("../contenido-drive.js", () => ({ drive: async () => ({ files: [{ id: "f1", mimeType: "image/png" }, { id: "f2", mimeType: "image/png" }] }) }));
vi.mock("../guia-contenido.js", () => ({ URL_BASE: () => "https://os.test" }));

beforeEach(() => { process.env.PAPERCLIP_AGENT_JWT_SECRET ??= "secreto-de-prueba"; vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

// 04/12: el carrusel de fotos de LMTM se publicó sin esperar y Meta contestó «Media ID is not available».
it("un carrusel de fotos no se publica en Instagram hasta que Meta termina de procesarlo", async () => {
  const pasos: string[] = [];
  let consultas = 0;
  vi.stubGlobal("fetch", async (u: URL, o: { method: string; body?: URLSearchParams }) => {
    const ruta = u.pathname.replace("/v21.0", "");
    const r = (j: unknown) => new Response(JSON.stringify(j));
    if (ruta === "/123456") return r({ name: "LMTM", access_token: "t", instagram_business_account: { id: "ig" } });
    if (ruta === "/ig/media") return r({ id: o.body!.get("media_type") === "CAROUSEL" ? "carrusel" : "hijo" });
    if (ruta === "/carrusel") { const s = ++consultas < 3 ? "IN_PROGRESS" : "FINISHED"; pasos.push(s); return r({ status_code: s }); }
    if (ruta === "/ig/media_publish") { pasos.push("publica"); return r({ id: "post" }); }
    return r({ permalink: "https://instagram.com/p/x" });
  });
  const filas = [[], [{ metadata: {} }], [{ id: "con", token: "u" }]];
  const db = { select: () => ({ from: () => ({ where: () => { const f = filas.shift()!; return Object.assign(Promise.resolve(f), { limit: async () => f }); } }) }) };
  const p = publicarEnMeta(db as never, "c", [{ red: "Instagram", forma: "carrusel", via: "meta" }], { copy: "hola", piezaLink: "https://drive.google.com/drive/folders/1AbCdEfGhIjKlMnOpQrStUv", largo: false, pagina: "123456" });
  await vi.runAllTimersAsync();
  expect(await p).toEqual({ Instagram: { ok: true, via: "meta", id: "post", link: "https://instagram.com/p/x" } });
  expect(pasos).toEqual(["IN_PROGRESS", "IN_PROGRESS", "FINISHED", "publica"]);
});
