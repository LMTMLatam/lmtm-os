import { describe, expect, it } from "vitest";
import { unirPaginas } from "../paginas-cliente.js";

describe("páginas de un cliente (27/11)", () => {
  it("suma la página de la ficha a las de los mapeos, sin repetir ni vacías", () => {
    expect(unirPaginas(["1", null, "1"], { paginaMeta: "2" })).toEqual(["1", "2"]);
    expect(unirPaginas(["1"], { paginaMeta: "1" })).toEqual(["1"]);
  });
  it("un cliente sin cuenta de anuncios igual tiene página", () => {
    expect(unirPaginas([], { paginaMeta: "114561888733386" })).toEqual(["114561888733386"]);
    expect(unirPaginas([], null)).toEqual([]);
    expect(unirPaginas([], { paginaMeta: 123 })).toEqual([]);
  });
});
