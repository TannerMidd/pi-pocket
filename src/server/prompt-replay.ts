/**
 * Compact adjacent delete-all + re-add-all system message pairs produced by Pi Durable's order-preserving
 * `planSections()` when a mid-conversation section activates or reorders on a model that accepts mid-conversation
 * system messages (`supportsMidConvoSystemMessages: true`).
 *
 * Computes the longest prefix of `desired` achievable by the existing Map insertion order after deletions, deletes
 * only obsolete and displaced suffix keys, updates modified prefix keys in place, and re-adds only the required
 * suffix in canonical order (or leaves the original pair intact when no prefix key can be preserved). Replaying
 * `getCurrentSystemMessage()` on the output yields identical ordered `Object.entries(sections)`, values, `content`,
 * `toolsAdded`, `toolsRemoved`, and `effort`.
 */
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { getCurrentSystemMessage } from "@earendil-works/pi-ai/utils/transcript";

/** After Freehand (experimental), fold the system changes through the switch back. Later changes stay in
 * place to preserve the restored prefix. Durable kept session instructions across the switch: put them last again. */
export function restoreSystemPrefix(messages: readonly Message[]): Message[] | undefined {
    const end = messages.findLastIndex(
        (message) => message.role === "system" && message.sections?.pocket_freehand === null,
    );

    if (end < 0) {
        return undefined;
    }

    const prefix = messages.slice(0, end + 1);
    const current = getCurrentSystemMessage(prefix)!;
    const { instructions, ...sections } = current.sections ?? {};

    if (instructions !== undefined) {
        current.sections = { ...sections, instructions };
    }

    return [
        current,
        ...prefix.filter((message) => message.role !== "system"),
        ...messages.slice(end + 1),
    ];
}

type SystemMessageWithEffort = SystemMessage & { readonly effort?: unknown };

function hasTextContent(message: SystemMessage): boolean {
    if (typeof message.content === "string") {
        return message.content.length > 0;
    }

    return message.content.length > 0;
}

function hasExtraMeta(message: SystemMessage): boolean {
    return (
        hasTextContent(message) ||
        (message.toolsAdded?.length ?? 0) > 0 ||
        (message.toolsRemoved?.length ?? 0) > 0 ||
        (message as SystemMessageWithEffort).effort !== undefined
    );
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
    if (active.size === 0 || message.sections === undefined || hasExtraMeta(message)) {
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
 * Replace adjacent `[delete-all, re-add-all]` system message pairs with the smallest order-preserving
 * section delta(s). Returns `undefined` when no pair was rewritten so callers keep the original array.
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
            const desiredEntries = Object.entries(next.sections as Record<string, string>);
            const desiredMap = new Map(desiredEntries);

            const activePos = new Map<string, number>();
            let posIndex = 0;

            for (const key of active.keys()) {
                activePos.set(key, posIndex++);
            }

            // Longest prefix of `desired` that already appears in strictly increasing order in `active`.
            let keptLen = 0;
            let lastPos = -1;

            for (const [key] of desiredEntries) {
                const pos = activePos.get(key);

                if (pos === undefined || pos <= lastPos) {
                    break;
                }

                lastPos = pos;
                keptLen++;
            }

            const keptKeys = new Set<string>();

            for (let i = 0; i < keptLen; i++) {
                keptKeys.add(desiredEntries[i]![0]);
            }

            const toDelete: string[] = [];

            for (const key of active.keys()) {
                if (!keptKeys.has(key)) {
                    toDelete.push(key);
                }
            }

            const needsSeparateDelete = toDelete.some((key) => desiredMap.has(key));

            // If no prefix key can be preserved and a separate delete pass is still required with every
            // original deletion, keep the original pair untouched.
            if (
                keptLen === 0 &&
                needsSeparateDelete &&
                toDelete.length === Object.keys(message.sections!).length
            ) {
                applySections(active, message.sections);
                applySections(active, next.sections);
                out.push(message, next);
                index++;
                continue;
            }

            const updatesAndAdds: Record<string, string | null> = {};

            if (!needsSeparateDelete) {
                for (const key of toDelete) {
                    updatesAndAdds[key] = null;
                }
            }

            // Modified keys inside the kept prefix update in place without changing Map insertion order.
            for (let i = 0; i < keptLen; i++) {
                const [key, value] = desiredEntries[i]!;

                if (active.get(key) !== value) {
                    updatesAndAdds[key] = value;
                }
            }

            // Remaining desired suffix appends in exact canonical order after deletions.
            for (let i = keptLen; i < desiredEntries.length; i++) {
                const [key, value] = desiredEntries[i]!;

                updatesAndAdds[key] = value;
            }

            if (needsSeparateDelete) {
                const deleteSections: Record<string, null> = {};

                for (const key of toDelete) {
                    deleteSections[key] = null;
                }

                applySections(active, deleteSections);
                out.push({ ...message, sections: deleteSections });
            }

            applySections(active, updatesAndAdds);
            changed = true;
            index++;

            const hasDelta = Object.keys(updatesAndAdds).length > 0;

            if (hasDelta || hasExtraMeta(next)) {
                const { sections: _ignored, ...rest } = next;

                out.push(hasDelta ? { ...rest, sections: updatesAndAdds } : rest);
            }

            continue;
        }

        applySections(active, message.sections);
        out.push(message);
    }

    return changed ? out : undefined;
}
