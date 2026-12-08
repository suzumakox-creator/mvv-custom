/**
 * @file netinput.ts
 * @description Network MIDI input for mvv-custom.
 *
 * Receives MIDI from a network MIDI server over WebSocket and feeds it to the same
 * coordinator.onMidiMessage() the Web MIDI input uses, so drawing, recording and the
 * rest of MVV work unchanged. Loaded as a separate module after mvv.js.
 *
 * The protocol is specified in NETWORK_MIDI_PROTOCOL.md (protocol 1). In short:
 *   server -> client: hello, midi {data: number[]}, status, tick, pong (JSON text)
 *   client -> server: ping, probe (only with ?probe=, see perfprobe.ts)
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
var _NetMidiInput_instances, _NetMidiInput_url, _NetMidiInput_ws, _NetMidiInput_retryIndex, _NetMidiInput_retryTimer, _NetMidiInput_lastMessageAt, _NetMidiInput_hiddenAt, _NetMidiInput_portName, _NetMidiInput_el, _NetMidiInput_labelTimer, _NetMidiInput_state, _NetMidiInput_connect, _NetMidiInput_onServerMessage, _NetMidiInput_onMidiStatus, _NetMidiInput_resetNotes, _NetMidiInput_scheduleRetry, _NetMidiInput_clearRetry, _NetMidiInput_reconnectNow, _NetMidiInput_keepAwake, _NetMidiInput_watchdog, _NetMidiInput_onVisibilityChange, _NetMidiInput_setState;
import { coordinator, recorder } from './mvv.js';
import { MidiEvent } from './smf.js';
import { NET_MIDI_URL } from './netconfig.js';
import { perfProbe } from './perfprobe.js';
const RETRY_DELAYS_MS = [1000, 2000, 3000, 5000];
const SILENCE_TIMEOUT_MS = 25000; // the server must send something (e.g. a tick) more often than this
const WATCHDOG_INTERVAL_MS = 5000;
const RESUME_RECONNECT_AFTER_MS = 5000; // hidden longer than this -> reconnect on return
const LABEL_VISIBLE_MS = 4000;
// Tablet Wi-Fi power saving holds incoming packets until the next beacon (~100 ms) when traffic is
// sparse, which delays every note. Measured on an Android tablet: RTT median ~110 ms with a
// message every 1 s, 6-8 ms with one every 200 ms or faster. Sending a tiny ping keeps the radio awake.
const KEEP_AWAKE_INTERVAL_MS = 100;
const LABELS = {
    'connecting': 'PCに接続中',
    'connected': '接続',
    'no-midi': 'PC接続・MIDIなし',
    'disconnected': 'PC未接続・再接続待ち',
};
class NetMidiInput {
    constructor(url) {
        _NetMidiInput_instances.add(this);
        _NetMidiInput_url.set(this, void 0);
        _NetMidiInput_ws.set(this, null);
        _NetMidiInput_retryIndex.set(this, 0);
        _NetMidiInput_retryTimer.set(this, null);
        _NetMidiInput_lastMessageAt.set(this, 0);
        _NetMidiInput_hiddenAt.set(this, null);
        _NetMidiInput_portName.set(this, 'network');
        _NetMidiInput_el.set(this, void 0);
        _NetMidiInput_labelTimer.set(this, null);
        _NetMidiInput_state.set(this, null);
        __classPrivateFieldSet(this, _NetMidiInput_url, url, "f");
        __classPrivateFieldSet(this, _NetMidiInput_el, document.createElement('div'), "f");
        __classPrivateFieldGet(this, _NetMidiInput_el, "f").id = 'net-status';
        __classPrivateFieldGet(this, _NetMidiInput_el, "f").innerHTML = '<span class="dot"></span><span class="label"></span>';
        __classPrivateFieldGet(this, _NetMidiInput_el, "f").title = url;
        document.body.appendChild(__classPrivateFieldGet(this, _NetMidiInput_el, "f"));
        setInterval(() => __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_watchdog).call(this), WATCHDOG_INTERVAL_MS);
        setInterval(() => __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_keepAwake).call(this), KEEP_AWAKE_INTERVAL_MS);
        document.addEventListener('visibilitychange', () => __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_onVisibilityChange).call(this));
        window.addEventListener('online', () => __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_reconnectNow).call(this, 'online'));
        perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.setTransport((text) => {
            const ws = __classPrivateFieldGet(this, _NetMidiInput_ws, "f");
            if (ws === null || ws.readyState !== WebSocket.OPEN)
                return false;
            ws.send(text);
            return true;
        });
    }
    start() {
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_connect).call(this);
    }
}
_NetMidiInput_url = new WeakMap(), _NetMidiInput_ws = new WeakMap(), _NetMidiInput_retryIndex = new WeakMap(), _NetMidiInput_retryTimer = new WeakMap(), _NetMidiInput_lastMessageAt = new WeakMap(), _NetMidiInput_hiddenAt = new WeakMap(), _NetMidiInput_portName = new WeakMap(), _NetMidiInput_el = new WeakMap(), _NetMidiInput_labelTimer = new WeakMap(), _NetMidiInput_state = new WeakMap(), _NetMidiInput_instances = new WeakSet(), _NetMidiInput_connect = function _NetMidiInput_connect() {
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_clearRetry).call(this);
    // While retrying after a failure keep showing "disconnected" instead of flickering.
    if (__classPrivateFieldGet(this, _NetMidiInput_state, "f") !== 'disconnected') {
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_setState).call(this, 'connecting');
    }
    let ws;
    try {
        ws = new WebSocket(__classPrivateFieldGet(this, _NetMidiInput_url, "f"));
    }
    catch (e) {
        console.log('netinput: invalid server url', __classPrivateFieldGet(this, _NetMidiInput_url, "f"), e);
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_scheduleRetry).call(this);
        return;
    }
    __classPrivateFieldSet(this, _NetMidiInput_ws, ws, "f");
    __classPrivateFieldSet(this, _NetMidiInput_lastMessageAt, performance.now(), "f");
    ws.onopen = () => {
        __classPrivateFieldSet(this, _NetMidiInput_retryIndex, 0, "f");
        __classPrivateFieldSet(this, _NetMidiInput_lastMessageAt, performance.now(), "f");
        perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.event('ws_open', {});
        perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.onConnected();
    };
    ws.onmessage = (ev) => {
        if (ws !== __classPrivateFieldGet(this, _NetMidiInput_ws, "f"))
            return;
        __classPrivateFieldSet(this, _NetMidiInput_lastMessageAt, performance.now(), "f");
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_onServerMessage).call(this, ev.data);
    };
    ws.onclose = () => {
        if (ws !== __classPrivateFieldGet(this, _NetMidiInput_ws, "f"))
            return;
        __classPrivateFieldSet(this, _NetMidiInput_ws, null, "f");
        // Note-offs sent while we are disconnected will never arrive.
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_resetNotes).call(this);
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_setState).call(this, 'disconnected');
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_scheduleRetry).call(this);
    };
    ws.onerror = () => {
        // onclose follows and handles the retry.
    };
}, _NetMidiInput_onServerMessage = function _NetMidiInput_onServerMessage(text) {
    var _a;
    let msg;
    try {
        msg = JSON.parse(text);
    }
    catch (_b) {
        return;
    }
    switch (msg.type) {
        case 'midi': {
            const data = msg.data;
            // Web MIDI in MVV never receives SysEx (no sysex permission). Keep the same behavior.
            if (!Array.isArray(data) || data.length === 0 || data[0] === 0xF0) {
                return;
            }
            coordinator.onMidiMessage(new MidiEvent(performance.now(), data, __classPrivateFieldGet(this, _NetMidiInput_portName, "f")));
            perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.midi(data, msg.seq);
            return;
        }
        case 'hello':
            // Fresh connection, possibly to a restarted server: nothing pressed is known to be pressed.
            __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_resetNotes).call(this);
            __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_onMidiStatus).call(this, msg.midi);
            return;
        case 'status':
            if (!((_a = msg.midi) === null || _a === void 0 ? void 0 : _a.connected)) {
                __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_resetNotes).call(this);
            }
            __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_onMidiStatus).call(this, msg.midi);
            return;
        default:
            return; // tick etc.
    }
}, _NetMidiInput_onMidiStatus = function _NetMidiInput_onMidiStatus(midi) {
    if (midi === null || midi === void 0 ? void 0 : midi.portName) {
        __classPrivateFieldSet(this, _NetMidiInput_portName, midi.portName, "f");
    }
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_setState).call(this, (midi === null || midi === void 0 ? void 0 : midi.connected) ? 'connected' : 'no-midi');
}, _NetMidiInput_resetNotes = function _NetMidiInput_resetNotes() {
    if (recorder.isPlaying) {
        return;
    }
    coordinator.resetMidi();
    perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.midiReset();
}, _NetMidiInput_scheduleRetry = function _NetMidiInput_scheduleRetry() {
    var _a;
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_clearRetry).call(this);
    const delay = RETRY_DELAYS_MS[Math.min(__classPrivateFieldGet(this, _NetMidiInput_retryIndex, "f"), RETRY_DELAYS_MS.length - 1)];
    __classPrivateFieldSet(this, _NetMidiInput_retryIndex, (_a = __classPrivateFieldGet(this, _NetMidiInput_retryIndex, "f"), _a++, _a), "f");
    __classPrivateFieldSet(this, _NetMidiInput_retryTimer, window.setTimeout(() => __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_connect).call(this), delay), "f");
}, _NetMidiInput_clearRetry = function _NetMidiInput_clearRetry() {
    if (__classPrivateFieldGet(this, _NetMidiInput_retryTimer, "f") !== null) {
        clearTimeout(__classPrivateFieldGet(this, _NetMidiInput_retryTimer, "f"));
        __classPrivateFieldSet(this, _NetMidiInput_retryTimer, null, "f");
    }
}, _NetMidiInput_reconnectNow = function _NetMidiInput_reconnectNow(reason) {
    console.log('netinput: reconnect', reason);
    perfProbe === null || perfProbe === void 0 ? void 0 : perfProbe.event('ws_reconnect', { reason });
    const old = __classPrivateFieldGet(this, _NetMidiInput_ws, "f");
    __classPrivateFieldSet(this, _NetMidiInput_ws, null, "f");
    if (old !== null) {
        old.onclose = null;
        old.close();
    }
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_resetNotes).call(this);
    __classPrivateFieldSet(this, _NetMidiInput_retryIndex, 0, "f");
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_setState).call(this, 'connecting');
    __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_connect).call(this);
}, _NetMidiInput_keepAwake = function _NetMidiInput_keepAwake() {
    if (document.hidden || __classPrivateFieldGet(this, _NetMidiInput_ws, "f") === null || __classPrivateFieldGet(this, _NetMidiInput_ws, "f").readyState !== WebSocket.OPEN) {
        return;
    }
    __classPrivateFieldGet(this, _NetMidiInput_ws, "f").send('{"type":"ping"}');
}, _NetMidiInput_watchdog = function _NetMidiInput_watchdog() {
    if (document.hidden || __classPrivateFieldGet(this, _NetMidiInput_ws, "f") === null || __classPrivateFieldGet(this, _NetMidiInput_ws, "f").readyState !== WebSocket.OPEN) {
        return;
    }
    if (performance.now() - __classPrivateFieldGet(this, _NetMidiInput_lastMessageAt, "f") > SILENCE_TIMEOUT_MS) {
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_reconnectNow).call(this, 'silence');
    }
}, _NetMidiInput_onVisibilityChange = function _NetMidiInput_onVisibilityChange() {
    if (document.hidden) {
        __classPrivateFieldSet(this, _NetMidiInput_hiddenAt, performance.now(), "f");
        return;
    }
    const hiddenFor = __classPrivateFieldGet(this, _NetMidiInput_hiddenAt, "f") === null ? 0 : performance.now() - __classPrivateFieldGet(this, _NetMidiInput_hiddenAt, "f");
    __classPrivateFieldSet(this, _NetMidiInput_hiddenAt, null, "f");
    if (hiddenFor > RESUME_RECONNECT_AFTER_MS || __classPrivateFieldGet(this, _NetMidiInput_ws, "f") === null) {
        __classPrivateFieldGet(this, _NetMidiInput_instances, "m", _NetMidiInput_reconnectNow).call(this, 'resume');
    }
}, _NetMidiInput_setState = function _NetMidiInput_setState(state) {
    if (state === __classPrivateFieldGet(this, _NetMidiInput_state, "f")) {
        return;
    }
    __classPrivateFieldSet(this, _NetMidiInput_state, state, "f");
    __classPrivateFieldGet(this, _NetMidiInput_el, "f").dataset.state = state;
    __classPrivateFieldGet(this, _NetMidiInput_el, "f").querySelector('.label').textContent = LABELS[state];
    __classPrivateFieldGet(this, _NetMidiInput_el, "f").classList.add('show-label');
    if (__classPrivateFieldGet(this, _NetMidiInput_labelTimer, "f") !== null) {
        clearTimeout(__classPrivateFieldGet(this, _NetMidiInput_labelTimer, "f"));
        __classPrivateFieldSet(this, _NetMidiInput_labelTimer, null, "f");
    }
    if (state === 'connected') {
        __classPrivateFieldSet(this, _NetMidiInput_labelTimer, window.setTimeout(() => __classPrivateFieldGet(this, _NetMidiInput_el, "f").classList.remove('show-label'), LABEL_VISIBLE_MS), "f");
    }
};
if (NET_MIDI_URL !== null) {
    new NetMidiInput(NET_MIDI_URL).start();
}
//# sourceMappingURL=netinput.js.map