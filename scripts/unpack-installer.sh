#!/usr/bin/env bash
# Unpack this runner's own installer out of <dir> — the file users download — and print the
# path of the app's executable inside it. CI's `tls` (issue #40) and `unlock` (issue #42)
# jobs run their probe on that app.
#
#   exe="$(scripts/unpack-installer.sh <dir with the RemoteBrowserKeeper-* installers>)"
set -euo pipefail

dir="$1"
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
    exe="$work/squashfs-root/remote-browser-keeper"
    ;;
  darwin)
    dmg="$(one "RemoteBrowserKeeper-mac-$arch.dmg")"
    hdiutil attach -nobrowse -readonly -mountpoint "$work/dmg" "$dmg" >/dev/null
    cp -R "$work/dmg/Remote Browser Keeper.app" "$work/"
    hdiutil detach "$work/dmg" >/dev/null || true
    exe="$work/Remote Browser Keeper.app/Contents/MacOS/Remote Browser Keeper"
    ;;
  win32)
    installer="$(one "RemoteBrowserKeeper-win-$arch.exe")"
    7z x -y -o"$work/nsis" "$installer" >/dev/null
    7z x -y -o"$work/app" "$(find "$work/nsis" -name 'app-*.7z' | head -n 1)" >/dev/null
    exe="$work/app/Remote Browser Keeper.exe"
    ;;
  *) echo "unsupported platform $os" >&2; exit 1 ;;
esac
[ -f "$exe" ] || { echo "no app executable at $exe" >&2; exit 1; }
printf '%s\n' "$exe"
