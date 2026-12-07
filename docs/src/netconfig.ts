/**
 * @file netconfig.ts
 * @description Network MIDI (mvv-custom) settings. Has no dependencies so mvv.ts can import it
 * without a circular import.
 *
 * The server URL comes from the "ws" URL parameter and is saved per device in localStorage:
 *   ?ws=192.168.1.10:3040         -> ws://192.168.1.10:3040/midi (saved)
 *   ?ws=ws://host:port/path       -> used as is (saved)
 *   ?ws=off                       -> forget the saved server, use Web MIDI again
 * When a server is set, Web MIDI input is not used at all (no permission prompt, no double input).
 */

'use strict';

const STORAGE_KEY = 'mvv_netMidiServer';
const DEFAULT_PATH = '/midi';

function normalize(value: string): string {
    if (/^wss?:\/\//.test(value)) {
        return value;
    }
    return `ws://${value}${DEFAULT_PATH}`;
}

function resolveServerUrl(): string | null {
    const param = new URLSearchParams(window.location.search).get('ws');
    if (param !== null) {
        if (param === '' || param === 'off') {
            localStorage.removeItem(STORAGE_KEY);
            return null;
        }
        const url = normalize(param);
        localStorage.setItem(STORAGE_KEY, url);
        return url;
    }
    return localStorage.getItem(STORAGE_KEY);
}

export const NET_MIDI_URL: string | null = resolveServerUrl();
export const isNetMidiEnabled: boolean = NET_MIDI_URL !== null;
