// The widget kit's script (docs/widgets.md, "The kit"): it puts the app's theme on the page, shows the page once it is
// complete, and defines the two controls that HTML does not have. A classic script, with no import: it is put inside the
// widget's page (src/server/http/thing-frame.ts), after the bridge. On a public link there is no `pi`.
(() => {
    const root = document.documentElement;
    const { pi } = window;
    const sheet = document.createElement("style");

    document.getElementById("pocket-kit").after(sheet);

    // ─── The theme, the place, and the first look ───

    pi?.theme.watch(({ mode, motion, vars }) => {
        const list = Object.entries(vars).map(([name, value]) => `--${name}:${value}`);

        // In the kit's own layer: a colour that the widget sets itself stays.
        sheet.textContent = `@layer pocket{:root{color-scheme:${mode};${list.join(";")}}}`;
        root.dataset.mode = mode;
        root.dataset.motion = motion;
    });
    pi?.view.watch(({ place, visible }) => {
        root.dataset.place = place;
        root.toggleAttribute("data-hidden", !visible);
    });
    // A widget that draws its list again after each change takes the focus away with the old elements. Before it draws,
    // note where the focus is; after, give it to what stands there now.
    pi?.state.watch(() => {
        const focused = document.activeElement;

        if (!focused || focused === document.body) {
            return;
        }

        const path = [];

        for (let each = focused; each !== document.body; each = each.parentElement) {
            path.unshift([...each.parentElement.children].indexOf(each));
        }

        queueMicrotask(() => {
            if (!focused.isConnected && document.activeElement === document.body) {
                path.reduce((part, at) => part?.children[at], document.body)?.focus();
            }
        });
    });

    if (!pi && matchMedia("(prefers-reduced-motion: reduce)").matches) {
        root.dataset.motion = "reduced";
    }

    root.dataset.wait = "";

    const parsed = new Promise((resolve) => addEventListener("DOMContentLoaded", resolve));
    const soon = new Promise((resolve) => setTimeout(resolve, 600));

    Promise.race([soon, Promise.all([parsed, pi?.state.get(), pi?.theme.fonts])]).then(() =>
        root.removeAttribute("data-wait"),
    );

    // ─── What moves: one loop for the whole page, which sleeps while nobody sees it ───

    const moving = new Set();
    let hidden = false;
    let frame = 0;
    let before = 0;

    const step = (now) => {
        const passed = Math.min(64, now - before);

        before = now;
        frame = 0;

        for (const each of [...moving]) {
            if (each(now, passed) === false) {
                moving.delete(each);
            }
        }

        wake();
    };

    const wake = () => {
        if (frame === 0 && moving.size > 0 && !hidden) {
            frame = requestAnimationFrame(step);
        }
    };

    pi?.view.watch(({ visible }) => {
        hidden = !visible;
        wake();
    });

    window.kit = Object.freeze({
        parsed,
        /** Whether this person wants no movement. */
        get still() {
            return root.dataset.motion === "reduced";
        },
        /** Run `draw(now, passed)` before each picture, until it returns false. Returns a function that stops it. */
        frame(draw) {
            moving.add(draw);
            wake();

            return () => moving.delete(draw);
        },
        // The part cheer.js puts its function here.
        cheer: (element) => window.dispatchEvent(new CustomEvent("kit-cheer", { detail: element })),
    });
})();
