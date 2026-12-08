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

import { coordinator, recorder } from './mvv.js';
import { MidiEvent } from './smf.js';
import { NET_MIDI_URL } from './netconfig.js';
import { perfProbe } from './perfprobe.js';

const RETRY_DELAYS_MS = [1000, 2000, 3000, 5000];
const SILENCE_TIMEOUT_MS = 25000;   // the server must send something (e.g. a tick) more often than this
const WATCHDOG_INTERVAL_MS = 5000;
const RESUME_RECONNECT_AFTER_MS = 5000; // hidden longer than this -> reconnect on return
const LABEL_VISIBLE_MS = 4000;
// Tablet Wi-Fi power saving holds incoming packets until the next beacon (~100 ms) when traffic is
// sparse, which delays every note. Measured on an Android tablet: RTT median ~110 ms with a
// message every 1 s, 6-8 ms with one every 200 ms or faster. Sending a tiny ping keeps the radio awake.
const KEEP_AWAKE_INTERVAL_MS = 100;

type State = 'connecting' | 'connected' | 'no-midi' | 'disconnected';

const LABELS: Record<State, string> = {
    'connecting': 'PCに接続中',
    'connected': '接続',
    'no-midi': 'PC接続・MIDIなし',
    'disconnected': 'PC未接続・再接続待ち',
};

class NetMidiInput {
    #url: string;
    #ws: WebSocket | null = null;
    #retryIndex = 0;
    #retryTimer: number | null = null;
    #lastMessageAt = 0;
    #hiddenAt: number | null = null;
    #portName = 'network';
    #el: HTMLElement;
    #labelTimer: number | null = null;
    #state: State | null = null;

    constructor(url: string) {
        this.#url = url;
        this.#el = document.createElement('div');
        this.#el.id = 'net-status';
        this.#el.innerHTML = '<span class="dot"></span><span class="label"></span>';
        this.#el.title = url;
        document.body.appendChild(this.#el);

        setInterval(() => this.#watchdog(), WATCHDOG_INTERVAL_MS);
        setInterval(() => this.#keepAwake(), KEEP_AWAKE_INTERVAL_MS);
        document.addEventListener('visibilitychange', () => this.#onVisibilityChange());
        window.addEventListener('online', () => this.#reconnectNow('online'));
        perfProbe?.setTransport((text) => {
            const ws = this.#ws;
            if (ws === null || ws.readyState !== WebSocket.OPEN) return false;
            ws.send(text);
            return true;
        });
    }

    start(): void {
        this.#connect();
    }

    #connect(): void {
        this.#clearRetry();
        // While retrying after a failure keep showing "disconnected" instead of flickering.
        if (this.#state !== 'disconnected') {
            this.#setState('connecting');
        }
        let ws: WebSocket;
        try {
            ws = new WebSocket(this.#url);
        } catch (e) {
            console.log('netinput: invalid server url', this.#url, e);
            this.#scheduleRetry();
            return;
        }
        this.#ws = ws;
        this.#lastMessageAt = performance.now();

        ws.onopen = () => {
            this.#retryIndex = 0;
            this.#lastMessageAt = performance.now();
            perfProbe?.event('ws_open', {});
            perfProbe?.onConnected();
        };
        ws.onmessage = (ev) => {
            if (ws !== this.#ws) return;
            this.#lastMessageAt = performance.now();
            this.#onServerMessage(ev.data);
        };
        ws.onclose = () => {
            if (ws !== this.#ws) return;
            this.#ws = null;
            // Note-offs sent while we are disconnected will never arrive.
            this.#resetNotes();
            this.#setState('disconnected');
            this.#scheduleRetry();
        };
        ws.onerror = () => {
            // onclose follows and handles the retry.
        };
    }

    #onServerMessage(text: string): void {
        let msg: any;
        try {
            msg = JSON.parse(text);
        } catch {
            return;
        }
        switch (msg.type) {
            case 'midi': {
                const data: number[] = msg.data;
                // Web MIDI in MVV never receives SysEx (no sysex permission). Keep the same behavior.
                if (!Array.isArray(data) || data.length === 0 || data[0] === 0xF0) {
                    return;
                }
                coordinator.onMidiMessage(new MidiEvent(performance.now(), data, this.#portName));
                perfProbe?.midi(data, msg.seq);
                return;
            }
            case 'hello':
                // Fresh connection, possibly to a restarted server: nothing pressed is known to be pressed.
                this.#resetNotes();
                this.#onMidiStatus(msg.midi);
                return;
            case 'status':
                if (!msg.midi?.connected) {
                    this.#resetNotes();
                }
                this.#onMidiStatus(msg.midi);
                return;
            default:
                return; // tick etc.
        }
    }

    #onMidiStatus(midi: { connected: boolean, portName: string | null } | undefined): void {
        if (midi?.portName) {
            this.#portName = midi.portName;
        }
        this.#setState(midi?.connected ? 'connected' : 'no-midi');
    }

    // Clear stuck notes and pedals. Leave a playing recording alone.
    #resetNotes(): void {
        if (recorder.isPlaying) {
            return;
        }
        coordinator.resetMidi();
        perfProbe?.midiReset();
    }

    #scheduleRetry(): void {
        this.#clearRetry();
        const delay = RETRY_DELAYS_MS[Math.min(this.#retryIndex, RETRY_DELAYS_MS.length - 1)];
        this.#retryIndex++;
        this.#retryTimer = window.setTimeout(() => this.#connect(), delay);
    }

    #clearRetry(): void {
        if (this.#retryTimer !== null) {
            clearTimeout(this.#retryTimer);
            this.#retryTimer = null;
        }
    }

    // Drop the current socket (even if it looks open) and connect again right away.
    #reconnectNow(reason: string): void {
        console.log('netinput: reconnect', reason);
        perfProbe?.event('ws_reconnect', { reason });
        const old = this.#ws;
        this.#ws = null;
        if (old !== null) {
            old.onclose = null;
            old.close();
        }
        this.#resetNotes();
        this.#retryIndex = 0;
        this.#setState('connecting');
        this.#connect();
    }

    #keepAwake(): void {
        if (document.hidden || this.#ws === null || this.#ws.readyState !== WebSocket.OPEN) {
            return;
        }
        this.#ws.send('{"type":"ping"}');
    }

    #watchdog(): void {
        if (document.hidden || this.#ws === null || this.#ws.readyState !== WebSocket.OPEN) {
            return;
        }
        if (performance.now() - this.#lastMessageAt > SILENCE_TIMEOUT_MS) {
            this.#reconnectNow('silence');
        }
    }

    // After sleep or a trip to the background the socket is often dead without knowing it.
    #onVisibilityChange(): void {
        if (document.hidden) {
            this.#hiddenAt = performance.now();
            return;
        }
        const hiddenFor = this.#hiddenAt === null ? 0 : performance.now() - this.#hiddenAt;
        this.#hiddenAt = null;
        if (hiddenFor > RESUME_RECONNECT_AFTER_MS || this.#ws === null) {
            this.#reconnectNow('resume');
        }
    }

    // Small indicator under the FPS counter. The label shows for a moment after a change;
    // while connected only a faint dot stays.
    #setState(state: State): void {
        if (state === this.#state) {
            return;
        }
        this.#state = state;
        this.#el.dataset.state = state;
        (this.#el.querySelector('.label') as HTMLElement).textContent = LABELS[state];
        this.#el.classList.add('show-label');
        if (this.#labelTimer !== null) {
            clearTimeout(this.#labelTimer);
            this.#labelTimer = null;
        }
        if (state === 'connected') {
            this.#labelTimer = window.setTimeout(() => this.#el.classList.remove('show-label'), LABEL_VISIBLE_MS);
        }
    }
}

if (NET_MIDI_URL !== null) {
    new NetMidiInput(NET_MIDI_URL).start();
}
