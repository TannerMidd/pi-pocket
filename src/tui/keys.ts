/**
 * Keybinding lookup, footer formatting, and help-list helpers built on the single `KEY_BINDINGS` table
 * (`src/tui/key-bindings.ts`, findings 27 & 36).
 */
import { type KeyId, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import {
    KEY_BINDINGS,
    type KeyBinding,
    type KeyContext,
    type KeyOverrides,
    type ScreenActionId,
} from "./key-bindings.ts";

export { KEY_BINDINGS, type KeyBinding, type KeyContext, type KeyOverrides, type ScreenActionId };

/** Format a pi-tui key pattern (e.g. `"alt+m"`, `"ctrl+up"`, `"f1"`) as a human-readable hint label (finding 62). */
export function formatKeyPattern(pattern: string): string {
    const parts = pattern
        .trim()
        .split("+")
        .filter((part) => part !== "");

    return parts
        .map((part, idx) => {
            const lower = part.toLowerCase();

            if (lower === "ctrl" || lower === "control") {
                return "Ctrl";
            }

            if (lower === "alt" || lower === "meta") {
                return "Alt";
            }

            if (lower === "shift") {
                return "Shift";
            }

            if (lower === "up") {
                return "↑";
            }

            if (lower === "down") {
                return "↓";
            }

            if (lower === "left") {
                return "←";
            }

            if (lower === "right") {
                return "→";
            }

            if (lower === "escape" || lower === "esc") {
                return "Esc";
            }

            if (lower === "enter" || lower === "return") {
                return "Enter";
            }

            if (lower === "tab") {
                return "Tab";
            }

            if (lower === "space") {
                return "Space";
            }

            if (/^f\d{1,2}$/.test(lower)) {
                return lower.toUpperCase();
            }

            if (idx === parts.length - 1 && part.length === 1) {
                return parts.length > 1 ? part.toUpperCase() : part;
            }

            return part;
        })
        .join("+");
}

/** Return the effective displayed key label for `binding`, reflecting `overrides` when remapped (finding 62). */
export function effectiveKeyLabel(binding: KeyBinding, overrides: KeyOverrides = {}): string {
    if (binding.action !== undefined) {
        const custom = overrides[binding.action];

        if (custom !== undefined && custom.length > 0) {
            return custom.map(formatKeyPattern).join(" / ");
        }
    }

    return binding.key;
}

/** Return the effective short hint string for a screen action ID (used by action menus, finding 62). */
export function effectiveActionHint(
    action: ScreenActionId,
    overrides: KeyOverrides = {},
): string | undefined {
    const custom = overrides[action];

    if (custom !== undefined && custom.length > 0) {
        return custom.map(formatKeyPattern).join(" / ");
    }

    const found = KEY_BINDINGS.find((b) => b.action === action);

    if (found === undefined) {
        return undefined;
    }

    return found.match !== undefined && found.match.length > 0
        ? formatKeyPattern(found.match[0]!)
        : found.key;
}

/**
 * Parse optional JSON key-remapping overrides from `POCKET_TUI_KEYS` (findings 27 & 36), e.g.:
 * `{"openModelPicker":["alt+m"],"sessions":["alt+o"]}`. Invalid entries are ignored safely.
 */
export function parseKeyOverrides(raw: string | undefined): KeyOverrides {
    if (raw === undefined || raw.trim() === "") {
        return {};
    }

    try {
        const parsed = JSON.parse(raw) as unknown;

        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
            return {};
        }

        const out: KeyOverrides = {};

        for (const [key, val] of Object.entries(parsed)) {
            if (typeof val === "string" && val.trim() !== "") {
                out[key as ScreenActionId] = [val.trim()];
            } else if (Array.isArray(val)) {
                const list = val.filter(
                    (each): each is string => typeof each === "string" && each.trim() !== "",
                );

                if (list.length > 0) {
                    out[key as ScreenActionId] = list;
                }
            }
        }

        return out;
    } catch {
        return {};
    }
}

/**
 * Look up a matching dispatchable binding in `KEY_BINDINGS` for `context` (single source of truth for help, footer,
 * and key dispatch — finding 36). Supports user overrides via `overrides`.
 */
export function matchBindingAction(
    data: string,
    context: "global" | "session",
    state: { composerEmpty: boolean; busy: boolean },
    overrides: KeyOverrides = {},
): KeyBinding | undefined {
    for (const binding of KEY_BINDINGS) {
        if (binding.context !== context || binding.action === undefined) {
            continue;
        }

        if (binding.requireBusy === true && !state.busy) {
            continue;
        }

        const custom = overrides[binding.action];
        const patterns = custom ?? binding.match ?? [];

        if (patterns.some((pattern) => matchesKey(data, pattern as KeyId))) {
            return binding;
        }

        if (
            custom === undefined &&
            state.composerEmpty &&
            binding.matchWhenEmpty !== undefined &&
            binding.matchWhenEmpty.some((pattern) => matchesKey(data, pattern as KeyId))
        ) {
            return binding;
        }
    }

    return undefined;
}

/** The prioritized footer hints for `context` (3-5 items), honoring waiting-card rights (finding 54). */
export function footerBindingList(
    context: Exclude<KeyContext, "global">,
    busy = false,
    cardRights?: { canAllow: boolean; canDecline: boolean },
): KeyBinding[] {
    const state = busy ? "busy" : "idle";
    const list = KEY_BINDINGS.filter(
        (binding) =>
            binding.context === context &&
            binding.footerOrder !== undefined &&
            (binding.when === undefined || binding.when === state),
    ).sort((a, b) => (a.footerOrder ?? 99) - (b.footerOrder ?? 99));

    // Finding 54: never advertise Allow/Answer in the waiting footer when the current user lacks allow rights.
    if (cardRights !== undefined && (context === "waiting" || context === "waiting-ask")) {
        if (!cardRights.canAllow) {
            return list.flatMap((binding) => {
                if (context === "waiting" && binding.key === "y/n") {
                    return cardRights.canDecline
                        ? [{ ...binding, key: "n", short: "decline" }]
                        : [];
                }

                if (context === "waiting-ask") {
                    if (binding.short === "pick" || binding.short === "send") {
                        return [];
                    }

                    if (binding.short === "decline") {
                        return cardRights.canDecline
                            ? [{ ...binding, key: "n", short: "decline" }]
                            : [];
                    }
                }

                return [binding];
            });
        }
    }

    return list;
}

/**
 * Format footer hints for `context` to fit cleanly within `maxWidth`.
 * Always reserves room for pinned affordances (`? help`, `m menu`, `/menu`, `Esc back`) first so narrow 40-col
 * phone panes never drop help or menu hints (finding 27), and reflects custom `keyOverrides` (finding 62).
 */
export function footerHints(
    context: Exclude<KeyContext, "global">,
    options: {
        busy?: boolean;
        maxWidth?: number;
        styleKey?: (key: string) => string;
        styleLabel?: (label: string) => string;
        sep?: string;
        overrides?: KeyOverrides;
        cardRights?: { canAllow: boolean; canDecline: boolean };
    } = {},
): string {
    const {
        busy = false,
        maxWidth = Infinity,
        styleKey = (key) => key,
        styleLabel = (label) => label,
        sep = " · ",
        overrides = {},
        cardRights,
    } = options;
    const list = footerBindingList(context, busy, cardRights);
    const sepWidth = visibleWidth(sep);
    const formatPiece = (binding: KeyBinding) =>
        `${styleKey(effectiveKeyLabel(binding, overrides))} ${styleLabel(binding.short)}`;
    const pinned = list.filter((b) => b.pinFooter === true);
    const regular = list.filter((b) => b.pinFooter !== true);

    const keptPinned: { binding: KeyBinding; piece: string; width: number }[] = [];
    let pinnedWidth = 0;

    for (const binding of pinned) {
        const piece = formatPiece(binding);
        const width = visibleWidth(piece);
        const needed = keptPinned.length === 0 ? width : pinnedWidth + sepWidth + width;

        if (needed <= maxWidth) {
            keptPinned.push({ binding, piece, width });
            pinnedWidth = needed;
        }
    }

    const keptRegular: { binding: KeyBinding; piece: string; width: number }[] = [];
    let regularWidth = 0;
    const availableForRegular =
        keptPinned.length === 0 ? maxWidth : Math.max(0, maxWidth - pinnedWidth - sepWidth);

    for (const binding of regular) {
        const piece = formatPiece(binding);
        const width = visibleWidth(piece);
        const needed = keptRegular.length === 0 ? width : regularWidth + sepWidth + width;

        if (needed <= availableForRegular) {
            keptRegular.push({ binding, piece, width });
            regularWidth = needed;
        }
    }

    const ordered = [...keptRegular, ...keptPinned].sort(
        (a, b) => (a.binding.footerOrder ?? 99) - (b.binding.footerOrder ?? 99),
    );

    return ordered.map((entry) => entry.piece).join(sep);
}

/** The bindings to show in the help overlay, optionally filtered by context and resolved with `overrides` (finding 62). */
export function helpBindings(
    context?: KeyContext,
    overrides?: KeyOverrides,
): readonly KeyBinding[] {
    const base =
        context === undefined
            ? KEY_BINDINGS
            : KEY_BINDINGS.filter((binding) => binding.context === context);

    if (overrides === undefined || Object.keys(overrides).length === 0) {
        return base;
    }

    return base.map((binding) => {
        const key = effectiveKeyLabel(binding, overrides);

        return key === binding.key ? binding : { ...binding, key };
    });
}
