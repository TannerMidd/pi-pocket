/** An unsent request to change the app, and a local folder for when there is no suitable session open. */
import { join } from "node:path";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";

export function customizeDraft(
    app: PocketApp,
    { file, slot }: { file: string | null; slot: string | null },
): { cwd: string; draft: string } {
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
        cwd: join(app.dataDir, "extensions"),
        draft:
            app.config.extensionChoice("customization.ts") === false
                ? `Help me change ${what}: `
                : `Change ${what} and show the result live here: `,
    };
}
