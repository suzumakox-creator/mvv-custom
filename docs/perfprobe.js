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
var __classPrivateFieldSet = (this && this.__classPrivateFieldSet) || function (receiver, state, value, kind, f) {
    if (kind === "m") throw new TypeError("Private method is not writable");
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
    return (kind === "a" ? f.call(receiver, value) : f ? f.value = value : state.set(receiver, value)), value;
};
var __classPrivateFieldGet = (this && this.__classPrivateFieldGet) || function (receiver, state, kind, f) {
    if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
    if (typeof state === "function" ? receiver !== state || !f : !state.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
    return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state.get(receiver);
};
var _PerfProbe_instances, _PerfProbe_label, _PerfProbe_sendRaw, _PerfProbe_sessionId, _PerfProbe_clientId, _PerfProbe_t0, _PerfProbe_n, _PerfProbe_time, _PerfProbe_flags, _PerfProbe_scroll, _PerfProbe_cost, _PerfProbe_midi, _PerfProbe_held, _PerfProbe_overflow, _PerfProbe_frameStartedAt, _PerfProbe_frameScroll, _PerfProbe_midiSinceFrame, _PerfProbe_heldNotes, _PerfProbe_heldCount, _PerfProbe_midiTotals, _PerfProbe_midiInWindow, _PerfProbe_seqFirst, _PerfProbe_seqLast, _PerfProbe_lastFrameTime, _PerfProbe_recentIntervals, _PerfProbe_events, _PerfProbe_batchNo, _PerfProbe_queue, _PerfProbe_dropped, _PerfProbe_transport, _PerfProbe_lastFlushCostMs, _PerfProbe_lastBatchEndRel, _PerfProbe_hud, _PerfProbe_sent, _PerfProbe_sessionMessage, _PerfProbe_scheduleFlush, _PerfProbe_flush, _PerfProbe_send, _PerfProbe_drainQueue;
const PARAMS = new URLSearchParams(window.location.search);
const LABEL_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const PROBE_LABEL = (() => {
    const v = PARAMS.get('probe');
    return v !== null && LABEL_PATTERN.test(v) ? v : null;
})();
export const PROBE_ENABLED = PROBE_LABEL !== null;
const WINDOW_MS = 250;
const BATCH_INTERVAL_MS = 5000;
const CAPACITY = 4096; // frames per batch; ~45 s at 90 Hz, far more than one batch
const MAX_QUEUED_BATCHES = 12; // ~60 s while disconnected, then the oldest are dropped
const EST_PERIOD_LOOKBACK_WINDOWS = 8; // 2 s of intervals for the estimated frame period
// Frame flags
const F_DRAWN = 1; // onDraw + flip ran (the roll was scrolled unless frozen)
const F_SKIPPED_CAP = 2; // skipped because it came sooner than MAX_FPS allows
const F_LOOP_START = 4; // the synchronous first call when the loop (re)starts, not a rAF callback
function randomId() {
    const a = new Uint8Array(8);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => ('0' + b.toString(16)).slice(-2)).join('');
}
function clientId() {
    const key = 'mvv_probeClientId';
    let id = localStorage.getItem(key);
    if (id === null || !/^[0-9a-f]{16}$/.test(id)) {
        id = randomId();
        localStorage.setItem(key, id);
    }
    return id;
}
function quantile(sorted, q) {
    if (sorted.length === 0)
        return NaN;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
    return sorted[i];
}
function r2(v) {
    return Math.round(v * 100) / 100;
}
class PerfProbe {
    constructor(label, sendRaw) {
        _PerfProbe_instances.add(this);
        _PerfProbe_label.set(this, void 0);
        _PerfProbe_sendRaw.set(this, void 0);
        _PerfProbe_sessionId.set(this, randomId());
        _PerfProbe_clientId.set(this, clientId());
        _PerfProbe_t0.set(this, performance.now());
        // Per-frame samples of the current batch.
        _PerfProbe_n.set(this, 0);
        _PerfProbe_time.set(this, new Float64Array(CAPACITY)); // rAF time (performance.now() base)
        _PerfProbe_flags.set(this, new Uint8Array(CAPACITY));
        _PerfProbe_scroll.set(this, new Int16Array(CAPACITY)); // roll scroll amount in canvas px (0 when not drawn)
        _PerfProbe_cost.set(this, new Float32Array(CAPACITY)); // ms spent in the loop callback (performance.now(), coarse)
        _PerfProbe_midi.set(this, new Uint16Array(CAPACITY)); // MIDI messages received since the previous frame
        _PerfProbe_held.set(this, new Uint8Array(CAPACITY)); // notes held at the frame
        _PerfProbe_overflow.set(this, 0);
        // Current frame
        _PerfProbe_frameStartedAt.set(this, 0);
        _PerfProbe_frameScroll.set(this, 0);
        // MIDI accounting
        _PerfProbe_midiSinceFrame.set(this, 0);
        _PerfProbe_heldNotes.set(this, new Uint8Array(128));
        _PerfProbe_heldCount.set(this, 0);
        _PerfProbe_midiTotals.set(this, { events: 0, noteOn: 0, noteOff: 0, cc: 0, other: 0 });
        _PerfProbe_midiInWindow.set(this, []); // [time, 1 if Note On else 0] for window attribution
        _PerfProbe_seqFirst.set(this, null);
        _PerfProbe_seqLast.set(this, null);
        // Carry-over between batches
        _PerfProbe_lastFrameTime.set(this, null); // to compute the interval of the first frame of a batch
        _PerfProbe_recentIntervals.set(this, []); // intervals of the last windows, for the estimated period
        _PerfProbe_events.set(this, []);
        _PerfProbe_batchNo.set(this, 0);
        _PerfProbe_queue.set(this, []);
        _PerfProbe_dropped.set(this, 0);
        _PerfProbe_transport.set(this, null);
        _PerfProbe_lastFlushCostMs.set(this, null);
        _PerfProbe_lastBatchEndRel.set(this, 0);
        _PerfProbe_hud.set(this, null);
        _PerfProbe_sent.set(this, 0);
        __classPrivateFieldSet(this, _PerfProbe_label, label, "f");
        __classPrivateFieldSet(this, _PerfProbe_sendRaw, sendRaw, "f");
        document.addEventListener('visibilitychange', () => this.event('visibility', { state: document.visibilityState }));
        window.addEventListener('resize', () => this.event('resize', { innerWidth, innerHeight }));
        setInterval(() => __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_scheduleFlush).call(this), BATCH_INTERVAL_MS);
        // Long animation frames (Chrome only). Recorded as events; missing on Safari.
        try {
            const po = new PerformanceObserver((list) => {
                for (const e of list.getEntries()) {
                    this.event('long_animation_frame', { start: r2(e.startTime - __classPrivateFieldGet(this, _PerfProbe_t0, "f")), durationMs: r2(e.duration) });
                }
            });
            po.observe({ type: 'long-animation-frame', buffered: false });
        }
        catch (_a) {
            // not supported
        }
    }
    // ---- hooks (called from mvv.ts / netinput.ts) ----
    frameStart(time, loopStart) {
        var _a;
        __classPrivateFieldSet(this, _PerfProbe_frameStartedAt, performance.now(), "f");
        __classPrivateFieldSet(this, _PerfProbe_frameScroll, 0, "f");
        if (__classPrivateFieldGet(this, _PerfProbe_n, "f") >= CAPACITY) {
            __classPrivateFieldSet(this, _PerfProbe_overflow, (_a = __classPrivateFieldGet(this, _PerfProbe_overflow, "f"), _a++, _a), "f");
            return;
        }
        __classPrivateFieldGet(this, _PerfProbe_time, "f")[__classPrivateFieldGet(this, _PerfProbe_n, "f")] = time;
        __classPrivateFieldGet(this, _PerfProbe_flags, "f")[__classPrivateFieldGet(this, _PerfProbe_n, "f")] = loopStart ? F_LOOP_START : 0;
    }
    scroll(amount) {
        __classPrivateFieldSet(this, _PerfProbe_frameScroll, __classPrivateFieldGet(this, _PerfProbe_frameScroll, "f") + amount, "f");
    }
    frameEnd(drawn) {
        var _a, _b;
        if (__classPrivateFieldGet(this, _PerfProbe_n, "f") >= CAPACITY)
            return;
        const i = (__classPrivateFieldSet(this, _PerfProbe_n, (_b = __classPrivateFieldGet(this, _PerfProbe_n, "f"), _a = _b++, _b), "f"), _a);
        __classPrivateFieldGet(this, _PerfProbe_flags, "f")[i] |= drawn ? F_DRAWN : F_SKIPPED_CAP;
        __classPrivateFieldGet(this, _PerfProbe_scroll, "f")[i] = __classPrivateFieldGet(this, _PerfProbe_frameScroll, "f");
        __classPrivateFieldGet(this, _PerfProbe_cost, "f")[i] = performance.now() - __classPrivateFieldGet(this, _PerfProbe_frameStartedAt, "f");
        __classPrivateFieldGet(this, _PerfProbe_midi, "f")[i] = Math.min(65535, __classPrivateFieldGet(this, _PerfProbe_midiSinceFrame, "f"));
        __classPrivateFieldGet(this, _PerfProbe_held, "f")[i] = __classPrivateFieldGet(this, _PerfProbe_heldCount, "f");
        __classPrivateFieldSet(this, _PerfProbe_midiSinceFrame, 0, "f");
    }
    loopStopped() {
        this.event('loop_stopped', {});
    }
    midi(data, seq) {
        var _a;
        var _b, _c, _d;
        const status = data[0] & 0xF0;
        const note = data[1] & 0x7F;
        const vel = (_a = data[2]) !== null && _a !== void 0 ? _a : 0;
        __classPrivateFieldSet(this, _PerfProbe_midiSinceFrame, (_b = __classPrivateFieldGet(this, _PerfProbe_midiSinceFrame, "f"), _b++, _b), "f");
        __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f").events++;
        const isNoteOn = status === 0x90 && vel > 0;
        if (isNoteOn) {
            __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f").noteOn++;
            if (!__classPrivateFieldGet(this, _PerfProbe_heldNotes, "f")[note]) {
                __classPrivateFieldGet(this, _PerfProbe_heldNotes, "f")[note] = 1;
                __classPrivateFieldSet(this, _PerfProbe_heldCount, (_c = __classPrivateFieldGet(this, _PerfProbe_heldCount, "f"), _c++, _c), "f");
            }
        }
        else if (status === 0x80 || status === 0x90) {
            __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f").noteOff++;
            if (__classPrivateFieldGet(this, _PerfProbe_heldNotes, "f")[note]) {
                __classPrivateFieldGet(this, _PerfProbe_heldNotes, "f")[note] = 0;
                __classPrivateFieldSet(this, _PerfProbe_heldCount, (_d = __classPrivateFieldGet(this, _PerfProbe_heldCount, "f"), _d--, _d), "f");
            }
        }
        else if (status === 0xB0) {
            __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f").cc++;
        }
        else {
            __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f").other++;
        }
        __classPrivateFieldGet(this, _PerfProbe_midiInWindow, "f").push([performance.now(), isNoteOn ? 1 : 0]);
        if (typeof seq === 'number') {
            if (__classPrivateFieldGet(this, _PerfProbe_seqFirst, "f") === null)
                __classPrivateFieldSet(this, _PerfProbe_seqFirst, seq, "f");
            __classPrivateFieldSet(this, _PerfProbe_seqLast, seq, "f");
        }
    }
    midiReset() {
        __classPrivateFieldGet(this, _PerfProbe_heldNotes, "f").fill(0);
        __classPrivateFieldSet(this, _PerfProbe_heldCount, 0, "f");
    }
    event(type, data) {
        if (__classPrivateFieldGet(this, _PerfProbe_events, "f").length < 500) {
            __classPrivateFieldGet(this, _PerfProbe_events, "f").push(Object.assign({ t: r2(performance.now() - __classPrivateFieldGet(this, _PerfProbe_t0, "f")), type }, data));
        }
    }
    setTransport(transport) {
        __classPrivateFieldSet(this, _PerfProbe_transport, transport, "f");
    }
    // Called by netinput.ts whenever the WebSocket opens (the server may have restarted).
    onConnected() {
        var _a;
        if (__classPrivateFieldGet(this, _PerfProbe_transport, "f") !== null && __classPrivateFieldGet(this, _PerfProbe_transport, "f").call(this, JSON.stringify(__classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_sessionMessage).call(this)))) {
            __classPrivateFieldSet(this, _PerfProbe_sent, (_a = __classPrivateFieldGet(this, _PerfProbe_sent, "f"), _a++, _a), "f");
        }
        __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_drainQueue).call(this);
    }
    showHud() {
        const el = document.createElement('div');
        el.id = 'probe-status';
        el.textContent = `probe ${__classPrivateFieldGet(this, _PerfProbe_label, "f")}`;
        document.body.appendChild(el);
        __classPrivateFieldSet(this, _PerfProbe_hud, el, "f");
    }
}
_PerfProbe_label = new WeakMap(), _PerfProbe_sendRaw = new WeakMap(), _PerfProbe_sessionId = new WeakMap(), _PerfProbe_clientId = new WeakMap(), _PerfProbe_t0 = new WeakMap(), _PerfProbe_n = new WeakMap(), _PerfProbe_time = new WeakMap(), _PerfProbe_flags = new WeakMap(), _PerfProbe_scroll = new WeakMap(), _PerfProbe_cost = new WeakMap(), _PerfProbe_midi = new WeakMap(), _PerfProbe_held = new WeakMap(), _PerfProbe_overflow = new WeakMap(), _PerfProbe_frameStartedAt = new WeakMap(), _PerfProbe_frameScroll = new WeakMap(), _PerfProbe_midiSinceFrame = new WeakMap(), _PerfProbe_heldNotes = new WeakMap(), _PerfProbe_heldCount = new WeakMap(), _PerfProbe_midiTotals = new WeakMap(), _PerfProbe_midiInWindow = new WeakMap(), _PerfProbe_seqFirst = new WeakMap(), _PerfProbe_seqLast = new WeakMap(), _PerfProbe_lastFrameTime = new WeakMap(), _PerfProbe_recentIntervals = new WeakMap(), _PerfProbe_events = new WeakMap(), _PerfProbe_batchNo = new WeakMap(), _PerfProbe_queue = new WeakMap(), _PerfProbe_dropped = new WeakMap(), _PerfProbe_transport = new WeakMap(), _PerfProbe_lastFlushCostMs = new WeakMap(), _PerfProbe_lastBatchEndRel = new WeakMap(), _PerfProbe_hud = new WeakMap(), _PerfProbe_sent = new WeakMap(), _PerfProbe_instances = new WeakSet(), _PerfProbe_sessionMessage = function _PerfProbe_sessionMessage() {
    var _a, _b;
    const roll = document.getElementById('roll');
    return {
        type: 'probe',
        kind: 'session',
        v: 1,
        sessionId: __classPrivateFieldGet(this, _PerfProbe_sessionId, "f"),
        clientId: __classPrivateFieldGet(this, _PerfProbe_clientId, "f"),
        label: __classPrivateFieldGet(this, _PerfProbe_label, "f"),
        startedAtEpochMs: r2(performance.timeOrigin + __classPrivateFieldGet(this, _PerfProbe_t0, "f")),
        timeOrigin: performance.timeOrigin,
        userAgent: navigator.userAgent,
        screen: { width: screen.width, height: screen.height },
        inner: { width: innerWidth, height: innerHeight },
        devicePixelRatio: window.devicePixelRatio,
        orientation: (_b = (_a = screen.orientation) === null || _a === void 0 ? void 0 : _a.type) !== null && _b !== void 0 ? _b : null,
        rollCanvas: roll ? { width: roll.width, height: roll.height } : null,
        scrollSpeedIndex: localStorage.getItem('mvv_scrollSpeed'),
        url: location.pathname + location.search,
        windowMs: WINDOW_MS,
        batchIntervalMs: BATCH_INTERVAL_MS,
        raw: __classPrivateFieldGet(this, _PerfProbe_sendRaw, "f"),
    };
}, _PerfProbe_scheduleFlush = function _PerfProbe_scheduleFlush() {
    // Run between frames when the browser is idle; fall back to a timer (Safari has no requestIdleCallback).
    const ric = window.requestIdleCallback;
    if (ric) {
        ric(() => __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_flush).call(this), { timeout: 1000 });
    }
    else {
        setTimeout(() => __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_flush).call(this), 0);
    }
}, _PerfProbe_flush = function _PerfProbe_flush() {
    var _a, _b;
    const started = performance.now();
    const n = __classPrivateFieldGet(this, _PerfProbe_n, "f");
    const t0 = __classPrivateFieldGet(this, _PerfProbe_t0, "f");
    const batchEndRel = started - t0;
    // ---- windows (aligned to the session start) ----
    const windows = [];
    const intervals = new Array(n);
    let prev = __classPrivateFieldGet(this, _PerfProbe_lastFrameTime, "f");
    for (let i = 0; i < n; i++) {
        const t = __classPrivateFieldGet(this, _PerfProbe_time, "f")[i];
        const isStart = (__classPrivateFieldGet(this, _PerfProbe_flags, "f")[i] & F_LOOP_START) !== 0;
        // The interval is measured only between consecutive rAF callbacks of a running loop.
        intervals[i] = (prev === null || isStart) ? NaN : t - prev;
        prev = t;
    }
    if (n > 0)
        __classPrivateFieldSet(this, _PerfProbe_lastFrameTime, __classPrivateFieldGet(this, _PerfProbe_time, "f")[n - 1], "f");
    const midiTimes = __classPrivateFieldGet(this, _PerfProbe_midiInWindow, "f");
    let mi = 0;
    let i = 0;
    const firstWin = Math.floor(__classPrivateFieldGet(this, _PerfProbe_lastBatchEndRel, "f") / WINDOW_MS);
    const lastWin = Math.floor(batchEndRel / WINDOW_MS);
    for (let w = firstWin; w <= lastWin; w++) {
        const ws = w * WINDOW_MS;
        const we = ws + WINDOW_MS;
        let rafCalls = 0, loopStarts = 0, draws = 0, skippedByCap = 0, scrollPx = 0, costSum = 0, costMax = 0, heldMax = 0;
        let scrollMin = Infinity, scrollMax = -Infinity;
        const iv = [];
        while (i < n && __classPrivateFieldGet(this, _PerfProbe_time, "f")[i] - t0 < we) {
            const f = __classPrivateFieldGet(this, _PerfProbe_flags, "f")[i];
            if (f & F_LOOP_START)
                loopStarts++;
            else
                rafCalls++;
            if (f & F_DRAWN) {
                draws++;
                const s = __classPrivateFieldGet(this, _PerfProbe_scroll, "f")[i];
                scrollPx += s;
                if (s < scrollMin)
                    scrollMin = s;
                if (s > scrollMax)
                    scrollMax = s;
            }
            if (f & F_SKIPPED_CAP)
                skippedByCap++;
            const c = __classPrivateFieldGet(this, _PerfProbe_cost, "f")[i];
            costSum += c;
            if (c > costMax)
                costMax = c;
            if (__classPrivateFieldGet(this, _PerfProbe_held, "f")[i] > heldMax)
                heldMax = __classPrivateFieldGet(this, _PerfProbe_held, "f")[i];
            if (!Number.isNaN(intervals[i]))
                iv.push(intervals[i]);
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
        const partial = ws < __classPrivateFieldGet(this, _PerfProbe_lastBatchEndRel, "f") || we > batchEndRel;
        if (rafCalls + loopStarts === 0 && midi === 0 && !partial) {
            windows.push({ w, idle: true });
            __classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").push([]);
            if (__classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").length > EST_PERIOD_LOOKBACK_WINDOWS)
                __classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").shift();
            continue;
        }
        iv.sort((a, b) => a - b);
        // Estimated (not measured) frame period: a low quantile of the intervals of the last ~2 s.
        __classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").push(iv);
        if (__classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").length > EST_PERIOD_LOOKBACK_WINDOWS)
            __classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f").shift();
        const pool = [].concat(...__classPrivateFieldGet(this, _PerfProbe_recentIntervals, "f")).sort((a, b) => a - b);
        const estPeriod = pool.length >= 4 ? quantile(pool, 0.1) : NaN;
        let estMissed = 0;
        if (!Number.isNaN(estPeriod) && estPeriod > 0) {
            for (const d of iv) {
                if (d > estPeriod * 1.5)
                    estMissed += Math.round(d / estPeriod) - 1;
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
    __classPrivateFieldSet(this, _PerfProbe_midiInWindow, midiTimes.slice(mi), "f");
    const batch = {
        type: 'probe',
        kind: 'batch',
        v: 1,
        sessionId: __classPrivateFieldGet(this, _PerfProbe_sessionId, "f"),
        label: __classPrivateFieldGet(this, _PerfProbe_label, "f"),
        batchNo: (__classPrivateFieldSet(this, _PerfProbe_batchNo, (_b = __classPrivateFieldGet(this, _PerfProbe_batchNo, "f"), _a = _b++, _b), "f"), _a),
        fromMs: r2(__classPrivateFieldGet(this, _PerfProbe_lastBatchEndRel, "f")),
        toMs: r2(batchEndRel),
        sentAtEpochMs: r2(performance.timeOrigin + started),
        visibility: document.visibilityState,
        frames: n,
        framesOverflow: __classPrivateFieldGet(this, _PerfProbe_overflow, "f"),
        midiTotals: Object.assign({}, __classPrivateFieldGet(this, _PerfProbe_midiTotals, "f")),
        seq: { first: __classPrivateFieldGet(this, _PerfProbe_seqFirst, "f"), last: __classPrivateFieldGet(this, _PerfProbe_seqLast, "f") },
        probeCost: { prevFlushMs: __classPrivateFieldGet(this, _PerfProbe_lastFlushCostMs, "f"), droppedBatches: __classPrivateFieldGet(this, _PerfProbe_dropped, "f") },
        windows,
        events: __classPrivateFieldGet(this, _PerfProbe_events, "f"),
    };
    if (__classPrivateFieldGet(this, _PerfProbe_sendRaw, "f")) {
        const tArr = new Array(n), fArr = new Array(n), sArr = new Array(n), cArr = new Array(n), mArr = new Array(n), hArr = new Array(n);
        for (let k = 0; k < n; k++) {
            tArr[k] = Math.round((__classPrivateFieldGet(this, _PerfProbe_time, "f")[k] - t0) * 100); // 0.01 ms since session start
            fArr[k] = __classPrivateFieldGet(this, _PerfProbe_flags, "f")[k];
            sArr[k] = __classPrivateFieldGet(this, _PerfProbe_scroll, "f")[k];
            cArr[k] = Math.round(__classPrivateFieldGet(this, _PerfProbe_cost, "f")[k] * 100); // 0.01 ms
            mArr[k] = __classPrivateFieldGet(this, _PerfProbe_midi, "f")[k];
            hArr[k] = __classPrivateFieldGet(this, _PerfProbe_held, "f")[k];
        }
        batch.raw = { timeUnit: 0.01, t: tArr, flags: fArr, scroll: sArr, cost: cArr, midi: mArr, held: hArr };
    }
    // Reset for the next batch.
    __classPrivateFieldSet(this, _PerfProbe_n, 0, "f");
    __classPrivateFieldSet(this, _PerfProbe_overflow, 0, "f");
    __classPrivateFieldSet(this, _PerfProbe_events, [], "f");
    __classPrivateFieldSet(this, _PerfProbe_seqFirst, null, "f");
    __classPrivateFieldSet(this, _PerfProbe_seqLast, null, "f");
    __classPrivateFieldSet(this, _PerfProbe_midiTotals, { events: 0, noteOn: 0, noteOff: 0, cc: 0, other: 0 }, "f");
    __classPrivateFieldSet(this, _PerfProbe_lastBatchEndRel, batchEndRel, "f");
    __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_send).call(this, JSON.stringify(batch));
    __classPrivateFieldSet(this, _PerfProbe_lastFlushCostMs, r2(performance.now() - started), "f");
    if (__classPrivateFieldGet(this, _PerfProbe_hud, "f") !== null) {
        __classPrivateFieldGet(this, _PerfProbe_hud, "f").textContent = `probe ${__classPrivateFieldGet(this, _PerfProbe_label, "f")} #${__classPrivateFieldGet(this, _PerfProbe_batchNo, "f")} sent ${__classPrivateFieldGet(this, _PerfProbe_sent, "f")}` +
            (__classPrivateFieldGet(this, _PerfProbe_dropped, "f") > 0 ? ` dropped ${__classPrivateFieldGet(this, _PerfProbe_dropped, "f")}` : '');
    }
}, _PerfProbe_send = function _PerfProbe_send(text) {
    var _a;
    __classPrivateFieldGet(this, _PerfProbe_queue, "f").push(text);
    while (__classPrivateFieldGet(this, _PerfProbe_queue, "f").length > MAX_QUEUED_BATCHES) {
        __classPrivateFieldGet(this, _PerfProbe_queue, "f").shift();
        __classPrivateFieldSet(this, _PerfProbe_dropped, (_a = __classPrivateFieldGet(this, _PerfProbe_dropped, "f"), _a++, _a), "f");
    }
    __classPrivateFieldGet(this, _PerfProbe_instances, "m", _PerfProbe_drainQueue).call(this);
}, _PerfProbe_drainQueue = function _PerfProbe_drainQueue() {
    var _a;
    while (__classPrivateFieldGet(this, _PerfProbe_queue, "f").length > 0 && __classPrivateFieldGet(this, _PerfProbe_transport, "f") !== null && __classPrivateFieldGet(this, _PerfProbe_transport, "f").call(this, __classPrivateFieldGet(this, _PerfProbe_queue, "f")[0])) {
        __classPrivateFieldGet(this, _PerfProbe_queue, "f").shift();
        __classPrivateFieldSet(this, _PerfProbe_sent, (_a = __classPrivateFieldGet(this, _PerfProbe_sent, "f"), _a++, _a), "f");
    }
};
export const perfProbe = PROBE_ENABLED ? new PerfProbe(PROBE_LABEL, PARAMS.get('raw') !== '0') : null;
// FPS counter (#fps, upstream): mvv-custom shows it by default, with or without probe; fps=0 hides it
// (fps=1 is still accepted and means the default). Upstream updates the counter every second even
// while it is hidden, so showing it adds no measurement or communication; it is independent of probe.
// Inline style overrides "display: none" in mvv.css; [9]/[F9] still toggles it.
if (PARAMS.get('fps') !== '0') {
    const el = document.getElementById('fps');
    if (el !== null)
        el.style.display = 'block';
}
if (perfProbe !== null) {
    perfProbe.showHud();
}
//# sourceMappingURL=perfprobe.js.map