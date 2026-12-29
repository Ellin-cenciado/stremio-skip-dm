# Stremio Download Manager

A small, self-contained companion for the Stremio desktop app on Linux and
Windows. It adds a **Download** item to the right-click menu of every stream row,
downloads the selected stream in the background with progress, pause/resume and a
local dashboard, and adds **Skip Intro / Recap / Credits** buttons driven by
community timestamp databases.

The menu item is rendered with Stremio's own context-menu component on Linux, so
it matches the rest of the UI; on Windows it uses a matching local menu.

![Stremio Download Manager dashboard](docs/dashboard.png)

## Windows

Windows Stremio runs the WebView2 shell (`stremio-shell-ng.exe`) with the new
React frontend, so it uses a platform adapter instead of the QtWebEngine
injection. The launcher enables the WebView2 DevTools bridge, the injector
decodes stream rows from their player links, and Skip Intro drives the native
mpv player directly.

**Requirements:** Windows 10/11 with the regular Stremio for Windows (WebView2
build). Node.js is **not** required — the installer bundles a private Node 22
runtime.

**Install from a checkout:**

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-windows.ps1
```

This installs to `%LOCALAPPDATA%\Programs\stremio-dm` and creates two shortcuts
on the Desktop and in the Start Menu:

- **Stremio (Download Manager)** — starts Stremio with the bridge, daemon and
  injector. Clicking it while Stremio is already open raises the window.
- **Stremio Downloads** — opens the dashboard at <http://127.0.0.1:8790>.

The installer also repoints your existing **Stremio** Desktop and Start Menu
shortcuts to `%LOCALAPPDATA%\Programs\stremio-dm\launch.cmd`, keeping the
originals in `shortcut-backups`. Stremio updates may reset the Start Menu
shortcut and start the app without the bridge; re-run the installer (or
`stremio-dm.cmd install`) after an update.

**Use:** start Stremio from the launcher, open a movie/show, and right-click a
stream → **Download**. The dashboard, queue and logs live under
`%LOCALAPPDATA%\stremio-dm`; downloads go to `%USERPROFILE%\Downloads\Stremio`.
The CLI is `%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd`:

```bat
%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd status
%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd doctor
```

**Uninstall** (keeps downloads and queue):

```bat
%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd uninstall
```

Add `--purge` to remove settings and queue as well.

See [WINDOWS.md](WINDOWS.md) for install paths, how the adapter works,
troubleshooting and restoring original shortcuts.

## What it does

- **Right-click any stream** in Stremio's stream picker and choose **Download**.
- **Direct / debrid streams** (e.g. Torrentio → TorBox, Real-Debrid, direct MP4/MKV)
  are downloaded over HTTP with `Range` support, so pause/resume works.
- **Torrent streams that expose an info hash** are downloaded through Stremio's own
  streaming server, so Stremio's trackers, DHT, peer search and cache settings are reused.
- Files are written to `~/Downloads/Stremio` (configurable) and keep the original
  filename.
- A local dashboard shows progress, speed, ETA, peers, pause/resume/cancel/retry,
  open-folder and delete-file actions.
- A CLI covers the same operations, plus magnet / `.torrent` / direct URL adding.
- **Skip Intro**, **Skip Recap** and **Skip Credits** buttons appear in the player
  when the current episode/movie has timestamps in [IntroDB](https://introdb.app),
  with an [AniSkip](https://aniskip.com) fallback for anime.
- An **Android TV** build workflow and a side-by-side **Android phone** build of a
  patched Stremio APK with a real Skip Intro button; see
  [android-tv/README.md](android-tv/README.md).
- Everything is user-local. No root, no npm dependencies, no external torrent client.

## Linux requirements

- Linux with Stremio installed either as the **native QtWebEngine build** at
  `/usr/bin/stremio`, or as the **Flatpak** `com.stremio.Stremio` from Flathub.
  The launcher auto-detects which one is present (native wins when both are
  installed; force one with `--backend native|flatpak`, see below).
- Node.js **22 or newer** (`/usr/bin/node` is fine). No `npm install` is needed.
- Stremio must be started through `stremio-dm launch` (or the installed desktop
  entry) so that the debug bridge is enabled. For the Flatpak build the
  launcher runs `flatpak run` with WebKit's HTTP inspector server enabled
  (`WEBKIT_INSPECTOR_HTTP_SERVER`) instead of the QtWebEngine variable.
- **Native Linux playback helpers (build dependencies):** `g++`, `pkg-config`,
  Qt5 QML development headers (`qt5-qtdeclarative-devel` on Fedora),
  `mpv-devel`, and the X11 development headers (`libX11-devel`). On first launch
  `stremio-dm` builds two small `LD_PRELOAD` helpers from `native/linux/` into
  `~/.local/share/stremio-dm/native/`:
  - `libsdm-qtfix-qml.so` makes Stremio's transparent QtWebEngine background
    actually propagate to the embedded player, so the **white overlay is removed**
    instead of forcing a separate MPV window;
  - `libsdm-qtfix-mpv.so` passes the X11 display to libmpv's render context so
    **VA-API zero-copy** works in the embedded player.
  The launcher also uses `QT_XCB_GL_INTEGRATION=xcb_egl` so Mesa provides an EGL
  OpenGL context (required for libmpv's VA-API dmabuf interop). No separate video
  window is used; the video, Stremio controls, subtitles and Skip Intro all stay
  in the main Stremio window.
- On Wayland, XWayland must be available. `stremio-dm` launches Stremio through
  XWayland by default (`stremioPlatform: "xcb"`). The QML/video helpers apply to
  the native QtWebEngine build; the Flatpak sandbox is not patched by them. Use
  `--qt-platform wayland` only if you want to opt out of XWayland (EGL is then
  provided natively, but the mpv X11-display helper still needs XWayland's
  `DISPLAY` for VA-API).

## Linux install

```bash
cd stremio-download-manager
./install.sh
```

This installs:

- `~/.local/bin/stremio-dm` (CLI)
- `~/.local/share/applications/smartcode-stremio.desktop` — the normal **Stremio**
  launcher, now pointing at `stremio-dm launch`. With the Flatpak build selected
  it is installed as `com.stremio.Stremio.desktop` instead, shadowing Flatpak's
  exported launcher so the usual **Stremio** icon gets the bridge.
- `~/.local/share/applications/stremio-dm.desktop` — the dashboard
- `~/.local/share/icons/hicolor/scalable/apps/stremio-dm.svg`

If Stremio is already running, restart it once to enable the bridge:

```bash
stremio-dm restart --yes
```

After that, start Stremio from the **Stremio** application launcher as usual.
The launcher enables a local DevTools port and starts the injector automatically.

> If you normally start Stremio from a custom panel/desktop shortcut, change its
> command to `stremio-dm launch` (or use the installed **Stremio** entry).
> Starting `/usr/bin/stremio` (or `flatpak run com.stremio.Stremio`) directly
> bypasses the download bridge.

Both installs can coexist. The backend used at launch time is auto-detected
(native first), or pinned with `--backend native|flatpak` — for example
`stremio-dm launch --backend flatpak`, or persistently in
`~/.config/stremio-dm/config.json` as `"backend": "flatpak"`. The Flatpak
app-id, version and engine (WebKitGTK for 1.x, QtWebEngine for legacy 4.x)
are detected from `flatpak list`.

## Usage

1. Open any movie/show in Stremio and wait for the stream list.
2. **Right-click a stream row**.
3. Choose **Download**.
4. Watch it in the dashboard:

```bash
stremio-dm open
```

The menu also has **Open Downloads** and, for torrent streams, **Copy magnet link**.

### Skip Intro

Open the player as usual. When the current title/episode has known timestamps, a
pill button appears in the bottom-right corner of the embedded player:

- **Skip Intro** — seeks to the end of the opening
- **Skip Recap** — seeks past a “previously on” segment
- **Skip Credits** — seeks to the end of the credits

It uses:

- **[IntroDB](https://introdb.app)** (`api.introdb.app`) via the IMDb id plus
  `season`/`episode` (or `is_movie=true`). No API key.
- **[AniSkip](https://aniskip.com)** as a fallback for anime that has no IntroDB
  entry. Kitsu → MAL mapping is resolved automatically when needed.

Lookups go through the local injector (IntroDB does not allow
`app.strem.io` as a browser origin) and are cached for six hours. Nothing is sent
except the title's IMDb/MAL/Kitsu id, season and episode. Buttons only appear while
the player is open and the playback position is inside a segment. If a title has no
timestamps in either database, no button appears.

The current show is a verified example: IntroDB returns
`intro 01:25.980–02:55.570` and `outro 31:59.440–33:30.432` for
`tt30971467` S1E1. **Skip Intro** was tested by seeking to 100s and clicking;
it jumped to 175.827s. **Skip Credits** was tested from 1925s and jumped to
2009.932s.

### Dashboard

The dashboard is served at <http://127.0.0.1:8790>. It can:

- add magnets, info hashes, `.torrent` files and direct URLs;
- inspect a torrent and choose individual files;
- pause, resume, cancel, retry, remove and reveal downloads;
- change the download folder, concurrency and pinned Stremio server.

### CLI

```bash
stremio-dm launch                 # start Stremio with the download bridge
stremio-dm restart --yes          # restart Stremio to enable the bridge
stremio-dm status                 # daemon + bridge status
stremio-dm doctor                 # diagnose the install

stremio-dm add 'magnet:?xt=urn:btih:…'
stremio-dm add ./something.torrent --all
stremio-dm add https://example.com/video.mp4 --name video.mp4
stremio-dm list
stremio-dm pause <id>
stremio-dm resume <id>
stremio-dm cancel <id>
stremio-dm rm <id> --delete-file
stremio-dm files 'magnet:?xt=urn:btih:…'
stremio-dm servers
```

Global options: `--port`, `--server`, `--dir`, `--debug-port`, `--backend`
(auto/native/flatpak), `--json`, `--out`.

## Android TV (patched Stremio)

A standard Stremio addon cannot add a Skip Intro button or seek the player:
the addon protocol only supplies catalogs, metadata, streams and subtitles, and
its `player` resource is receive-only. For Android TV the reliable route is a
**patched Stremio client**. This repo includes a reproducible Morphe build of
the official Stremio TV APK with Intro Skip, Mod settings and a side-by-side
**Stremio Morphe** package.

Tested on Android TV 14 / armv7l with Stremio TV **1.10.4** (armeabi-v7a):
the official APK is patched to `com.stremio.one.morphe`, installed alongside
the original app, and launches with IntroDB/AniSkip skip support.

```bash
cd android-tv
./patch-stremio.sh /path/to/com.stremio.one-1.10.4-31048580-armeabi-v7a.apk --install
```

See [android-tv/README.md](android-tv/README.md) for APK acquisition, supported
versions (1.6.12, 1.10.4, 1.12.0), side-by-side details and the on-TV setup.
The patch bundle is downloaded from its upstream GPLv3 project.

A side-by-side **Android phone** build (`com.stremio.one.morphe`, phone UI,
arm64-v8a) was previously shipped as a prebuilt APK under `build/`; the
prebuilt APKs have been removed from the repo (the TV APK is published as the
`v1.10.4-morphe` release asset, and the phone APK remains in git history
before this change). It is patched from Stremio phone **2.6.1**, which is outside the
upstream tested list (2.4.0/2.5.0), and was smoke-tested on a Moto G32; see
[android-tv/README.md#phone-build-android-phones](android-tv/README.md#phone-build-android-phones)
for the disclaimer and install steps.

## How it works (Linux)

```
Stremio (QtWebEngine / WebKitGTK)
  └─ right-click handler injected with the DevTools protocol
       └─ Runtime binding ──► injector (Node)
                                └─ POST /api/streams/download ──► daemon
                                                                     ├─ direct/debrid URL: HTTP Range download
                                                                     └─ infoHash: Stremio streaming server /<ih>/<idx>
```

- The launcher starts the detected Stremio build with a loopback debug port
  and writes the port to `~/.local/state/stremio-dm/debug.json`. Native and
  legacy (4.x) Flatpak builds get `QTWEBENGINE_REMOTE_DEBUGGING=127.0.0.1:<port>`
  (passed to the sandbox with `flatpak run --env=...`); the current (1.x)
  Flatpak shell is GTK4/WebKitGTK and gets
  `WEBKIT_INSPECTOR_HTTP_SERVER=127.0.0.1:<port>` instead. The current Flatpak
  is launched **without** its `--dev` flag: that opens WebKit's local inspector
  window, which suppresses the remote session's `Target.targetCreated` events
  the injector needs to attach.
- `stremio-dm inject` connects to the page through the DevTools protocol,
  installs the userscript with `Page.addScriptToEvaluateOnNewDocument` and adds a
  `Runtime.addBinding` bridge. The userscript never needs to make cross-origin HTTP
  requests: it sends a message over the binding, and the injector forwards it to the
  daemon.
- WebKit's inspector protocol differs from Chromium's in two ways the injector
  adapts to: the page is a *multiplexing* target, so commands are wrapped in
  `Target.sendMessageToTarget` for the page sub-target announced by
  `Target.targetCreated` (targets are discovered from the HTML listing at
  `GET /`, there is no `/json` endpoint); and there is no `Runtime.addBinding`,
  so script injection uses `Page.setBootstrapScript` and page→injector messages
  are drained by polling a userscript outbox with `Runtime.evaluate`. Replies
  still travel over the injector, so the page never gets daemon access.
- The Linux launcher builds the two helpers from `native/linux/` (once, cached by
  source mtime), sets `QT_XCB_GL_INTEGRATION=xcb_egl` for native xcb launches,
  and prepends the helper libraries to `LD_PRELOAD`. The QML helper reads
  Stremio's embedded `qrc:/main.qml` and `autoupdater.js`, injects
  `layer.enabled: true` plus a 1 s timer that re-applies the transparent
  background (`black` → `transparent`), and writes the patched copy to
  `~/.cache/stremio-dm/qml-shell/`. The mpv helper wraps
  `mpv_render_context_create` and appends `MPV_RENDER_PARAM_X11_DISPLAY` from
  `DISPLAY`, enabling VA-API zero-copy inside the embedded player.
- On the legacy Linux QtWebEngine shell the userscript re-wraps `ipc.send`
  whenever Stremio calls `initShellComm()` and installs the real Qt WebChannel
  transport (wrapping only the initial no-op send is silently lost). It enables
  Stremio's hardware decode (`hwDec=true`), clears the old
  `mpvSeparateWindow` workaround (`false`), and rewrites `hwdec=yes` to
  `hwdec=vaapi`. Windows/WebView2, macOS and the new React/WebKitGTK shell are
  not affected.
- The Flatpak build shares the host network namespace (`--share=network` in its
  manifest), so its loopback debug port and its streaming server on
  `127.0.0.1:11470-11490` are reachable from the host-side daemon exactly like
  the native build. Removing that permission (e.g. with a Flatpak override)
  breaks both the bridge and torrent downloads.
- The right-click menu reuses Stremio's own `contextMenu` Angular service, so it
  looks native and gets the same styling and dismissal behaviour.
- Stream data is read from the Angular scope (`streamItem.stream`): `url`,
  `infoHash`, `fileIdx`, `fileMustInclude`, `behaviorHints.filename`, etc.
- For torrents, the daemon calls the streaming server's
  `POST /<infoHash>/create`, reads the file list, and downloads
  `GET /<infoHash>/<fileIdx>` with HTTP Range requests. This reuses Stremio's peer
  discovery and its configured speed/cache limits.
- For direct/debrid URLs, the daemon downloads with `fetch`, follows redirects,
  resumes with `Range` and verifies the final size.

The daemon does **not** call `/:infoHash/remove` automatically: removing an engine
could interrupt a stream that is currently playing in Stremio. Idle engines are
cleaned up by Stremio itself.

## Files and paths (Linux)

| Path | Purpose |
| --- | --- |
| `~/.config/stremio-dm/config.json` | settings |
| `~/.local/state/stremio-dm/state.json` | download queue |
| `~/.local/state/stremio-dm/daemon.log` | daemon log |
| `~/.local/state/stremio-dm/injector.log` | injector log |
| `~/.local/state/stremio-dm/torrents/` | uploaded `.torrent` files |
| `~/.local/share/stremio-dm/native/` | built QtWebEngine/libmpv preload helpers |
| `~/.cache/stremio-dm/qml-shell/` | patched runtime QML + `qtfix.log` |
| `~/Downloads/Stremio/` | default download folder |

## Troubleshooting (Linux)

```bash
stremio-dm doctor
stremio-dm status
tail -n 50 ~/.local/state/stremio-dm/injector.log
tail -n 50 ~/.local/state/stremio-dm/daemon.log
```

- **"Bridge: not connected"**: Stremio was probably started normally, without the
  launcher. Run `stremio-dm restart --yes` once.
- **Right-click does nothing**: make sure the page shows the injected flag:
  `stremio-dm doctor` should list `Injector: running`. If you updated the code,
  restart the injector (or `stremio-dm restart --yes`).
- **"No Stremio streaming server found"**: start Stremio; the daemon scans
  `127.0.0.1:11470-11490`. Pin a server with `--server http://127.0.0.1:11472`.
- **Torrent metadata timeout**: the torrent may have no peers. Try another stream
  or a debrid/direct row.
- **White video / audio only (Linux QtWebEngine)**: the video is playing underneath
  a white rectangle painted by Stremio's transparent `WebEngineView`. Current
  `stremio-dm` removes that overlay in the embedded player using the QML helper
  (`libsdm-qtfix-qml.so`). Make sure Stremio is started through `stremio-dm launch`
  (or the desktop entry), that the helpers exist in
  `~/.local/share/stremio-dm/native/`, and check
  `~/.cache/stremio-dm/qml-shell/qtfix.log` for `wrote patched QML`. If the helpers
  did not build, install `g++`, `pkg-config`, `qt5-qtdeclarative-devel`,
  `mpv-devel` and `libX11-devel`, then run `stremio-dm restart --yes`. A second
  MPV window should no longer appear: userscript 1.6.0 forces
  `mpvSeparateWindow=false` and clears any old setting. Use `--qt-platform
  wayland` only if you want native Wayland; the setting is persisted as
  `stremioPlatform` in `~/.config/stremio-dm/config.json`.
- **Stuttering / 10-second playback on low-end Intel laptops (software decoding)**:
  Fedora's free `libva-intel-media-driver` exposes only VP8/VP9/MPEG2 — no H.264 or
  HEVC profiles — so 1080p 10-bit HEVC falls back to software decoding. On a 2-core
  Celeron N4020 that drops to a few fps after the buffer drains.
  1. Install the full RPM Fusion nonfree driver:
     `sudo dnf swap libva-intel-media-driver intel-media-driver`
     For a rootless setup, extract its `iHD_drv_video.so` to
     `~/.local/lib/vaapi/`; `stremio-dm launch` sets `LIBVA_DRIVERS_PATH` and
     `LIBVA_DRIVER_NAME=iHD` automatically when that file exists.
     The launcher also sets `LIBVA_DRIVER_NAME=iHD` when the packaged RPM Fusion
     driver is found in `/usr/lib64/dri-nonfree/iHD_drv_video.so` (or another
     standard iHD path).
  2. On Linux, the launcher sets `QT_XCB_GL_INTEGRATION=xcb_egl` and preloads
     `libsdm-qtfix-mpv.so`, which passes the X11 display to libmpv's render
     context so VA-API dmabuf interop initializes (`Initialized VAAPI: version
     1.24` in the player log). The injector (userscript 1.6.0) turns on Stremio's
     hardware decode and rewrites MPV `hwdec=yes` to `hwdec=vaapi`. On the 600 MB
     1080p HEVC Main 10 episode `tt9054364` S1E21 the embedded player advanced
     6.006 s in 6 s with `hwdec-current=vaapi`, `vo=libmpv`, `pixelformat=vaapi`
     and about 12–13% CPU on the Celeron N4020.
  3. Keep XWayland/`xcb` enabled (the default). Userscript 1.6.0 also clears
     the old `mpvSeparateWindow` setting from previous workarounds.
  Check with `vainfo` that `VAProfileHEVCMain10` appears. The UHD 600 has **no AV1
  hardware decode**; choose H.264/HEVC streams if a video still stutters.
- **No Skip Intro button**: check `stremio-dm status` (injector running), seek into
  the intro, and confirm `stremio-dm doctor` is green. The title or episode may not
  have timestamps in IntroDB/AniSkip yet. After updating the files, reload the
  Stremio page once so the newest userscript is installed.
- **Skip timestamps are slightly off**: IntroDB data is community-contributed and
  usually refers to a specific release. Try a different release of the same
  episode; the button uses the player's actual position.
- **Orphaned servers after a restart**: `stremio-dm launch` cleans up stale
  `/opt/stremio/server.js` (or the Flatpak's `/app/libexec/stremio/server.js`)
  and `QtWebEngineProcess` children automatically when no Stremio app is
  running, and `restart` cleans up the old app's children. For the Flatpak,
  `restart` stops the sandbox with `flatpak kill com.stremio.Stremio` first;
  if a Flatpak Stremio is stuck, `flatpak kill com.stremio.Stremio` and then
  `stremio-dm launch` recovers it.
- **Flatpak: bridge does not come up**: make sure you did not remove network
  access (`flatpak override --show com.stremio.Stremio` should not unshare the
  network), and check `stremio-dm doctor` reports the Flatpak backend. Stremio's
  own logs live under `~/.var/app/com.stremio.Stremio/`. If you have both a
  native and a Flatpak install, pin the one you use with
  `stremio-dm launch --backend flatpak` (the stock Flatpak icon bypasses the
  bridge until the installer's shadowing desktop entry is used).

## Limitations

- **HLS (`.m3u8`) streams are not supported yet.** The downloader targets torrents
  and direct/debrid file URLs. A transcoded HLS row will show a clear error.
- YouTube streams (`ytId`) are not supported.
- External-only rows (`externalUrl` with no playable source) cannot be downloaded.
- The Flatpak bridge needs the app's `--share=network` permission (loopback
  debug port and streaming server). It also relies on WebKitGTK answering
  `Target.targetCreated` to remote inspector clients; if a future shell build
  opens its local inspector instead, launch reports that the DevTools endpoint
  did not appear (see Troubleshooting).
- Debrid resolve URLs can expire. A paused download resumed much later may need a
  fresh job if the provider rejects the old URL.
- Stremio's streaming server applies its own bandwidth limits to torrent downloads.
- Skip Intro depends on community timestamps. Coverage is not universal, and a
  different release/cut of an episode can have different intro timings. If there is
  no IntroDB entry and no AniSkip/MAL mapping, no button is shown.
- Skip Intro only controls Stremio's player. If you use an external player, the
  overlay is not available; timestamps that arrive after a segment has already
  ended cannot be skipped retroactively.
- The embedded Linux playback fix builds native preload helpers on first launch.
  If the build dependencies are missing, Stremio still launches, but the
  QtWebEngine white overlay and/or embedded VA-API may not work until they are
  installed. The helpers patch Stremio's QtWebEngine shell QML at runtime; if a
  future Stremio update changes the `WebEngineView` layout, check
  `~/.cache/stremio-dm/qml-shell/qtfix.log`.

## Security notes

- The daemon binds to `127.0.0.1` only and rejects non-local `Host` headers and
  foreign browser origins.
- The DevTools/inspector port (QtWebEngine's, WebView2's, or WebKitGTK's HTTP
  inspector server for the Flatpak) is also bound to `127.0.0.1`, but it has no
  authentication. While Stremio is running through the launcher, any local process
  that can connect to that port can control the Stremio page. This is the same
  trade-off as running any of those apps with remote debugging enabled; close
  Stremio when you do not need the download button.
- The injector uses a protocol binding (or, on WebKit, injector-mediated
  polling) rather than page-level HTTP, so the remote Stremio page never
  receives a token or access to the local API.

## Uninstall (Linux)

```bash
stremio-dm uninstall          # remove launchers; keep downloads and state
stremio-dm uninstall --purge  # also remove state and configuration
```

Then restart Stremio normally (without the launcher) if you no longer want the
button.

## Development

```bash
npm test                 # unit + integration tests (mock Stremio server)
npm run check            # syntax checks
node scripts/cdp-probe.js 9222   # inspect the live Stremio page
```

The tests start a mock Stremio streaming server and exercise torrent downloads,
pause/resume with `Range`, direct HTTP downloads and the local API end to end.

## License

MIT (for this tool). Stremio itself is separate software with its own license.
