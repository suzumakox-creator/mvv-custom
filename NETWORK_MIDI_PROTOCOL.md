# Network MIDI Protocol (mvv-custom)

This document specifies the WebSocket interface between mvv-custom (the client, in the browser)
and a **network MIDI server** that captures MIDI on some machine and sends it to browsers on the LAN.
With it, MVV can show what is played on a keyboard connected to another computer, on devices
without Web MIDI (e.g. iPad/iPhone Safari) and without Bluetooth MIDI pairing.

It documents **what the current client implementation (`src/netinput.ts`) actually does**.
It is not a general-purpose MIDI-over-network standard.

- Protocol version: **1**
- Client implementation: [`src/netinput.ts`](src/netinput.ts), [`src/netconfig.ts`](src/netconfig.ts)
- Server: not part of this repository (see [Reference server](#reference-server-not-included))

## 1. Transport

- WebSocket (RFC 6455). The client connects to the URL given by the `ws` page parameter
  (see [Client behavior](#4-client-behavior)). If only `host:port` is given, the path is `/midi`.
- All messages in both directions are **text frames containing one JSON object** with a string
  property `type`. Binary frames are not used.
- No authentication and no encryption (`ws://`). Intended for a trusted home LAN only.
  `wss://` URLs are accepted by the client if the server supports TLS.
- Each side **must ignore** messages with an unknown `type` and properties it does not know.

## 2. Server → client messages

### 2.1 `hello` (required)

Sent once, immediately after the connection is established.

```json
{ "type": "hello", "protocol": 1, "midi": { "connected": true, "portName": "Some MIDI In" } }
```

| Property | Type | Required | Meaning |
|---|---|---|---|
| `protocol` | integer | yes | Protocol version. `1` for this document. |
| `midi.connected` | boolean | yes | Whether the server currently has its MIDI input open. |
| `midi.portName` | string \| null | yes | Name of that MIDI input, or `null`. |

Client handling: clears all held notes and pedals (`coordinator.resetMidi()`), because nothing
is known about what was pressed while disconnected. Shows "connected" if `midi.connected` is
true, otherwise "server reachable, no MIDI". `midi.portName` (when not null) is used as the
device name of the received events, the same way Web MIDI port names are used in MVV.

### 2.2 `midi` (required)

One MIDI message as received by the server.

```json
{ "type": "midi", "data": [144, 60, 100] }
```

| Property | Type | Required | Meaning |
|---|---|---|---|
| `data` | array of integers 0–255 | yes | **One complete MIDI message**, status byte first (no running status), as received. The values must not be scaled or otherwise modified (e.g. CC64 values are passed as sent by the instrument). |

Client handling:
- Wraps `data` in a `MidiEvent` with the **client's own receive time** (`performance.now()`) and
  passes it to `coordinator.onMidiMessage()`, exactly like Web MIDI input. Drawing, recording and
  chord display are therefore unchanged from upstream MVV.
- Ignores the message if `data` is not a non-empty array, or if it is SysEx (`data[0] === 0xF0`).
  Upstream MVV does not request SysEx access from Web MIDI either.
- Timing clock (0xF8) and active sensing (0xFE) may be sent; MVV ignores them.

### 2.3 `status` (required when the server's MIDI input can change)

Sent when the server's MIDI input is opened or closed (e.g. the device was unplugged).

```json
{ "type": "status", "midi": { "connected": false, "portName": null } }
```

Properties are the same as `hello.midi`. When `midi.connected` is false, the client clears all
held notes and pedals (note-offs will not arrive).

### 2.4 `tick` (required: keep-alive)

```json
{ "type": "tick" }
```

Browsers cannot see WebSocket ping frames, so the client detects dead connections (e.g. after a
Wi-Fi drop) by silence: **if no message at all arrives for 25 seconds, the client closes the
connection and reconnects**. A server must therefore send some message more often than that even
when nothing is played. Sending `tick` every 10 seconds is recommended.

### 2.5 `pong` (optional)

Reply to a client `ping`. The client ignores its contents.

```json
{ "type": "pong" }
```

## 3. Client → server messages

### 3.1 `ping`

```json
{ "type": "ping" }
```

While the page is visible and connected, the client sends `ping` **every 100 ms**. Its purpose is
to keep the tablet's Wi-Fi radio out of power-save mode; with sparse traffic, many tablets hold
incoming packets until the next beacon (~100 ms), which would delay every note.

A server may answer with `pong` (copying `id` if present) or ignore it, but must not close the
connection because of it.

### 3.2 `probe` (optional, opt-in measurement)

Sent only when MVV is opened with `?probe=<label>` (see `src/perfprobe.ts`). It carries rendering
measurements of the client (requestAnimationFrame timing, frames drawn or skipped, piano-roll scroll
amount, MIDI messages received) for later analysis. A server that does not support it ignores it
(as with any unknown message). The client sends no other messages.

| `kind` | When | Content |
|---|---|---|
| `session` | On every (re)connect | `sessionId` (16 hex, per page load), `clientId` (16 hex, per device), `label`, screen/inner size, `devicePixelRatio`, roll canvas size, scroll speed setting, `timeOrigin` |
| `batch` | Every 5 s | `windows`: 250 ms summaries; `raw` (unless `raw=0`): per-frame samples; `events` (visibility, loop stop, reconnects, long animation frames); `probeCost` (the client's own cost of the previous batch) |

All messages have `type: "probe"`, `v: 1`, `kind`, `label` (`[A-Za-z0-9_-]{1,32}`) and `sessionId`.
A `batch` is typically 2–20 KB (larger with high refresh rates and `raw`), so a server that stores
it must accept messages of at least 64 KB.

In each window, values under `measured` are counted directly (`rafCalls`, `draws`, `skippedByCap`,
`scrollPx`, `intervalMs` between consecutive rAF callbacks, `loopCostMs`, `midiEvents`, `noteOn`,
`heldMax`). Values under `estimated` (`framePeriodMs`, `rateHz`, `missedFrames`) are inferred from
the rAF intervals of the last ~2 s; they are **estimates** and cannot tell a display refresh-rate
change apart from the browser or OS lowering the frame rate. Windows are numbered `w` from the
session start; a window cut by a batch boundary appears in both batches with `partial: true`.
`raw` holds parallel arrays per frame: `t` (rAF time, 0.01 ms since session start), `flags`
(1 drawn, 2 skipped by the 100 fps cap, 4 synchronous loop start), `scroll` (canvas px), `cost`
(loop callback time, 0.01 ms), `midi` (messages since the previous frame), `held` (notes held).

## 4. Client behavior

**Selecting the server.** Open MVV with the `ws` parameter once; the URL is saved per device in
`localStorage` (`mvv_netMidiServer`) and used on later visits without the parameter.

| Page URL | Effect |
|---|---|
| `?ws=192.168.1.10:3040` | Connects to `ws://192.168.1.10:3040/midi` and saves it. |
| `?ws=ws://host:port/path` | Uses the URL as is and saves it. |
| `?ws=off` | Forgets the saved server; MVV uses Web MIDI again. |

When a server is set, **Web MIDI is not used at all** (`navigator.requestMIDIAccess()` is not
called), so there is no permission prompt, no "browser doesn't support WebMIDI" alert, and no
double input from a locally connected device. MIDI output devices are therefore not available in
this mode.

**Reconnection.**
- After a failed attempt or a closed connection: retry after 1, 2, 3, then every 5 seconds.
- On the browser `online` event: reconnect immediately.
- When the page becomes visible after being hidden for more than 5 seconds (sleep, app switch):
  drop the connection and reconnect immediately, because such connections are often silently dead.
- After 25 seconds without any message: drop and reconnect (see `tick`).
- The order in which server and browser start does not matter; the client keeps retrying.

**Resetting.** Held notes and pedals are cleared on disconnect, on every `hello`, and on `status`
with `connected: false` — but not while a recording is being played back.

**Indicator.** A small dot at the top left (under the FPS counter position): green = connected,
yellow = connecting / server reachable but no MIDI input, red = disconnected and retrying. The text
label is shown for a few seconds after a change; while connected only a faint dot remains.

## 5. Versioning

- The version is the integer `hello.protocol`. This document describes version **1**.
- **Compatible changes keep the number**: adding optional properties, or adding message types
  that older peers can ignore. Both sides must ignore unknown types and properties so that this
  works. Such changes are recorded in the changelog below.
- **Incompatible changes increment the number**: changing the meaning or format of an existing
  property or message, removing one, or requiring a new message.
- The current client does **not** check `protocol`. When version 2 is introduced, the client will
  be changed to check it and show an error for versions it does not support.

## 6. Reference server (not included)

mvv-custom is developed against a private server (Node.js, not published).
Its behavior beyond this protocol is implementation-specific and **not** part of the interface:

- Reads one MIDI input port on the host, found by name, and reopens it when it reappears.
- Drops timing clock (0xF8) and active sensing (0xFE) before sending.
- Adds extra properties that the client does not use: `seq` (sequence number of `midi` messages,
  restarts from 0 when the server restarts) on all messages except `pong`; `server` (name) and
  `startedAt` (server start time) on `hello`; `time` (server receive time, ms since the Unix epoch)
  on `midi`.
- Sends `tick` every 10 seconds, answers `ping` with `pong`, and disconnects clients that do not
  answer WebSocket ping frames for 15 seconds or whose send buffer exceeds 1 MB.
- Stores `probe` messages as JSON Lines, one file per session, with size and rate limits.

A compatible server only needs sections 1–3: accept a WebSocket connection, send `hello`, send each
MIDI message as `midi`, send `status` when the input changes, and send `tick` regularly.

## Changelog

- **1** (2026-12): initial version.
- **1** (2026-12, backward-compatible addition): optional client → server `probe` message (3.2).
