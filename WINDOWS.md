# Stremio Download Manager on Windows

This is a Windows port of the Linux tool in this repository. Stremio's Windows
shell uses WebView2 (Chromium/Edge) instead of QtWebEngine, so the original
`/usr/bin/stremio` launcher and `/proc` process discovery do not apply. The
injector, download daemon, dashboard and Skip Intro logic are the same.

## What gets installed

Everything is user-local; no administrator rights are needed.

| Path | Purpose |
| --- | --- |
| `%LOCALAPPDATA%\Programs\stremio-dm` | program files, private Node 22 runtime and `.cmd` shims |
| `%APPDATA%\stremio-dm\config.json` | settings |
| `%LOCALAPPDATA%\stremio-dm` | download queue, logs, PID/debug files |
| `%USERPROFILE%\Downloads\Stremio` | default download folder |

Shortcuts created:

- **Stremio (Download Manager)** on the desktop and in the Start Menu folder
  *Stremio Download Manager* — starts Stremio with the bridge and the injector.
- **Stremio Downloads** — opens the dashboard at <http://127.0.0.1:8790>.

The installer repoints the existing **Stremio** shortcuts (Desktop and Start
Menu) to the launcher, so the normal icon starts the bridged app. The originals
are kept in `%LOCALAPPDATA%\Programs\stremio-dm\shortcut-backups`; run
`restore-stremio-shortcuts.ps1` there to put them back. Stremio updates can
recreate the Start Menu shortcut and point it at `stremio-shell-ng.exe` again;
re-run `install-windows.ps1` (or `stremio-dm.cmd install`) after an update to
repoint it. Clicking the icon while Stremio is already open raises its window.

## How it works

The launcher starts `stremio-shell-ng.exe` with
`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=<port>`, waits
for the DevTools endpoint on `127.0.0.1`, and attaches the injector over the
DevTools protocol. The daemon finds Stremio's streaming server on
`127.0.0.1:11470-11490` and downloads through it.

The Windows shell is the new React frontend (`web.stremio.com`), which does not
expose Angular. The userscript therefore has a second adapter:

- **Download** — stream rows are anchors whose `#/player/...` link carries the
  encoded stream descriptor; it is decoded with the app's own
  `window.core.decodeStream`.
- **Skip Intro** — the desktop shell plays video with native mpv, not an HTML5
  `<video>`. The injector reaches the shell transport through the React tree and
  uses the same `mpv-prop-change` / `mpv-set-prop` protocol as Stremio itself to
  read time/duration and seek.

## Usage

1. Start Stremio from the normal **Stremio** icon (or **Stremio (Download Manager)**).
2. Right-click a stream and choose **Download** (or **Open Downloads**).
3. Open the dashboard from the **Stremio Downloads** shortcut.

Skip Intro / Recap / Credits appear in the player when IntroDB or AniSkip has
timestamps for the current title.

### Command line

```bat
set SDM=%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd
%SDM% status
%SDM% doctor
%SDM% list
%SDM% open
%SDM% restart --yes
```

## Troubleshooting

- **Stremio was started without the bridge** — close it and start it from the
  **Stremio (Download Manager)** shortcut, or run `stremio-dm.cmd restart --yes`.
  The shortcut already restarts an unbridged instance automatically.
- **No Download item** — run `stremio-dm.cmd doctor`; the DevTools bridge must be
  open and the injector running. Reload the Stremio page once after updating files.
- **Ports** — the daemon uses `8790`; the DevTools port is chosen from
  `9222-9299` and stored in `%LOCALAPPDATA%\stremio-dm\debug.json`.
- **Logs** — `%LOCALAPPDATA%\stremio-dm\daemon.log` and `injector.log`.

## Security note

The WebView2 DevTools port is bound to `127.0.0.1` but has no authentication.
While Stremio runs through this launcher, any local process that can connect to
that port can control the page. Close Stremio when you do not need it. The
daemon also binds to `127.0.0.1` only and rejects non-local hosts and origins.

## Uninstall

```bat
%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd uninstall          :: keep downloads/state
%LOCALAPPDATA%\Programs\stremio-dm\stremio-dm.cmd uninstall --purge  :: remove everything
```

Or run `scripts\uninstall-windows.ps1` (add `-Purge` to remove state and config).
