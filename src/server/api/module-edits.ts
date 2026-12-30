/**
 * Which of Pi Pocket's own modules the owner can edit in place. No imports, so that any check can read the rule. It says
 * what is possible, never what is permitted: each first edit also needs the owner's tap (`customizations.ts`).
 */

/**
 * Modules that decide whether something is safe or whom to trust, that bring other code in, or that bring a person back
 * from a bad change. An edit of these could take away the way back, so they always run as installed.
 */
export const EDIT_LOCKED: ReadonlySet<string> = new Set([
    "claude-code.ts",
    "customization.ts",
    "gallery.ts",
    "guard.ts",
    "pocket-relay.ts",
    "prompt.ts",
    "updates.ts",
]);

/** Why the built-in module `file` (`session-tags.ts`) cannot be edited in place; undefined when it can. */
export function editRefusal(file: string): string | undefined {
    if (!/^[a-z0-9][a-z0-9-]{0,63}\.ts$/.test(file)) {
        return `${file} is not the name of a built-in module`;
    }

    return EDIT_LOCKED.has(file)
        ? `${file} holds rules of trust or the way back to a working app, so it always runs as installed`
        : undefined;
}
