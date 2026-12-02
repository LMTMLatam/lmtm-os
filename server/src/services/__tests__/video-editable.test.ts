import { describe, expect, it } from "vitest";
import { armandoDeVerdad, armarEditable, leeme, type Armado, type Partes } from "../video-editable.js";

const NAS = "/LMTM/Clientes/Cosa/CRUDOS/C0001.MP4";
const base: Armado = {
  nombre: "fuente__JORNADA", formato: "9:16", fps: 29.97,
  video: [[
    { archivo: "/tmp/videos/x/fuente/C0001.MP4", desde: 10, hasta: 13, en: 0, escala: 88.9, enlace: 0 },
    { archivo: "/tmp/videos/x/fuente/C0001.MP4", desde: 20, hasta: 22, en: 3, escala: 88.9, enlace: 1 },
    { archivo: "/tmp/videos/x/fuente/de-drive.mp4", desde: 1, hasta: 2, en: 5, escala: 100, enlace: 2 },
  ]],
  audio: [],
  info: { "/tmp/videos/x/fuente/C0001.MP4": [60, 3840, 2160, true], "/tmp/videos/x/fuente/de-drive.mp4": [9, 1080, 1920, true] },
  rutas: { "/tmp/videos/x/fuente/C0001.MP4": NAS },
};
const p: Partes = {
  nombre: "Casa", carpeta: "Casa - EDITABLE", toma: 6, cortes: [3, 5], cola: 2, base,
  musica: { archivo: "musica.mp3", dur: 5, volDb: -20 }, efectos: true, grafica: 8, palabras: [[0, 1, "Hola"]], premiere: false,
};

describe("el proyecto editable de un reel filmado", () => {
  const a = armarEditable(p);
  it("V1 son los cortes sobre el crudo del NAS, con el encuadre que se vio y la cola del cierre", () => {
    expect(a.video[0]).toEqual([
      { archivo: NAS, desde: 10, hasta: 13, en: 0, escala: 88.9, enlace: 0 },
      { archivo: NAS, desde: 20, hasta: 22, en: 3, escala: 95.12, enlace: 1 }, // después del primer corte, 7 % más cerca
      { archivo: "media/toma.mp4", desde: 5, hasta: 6, en: 5, escala: 100, enlace: 2 }, // sin original en el NAS
      { archivo: "media/cola.mp4", desde: 0, hasta: 2, en: 6, escala: 100 },
    ]);
    expect(a.info[NAS]).toEqual([60, 3840, 2160, true]);
    expect(a.rutas).toMatchObject({ [NAS]: NAS, "media/grafica.mov": "/Casa - EDITABLE/media/grafica.mov" });
  });
  it("un crudo horizontal entero lleva debajo el fondo desenfocado", () => {
    expect(a.video).toHaveLength(2); // 3840×2160 al 88,9 % llena el alto
    const v = armarEditable({ ...p, base: { ...base, video: [[{ ...base.video[0][0], escala: 28.12 }]] } }).video;
    expect(v).toHaveLength(3);
    expect(v[0]).toEqual([{ archivo: "media/toma.mp4", desde: 0, hasta: 3, en: 0, escala: 100, enlace: 0 }]);
  });
  it("la voz limpia va enlazada y cortada igual; la cruda y los efectos, apagados; la música se repite hasta el final", () => {
    const [voz, cruda, musica, efectos] = a.audio;
    expect(voz.map((c) => [c.desde, c.hasta, c.en, c.enlace])).toEqual([[0, 3, 0, 0], [3, 5, 3, 1], [5, 6, 5, 2]]);
    expect(cruda.map((c) => [c.archivo, c.activo])).toEqual([[NAS, false], [NAS, false]]);
    expect(musica.map((c) => [c.en, c.hasta])).toEqual([[0, 5], [5, 3]]);
    expect(musica[0].ganancia).toBeCloseTo(0.1);
    expect(efectos[0].activo).toBe(false);
  });
  it("para Premiere lo estéreo son dos pistas; la voz de cámara queda como está", () => {
    expect(armarEditable({ ...p, premiere: true }).audio.map((t) => t[0].canal)).toEqual([1, 2, undefined, 1, 2, 1, 2]);
  });
  it("sin el armado de vtool (voz en off, o un reel de antes) corta la toma terminada", () => {
    const v = armarEditable({ ...p, base: null, musica: null, efectos: false, grafica: null, cola: 0 });
    expect(v.video).toHaveLength(1);
    expect(v.video[0].map((c) => [c.archivo, c.desde, c.hasta, c.escala])).toEqual([["media/toma.mp4", 0, 3, 100], ["media/toma.mp4", 3, 5, 107], ["media/toma.mp4", 5, 6, 100]]);
    expect(v.audio).toHaveLength(1);
    expect(v.fps).toBe(30);
  });
  it("el LEEME dice dónde están los crudos y qué no viaja", () => {
    const t = leeme({ titulo: "Casa", crudos: [NAS], toma: true, fondo: false, grafica: false, musica: true, efectos: false });
    expect(t).toContain(NAS);
    expect(t).toContain("no se pudo generar");
  });
});

it("un armado cortado por un deploy se puede volver a pedir", () => {
  const ahora = Date.parse("2026-12-02T12:00:00Z");
  expect(armandoDeVerdad({ estado: "armando", desde: "2026-12-02T11:50:00Z" }, ahora)).toBe(true);
  expect(armandoDeVerdad({ estado: "armando", desde: "2026-12-02T10:00:00Z" }, ahora)).toBe(false);
  expect(armandoDeVerdad(undefined, ahora)).toBe(false);
});
