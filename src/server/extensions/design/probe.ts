/**
 * Isolated-world DOM probe for non-writing Design snapshots and hit-tests.
 * Uses the inspector target shape and the interactive renderer’s editable text blocks
 * without mutating the page DOM. All data returned from the page is treated as untrusted and bounded server-side.
 */
import type { DesignPage } from "pi-pocket/api/design-render";

export interface DesignRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface DesignTarget {
    pid?: string;
    selector: string;
    tag: string;
    text: string;
    html: string;
    rect: DesignRect;
    styles: Record<string, string>;
}

export interface DesignTextBlock {
    pid?: string;
    selector: string;
    tag: string;
    text: string;
    rect: DesignRect;
}

export interface SnapshotProbeResult {
    scroll: { x: number; y: number };
    contentSize: { width: number; height: number };
    geometry: DesignTarget[];
    geometryTruncated: boolean;
    textBlocks: DesignTextBlock[];
    textBlocksTruncated: boolean;
}

export interface HitTestProbeResult {
    scroll: { x: number; y: number };
    target: DesignTarget | null;
    textBlock: DesignTextBlock | null;
}

export const PROBE_LIMITS = {
    geometry: 400,
    textBlocks: 300,
    targetBytes: 4000,
    selectorChars: 500,
    pidChars: 100,
    tagChars: 40,
    targetTextChars: 200,
    blockTextChars: 1000,
    originalTextChars: 16_384,
    htmlChars: 1000,
    styleCount: 12,
    styleValueChars: 200,
} as const;

/** Isolated inspection and edit hints must agree on what can be edited and reverted. */
export const TEXT_BLOCK_WALKER = String.raw`
    const collectTextBlocks = (limit) => {
        const found = [];
        let truncated = false;

        const walk = (el) => {
            if (NOT_TEXT.has(el.localName) || el.isContentEditable) {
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

                if (words !== "" && words.length <= 2000 && el.textContent.length <= ${PROBE_LIMITS.originalTextChars}) {
                    if (found.length < limit) {
                        found.push(el);
                    } else {
                        truncated = true;
                    }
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

        return { elements: found, truncated };
    };
`;

const PROBE_SCRIPT = String.raw`((input) => {
    "use strict";

    const doc = document;
    const win = window;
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
        "link", "title", "pocket-overlay",
    ]);
    const SKIP_GEOMETRY = new Set([
        "script", "style", "noscript", "template", "head", "meta", "link", "title", "pocket-overlay",
    ]);

    const squash = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
    const clip = (value, max) => String(value ?? "").slice(0, max);
    const round1 = (value) => Math.round(value * 10) / 10;
    const isEl = (node) => node instanceof Element;

    const unique = (selector) => {
        try {
            return doc.querySelectorAll(selector).length === 1;
        } catch {
            return false;
        }
    };

    const idSelector = (el) => (el.id ? "#" + CSS.escape(el.id) : "");
    const pidSelector = (value) => "[data-pid=" + JSON.stringify(value) + "]";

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

${TEXT_BLOCK_WALKER}

    const scroll = { x: round1(win.scrollX), y: round1(win.scrollY) };

    if (input.mode === "hit-test") {
        const stack = doc.elementsFromPoint(input.point.x, input.point.y);
        let hit = null;

        for (const el of stack) {
            if (!isEl(el) || el.localName === "pocket-overlay") {
                continue;
            }

            if (el === doc.documentElement) {
                break;
            }

            if (el === doc.body && !el.hasAttribute("data-pid")) {
                break;
            }

            hit = el;
            break;
        }

        if (hit === null) {
            return { scroll, target: null, textBlock: null };
        }

        const editable = new Set(collectTextBlocks(input.maxTextBlocks).elements);
        let blockEl = null;

        for (let node = hit; isEl(node); node = node.parentElement) {
            if (editable.has(node)) {
                blockEl = node;
                break;
            }
        }

        return {
            scroll,
            target: targetOf(hit),
            textBlock: blockEl === null ? null : textBlockOf(blockEl),
        };
    }

    const geometry = [];
    let geometryTruncated = false;

    const walkGeometry = (el) => {
        if (SKIP_GEOMETRY.has(el.localName)) {
            return;
        }

        const style = win.getComputedStyle(el);

        if (style.display === "none") {
            return;
        }

        const rect = el.getBoundingClientRect();

        if (
            style.visibility !== "hidden" &&
            style.visibility !== "collapse" &&
            rect.width > 0 &&
            rect.height > 0
        ) {
            if (geometry.length < input.maxGeometry) {
                geometry.push(targetOf(el));
            } else {
                geometryTruncated = true;
            }
        }

        for (const child of el.children) {
            walkGeometry(child);
        }
    };

    if (doc.body) {
        for (const child of doc.body.children) {
            walkGeometry(child);
        }
    }

    const blocks = collectTextBlocks(input.maxTextBlocks);
    const root = doc.documentElement;
    const contentSize = {
        width: Math.max(0, Math.round(root ? root.scrollWidth : win.innerWidth)),
        height: Math.max(0, Math.round(root ? root.scrollHeight : win.innerHeight)),
    };

    return {
        scroll,
        contentSize,
        geometry,
        geometryTruncated,
        textBlocks: blocks.elements.map(textBlockOf),
        textBlocksTruncated: blocks.truncated,
    };
})`;

function sliceSafeUtf16(value: string, end: number): string {
    if (end <= 0) {
        return "";
    }

    if (end >= value.length) {
        return value;
    }

    let safeEnd = end;
    const last = value.charCodeAt(safeEnd - 1);

    // Do not split a UTF-16 surrogate pair at the truncation boundary.
    if (last >= 0xd800 && last <= 0xdbff) {
        safeEnd -= 1;
    }

    return value.slice(0, safeEnd);
}

function cleanText(value: unknown, max: number): string {
    if (typeof value !== "string") {
        return "";
    }

    const cleaned = value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, " ");

    return sliceSafeUtf16(cleaned, max).toWellFormed();
}

function jsonUtf8Bytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function fitStringFieldToTargetBudget(
    target: DesignTarget,
    field: "html" | "text" | "selector",
    maxBytes: number,
): void {
    const original = target[field];

    if (original === "" || jsonUtf8Bytes(target) <= maxBytes) {
        return;
    }

    let lo = 0;
    let hi = original.length;

    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);

        target[field] = sliceSafeUtf16(original, mid);

        if (jsonUtf8Bytes(target) <= maxBytes) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }

    target[field] = sliceSafeUtf16(original, lo);
}

function cleanNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value)
        ? Math.round(Math.max(-1e7, Math.min(1e7, value)) * 10) / 10
        : 0;
}

function cleanRect(value: unknown): DesignRect {
    const raw =
        typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

    return {
        x: cleanNumber(raw.x),
        y: cleanNumber(raw.y),
        width: Math.max(0, cleanNumber(raw.width)),
        height: Math.max(0, cleanNumber(raw.height)),
    };
}

export function sanitizeTarget(value: unknown): DesignTarget | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }

    const raw = value as Record<string, unknown>;
    const selector = cleanText(raw.selector, PROBE_LIMITS.selectorChars).trim();

    if (selector === "") {
        return null;
    }

    const styles: Record<string, string> = {};

    if (typeof raw.styles === "object" && raw.styles !== null && !Array.isArray(raw.styles)) {
        for (const [name, style] of Object.entries(raw.styles).slice(0, PROBE_LIMITS.styleCount)) {
            if (/^[a-z-]{1,40}$/.test(name) && typeof style === "string") {
                styles[name] = cleanText(style, PROBE_LIMITS.styleValueChars);
            }
        }
    }

    const pid = typeof raw.pid === "string" ? cleanText(raw.pid, PROBE_LIMITS.pidChars).trim() : "";
    const target: DesignTarget = {
        ...(pid !== "" ? { pid } : {}),
        selector,
        tag: cleanText(raw.tag, PROBE_LIMITS.tagChars).toLowerCase(),
        text: cleanText(raw.text, PROBE_LIMITS.targetTextChars),
        html: cleanText(raw.html, PROBE_LIMITS.htmlChars),
        rect: cleanRect(raw.rect),
        styles,
    };

    // Keep every target within the `MAX_TARGET` (4000 UTF-8 bytes) budget enforced by comment creation.
    if (jsonUtf8Bytes(target) > PROBE_LIMITS.targetBytes) {
        fitStringFieldToTargetBudget(target, "html", PROBE_LIMITS.targetBytes);

        if (jsonUtf8Bytes(target) > PROBE_LIMITS.targetBytes) {
            fitStringFieldToTargetBudget(target, "text", PROBE_LIMITS.targetBytes);
        }

        if (jsonUtf8Bytes(target) > PROBE_LIMITS.targetBytes) {
            for (const name of Object.keys(target.styles).reverse()) {
                delete target.styles[name];

                if (jsonUtf8Bytes(target) <= PROBE_LIMITS.targetBytes) {
                    break;
                }
            }
        }

        if (jsonUtf8Bytes(target) > PROBE_LIMITS.targetBytes && target.pid !== undefined) {
            delete target.pid;
        }

        if (jsonUtf8Bytes(target) > PROBE_LIMITS.targetBytes) {
            fitStringFieldToTargetBudget(target, "selector", PROBE_LIMITS.targetBytes);

            if (target.selector.trim() === "") {
                return null;
            }
        }
    }

    return target;
}

export function sanitizeTextBlock(value: unknown): DesignTextBlock | null {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return null;
    }

    const raw = value as Record<string, unknown>;
    const selector = cleanText(raw.selector, PROBE_LIMITS.selectorChars).trim();
    const text = cleanText(raw.text, PROBE_LIMITS.blockTextChars).trim();

    if (selector === "" || text === "") {
        return null;
    }

    const pid = typeof raw.pid === "string" ? cleanText(raw.pid, PROBE_LIMITS.pidChars).trim() : "";

    return {
        ...(pid !== "" ? { pid } : {}),
        selector,
        tag: cleanText(raw.tag, PROBE_LIMITS.tagChars).toLowerCase(),
        text,
        rect: cleanRect(raw.rect),
    };
}

export function cleanPoint(value: unknown): { x: number; y: number } {
    const raw =
        typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

    return { x: cleanNumber(raw.x), y: cleanNumber(raw.y) };
}

export async function probeSnapshot(page: DesignPage): Promise<SnapshotProbeResult> {
    const raw = (await page.evaluateIsolated(
        `(${PROBE_SCRIPT})(${JSON.stringify({
            mode: "snapshot",
            maxGeometry: PROBE_LIMITS.geometry,
            maxTextBlocks: PROBE_LIMITS.textBlocks,
        })})`,
    )) as Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        throw new Error("The snapshot DOM probe returned nothing.");
    }

    const geometryRaw = Array.isArray(raw.geometry)
        ? raw.geometry.slice(0, PROBE_LIMITS.geometry)
        : [];
    const blocksRaw = Array.isArray(raw.textBlocks)
        ? raw.textBlocks.slice(0, PROBE_LIMITS.textBlocks)
        : [];
    const geometry = geometryRaw
        .map((entry) => sanitizeTarget(entry))
        .filter((entry): entry is DesignTarget => entry !== null);
    const textBlocks = blocksRaw
        .map((entry) => sanitizeTextBlock(entry))
        .filter((entry): entry is DesignTextBlock => entry !== null);
    const contentRaw =
        typeof raw.contentSize === "object" && raw.contentSize !== null
            ? (raw.contentSize as Record<string, unknown>)
            : {};

    return {
        scroll: cleanPoint(raw.scroll),
        contentSize: {
            width: Math.max(0, Math.round(cleanNumber(contentRaw.width))),
            height: Math.max(0, Math.round(cleanNumber(contentRaw.height))),
        },
        geometry,
        geometryTruncated: raw.geometryTruncated === true,
        textBlocks,
        textBlocksTruncated: raw.textBlocksTruncated === true,
    };
}

export async function probeHitTest(
    page: DesignPage,
    point: { x: number; y: number },
): Promise<HitTestProbeResult> {
    const raw = (await page.evaluateIsolated(
        `(${PROBE_SCRIPT})(${JSON.stringify({
            mode: "hit-test",
            point,
            maxTextBlocks: PROBE_LIMITS.textBlocks,
        })})`,
    )) as Record<string, unknown> | undefined;

    if (typeof raw !== "object" || raw === null) {
        throw new Error("The hit-test DOM probe returned nothing.");
    }

    return {
        scroll: cleanPoint(raw.scroll),
        target: sanitizeTarget(raw.target),
        textBlock: sanitizeTextBlock(raw.textBlock),
    };
}
