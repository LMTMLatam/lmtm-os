#!/bin/sh
# LMTM-OS startup wrapper.
#
# Strategy: run the REAL server bound to $PORT so it serves real traffic
# when healthy. Only if the server dies do we bring up a fallback proxy on
# $PORT — it keeps the Render deploy alive and exposes /api/crash-log so we
# can read exactly why the server crashed, instead of losing the trace.
#
# When the server is healthy the proxy never starts, so there is no port
# collision and the app is fully reachable. This file is the final
# production entrypoint, not a debug-only scaffold.

set -u
echo "=== LMTM-OS wrapper $(date -u) ==="
echo "PORT=${PORT:-3100} NODE_ENV=${NODE_ENV:-?}"

# ── Servicio de render (misma imagen, otro servicio de Railway) ───────────────
# Con LMTM_RENDER_WORKER=1 este contenedor solo renderiza videos de HyperFrames:
# ni servidor, ni agentes, ni WhatsApp (ver /app/render-worker.mjs).
if [ "${LMTM_RENDER_WORKER:-}" = "1" ]; then
  echo "[wrapper] modo servicio de render"
  exec /opt/node22/bin/node /app/render-worker.mjs
fi

# ── CRM VPS SSH key ──────────────────────────────────────────────────────────
# The CRM Engineer agent (Esteban) operates the OWN LMTM CRM (FastAPI+React on
# VPS 82.29.56.162:2222). If CRM_SSH_KEY is provided, materialize it so the
# agent's Bash can `ssh -i /app/.ssh/crm_claude -p 2222 root@82.29.56.162`.
if [ -n "${CRM_SSH_KEY:-}" ]; then
  mkdir -p /app/.ssh && chmod 700 /app/.ssh
  printf '%s\n' "$CRM_SSH_KEY" > /app/.ssh/crm_claude
  chmod 600 /app/.ssh/crm_claude
  # Accept the host key on first use (avoids interactive prompt).
  ssh-keyscan -p 2222 82.29.56.162 >> /app/.ssh/known_hosts 2>/dev/null || true
  echo "[wrapper] CRM SSH key materialized at /app/.ssh/crm_claude"
else
  echo "[wrapper] CRM_SSH_KEY not set — CRM agent VPS access disabled"
fi

# ── Lo que el usuario de los agentes (node) no puede leer (05/11) ─────────────
# Los agentes corren como node. Esto es solo del servidor: los respaldos de la
# base entera, las sesiones de Higgsfield y WhatsApp, y los logs. Va antes de
# arrancar cualquier servicio, así nada se crea legible para otros.
if [ -d /data ]; then
  for d in /data/backups /data/higgsfield /data/run-logs; do mkdir -p "$d" && chmod 700 "$d"; done
  # Logs de corrida (08/11): se archivan comprimidos acá al terminar; el disco del
  # contenedor se borra en cada deploy. Retención y piso de espacio en run-log-store.ts.
  export RUN_LOG_ARCHIVE_PATH="${RUN_LOG_ARCHIVE_PATH:-/data/run-logs}"
fi
# ── Tailscale hacia el NAS de LMTM (09/11) ─────────────────────────────────────
# Modo userspace (Railway no da TUN). El estado queda en el volumen, así TS_AUTHKEY
# solo se usa la primera vez. El socket es solo de root: los agentes (node) no pueden
# manejar tailscale. El servidor llega al NAS por el proxy 127.0.0.1:1055 (nas.ts).
if [ -n "${TS_AUTHKEY:-}" ] || [ -f /data/tailscale/tailscaled.state ]; then
  mkdir -p /data/tailscale /run/tailscale && chmod 700 /data/tailscale /run/tailscale
  tailscaled --tun=userspace-networking --state=/data/tailscale/tailscaled.state \
    --socket=/run/tailscale/tailscaled.sock --outbound-http-proxy-listen=127.0.0.1:1055 \
    > /tmp/tailscaled.log 2>&1 &
  sleep 2
  tailscale --socket=/run/tailscale/tailscaled.sock up ${TS_AUTHKEY:+--auth-key="$TS_AUTHKEY"} \
    --hostname=lmtm-os --advertise-tags=tag:agentes --accept-dns=false --timeout=30s \
    && echo "[wrapper] tailscale arriba: $(tailscale --socket=/run/tailscale/tailscaled.sock ip -4)" \
    || echo "[wrapper] tailscale NO levantó (ver /tmp/tailscaled.log)"
  chmod 600 /tmp/tailscaled.log
fi

# Los logs en curso tienen la salida de todos los agentes: no los lee otro agente.
RL="${PAPERCLIP_HOME:-/paperclip}/instances/${PAPERCLIP_INSTANCE_ID:-lmtm}/data/run-logs"
mkdir -p "$RL" && chmod 700 "$RL"
mkdir -p /app/data && chmod 700 /app/data
# 08/11: con tareas trabadas por credenciales, los agentes leían el código del
# servidor y de los plugins buscando cómo «destrabar». Los corre root; los agentes
# (node) solo necesitan /app/packages, /app/node_modules y /app/video-skills.
for d in /app/server /app/.paperclip /app/.ssh; do [ -d "$d" ] && chmod 700 "$d"; done
L="${PAPERCLIP_HOME:-/paperclip}/instances/${PAPERCLIP_INSTANCE_ID:-lmtm}/logs"
mkdir -p "$L" && chmod 700 "$L"
# Ningún volcado de la base suelto en /tmp ni copias legibles por los agentes (01/12).
rm -f /tmp/*.sql /tmp/*.sql.gz /tmp/*.dump
for d in /data/backups "${PAPERCLIP_HOME:-/paperclip}/instances/${PAPERCLIP_INSTANCE_ID:-lmtm}/data/backups"; do
  [ -d "$d" ] && chmod 700 "$d"
done
for f in /tmp/server.log /tmp/wa-gateway.log /tmp/litellm.log /tmp/pg-backup.log; do
  touch "$f" && chmod 600 "$f"
done

# NOTE: do NOT add a `require.resolve()` module preflight here. The server
# loads its deps via ESM `import`, which resolves them through pnpm's
# server/node_modules + .pnpm store correctly. A CommonJS `require.resolve`
# from /app gives FALSE "module not found" errors for express/drizzle-orm/
# etc. — that false signal sent a previous debugging session down a multi-
# hour Docker/symlink rabbit hole when the real crash was a config error.
# The /api/crash-log below is the source of truth: read the actual stack.

# ── WhatsApp gateway (lean Baileys) on $OPENWA_URL port (default 8080) ────────
# Independent of the main server: if it crashes we restart it without touching
# the server. The server reaches it via OPENWA_URL=http://localhost:8080.
if [ -f /app/wa-gateway/server.mjs ]; then
  (
    while true; do
      echo "[wa-gateway] starting at $(date -u)"
      node /app/wa-gateway/server.mjs >> /tmp/wa-gateway.log 2>&1
      echo "[wa-gateway] exited rc=$? at $(date -u); restart in 10s" >> /tmp/wa-gateway.log
      sleep 10
    done
  ) &
  echo "[wrapper] wa-gateway supervisor started"
else
  echo "[wrapper] no wa-gateway present — skipping"
fi

# ── LiteLLM router sidecar (NVIDIA primary + MiniMax fallback) on :4000 ───────
# Only pilot agents point ANTHROPIC_BASE_URL at http://127.0.0.1:4000; the rest
# hit MiniMax directly, so if this sidecar is down only the pilot agents are
# affected (never the main server). Gated on config + the required secrets.
if [ -f /app/litellm-config.yaml ] && [ -x /opt/litellm/bin/litellm ] \
   && [ -n "${NVIDIA_API_KEY:-}${OPENAI_API_KEY:-}" ] && [ -n "${LITELLM_MASTER_KEY:-}" ] \
   && [ -n "${MINIMAX_API_KEY:-}" ]; then
  (
    while true; do
      echo "[litellm] starting at $(date -u)"
      env -u DATABASE_URL -u DIRECT_URL -u STORE_MODEL_IN_DB \
        /opt/litellm/bin/litellm --config /app/litellm-config.yaml --host 127.0.0.1 --port 4000 2>&1 | sed 's/^/[litellm] /'
      echo "[litellm] exited rc=$? at $(date -u); restart in 10s" >> /tmp/litellm.log
      sleep 10
    done
  ) &
  echo "[wrapper] litellm router supervisor started on 127.0.0.1:4000"
else
  echo "[wrapper] litellm router disabled (missing config/binary/NVIDIA_API_KEY u OPENAI_API_KEY/LITELLM_MASTER_KEY/MINIMAX_API_KEY)"
fi

# ── Hermes Agent config (~/.hermes): provider MiniMax + MCP de Paperclip ─────
# The hermes_local adapter spawns `hermes chat` per run; hermes reads its model,
# provider credentials and MCP servers from ~/.hermes. The paperclip MCP child
# inherits the PAPERCLIP_* env the adapter sets on the hermes process.
if command -v hermes >/dev/null 2>&1 && [ -n "${MINIMAX_API_KEY:-}" ]; then
  # Persist Hermes's self-learned skills/memory/sessions across deploys: the
  # container FS is ephemeral but the Railway volume at /data survives. The
  # whole point of Hermes is that it improves with time — don't wipe that.
  if [ -d /data ]; then
    mkdir -p /data/hermes
    if [ ! -L "${HOME:-/root}/.hermes" ]; then
      rm -rf "${HOME:-/root}/.hermes" 2>/dev/null || true
      ln -sfn /data/hermes "${HOME:-/root}/.hermes"
    fi
  fi
  mkdir -p "${HOME:-/root}/.hermes"
  printf 'MINIMAX_API_KEY=%s\n' "$MINIMAX_API_KEY" > "${HOME:-/root}/.hermes/.env"
  chmod 600 "${HOME:-/root}/.hermes/.env"
  cat > "${HOME:-/root}/.hermes/config.yaml" <<'HERMESCFG'
model:
  default: MiniMax-M3
  provider: minimax
mcp_servers:
  paperclip:
    command: "node"
    args: ["--conditions=production", "/app/packages/mcp-server/dist/stdio.js"]
HERMESCFG
  echo "[wrapper] hermes agent config materialized (provider=minimax + paperclip MCP)"
else
  echo "[wrapper] hermes agent config skipped (no hermes binary or MINIMAX_API_KEY)"
fi

# ── vtool (skill video-local del Productor de contenido) ──────────────────────
# El modelo de whisper que usa `hyperframes transcribe` (small, ~470 MB) se baja la
# primera vez que se transcribe: en el volumen /data no se vuelve a bajar en cada
# deploy. El autotest queda en el log de cada arranque.
if [ -d /data ]; then
  mkdir -p /data/whisper-models
  # Los agentes corren con el usuario node (05/11): el modelo lo baja y lo lee él.
  chown node:node /data/whisper-models 2>/dev/null || true
  for H in "${HOME:-/root}" /home/node; do
    W="$H/.cache/hyperframes/whisper"
    mkdir -p "$W"
    if [ ! -L "$W/models" ]; then
      rm -rf "$W/models"
      ln -sfn /data/whisper-models "$W/models"
    fi
  done
  chown -R node:node /home/node/.cache 2>/dev/null || true
fi
if command -v vtool >/dev/null 2>&1; then
  echo "[wrapper] vtool: $(vtool autotest 2>&1 | tail -1)"
fi
# 30/11: los proyectos de video guardados no llevan crudos (vaAlProyecto en video-agente.ts); borra los que quedaron de antes.
[ -d /data/videos/proyectos ] && find /data/videos/proyectos -path '*/fuente/*' -type f ! -name '.*.json' -delete 2>/dev/null

# ── Daily Postgres self-backup to the /data volume ────────────────────────────
# Railway's raw postgres image has no managed backups. Dump daily (compressed,
# custom format) and keep the last 7. Survives redeploys on the volume; a real
# restore is `pg_restore -d $DATABASE_URL /data/backups/<file>`.
if command -v pg_dump >/dev/null 2>&1 && [ -n "${DATABASE_URL:-}" ] && [ -d /data ]; then
  mkdir -p /data/backups
  (
    sleep 300  # let the boot settle before the first dump
    while true; do
      # Uno por día, no uno por arranque (30/11): cada deploy hacía un dump a los 5 minutos y, con 4 o 5 deploys
      # en un día, las 7 copias cubrían 2 días en vez de 7. Se mira cada hora si el último ya tiene 23 h.
      if [ -z "$(find /data/backups -name 'db-*.dump' -mmin -1380 2>/dev/null | head -1)" ]; then
        TS=$(date -u +%Y%m%d-%H%M)
        if pg_dump "$DATABASE_URL" -Fc -Z 6 -f "/data/backups/db-$TS.dump" 2>>/tmp/pg-backup.log; then
          echo "[pg-backup] OK db-$TS.dump ($(du -h "/data/backups/db-$TS.dump" | cut -f1))"
          ls -1t /data/backups/db-*.dump 2>/dev/null | tail -n +8 | xargs -r rm -f
        else
          # Un dump cortado no cuenta como respaldo del día ni ocupa lugar.
          rm -f "/data/backups/db-$TS.dump"
          echo "[pg-backup] FAILED at $TS (see /tmp/pg-backup.log)"
        fi
      fi
      sleep 3600
    done
  ) &
  echo "[wrapper] pg-backup daily loop started (retención 7, /data/backups)"
else
  echo "[wrapper] pg-backup disabled (no pg_dump/DATABASE_URL//data)"
fi

# ── Fallback proxy: only started if the real server exits. ──
start_proxy() {
  node -e "
const http = require('http');
const fs = require('fs');
const PORT = parseInt(process.env.PORT || '3100', 10);
http.createServer(function (req, res) {
  var u = req.url || '';
  if (u.indexOf('/api/crash-log') === 0 || u.indexOf('/api/diagnostics') === 0) {
    var out = { ok: false, server: 'down', log: '' };
    try { out.log = fs.readFileSync('/tmp/server.log', 'utf8'); } catch (e) {}
    out.ok = !!out.log;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
    return;
  }
  // Health check still answers 200 so Render keeps the container alive
  // long enough for an operator to read /api/crash-log.
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ status: 'fallback-proxy', server: 'down', ts: Date.now() }));
}).listen(PORT, function () { console.log('[proxy] fallback listening on ' + PORT); });
" &
  echo "[wrapper] fallback proxy started (server is down — see /api/crash-log)"
}

# ── Start the real server bound to $PORT (nothing else holds it yet, so
#    detectPort returns $PORT and the app is reachable). Output goes to
#    /tmp/server.log; we stream that file to Render's container logs with
#    `tail -F` so operators see live output, and /api/crash-log can read it. ──
echo "[wrapper] starting real server at $(date -u)"
: > /tmp/server.log
node --conditions=production server/dist/index.js > /tmp/server.log 2>&1 &
SRV_PID=$!
echo "[wrapper] server PID=$SRV_PID"

# Mirror the server log to container stdout (background follower).
tail -n +1 -F /tmp/server.log 2>/dev/null &

PROXY_STARTED=0
TICK=0
while true; do
  if kill -0 "$SRV_PID" 2>/dev/null; then
    TICK=$((TICK + 1))
    if [ $((TICK % 12)) -eq 0 ]; then
      echo "[wrapper] $(date -u) server pid=$SRV_PID alive"
    fi
  else
    echo "[wrapper] $(date -u) real server EXITED"
    if [ "$PROXY_STARTED" -eq 0 ]; then
      start_proxy
      PROXY_STARTED=1
    fi
  fi
  sleep 5
done
