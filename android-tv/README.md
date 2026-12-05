# Android TV: patched Stremio with Skip Intro

A normal Stremio addon **cannot** add a Skip Intro button or seek the player.
The addon protocol has catalogs, metadata, streams and subtitles; its `player`
resource only *receives* play/pause/stop/currentTime events, and the response is
ignored. That is why the reliable way to get a real Skip Intro button on an
Android TV is a **patched Stremio client**, not an addon.

This directory builds **Stremio Morphe**: the official Stremio Android TV APK
patched with:

- **Intro Skip** — IntroDB, AniSkip, TheIntroDB, IntroDB.app, SkipDB, embedded
  chapters, and optional on-device fingerprint lookahead
- **Mod settings** — a settings screen for the patch options
- **Side-by-side install** — package `com.stremio.one.morphe`, label
  **Stremio Morphe**, so the official app remains installed

The build is reproducible with **Morphe Desktop** and the
[tikkamasalla/stremio-morphe-patches](https://github.com/tikkamasalla/stremio-morphe-patches)
bundle. Neither the official APK nor the patched APK is stored in this repo.

## Tested configuration

| Item | Value |
|---|---|
| TV OS | Android TV 14 |
| CPU | `armv7l` / `armeabi-v7a` |
| Stremio TV | **1.10.4** (versionCode `31048580`) |
| Patched package | `com.stremio.one.morphe` |
| Label | Stremio Morphe |
| Patches | Intro Skip, Mod settings, Mod settings manifest, Side-by-side install |
| Result | Installed and launched via ADB; no crash |

The upstream patch source also supports Stremio TV **1.6.12** (best-supported:
exact seeks and progress-bar marks) and **1.12.0**. On 1.10.4/1.12.0 skips snap
to keyframes and the progress bar does not show skip marks.

## Requirements

- Java **21+** on the build machine (Java 25 tested)
- `curl`, `unzip`/`zip` available for the patcher
- The official Stremio TV APK for the target ABI
- Optional: `adb` and a connected Android TV for installation
- Optional: Android SDK build-tools for `aapt`/`apksigner` verification

The script downloads pinned, checksum-verified tools into
`~/.cache/stremio-morphe`:

- Morphe Desktop `2.6.3`
- `stremio-morphe-patches` `1.8.2`

## Get the official APK

For the tested build, Stremio publishes a direct official APK:

```text
https://dl.strem.io/android/v1.10.4-androidTV/com.stremio.one-1.10.4-31048580-armeabi-v7a.apk
```

Check the TV architecture first:

```bash
adb shell getprop ro.product.cpu.abilist
# armeabi-v7a,armeabi  -> use the armeabi-v7a APK
# arm64-v8a,...        -> use the arm64-v8a APK
```

Check the installed Stremio version:

```bash
adb shell dumpsys package com.stremio.one | grep versionName
```

Alternatively, pull the installed APK (single-APK installs only):

```bash
adb shell pm path com.stremio.one
adb pull /data/app/.../base.apk stremio-tv.apk
```

For split/bundle installs, use the official APK/APKMirror bundle instead of
pulling only `base.apk`.

## Build and install

```bash
cd android-tv
chmod +x patch-stremio.sh

./patch-stremio.sh \
  "$HOME/Projects/stremio-arm/com.stremio.one-1.10.4-31048580-armeabi-v7a.apk" \
  --out "$HOME/Projects/stremio-arm/Stremio-Morphe-1.10.4-armeabi-v7a.apk" \
  --install
```

What it does:

1. Downloads Morphe Desktop and the patch bundle into the cache.
2. Checks the input package is `com.stremio.one`.
3. Applies **only** Intro Skip, Mod settings, Mod settings manifest, and
   Side-by-side install (`--exclusive`). Use `--keep-defaults` to include all
   upstream default patches.
4. Verifies the output package is `com.stremio.one.morphe`.
5. Optionally installs it over ADB.

Useful flags:

```bash
--keep-defaults       # all default Morphe patches (auto-pick, track memory, ...)
--replace             # com.stremio.one, requires uninstalling official (data loss)
--install=<serial>    # install to a specific adb device
```

The output APK is signed by Morphe's default key. Keep the patched APK for
future updates; a build signed by a different key will not install over it.

## First run on the TV

1. Open **Stremio Morphe** from the Android TV app row.
2. Sign in with your Stremio account.
3. Add your addons again. The side-by-side package has separate app data, so
   the official app's local addons/settings are not shared.
4. Open **Stremio Settings**. On 1.10.4, select **Mod settings** from the top
   row (or press **MENU** on the remote).
5. Enable **Intro Skip**. Choose **Manual** (show a button) or **Auto**.
6. Test an episode that has timestamps, e.g. one covered by IntroDB/AniSkip.
   The Skip Intro button should appear during the intro and seek to its end.

The official Stremio app remains installed and untouched.

## Supported versions and trade-offs

| Stremio TV | Status | Notes |
|---|---|---|
| 1.6.12 | Best-supported | Exact seeks and progress-bar skip marks |
| 1.10.4 | Supported | Skips snap to keyframes; no progress marks |
| 1.12.0 | Supported | Skips snap to keyframes; no progress marks |

Other Stremio TV versions may fail fingerprint checks. Do not force a patch
onto an unsupported build unless you are prepared to test it.

## Why not an addon?

- A Stremio addon cannot seek or draw UI.
- The `player` resource receives `start`/`pause`/`stop` and `currentTime`, but
  Stremio ignores the response.
- An addon can only **cut segments out of a stream** (HLS proxy/file remux),
  which is automatic skipping, not a button. See
  [TheIntroDB/stremio-skip-addon](https://github.com/TheIntroDB/stremio-skip-addon)
  and [IntroHater](https://github.com/introhaterapp/IntroHater) for that route.
- A patched client has direct access to the player and can show a real Skip
  Intro button on Android TV.

## Credits and licensing

- [Morphe Desktop](https://github.com/MorpheApp/morphe-desktop) — Apache-2.0
- [stremio-morphe-patches](https://github.com/tikkamasalla/stremio-morphe-patches)
  — GPLv3. The script downloads the published patch bundle; it is not
  redistributed here.
- IntroDB, AniSkip, TheIntroDB, SkipDB and the other timestamp sources are
  queried by the patches.
- The scripts in this directory are MIT-licensed like the rest of this project.
