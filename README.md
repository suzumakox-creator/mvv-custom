# MVV - MIDI Velocity Visualizer

> **This is mvv-custom, a fork of [omakoto/mvv](https://github.com/omakoto/mvv) that adds MIDI input over WebSocket.**
>
> **Differences from upstream**
> - MIDI can be received from a network MIDI server over WebSocket instead of Web MIDI, so MVV works on devices without Web MIDI (e.g. iPad/iPhone Safari) and without Bluetooth MIDI pairing. Received messages go through the same code path as Web MIDI input; drawing, recording and the other features are unchanged.
> - When the network input is enabled, Web MIDI is not used (no MIDI output devices in that mode).
> - Automatic reconnection, clearing of held notes/pedals on disconnect, and a small connection indicator at the top left.
> - The upstream FPS counter is shown at the top left by default (upstream hides it); `?fps=0` hides it, and `[9]`/`[F9]` still toggles it. It is independent of `probe`: showing it adds no measurement or communication. It reads `draws/frames - playbackTicks` for the last second: `draws` = frames actually drawn (each scrolls the piano roll), `frames` = animation-loop callbacks (larger than `draws` when frames above the 100 fps cap are skipped), `playbackTicks` = playback timer ticks (only while playing back a recording).
> - Optional rendering measurement: `?probe=<label>` records frame timing, scroll amount and MIDI activity and sends them to the server every 5 s (`probe` message in the protocol). Off unless the parameter is given (the FPS counter alone does not enable it); it only observes and does not change drawing. See `src/perfprobe.ts`.
> - Scroll speed (known behavior, kept as upstream): the piano roll moves a fixed whole number of pixels per drawn frame (upstream does this to avoid sub-pixel blur), so its speed follows the drawing rate. On a browser whose frame rate varies while playing (observed on an Android tablet with the display refresh rate set to automatic, about 45-78 fps), the scroll speeds up and slows down. Setting the device's refresh rate to a fixed 60 Hz made the variation acceptable in practice, so this fork does not change the drawing method. The FPS counter and `?probe=` are there to check it again if needed.
> - Changes to upstream files are limited to a few lines in `src/mvv.ts` (input switch and measurement hooks) and `src/index.html`; the rest is in `src/netconfig.ts`, `src/netinput.ts`, `src/netinput.css` and `src/perfprobe.ts`.
>
> **Using the WebSocket input**
> 1. Run a server that implements the protocol (none is included in this repository).
> 2. Open MVV once with the server address, e.g. `index.html?ws=192.168.1.10:3040` (connects to `ws://192.168.1.10:3040/midi`). The address is remembered on the device; later just open MVV.
> 3. `?ws=off` switches back to Web MIDI.
>
> The interface is specified in **[NETWORK_MIDI_PROTOCOL.md](NETWORK_MIDI_PROTOCOL.md)** (protocol version 1, with the versioning policy).
>
> To build: install TypeScript 5 globally (`npm i -g typescript@5`), then `npm run build`; the output is in `docs/`.
>
> The upstream README follows.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[MVV](https://omakoto.github.io/mvv/) is a powerful, web-based MIDI visualizer, recorder, and player designed for piano learners and musicians. It provides real-time feedback on your performance, featuring velocity visualization, pedal tracking, and chord analysis.

<p align="center">
  <a href="https://omakoto.github.io/mvv/">
    <img src="mvv-screenshot.png" alt="MVV screenshot" width="800">
  </a>
</p>

TODO: Screenshot is stale, take a new one

## ✨ Key Features

### 🎹 Real-time Visualization
- **Note Intensity:** Visualizes played notes with color-coded intensity based on MIDI velocity.
- **Chord Analysis:** Real-time chord detection and naming (powered by [Tonal](https://github.com/tonaljs/tonal)).
- **Note Names:** Toggleable note name overlays with support for both sharps (♯) and flats (♭).
- **Pedal Tracking:** Visual feedback for Damper (Sustain) and Sostenuto pedals.
- **Expression Control:** Supports expression MIDI CC (e.g., for digital wind instruments).

### ⏺️ Recording & Playback
- **MIDI Recording:** Record your performance and save it as a standard `*.mid` file.
- **MIDI Playback:** Load and play back existing MIDI files with adjustable speed (0.125x to 16x).
- **"Always Recording":** Automatically records all MIDI input for up to 20 minutes. Hit 'B' to move the recent buffer into the recording for playback or saving.
- **Trim & Sections:** Trim recordings and navigate between section markers.

### ⏱️ Advanced Metronome
- **Polyrhythm Support:** Flexible beat and sub-beat configuration.
- **Auto-Tempo:** Gradually increase or decrease tempo after a specific number of bars or seconds—perfect for practice.

### 🛠️ Customization
- **Display Toggles:** Toggle octave lines, note-off lines, and scroll speed.
- **MIDI Output:** Route MIDI playback to external hardware or software synthesizers.
- **Freeze Mode:** Pause the scroll while continuing to play for detailed analysis.

---

## 🚀 Getting Started

1.  **Open MVV:** Visit [omakoto.github.io/mvv/](https://omakoto.github.io/mvv/).
2.  **Connect MIDI:** Plug in your MIDI controller. MVV will automatically detect it.
3.  **Play:** Start playing! Your notes will appear on the roll.
4.  **Help:** Press `?` at any time to view keyboard shortcuts.

---

## ⌨️ Keyboard Shortcuts

| Key | Action |
| :--- | :--- |
| **`?`** | Show help screen |
| **`1`** | Toggle note names |
| **`2`** | Toggle ♯ / ♭ for key and chord names |
| **`3`** | Toggle octave lines |
| **`4`** | Toggle scroll speed |
| **`5`** | Toggle note-off lines |
| **`6`** | Hide screen (Video Mute) |
| **`7`** / **`Enter`** | Freeze roll pane |
| **`Space`** | Playback start / pause |
| **`R`** | Start / stop recording |
| **`B`** | Replay recent events (from "always recording" buffer) |
| **`S`** | Save current recording as `*.mid` |
| **`L`** | Load a `*.mid` file |
| **`M`** | Start / stop metronome |
| **`F`** | Toggle Fullscreen |
| **`A`** / **`Home`** | Jump to beginning |
| **`Z`** | Stop playback |
| **`←`** / **`→`** | Rewind / Fast-forward |
| **`↑`** / **`↓`** | Adjust playback speed |
| **`0`** | Reset playback speed to 1x |

*For the full list of shortcuts, press `?` in the app.*

---

## 🛠️ Development

MVV is written in TypeScript and uses `npm` for its build process.

### Prerequisites
- [Node.js](https://nodejs.org/) (latest LTS recommended)

### Setup & Build
1. Install dependencies:
   ```bash
   npm install
   ```
   *Note: `@types/webmidi` is pinned to `^2.1.0` to maintain compatibility with the native Web MIDI API. Do not upgrade to v3.*

2. Build the project:
   ```bash
   npm run build
   ```
   The compiled files will be located in the `docs/` directory, which serves as the distribution folder.

### Local Development
To start a local development server with live-reloading:
```bash
npm start
```

---

## 📄 License

This project is licensed under the MIT License - see the [LICENSE](LICENSE) file for details.
