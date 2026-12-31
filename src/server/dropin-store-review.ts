/**
 * The owned-store disclosure of a drop-in version, for its approval card (`LoaderHook.reviewLines`), as npm releases
 * have it (`npm-store-review.ts`): the literal `web.store(...)` declaration of its server files, read before any of its
 * code runs, against the table versions its store file has now.
 */
import { parseCode } from "./dropin-code.ts";
import type { StageEvent } from "./loader-hooks.ts";
import { storeDeclarations } from "./npm-store-review.ts";
import {
    disclosureLines,
    storeDisclosure,
    storedVersions,
    type StaticStoreDeclaration,
} from "./owned-store-disclosure.ts";

/** The card's lines for the store of `stage`'s version; none when it declares no store. */
export function dropInStoreLines(dataDir: string, stage: StageEvent): string[] {
    const found: StaticStoreDeclaration[] = [];

    for (const [path, bytes] of stage.change.files) {
        // Server code only: a drop-in's browser modules are JavaScript.
        if (!/\.[cm]?ts$/i.test(path)) {
            continue;
        }

        let program;

        try {
            program = parseCode(path, bytes.toString("utf8"), 400).program;
        } catch {
            // The loader refuses it with the reason.
            continue;
        }

        found.push(...storeDeclarations({ program }));
    }

    const first = found[0];

    if (first === undefined) {
        return [];
    }

    // Two declarations that differ cannot both be shown: the card says the tables are not readable.
    const same = found.every((each) => JSON.stringify(each) === JSON.stringify(first));

    return disclosureLines(
        storeDisclosure(
            stage.module,
            same ? first : { ...first, tables: undefined },
            storedVersions(dataDir, stage.module),
        ),
    );
}
