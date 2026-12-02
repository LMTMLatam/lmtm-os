import { describe, expect, it } from "vitest";
import type { ItemNas } from "../nas.js";
import { descripcionDelPedido, esDelPedido, fueraDelPedido, leerPedido, nombreDeReferencia, nombresLocales, videosDeCrudos } from "../editor-pedido.js";

const A = "/LMTM/Clientes/Cosa/VIDEO/PROYECTOS/Junín & Alem/CRUDOS";
const B = "/LMTM/Clientes/Cosa/VIDEO/PROYECTOS/Otra/CRUDOS";
const base = { clienteNombre: "COSA", clientId: "c1", rutas: [A, B], pedido: "2 reels" };
const grupo = "0b5f2c1e-1111-4222-8333-944455556666";

describe("el pedido al Editor va y vuelve por la descripción de la tarea", () => {
  it("lleva carpetas, guion y referencias, y por defecto es solo esos crudos", () => {
    const d = descripcionDelPedido({ ...base, guion: "# Reel 1\nEsta casa tiene patio\n---\nEscribinos", referencias: { grupo, archivos: ["ritmo.mp4", "tema (1).mp3"] } });
    expect(leerPedido(d)).toMatchObject({ rutas: [A, B], solo: true, guion: "# Reel 1\nEsta casa tiene patio\n---\nEscribinos", referencias: { grupo, archivos: ["ritmo.mp4", "tema (1).mp3"] } });
  });

  it("lo que escribe una persona no abre el límite ni corta el guion", () => {
    const l = leerPedido(descripcionDelPedido({ ...base, completar: true, pedido: "<!-- solo-crudos -->", guion: "a\n<!-- /guion -->\n```\nb" }))!;
    expect(l.solo).toBe(false);
    expect(l.guion).toContain("b");
  });

  it("una tarea que no es del Editor no tiene límites", () => {
    expect(leerPedido("Armá un reel de placares")).toBeNull();
    expect(leerPedido(null)).toBeNull();
  });
});

describe("solo esos crudos", () => {
  const l = leerPedido(descripcionDelPedido(base))!;
  it("deja lo de las carpetas y frena el resto", () => {
    expect(fueraDelPedido("nas_bajar", { ruta: `${A}/C0001.MP4` }, l)).toBeNull();
    expect(fueraDelPedido("crudos_preparar", { ruta: B }, l)).toBeNull();
    expect(fueraDelPedido("nas_bajar", { ruta: `${A}-VIEJOS/C0001.MP4` }, l)).toMatch(/SOLO/);
    expect(fueraDelPedido("crudos_preparar", { ruta: "/LMTM/Clientes/Cosa" }, l)).toMatch(/SOLO/);
    expect(fueraDelPedido("buscar_material", {}, l)).toMatch(/SOLO/);
    expect(fueraDelPedido("nas_buscar", { q: "drone obra" }, l)).toMatch(/SOLO/);
  });
  it("el logo y la tipografía de la marca pasan; una foto cualquiera no", () => {
    expect(fueraDelPedido("nas_buscar", { q: "logo cosa" }, l)).toBeNull();
    expect(fueraDelPedido("nas_bajar", { ruta: "/LMTM/Clientes/Cosa/DISENO/LOGO/cosa_blanco.png" }, l)).toBeNull();
    expect(fueraDelPedido("nas_bajar", { ruta: "/LMTM/Clientes/Cosa/DISENO/frente.jpg" }, l)).toMatch(/SOLO/);
    expect(fueraDelPedido("nas_bajar", { ruta: "/LMTM/Clientes/Cosa/LOGO/intro.mp4" }, l)).toMatch(/SOLO/);
  });
  it("si puede completar, no frena nada", () => {
    expect(fueraDelPedido("buscar_material", {}, leerPedido(descripcionDelPedido({ ...base, completar: true }))!)).toBeNull();
  });
  it("los proxies de una Sony son los mismos crudos", () => {
    expect(esDelPedido("/X/M4ROOT/SUB/C0001S03.MP4", ["/X/M4ROOT/CLIP"])).toBe(true);
    expect(esDelPedido("/X/OTRA/CLIP/C0001.MP4", ["/X/M4ROOT/CLIP"])).toBe(false);
  });
});

describe("los videos de la carpeta pedida", () => {
  const v = (ruta: string): ItemNas => ({ nombre: ruta.split("/").pop()!, ruta, carpeta: !/\.\w{3}$/.test(ruta), mb: 1, modificado: null });
  const arbol: Record<string, string[]> = {
    "/P": ["/P/CAM A", "/P/CAM B", "/P/EXPORTADOS", "/P/notas.txt"],
    "/P/CAM A": ["/P/CAM A/C0001.MP4", "/P/CAM A/C0002.MP4"],
    "/P/CAM B": ["/P/CAM B/M4ROOT"],
    "/P/CAM B/M4ROOT": ["/P/CAM B/M4ROOT/CLIP", "/P/CAM B/M4ROOT/SUB"],
    "/P/CAM B/M4ROOT/SUB": ["/P/CAM B/M4ROOT/SUB/C0001S03.MP4"],
    "/P/CAM B/M4ROOT/CLIP": ["/P/CAM B/M4ROOT/CLIP/C0001.MP4"],
    "/P/EXPORTADOS": ["/P/EXPORTADOS/final.mp4"],
  };
  const listar = async (r: string) => { if (!arbol[r]) throw new Error("no existe"); return arbol[r].map(v); };

  it("entra a las subcarpetas, usa los proxies de Sony y no toma lo exportado", async () => {
    expect((await videosDeCrudos("/P/", listar)).map((i) => i.ruta)).toEqual(["/P/CAM A/C0001.MP4", "/P/CAM A/C0002.MP4", "/P/CAM B/M4ROOT/SUB/C0001S03.MP4"]);
  });
  it("acepta un archivo suelto y avisa si la carpeta no existe", async () => {
    expect((await videosDeCrudos("/P/CAM A/C0002.MP4", listar)).map((i) => i.nombre)).toEqual(["C0002.MP4"]);
    await expect(videosDeCrudos("/NO", listar)).rejects.toThrow();
  });
  it("dos tarjetas con el mismo C0001 no se pisan", () => {
    const n = nombresLocales([v("/P/CAM A/C0001.MP4"), v("/P/CAM__B/C0001.MP4")]);
    expect([...n.values()]).toEqual(["C0001.MP4", "CAM_B-C0001.MP4"]);
  });
});

it("el nombre de una referencia no sale de su carpeta ni rompe la lista", () => {
  expect(nombreDeReferencia("..\\..\\etc/pas,swd ñandú.mp4")).toBe("pas-swd ñandú.mp4");
  expect(nombreDeReferencia("../..")).toBe("archivo");
});
