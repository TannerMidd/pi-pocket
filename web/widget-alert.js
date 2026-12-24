// A widget's alert: "Time for a break". It marks the widget (that part is the caller's), and with this person's yes for
// this widget, it also plays the app's short sound, and shows a notification of the system while the app is out of sight.
// The first alert asks. The app rings at a time that a widget gave (`short({ until, alert })`), so it is right also
// while the page of the widget sleeps.
import { personStorage } from "./person-storage.js";

const KEY = "widget-alerts";
/** The shortest time between two sounds of one widget: a page in a loop is one alert. */
const QUIET_MS = 10_000;
const LONGEST_MS = 24 * 60 * 60 * 1000;

const last = new Map();
const timers = new Map();
let audio = null;

function choices() {
    try {
        return JSON.parse(personStorage.get(KEY) ?? "{}");
    } catch {
        return {};
    }
}

/** Whether `id` may make a sound here: true, false, or undefined while nobody said. */
export const mayAlert = (id) => choices()[id];

/** Keep the person's answer, on this device. From a click: the browser asks about notifications only then. */
export function allowAlerts(id, yes) {
    personStorage.set(KEY, JSON.stringify({ ...choices(), [id]: yes }));

    if (yes) {
        chime();

        if (globalThis.Notification?.permission === "default") {
            void Notification.requestPermission();
        }
    }
}

/** Two soft notes. */
function chime() {
    try {
        audio ??= new window.AudioContext();
        void audio.resume();

        [659, 988].forEach((pitch, at) => {
            const note = audio.createOscillator();
            const volume = audio.createGain();
            const start = audio.currentTime + 0.02 + at * 0.14;

            note.frequency.value = pitch;
            volume.gain.setValueAtTime(0, start);
            volume.gain.linearRampToValueAtTime(0.09, start + 0.015);
            volume.gain.exponentialRampToValueAtTime(0.0001, start + 0.9);
            note.connect(volume).connect(audio.destination);
            note.start(start);
            note.stop(start + 1);
        });
    } catch {
        // No sound here: the mark on the widget says it.
    }
}

async function notification(id, name, text) {
    if (globalThis.Notification?.permission !== "granted") {
        return;
    }

    const options = { body: text, tag: `widget-${id}`, silent: true };

    try {
        const worker = await navigator.serviceWorker?.getRegistration();

        if (worker) {
            await worker.showNotification(name, options);
        } else {
            new Notification(name, options);
        }
    } catch {
        // The system refused it: the mark on the widget says it.
    }
}

/** Alert the person. `ask()` runs when they have not said yet whether this widget may. */
export function alertWidget(id, name, text, ask) {
    const allowed = mayAlert(id);

    if (allowed === undefined) {
        ask?.();
    }

    if (!allowed || Date.now() - (last.get(id) ?? 0) < QUIET_MS) {
        return;
    }

    last.set(id, Date.now());
    chime();

    if (document.hidden || !document.hasFocus()) {
        void notification(id, name, text);
    }
}

/** Nobody is signed in: nothing rings. */
export function stopAlerts() {
    for (const { timer } of timers.values()) {
        clearTimeout(timer);
    }

    timers.clear();
}

/** A page and the app each see the end a moment apart: a time this near is due, also when the page says the next one. */
const DUE_MS = 500;

/**
 * Ring for `id` at `until`, in place of an earlier time; without one, never. Call it with each short value, and with no
 * `ring` when the widget closes. An earlier time that is due now still rings.
 */
export function ringAt(id, until, ring) {
    const old = timers.get(id);

    clearTimeout(old?.timer);
    timers.delete(id);

    if (old && ring && old.until !== until && old.until - Date.now() <= DUE_MS) {
        old.ring();
    }

    const left = until - Date.now();

    if (left > 0 && left < LONGEST_MS) {
        const timer = setTimeout(() => {
            timers.delete(id);
            ring();
        }, left);

        timers.set(id, { timer, until, ring });
    }
}
