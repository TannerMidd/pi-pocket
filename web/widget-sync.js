// The server's copy of this device's widget layout (docs/plans/widgets-anywhere.md, section 7): saved a second after the
// last change, and read only when this device has none of its own, after a sign-out or on a new device.
import { api, store, uid } from "./store.js";

/** Not a person's: it stays after a sign-out, so that the device finds its layout again. */
const DEVICE = "pocket.widget-device";
const SAVE_MS = 1000;

let own = null;
let timer = 0;
let pending = null;
let stopped = false;

function device() {
    try {
        own ??= localStorage.getItem(DEVICE);

        if (!own) {
            own = uid();
            localStorage.setItem(DEVICE, own);
        }
    } catch {
        own ??= uid();
    }

    return own;
}

/** "Chrome on Mac": how a person tells their devices apart. */
function deviceName() {
    const agent = navigator.userAgent;
    const find = (list) => list.find(([, sign]) => sign.test(agent))?.[0];
    const system = find([
        ["iPhone", /iPhone/],
        ["iPad", /iPad/],
        ["Android", /Android/],
        ["Mac", /Mac/],
        ["Windows", /Windows/],
        ["Linux", /Linux/],
    ]);
    const browser = find([
        ["Edge", /Edg\//],
        ["Firefox", /Firefox/],
        ["Chrome", /Chrome/],
        ["Safari", /Safari/],
    ]);

    return [browser, system].filter(Boolean).join(" on ") || "Browser";
}

function send(options) {
    clearTimeout(timer);

    if (pending === null) {
        return;
    }

    const { form, layout } = pending;

    pending = null;
    api(
        `widget-layouts/${device()}`,
        { name: deviceName(), app: "web", form, layout },
        { method: "PUT", ...options },
    ).catch(() => {
        // The device has its own copy, and the next change sends all of it again.
    });
}

export function syncLayout(form, layout) {
    if (!stopped) {
        pending = { form, layout };
        clearTimeout(timer);
        timer = setTimeout(send, SAVE_MS);
    }
}

addEventListener("pagehide", () => send({ keepalive: true }));
addEventListener("pocket:signedOut", () => {
    send({ keepalive: true });
    stopped = true;
});

/** The layout that this device had, or the newest of one like it. null when the person has none. */
export async function keptLayout(form) {
    // The server says with its first event whether there is one: a tab can know the person before that.
    if (store.state.widgetLayouts === undefined) {
        await new Promise((resolve) => {
            const stop = store.subscribe((state) => {
                if (state.widgetLayouts !== undefined) {
                    stop();
                    resolve();
                }
            });
        });
    }

    if (store.state.widgetLayouts !== true) {
        return null;
    }

    const { devices } = await api("widget-layouts");

    return (
        devices.find((each) => each.device === device()) ??
        devices.find((each) => each.form === form) ??
        null
    )?.layout;
}
