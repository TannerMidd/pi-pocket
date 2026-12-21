/**
 * Isolated-world DOM helpers for interactive Design render sessions:
 * - Closed shadow-root `<pocket-overlay>` rendering (pins, hover, picked, edit-text hints) via DOM/CSSOM only
 * - `goto` element/scroll navigation
 * - `edit-text` plain-text live override & revert (never `innerHTML`, never mutates stored artifacts)
 * - Design-only page bridge shim (`parent.postMessage` <-> `Runtime.addBinding`) for HTML Run state & follow-ups
 */
import { randomBytes } from "node:crypto";
import {
    cleanPoint,
    type DesignTarget,
    type DesignTextBlock,
    sanitizeTarget,
    sanitizeTextBlock,
} from "./probe.ts";
import type { DesignPage } from "./render.ts";

export const SESSION_BRIDGE_BINDING = "__pocketDesignBridge";

export interface OverlayPinSpec {
    selector?: string;
    pid?: string;
    label: string;
    reveal?: boolean;
}

export interface OverlayRef {
    selector?: string;
    pid?: string;
}

export interface SessionOverlayState {
    pins: readonly OverlayPinSpec[];
    hover: OverlayRef | null;
    picked: OverlayRef | null;
    editHints: boolean;
}

export interface OverlaySyncResult {
    scroll: { x: number; y: number };
    pinCount: number;
    matchedPins: number;
    revealed: string[];
    editHintCount: number;
}

export interface GotoDomResult {
    found: boolean;
    scroll: { x: number; y: number };
    target: DesignTarget | null;
}

export interface EditTextDomResult {
    status: "ok" | "not_found" | "not_editable";
    target: DesignTarget | null;
    textBlock: DesignTextBlock | null;
    before: string;
    after: string;
    originalText: string;
    scroll: { x: number; y: number };
}

export interface RevertTextDomResult {
    reverted: boolean;
    target: DesignTarget | null;
    textBlock: DesignTextBlock | null;
    before: string;
    after: string;
    scroll: { x: number; y: number };
}

/**
 * Shared DOM helpers embedded inside isolated-world scripts: selector resolution, target extraction, and
 * text-block eligibility matching `src/server/design/probe.ts` and `src/server/http/artifact-inspect.ts`.
 */
const DOM_HELPERS_SOURCE = String.raw`
    const doc = document;
    const win = window;
    const ACCENT = "#7aa2f7";
    const STYLE_PROPS = [
        "color",
        "background-color",
        "font-family",
        "font-size",
        "font-weight",
        "line-height",
        "padding",
        "margin",
        "border-radius",
        "gap",
    ];
    const INLINE = new Set([
        "a", "abbr", "b", "bdi", "bdo", "br", "cite", "code", "del", "dfn", "em", "i", "ins",
        "kbd", "label", "mark", "q", "s", "samp", "small", "span", "strong", "sub", "sup",
        "time", "u", "var", "wbr",
    ]);
    const NOT_TEXT = new Set([
        "script", "style", "noscript", "textarea", "select", "option", "svg", "canvas",
        "video", "audio", "iframe", "object", "embed", "input", "template", "head", "meta",
        "link", "title", "pocket-overlay", "html", "body",
    ]);
    const squash = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const clip = (value, max) => String(value ?? "").slice(0, max);
    const round1 = (value) => Math.round(value * 10) / 10;
    const isEl = (node) => node instanceof Element;
    const pidSelector = (value) => "[data-pid=" + JSON.stringify(value) + "]";

    const unique = (selector) => {
        try {
            return doc.querySelectorAll(selector).length === 1;
        } catch {
            return false;
        }
    };

    const idSelector = (el) => (el.id ? "#" + CSS.escape(el.id) : "");

    const step = (el) => {
        const classes = [...el.classList]
            .filter((name) => name.length <= 30 && !/\d{3,}/.test(name))
            .slice(0, 2);
        let selector = el.localName + classes.map((name) => "." + CSS.escape(name)).join("");
        const parent = el.parentElement;

        if (parent) {
            const same = [...parent.children].filter((child) => child.matches(selector));

            if (same.length > 1) {
                const ofType = [...parent.children].filter((child) => child.localName === el.localName);

                selector += ":nth-of-type(" + (ofType.indexOf(el) + 1) + ")";
            }
        }

        return selector;
    };

    const selectorOf = (el) => {
        if (el === doc.documentElement) {
            return "html";
        }

        if (el === doc.body) {
            return "body";
        }

        if (el.id && unique(idSelector(el))) {
            return idSelector(el);
        }

        const pid = el.getAttribute("data-pid");

        if (pid && unique(pidSelector(pid))) {
            return pidSelector(pid);
        }

        const parts = [];

        for (let node = el; isEl(node) && node !== doc.documentElement; node = node.parentElement) {
            if (node !== el && node.id && unique(idSelector(node))) {
                parts.unshift(idSelector(node));
                break;
            }

            parts.unshift(step(node));

            if (unique(parts.join(" > "))) {
                break;
            }
        }

        while (parts.join(" > ").length > 500 && parts.length > 1) {
            parts.shift();
        }

        return parts.join(" > ");
    };

    const rectOf = (el) => {
        const rect = el.getBoundingClientRect();

        return {
            x: round1(rect.x + win.scrollX),
            y: round1(rect.y + win.scrollY),
            width: round1(rect.width),
            height: round1(rect.height),
        };
    };

    const targetOf = (el) => {
        const computed = win.getComputedStyle(el);
        const styles = {};
        const near = el.closest("[data-pid]");

        for (const name of STYLE_PROPS) {
            styles[name] = clip(computed.getPropertyValue(name), 200);
        }

        const target = {
            selector: selectorOf(el),
            tag: el.localName,
            text: clip(squash(el.textContent), 200),
            html: clip(el.outerHTML ?? "", 1000),
            rect: rectOf(el),
            styles,
        };

        if (near) {
            target.pid = clip(near.getAttribute("data-pid"), 100);
        }

        return target;
    };

    const textBlockOf = (el) => {
        const near = el.closest("[data-pid]");
        const block = {
            selector: selectorOf(el),
            tag: el.localName,
            text: clip(squash(el.textContent), 1000),
            rect: rectOf(el),
        };

        if (near) {
            block.pid = clip(near.getAttribute("data-pid"), 100);
        }

        return block;
    };

    const findElement = (ref) => {
        if (!ref) {
            return null;
        }

        if (typeof ref.selector === "string" && ref.selector !== "") {
            try {
                const found = doc.querySelector(ref.selector);

                if (found && found.localName !== "pocket-overlay") {
                    return found;
                }
            } catch {
                // Fall back to pid if provided.
            }
        }

        if (typeof ref.pid === "string" && ref.pid !== "") {
            try {
                const found = doc.querySelector(pidSelector(ref.pid));

                if (found && found.localName !== "pocket-overlay") {
                    return found;
                }
            } catch {
                return null;
            }
        }

        return null;
    };

    const isEditableTextBlock = (el, allowEmpty) => {
        if (!isEl(el) || NOT_TEXT.has(el.localName) || el.isContentEditable) {
            return false;
        }

        const style = win.getComputedStyle(el);

        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
            return false;
        }

        if (!allowEmpty && el.getClientRects().length === 0) {
            return false;
        }

        if (![...el.querySelectorAll("*")].every((child) => INLINE.has(child.localName))) {
            return false;
        }

        if (allowEmpty) {
            return true;
        }

        const own = [...el.childNodes].some(
            (node) => node.nodeType === 3 && (node.nodeValue ?? "").trim() !== "",
        );
        const words = squash(el.textContent);

        return own && words !== "" && words.length <= 2000;
    };

    const collectTextBlocks = (limit) => {
        const found = [];

        const walk = (el) => {
            if (found.length >= limit || NOT_TEXT.has(el.localName) || el.isContentEditable) {
                return;
            }

            const style = win.getComputedStyle(el);

            if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") {
                return;
            }

            if (el.getClientRects().length === 0) {
                return;
            }

            const own = [...el.childNodes].some(
                (node) => node.nodeType === 3 && (node.nodeValue ?? "").trim() !== "",
            );

            if (own && [...el.querySelectorAll("*")].every((child) => INLINE.has(child.localName))) {
                const words = squash(el.textContent);

                if (words !== "" && words.length <= 2000) {
                    found.push(el);
                }

                return;
            }

            for (const child of el.children) {
                walk(child);
            }
        };

        if (doc.body) {
            for (const child of doc.body.children) {
                walk(child);
            }
        }

        return found;
    };

    const currentScroll = () => ({ x: round1(win.scrollX), y: round1(win.scrollY) });
`;

const OVERLAY_SCRIPT = String.raw`((input) => {
    "use strict";
${DOM_HELPERS_SOURCE}

    const css = (el, props) => {
        for (const [name, value] of Object.entries(props)) {
            el.style.setProperty(name, value);
        }

        return el;
    };

    for (const existing of [...doc.querySelectorAll("pocket-overlay")]) {
        existing.remove();
    }

    const revealed = [];
    const pinSpecs = Array.isArray(input.pins) ? input.pins.slice(0, 100) : [];

    // Reveal requested pin target(s) before computing viewport bounding rects.
    for (const spec of pinSpecs) {
        if (spec && spec.reveal === true) {
            const el = findElement(spec);

            if (el && typeof el.scrollIntoView === "function") {
                el.scrollIntoView({ block: "center", inline: "nearest" });
                revealed.push(String(spec.label ?? ""));
            }
        }
    }

    const hoverEl = input.hover ? findElement(input.hover) : null;
    const pickedEl = input.picked ? findElement(input.picked) : null;
    const editBlocks = input.editHints === true ? collectTextBlocks(300) : [];
    const pinResolved = [];

    for (let index = 0; index < pinSpecs.length; index += 1) {
        const spec = pinSpecs[index];
        const el = findElement(spec);

        if (el) {
            pinResolved.push({ spec, el, index });
        }
    }

    if (
        pinResolved.length === 0 &&
        hoverEl === null &&
        pickedEl === null &&
        editBlocks.length === 0
    ) {
        return {
            scroll: currentScroll(),
            pinCount: pinSpecs.length,
            matchedPins: 0,
            revealed,
            editHintCount: 0,
        };
    }

    const host = css(doc.createElement("pocket-overlay"), {
        all: "initial",
        position: "fixed",
        inset: "0",
        "pointer-events": "none",
        "z-index": "2147483647",
        display: "block",
    });
    const root = host.attachShadow({ mode: "closed" });

    const drawBox = (el, dashed, showLabel) => {
        if (!el) {
            return;
        }

        const rect = el.getBoundingClientRect();

        if (rect.width <= 0 && rect.height <= 0) {
            return;
        }

        const box = css(doc.createElement("div"), {
            position: "fixed",
            left: rect.left + "px",
            top: rect.top + "px",
            width: rect.width + "px",
            height: rect.height + "px",
            "box-sizing": "border-box",
            border: "2px " + (dashed ? "dashed" : "solid") + " " + ACCENT,
            background: dashed ? "rgba(122,162,247,.08)" : "rgba(122,162,247,.16)",
            "border-radius": "2px",
        });

        if (showLabel) {
            const label = css(doc.createElement("div"), {
                position: "absolute",
                left: "-2px",
                top: rect.top < 20 ? "100%" : "auto",
                bottom: rect.top < 20 ? "auto" : "100%",
                "white-space": "nowrap",
                font: "11px/1.4 ui-monospace, monospace",
                color: "#1a1b26",
                background: ACCENT,
                padding: "0 5px",
                "border-radius": "3px 3px 0 0",
            });
            const cls = [...el.classList][0];

            label.textContent =
                el.localName +
                (el.id ? "#" + el.id : "") +
                (cls ? "." + cls : "") +
                "  " +
                Math.round(rect.width) +
                "\u00d7" +
                Math.round(rect.height);
            box.append(label);
        }

        root.append(box);
    };

    for (const block of editBlocks) {
        const rect = block.getBoundingClientRect();

        if (rect.width <= 0 && rect.height <= 0) {
            continue;
        }

        root.append(
            css(doc.createElement("div"), {
                position: "fixed",
                left: rect.left + "px",
                top: rect.top + "px",
                width: rect.width + "px",
                height: rect.height + "px",
                "box-sizing": "border-box",
                border: "1px dashed rgba(122,162,247,.8)",
                "border-radius": "2px",
            }),
        );
    }

    const vw = win.innerWidth;
    const vh = win.innerHeight;
    const BADGE_H = 22;

    for (const { spec, el, index } of pinResolved) {
        const rect = el.getBoundingClientRect();

        if (rect.width <= 0 && rect.height <= 0) {
            continue;
        }

        const reveal = spec.reveal === true;
        const text = clip(String(spec.label ?? index + 1), 8);
        const outline = css(doc.createElement("div"), {
            position: "fixed",
            left: Math.round(rect.left) + "px",
            top: Math.round(rect.top) + "px",
            width: Math.round(rect.width) + "px",
            height: Math.round(rect.height) + "px",
            "box-sizing": "border-box",
            border: (reveal ? "2px" : "1px") + " solid " + ACCENT,
            "border-radius": "2px",
            opacity: reveal ? "1" : ".65",
        });
        const badgeW = Math.max(22, 12 + 8 * text.length);
        const bx = Math.round(Math.min(Math.max(rect.left, 2), Math.max(2, vw - badgeW - 2)));
        const by = Math.round(
            Math.min(
                Math.max(rect.top - BADGE_H - 3 >= 2 ? rect.top - BADGE_H - 3 : rect.top + 2, 2),
                Math.max(2, vh - BADGE_H - 2),
            ),
        );
        const badge = css(doc.createElement("div"), {
            position: "fixed",
            left: bx + "px",
            top: by + "px",
            display: "flex",
            "align-items": "center",
            "justify-content": "center",
            "box-sizing": "border-box",
            "min-width": "22px",
            height: BADGE_H + "px",
            padding: "0 6px",
            "border-radius": "11px",
            background: ACCENT,
            color: "#1a1b26",
            font: "700 12px/1 system-ui, sans-serif",
            "box-shadow": reveal ? "0 0 0 2px #fff, 0 1px 6px rgba(0,0,0,.6)" : "0 1px 4px rgba(0,0,0,.45)",
            "z-index": reveal ? "1" : "0",
        });

        badge.textContent = text;
        root.append(outline, badge);
    }

    if (hoverEl && hoverEl !== pickedEl) {
        drawBox(hoverEl, true, true);
    }

    if (pickedEl) {
        drawBox(pickedEl, false, true);
    }

    doc.documentElement.append(host);

    return {
        scroll: currentScroll(),
        pinCount: pinSpecs.length,
        matchedPins: pinResolved.length,
        revealed,
        editHintCount: editBlocks.length,
    };
})`;

const GOTO_SCRIPT = String.raw`((input) => {
    "use strict";
${DOM_HELPERS_SOURCE}

    let target = null;

    if (input.selector || input.pid) {
        const el = findElement({ selector: input.selector, pid: input.pid });

        if (!el) {
            return { found: false, scroll: currentScroll(), target: null };
        }

        if (typeof el.scrollIntoView === "function") {
            el.scrollIntoView({ block: "center", inline: "nearest" });
        }

        target = targetOf(el);
    }

    if (input.scroll) {
        win.scrollTo({ left: input.scroll.x, top: input.scroll.y, behavior: "instant" });
    }

    return { found: true, scroll: currentScroll(), target };
})`;

const EDIT_TEXT_SCRIPT = String.raw`((input) => {
    "use strict";
${DOM_HELPERS_SOURCE}

    const el = findElement({ selector: input.selector, pid: input.pid });

    if (!el) {
        return {
            status: "not_found",
            target: null,
            textBlock: null,
            before: "",
            after: "",
            originalText: "",
            scroll: currentScroll(),
        };
    }

    if (!isEditableTextBlock(el, input.alreadyEdited === true)) {
        return {
            status: "not_editable",
            target: null,
            textBlock: null,
            before: "",
            after: "",
            originalText: "",
            scroll: currentScroll(),
        };
    }

    const originalText = String(el.textContent ?? "");
    const before = squash(originalText);

    // Plain-text update only — never innerHTML.
    el.textContent = input.text;

    const after = squash(el.textContent);

    return {
        status: "ok",
        target: targetOf(el),
        textBlock: textBlockOf(el),
        before,
        after,
        originalText,
        scroll: currentScroll(),
    };
})`;

const REVERT_TEXT_SCRIPT = String.raw`((input) => {
    "use strict";
${DOM_HELPERS_SOURCE}

    const el = findElement({ selector: input.selector, pid: input.pid });

    if (!el) {
        return {
            reverted: false,
            target: null,
            textBlock: null,
            before: "",
            after: "",
            scroll: currentScroll(),
        };
    }

    const before = squash(el.textContent);

    el.textContent = input.originalText;

    const after = squash(el.textContent);

    return {
        reverted: true,
        target: targetOf(el),
        textBlock: textBlockOf(el),
        before,
        after,
        scroll: currentScroll(),
    };
})`;

/**
 * Build the design-only page bridge shim injected before any untrusted page script runs in an interactive render
 * session. Captures all required intrinsics upfront, deletes/hides the private CDP binding immediately, serializes
 * messages exclusively with captured intrinsics (immune to global/prototype monkey-patching), never attaches
 * client-asserted trust flags (the server enforces trusted gestures solely from CDP `input` commands it dispatched),
 * and receives server replies over a private isolated-world `InputEvent` channel on `document`.
 */
function buildPageBridgeShim(replyEvent: string): string {
    return `(() => {
    "use strict";
    const bindingName = ${JSON.stringify(SESSION_BRIDGE_BINDING)};
    const replyEvent = ${JSON.stringify(replyEvent)};
    const sendRaw = globalThis[bindingName];
    let deleted = false;

    try {
        deleted = delete globalThis[bindingName];
    } catch {}

    if (!deleted || bindingName in globalThis) {
        try {
            Object.defineProperty(globalThis, bindingName, {
                value: undefined,
                writable: false,
                configurable: false,
                enumerable: false,
            });
        } catch {}
    }

    if (typeof sendRaw !== "function") {
        return;
    }

    const clone = globalThis.structuredClone;
    const isArray = Array.isArray;
    const objectKeys = Object.keys;
    const hasOwn = Object.hasOwn;
    const createNull = Object.create.bind(null, null);
    const stringifyPrimitive = JSON.stringify;
    const parseJson = JSON.parse;
    const isFiniteNum = Number.isFinite;
    const defineProperty = Object.defineProperty;
    const objToString = Function.prototype.call.bind(Object.prototype.toString);
    const dateToISO = Function.prototype.call.bind(Date.prototype.toISOString);
    const dateGetTime = Function.prototype.call.bind(Date.prototype.getTime);
    const listenDoc = EventTarget.prototype.addEventListener.bind(document);
    const fire = EventTarget.prototype.dispatchEvent.bind(window);
    const stopImmediate = Function.prototype.call.bind(Event.prototype.stopImmediatePropagation);
    const inputDataDesc = Object.getOwnPropertyDescriptor(InputEvent.prototype, "data");
    const getInputData =
        inputDataDesc && typeof inputDataDesc.get === "function"
            ? Function.prototype.call.bind(inputDataDesc.get)
            : null;
    const later = window.setTimeout.bind(window);
    const Heard = MessageEvent;
    const stand = new MessageChannel().port1;
    const origin = location.origin;
    const MAX_CHARS = 32768;

    const serializeValue = (value, budget, depth) => {
        if (depth > 32) {
            return null;
        }

        if (value === null) {
            if (budget.left < 4) {
                return null;
            }

            budget.left -= 4;

            return "null";
        }

        const kind = typeof value;

        if (kind === "boolean") {
            const out = value ? "true" : "false";

            if (budget.left < out.length) {
                return null;
            }

            budget.left -= out.length;

            return out;
        }

        if (kind === "number") {
            const out = isFiniteNum(value) ? stringifyPrimitive(value) : "null";

            if (budget.left < out.length) {
                return null;
            }

            budget.left -= out.length;

            return out;
        }

        if (kind === "string") {
            const out = stringifyPrimitive(value);

            if (budget.left < out.length) {
                return null;
            }

            budget.left -= out.length;

            return out;
        }

        if (kind !== "object") {
            return undefined;
        }

        if (objToString(value) === "[object Date]") {
            const out = isFiniteNum(dateGetTime(value))
                ? stringifyPrimitive(dateToISO(value))
                : "null";

            if (budget.left < out.length) {
                return null;
            }

            budget.left -= out.length;

            return out;
        }

        if (isArray(value)) {
            if (budget.left < 2) {
                return null;
            }

            budget.left -= 2;
            let out = "[";

            for (let i = 0; i < value.length; i += 1) {
                if (i > 0) {
                    if (budget.left < 1) {
                        return null;
                    }

                    budget.left -= 1;
                    out += ",";
                }

                const item = hasOwn(value, i) ? value[i] : undefined;
                const encoded = serializeValue(item, budget, depth + 1);

                if (encoded === null) {
                    return null;
                }

                if (encoded === undefined) {
                    if (budget.left < 4) {
                        return null;
                    }

                    budget.left -= 4;
                    out += "null";
                } else {
                    out += encoded;
                }
            }

            return out + "]";
        }

        if (budget.left < 2) {
            return null;
        }

        budget.left -= 2;
        let out = "{";
        let first = true;
        const keys = objectKeys(value);

        for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];

            if (!hasOwn(value, k)) {
                continue;
            }

            const v = value[k];

            if (v === undefined || typeof v === "function" || typeof v === "symbol") {
                continue;
            }

            const encodedKey = stringifyPrimitive(k);
            const sepLen = first ? 1 : 2;

            if (budget.left < encodedKey.length + sepLen) {
                return null;
            }

            budget.left -= encodedKey.length + sepLen;
            const encodedVal = serializeValue(v, budget, depth + 1);

            if (encodedVal === null) {
                return null;
            }

            if (encodedVal === undefined) {
                continue;
            }

            out += (first ? "" : ",") + encodedKey + ":" + encodedVal;
            first = false;
        }

        return out + "}";
    };

    const safeSerialize = (obj) => {
        const budget = { left: MAX_CHARS };
        const serialized = serializeValue(obj, budget, 0);

        return typeof serialized === "string" && serialized.length <= MAX_CHARS ? serialized : null;
    };

    const tell = (data) => {
        const init = createNull();

        init.data = data;
        init.source = stand;
        init.origin = origin;
        fire(new Heard("message", init));
    };

    listenDoc(
        replyEvent,
        (event) => {
            if (!event || getInputData === null) {
                return;
            }

            try {
                stopImmediate(event);
            } catch {}

            let raw;

            try {
                raw = getInputData(event);
            } catch {
                return;
            }

            if (typeof raw !== "string" || raw.length === 0) {
                return;
            }

            try {
                tell(parseJson(raw));
            } catch {}
        },
        true,
    );

    defineProperty(stand, "postMessage", {
        value: (message) => {
            let copy;

            try {
                copy = clone(message);
            } catch {
                return;
            }

            if (copy === null || typeof copy !== "object") {
                return;
            }

            const type = hasOwn(copy, "type") ? copy.type : undefined;

            if (type === "pocket-follow-up") {
                const payload = createNull();

                payload.type = type;

                if (hasOwn(copy, "text")) {
                    payload.text = copy.text;
                }

                if (hasOwn(copy, "selection") && copy.selection !== undefined) {
                    payload.selection = copy.selection;
                }

                const serialized = safeSerialize(payload);

                if (serialized !== null) {
                    try {
                        sendRaw(serialized);
                    } catch {}
                } else {
                    later(
                        () => tell({ type, ok: false, error: "Follow-up payload is too large" }),
                        0,
                    );
                }
            } else if (type === "pocket-state-get" || type === "pocket-state-set") {
                const requestId = hasOwn(copy, "requestId") ? copy.requestId : undefined;
                const payload = createNull();

                payload.type = type;

                if (requestId !== undefined) {
                    payload.requestId = requestId;
                }

                if (hasOwn(copy, "schema") && copy.schema !== undefined) {
                    payload.schema = copy.schema;
                }

                if (type === "pocket-state-set" && hasOwn(copy, "state")) {
                    payload.state = copy.state;
                }

                const serialized = safeSerialize(payload);

                if (serialized !== null) {
                    try {
                        sendRaw(serialized);
                    } catch {}
                } else if (type === "pocket-state-set" && typeof requestId === "string") {
                    later(
                        () =>
                            tell({
                                type: "pocket-state",
                                requestId,
                                ok: false,
                                error: "A page may save up to 16 KB",
                            }),
                        0,
                    );
                }
            }
        },
        enumerable: false,
        configurable: false,
        writable: false,
    });

    try {
        defineProperty(window, "parent", { get: () => stand, configurable: false });
    } catch {}
})();`;
}

export async function installSessionBridge(page: DesignPage): Promise<string> {
    const replyEvent = `pocket-bridge-reply-${randomBytes(16).toString("hex")}`;

    await page.send("Runtime.addBinding", { name: SESSION_BRIDGE_BINDING });
    await page.send("Page.addScriptToEvaluateOnNewDocument", {
        source: buildPageBridgeShim(replyEvent),
    });

    return replyEvent;
}

export async function deliverBridgeReply(
    page: DesignPage,
    payload: Record<string, unknown>,
    replyEvent: string,
): Promise<void> {
    await page.evaluateIsolated(
        `document.dispatchEvent(new InputEvent(${JSON.stringify(replyEvent)}, { data: ${JSON.stringify(JSON.stringify(payload))} }))`,
    );
}

export async function syncSessionOverlay(
    page: DesignPage,
    state: SessionOverlayState,
): Promise<OverlaySyncResult> {
    const raw = (await page.evaluateIsolated(`(${OVERLAY_SCRIPT})(${JSON.stringify(state)})`)) as
        Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        return {
            scroll: { x: 0, y: 0 },
            pinCount: state.pins.length,
            matchedPins: 0,
            revealed: [],
            editHintCount: 0,
        };
    }

    return {
        scroll: cleanPoint(raw.scroll),
        pinCount: typeof raw.pinCount === "number" ? raw.pinCount : state.pins.length,
        matchedPins: typeof raw.matchedPins === "number" ? raw.matchedPins : 0,
        revealed: Array.isArray(raw.revealed) ? raw.revealed.map(String).slice(0, 100) : [],
        editHintCount: typeof raw.editHintCount === "number" ? raw.editHintCount : 0,
    };
}

export async function gotoInPage(
    page: DesignPage,
    input: { selector?: string; pid?: string; scroll?: { x: number; y: number } },
): Promise<GotoDomResult> {
    const raw = (await page.evaluateIsolated(`(${GOTO_SCRIPT})(${JSON.stringify(input)})`)) as
        Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        return { found: false, scroll: { x: 0, y: 0 }, target: null };
    }

    return {
        found: raw.found === true,
        scroll: cleanPoint(raw.scroll),
        target: sanitizeTarget(raw.target),
    };
}

export async function applyTextEditInPage(
    page: DesignPage,
    input: { selector?: string; pid?: string; text: string; alreadyEdited: boolean },
): Promise<EditTextDomResult> {
    const raw = (await page.evaluateIsolated(`(${EDIT_TEXT_SCRIPT})(${JSON.stringify(input)})`)) as
        Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        return {
            status: "not_found",
            target: null,
            textBlock: null,
            before: "",
            after: "",
            originalText: "",
            scroll: { x: 0, y: 0 },
        };
    }

    const status = raw.status === "ok" || raw.status === "not_editable" ? raw.status : "not_found";

    return {
        status,
        target: sanitizeTarget(raw.target),
        textBlock: sanitizeTextBlock(raw.textBlock),
        before: typeof raw.before === "string" ? raw.before.slice(0, 2000) : "",
        after: typeof raw.after === "string" ? raw.after.slice(0, 2000) : "",
        originalText: typeof raw.originalText === "string" ? raw.originalText.slice(0, 2000) : "",
        scroll: cleanPoint(raw.scroll),
    };
}

export async function revertTextEditInPage(
    page: DesignPage,
    input: { selector?: string; pid?: string; originalText: string },
): Promise<RevertTextDomResult> {
    const raw = (await page.evaluateIsolated(
        `(${REVERT_TEXT_SCRIPT})(${JSON.stringify(input)})`,
    )) as Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        return {
            reverted: false,
            target: null,
            textBlock: null,
            before: "",
            after: "",
            scroll: { x: 0, y: 0 },
        };
    }

    return {
        reverted: raw.reverted === true,
        target: sanitizeTarget(raw.target),
        textBlock: sanitizeTextBlock(raw.textBlock),
        before: typeof raw.before === "string" ? raw.before.slice(0, 2000) : "",
        after: typeof raw.after === "string" ? raw.after.slice(0, 2000) : "",
        scroll: cleanPoint(raw.scroll),
    };
}
