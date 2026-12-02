import { describe, expect, it } from "vitest";
import { bloqueDelKit, esDelKit, kitDeMarca } from "../assets-marca.js";
import { sinCopias, type ArchivoDrive } from "../guia-contenido.js";

const a = (id: string, n: string, ruta: string, tipo: ArchivoDrive["tipo"] = "foto", fecha = "2026-11-09"): ArchivoDrive => ({ id, n, ruta, tipo, fecha, mb: 0.1 });

describe("kit de marca", () => {
  it("reconoce las carpetas del equipo y no cualquier carpeta «assets»", () => {
    expect(esDelKit("Assets/Assets_Bitti/iconos/png")).toBe(true);
    expect(esDelKit("assets_el_libertador")).toBe(true);
    expect(esDelKit("web bitti/assets/img")).toBe(false);
    expect(esDelKit("FOTOS/BITTI/obra")).toBe(false);
  });

  it("separa logos, tipografías y el resto por subcarpeta, con los logos primero", () => {
    const kit = kitDeMarca({
      carpetas: [{ id: "sub", ruta: "Assets_Brachetta/logos_brachetta" }, { id: "k", ruta: "Assets/Assets_Brachetta" }, { id: "x", ruta: "BRACHETTA" }],
      archivos: [
        a("1", "Placa_10.png", "Assets/Assets_Brachetta/placas_2160x2700"), a("2", "Placa_9.png", "Assets/Assets_Brachetta/placas_2160x2700"),
        a("3", "isotipo_rojo.svg", "Assets/Assets_Brachetta/logos_oficiales", "logo"), a("4", "Cheyenne-Bold.ttf", "Assets/Assets_Brachetta/Cheyenne", "otro"),
        a("5", "suelto.png", "Assets/Assets_Brachetta"), a("6", "taller.jpg", "BRACHETTA/fotos"),
      ],
    })!;
    expect(kit.total).toBe(5);
    expect(kit.carpetas.map((c) => c.id)).toEqual(["k", "sub"]);
    expect(kit.grupos.map((g) => g.nombre)).toEqual(["logos oficiales", "Tipografías", "placas 2160x2700", "sueltos"]);
    expect(kit.grupos[2]!.archivos.map((x) => x.n)).toEqual(["Placa_9.png", "Placa_10.png"]);
    const texto = bloqueDelKit(kit, (x) => `- ${x.n}`).join("\n");
    expect(texto).toMatch(/Logos oficiales[^]*isotipo_rojo\.svg[^]*Tipografías de la marca[^]*Cheyenne-Bold\.ttf[^]*placas 2160x2700 \(2\)/);
    expect(texto.match(/isotipo_rojo/g)).toHaveLength(1);
    expect(kitDeMarca({ carpetas: [], archivos: [a("6", "taller.jpg", "BRACHETTA/fotos")] })).toBeNull();
  });

  it("si el mismo archivo está en otra carpeta más nueva, queda el del kit", () => {
    const r = sinCopias([a("copia", "logo.png", "BRACHETTA/varios", "logo", "2026-12-01"), a("kit", "logo.png", "Assets/Assets_Brachetta/logos", "logo", "2026-11-09")]);
    expect(r.map((x) => x.id)).toEqual(["kit"]);
  });
});
