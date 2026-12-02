import { describe, expect, it } from "vitest";
import { bloqueDelKit, kitDeMarca, raicesDelKit } from "../assets-marca.js";
import { sinCopias, type ArchivoDrive } from "../guia-contenido.js";

const a = (id: string, n: string, ruta: string, tipo: ArchivoDrive["tipo"] = "foto", fecha = "2026-11-09"): ArchivoDrive => ({ id, n, ruta, tipo, fecha, mb: 0.1 });

describe("kit de marca", () => {
  it("reconoce las carpetas del equipo y no cualquier carpeta «assets»", () => {
    const rutas = ["Assets/Assets_Bitti", "assets_el_libertador", "Assets_Bitti/iconos_bitti", "web bitti/assets", "FOTOS/BITTI"];
    expect(raicesDelKit(rutas.map((ruta, i) => ({ id: String(i), ruta })), null).map((c) => c.ruta)).toEqual(["Assets/Assets_Bitti", "assets_el_libertador"]);
  });

  it("con la carpeta cargada a mano no entra la de otro cliente de nombre parecido", () => {
    const carpetas = [{ id: "sb", ruta: "Assets/Assets_Luz_y_Fuerza_SB" }, { id: "mdp", ruta: "Assets/assets_luz_y_fuerza" }];
    const archivos = [a("1", "logo_sb.png", "Assets/Assets_Luz_y_Fuerza_SB", "logo"), a("2", "logo_mdp.png", "Assets/assets_luz_y_fuerza/logos", "logo")];
    expect(kitDeMarca({ archivos, kit: raicesDelKit(carpetas, "mdp") })!.logos.map((x) => x.id)).toEqual(["2"]);
  });

  it("un archivo suelto en el kit de otro cliente no arma un kit", () => {
    expect(kitDeMarca({ kit: [], archivos: [a("1", "logo_roibas.png", "assets_alun_nehuen", "logo")] })).toBeNull();
  });

  it("separa logos, tipografías y el resto por subcarpeta, con los logos primero", () => {
    const kit = kitDeMarca({
      kit: [{ id: "k", ruta: "Assets/Assets_Brachetta" }],
      archivos: [
        a("1", "Placa_10.png", "Assets/Assets_Brachetta/placas_2160x2700"), a("2", "Placa_9.png", "Assets/Assets_Brachetta/placas_2160x2700"),
        a("3", "isotipo_rojo.svg", "Assets/Assets_Brachetta/logos_oficiales", "logo"), a("4", "Cheyenne-Bold.ttf", "Assets/Assets_Brachetta/Cheyenne", "otro"),
        a("5", "suelto.png", "Assets/Assets_Brachetta"), a("6", "taller.jpg", "BRACHETTA/fotos"),
      ],
    })!;
    expect(kit.total).toBe(5);
    expect(kit.carpetas.map((c) => c.id)).toEqual(["k"]);
    expect(kit.grupos.map((g) => g.nombre)).toEqual(["logos oficiales", "Tipografías", "placas 2160x2700", "sueltos"]);
    expect(kit.grupos[2]!.archivos.map((x) => x.n)).toEqual(["Placa_9.png", "Placa_10.png"]);
    const texto = bloqueDelKit(kit, (x) => `- ${x.n}`).join("\n");
    expect(texto).toMatch(/Logos oficiales[^]*isotipo_rojo\.svg[^]*Tipografías de la marca[^]*Cheyenne-Bold\.ttf[^]*placas 2160x2700 \(2\)/);
    expect(texto.match(/isotipo_rojo/g)).toHaveLength(1);
  });

  it("si el mismo archivo está en otra carpeta más nueva, queda el del kit", () => {
    const r = sinCopias([a("copia", "logo.png", "BRACHETTA/varios", "logo", "2026-12-01"), a("kit", "logo.png", "Assets/Assets_Brachetta/logos", "logo", "2026-11-09")], [{ id: "k", ruta: "Assets/Assets_Brachetta" }]);
    expect(r.map((x) => x.id)).toEqual(["kit"]);
  });
});
