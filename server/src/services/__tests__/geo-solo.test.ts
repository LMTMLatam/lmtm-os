// Lo que estos tests protegen: que un firewall o un robots.txt que deja afuera al buscador de una IA se vea como lo
// que es (la IA no puede citar la web), sin confundir los bots de búsqueda con los de entrenamiento.
import { describe, expect, it } from "vitest";
import { bloqueaRaiz, problemasGeo, type RevisionGeo } from "../geo-solo.js";

describe("bloqueaRaiz", () => {
  it("usa el grupo del agente y, si no tiene, el de *", () => {
    expect(bloqueaRaiz("User-agent: *\nDisallow: /wp-admin/\n", "OAI-SearchBot")).toBe(false);
    expect(bloqueaRaiz("User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n", "OAI-SearchBot")).toBe(false);
    expect(bloqueaRaiz("User-agent: *\nDisallow: /\n", "PerplexityBot")).toBe(true);
    expect(bloqueaRaiz("User-agent: PerplexityBot\nUser-agent: ClaudeBot\nDisallow: /\n", "PerplexityBot")).toBe(true);
    expect(bloqueaRaiz("User-agent: Claude-SearchBot\nAllow: /\nUser-agent: *\nDisallow: /\n", "Claude-SearchBot")).toBe(false);
  });
});

describe("problemasGeo", () => {
  const sana: RevisionGeo = {
    url: "https://hotel.com.ar/", llms: true, schema: ["Hotel", "WebSite"], palabras: 640, preguntas: 2,
    bots: [{ bot: "OAI-SearchBot", motor: "ChatGPT", robots: true, status: 200 }, { bot: "PerplexityBot", motor: "Perplexity", robots: true, status: 200 }],
  };
  it("una web que se deja leer y tiene schema de negocio no tiene nada", () => {
    expect(problemasGeo(sana)).toEqual([]);
  });
  it("el firewall que le da 403 al buscador de ChatGPT es grave aunque robots.txt lo deje", () => {
    const p = problemasGeo({ ...sana, bots: [{ bot: "OAI-SearchBot", motor: "ChatGPT", robots: true, status: 403 }] });
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ gravedad: "alta", que: "ChatGPT no puede leer la web" });
  });
  it("sin schema de negocio, poco texto, sin preguntas ni llms.txt, en ese orden de peso", () => {
    const p = problemasGeo({ ...sana, schema: ["WebPage", "BreadcrumbList"], palabras: 120, preguntas: 0, llms: false });
    expect(p.map((x) => x.que)).toEqual(["Sin schema de negocio", "Poco texto para citar", "Sin preguntas frecuentes", "Sin llms.txt"]);
  });
});
