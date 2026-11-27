"""Cuánto acierta el sistema al leer los reels de la competencia (26/11).

El ángulo y el tipo de cada reel los pone un modelo leyendo SOLO el copy (contenido-angulos.ts, video-tipos.ts).
Acá se mira una muestra de verdad (cuadros + lo que se dice) y se compara. Retomable.

    python -I acierto.py muestra       → muestra.jsonl: 55 reels al azar + 35 destacados (≥ 2× lo normal de su cuenta)
    python -I acierto.py medir         → baja cada reel sin login, lo mide con medir.py y BORRA el video → fichas.jsonl + hojas/
    python -I acierto.py lotes [n=20]  → lotes/ para los jueces, SIN las etiquetas del sistema: video-NN.json (hoja, lo que
                                         se dice, copy), copy.json (solo los 400 caracteres que lee el sistema),
                                         segundo.json (20 repetidos: cuánto coinciden dos jueces) y guia.md
    python -I acierto.py comparar      → sistema contra jueces (jueces/video-*.json, copy.json, segundo.json) + comparacion.csv
    python -I acierto.py comparar --ahora → lo mismo con las etiquetas que tiene hoy la base (para medir un arreglo)

Carpeta: ESTUDIO/acierto. Reglas de lmtm-redes: solo público, sin login, a ritmo de persona, se corta al primer freno.
"""
from __future__ import annotations

import csv
import hashlib
import json
import math
import os
import random
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from collections import Counter
from pathlib import Path

AQUI = Path(__file__).parent
CARPETA = Path(os.environ.get("ESTUDIO", Path.home() / "Documents" / "estudio-video")) / "acierto"
KIT_PY = os.environ.get("KIT_PY", r"C:\LMTM\video-kit\venv\Scripts\python.exe")
ANGULOS_TS = AQUI.parent / "server" / "src" / "services" / "angulos-creativos.ts"
SEMILLA = "acierto-2611"  # cambiarla saca otra muestra
FRENO = re.compile(r"rate.?limit|login required|\b429\b|sign in", re.I)

MUESTRA_SQL = f"""
with base as (
  select id::text id, usuario, permalink, angulo, tipo_video, left(texto, 1500) texto, publicado_at::date::text fecha, me_gusta,
         coalesce(me_gusta, 0) + coalesce(comentarios, 0) * 3 inter
  from competencia_posts
  where formato = 'reel' and publicado_at between now() - interval '180 days' and now() - interval '3 days'
), normal as (
  select usuario, percentile_cont(0.5) within group (order by inter) mediana, count(*) n
  from base where me_gusta is not null group by usuario
), x as (
  select b.*, md5(b.id || '{SEMILLA}') azar,
         case when n.n >= 5 and n.mediana >= 5 and b.me_gusta is not null then round((b.inter / n.mediana)::numeric, 2) end indice
  from base b left join normal n using (usuario)
  where b.angulo is not null and b.angulo <> 'sin-texto' and b.permalink like '%instagram.com/%'
), a as (select * from x order by azar limit 55),
d as (select * from x where indice >= 2 and id not in (select id from a) order by azar limit 35)
select id, usuario, permalink, angulo, tipo_video, texto, fecha, indice, 'azar' estrato from a
union all
select id, usuario, permalink, angulo, tipo_video, texto, fecha, indice, 'destacado' estrato from d
"""
TIPOS_SQL = "select slug, descripcion from video_tipos where activo is not false and alcance = 'todos' order by slug"


def sql(q: str) -> list[dict]:
    """Solo lectura, por la misma ruta que lmtmSql; la clave es la del conector (no se copia a ningún lado)."""
    cfg = json.loads((Path.home() / ".claude.json").read_text(encoding="utf-8"))["mcpServers"]["lmtm"]
    req = urllib.request.Request(cfg["url"].removesuffix("/mcp") + "/api/lectura/sql", json.dumps({"sql": q}).encode(),
                                 {"content-type": "application/json", **cfg["headers"]})
    return json.load(urllib.request.urlopen(req, timeout=60))["filas"]


def leer(nombre: str) -> list[dict]:
    p = CARPETA / nombre
    return [json.loads(l) for l in p.read_text(encoding="utf-8").splitlines() if l.strip()] if p.exists() else []


def escribir(nombre: str, texto: str):
    p = CARPETA / nombre
    p.parent.mkdir(parents=True, exist_ok=True)
    with p.open("w", encoding="utf-8", newline="\n") as f:
        f.write(texto)


def anotar(nombre: str, fila: dict):
    with (CARPETA / nombre).open("a", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(fila, ensure_ascii=False) + "\n")


def muestra():
    filas = sql(MUESTRA_SQL)
    escribir("muestra.jsonl", "".join(json.dumps(f, ensure_ascii=False) + "\n" for f in filas))
    escribir("tipos.json", json.dumps(sql(TIPOS_SQL), ensure_ascii=False))
    print(f"{len(filas)} reels:", dict(Counter(f["estrato"] for f in filas)), "·", len({f['usuario'] for f in filas}), "cuentas")


def medir():
    (CARPETA / "hojas").mkdir(parents=True, exist_ok=True)
    hechas = {f["id"] for f in leer("fichas.jsonl")}
    tmp, frenos = CARPETA / "tmp", 0
    for m in leer("muestra.jsonl"):
        if m["id"] in hechas:
            continue
        shutil.rmtree(tmp, ignore_errors=True)
        tmp.mkdir(parents=True)
        b = subprocess.run(["yt-dlp", "-q", "--no-warnings", "--no-playlist", "-f", "b[height<=720]/b", "-o", str(tmp / f"{m['id']}.%(ext)s"),
                            m["permalink"]], capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=300)
        videos = list(tmp.glob(f"{m['id']}.*"))
        if b.returncode or not videos:
            err = (b.stderr or "").strip()[-300:] or "no bajó"
            if FRENO.search(err):  # no se anota: se reintenta en la próxima corrida
                frenos += 1
                if frenos >= 3:
                    sys.exit(f"Instagram frenó tres veces seguidas: se corta acá. Último: {err}")
            else:
                frenos = 0
                anotar("fichas.jsonl", {"id": m["id"], "error": err})
            print(m["id"], "no bajó:", err[-120:], flush=True)
        else:
            frenos, f = 0, None
            for _ in range(2):  # el whisper del kit a veces se cae al cargar: un reintento
                r = subprocess.run([KIT_PY, "-I", str(AQUI / "medir.py"), str(videos[0]), str(CARPETA / "hojas")],
                                   capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=900)
                try:
                    f = json.loads(r.stdout.strip().splitlines()[-1])
                    break
                except (ValueError, IndexError):
                    f = None
            if f:
                anotar("fichas.jsonl", {"id": m["id"], "duracion": f["forma"]["duracion"], "palabrasPorSegundo": f["forma"]["palabrasPorSegundo"],
                                        "dicho": f["transcripcion"], "hoja": f["hoja"]})
                print(m["id"], f"{f['forma']['duracion']} s, {f['forma']['palabrasPorSegundo']} pal/s", flush=True)
            else:
                print(m["id"], "no se pudo medir (se reintenta en la próxima corrida)", flush=True)
        shutil.rmtree(tmp, ignore_errors=True)  # contenido de terceros: no se guarda
        time.sleep(random.uniform(8, 20))


def angulos() -> list[tuple[str, str, str]]:
    return re.findall(r'\{ id: "([a-z-]+)", nombre: "([^"]+)", como: "([^"]+)"', ANGULOS_TS.read_text(encoding="utf-8"))


def orden(filas: list[dict], sal: str) -> list[dict]:
    return sorted(filas, key=lambda f: hashlib.md5((f["id"] + SEMILLA + sal).encode()).hexdigest())


def lotes(n: int = 20):
    copys = {m["id"]: m["texto"] or "" for m in leer("muestra.jsonl")}
    ok = [f for f in leer("fichas.jsonl") if "error" not in f]
    item = lambda f: {"id": f["id"], "hoja": f["hoja"], "duracion": f["duracion"], "dicho": f["dicho"], "copy": copys[f["id"]]}
    filas = orden(ok, "video")
    for i in range(0, len(filas), n):
        escribir(f"lotes/video-{i // n + 1:02d}.json", json.dumps([item(f) for f in filas[i:i + n]], ensure_ascii=False, indent=1))
    escribir("lotes/segundo.json", json.dumps([item(f) for f in orden(ok, "segundo")[:20]], ensure_ascii=False, indent=1))
    # Lo mismo que lee el sistema: los primeros 400 caracteres, con los espacios aplastados.
    escribir("lotes/copy.json", json.dumps([{"id": f["id"], "copy": "".join(list(re.sub(r"\s+", " ", copys[f["id"]]))[:400])} for f in orden(ok, "copy")],
                                           ensure_ascii=False, indent=1))
    tipos = json.loads((CARPETA / "tipos.json").read_text(encoding="utf-8"))
    escribir("lotes/guia.md", "\n".join([
        "# Guía para etiquetar reels de pymes argentinas",
        "",
        "## ÁNGULO: desde dónde se cuenta, no el tema. Uno principal; hasta dos más si también serían defendibles.",
        *[f"- `{i}` — {nombre}: {como}" for i, nombre, como in angulos()],
        "",
        "Reglas (las mismas del sistema): elegí el más específico. Si muestra la propiedad o el producto con sus datos y",
        "nada más, es `vitrina`. `detras-de-escena` es SOLO cuando se muestra o se recorre cómo se hace algo (el proceso,",
        "el taller por dentro, una persona del equipo mostrando su tarea); el lema «detrás de cada producto hay un equipo»",
        "es `institucional`; un avance de obra es `novedad`; una entrevista o una charla es `experto` u `origen`.",
        "",
        "## TIPO DE VIDEO: cómo está hecho, no el tema.",
        *[f"- `{t['slug']}`: {t['descripcion']}" for t in tipos],
        "- `otro`: ninguno de los anteriores.",
        "",
        "Si encaja en varios: primero el formato (tendencia, testimonio, antes-y-despues, tutorial, evento, promo), después",
        "lo que se muestra (recorrido, producto, detras-de-escena), y habla-a-camara solo si no encaja en otro.",
    ]) + "\n")
    print(f"{len(filas)} reels en {math.ceil(len(filas) / n)} lotes de video, copy.json y segundo.json → {CARPETA / 'lotes'}")


def wilson(k: int, n: int) -> str:
    """k de n con su intervalo de 95 % (Wilson): con muestras chicas el porcentaje solo engaña."""
    if not n:
        return "sin casos"
    p, z = k / n, 1.96
    c, m = (p + z * z / (2 * n)) / (1 + z * z / n), z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / (1 + z * z / n)
    return f"{k}/{n} = {round(100 * p)} % (entre {round(100 * max(c - m, 0))} y {round(100 * min(c + m, 1))} %)"


def jueces(patron: str) -> dict[str, dict]:
    out: dict[str, dict] = {}
    for p in sorted((CARPETA / "jueces").glob(patron)):
        for j in json.loads(p.read_text(encoding="utf-8")):
            out[str(j["id"])] = j
    return out


def comparar():
    sistema = {m["id"]: m for m in leer("muestra.jsonl")}
    if "--ahora" in sys.argv:  # las etiquetas que tiene HOY la base (después de reclasificar), con los mismos jueces
        ids = ",".join(f"'{i}'" for i in sistema if re.fullmatch(r"\d+", i))
        for f in sql(f"select id::text id, angulo, tipo_video from competencia_posts where id::text in ({ids})"):
            sistema[f["id"]].update(angulo=f["angulo"], tipo_video=f["tipo_video"])
    fichas = {f["id"]: f for f in leer("fichas.jsonl")}
    video, copy, segundo = jueces("video-*.json"), jueces("copy.json"), jueces("segundo.json")
    amplio = lambda j, k="angulo": {j[k], *j.get("angulos_tambien", [])}
    print(f"Muestra {len(sistema)} · bajados y medidos {sum('error' not in f for f in fichas.values())} · mirados {len(video)}\n")

    for nombre, ids in [("AL AZAR", [i for i in video if sistema[i]["estrato"] == "azar"]),
                        ("DESTACADOS (≥ 2× su cuenta: los que se citan a los agentes)", [i for i in video if sistema[i]["estrato"] == "destacado"]),
                        ("TODOS", list(video))]:
        n = len(ids)
        print(f"== {nombre} ({n} reels)")
        print("  Sin voz (menos de 0,3 palabras por segundo):", wilson(sum(fichas[i]["palabrasPorSegundo"] < 0.3 for i in ids), n))
        d = Counter(video[i]["copy_describe"] for i in ids)
        print(f"  ¿El copy cuenta de qué trata el video?  sí {wilson(d['si'], n)} · a medias {d['parcial']} · no {d['no']}")
        print("  Ángulo del sistema = el del video:           ", wilson(sum(sistema[i]["angulo"] == video[i]["angulo_video"] for i in ids), n))
        print("  …contando los también defendibles:           ", wilson(sum(sistema[i]["angulo"] in amplio(video[i], "angulo_video") for i in ids), n))
        cl = [i for i in ids if sistema[i]["tipo_video"] not in (None, "otro", "sin-texto")]
        print(f"  Tipo de video: el sistema se anima en {wilson(len(cl), n)}; de esos acierta {wilson(sum(sistema[i]['tipo_video'] == video[i]['tipo'] for i in cl), len(cl))}")
        con = [i for i in ids if i in copy]
        print("  El sistema contra un buen lector del MISMO copy:", wilson(sum(sistema[i]["angulo"] in amplio(copy[i]) for i in con), len(con)))
        print("  Un buen lector del copy contra el video:        ", wilson(sum(bool(amplio(copy[i]) & amplio(video[i], "angulo_video")) for i in con), len(con)), "\n")

    dos = [i for i in segundo if i in video]
    print(f"== DOS JUECES mirando el mismo video ({len(dos)} reels): el techo de cualquier medición")
    print("  Mismo ángulo principal:", wilson(sum(segundo[i]["angulo_video"] == video[i]["angulo_video"] for i in dos), len(dos)))
    print("  Ángulo compatible:     ", wilson(sum(bool(amplio(segundo[i], "angulo_video") & amplio(video[i], "angulo_video")) for i in dos), len(dos)))
    print("  Mismo tipo:            ", wilson(sum(segundo[i]["tipo"] == video[i]["tipo"] for i in dos), len(dos)))
    print("  Misma respuesta sobre el copy:", wilson(sum(segundo[i]["copy_describe"] == video[i]["copy_describe"] for i in dos), len(dos)), "\n")

    print("== Cuando el sistema dice X, ¿el video es X? (contando defendibles; solo ángulos con 5 o más casos)")
    for ang, n in Counter(sistema[i]["angulo"] for i in video).most_common():
        if n >= 5:
            print(f"  {ang:18}", wilson(sum(ang in amplio(video[i], "angulo_video") for i in video if sistema[i]["angulo"] == ang), n))
    print("\n== Lo que el sistema llamó de una forma y el video era otra (sistema → video)")
    for (a, b), n in Counter((sistema[i]["angulo"], video[i]["angulo_video"]) for i in video if sistema[i]["angulo"] not in amplio(video[i], "angulo_video")).most_common(12):
        print(f"  {n:2} × {a} → {b}")

    with (CARPETA / "comparacion.csv").open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.writer(f)
        w.writerow(["link", "cuenta", "estrato", "veces", "angulo sistema", "angulo video", "tambien", "coincide", "tipo sistema", "tipo video",
                    "copy describe", "angulo lector del copy", "de que trata el video", "copy"])
        for i, v in video.items():
            s = sistema[i]
            w.writerow([s["permalink"], s["usuario"], s["estrato"], s["indice"], s["angulo"], v["angulo_video"], " ".join(v.get("angulos_tambien", [])),
                        "si" if s["angulo"] in amplio(v, "angulo_video") else "no", s["tipo_video"], v["tipo"], v["copy_describe"],
                        copy.get(i, {}).get("angulo", ""), v.get("tema_video", ""), re.sub(r"\s+", " ", s["texto"] or "")[:300]])
    print(f"\nUno por uno, con link: {CARPETA / 'comparacion.csv'}")


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    orden_, *resto = sys.argv[1:] or ["comparar"]
    {"muestra": muestra, "medir": medir, "lotes": lambda: lotes(*(int(x) for x in resto)), "comparar": comparar}[orden_]()
