/**
 * Compact adjacent delete-all + re-add-all system message pairs produced by Pi Durable's order-preserving
 * `planSections()` when a mid-conversation section activates out of canonical order on a model that accepts
 * mid-conversation system messages (`supportsMidConvoSystemMessages: true`).
 *
 * Each compacted pair becomes a single minimal delta system message containing only genuinely added, modified, or
 * removed sections, while preserving `toolsAdded`, `toolsRemoved`, `effort`, and `timestamp` verbatim. Models that
 * collapse system messages (`supportsMidConvoSystemMessages !== true`) bypass this so `collapseSystemMessages()`
 * retains exact canonical section order in message 0 without duplication.
 */
import type { Message, SystemMessage } from "@earendil-works/pi-ai";

type SystemMessageWithEffort = SystemMessage & { readonly effort?: unknown };

function hasTextContent(message: SystemMessage): boolean {
    if (typeof message.content === "string") {
        return message.content.length > 0;
    }

    return message.content.length > 0;
}

function applySections(
    active: Map<string, string>,
    sections: Record<string, string | null> | undefined,
): void {
    if (sections === undefined) {
        return;
    }

    for (const [key, value] of Object.entries(sections)) {
        if (value === null) {
            active.delete(key);
        } else {
            active.set(key, value);
        }
    }
}

/** Whether `message` is the delete-all half of a `planSections()` delete-all/re-add-all pair. */
function isDeleteAll(message: SystemMessage, active: ReadonlyMap<string, string>): boolean {
    if (active.size === 0 || message.sections === undefined) {
        return false;
    }

    if (
        hasTextContent(message) ||
        (message.toolsAdded?.length ?? 0) > 0 ||
        (message.toolsRemoved?.length ?? 0) > 0 ||
        (message as SystemMessageWithEffort).effort !== undefined
    ) {
        return false;
    }

    const entries = Object.entries(message.sections);

    if (entries.length === 0 || entries.some(([, value]) => value !== null)) {
        return false;
    }

    for (const key of active.keys()) {
        if (!Object.hasOwn(message.sections, key)) {
            return false;
        }
    }

    return true;
}

/** Whether `message` is the re-add-all half of a `planSections()` pair (all string section values). */
function isReAddAll(message: Message | undefined): message is SystemMessage {
    if (message?.role !== "system" || message.sections === undefined) {
        return false;
    }

    return Object.values(message.sections).every((value) => typeof value === "string");
}

/**
 * Replace adjacent `[delete-all, re-add-all]` system message pairs with minimal delta system messages.
 * Returns `undefined` when no pair was rewritten so callers can keep the original array unchanged.
 */
export function compactSystemReplays(messages: readonly Message[]): Message[] | undefined {
    const active = new Map<string, string>();
    const out: Message[] = [];
    let changed = false;

    for (let index = 0; index < messages.length; index++) {
        const message = messages[index]!;

        if (message.role !== "system") {
            out.push(message);
            continue;
        }

        if (index > 0 && isDeleteAll(message, active) && isReAddAll(messages[index + 1])) {
            const next = messages[index + 1] as SystemMessage;
            const desired = next.sections as Record<string, string>;
            const delta: Record<string, string | null> = {};

            for (const key of active.keys()) {
                if (!Object.hasOwn(desired, key)) {
                    delta[key] = null;
                }
            }

            for (const [key, value] of Object.entries(desired)) {
                if (active.get(key) !== value) {
                    delta[key] = value;
                }
            }

            applySections(active, delta);
            changed = true;
            index++;

            const hasDelta = Object.keys(delta).length > 0;
            const hasMeta =
                hasTextContent(next) ||
                (next.toolsAdded?.length ?? 0) > 0 ||
                (next.toolsRemoved?.length ?? 0) > 0 ||
                (next as SystemMessageWithEffort).effort !== undefined;

            if (hasDelta || hasMeta) {
                const { sections: _ignored, ...rest } = next;

                out.push(hasDelta ? { ...rest, sections: delta } : rest);
            }

            continue;
        }

        applySections(active, message.sections);
        out.push(message);
    }

    return changed ? out : undefined;
}
