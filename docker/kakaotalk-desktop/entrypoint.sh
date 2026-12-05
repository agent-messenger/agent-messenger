#!/usr/bin/env bash
# Starts Xvfb + openbox, installs KakaoTalk into the Wine prefix on first run
# (the installer is downloaded from Kakao, not shipped in the image), starts
# KakaoTalk, and keeps it running. With VNC_PASSWORD set, x11vnc serves the
# display on :5900 for the one-time login (phone verification) by the owner.
set -euo pipefail

INSTALLER_URL="${KAKAOTALK_INSTALLER_URL:-https://app-pc.kakaocdn.net/talk/win32/KakaoTalk_Setup.exe}"
mkdir -p "$WINEPREFIX" "$AGENT_MESSENGER_CONFIG_DIR"

Xvfb "$DISPLAY" -screen 0 "$SCREEN_GEOMETRY" -nolisten tcp &
for _ in $(seq 1 50); do xdpyinfo -display "$DISPLAY" >/dev/null 2>&1 && break; sleep 0.2; done
openbox &

if [ -n "${VNC_PASSWORD:-}" ]; then
  x11vnc -storepasswd "$VNC_PASSWORD" /tmp/vncpass >/dev/null
  x11vnc -display "$DISPLAY" -rfbauth /tmp/vncpass -forever -shared -rfbport 5900 -quiet &
fi

find_kakao() {
  find "$WINEPREFIX/drive_c" -iname 'KakaoTalk.exe' -not -path '*/Temp/*' 2>/dev/null | head -n1
}

if [ -z "$(find_kakao)" ]; then
  echo "kakaotalk-desktop: initializing Wine prefix"
  wineboot --init >/dev/null 2>&1 || true
  echo "kakaotalk-desktop: downloading the KakaoTalk installer"
  curl -fsSL "$INSTALLER_URL" -o /tmp/KakaoTalk_Setup.exe
  echo "kakaotalk-desktop: installing (silent)"
  wine /tmp/KakaoTalk_Setup.exe /S >/dev/null 2>&1 || true
  for _ in $(seq 1 120); do [ -n "$(find_kakao)" ] && break; sleep 2; done
  rm -f /tmp/KakaoTalk_Setup.exe
fi

KAKAO="$(find_kakao)"
if [ -z "$KAKAO" ]; then
  echo "kakaotalk-desktop: KakaoTalk.exe not found after install" >&2
  exit 1
fi
echo "kakaotalk-desktop: $KAKAO"

# The display has no system tray, so Wine would put KakaoTalk's tray icon in a
# small "Wine System Tray" window at the top-left. The agent took that window for
# a chat window. Turn it off; explorer.exe reads the value when it starts, so stop
# whatever Wine started above (the installer may have launched KakaoTalk).
wine reg add 'HKCU\Software\Wine\Explorer' /v ShowSystray /t REG_DWORD /d 0 /f >/dev/null 2>&1 ||
  echo "kakaotalk-desktop: could not set ShowSystray=0; the Wine tray window may appear and be taken for a chat window" >&2
wineserver -k >/dev/null 2>&1 || true
wineserver -w >/dev/null 2>&1 || true

# With KAKAOTALK_DESKTOP_SERVE_TOKEN set, serve the API on :8787 (read; send only with KAKAOTALK_DESKTOP_SERVE_ALLOW_SEND=true).
# serve refuses a token shorter than 32 characters (after trimming), so say so once instead of retrying.
token="${KAKAOTALK_DESKTOP_SERVE_TOKEN:-}"
token="${token#"${token%%[![:space:]]*}"}"
token="${token%"${token##*[![:space:]]}"}"
if [ "${#token}" -ge 32 ]; then
  ( while true; do agent-kakaotalk-desktop serve --port "${KAKAOTALK_DESKTOP_SERVE_PORT:-8787}" || true; sleep 5; done ) &
elif [ -n "$token" ]; then
  echo "kakaotalk-desktop: KAKAOTALK_DESKTOP_SERVE_TOKEN has ${#token} characters, serve needs at least 32; not serving the API" >&2
fi

# Closing or hiding the main window (its X, or Escape) sends KakaoTalk to the tray, which this display
# does not have, so the agent would only see an empty screen. Starting KakaoTalk.exe again shows the
# running instance. The main window is also kept wide and tall, so chat names and previews are not cut
# off ("등산 동호...") and more rows fit on one screen.
SCREEN_W="${SCREEN_GEOMETRY%%x*}"
SCREEN_H="${SCREEN_GEOMETRY#*x}"
SCREEN_H="${SCREEN_H%%x*}"
MAIN_W=$((SCREEN_W < 800 ? SCREEN_W : 760))
MAIN_H=$((SCREEN_H - 20))
main_window() { xdotool search --onlyvisible --name '^(카카오톡|KakaoTalk)$' 2>/dev/null | head -n1 || true; }

# The installer may have started KakaoTalk already; keep exactly one instance up.
themida_reported=0
while true; do
  pid="$(pgrep -x 'KakaoTalk.exe' | head -n1 || true)"
  if [ -z "$pid" ]; then
    wine "$KAKAO" >/dev/null 2>&1 &
  elif ! xdotool search --name '^Themida$' >/dev/null 2>&1; then
    main="$(main_window)"
    geometry="$(xdotool getwindowgeometry --shell "${main:-0}" 2>/dev/null || true)"
    width="$(printf '%s\n' "$geometry" | sed -n 's/^WIDTH=//p')"
    height="$(printf '%s\n' "$geometry" | sed -n 's/^HEIGHT=//p')"
    # A minute's grace: a second start while the first is still starting could leave two instances.
    if [ -z "$main" ] && [ "$(ps -o etimes= -p "$pid" | tr -d ' ' || echo 0)" -gt 60 ]; then
      wine "$KAKAO" >/dev/null 2>&1 &
    # Some slack on the height: if the window manager keeps a little of it (title bar), the window
    # would otherwise be resized and moved again on every pass, under the agent's clicks.
    elif [ -n "$width" ] && { [ "$width" -lt "$MAIN_W" ] || [ "${height:-0}" -lt $((MAIN_H - 40)) ]; }; then
      xdotool windowsize "$main" "$MAIN_W" "$MAIN_H" windowmove "$main" $(((SCREEN_W - MAIN_W) / 2)) 10 || true
    fi
  fi
  sleep 15
  # Themida refuses some Wine builds with a modal error instead of starting.
  # Report it once while the dialog stays open, not on every pass.
  if xdotool search --name '^Themida$' >/dev/null 2>&1; then
    if [ "$themida_reported" = 0 ]; then
      echo "kakaotalk-desktop: KakaoTalk refused to start under $(wine --version) (Themida error dialog)" >&2
      themida_reported=1
    fi
  else
    themida_reported=0
  fi
done
