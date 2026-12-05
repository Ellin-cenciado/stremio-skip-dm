#!/usr/bin/env bash
#
# Patch the official Stremio Android TV APK with the Stremio Morphe patches.
# The resulting APK is a standalone Stremio build with Intro Skip, a Mod
# settings screen, and (by default) a side-by-side package.
#
# Tested with:
#   Stremio Android TV 1.10.4 (com.stremio.one, versionCode 31048580)
#   armeabi-v7a, Android TV 14
#
# The official APK, Morphe jar and patch bundle are never stored in this repo.
# They are downloaded/read from the paths below.
#
set -euo pipefail

MORPHE_VERSION="2.6.3"
PATCHES_VERSION="1.8.2"
MORPHE_SHA256="21f8c7a3f92a809d1d0f1927e6cd132eb3c0b5cc044341f55a3892ae90254628"
PATCHES_SHA256="487767e1d551e1f715a010206f87428443d6c4c3d7f6b0352d59ec2bc37e28f9"

CACHE_DIR="${STREMIO_MORPHE_CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/stremio-morphe}"
JAVA_BIN="${JAVA:-java}"
ADB_BIN="${ADB:-adb}"

usage() {
  cat <<'EOF'
Usage: patch-stremio.sh <stremio-android-tv.apk> [options]

Builds "Stremio Morphe": a patched Stremio TV APK with Intro Skip.

Options:
  --out <path>          Output APK path
  --replace             Install as com.stremio.one instead of side-by-side
                        (requires uninstalling the official app; data loss)
  --keep-defaults       Apply all default Stremio Morphe patches instead of
                        only Intro Skip + Mod settings + side-by-side
  --install[=serial]    Install the patched APK via adb after verification
  -h, --help            Show this help

Environment:
  STREMIO_MORPHE_CACHE  Cache directory (default: ~/.cache/stremio-morphe)
  JAVA                  Java executable (default: java)
  ADB                   adb executable (default: adb)
  ANDROID_HOME          Android SDK root for aapt/apksigner detection

Supported Stremio TV versions from the upstream patch source:
  1.6.12 (best-supported: exact seeks + progress bar marks)
  1.10.4
  1.12.0
On 1.10.4/1.12.0 skips snap to keyframes and progress-bar marks are absent.

The script uses:
  Morphe Desktop v2.6.3
  tikkamasalla/stremio-morphe-patches v1.8.2 (GPLv3)
EOF
}

log() { printf '\n== %s ==\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

APK=""
OUT=""
SIDE_BY_SIDE=1
KEEP_DEFAULTS=0
INSTALL=0
INSTALL_SERIAL=""

while [ $# -gt 0 ]; do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --out) OUT="${2:-}"; shift 2 ;;
    --out=*) OUT="${1#*=}"; shift ;;
    --replace) SIDE_BY_SIDE=0; shift ;;
    --keep-defaults) KEEP_DEFAULTS=1; shift ;;
    --install) INSTALL=1; shift ;;
    --install=*) INSTALL=1; INSTALL_SERIAL="${1#*=}"; shift ;;
    -*) die "unknown option: $1" ;;
    *)
      [ -z "$APK" ] || die "only one APK argument is supported"
      APK="$1"
      shift
      ;;
  esac
done

[ -n "$APK" ] || { usage; exit 2; }
[ -f "$APK" ] || die "APK not found: $APK"
command -v "$JAVA_BIN" >/dev/null 2>&1 || die "Java not found (need Java 21+)"

JAVA_MAJOR="$("$JAVA_BIN" -version 2>&1 | sed -n 's/.*version "\([0-9][0-9]*\).*/\1/p' | head -1)"
[ -n "$JAVA_MAJOR" ] || die "could not determine Java version"
[ "$JAVA_MAJOR" -ge 21 ] || die "Java 21+ is required (found Java $JAVA_MAJOR)"

find_tool() {
  local name="$1"
  if command -v "$name" >/dev/null 2>&1; then command -v "$name"; return 0; fi
  local root
  for root in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Android/Sdk"; do
    [ -n "$root" ] && [ -d "$root/build-tools" ] || continue
    local found
    found="$(find "$root/build-tools" -maxdepth 2 -type f -name "$name" 2>/dev/null | sort -V | tail -1)"
    if [ -n "$found" ]; then printf '%s\n' "$found"; return 0; fi
  done
  return 1
}

AAPT="$(find_tool aapt || true)"
APKSIGNER="$(find_tool apksigner || true)"

mkdir -p "$CACHE_DIR"
MORPHE_JAR="$CACHE_DIR/morphe-desktop-${MORPHE_VERSION}-all.jar"
PATCHES_MPP="$CACHE_DIR/patches-${PATCHES_VERSION}.mpp"

download() {
  local url="$1" dest="$2" sha="$3"
  if [ ! -f "$dest" ]; then
    log "Downloading $(basename "$dest")"
    curl -fL --retry 3 --connect-timeout 20 -o "$dest.part" "$url"
    mv "$dest.part" "$dest"
  fi
  printf '%s  %s\n' "$sha" "$dest" | sha256sum -c - >/dev/null || die "checksum mismatch: $dest"
}

download \
  "https://github.com/MorpheApp/morphe-desktop/releases/download/v${MORPHE_VERSION}/morphe-desktop-${MORPHE_VERSION}-all.jar" \
  "$MORPHE_JAR" "$MORPHE_SHA256"
download \
  "https://github.com/tikkamasalla/stremio-morphe-patches/releases/download/v${PATCHES_VERSION}/patches-${PATCHES_VERSION}.mpp" \
  "$PATCHES_MPP" "$PATCHES_SHA256"

PKG=""
VERSION=""
ABI=""
if [ -n "$AAPT" ]; then
  BADGING="$("$AAPT" dump badging "$APK" 2>/dev/null || true)"
  PKG="$(printf '%s\n' "$BADGING" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)"
  VERSION="$(printf '%s\n' "$BADGING" | sed -n "s/^package:.* versionName='\([^']*\)'.*/\1/p" | head -1)"
  ABI="$(printf '%s\n' "$BADGING" | sed -n "s/^native-code: '\([^']*\)'.*/\1/p" | head -1)"
fi
[ -z "$PKG" ] || [ "$PKG" = "com.stremio.one" ] || die "not the official Stremio TV package (found $PKG)"

case "$VERSION" in
  1.6.12|1.10.4|1.12.0) ;;
  "") log "Could not detect the Stremio version; continuing" ;;
  *) log "Warning: Stremio $VERSION is not in the supported list (1.6.12, 1.10.4, 1.12.0)" ;;
esac

if [ -z "$OUT" ]; then
  local_version="${VERSION:-unknown}"
  local_abi="${ABI:-unknown}"
  OUT="$(dirname "$APK")/Stremio-Morphe-${local_version}-${local_abi}.apk"
fi
mkdir -p "$(dirname "$OUT")"

PATCH_ARGS=("--patches=$PATCHES_MPP" "--out=$OUT")
if [ "$KEEP_DEFAULTS" -eq 1 ]; then
  if [ "$SIDE_BY_SIDE" -eq 1 ]; then
    PATCH_ARGS+=("--enable=Side-by-side install")
  else
    PATCH_ARGS+=("--disable=Side-by-side install")
  fi
else
  PATCH_ARGS+=(
    "--exclusive"
    "--enable=Intro Skip"
    "--enable=Mod settings"
    "--enable=Mod settings manifest"
  )
  if [ "$SIDE_BY_SIDE" -eq 1 ]; then
    PATCH_ARGS+=("--enable=Side-by-side install")
  fi
fi

log "Patching ${VERSION:-APK} (${ABI:-unknown ABI})"
printf 'Input : %s\nOutput: %s\n' "$APK" "$OUT"
rm -f "$OUT"
"$JAVA_BIN" -jar "$MORPHE_JAR" patch "${PATCH_ARGS[@]}" "$APK"

[ -f "$OUT" ] || die "patcher did not produce $OUT"

log "Verifying output"
if [ -n "$AAPT" ]; then
  OUT_BADGING="$("$AAPT" dump badging "$OUT" 2>/dev/null || true)"
  OUT_PKG="$(printf '%s\n' "$OUT_BADGING" | sed -n "s/^package: name='\([^']*\)'.*/\1/p" | head -1)"
  OUT_VERSION="$(printf '%s\n' "$OUT_BADGING" | sed -n "s/^package:.* versionName='\([^']*\)'.*/\1/p" | head -1)"
  OUT_ABI="$(printf '%s\n' "$OUT_BADGING" | sed -n "s/^native-code: '\([^']*\)'.*/\1/p" | head -1)"
  OUT_LABEL="$(printf '%s\n' "$OUT_BADGING" | sed -n "s/^application-label:'\([^']*\)'.*/\1/p" | head -1)"
  printf 'Package: %s\nVersion: %s\nABI    : %s\nLabel  : %s\n' "$OUT_PKG" "$OUT_VERSION" "$OUT_ABI" "$OUT_LABEL"
  if [ "$SIDE_BY_SIDE" -eq 1 ] && [ "$OUT_PKG" != "com.stremio.one.morphe" ]; then
    die "side-by-side patch did not change the package to com.stremio.one.morphe"
  fi
fi

if [ -n "$APKSIGNER" ]; then
  "$APKSIGNER" verify --print-certs "$OUT" 2>&1 | grep -E 'Signer #1 certificate (DN|SHA-256)' || true
fi

if [ "$INSTALL" -eq 1 ]; then
  command -v "$ADB_BIN" >/dev/null 2>&1 || die "adb not found"
  if [ "$SIDE_BY_SIDE" -eq 0 ]; then
    die "--replace output uses com.stremio.one; uninstall the official app first and install the APK manually"
  fi
  if [ -n "$INSTALL_SERIAL" ]; then
    log "Installing to $INSTALL_SERIAL"
    "$ADB_BIN" -s "$INSTALL_SERIAL" install -r "$OUT"
  else
    log "Installing to the first connected adb device"
    "$ADB_BIN" install -r "$OUT"
  fi
fi

cat <<EOF

Done: $OUT

On the TV:
  1. Open "Stremio Morphe" (side-by-side build) and sign in.
  2. Add your addons again; the side-by-side package has separate app data.
  3. Stremio Settings -> Mod settings (top row, or MENU on the remote).
  4. Enable Intro Skip; choose Manual or Auto.
  5. Test an episode with known IntroDB timestamps.

The official Stremio app is untouched when using side-by-side (the default).
EOF
