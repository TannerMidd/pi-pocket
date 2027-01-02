// `core:artifacts`. A module chooses an HTML artifact and a version. The app chooses the address and owns the frame,
// its sandbox, the first-page handshake, and all access to saved state and the message box.
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { useArtifactBridge, useBoundFrame } from "./artifact-bridge.js";
import { shownArtifacts } from "./artifact-service.js";
import { provideCore } from "./points.js";
import { canSteer, openSheet, store } from "./store.js";
import { html } from "./ui.js";

const get = (conversationId) =>
    store.state.conversationId === conversationId ? shownArtifacts(store.state) : null;

function subscribe(run) {
    let seen = shownArtifacts(store.state);
    let person = store.state.me;

    return store.subscribe((state) => {
        const next = shownArtifacts(state);

        if (next !== seen || person !== state.me) {
            seen = next;
            person = state.me;

            try {
                run();
            } catch (error) {
                console.error("An artifact listener failed", error);
            }
        }
    });
}

function page(conversationId, id, version) {
    const item = get(conversationId)?.find((entry) => entry.id === id);

    return item?.type === "html" && item.versions.some((entry) => entry.version === version)
        ? item
        : null;
}

const address = (item, version) =>
    `/a/${item.conversationId}/${encodeURIComponent(item.id)}/${version}`;

/** A change of person, session, artifact or version must make a new frame and a new channel. */
function Frame(props) {
    const { conversationId, id, version, mode } = props;
    const [, draw] = useState(0);

    useLayoutEffect(() => subscribe(() => draw((count) => count + 1)), []);

    const item = page(conversationId, id, version);

    if (!item) {
        return null;
    }

    const person = store.state.me.id;
    const src = address(item, version);

    return html`<${Page}
        key=${`${person}:${src}:${mode}`}
        item=${item}
        person=${person}
        src=${src}
        options=${props}
    />`;
}

function Page({ item, person, src, options }) {
    const { conversationId, id, title } = item;
    const { mode, version, colorScheme } = options;
    const thumbnail = mode === "thumbnail";
    const frame = useRef(null);
    const current = () =>
        frame.current?.isConnected &&
        store.state.me?.id === person &&
        page(conversationId, id, version);
    const send = (message) => Boolean(current() && bridge.send(message));
    const bridge = useArtifactBridge(frame, {
        artifact: id,
        source: `the design “${title}”`,
        enabled: mode === "interactive",
        onReady() {
            if (current()) {
                // No port, frame, or arbitrary messages. The bridge checks each argument and the person's role again.
                options.onReady?.(
                    Object.freeze({
                        inspect: (on) => send({ type: "pocket-inspect", on }),
                        editText: (on) => send({ type: "pocket-edit-text", on }),
                        tweak: (values) => canSteer() && send({ type: "pocket-tweak-set", values }),
                        highlight: (targets) => send({ type: "pocket-highlight", targets }),
                        goto: (slide) => send({ type: "pocket-goto", slide }),
                    }),
                );
            }
        },
        onMessage(message) {
            if (!current()) {
                return;
            }

            // Only checked inspector data. Saved state and follow-ups never reach a module.
            switch (message.type) {
                case "pocket-picked":
                    if (canSteer()) {
                        options.onPick?.(message.target);
                    }

                    break;
                case "pocket-text-edited":
                    if (canSteer()) {
                        options.onEdit?.(message.target, message.before, message.after);
                    }

                    break;
                case "pocket-size":
                    options.onSize?.(message.height);
                    break;
                case "pocket-pin":
                    options.onPin?.(message.label, message.rect ?? null);
                    break;
                case "pocket-tweaks":
                    options.onTweaks?.(message.knobs);
                    break;
                case "pocket-deck":
                    options.onDeck?.(message.slides, message.current);
                    break;
            }
        },
    });

    const frameSrc = useBoundFrame(frame, src, { enabled: mode === "interactive" });

    if (!frameSrc) {
        return null;
    }

    return html`<iframe
        ref=${frame}
        class=${options.class}
        src=${frameSrc}
        sandbox="allow-scripts allow-forms allow-modals allow-popups allow-pointer-lock allow-downloads"
        allow="fullscreen; clipboard-write; accelerometer; gyroscope"
        title=${options.title ?? title}
        loading=${thumbnail ? "lazy" : "eager"}
        style=${thumbnail ? "pointer-events:none" : colorScheme === "light" || colorScheme === "dark" ? `color-scheme:${colorScheme}` : undefined}
        tabindex=${thumbnail ? "-1" : undefined}
        onLoad=${() => options.onLoad?.()}
    ></iframe>`;
}

provideCore(
    "artifacts",
    Object.freeze({
        get,
        subscribe,
        Frame,
        url(conversationId, id, version) {
            const item = page(conversationId, id, version);

            return item ? address(item, version) : null;
        },
        share(conversationId, id, version) {
            if (!page(conversationId, id, version)?.shareable) {
                return false;
            }

            // Show the existing review sheet; a person must still choose to publish there.
            openSheet({ type: "artifact-share", id, version, back: "design" });

            return true;
        },
    }),
);
