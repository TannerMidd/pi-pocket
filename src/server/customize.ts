/** An unsent request to change the app, and a local folder for when there is no suitable session open. */
import { join } from "node:path";
import { editRefusal } from "./api/module-edits.ts";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";

export function customizeDraft(
    app: PocketApp,
    { file, slot, held }: { file: string | null; slot: string | null; held?: string | null },
): { cwd: string; draft: string } {
    const cwd = join(app.dataDir, "extensions");
    const enabled = app.config.extensionChoice("customization.ts") !== false;

    if (held != null) {
        const module = app.loader
            .list()
            .find((each) => each.file === file && each.source === "built-in");

        if (
            !module ||
            editRefusal(module.file) ||
            !module.edit?.conflicts?.length ||
            !/^[a-f0-9]{32}$/.test(held) ||
            held !== module.edit.revision
        ) {
            throw new HttpError(
                409,
                "That edit is no longer held for this update. Check the extension again.",
            );
        }

        // Never put words from source, a file path, a summary or an error in a person's message.
        return {
            cwd,
            draft:
                `Review my held Pi Pocket edit of ${module.file} (revision ${held}) against the installed update. Stop if the revision changed. Preserve newer draft work and stored data. ` +
                (enabled
                    ? "Adapt the draft to the update and explain the changes before asking me to approve them."
                    : "Explain what needs to change without applying anything."),
        };
    }

    const module =
        file === null
            ? undefined
            : app.loader.list().find((each) => each.file === file && each.source === "drop-in");

    if (file !== null && module === undefined) {
        throw new HttpError(404, `There is no drop-in extension ${file}`);
    }

    if (slot !== null && !/^[a-z]{1,24}$/.test(slot)) {
        throw new HttpError(400, "slot must be the name of a view");
    }

    // Pi's system prompt supplies the playbook and folders. The person's message needs neither.
    const what =
        module !== undefined
            ? `my Pi Pocket extension ${JSON.stringify(module.file)}`
            : slot === null
              ? "Pi Pocket"
              : `the “${slot}” view in Pi Pocket`;

    return {
        cwd,
        draft: enabled
            ? `Change ${what} and show the result live here: `
            : `Help me change ${what}: `,
    };
}
