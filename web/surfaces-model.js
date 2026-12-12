// The pure parts of a Pocket Surfaces card (`surfaces.js`): which controls a person may use, the data path of a table
// cell, how an image or a link is shown, and what a card's footer says. No DOM and no store, so Node can test them.

import { pointer } from "./surfaces-expr.js";

/** A path into the data for a table cell: the rows' path, the row's index, and the field (`/rows/0/picked`). */
export function cellPath(rows, index, field) {
    return `${String(rows).replace(/\/+$/, "")}/${index}/${field}`;
}

/** The options of a picker as `{ label, value }`: a string is both. */
export function optionsOf(options) {
    return (Array.isArray(options) ? options : []).map((option) =>
        typeof option === "string"
            ? { label: option, value: option }
            : { label: String(option?.label ?? ""), value: String(option?.value ?? "") },
    );
}

/** Who may use a control, as the words of "Only <who> can use this". */
function whoWord(who, by) {
    switch (who) {
        case "requester":
            return by ? `${by} and the owner` : "the person Pi works for and the owner";
        case "steer":
            return "guests who can steer and the owner";
        case "anyone":
            return "someone else";
        default:
            return "the owner";
    }
}

/**
 * Why none of an open card's controls are this person's to use, or "" when some are (or it has none). The server's
 * `can` names every control, with false for those another person must use.
 */
export function lockedFor(surface) {
    const can = Object.values(surface.can ?? {});

    return surface.status === "open" && can.length > 0 && !can.includes(true)
        ? `Only ${whoWord(surface.who, surface.by)} can use this`
        : "";
}

/**
 * Whether the person may use a control now, and why not. A control is live only while the surface is open and the
 * server's `can` says this person may use it.
 */
export function controlState(surface, id) {
    if (surface.status !== "open") {
        return { enabled: false, why: "This card has ended" };
    }

    if (surface.can?.[id] !== true) {
        const own = surface.components?.[id]?.who;

        // A card that is all closed to this person says so once, under it (`lockedFor`), not under every control.
        return {
            enabled: false,
            why: lockedFor(surface)
                ? ""
                : `Only ${whoWord(typeof own === "string" ? own : surface.who, surface.by)} can use this`,
        };
    }

    return { enabled: true, why: "" };
}

/**
 * The data with what a person just set (`pending`: path → `{ value }`) laid over it, copying only along each path, so
 * the card shows the change, and what is computed from it, before the server's next revision arrives.
 */
export function withPending(data, pending) {
    let out = data;

    for (const [path, { value }] of Object.entries(pending)) {
        const parts = pointer(path);

        if (parts === undefined || parts.length === 0) {
            continue;
        }

        const put = (at, depth) => {
            const key = parts[depth];

            if (depth === parts.length) {
                return value;
            }

            if (Array.isArray(at)) {
                const index = /^(0|[1-9]\d*)$/.test(key) ? Number(key) : -1;

                if (index < 0 || index >= at.length) {
                    return at;
                }

                const copy = at.slice();

                copy[index] = put(at[index], depth + 1);

                return copy;
            }

            if (
                typeof at === "object" &&
                at !== null &&
                (Object.hasOwn(at, key) || depth === parts.length - 1)
            ) {
                return { ...at, [key]: put(at[key], depth + 1) };
            }

            return at;
        };

        out = put(out, 0);
    }

    return out;
}

/** Drops each pending value that the surface's revision has caught up with (`until`), and returns the same object. */
export function prunePending(pending, rev) {
    for (const [path, each] of Object.entries(pending)) {
        if (each.until !== undefined && rev >= each.until) {
            delete pending[path];
        }
    }

    return pending;
}

/** `https:` and nothing else, no user name: the URL of a link or an image chip; undefined for any other. */
export function httpsUrl(value) {
    if (typeof value !== "string") {
        return undefined;
    }

    try {
        const url = new URL(value);

        return url.protocol === "https:" && url.username === "" && url.password === ""
            ? url
            : undefined;
    } catch {
        return undefined;
    }
}

const RASTER = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

/**
 * How an image shows: `img` for a small `data:` raster picture, `link` for an https address (the app's CSP forbids
 * loading it: a link chip with its host), `none` for anything else.
 */
export function imageKind(value) {
    if (typeof value === "string" && RASTER.test(value)) {
        return { kind: "img", src: value };
    }

    const url = httpsUrl(value);

    return url === undefined ? { kind: "none" } : { kind: "link", href: url.href, host: url.host };
}

const WORDS = {
    open: "Open",
    done: "Done",
    closed: "Closed",
    expired: "Expired",
    cancelled: "Cancelled",
};

/** The line under a live card, or undefined: waiting for a person, or how it ended. */
export function footerOf(surface) {
    if (surface.status === "open") {
        return lockedFor(surface) || (surface.waiting ? "Pi is waiting for you" : undefined);
    }

    const word = WORDS[surface.status] ?? String(surface.status);
    const text = surface.final?.text;

    return text ? `${word}: ${text}` : word;
}

/** A card's text copy (the tool result's `details.text`) without its first line when that is the title. */
export function bodyOfText(text, title) {
    const lines = String(text ?? "").split("\n");

    return (lines[0] === title ? lines.slice(1) : lines).join("\n");
}

/** The surface a call made: the one whose `callId` is the call's id. */
/**
 * What the live line says while Pi waits on an open card here (`ui` with `wait`), or "": "Waiting for input" when it is
 * this person's to answer, as the session list says, else who it waits for.
 */
export function cardWaiting(surfaces) {
    const waiting = Object.values(surfaces ?? {}).filter(
        (each) => each.status === "open" && each.waiting,
    );

    if (waiting.length === 0) {
        return "";
    }

    const theirs = waiting.find((each) => lockedFor(each) === "");

    return theirs ? "Waiting for input" : `Waiting for ${whoWord(waiting[0].who, waiting[0].by)}`;
}

export function surfaceOfCall(surfaces, callId) {
    return Object.values(surfaces ?? {}).find((each) => each.callId === callId);
}

/**
 * The body of an action: only `pv` and what the person did, never layout or computed values. `pv` is the card's
 * layout the person saw (an edit sent after Pi changed the card carries the number from when typing began).
 */
export function actBody(surface, { set, event, pv }) {
    return {
        pv: pv ?? surface.pv,
        ...(set === undefined ? {} : { set }),
        ...(event === undefined ? {} : { event }),
    };
}

/** A list of picked values with one value added or removed, in the order of the options. */
export function toggled(current, options, value, on) {
    const have = new Set(Array.isArray(current) ? current : []);

    if (on) {
        have.add(value);
    } else {
        have.delete(value);
    }

    return optionsOf(options)
        .map((option) => option.value)
        .filter((each) => have.has(each));
}

/**
 * Where an arrow key moves among `count` radio buttons from `at`: the next one, the one before (both wrap), or the
 * first or last; undefined for any other key.
 */
export function stepIndex(count, at, key) {
    switch (key) {
        case "ArrowRight":
        case "ArrowDown":
            return (at + 1) % count;
        case "ArrowLeft":
        case "ArrowUp":
            return (at + count - 1) % count;
        case "Home":
            return 0;
        case "End":
            return count - 1;
        default:
            return undefined;
    }
}
