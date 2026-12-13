#!/usr/bin/env bash
# Detached Linux counterpart of Restart-DevRelayGui.ps1.
# Hands restart off outside DevRelay's process tree and systemd cgroup (via
# `systemd-run --user` when available, falling back to `setsid`), stops this
# checkout's GUI/controller cleanly, and starts it again.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: restart-devrelay-gui.sh [options]

Options:
  --delay-ms <ms>      Delay before stopping the running GUI (250-10000, default: 1500)
  --timeout <seconds>  Timeout waiting for stop and startup (5-120, default: 30)
  --port <port>        Local GUI HTTP port for readiness check (1-65535, default: 7318)
  --service <unit>     Restart via the given systemd user service unit
  --no-service         Disable systemd user service detection and use DevRelay.sh
  --log <path>         Log file for detached worker (default: internal/.devrelay/restart-gui.log)
  --dry-run            Print discovered configuration as JSON without restarting
  -h, --help           Show this help message
EOF
}

is_uint() {
  [[ "${1:-}" =~ ^[0-9]+$ ]]
}

DELAY_MS=1500
TIMEOUT_SECONDS=30
GUI_PORT=7318
SERVICE_UNIT=""
NO_SERVICE=0
LOG_FILE=""
DRY_RUN=0
ORIGINAL_ARGS=("$@")

while [[ $# -gt 0 ]]; do
  case "$1" in
    --delay-ms)
      [[ $# -ge 2 ]] || { echo "Missing value for --delay-ms" >&2; exit 2; }
      DELAY_MS="$2"
      shift 2
      ;;
    --timeout)
      [[ $# -ge 2 ]] || { echo "Missing value for --timeout" >&2; exit 2; }
      TIMEOUT_SECONDS="$2"
      shift 2
      ;;
    --port)
      [[ $# -ge 2 ]] || { echo "Missing value for --port" >&2; exit 2; }
      GUI_PORT="$2"
      shift 2
      ;;
    --service)
      [[ $# -ge 2 ]] || { echo "Missing value for --service" >&2; exit 2; }
      SERVICE_UNIT="$2"
      shift 2
      ;;
    --no-service)
      NO_SERVICE=1
      shift
      ;;
    --log)
      [[ $# -ge 2 ]] || { echo "Missing value for --log" >&2; exit 2; }
      LOG_FILE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if ! is_uint "$DELAY_MS" || (( DELAY_MS < 250 || DELAY_MS > 10000 )); then
  echo "--delay-ms must be an integer between 250 and 10000" >&2
  exit 2
fi
if ! is_uint "$TIMEOUT_SECONDS" || (( TIMEOUT_SECONDS < 5 || TIMEOUT_SECONDS > 120 )); then
  echo "--timeout must be an integer between 5 and 120" >&2
  exit 2
fi
if ! is_uint "$GUI_PORT" || (( GUI_PORT < 1 || GUI_PORT > 65535 )); then
  echo "--port must be an integer between 1 and 65535" >&2
  exit 2
fi

SCRIPT_PATH="$(readlink -f "$0")"
SCRIPT_DIR="$(dirname "$SCRIPT_PATH")"
INTERNAL_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PROJECT_ROOT="$(cd "$INTERNAL_ROOT/.." && pwd)"
DEVRELAY_SH="$PROJECT_ROOT/DevRelay.sh"
GUI_SCRIPT="$INTERNAL_ROOT/gui/devrelay-gui.mjs"
HOST_SCRIPT="$INTERNAL_ROOT/gui/electron-host.cjs"
STATE_DIR="$INTERNAL_ROOT/.devrelay"

if [[ -z "$LOG_FILE" ]]; then
  LOG_FILE="$STATE_DIR/restart-gui.log"
fi

if [[ ! -f "$GUI_SCRIPT" ]]; then
  echo "GUI script not found: $GUI_SCRIPT" >&2
  exit 1
fi

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [[ -z "$NODE_BIN" ]]; then
  echo "Node.js 20 or newer is required." >&2
  exit 1
fi

# Preserve or reconstruct user session environment for systemd --user and Electron.
if [[ -z "${XDG_RUNTIME_DIR:-}" ]]; then
  candidate_runtime="/run/user/$(id -u)"
  if [[ -d "$candidate_runtime" ]]; then
    export XDG_RUNTIME_DIR="$candidate_runtime"
  fi
fi
if [[ -z "${DBUS_SESSION_BUS_ADDRESS:-}" && -n "${XDG_RUNTIME_DIR:-}" && -S "$XDG_RUNTIME_DIR/bus" ]]; then
  export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
fi
if [[ -z "${DISPLAY:-}" && -z "${WAYLAND_DISPLAY:-}" ]]; then
  export DISPLAY=":0"
fi
if [[ -z "${XAUTHORITY:-}" && -n "${HOME:-}" && -f "$HOME/.Xauthority" ]]; then
  export XAUTHORITY="$HOME/.Xauthority"
fi

# Find processes belonging to this exact checkout by inspecting /proc/*/cmdline and cwd.
find_matching_pids() {
  local needle="$1"
  local self_pid="$$"
  local pid cmdline proc_cwd
  for proc_dir in /proc/[0-9]*; do
    pid="${proc_dir#/proc/}"
    [[ "$pid" == "$self_pid" ]] && continue
    [[ -r "$proc_dir/cmdline" ]] || continue
    cmdline="$(tr '\0' ' ' < "$proc_dir/cmdline" 2>/dev/null || true)"
    [[ -n "$cmdline" && "$cmdline" == *"$needle"* ]] || continue
    if [[ "$cmdline" == *"$INTERNAL_ROOT"* ]]; then
      printf '%s\n' "$pid"
      continue
    fi
    proc_cwd="$(readlink -f "$proc_dir/cwd" 2>/dev/null || true)"
    if [[ "$proc_cwd" == "$INTERNAL_ROOT" || "$proc_cwd" == "$PROJECT_ROOT" ]]; then
      printf '%s\n' "$pid"
    fi
  done
}

find_controller_pid() {
  find_matching_pids "devrelay-gui.mjs" | head -n 1 || true
}

systemd_user_available() {
  command -v systemctl >/dev/null 2>&1 || return 1
  systemctl --user show-environment >/dev/null 2>&1
}

systemd_run_available() {
  command -v systemd-run >/dev/null 2>&1 || return 1
  systemd_user_available
}

detect_service_unit_for_pid() {
  local pid="$1"
  [[ -n "$pid" && -r "/proc/$pid/cgroup" ]] || return 0
  systemd_user_available || return 0

  local unit
  unit="$(sed -n 's|.*/\([^/]*\.service\)$|\1|p' "/proc/$pid/cgroup" | head -n 1 || true)"
  if [[ -n "$unit" ]] && systemctl --user cat "$unit" >/dev/null 2>&1; then
    printf '%s\n' "$unit"
  fi
}

CONTROLLER_PID="$(find_controller_pid)"

if [[ "$NO_SERVICE" -eq 1 ]]; then
  SERVICE_UNIT=""
elif [[ -z "$SERVICE_UNIT" && -n "$CONTROLLER_PID" ]]; then
  SERVICE_UNIT="$(detect_service_unit_for_pid "$CONTROLLER_PID")"
fi

if [[ -n "$SERVICE_UNIT" ]]; then
  if ! systemd_user_available; then
    echo "systemd user session is not available for --service $SERVICE_UNIT" >&2
    exit 1
  fi
fi

if systemd_run_available; then
  HANDOFF_METHOD="systemd-run"
else
  HANDOFF_METHOD="setsid"
fi

if [[ -x "$DEVRELAY_SH" ]]; then
  LAUNCHER_PATH="$DEVRELAY_SH"
else
  LAUNCHER_PATH="$GUI_SCRIPT"
fi

emit_json() {
  "$NODE_BIN" -e '
    const [ok, projectRoot, internalRoot, controllerPid, serviceUnit, handoffMethod, guiPort, launcher, logFile, runnerUnit, helperPid] = process.argv.slice(1);
    const out = {
      ok: ok === "true",
      projectRoot,
      internalRoot,
      controllerPid: controllerPid ? Number(controllerPid) : null,
      serviceUnit: serviceUnit || null,
      handoffMethod,
      guiPort: Number(guiPort),
      launcher,
      logFile
    };
    if (runnerUnit) out.runnerUnit = runnerUnit;
    if (helperPid) out.helperPid = Number(helperPid);
    process.stdout.write(JSON.stringify(out) + "\n");
  ' "$@"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  emit_json "true" "$PROJECT_ROOT" "$INTERNAL_ROOT" "$CONTROLLER_PID" "$SERVICE_UNIT" "$HANDOFF_METHOD" "$GUI_PORT" "$LAUNCHER_PATH" "$LOG_FILE" "" ""
  exit 0
fi

# Schedule detached handoff when invoked directly.
if [[ "${DEVRELAY_RESTART_DETACHED:-}" != "1" ]]; then
  mkdir -p "$(dirname "$LOG_FILE")"

  worker_args=(
    --delay-ms "$DELAY_MS"
    --timeout "$TIMEOUT_SECONDS"
    --port "$GUI_PORT"
    --log "$LOG_FILE"
  )
  if [[ -n "$SERVICE_UNIT" ]]; then
    worker_args+=(--service "$SERVICE_UNIT")
  elif [[ "$NO_SERVICE" -eq 1 ]]; then
    worker_args+=(--no-service)
  fi

  if [[ "$HANDOFF_METHOD" == "systemd-run" ]]; then
    RUNNER_UNIT="devrelay-restart-$(date +%s)-$$"
    env_args=(
      --setenv=DEVRELAY_RESTART_DETACHED=1
      --setenv="NODE_BIN=$NODE_BIN"
    )
    [[ -n "${DISPLAY:-}" ]] && env_args+=(--setenv="DISPLAY=$DISPLAY")
    [[ -n "${WAYLAND_DISPLAY:-}" ]] && env_args+=(--setenv="WAYLAND_DISPLAY=$WAYLAND_DISPLAY")
    [[ -n "${XAUTHORITY:-}" ]] && env_args+=(--setenv="XAUTHORITY=$XAUTHORITY")
    [[ -n "${XDG_RUNTIME_DIR:-}" ]] && env_args+=(--setenv="XDG_RUNTIME_DIR=$XDG_RUNTIME_DIR")
    [[ -n "${DBUS_SESSION_BUS_ADDRESS:-}" ]] && env_args+=(--setenv="DBUS_SESSION_BUS_ADDRESS=$DBUS_SESSION_BUS_ADDRESS")
    [[ -n "${PATH:-}" ]] && env_args+=(--setenv="PATH=$PATH")

    systemd-run --user \
      --unit="$RUNNER_UNIT" \
      --description="DevRelay detached GUI restart" \
      --collect \
      --no-block \
      "${env_args[@]}" \
      /usr/bin/env bash "$SCRIPT_PATH" "${worker_args[@]}" >/dev/null 2>&1

    emit_json "true" "$PROJECT_ROOT" "$INTERNAL_ROOT" "$CONTROLLER_PID" "$SERVICE_UNIT" "$HANDOFF_METHOD" "$GUI_PORT" "$LAUNCHER_PATH" "$LOG_FILE" "$RUNNER_UNIT" ""
    exit 0
  else
    DEVRELAY_RESTART_DETACHED=1 NODE_BIN="$NODE_BIN" \
      setsid nohup /usr/bin/env bash "$SCRIPT_PATH" "${worker_args[@]}" </dev/null >/dev/null 2>&1 &
    helper_pid="$!"
    emit_json "true" "$PROJECT_ROOT" "$INTERNAL_ROOT" "$CONTROLLER_PID" "$SERVICE_UNIT" "$HANDOFF_METHOD" "$GUI_PORT" "$LAUNCHER_PATH" "$LOG_FILE" "" "$helper_pid"
    exit 0
  fi
fi

# --- Detached worker body ---
mkdir -p "$(dirname "$LOG_FILE")"
exec >"$LOG_FILE" 2>&1 </dev/null

log() {
  printf '[%s] %s\n' "$(date -Is)" "$*"
}

sleep_ms() {
  "$NODE_BIN" -e "setTimeout(() => {}, Number(process.argv[1]))" "$1"
}

check_gui_port() {
  "$NODE_BIN" -e '
    const port = process.argv[1];
    fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(2000) })
      .then(() => process.exit(0), () => process.exit(1));
  ' "$GUI_PORT" 2>/dev/null
}

request_graceful_stop() {
  "$NODE_BIN" -e '
    const port = process.argv[1];
    fetch(`http://127.0.0.1:${port}/api/stop`, {
      method: "POST",
      headers: {
        origin: `http://127.0.0.1:${port}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({ reason: "window closed" }),
      signal: AbortSignal.timeout(3000)
    }).then(() => process.exit(0), () => process.exit(0));
  ' "$GUI_PORT" 2>/dev/null || true
}

wait_pids_gone() {
  local timeout_s="$1"
  shift
  local deadline=$(( $(date +%s) + timeout_s ))
  while (( $(date +%s) < deadline )); do
    local any_alive=0
    local pid
    for pid in "$@"; do
      if kill -0 "$pid" 2>/dev/null; then
        any_alive=1
        break
      fi
    done
    if [[ "$any_alive" -eq 0 ]]; then
      return 0
    fi
    sleep 0.2
  done
  return 1
}

stop_checkout_processes() {
  local pids=()
  local p
  while IFS= read -r p; do
    [[ -n "$p" ]] && pids+=("$p")
  done < <(
    {
      find_matching_pids "devrelay-gui.mjs"
      find_matching_pids "electron-host.cjs"
    } | sort -u
  )

  if [[ "${#pids[@]}" -eq 0 ]]; then
    return 0
  fi

  log "Stopping checkout processes: ${pids[*]}"
  kill -TERM "${pids[@]}" 2>/dev/null || true
  if ! wait_pids_gone "$TIMEOUT_SECONDS" "${pids[@]}"; then
    log "Forcing remaining processes: ${pids[*]}"
    kill -KILL "${pids[@]}" 2>/dev/null || true
    sleep 0.5
  fi
}

log "Detached restart worker started (pid $$, project $PROJECT_ROOT, mode ${SERVICE_UNIT:-direct})"
sleep_ms "$DELAY_MS"

if [[ -n "$SERVICE_UNIT" ]]; then
  import_vars=()
  [[ -n "${DISPLAY:-}" ]] && import_vars+=(DISPLAY)
  [[ -n "${WAYLAND_DISPLAY:-}" ]] && import_vars+=(WAYLAND_DISPLAY)
  [[ -n "${XAUTHORITY:-}" ]] && import_vars+=(XAUTHORITY)
  if [[ "${#import_vars[@]}" -gt 0 ]]; then
    systemctl --user import-environment "${import_vars[@]}" >/dev/null 2>&1 || true
  fi

  log "Stopping systemd user service: $SERVICE_UNIT"
  systemctl --user stop "$SERVICE_UNIT" || true
  stop_checkout_processes

  log "Starting systemd user service: $SERVICE_UNIT"
  if ! systemctl --user start "$SERVICE_UNIT"; then
    log "Failed to start $SERVICE_UNIT"
    systemctl --user status "$SERVICE_UNIT" --no-pager || true
    exit 1
  fi
else
  request_graceful_stop
  stop_checkout_processes

  log "Starting DevRelay via $LAUNCHER_PATH"
  if [[ "$LAUNCHER_PATH" == "$DEVRELAY_SH" ]]; then
    "$DEVRELAY_SH"
  else
    (
      cd "$INTERNAL_ROOT"
      nohup "$NODE_BIN" "$GUI_SCRIPT" >>"$STATE_DIR/launcher.log" 2>&1 </dev/null &
    )
  fi
fi

deadline=$(( $(date +%s) + TIMEOUT_SECONDS ))
while (( $(date +%s) < deadline )); do
  service_ok=1
  if [[ -n "$SERVICE_UNIT" ]] && ! systemctl --user is-active --quiet "$SERVICE_UNIT"; then
    service_ok=0
  fi
  if [[ "$service_ok" -eq 1 ]] && check_gui_port; then
    new_pid="$(find_controller_pid)"
    log "DevRelay is up (port $GUI_PORT, controllerPid ${new_pid:-unknown})"
    exit 0
  fi
  sleep 1
done

log "Timed out after ${TIMEOUT_SECONDS}s waiting for DevRelay on port $GUI_PORT"
if [[ -n "$SERVICE_UNIT" ]]; then
  systemctl --user status "$SERVICE_UNIT" --no-pager || true
fi
exit 1
