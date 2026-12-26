// The app on this device's home screen or desktop: whether it is there, and how this browser puts it there.
import { host } from "./host.js";
import { store } from "./store-state.js";

/** The browser's offer to install (Chromium's `beforeinstallprompt`), good for one use. */
let offer = null;
let installed = false;

addEventListener("beforeinstallprompt", (event) => {
    offer = event;
    store.set({});
});
addEventListener("appinstalled", () => {
    offer = null;
    installed = true;
    store.set({});
});

const running = matchMedia("(display-mode: standalone), (display-mode: window-controls-overlay)");

// An iPad says it is a Mac, but a Mac has no touch screen.
const appleTouch =
    /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

/**
 * How the app gets onto this device: `installed`, `offer` (`install()` asks the browser), `share` (Safari's Share menu on
 * iPhone and iPad, by hand), or null where this browser has no way we can name, or an embedder shows the app.
 */
export function installWay() {
    if (host !== null) {
        return null;
    }

    if (installed || running.matches || navigator.standalone === true) {
        return "installed";
    }

    return offer !== null ? "offer" : appleTouch ? "share" : null;
}

/** Ask the browser to install the app. */
export async function install() {
    const asked = offer;

    // Asked already, by a tap just before.
    if (asked === null) {
        return;
    }

    offer = null;

    try {
        await asked.prompt();

        const { outcome } = await asked.userChoice;

        installed ||= outcome === "accepted";
    } finally {
        // Chromium offers again after a no, with a new event.
        store.set({});
    }
}
