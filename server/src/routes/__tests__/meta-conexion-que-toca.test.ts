import { describe, expect, it } from "vitest";
import { conexionQueToca } from "../meta.js";

describe("qué conexión de Meta toca un login", () => {
  const marcos = { id: "c1", usuario: "111" };
  it("la primera vez crea la conexión", () => {
    expect(conexionQueToca([], "111")).toEqual({ crear: "primera" });
  });
  it("el mismo usuario refresca la suya", () => {
    expect(conexionQueToca([marcos], "111")).toEqual({ actualizar: "c1" });
    expect(conexionQueToca([{ id: "c2", usuario: "222" }, marcos], "111")).toEqual({ actualizar: "c1" });
  });
  it("otro usuario suma una conexión y no pisa la que hay (lo del 01/12)", () => {
    expect(conexionQueToca([marcos], "222")).toEqual({ crear: "otra" });
  });
  it("una sola conexión con el token muerto se refresca, como siempre", () => {
    expect(conexionQueToca([{ id: "c1", usuario: null }], "222")).toEqual({ actualizar: "c1" });
  });
  it("si Meta no dice quién entra, se refresca la más nueva", () => {
    expect(conexionQueToca([{ id: "c2", usuario: "222" }, marcos], null)).toEqual({ actualizar: "c2" });
  });
  it("dos conexiones y una muerta: un usuario desconocido no pisa ninguna", () => {
    expect(conexionQueToca([{ id: "c2", usuario: null }, marcos], "333")).toEqual({ crear: "otra" });
  });
});
