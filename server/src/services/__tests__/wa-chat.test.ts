// Lo que estos tests protegen: el bot le contesta por privado SOLO a quien está en
// la lista, y la vuelta pregunta → herramienta → respuesta cierra bien.
import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { claveDelGateway, cuerpo, estaPermitido, responder, type Mensaje } from "../wa-chat.js";

describe("claveDelGateway", () => {
  it("solo vale la clave exacta; sin clave configurada no vale ninguna", () => {
    expect(claveDelGateway("secreta", "secreta")).toBe(true);
    expect(claveDelGateway("secretA", "secreta")).toBe(false);
    expect(claveDelGateway("secret", "secreta")).toBe(false);
    expect(claveDelGateway(undefined, "secreta")).toBe(false);
    expect(claveDelGateway("", "")).toBe(false);
    expect(claveDelGateway("ñ", "n1")).toBe(false); // mismo largo en bytes, distinto texto
  });
});

describe("estaPermitido", () => {
  const lista = "203753416343691, +54 9 341 555-0000";

  it("reconoce un LID, con dominio y con sufijo de dispositivo", () => {
    expect(estaPermitido(["203753416343691@lid"], lista)).toBe(true);
    expect(estaPermitido(["203753416343691:12@lid"], lista)).toBe(true);
  });

  it("reconoce un teléfono escrito de cualquier forma, en cualquiera de los ids", () => {
    expect(estaPermitido(["999@lid", "5493415550000@s.whatsapp.net", null], lista)).toBe(true);
  });

  it("no deja pasar a nadie más, ni con la lista vacía", () => {
    expect(estaPermitido(["5493410000000@s.whatsapp.net", null, undefined], lista)).toBe(false);
    expect(estaPermitido(["203753416343691@lid"], "")).toBe(false);
    expect(estaPermitido(["", null], lista)).toBe(false);
    expect(estaPermitido(["@lid"], " , ")).toBe(false);
  });
});

describe("responder", () => {
  it("le pasa al modelo el resultado de la herramienta y guarda solo pregunta y respuesta", async () => {
    const vistas: Mensaje[][] = [];
    const respuestas: Mensaje[] = [
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "no_existe", arguments: "{}" } }] },
      { role: "assistant", content: " Listo. " },
    ];
    const historial: Mensaje[] = [];
    const texto = await responder({} as Db, historial, "¿Cómo viene Brachetta?", async (conv) => {
      vistas.push([...conv]);
      return respuestas.shift()!;
    });

    expect(texto).toBe("Listo.");
    const segunda = vistas[1]!;
    expect(segunda.at(-1)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(segunda.at(-1)!.content).toContain("No existe la herramienta");
    expect(historial).toEqual([
      { role: "user", content: "¿Cómo viene Brachetta?" },
      { role: "assistant", content: "Listo." },
    ]);
  });

  it("corta si el modelo no deja de pedir herramientas", async () => {
    let llamadas = 0;
    const texto = await responder({} as Db, [], "hola", async () => {
      llamadas++;
      return { role: "assistant", content: null, tool_calls: [{ id: `c${llamadas}`, type: "function", function: { name: "no_existe", arguments: "" } }] };
    });
    expect(llamadas).toBe(6);
    expect(texto).toContain("No llegué a una respuesta");
  });
});

describe("cuerpo", () => {
  // Rechazos reales de OpenAI (27/11): gpt-6 con max_tokens o sin reasoning_effort "none" da 400; gpt-4o-mini con reasoning_effort también.
  it("gpt-4o-mini va sin reasoning_effort; los modelos nuevos con \"none\"; todos con max_completion_tokens", () => {
    expect(cuerpo("gpt-4o-mini", [])).not.toHaveProperty("reasoning_effort");
    expect(cuerpo("gpt-6-luna", [])).toMatchObject({ reasoning_effort: "none", max_completion_tokens: 1500 });
    expect(cuerpo("gpt-6.1-terra", [])).toMatchObject({ reasoning_effort: "none" });
    expect(cuerpo("gpt-4o-mini", [])).not.toHaveProperty("max_tokens");
  });
});
