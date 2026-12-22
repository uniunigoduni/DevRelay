#!/bin/sh
# Linux and macOS counterpart of DevRelay.exe: update and prepare the checkout, then start the desktop GUI.
# DevRelay.app runs this script on macOS. `./DevRelay.sh --install-desktop-entry` adds a Linux menu entry.
set -u

DIALOG_HANDLED_EXIT_CODE=20
MIN_NODE_MAJOR=20
NODE_DOWNLOAD_URL="https://nodejs.org/en/download"

root=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
internal="$root/internal"
state="$internal/.devrelay"
log_path="$state/launcher.log"
fallback_log="${TMPDIR:-/tmp}/devrelay-launcher.log"
active_log="$log_path"
os_name=$(uname 2>/dev/null || printf 'Unknown')
gui_port="${DEVRELAY_BOOTSTRAP_GUI_PORT:-7318}"
setup_port="${DEVRELAY_BOOTSTRAP_SETUP_PORT:-7319}"

if [ "${1:-}" = "--install-desktop-entry" ]; then
  applications="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$applications"
  cat >"$applications/devrelay.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DevRelay
Comment=MCP bridge for this development machine
Exec="$root/DevRelay.sh"
Icon=$internal/assets/devrelay-icon.png
Terminal=false
Categories=Development;
EOF
  printf 'Installed %s\n' "$applications/devrelay.desktop"
  exit 0
fi

SPLASH_BIN="$state/bin/devrelay-splash"
DEVRELAY_SPLASH_CLOSE_FILE="${TMPDIR:-/tmp}/devrelay-splash-$$.close"
DEVRELAY_SPLASH_PID=""
rm -f "$DEVRELAY_SPLASH_CLOSE_FILE" 2>/dev/null || true

start_startup_splash() {
  if [ "${DEVRELAY_BOOTSTRAP_SKIP_SPLASH:-}" = "1" ]; then
    return 0
  fi
  if [ -x "$SPLASH_BIN" ]; then
    splash_theme="light"
    if [ -f "$state/gui-settings.json" ] && grep -q '"black-soft"' "$state/gui-settings.json" 2>/dev/null; then
      splash_theme="dark"
    fi
    ( trap "" HUP; exec "$SPLASH_BIN" "$DEVRELAY_SPLASH_CLOSE_FILE" 25 "$splash_theme" >/dev/null 2>&1 </dev/null ) &
    DEVRELAY_SPLASH_PID=$!
    export DEVRELAY_SPLASH_CLOSE_FILE DEVRELAY_SPLASH_PID
  fi
}

close_startup_splash() {
  if [ -n "${DEVRELAY_SPLASH_CLOSE_FILE:-}" ]; then
    : > "$DEVRELAY_SPLASH_CLOSE_FILE" 2>/dev/null || true
  fi
  if [ -n "${DEVRELAY_SPLASH_PID:-}" ]; then
    kill "$DEVRELAY_SPLASH_PID" 2>/dev/null || true
    DEVRELAY_SPLASH_PID=""
  fi
}

start_startup_splash


ensure_state_dir() {
  if mkdir -p "$state" 2>/dev/null && chmod 700 "$state" 2>/dev/null; then
    active_log="$log_path"
    return 0
  fi
  active_log="$fallback_log"
  return 1
}

write_log() {
  wl_level=$1
  wl_msg=$2
  wl_ts=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date)
  wl_targets="$active_log"
  if [ "$active_log" != "$fallback_log" ]; then
    wl_targets="$active_log
$fallback_log"
  fi
  wl_old_ifs=$IFS
  IFS='
'
  for wl_target in $wl_targets; do
    IFS=$wl_old_ifs
    wl_parent=$(dirname -- "$wl_target")
    mkdir -p "$wl_parent" 2>/dev/null || continue
    if [ -f "$wl_target" ]; then
      wl_size=$(wc -c < "$wl_target" 2>/dev/null | tr -d ' ')
      if [ -n "$wl_size" ] && [ "$wl_size" -gt 1048576 ] 2>/dev/null; then
        mv -f "$wl_target" "$wl_target.1" 2>/dev/null || true
      fi
    fi
    if printf '%s [%s] %s\n' "$wl_ts" "$wl_level" "$wl_msg" >> "$wl_target" 2>/dev/null; then
      active_log="$wl_target"
      return 0
    fi
  done
  IFS=$wl_old_ifs
  return 1
}

format_output_tail() {
  text=$1
  [ -n "$text" ] || return 0
  printf '%s\n' "$text" | awk '
    {
      sub(/\r$/, "")
      if ($0 != "") {
        lines[++n] = $0
      }
    }
    END {
      if (n == 0) exit
      start = n > 15 ? n - 14 : 1
      out = ""
      for (i = start; i <= n; i++) {
        out = (i == start) ? lines[i] : out "\n" lines[i]
      }
      if (length(out) > 1200) {
        out = "...(truncated)\n" substr(out, length(out) - 1199)
      }
      printf "%s", out
    }
  '
}

json_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS = "" }
    {
      if (NR > 1) printf "\\n"
      s = $0
      gsub(/\\/, "\\\\", s)
      gsub(/"/, "\\\"", s)
      gsub(/\r/, "\\r", s)
      gsub(/\t/, "\\t", s)
      printf "%s", s
    }
  '
}

show_dialog() {
  msg=$1
  title=${2:-DevRelay}
  buttons=${3:-OK}
  icon=${4:-Error}

  flat_msg=$(printf '%s' "$msg" | tr '\r\n' '  ')
  write_log "DIALOG" "$title ($buttons/$icon): $flat_msg"
  printf 'DevRelay: %s\n' "$msg" >&2

  if [ "${DEVRELAY_BOOTSTRAP_NO_DIALOG:-}" = "1" ]; then
    if [ -n "${DEVRELAY_BOOTSTRAP_DIALOG_LOG:-}" ]; then
      ts=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date)
      j_at=$(json_escape "$ts")
      j_title=$(json_escape "$title")
      j_buttons=$(json_escape "$buttons")
      j_icon=$(json_escape "$icon")
      j_msg=$(json_escape "$msg")
      printf '{"at":"%s","title":"%s","buttons":"%s","icon":"%s","message":"%s"}\n' \
        "$j_at" "$j_title" "$j_buttons" "$j_icon" "$j_msg" >> "$DEVRELAY_BOOTSTRAP_DIALOG_LOG" 2>/dev/null || true
    fi
    if [ -n "${DEVRELAY_BOOTSTRAP_DIALOG_RESPONSE:-}" ]; then
      printf '%s\n' "$DEVRELAY_BOOTSTRAP_DIALOG_RESPONSE"
      return 0
    fi
    if [ "$buttons" = "YesNo" ]; then
      printf 'No\n'
    else
      printf 'OK\n'
    fi
    return 0
  fi

  if [ "$os_name" = "Darwin" ]; then
    if command -v osascript >/dev/null 2>&1; then
      as_res=$(osascript - "$title" "$msg" "$buttons" "$icon" <<'APPLESCRIPT' 2>/dev/null || true
on run argv
  set dlgTitle to item 1 of argv
  set dlgMsg to item 2 of argv
  set dlgButtons to item 3 of argv
  set dlgIcon to item 4 of argv
  set alertType to critical
  if dlgIcon is "Warning" then set alertType to warning
  if dlgIcon is "Information" then set alertType to informational
  if dlgButtons is "YesNo" then
    try
      set res to display alert dlgTitle message dlgMsg as alertType buttons {"No", "Yes"} default button "Yes" cancel button "No"
      if button returned of res is "Yes" then return "Yes"
      return "No"
    on error number -128
      return "No"
    end try
  else
    display alert dlgTitle message dlgMsg as alertType buttons {"OK"} default button "OK"
    return "OK"
  end if
end run
APPLESCRIPT
      )
      if [ -n "$as_res" ]; then
        printf '%s\n' "$as_res"
        return 0
      fi
    fi
  elif [ -n "${DISPLAY:-}" ] || [ -n "${WAYLAND_DISPLAY:-}" ]; then
    if command -v zenity >/dev/null 2>&1; then
      if [ "$buttons" = "YesNo" ]; then
        if zenity --question --title="$title" --text="$msg" --no-markup --width=480 >/dev/null 2>&1; then
          printf 'Yes\n'
        else
          printf 'No\n'
        fi
        return 0
      else
        z_flag="--error"
        [ "$icon" = "Warning" ] && z_flag="--warning"
        [ "$icon" = "Information" ] && z_flag="--info"
        zenity "$z_flag" --title="$title" --text="$msg" --no-markup --width=480 >/dev/null 2>&1 || true
        printf 'OK\n'
        return 0
      fi
    elif command -v kdialog >/dev/null 2>&1; then
      if [ "$buttons" = "YesNo" ]; then
        if kdialog --yesno "$msg" --title "$title" >/dev/null 2>&1; then
          printf 'Yes\n'
        else
          printf 'No\n'
        fi
        return 0
      else
        k_flag="--error"
        [ "$icon" = "Warning" ] && k_flag="--sorry"
        [ "$icon" = "Information" ] && k_flag="--msgbox"
        kdialog "$k_flag" "$msg" --title "$title" >/dev/null 2>&1 || true
        printf 'OK\n'
        return 0
      fi
    elif command -v xmessage >/dev/null 2>&1; then
      if [ "$buttons" = "YesNo" ]; then
        if xmessage -center -title "$title" -buttons "Yes:0,No:1" "$msg" >/dev/null 2>&1; then
          printf 'Yes\n'
        else
          printf 'No\n'
        fi
        return 0
      else
        xmessage -center -title "$title" -buttons "OK:0" "$msg" >/dev/null 2>&1 || true
        printf 'OK\n'
        return 0
      fi
    elif command -v notify-send >/dev/null 2>&1; then
      ns_urgency="critical"
      [ "$icon" = "Information" ] && ns_urgency="normal"
      notify-send -u "$ns_urgency" "$title" "$msg" >/dev/null 2>&1 || true
    fi
  fi

  if [ "$buttons" = "YesNo" ]; then
    printf 'No\n'
  else
    printf 'OK\n'
  fi
}

notify_already_running() {
  close_startup_splash
  nar_kind=$1
  nar_port=$2
  if [ "$nar_kind" = "setup" ]; then
    nar_headline="DevRelay Connection Setup is already running on 127.0.0.1:${nar_port}."
  else
    nar_headline="DevRelay is already running on 127.0.0.1:${nar_port}."
  fi
  nar_body="${nar_headline}

If you do not see the window, it may be minimized, on another desktop, or running in another session (such as a background or SSH session). Close the existing DevRelay process and try again.

Log: $active_log"
  write_log "INFO" "$nar_headline"
  show_dialog "$nar_body" "DevRelay" "OK" "Information" >/dev/null
  exit "$DIALOG_HANDLED_EXIT_CODE"
}

fail_with_dialog() {
  close_startup_splash
  summary=$1
  details=${2:-}
  hint=${3:-}

  if [ -n "$details" ]; then
    write_log "ERROR" "$summary
$details"
  else
    write_log "ERROR" "$summary"
  fi

  body="$summary"
  tail_text=$(format_output_tail "$details")
  if [ -n "$tail_text" ]; then
    body="$body

$tail_text"
  fi
  if [ -n "$hint" ]; then
    body="$body

$hint"
  fi
  body="$body

Log: $active_log"

  show_dialog "$body" "DevRelay" "OK" "Error" >/dev/null
  exit "$DIALOG_HANDLED_EXIT_CODE"
}

open_url() {
  url=$1
  if [ "$os_name" = "Darwin" ]; then
    open "$url" >/dev/null 2>&1 || true
  elif command -v xdg-open >/dev/null 2>&1; then
    xdg-open "$url" >/dev/null 2>&1 || true
  fi
}

test_local_http_ok() {
  url=$1
  if command -v curl >/dev/null 2>&1; then
    curl -fsS --max-time 1 "$url" >/dev/null 2>&1
    return $?
  fi
  if [ -n "${NODE_EXE:-}" ]; then
    "$NODE_EXE" -e "fetch(process.argv[1], { signal: AbortSignal.timeout(1000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1));" "$url" >/dev/null 2>&1
    return $?
  fi
  return 1
}

check_missing_required_files() {
  missing=""
  for rel in \
    "gui/devrelay-gui.mjs" \
    "gui/prepare.mjs" \
    "gui/setup/setup-state.mjs" \
    "gui/setup/setup-wizard.mjs" \
    "gui/electron-host.cjs" \
    "package.json" \
    "package-lock.json"
  do
    if [ ! -f "$internal/$rel" ]; then
      if [ -n "$missing" ]; then
        missing="$missing
internal/$rel"
      else
        missing="internal/$rel"
      fi
    fi
  done
  printf '%s' "$missing"
}

ensure_node_toolchain() {
  if [ "${DEVRELAY_BOOTSTRAP_SKIP_PATH_REFRESH:-}" != "1" ]; then
    # Finder and desktop launchers start with a minimal PATH; borrow the login shell's PATH so
    # node, npm, cloudflared, and tailscale resolve the same way they do in a terminal.
    shell_path=$("${SHELL:-/bin/sh}" -ilc 'printf "\n__DEVRELAY_PATH__%s\n" "$PATH"' 2>/dev/null </dev/null | sed -n 's/^__DEVRELAY_PATH__//p' | tail -n 1)
    PATH="${shell_path:+$shell_path:}$PATH:/opt/homebrew/bin:/usr/local/bin"
    export PATH
  fi

  NODE_EXE=$(command -v node 2>/dev/null || true)
  NPM_EXE=$(command -v npm 2>/dev/null || true)
  reason=""
  node_version=""

  if [ -z "$NODE_EXE" ]; then
    reason="Node.js $MIN_NODE_MAJOR or newer was not found."
  else
    ver_out=$("$NODE_EXE" -p "process.versions.node" 2>&1)
    ver_code=$?
    if [ "$ver_code" -ne 0 ]; then
      reason="Node.js ($NODE_EXE) failed to run (exit code $ver_code)."
    else
      node_version=$(printf '%s' "$ver_out" | tr -d '\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')
      major=$(printf '%s' "$node_version" | sed -n 's/^\([0-9][0-9]*\)\..*/\1/p')
      if [ -z "$major" ] || [ "$major" -lt "$MIN_NODE_MAJOR" ] 2>/dev/null; then
        found_label="an unrecognized Node.js version"
        [ -n "$node_version" ] && found_label="Node.js $node_version"
        reason="Found $found_label at $NODE_EXE, but DevRelay requires Node.js $MIN_NODE_MAJOR or newer."
      elif [ -z "$NPM_EXE" ]; then
        reason="Node.js $node_version was found, but npm is missing."
      fi
    fi
  fi

  if [ -z "$reason" ]; then
    return 0
  fi

  write_log "ERROR" "Node.js toolchain check failed: $reason"
  if [ "$os_name" = "Darwin" ]; then
    install_hint="Install Node.js $MIN_NODE_MAJOR+ (for example via Homebrew 'brew install node' or from $NODE_DOWNLOAD_URL)."
  else
    install_hint="Install Node.js $MIN_NODE_MAJOR+ and npm from $NODE_DOWNLOAD_URL or your distribution package manager."
  fi

  prompt="$reason

DevRelay requires Node.js $MIN_NODE_MAJOR+ and npm to run.
$install_hint

Open $NODE_DOWNLOAD_URL in your browser?

Log: $active_log"

  choice=$(show_dialog "$prompt" "DevRelay - Missing Dependency" "YesNo" "Warning")
  if [ "$choice" = "Yes" ]; then
    open_url "$NODE_DOWNLOAD_URL"
  fi
  exit "$DIALOG_HANDLED_EXIT_CODE"
}

check_runtime_integrity() {
  integrity_issues=""
  if [ ! -f "$internal/dist/src/main.js" ]; then
    integrity_issues="Built runtime entry is missing: internal/dist/src/main.js"
  fi

  check_out=$("$NODE_EXE" -e '
const fs = require("node:fs");
const path = require("node:path");
const root = process.argv[1];
const missing = [];
let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
} catch (error) {
  console.error("Failed to read package.json: " + (error && error.message ? error.message : String(error)));
  process.exit(1);
}
for (const name of Object.keys(pkg.dependencies || {})) {
  const pkgJson = path.join(root, "node_modules", ...name.split("/"), "package.json");
  if (!fs.existsSync(pkgJson)) missing.push("Missing npm package: " + name);
}
try {
  const electronPath = require(require.resolve("electron", { paths: [root] }));
  if (typeof electronPath !== "string" || !electronPath || !fs.existsSync(electronPath)) {
    missing.push("Missing Electron executable: " + (electronPath || "(empty path)"));
  }
} catch (error) {
  missing.push("Electron check failed: " + (error && error.message ? error.message : String(error)));
}
if (missing.length > 0) {
  console.error(missing.join("\n"));
  process.exit(1);
}
' "$internal" 2>&1)
  check_code=$?

  if [ "$check_code" -ne 0 ]; then
    detail="$check_out"
    [ -n "$detail" ] || detail="Dependency check exited with code $check_code."
    if [ -n "$integrity_issues" ]; then
      integrity_issues="$integrity_issues
$detail"
    else
      integrity_issues="$detail"
    fi
  fi

  if [ -n "$integrity_issues" ]; then
    printf '%s' "$integrity_issues"
    return 1
  fi
  return 0
}

run_prepare() {
  force_flag=${1:-0}
  tmp_out=$(mktemp "${TMPDIR:-/tmp}/devrelay-prepare.XXXXXX")
  write_log "INFO" "Running dependency preparation (force=$force_flag)."
  if [ "$force_flag" = "1" ]; then
    DEVRELAY_SKIP_RUNNING_CHECK=1 DEVRELAY_FORCE_PREPARE=1 "$NODE_EXE" "$internal/gui/prepare.mjs" >"$tmp_out" 2>&1
  else
    DEVRELAY_SKIP_RUNNING_CHECK=1 "$NODE_EXE" "$internal/gui/prepare.mjs" >"$tmp_out" 2>&1
  fi
  prep_code=$?
  PREP_OUTPUT=$(cat "$tmp_out" 2>/dev/null || true)
  rm -f "$tmp_out"
  if [ -n "$PREP_OUTPUT" ]; then
    write_log "INFO" "Dependency preparation output:
$PREP_OUTPUT"
  fi
  return "$prep_code"
}

ensure_state_dir || true

# One launch at a time, so two launches never run npm ci against the same node_modules.
lock_dir="$state/launcher.lock"
if [ -d "$state" ]; then
  if ! mkdir "$lock_dir" 2>/dev/null; then
    owner=$(cat "$lock_dir/pid" 2>/dev/null || true)
    if [ -n "$owner" ] && kill -0 "$owner" 2>/dev/null; then
      close_startup_splash
      exit 0
    fi
    rm -rf "$lock_dir" 2>/dev/null || true
    mkdir "$lock_dir" 2>/dev/null || { close_startup_splash; exit 0; }
  fi
  printf '%s\n' "$$" > "$lock_dir/pid" 2>/dev/null || true
  trap 'rm -rf "$lock_dir" 2>/dev/null || true' EXIT
fi

if test_local_http_ok "http://127.0.0.1:${gui_port}/api/state"; then
  notify_already_running "gui" "$gui_port"
fi
if test_local_http_ok "http://127.0.0.1:${setup_port}/api/progress"; then
  notify_already_running "setup" "$setup_port"
fi

write_log "INFO" "Starting DevRelay desktop bootstrap ($os_name)."

missing_files=$(check_missing_required_files)
if [ -n "$missing_files" ]; then
  fail_with_dialog \
    "DevRelay cannot start because required application files are missing:" \
    "$missing_files" \
    "Restore the DevRelay checkout or reinstall DevRelay, then try again."
fi

ensure_node_toolchain

cd "$internal" || fail_with_dialog "DevRelay's internal folder is missing."

# Follow the latest published GitHub Release in a clean official checkout, as DevRelay.exe does on Windows.
# A failed check only skips the update; 3 means a DevRelay window already owns this checkout.
if [ -f "$internal/gui/release-update.mjs" ]; then
  upd_out=$(DEVRELAY_SKIP_RUNNING_CHECK=1 "$NODE_EXE" "$internal/gui/release-update.mjs" 2>&1)
  upd_code=$?
  if [ "$upd_code" -eq 3 ]; then
    close_startup_splash
    exit 0
  elif [ "$upd_code" -ne 0 ]; then
    write_log "WARN" "Release updater exited with code $upd_code. $upd_out"
  elif [ -n "$upd_out" ]; then
    write_log "INFO" "Release updater output: $upd_out"
  fi
fi

run_prepare 0
prep_code=$?
if [ "$prep_code" -eq 3 ]; then
  close_startup_splash
  exit 0
elif [ "$prep_code" -ne 0 ]; then
  fail_with_dialog \
    "DevRelay could not install dependencies or build (exit code $prep_code)." \
    "$PREP_OUTPUT" \
    "Check your internet connection, Node.js/npm installation, and the log below."
fi

integrity_details=$(check_runtime_integrity)
if [ $? -ne 0 ]; then
  write_log "WARN" "Post-prepare integrity check failed:
$integrity_details"
  repair_prompt="Some DevRelay runtime dependencies are missing or damaged:

$(format_output_tail "$integrity_details")

Reinstall npm dependencies and rebuild now?

Log: $active_log"
  repair_choice=$(show_dialog "$repair_prompt" "DevRelay - Damaged Dependencies" "YesNo" "Warning")
  if [ "$repair_choice" != "Yes" ]; then
    write_log "INFO" "User declined dependency repair."
    exit "$DIALOG_HANDLED_EXIT_CODE"
  fi
  run_prepare 1
  repair_code=$?
  if [ "$repair_code" -ne 0 ]; then
    fail_with_dialog \
      "DevRelay dependency repair failed (exit code $repair_code)." \
      "$PREP_OUTPUT" \
      "Check your internet connection and the log below."
  fi
  integrity_details=$(check_runtime_integrity)
  if [ $? -ne 0 ]; then
    fail_with_dialog \
      "DevRelay runtime dependencies are still missing or damaged after repair." \
      "$integrity_details" \
      "Try running 'npm ci' and 'npm run build' in the internal directory."
  fi
fi

state_out=$("$NODE_EXE" "$internal/gui/setup/setup-state.mjs" "$internal" 2>&1)
state_code=$?
if [ "$state_code" -eq 10 ]; then
  write_log "INFO" "Connection setup is incomplete; launching setup wizard."
  wiz_out=$("$NODE_EXE" "$internal/gui/setup/setup-wizard.mjs" 2>&1)
  wiz_code=$?
  if [ "$wiz_code" -ne 0 ]; then
    fail_with_dialog \
      "DevRelay Connection Setup failed to run (exit code $wiz_code)." \
      "$wiz_out" \
      "Check the log below for details."
  fi
  state_out=$("$NODE_EXE" "$internal/gui/setup/setup-state.mjs" "$internal" 2>&1)
  state_code=$?
  if [ "$state_code" -eq 10 ]; then
    close_startup_splash
    write_log "INFO" "Setup wizard closed before completion; exiting."
    exit 0
  elif [ "$state_code" -ne 0 ]; then
    fail_with_dialog \
      "DevRelay setup-state check failed after setup (exit code $state_code)." \
      "$state_out"
  fi
elif [ "$state_code" -ne 0 ]; then
  fail_with_dialog \
    "DevRelay setup-state check failed (exit code $state_code)." \
    "$state_out"
fi

write_log "INFO" "Launching DevRelay GUI controller."
log_dir=$(dirname -- "$active_log")
gui_out="$log_dir/gui-startup.out.log"
gui_err="$log_dir/gui-startup.err.log"
: > "$gui_out" 2>/dev/null || true
: > "$gui_err" 2>/dev/null || true

( trap "" HUP; exec "$NODE_EXE" "$internal/gui/devrelay-gui.mjs" >"$gui_out" 2>"$gui_err" </dev/null ) &
gui_pid=$!

gui_ready=0
ticks=0
while [ "$ticks" -lt 300 ]; do
  if test_local_http_ok "http://127.0.0.1:${gui_port}/api/state"; then
    gui_ready=1
    break
  fi
  if ! kill -0 "$gui_pid" 2>/dev/null; then
    break
  fi
  sleep 0.05
  ticks=$((ticks + 1))
done

combine_gui_output() {
  out_txt=$(cat "$gui_out" 2>/dev/null || true)
  err_txt=$(cat "$gui_err" 2>/dev/null || true)
  if [ -n "$out_txt" ] && [ -n "$err_txt" ]; then
    printf '%s\n%s' "$out_txt" "$err_txt"
  elif [ -n "$err_txt" ]; then
    printf '%s' "$err_txt"
  else
    printf '%s' "$out_txt"
  fi
}

if [ "$gui_ready" -eq 1 ]; then
  sleep 0.4
  if ! kill -0 "$gui_pid" 2>/dev/null; then
    wait "$gui_pid" 2>/dev/null
    gui_code=$?
    if [ "$gui_code" -ne 0 ] || ! test_local_http_ok "http://127.0.0.1:${gui_port}/api/state"; then
      fail_with_dialog \
        "DevRelay closed immediately after starting (exit code $gui_code)." \
        "$(combine_gui_output)" \
        "Check the latest session folder under internal/.devrelay/logs/ as well as the log below."
    fi
  fi
  write_log "INFO" "DevRelay GUI controller is ready on 127.0.0.1:${gui_port}."
  exit 0
fi

if ! kill -0 "$gui_pid" 2>/dev/null; then
  wait "$gui_pid" 2>/dev/null
  gui_code=$?
  if test_local_http_ok "http://127.0.0.1:${gui_port}/api/state"; then
    notify_already_running "gui" "$gui_port"
  fi
  fail_with_dialog \
    "DevRelay exited before its window became ready (exit code $gui_code)." \
    "$(combine_gui_output)" \
    "Verify port ${gui_port} is free, Electron can run, and check internal/.devrelay/logs/."
fi

write_log "WARN" "DevRelay GUI process (PID $gui_pid) did not answer on 127.0.0.1:${gui_port} within 15 seconds; leaving it running."
exit 0
