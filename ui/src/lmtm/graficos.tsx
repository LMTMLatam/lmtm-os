// LMTM: gráficos chicos en SVG, sin librería (rediseño 20/11: «todo más visual y menos texto»).
// Reglas de la guía de dataviz: una sola escala por gráfico, marcas finas, el texto en tinta (nunca del color de la
// serie), etiquetas directas, leyenda cuando hay dos series y un tooltip al pasar el mouse. Colores: --l-serie-1/2
// (validados contra el fondo oscuro y el claro) y los de estado (--l-bien / --l-critico) solo para bien/mal.

import { useId, useState, type KeyboardEvent, type PointerEvent } from "react";

const FECHA = new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "short", timeZone: "UTC" });
/** "5 nov". En UTC a propósito: un "AAAA-MM-DD" es medianoche UTC y en hora argentina caería el día anterior. */
export const fechaCorta = (s: string) => FECHA.format(new Date(s.slice(0, 10)));

/** Qué punto se está mirando: con el puntero (mouse o dedo) o con las flechas del teclado. */
function useRecorrido(n: number) {
  const [hover, setHover] = useState<number | null>(null);
  const mover = (e: PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    setHover(Math.max(0, Math.min(n - 1, Math.round(((e.clientX - r.left) / r.width) * (n - 1)))));
  };
  const props = {
    tabIndex: 0,
    onPointerMove: mover,
    onPointerDown: mover,
    onPointerLeave: () => setHover(null),
    onBlur: () => setHover(null),
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === "Escape") return setHover(null);
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      setHover((h) => Math.max(0, Math.min(n - 1, (h ?? n - 1) + (e.key === "ArrowRight" ? 1 : -1))));
    },
  };
  return [hover, props] as const;
}

/** Puro. Lleva un valor de [0, max] a [alto, 0] (y crece hacia arriba). max 0 → todo en la base. */
export function escalaY(valor: number, max: number, alto: number): number {
  return max > 0 ? alto - (Math.max(0, valor) / max) * alto : alto;
}

/** Puro. Un tope «redondo» para el eje: 1, 2, 2,5 o 5 por la potencia de 10 que corresponda. */
export function topeRedondo(max: number): number {
  if (max <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(max));
  return [1, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].map((m) => m * p).find((t) => t >= max)!;
}

/**
 * Línea con área de una sola serie (por día). Pasando el mouse: línea vertical y el valor de ese día.
 * `formato` dice el valor como lo lee una persona.
 */
export function Linea({ puntos, formato, etiqueta, alto = 140 }: { puntos: Array<{ x: string; y: number }>; formato: (n: number) => string; etiqueta: string; alto?: number }) {
  const id = useId();
  const [hover, recorrido] = useRecorrido(puntos.length);
  if (puntos.length < 2) return <p className="text-[13px] text-l-tinta-3">Menos de dos días con datos.</p>;
  const ancho = 600;
  const max = topeRedondo(Math.max(...puntos.map((p) => p.y)));
  const x = (i: number) => (i / (puntos.length - 1)) * ancho;
  const camino = puntos.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${escalaY(p.y, max, alto).toFixed(1)}`).join(" ");
  const actual = hover != null ? puntos[hover] : puntos[puntos.length - 1];
  const fecha = fechaCorta;
  return (
    <figure className="m-0">
      <figcaption className="mb-5 flex items-baseline justify-between gap-2 text-[12px] text-l-tinta-3" aria-live="polite">
        <span>{hover != null ? fecha(actual.x) : "último día"}</span>
        <span className="text-[14px] font-semibold tabular-nums text-l-tinta">{formato(actual.y)}</span>
      </figcaption>
      <div className="relative">
      {[0.5, 1].map((f) => (
        <span key={f} className="pointer-events-none absolute left-0 -translate-y-full pb-0.5 text-[11px] tabular-nums text-l-tinta-3" style={{ top: `${(1 - f) * 100}%` }}>
          {formato(max * f)}
        </span>
      ))}
      <svg
        viewBox={`0 0 ${ancho} ${alto}`}
        preserveAspectRatio="none"
        className="block h-[140px] w-full touch-pan-y overflow-visible"
        role="img"
        aria-label={`${etiqueta}: de ${formato(puntos[0].y)} el ${fecha(puntos[0].x)} a ${formato(puntos[puntos.length - 1].y)} el ${fecha(puntos[puntos.length - 1].x)}. Con las flechas, día por día.`}
        {...recorrido}
      >
        <defs>
          <linearGradient id={`${id}-area`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" stopColor="var(--l-serie-1)" stopOpacity="0.28" />
            <stop offset="100%" stopColor="var(--l-serie-1)" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.5, 1].map((f) => (
          <line key={f} x1="0" x2={ancho} y1={escalaY(max * f, max, alto)} y2={escalaY(max * f, max, alto)} stroke="var(--l-linea-2)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="3 4" />
        ))}
        <path d={`${camino} L${ancho},${alto} L0,${alto} Z`} fill={`url(#${id}-area)`} />
        <path d={camino} fill="none" stroke="var(--l-serie-1)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
        {hover != null && (
          <line x1={x(hover)} x2={x(hover)} y1="0" y2={alto} stroke="var(--l-tinta-3)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
        )}
      </svg>
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-l-tinta-3">
        <span>{fecha(puntos[0].x)}</span>
        <span>{fecha(puntos[puntos.length - 1].x)}</span>
      </div>
    </figure>
  );
}

/** Mini línea para una tarjeta de número (sin ejes). */
export function Chispa({ valores }: { valores: number[] }) {
  if (valores.length < 2) return null;
  const ancho = 120;
  const alto = 32;
  // Del mínimo al máximo, sin eje: desde 0, una serie que va de 900 mil a 1,1 M se veía plana.
  const max = Math.max(...valores);
  const min = Math.min(...valores);
  const y = (v: number) => 2 + (max > min ? 1 - (v - min) / (max - min) : 0.5) * (alto - 4);
  const d = valores.map((v, i) => `${i === 0 ? "M" : "L"}${((i / (valores.length - 1)) * ancho).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return (
    <svg viewBox={`0 0 ${ancho} ${alto}`} preserveAspectRatio="none" className="block h-8 w-full" aria-hidden>
      <path d={d} fill="none" stroke="var(--l-serie-1)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
    </svg>
  );
}

/**
 * Barras horizontales de una serie, con el valor escrito al final. `referencia` dibuja una línea vertical (por ejemplo
 * «1× = lo normal»).
 */
export function BarrasH({ filas, formato, referencia }: { filas: Array<{ etiqueta: string; valor: number; detalle?: string }>; formato: (n: number) => string; referencia?: { valor: number; etiqueta: string } }) {
  const max = Math.max(...filas.map((f) => f.valor), referencia?.valor ?? 0) || 1;
  return (
    <div className="flex flex-col gap-2.5">
      {filas.map((f) => (
        <div key={f.etiqueta} className="grid grid-cols-[minmax(90px,140px)_1fr_auto] items-center gap-3" title={f.detalle ? `${f.etiqueta}: ${formato(f.valor)} · ${f.detalle}` : `${f.etiqueta}: ${formato(f.valor)}`}>
          <span className="min-w-0 text-[13px] text-l-tinta-2">
            <span className="line-clamp-2 break-words">{f.etiqueta}</span>
            {f.detalle && <span className="block text-[11px] text-l-tinta-3">{f.detalle}</span>}
          </span>
          <span className="relative h-3 rounded-full bg-l-linea">
            <span className="absolute inset-y-0 left-0 rounded-full bg-[var(--l-serie-1)]" style={{ width: `${(f.valor / max) * 100}%` }} />
            {referencia && <span className="absolute -inset-y-1 w-px bg-l-tinta-2" style={{ left: `${(referencia.valor / max) * 100}%` }} aria-hidden />}
          </span>
          <span className="text-right text-[13px] font-semibold tabular-nums text-l-tinta">{formato(f.valor)}</span>
        </div>
      ))}
      {referencia && <p className="text-[11px] text-l-tinta-3">La línea marca {referencia.etiqueta}.</p>}
    </div>
  );
}

/** Dos series por grupo (nosotros / competencia), con leyenda y el valor escrito en cada barra. */
export function BarrasPar({ grupos, nombres, formato, tope }: { grupos: Array<{ etiqueta: string; a: number; b: number }>; nombres: [string, string]; formato: (n: number) => string; tope?: number }) {
  // tope: una barra fuera de escala (los sorteos de la competencia dan 124× por los comentarios) no aplasta a las demás; el número se escribe entero.
  const max = Math.min(Math.max(...grupos.flatMap((g) => [g.a, g.b])) || 1, tope ?? Infinity);
  const barra = (v: number, color: string, nombre: string, etiqueta: string) => (
    <div className="grid grid-cols-[1fr_auto] items-center gap-2" title={`${etiqueta} · ${nombre}: ${formato(v)}`}>
      <span className="relative h-2.5 rounded-full bg-l-linea">
        <span className="absolute inset-y-0 left-0 rounded-full" style={{ width: `${Math.min(100, (v / max) * 100)}%`, background: color }} />
      </span>
      <span className="w-12 text-right text-[12px] tabular-nums text-l-tinta">{formato(v)}</span>
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-4 text-[12px] text-l-tinta-2" aria-hidden>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[var(--l-serie-1)]" /> {nombres[0]}</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[var(--l-serie-2)]" /> {nombres[1]}</span>
      </div>
      {grupos.map((g) => (
        <div key={g.etiqueta} role="group" aria-label={`${g.etiqueta}: ${nombres[0]} ${formato(g.a)}, ${nombres[1]} ${formato(g.b)}`}>
          <p className="mb-1 text-[13px] text-l-tinta-2">{g.etiqueta}</p>
          <div className="flex flex-col gap-1">
            {barra(g.a, "var(--l-serie-1)", nombres[0], g.etiqueta)}
            {barra(g.b, "var(--l-serie-2)", nombres[1], g.etiqueta)}
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * Una barra partida en tramos (bien / igual / mal), con cada tramo nombrado abajo: el estado nunca va solo por el color.
 */
export function Proporcion({ tramos }: { tramos: Array<{ etiqueta: string; valor: number; tono: "bien" | "neutro" | "critico"; marca: string }> }) {
  const total = tramos.reduce((s, t) => s + t.valor, 0);
  if (total === 0) return <p className="text-[13px] text-l-tinta-3">Sin datos para comparar.</p>;
  const color = { bien: "var(--l-bien)", neutro: "var(--l-neutro)", critico: "var(--l-critico)" };
  return (
    <div>
      <div className="flex h-4 gap-[2px] overflow-hidden rounded-full" role="img" aria-label={tramos.map((t) => `${t.etiqueta}: ${t.valor}`).join(", ")}>
        {tramos.filter((t) => t.valor > 0).map((t) => (
          <span key={t.etiqueta} style={{ width: `${(t.valor / total) * 100}%`, background: color[t.tono] }} title={`${t.etiqueta}: ${t.valor}`} />
        ))}
      </div>
      <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
        {tramos.map((t) => (
          <li key={t.etiqueta} className="flex items-baseline gap-1.5 text-[13px] text-l-tinta-2">
            <span aria-hidden style={{ color: color[t.tono] }}>{t.marca}</span>
            <span className="text-[18px] font-semibold tabular-nums text-l-tinta">{t.valor}</span> {t.etiqueta}
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Cada cliente como un punto contra una línea de referencia (el ideal del nicho). */
export function PuntosVsReferencia({ puntos, referencia, formato }: { puntos: Array<{ etiqueta: string; valor: number }>; referencia: { valor: number; etiqueta: string }; formato: (n: number) => string }) {
  const max = Math.max(...puntos.map((p) => p.valor), referencia.valor) * 1.1 || 1;
  return (
    <div>
      <div className="relative h-8 rounded-full bg-l-linea/60" role="img" aria-label={`${puntos.length} clientes contra ${referencia.etiqueta} de ${formato(referencia.valor)}`}>
        <span className="absolute -inset-y-1 w-0.5 rounded bg-l-tinta-2" style={{ left: `${(referencia.valor / max) * 100}%` }} title={`${referencia.etiqueta}: ${formato(referencia.valor)}`} />
        {puntos.map((p) => (
          <span
            key={p.etiqueta}
            className={`absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full ring-2 ring-l-sup ${p.valor < referencia.valor ? "bg-[var(--l-serie-2)]" : "bg-[var(--l-serie-1)]"}`}
            style={{ left: `${(p.valor / max) * 100}%` }}
            title={`${p.etiqueta}: ${formato(p.valor)}`}
          />
        ))}
      </div>
      <p className="mt-1.5 text-[11px] text-l-tinta-3">La línea es {referencia.etiqueta} ({formato(referencia.valor)}); cada punto, un cliente.</p>
    </div>
  );
}

/**
 * Antes y después por fila (20/11, «comparativas de lo que era antes y después de pasar por los agentes»): un punto
 * gris para antes, uno de color para después, unidos por una línea; a la derecha el cambio, con flecha y palabra.
 */
export function AntesDespues({
  filas,
  formato,
  menorEsMejor,
  nombres = ["Antes", "Después"],
  umbral = 0.05,
}: {
  filas: Array<{ etiqueta: string; antes: number; despues: number; detalle?: string }>;
  formato: (n: number) => string;
  menorEsMejor?: boolean;
  /** La leyenda: «Antes/Después» de un cambio, o «Semana anterior/Esta semana». */
  nombres?: [string, string];
  /** Desde qué cambio deja de ser «igual» (el mismo corte que use el resto del panel). */
  umbral?: number;
}) {
  const max = Math.max(...filas.flatMap((f) => [f.antes, f.despues])) * 1.05 || 1;
  const pos = (v: number) => `${(v / max) * 100}%`;
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap gap-4 text-[12px] text-l-tinta-2" aria-hidden>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-l-tinta-3" /> {nombres[0]}</span>
        <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-full bg-[var(--l-serie-1)]" /> {nombres[1]}</span>
      </div>
      {filas.map((f) => {
        const cambio = f.antes > 0 ? (f.despues - f.antes) / f.antes : 0;
        const mejor = menorEsMejor ? cambio < -umbral : cambio > umbral;
        const peor = menorEsMejor ? cambio > umbral : cambio < -umbral;
        const [a, b] = [f.antes, f.despues].sort((x, y) => x - y);
        return (
          // En el celular el nombre va en su renglón: al lado, la pista quedaba en ~16 px y los puntos se pisaban.
          <div key={f.etiqueta} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1 sm:grid-cols-[minmax(90px,140px)_1fr_auto]" title={`${f.etiqueta}: ${formato(f.antes)} → ${formato(f.despues)}${f.detalle ? ` · ${f.detalle}` : ""}`}>
            <span className="col-span-2 min-w-0 text-[13px] text-l-tinta-2 sm:col-span-1">
              <span className="block truncate">{f.etiqueta}</span>
              {f.detalle && <span className="block text-[11px] text-l-tinta-3">{f.detalle}</span>}
            </span>
            <span className="relative h-4" role="img" aria-label={`${f.etiqueta}: ${nombres[0].toLowerCase()} ${formato(f.antes)}, ${nombres[1].toLowerCase()} ${formato(f.despues)}`}>
              <span className="absolute inset-x-0 top-1/2 h-px -translate-y-1/2 bg-l-linea" />
              <span className="absolute top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-l-linea-2" style={{ left: pos(a), width: `calc(${pos(b)} - ${pos(a)})` }} />
              <span className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-l-tinta-3 ring-2 ring-l-sup" style={{ left: pos(f.antes) }} />
              <span className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--l-serie-1)] ring-2 ring-l-sup" style={{ left: pos(f.despues) }} />
            </span>
            <span className={`w-24 text-right text-[13px] font-semibold tabular-nums ${mejor ? "text-l-bien-texto" : peor ? "text-l-critico-texto" : "text-l-tinta-2"}`}>
              <span aria-hidden>{cambio < 0 ? "↓" : cambio > 0 ? "↑" : "="}</span> {Math.abs(Math.round(cambio * 100))}% <span className="text-[11px] font-normal">{mejor ? "mejor" : peor ? "peor" : "igual"}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

/**
 * Varias líneas en el mismo eje (misma unidad), con leyenda y una marca vertical opcional («primer cambio»). Pasando el
 * mouse, la semana y el valor de cada serie.
 */
export function Lineas({
  x,
  series,
  formato,
  marca,
  base,
  alto = 150,
}: {
  x: string[];
  series: Array<{ nombre: string; valores: number[] }>;
  formato: (n: number) => string;
  marca?: { x: string; etiqueta: string };
  /** Una línea de referencia horizontal (por ejemplo «100 = antes del primer cambio»). */
  base?: { valor: number; etiqueta: string };
  alto?: number;
}) {
  const [hover, recorrido] = useRecorrido(x.length);
  if (x.length < 2) return <p className="text-[13px] text-l-tinta-3">Menos de dos semanas con datos.</p>;
  const ancho = 600;
  const max = topeRedondo(Math.max(...series.flatMap((s) => s.valores), base?.valor ?? 0));
  const px = (i: number) => (i / (x.length - 1)) * ancho;
  const colores = ["var(--l-serie-1)", "var(--l-serie-2)"];
  const fecha = fechaCorta;
  const iMarca = marca ? x.findIndex((s) => s >= marca.x) : -1;
  const i = hover ?? x.length - 1;
  return (
    <figure className="m-0">
      <figcaption className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[12px] text-l-tinta-2" aria-live="polite">
        <span className="text-l-tinta-3">{hover != null ? `semana del ${fecha(x[i])}` : "última semana"}</span>
        <span className="flex flex-wrap gap-4">
          {series.map((s, k) => (
            <span key={s.nombre} className="inline-flex items-center gap-1.5">
              <span className="h-2.5 w-2.5 rounded-full" style={{ background: colores[k] }} aria-hidden />
              {s.nombre} <span className="font-semibold tabular-nums text-l-tinta">{formato(s.valores[i])}</span>
            </span>
          ))}
        </span>
      </figcaption>
      <div className="relative">
        <span className="pointer-events-none absolute left-0 top-0 -translate-y-full pb-0.5 text-[11px] tabular-nums text-l-tinta-3">{formato(max)}</span>
        {base && (
          <span className="pointer-events-none absolute left-0 -translate-y-full pb-0.5 text-[11px] text-l-tinta-2" style={{ top: `${(escalaY(base.valor, max, alto) / alto) * 100}%` }}>
            {base.etiqueta}
          </span>
        )}
        <svg
          viewBox={`0 0 ${ancho} ${alto}`}
          preserveAspectRatio="none"
          className="block w-full touch-pan-y overflow-visible"
          style={{ height: alto }}
          role="img"
          aria-label={`${series.map((s) => `${s.nombre}: de ${formato(s.valores[0])} a ${formato(s.valores[s.valores.length - 1])}`).join("; ")}. Con las flechas, semana por semana.`}
          {...recorrido}
        >
          <line x1="0" x2={ancho} y1={escalaY(max, max, alto)} y2={escalaY(max, max, alto)} stroke="var(--l-linea-2)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="3 4" />
          {base && <line x1="0" x2={ancho} y1={escalaY(base.valor, max, alto)} y2={escalaY(base.valor, max, alto)} stroke="var(--l-tinta-3)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="4 3" />}
          {iMarca > 0 && <line x1={px(iMarca)} x2={px(iMarca)} y1="0" y2={alto} stroke="var(--l-tinta-3)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="2 3" />}
          {series.map((s, k) => (
            <path
              key={s.nombre}
              d={s.valores.map((v, j) => `${j === 0 ? "M" : "L"}${px(j).toFixed(1)},${escalaY(v, max, alto).toFixed(1)}`).join(" ")}
              fill="none"
              stroke={colores[k]}
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
              strokeLinejoin="round"
            />
          ))}
          {hover != null && <line x1={px(hover)} x2={px(hover)} y1="0" y2={alto} stroke="var(--l-tinta-3)" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
        </svg>
        {iMarca > 0 && marca && (
          // Cerca del borde derecho la etiqueta va a la izquierda de la línea, para no salirse del panel.
          <span
            className={`pointer-events-none absolute top-0 whitespace-nowrap text-[11px] text-l-tinta-2 ${iMarca / (x.length - 1) > 0.6 ? "-translate-x-full pr-1.5" : "pl-1.5"}`}
            style={{ left: `${(iMarca / (x.length - 1)) * 100}%` }}
          >
            {marca.etiqueta}
          </span>
        )}
      </div>
      <div className="mt-1 flex justify-between text-[11px] text-l-tinta-3">
        <span>{fecha(x[0])}</span>
        <span>{fecha(x[x.length - 1])}</span>
      </div>
    </figure>
  );
}
