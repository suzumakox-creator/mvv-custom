/**
 * @file perfprobe.ts
 * @description Optional rendering measurement for mvv-custom (off unless "?probe=<label>" is given).
 *
 * Records, for every requestAnimationFrame callback of MVV's animation loop, the frame time,
 * whether the frame was drawn or skipped by the MAX_FPS cap, the roll scroll amount and the time
 * the callback took, plus MIDI messages received. Every BATCH_INTERVAL_MS the samples are
 * summarized into WINDOW_MS windows and sent, together with the raw per-frame samples, to the
 * network MIDI server over the existing WebSocket (see NETWORK_MIDI_PROTOCOL.md, "probe").
 *
 * It only observes: it does not change scrolling, the animation loop or any setting.
 * Per-frame work is a few writes into preallocated typed arrays; summarizing, JSON encoding and
 * sending run outside the animation frame, and their own cost is measured and reported.
 *
 * URL parameters (not remembered):
 *   probe=<label>   enable, label = [A-Za-z0-9_-]{1,32} (e.g. probe=T60)
 *   raw=0           do not send per-frame samples (default: sent)
 *   (fps=0 hides the upstream FPS counter, which mvv-custom shows by default; see the end of this file.)
 *
 * Has no imports, so mvv.ts and netinput.ts can both import it.
 */

'use strict';

const PARAMS = new URLSearchParams(window.location.search);

const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const PROBE_LABEL: string | null = (() => {
    const v = PARAMS.get('probe');
    return v !== null && LABEL_PATTERN.test(v) ? v : null;
})();

export const PROBE_ENABLED = PROBE_LABEL !== null;

const WINDOW_MS = 250;
const BATCH_INTERVAL_MS = 5000;
const CAPACITY = 4096;                 // frames per batch; ~45 s at 90 Hz, far more than one batch
const MAX_QUEUED_BATCHES = 12;         // ~60 s while disconnected, then the oldest are dropped
const EST_PERIOD_LOOKBACK_WINDOWS = 8; // 2 s of intervals for the estimated frame period

// Frame flags
const F_DRAWN = 1;          // onDraw + flip ran (the roll was scrolled unless frozen)
const F_SKIPPED_CAP = 2;    // skipped because it came sooner than MAX_FPS allows
const F_LOOP_START = 4;     // the synchronous first call when the loop (re)starts, not a rAF callback

type Transport = (text: string) => boolean;

function randomId(): string {
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => ('0' + b.toString(16)).slice(-2)).join('');
}

function clientId(): string {
    const key = 'mvv_probeClientId';
    let id = localStorage.getItem(key);
    if (id === null || !/^[0-9a-f]{16}$/.test(id)) {
        id = randomId();
        localStorage.setItem(key, id);
    }
    return id;
}

function quantile(sorted: number[], q: number): number {
    if (sorted.length === 0) return NaN;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
    return sorted[i];
}

function r2(v: number): number {
    return Math.round(v * 100) / 100;
}

class PerfProbe {
    readonly #label: string;
    readonly #sendRaw: boolean;
    readonly #sessionId = randomId();
    readonly #clientId = clientId();
    readonly #t0 = performance.now();

    // Per-frame samples of the current batch.
    #n = 0;
    #time = new Float64Array(CAPACITY);   // rAF time (performance.now() base)
    #flags = new Uint8Array(CAPACITY);
    #scroll = new Int16Array(CAPACITY);   // roll scroll amount in canvas px (0 when not drawn)
    #cost = new Float32Array(CAPACITY);   // ms spent in the loop callback (performance.now(), coarse)
    #midi = new Uint16Array(CAPACITY);    // MIDI messages received since the previous frame
    #held = new Uint8Array(CAPACITY);     // notes held at the frame
    #overflow = 0;

    // Current frame
    #frameStartedAt = 0;
    #frameScroll = 0;

    // MIDI accounting
    #midiSinceFrame = 0;
    #heldNotes = new Uint8Array(128);
    #heldCount = 0;
    #midiTotals = { events: 0, noteOn: 0, noteOff: 0, cc: 0, other: 0 };
    #midiInWindow: Array<[number, number]> = []; // [time, 1 if Note On else 0] for window attribution

    #seqFirst: number | null = null;
    #seqLast: number | null = null;

    // Carry-over between batches
    #lastFrameTime: number | null = null;   // to compute the interval of the first frame of a batch
    #recentIntervals: number[][] = [];      // intervals of the last windows, for the estimated period

    #events: Array<Record<string, unknown>> = [];
    #batchNo = 0;
    #queue: string[] = [];
    #dropped = 0;
    #transport: Transport | null = null;
    #lastFlushCostMs: number | null = null;
    #lastBatchEndRel = 0;
    #hud: HTMLElement | null = null;
    #sent = 0;

    constructor(label: string, sendRaw: boolean) {
        this.#label = label;
        this.#sendRaw = sendRaw;
        document.addEventListener('visibilitychange', () => this.event('visibility', { state: document.visibilityState }));
        window.addEventListener('resize', () => this.event('resize', { innerWidth, innerHeight }));
        setInterval(() => this.#scheduleFlush(), BATCH_INTERVAL_MS);
        // Long animation frames (Chrome only). Recorded as events; missing on Safari.
        try {
            const po = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                    this.event('long_animation_frame', { start: r2(e.startTime - this.#t0), durationMs: r2(e.duration) });
                }
            });
            po.observe({ type: 'long-animation-frame', buffered: false } as PerformanceObserverInit);
        } catch {
            // not supported
        }
    }

    // ---- hooks (called from mvv.ts / netinput.ts) ----

    frameStart(time: number, loopStart: boolean): void {
        this.#frameStartedAt = performance.now();
        this.#frameScroll = 0;
        if (this.#n >= CAPACITY) {
            this.#overflow++;
            return;
        }
        this.#time[this.#n] = time;
        this.#flags[this.#n] = loopStart ? F_LOOP_START : 0;
    }

    scroll(amount: number): void {
        this.#frameScroll += amount;
    }

    frameEnd(drawn: boolean): void {
        if (this.#n >= CAPACITY) return;
        const i = this.#n++;
        this.#flags[i] |= drawn ? F_DRAWN : F_SKIPPED_CAP;
        this.#scroll[i] = this.#frameScroll;
        this.#cost[i] = performance.now() - this.#frameStartedAt;
        this.#midi[i] = Math.min(65535, this.#midiSinceFrame);
        this.#held[i] = this.#heldCount;
        this.#midiSinceFrame = 0;
    }

    loopStopped(): void {
        this.event('loop_stopped', {});
    }

    midi(data: ArrayLike<number>, seq: number | undefined): void {
        const status = data[0] & 0xF0;
        const note = data[1] & 0x7F;
        const vel = data[2] ?? 0;
        this.#midiSinceFrame++;
        this.#midiTotals.events++;
        const isNoteOn = status === 0x90 && vel > 0;
        if (isNoteOn) {
            this.#midiTotals.noteOn++;
            if (!this.#heldNotes[note]) { this.#heldNotes[note] = 1; this.#heldCount++; }
        } else if (status === 0x80 || status === 0x90) {
            this.#midiTotals.noteOff++;
            if (this.#heldNotes[note]) { this.#heldNotes[note] = 0; this.#heldCount--; }
        } else if (status === 0xB0) {
            this.#midiTotals.cc++;
        } else {
            this.#midiTotals.other++;
        }
        this.#midiInWindow.push([performance.now(), isNoteOn ? 1 : 0]);
        if (typeof seq === 'number') {
            if (this.#seqFirst === null) this.#seqFirst = seq;
            this.#seqLast = seq;
        }
    }

    midiReset(): void {
        this.#heldNotes.fill(0);
        this.#heldCount = 0;
    }

    event(type: string, data: Record<string, unknown>): void {
        if (this.#events.length < 500) {
            this.#events.push({ t: r2(performance.now() - this.#t0), type, ...data });
        }
    }

    setTransport(transport: Transport): void {
        this.#transport = transport;
    }

    // Called by netinput.ts whenever the WebSocket opens (the server may have restarted).
    onConnected(): void {
        if (this.#transport !== null && this.#transport(JSON.stringify(this.#sessionMessage()))) {
            this.#sent++;
        }
        this.#drainQueue();
    }

    showHud(): void {
        const el = document.createElement('div');
        el.id = 'probe-status';
        el.textContent = `probe ${this.#label}`;
        document.body.appendChild(el);
        this.#hud = el;
    }

    // ---- batching ----

    #sessionMessage(): Record<string, unknown> {
        const roll = document.getElementById('roll') as HTMLCanvasElement | null;
        return {
            type: 'probe',
            kind: 'session',
            v: 1,
            sessionId: this.#sessionId,
            clientId: this.#clientId,
            label: this.#label,
            startedAtEpochMs: r2(performance.timeOrigin + this.#t0),
            timeOrigin: performance.timeOrigin,
            userAgent: navigator.userAgent,
            screen: { width: screen.width, height: screen.height },
            inner: { width: innerWidth, height: innerHeight },
            devicePixelRatio: window.devicePixelRatio,
            orientation: screen.orientation?.type ?? null,
            rollCanvas: roll ? { width: roll.width, height: roll.height } : null,
            scrollSpeedIndex: localStorage.getItem('mvv_scrollSpeed'),
            url: location.pathname + location.search,
            windowMs: WINDOW_MS,
            batchIntervalMs: BATCH_INTERVAL_MS,
            raw: this.#sendRaw,
        };
    }

    #scheduleFlush(): void {
        // Run between frames when the browser is idle; fall back to a timer (Safari has no requestIdleCallback).
        const ric = (window as any).requestIdleCallback as undefined | ((cb: () => void, o: object) => void);
        if (ric) {
            ric(() => this.#flush(), { timeout: 1000 });
        } else {
            setTimeout(() => this.#flush(), 0);
        }
    }

    #flush(): void {
        const started = performance.now();
        const n = this.#n;
        const t0 = this.#t0;
        const batchEndRel = started - t0;

        // ---- windows (aligned to the session start) ----
        const windows: Array<Record<string, unknown>> = [];
        const intervals: number[] = new Array(n);
        let prev = this.#lastFrameTime;
        for (let i = 0; i < n; i++) {
            const t = this.#time[i];
            const isStart = (this.#flags[i] & F_LOOP_START) !== 0;
            // The interval is measured only between consecutive rAF callbacks of a running loop.
            intervals[i] = (prev === null || isStart) ? NaN : t - prev;
            prev = t;
        }
        if (n > 0) this.#lastFrameTime = this.#time[n - 1];

        const midiTimes = this.#midiInWindow;
        let mi = 0;
        let i = 0;
        const firstWin = Math.floor(this.#lastBatchEndRel / WINDOW_MS);
        const lastWin = Math.floor(batchEndRel / WINDOW_MS);
        for (let w = firstWin; w <= lastWin; w++) {
            const ws = w * WINDOW_MS;
            const we = ws + WINDOW_MS;
            let rafCalls = 0, loopStarts = 0, draws = 0, skippedByCap = 0, scrollPx = 0, costSum = 0, costMax = 0, heldMax = 0;
            let scrollMin = Infinity, scrollMax = -Infinity;
            const iv: number[] = [];
            while (i < n && this.#time[i] - t0 < we) {
                const f = this.#flags[i];
                if (f & F_LOOP_START) loopStarts++; else rafCalls++;
                if (f & F_DRAWN) {
                    draws++;
                    const s = this.#scroll[i];
                    scrollPx += s;
                    if (s < scrollMin) scrollMin = s;
                    if (s > scrollMax) scrollMax = s;
                }
                if (f & F_SKIPPED_CAP) skippedByCap++;
                const c = this.#cost[i];
                costSum += c;
                if (c > costMax) costMax = c;
                if (this.#held[i] > heldMax) heldMax = this.#held[i];
                if (!Number.isNaN(intervals[i])) iv.push(intervals[i]);
                i++;
            }
            let midi = 0, noteOn = 0;
            while (mi < midiTimes.length && midiTimes[mi][0] - t0 < we) {
                midi++;
                noteOn += midiTimes[mi][1];
                mi++;
            }
            // Partial windows at the batch edges are marked; a window cut by a batch boundary appears twice
            // (once per batch) with partial=true and should be merged by (sessionId, w) when analyzing.
            const partial = ws < this.#lastBatchEndRel || we > batchEndRel;
            if (rafCalls + loopStarts === 0 && midi === 0 && !partial) {
                windows.push({ w, idle: true });
                this.#recentIntervals.push([]);
                if (this.#recentIntervals.length > EST_PERIOD_LOOKBACK_WINDOWS) this.#recentIntervals.shift();
                continue;
            }
            iv.sort((a, b) => a - b);
            // Estimated (not measured) frame period: a low quantile of the intervals of the last ~2 s.
            this.#recentIntervals.push(iv);
            if (this.#recentIntervals.length > EST_PERIOD_LOOKBACK_WINDOWS) this.#recentIntervals.shift();
            const pool = ([] as number[]).concat(...this.#recentIntervals).sort((a, b) => a - b);
            const estPeriod = pool.length >= 4 ? quantile(pool, 0.1) : NaN;
            let estMissed = 0;
            if (!Number.isNaN(estPeriod) && estPeriod > 0) {
                for (const d of iv) {
                    if (d > estPeriod * 1.5) estMissed += Math.round(d / estPeriod) - 1;
                }
            }
            windows.push({
                w,
                partial,
                measured: {
                    rafCalls,
                    loopStarts,
                    draws,
                    skippedByCap,
                    scrollPx,
                    scrollPxPerDraw: draws > 0 ? [scrollMin, scrollMax] : null,
                    intervalMs: iv.length > 0
                        ? { n: iv.length, min: r2(iv[0]), p50: r2(quantile(iv, 0.5)), p95: r2(quantile(iv, 0.95)), max: r2(iv[iv.length - 1]) }
                        : null,
                    loopCostMs: { sum: r2(costSum), max: r2(costMax) },
                    midiEvents: midi,
                    noteOn,
                    heldMax,
                },
                estimated: {
                    framePeriodMs: Number.isNaN(estPeriod) ? null : r2(estPeriod),
                    rateHz: Number.isNaN(estPeriod) ? null : r2(1000 / estPeriod),
                    missedFrames: Number.isNaN(estPeriod) ? null : estMissed,
                },
            });
        }
        this.#midiInWindow = midiTimes.slice(mi);

        const batch: Record<string, unknown> = {
            type: 'probe',
            kind: 'batch',
            v: 1,
            sessionId: this.#sessionId,
            label: this.#label,
            batchNo: this.#batchNo++,
            fromMs: r2(this.#lastBatchEndRel),
            toMs: r2(batchEndRel),
            sentAtEpochMs: r2(performance.timeOrigin + started),
            visibility: document.visibilityState,
            frames: n,
            framesOverflow: this.#overflow,
            midiTotals: { ...this.#midiTotals },
            seq: { first: this.#seqFirst, last: this.#seqLast },
            probeCost: { prevFlushMs: this.#lastFlushCostMs, droppedBatches: this.#dropped },
            windows,
            events: this.#events,
        };
        if (this.#sendRaw) {
            const tArr = new Array(n), fArr = new Array(n), sArr = new Array(n), cArr = new Array(n), mArr = new Array(n), hArr = new Array(n);
            for (let k = 0; k < n; k++) {
                tArr[k] = Math.round((this.#time[k] - t0) * 100); // 0.01 ms since session start
                fArr[k] = this.#flags[k];
                sArr[k] = this.#scroll[k];
                cArr[k] = Math.round(this.#cost[k] * 100);         // 0.01 ms
                mArr[k] = this.#midi[k];
                hArr[k] = this.#held[k];
            }
            batch.raw = { timeUnit: 0.01, t: tArr, flags: fArr, scroll: sArr, cost: cArr, midi: mArr, held: hArr };
        }

        // Reset for the next batch.
        this.#n = 0;
        this.#overflow = 0;
        this.#events = [];
        this.#seqFirst = null;
        this.#seqLast = null;
        this.#midiTotals = { events: 0, noteOn: 0, noteOff: 0, cc: 0, other: 0 };
        this.#lastBatchEndRel = batchEndRel;

        this.#send(JSON.stringify(batch));
        this.#lastFlushCostMs = r2(performance.now() - started);
        if (this.#hud !== null) {
            this.#hud.textContent = `probe ${this.#label} #${this.#batchNo} sent ${this.#sent}` +
                (this.#dropped > 0 ? ` dropped ${this.#dropped}` : '');
        }
    }

    // Batches wait here while disconnected; the oldest are dropped beyond MAX_QUEUED_BATCHES.
    // The session message is not queued: it is sent again on every (re)connect.
    #send(text: string): void {
        this.#queue.push(text);
        while (this.#queue.length > MAX_QUEUED_BATCHES) {
            this.#queue.shift();
            this.#dropped++;
        }
        this.#drainQueue();
    }

    #drainQueue(): void {
        while (this.#queue.length > 0 && this.#transport !== null && this.#transport(this.#queue[0])) {
            this.#queue.shift();
            this.#sent++;
        }
    }
}

export const perfProbe: PerfProbe | null = PROBE_ENABLED ? new PerfProbe(PROBE_LABEL!, PARAMS.get('raw') !== '0') : null;

// FPS counter (#fps, upstream): mvv-custom shows it by default, with or without probe; fps=0 hides it
// (fps=1 is still accepted and means the default). Upstream updates the counter every second even
// while it is hidden, so showing it adds no measurement or communication; it is independent of probe.
// Inline style overrides "display: none" in mvv.css; [9]/[F9] still toggles it.
if (PARAMS.get('fps') !== '0') {
    const el = document.getElementById('fps');
    if (el !== null) el.style.display = 'block';
}
if (perfProbe !== null) {
    perfProbe.showHud();
}
