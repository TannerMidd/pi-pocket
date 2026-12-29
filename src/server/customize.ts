/**
 * Changing the app with Pi: where a session that makes or changes a drop-in works, and what its message box starts with,
 * as `themes.edit` does for a theme. It sends nothing and turns nothing on: the person ends the sentence and sends it,
 * and the owner turns the drop-in on (Menu → Extensions).
 */
import { join } from "node:path";
import type { PocketApp } from "./app.ts";
import { APP_ROOT } from "./config.ts";
import { HttpError } from "./errors.ts";

/** The guide such a session reads first: the steps, the check on a throwaway copy, and what each part can change. */
export const CUSTOMIZE_GUIDE = join(APP_ROOT, "docs", "extensions", "customize.md");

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

    const what =
        module !== undefined
            ? `Help me change the extension ${module.file} in this folder.`
            : slot === null
              ? "Help me change how Pi Pocket looks or works, with an extension in this folder or something lighter."
              : `Help me make my own view for the “${slot}” slot of Pi Pocket, with an extension in this folder.`;

    return {
        cwd: join(app.dataDir, "extensions"),
        draft: `${what} Read ${CUSTOMIZE_GUIDE} first. What I want: `,
    };
}
