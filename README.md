# Canette - means duckling in French

Automatic music ducking and a compact floating mini-remote for **DaVinci Resolve Studio** on Windows.

Canette monitors Resolve's playback state, smoothly ducks or pauses your music whenever your timeline plays, and restores volume automatically when playback stops—so you can hear dialogue, SFX, and pacing clearly without leaving your cut.

---

## Features

- **Timeline-Synced Audio Ducking ("Turn down")** — Automatically fades your music down (`0–80%`, default `20%`) when Resolve plays and restores your exact pre-duck Windows Volume Mixer level after a brief `350 ms` release hold.
- **Auto-Pause Mode ("Pause")** — Pauses your music while the timeline plays and resumes only if Canette was the one that paused it (never unpauses music you paused manually).
- **Bypass Mode ("Leave alone")** — Keeps music playing uninterrupted during visual-only edits.
- **Supported Players & Smart Auto-Follow** — Targets **Spotify**, **Apple Music**, and **YouTube Music** (dedicated desktop apps + Chrome/Edge/Firefox/Brave/Chromium PWAs), prioritizing active playback (`Spotify > Apple Music > YouTube Music App > Browser > Other`) or letting you pin a specific session.
- **Scrub, Render & Crash Protection** — Filters out mouse-drag timeline scrubbing, suppresses ducking during Deliver renders (`RenderStart` / `RenderStop`), and restores music volume automatically via a native stdio EOF failsafe if the panel or Resolve exits.
- **Optional Source Viewer Audio Detection** — Uses `Resolve.exe`'s live WASAPI peak meter so Source Viewer / Media Pool audio previews can also trigger ducking.
- **Built-In Mini-Remote** — Compact always-on-top Resolve-dark floating panel with live track title/artist, player target selector, **Previous / Play-Pause / Next** controls, and real-time status footer.

---

## Requirements & Caveats

- **DaVinci Resolve Studio on Windows**: Workflow Integration plugins and external scripting require **DaVinci Resolve Studio** (not the free edition). Tested for Resolve Studio 19–20.0 (sync API) and 20.1+ (Promises API + Electron 36).
- **Browser / PWA Audio Caveat**: Windows Core Audio (`WASAPI` `ISimpleAudioVolume`) attenuates volume per process rather than per browser tab. When targeting YouTube Music inside Chrome, Edge, Firefox, or a Chromium PWA, ducking lowers audio for that entire browser process. Dedicated desktop clients (`Spotify.exe`, `AppleMusic.exe`, standalone YouTube Music apps) duck independently.
- **Floating Panel**: DaVinci Resolve Workflow Integration plugins open as floating Electron windows rather than docking into native Edit/Cut panel bays; use the pin button in the header to keep Canette floating above Resolve.

---

## Windows Installation

### Option 1: From a Release Zip (`canette-win-x64.zip`)

Download `canette-win-x64.zip` from **GitHub Actions** / **Releases** (built via [`.github/workflows/build-windows.yml`](.github/workflows/build-windows.yml)), unzip it, quit DaVinci Resolve Studio, open **PowerShell as Administrator**, and run:

```powershell
.\install.ps1
```

### Option 2: Build & Install from Source

**Prerequisites on Windows:**
- [Node.js 20+](https://nodejs.org/)
- [Rust toolchain](https://rustup.rs/) (`stable-x86_64-pc-windows-msvc` with Visual Studio Build Tools)

```powershell
git clone https://github.com/homeassistantnerd/Cannete.git
cd Cannete
# Quit DaVinci Resolve Studio, then run PowerShell as Administrator:
.\scripts\install.ps1
```

`install.ps1` compiles `canette-helper.exe`, bundles the Electron/Vite plugin, automatically locates Blackmagic's `WorkflowIntegration.node` from your Resolve Studio installation (`%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\Developer\Workflow Integrations\Examples\SamplePlugin\WorkflowIntegration.node`), installs everything into:

```text
%PROGRAMDATA%\Blackmagic Design\DaVinci Resolve\Support\Workflow Integration Plugins\com.canette.resolve
```

If `WorkflowIntegration.node` is in a custom location, pass `-ResolveNodePath "<path>"`.

### Launch in DaVinci Resolve Studio

Open a project and timeline, then open:

```text
Workspace > Workflow Integrations > Canette
```

### Uninstall

Run in **PowerShell as Administrator**:

```powershell
.\scripts\uninstall.ps1
```

---

## Architecture

```text
DaVinci Resolve Studio
  └── WorkflowIntegration.node (sync 19-20.0 / async 20.1+ + RenderStart/RenderStop)
        ↕
Canette Electron Plugin (src/electron/ + src/renderer/)
  ├── PlaybackDetector & DuckingController (src/core/)
  └── HelperClient (NDJSON stdio + auto-restart)
        ↕
canette-helper.exe (native/canette-helper/ — Rust windows-rs)
  ├── WinRT GSMTC (Spotify / Apple Music / YT Music / Browsers + media controls)
  ├── COM WASAPI (ISimpleAudioVolume smooth fades + Resolve.exe peak meter)
  └── Win32 Input (GetAsyncKeyState mouse-scrub guard) + EOF volume-restore failsafe
```

- **`src/core/`** — Pure, platform-agnostic TypeScript state machine (`types.ts`, `playbackDetector.ts`, `duckingController.ts`).
- **`src/electron/`** — Resolve Workflow Integration host (`main.ts`, `preload.ts`, `resolveAdapter.ts`, `helperClient.ts`, `settingsStore.ts`).
- **`src/renderer/`** — Offline Vite UI + interactive browser preview (`mockBridge.ts` with a live Resolve Simulator).
- **`native/canette-helper/`** — Zero-dependency Rust native Windows helper (`protocol.rs`, `classifier.rs`, `fade.rs`, `windows/{wasapi,gsmtc,input}.rs`).
- **`plugin/`** — Resolve `manifest.xml` and runtime `package.json`.
- **`scripts/`** — Plugin packager (`stage-plugin.mjs`) and PowerShell installer/uninstaller (`install.ps1`, `uninstall.ps1`).

---

## Development & Testing

```bash
npm install
npm run preview   # Launch UI + interactive Resolve Simulator at http://127.0.0.1:4173
npm run typecheck # Run TypeScript strict typecheck
npm test          # Run Vitest suite (28 tests)
npm run build     # Bundle Electron main/preload + Vite UI into dist/com.canette.resolve/

# Rust helper tests & Windows SDK check
cargo test --manifest-path native/canette-helper/Cargo.toml
cargo check --manifest-path native/canette-helper/Cargo.toml --target x86_64-pc-windows-msvc
```
