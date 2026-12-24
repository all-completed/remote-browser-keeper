#!/usr/bin/env bash
# Unpack this runner's own installer out of <dir> — the file users download — and run
# scripts/tls-probe.mjs on the app inside it (issue #40).
#
#   scripts/tls-probe-installer.sh <dir with the RemoteBrowserKeeper-* installers>
set -euo pipefail

dir="$1"
probe="$(cd "$(dirname "$0")" && pwd)/tls-probe.mjs"
work="$(mktemp -d)"
os="$(node -p process.platform)"
arch="$(node -p process.arch)"

one() { # the single file matching a pattern under <dir>
  local f
  f="$(find "$dir" -type f -name "$1" | head -n 1)"
  [ -n "$f" ] || { echo "no $1 under $dir" >&2; exit 1; }
  (cd "$(dirname "$f")" && printf '%s/%s\n' "$PWD" "$(basename "$f")")
}

case "$os" in
  linux)
    [ "$arch" = x64 ] && arch=x86_64
    img="$(one "RemoteBrowserKeeper-linux-$arch.AppImage")"
    chmod +x "$img"
    (cd "$work" && "$img" --appimage-extract >/dev/null)
    # --no-sandbox: Chromium's SUID helper cannot be root-owned in an unpacked image.
    xvfb-run -a node "$probe" "$work/squashfs-root/remote-browser-keeper" --no-sandbox
    ;;
  darwin)
    dmg="$(one "RemoteBrowserKeeper-mac-$arch.dmg")"
    hdiutil attach -nobrowse -readonly -mountpoint "$work/dmg" "$dmg" >/dev/null
    cp -R "$work/dmg/Remote Browser Keeper.app" "$work/"
    hdiutil detach "$work/dmg" >/dev/null || true
    node "$probe" "$work/Remote Browser Keeper.app/Contents/MacOS/Remote Browser Keeper"
    ;;
  win32)
    exe="$(one "RemoteBrowserKeeper-win-$arch.exe")"
    7z x -y -o"$work/nsis" "$exe" >/dev/null
    7z x -y -o"$work/app" "$(find "$work/nsis" -name 'app-*.7z' | head -n 1)" >/dev/null
    node "$probe" "$work/app/Remote Browser Keeper.exe"
    ;;
  *) echo "unsupported platform $os" >&2; exit 1 ;;
esac
