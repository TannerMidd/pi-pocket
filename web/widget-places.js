// Where widgets can be, and what is kept of it (docs/plans/widgets-anywhere.md). Pure functions with no imports, so
// Node tests them, and the desktop app can follow the same numbers.

export const DOCKS = ["left", "right", "bottom", "sidebar"];
export const PLACES = [...DOCKS, "float", "window"];

/** Each dock's size (its width, or its height for the bottom and the sidebar): usual and smallest. */
export const DOCK_SIZE = {
    left: { usual: 340, least: 260 },
    right: { usual: 340, least: 260 },
    bottom: { usual: 240, least: 140 },
    sidebar: { usual: 220, least: 120 },
};

export const FLOAT = { w: 340, h: 420, leastW: 220, leastH: 140 };
/** The room the conversation always keeps. A dock that does not leave it shows its widgets as pills. */
export const CHAT = { w: 420, h: 320 };
export const EDGE = 12;
const SNAP = 16;
const REACH = 72;
const WIDGETS_MAX = 32;

const clamp = (n, low, high) => Math.min(Math.max(n, low), Math.max(low, high));
const number = (value, usual) => (Number.isFinite(value) ? value : usual);
const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);

export const NO_WIDGETS = Object.freeze({
    v: 1,
    widgets: Object.freeze([]),
    docks: Object.freeze({}),
});

/** A kept layout, made safe: unknown places and broken entries go, fields that a newer app added stay. */
export function readWidgets(kept, valid) {
    if (!isObject(kept) || kept.v !== 1 || !Array.isArray(kept.widgets)) {
        return NO_WIDGETS;
    }

    const seen = new Set();
    const widgets = kept.widgets
        .filter((each) => {
            const good =
                isObject(each) && valid(each.id, each.version ?? null) && !seen.has(each.id);

            if (good) {
                seen.add(each.id);
            }

            return good;
        })
        .slice(-WIDGETS_MAX)
        .map((each) => ({
            ...each,
            version: each.version ?? null,
            place: PLACES.includes(each.place) ? each.place : "right",
            back: PLACES.includes(each.back) && each.back !== "window" ? each.back : "right",
            folded: each.folded === true,
        }));

    return { ...kept, widgets, docks: isObject(kept.docks) ? kept.docks : {} };
}

/** The size of a dock, in the room there is for it. */
export const dockSize = (layout, dock, room) =>
    clamp(
        number(layout.docks[dock]?.size, DOCK_SIZE[dock].usual),
        DOCK_SIZE[dock].least,
        Math.floor(room / 2),
    );

/** Keep a rectangle's distance to the nearest two edges of `area`, so it stays in its corner when the app's size changes. */
export function anchor(rect, area) {
    const left = rect.x - area.x;
    const right = area.x + area.w - rect.x - rect.w;
    const top = rect.y - area.y;
    const bottom = area.y + area.h - rect.y - rect.h;

    return {
        ...(right < left ? { x: "right", dx: right } : { x: "left", dx: left }),
        ...(bottom < top ? { y: "bottom", dy: bottom } : { y: "top", dy: top }),
        w: rect.w,
        h: rect.h,
    };
}

/** The rectangle of a float in `area`: all of it in view, whatever was kept. */
export function floatRect(float, area) {
    const w = clamp(number(float?.w, FLOAT.w), FLOAT.leastW, area.w - 2 * EDGE);
    const h = clamp(number(float?.h, FLOAT.h), FLOAT.leastH, area.h - 2 * EDGE);
    const dx = number(float?.dx, 24);
    const dy = number(float?.dy, 88);
    const x = float?.x === "left" ? area.x + dx : area.x + area.w - dx - w;
    const y = float?.y === "top" ? area.y + dy : area.y + area.h - dy - h;

    return {
        x: Math.round(clamp(x, area.x + EDGE, area.x + area.w - EDGE - w)),
        y: Math.round(clamp(y, area.y + EDGE, area.y + area.h - EDGE - h)),
        w: Math.round(w),
        h: Math.round(h),
    };
}

/** A float near an edge of the app, or beside the chat's column (`chat`), goes to 12 px from it. */
export function snapRect(rect, area, chat = null) {
    const near = (at, line) => Math.abs(at - line) <= SNAP;
    const lines = [
        area.x + EDGE,
        area.x + area.w - EDGE - rect.w,
        ...(chat ? [chat.x + chat.w + EDGE, chat.x - EDGE - rect.w] : []),
    ];
    const top = area.y + EDGE;
    const bottom = area.y + area.h - EDGE - rect.h;

    return {
        ...rect,
        x: lines.find((line) => near(rect.x, line)) ?? rect.x,
        y: near(rect.y, top) ? top : near(rect.y, bottom) ? bottom : rect.y,
    };
}

/**
 * Where a float opens that the person never placed: beside the chat's column, not over its text. A little narrower when
 * that makes it fit. null when there is no room beside it.
 */
export function besideRect(area, chat) {
    const right = area.x + area.w - EDGE - (chat.x + chat.w + EDGE);
    const left = chat.x - EDGE - (area.x + EDGE);
    const side = right >= FLOAT.leastW ? "right" : left >= FLOAT.leastW ? "left" : null;

    if (side === null) {
        return null;
    }

    const w = Math.min(FLOAT.w, side === "right" ? right : left);
    const h = Math.min(FLOAT.h, area.h - 2 * EDGE);

    return {
        x: Math.round(side === "right" ? chat.x + chat.w + EDGE : chat.x - EDGE - w),
        y: Math.round(area.y + area.h - EDGE - h),
        w: Math.round(w),
        h,
    };
}

/** The phone's sheet: from the bottom of what the keyboard leaves in view. */
export function sheetRect(screen, view) {
    const h = Math.round(Math.min(screen.h * 0.6, view.h - 24));

    return { x: 0, y: Math.round(view.y + view.h - h), w: screen.w, h };
}

/** The new rectangle of a float when its edge (`n`, `se`, …) moves by `dx` and `dy`. */
export function resizeRect(rect, edge, dx, dy, area) {
    let { x, y, w, h } = rect;

    if (edge.includes("e")) {
        w = clamp(w + dx, FLOAT.leastW, area.x + area.w - EDGE - x);
    }

    if (edge.includes("s")) {
        h = clamp(h + dy, FLOAT.leastH, area.y + area.h - EDGE - y);
    }

    if (edge.includes("w")) {
        const end = x + w;

        w = clamp(w - dx, FLOAT.leastW, end - area.x - EDGE);
        x = end - w;
    }

    if (edge.includes("n")) {
        const end = y + h;

        h = clamp(h - dy, FLOAT.leastH, end - area.y - EDGE);
        y = end - h;
    }

    return { x, y, w, h };
}

/**
 * Where a widget would dock: a rectangle for each place, in the room right of the sidebar (`main`) and in the session list
 * (`list`, null while it is folded).
 */
export function dockRects(layout, main, list) {
    const width = (dock) => dockSize(layout, dock, main.w);
    const high = dockSize(layout, "bottom", main.h);
    const rects = {
        left: { x: main.x, y: main.y, w: width("left"), h: main.h },
        right: { x: main.x + main.w - width("right"), y: main.y, w: width("right"), h: main.h },
        bottom: { x: main.x, y: main.y + main.h - high, w: main.w, h: high },
    };

    if (list) {
        const h = dockSize(layout, "sidebar", list.h);

        rects.sidebar = { x: list.x, y: list.y + list.h - h, w: list.w, h };
    }

    return rects;
}

/** Whether a drag left the app: letting go there gives the widget its own window. */
export const outside = (point, area) =>
    point.x < area.x ||
    point.y < area.y ||
    point.x >= area.x + area.w ||
    point.y >= area.y + area.h;

/** The dock under the pointer while a widget is dragged, or null: it floats there. */
export function dockAt(point, main, list) {
    const inside = (box) =>
        point.x >= box.x &&
        point.x <= box.x + box.w &&
        point.y >= box.y &&
        point.y <= box.y + box.h;

    if (list && inside(list)) {
        return "sidebar";
    }

    const distances = [
        ["left", point.x - main.x],
        ["right", main.x + main.w - point.x],
        ["bottom", main.y + main.h - point.y],
    ].sort((a, b) => a[1] - b[1]);

    return distances[0][1] <= REACH ? distances[0][0] : null;
}

/**
 * The docks that show now, of those with an open widget: the conversation keeps its room. The right dock stays longest. A
 * dock that does not fit is left out, and nothing of that is kept.
 */
export function docksThatFit(layout, wanted, { main, list, panel = 0 }) {
    const shown = new Set();
    let width = main.w - panel - CHAT.w;

    for (const dock of ["right", "left"]) {
        const size = dockSize(layout, dock, main.w);

        if (wanted.has(dock) && size <= width) {
            shown.add(dock);
            width -= size;
        }
    }

    if (wanted.has("bottom") && dockSize(layout, "bottom", main.h) <= main.h - CHAT.h) {
        shown.add("bottom");
    }

    if (wanted.has("sidebar") && list) {
        shown.add("sidebar");
    }

    return shown;
}

/** The time left until `until`, as a pill shows it. */
export function timeLeft(until, now = Date.now()) {
    const seconds = Math.max(0, Math.ceil((until - now) / 1000));
    const two = (n) => String(n).padStart(2, "0");
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;

    return hours > 0
        ? `${hours}:${two(minutes)}:${two(seconds % 60)}`
        : `${minutes}:${two(seconds % 60)}`;
}

/** A short value from a widget's page, made safe: text cut to 16 characters, a known tone, a real time. Else null. */
export function readShort(value) {
    const from = typeof value === "string" ? { text: value } : value;

    if (!isObject(from)) {
        return null;
    }

    const text =
        typeof from.text === "string" ? from.text.replace(/\s+/g, " ").trim().slice(0, 16) : "";
    const until = Number.isFinite(from.until) && from.until > 0 ? from.until : null;

    return text === "" && until === null
        ? null
        : {
              text,
              until,
              tone: ["ok", "warn", "accent"].includes(from.tone) ? from.tone : null,
              progress: Number.isFinite(from.progress) ? clamp(from.progress, 0, 1) : null,
          };
}

/** How many pages run at once: above it, the hidden ones that nobody looked at for longest sleep. */
export const AWAKE = { wide: 10, phone: 4 };

/** The widgets to put to sleep, of `[{ id, visible, seen }]` that are awake: `seen` is when each one was last in view. */
export function toSleep(awake, most) {
    return awake
        .filter((each) => !each.visible)
        .sort((a, b) => a.seen - b.seen)
        .slice(0, Math.max(0, awake.length - most))
        .map((each) => each.id);
}
