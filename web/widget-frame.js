// A widget's page in an element of the app: its signed address, its frame, its line to the app (widget-bridge.js), and
// the app's look (widget-theme.js). A new version loads behind the page that shows and takes its place once it has drawn,
// at the same scroll position. Plain DOM: nothing that draws the app again moves it.
import { api } from "./store.js";
import { attachWidget } from "./widget-bridge.js";
import { watchTheme, widgetFonts, widgetTheme } from "./widget-theme.js";

const FADE_MS = 160;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Put the widget `id` in `holder`, an element with `class="widget-stage"`. `kept()` gives its device memory at each
 * start; `ready()` says that a page shows; `failed(message)` that none could start; `report(message)` a problem of a
 * page that runs. `kept` and `memory` also get the hash of a page that asked for live data, which keeps its own, or
 * null. The other options are those of `attachWidget`; only the page that shows is heard. `carry` is what
 * `leave()` of an earlier mount gave: a widget that goes to another window starts again there.
 */
export function mountWidget(holder, { id, name, kept, carry, ready, failed, ...options }) {
    const page = holder.ownerDocument;
    let front = null;
    let next = null;
    let live = null;
    let view = null;
    let theme = widgetTheme(holder);
    let gone = false;
    let wanted = null;

    void widgetFonts();

    const drop = (one) => {
        // The question for the new version goes with it.
        if (one.waits) {
            one.waits = false;
            options.waits?.(false);
        }

        one.request.abort();
        one.bridge?.dispose();
        one.frame?.remove();
    };

    /** The new page shows, and fades in over the old one. What the person typed there and nothing saved goes to the line. */
    async function swap(one) {
        // A change on its way, or a message that the person reviews, ends first.
        while (front?.bridge.busy() && next === one) {
            await wait(100);
        }

        let from = front ? await front.bridge.leave() : carry;

        // Something runs there that a new page would stop, or a text stands in it that nothing saved: the new version
        // waits until that is over, or until the person asks for it.
        while (front && from.held && next === one && !one.asked) {
            one.waits = true;
            options.waits?.(true);
            await Promise.race([wait(2000), new Promise((resolve) => (one.go = resolve))]);
            from = await front.bridge.leave();
        }

        if (next !== one) {
            return;
        }

        one.waits = false;
        options.waits?.(false);

        const old = front;

        one.frame.removeAttribute("tabindex");

        // Never take the focus from someone who types elsewhere in the app.
        if (old && page.activeElement === old.frame) {
            one.frame.focus({ preventScroll: true });
        }

        if (from) {
            one.bridge.arrive(from);
        }

        carry = null;
        front = one;
        next = null;

        // What the page before it read live ends now.
        if (!one.said.has("live")) {
            options.live?.(null);
        }

        one.said.forEach((tell) => tell());
        one.frame.dataset.ready = "";
        ready?.(one.version);

        if (old) {
            old.frame.tabIndex = -1;
            await wait(FADE_MS);
            drop(old);
        }
    }

    /** Show `version`. The page that shows stays until this one has drawn, or for good when it does not start. */
    async function open(version) {
        // A page starts with its state: before the first one is here, only note which version it is about.
        wanted = version;

        if (
            gone ||
            !live?.snapshot ||
            next?.version === version ||
            (!next && front?.version === version)
        ) {
            return;
        }

        if (next) {
            drop(next);
        }

        const one = { version, request: new AbortController(), said: new Map() };

        next = one;

        const fail = (message) => {
            drop(one);

            if (front === one) {
                front = wanted = null;
                failed(message);
            } else if (next === one) {
                next = wanted = null;

                if (front) {
                    options.report?.(`Version ${version} did not start. ${message}`);
                } else {
                    failed(message);
                }
            }
        };

        try {
            const signed = await api(
                `things/${id}/frame`,
                { version },
                { signal: one.request.signal },
            );
            const url = new URL(signed.url, location.origin);

            if (
                url.origin !== location.origin ||
                url.pathname !== `/widget/frame/${id}/${version}` ||
                !url.searchParams.get("t")
            ) {
                throw new Error("Invalid widget frame address.");
            }

            if (next !== one) {
                return;
            }

            const frame = page.createElement("iframe");
            const offline = typeof signed.live === "string";
            const own = offline ? signed.live : null;

            one.frame = frame;
            one.offline = offline;
            frame.className = "widget-frame";
            frame.title = `${name?.() ?? "Widget"} · v${version}`;
            frame.setAttribute("sandbox", "allow-scripts allow-modals");
            frame.referrerPolicy = "no-referrer";
            // Not inert: that ends too late for the focus to go into the page.
            frame.tabIndex = -1;
            // The page's first script reads this and empties it: the look and the memory are there at the first paint.
            frame.name = JSON.stringify({
                channel: "pocket-html-widget",
                theme,
                view,
                kept: kept?.(own) ?? null,
                ...(offline && { live: true }),
            });
            frame.src = url.href;

            // What a page says before it shows counts from then on: the newest of each kind.
            const heard = (kind, more) => (value) => {
                if (front === one) {
                    options[kind]?.(value, more);
                } else {
                    one.said.set(kind, () => options[kind]?.(value, more));
                }
            };

            holder.append(frame);

            const drawn = () => {
                if (next === one && !one.drawn) {
                    one.drawn = true;
                    void swap(one);
                }
            };

            one.bridge = attachWidget(frame, {
                ...options,
                id,
                version,
                url: url.href,
                current: () => !gone && (options.current?.() ?? true),
                title: heard("title"),
                short: heard("short"),
                needs: heard("needs"),
                memory: heard("memory", own),
                live: heard("live"),
                offline,
                drafts: heard("drafts"),
                alert: (text) => front === one && options.alert?.(text),
                // Only the page that shows can ask: another one's question comes when it shows.
                review: heard("review"),
                failed: fail,
                drawn,
                loaded({ kit }) {
                    frame.toggleAttribute("data-kit", kit);

                    if (kit) {
                        void widgetFonts().then((faces) => one.bridge.fonts(faces));
                    }

                    // A page in a hidden tab draws nothing: do not wait for it.
                    setTimeout(drawn, 700);
                },
            });
            one.bridge.update(live);
        } catch (reason) {
            if (!one.request.signal.aborted) {
                fail(reason.message);
            }
        }
    }

    const both = (action) => {
        for (const one of [front, next]) {
            if (one?.bridge) {
                action(one.bridge);
            }
        }
    };

    const unwatch = watchTheme(() => {
        const now = widgetTheme(holder);

        if (JSON.stringify(now) !== JSON.stringify(theme)) {
            theme = now;
            both((bridge) => bridge.theme(theme));
            void widgetFonts().then(
                (faces) => front?.frame.hasAttribute("data-kit") && front.bridge.fonts(faces),
            );
        }
    });

    return {
        open,
        update(value) {
            live = value;
            both((bridge) => bridge.update(live));

            if (!front && !next && wanted !== null) {
                void open(wanted);
            }
        },
        show(value) {
            view = value;
            both((bridge) => bridge.show(view));
        },
        /** `{ lost, … }`: give it as `carry` to the mount that comes after. null while no page shows. */
        async leave() {
            // A change on its way to the server ends first: the page that sent it hears that it is stored.
            for (let tries = 0; tries < 20 && front?.bridge.busy(); tries++) {
                await wait(50);
            }

            const busy = front?.bridge.busy();
            const left = front ? await front.bridge.leave() : null;

            return left && busy ? { ...left, held: true, lost: true } : left;
        },
        live: (now) => front?.bridge.live(now),
        putBack: () => front?.bridge.putBack(),
        forget: () => front?.bridge.forget(),
        /** The person wants the new version now. */
        renew() {
            if (next) {
                next.asked = true;
                next.go?.();
            }
        },
        /**
         * `{ html, width, version }`: the page as it looks now (`widget-picture.js`). null while none shows, and for a
         * page with live data: no copy of that stays.
         */
        async picture() {
            const one = front?.offline ? null : front;
            const width = one?.frame.clientWidth;
            const html = width > 0 ? await one.bridge.picture() : null;

            return html === null ? null : { html, width, version: one.version };
        },
        dispose() {
            gone = true;
            unwatch();

            for (const one of [front, next]) {
                if (one) {
                    drop(one);
                }
            }

            front = next = null;
        },
    };
}
