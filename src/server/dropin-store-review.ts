/**
 * The owned-store disclosure of a drop-in version, for its approval card (`LoaderHook.reviewLines`), as npm releases
 * have it (`npm-store-review.ts`): the literal `web.store(...)` declaration of its server files, read before any of its
 * code runs, against the table versions its store file has now. At `web.store`, a drop-in version opens only the store
 * that its files declare so (`checkDropInStore`): the card's promise that a run-time declaration is refused holds.
 */
import { existsSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import type { OwnedStoreDisclosure } from "./api/owned-store.ts";
import { parseCode } from "./dropin-code.ts";
import type { StageEvent } from "./loader-hooks.ts";
import { moduleTree } from "./module-edits.ts";
import { declarationScope, type DeclarationScope, storeDeclarations } from "./npm-store-review.ts";
import {
    checkDisclosed,
    disclosureLines,
    storeDisclosure,
    storedVersions,
    type StaticStoreDeclaration,
} from "./owned-store-disclosure.ts";
import type { CheckedStoreSpec } from "./owned-store-registry.ts";

/** The card's lines for the store of `stage`'s version; none when it declares no store. */
export function dropInStoreLines(dataDir: string, stage: StageEvent): string[] {
    const disclosure = dropInStoreDisclosure(dataDir, stage.module, stage.change.files);

    return disclosure === undefined ? [] : disclosureLines(disclosure);
}

/** The store that the server files of a drop-in version declare literally, as its card shows it; none: undefined. */
export function dropInStoreDisclosure(
    dataDir: string,
    module: string,
    files: ReadonlyMap<string, Buffer>,
): OwnedStoreDisclosure | undefined {
    const scopes = new Map<string, DeclarationScope>();

    for (const [path, bytes] of files) {
        // Server code only: a drop-in's browser modules are JavaScript.
        if (!/\.[cm]?ts$/i.test(path)) {
            continue;
        }

        try {
            scopes.set(
                path,
                declarationScope(parseCode(path, bytes.toString("utf8"), 400).program),
            );
        } catch {
            // The loader refuses it with the reason.
        }
    }

    const found: StaticStoreDeclaration[] = [];

    for (const [path, scope] of scopes) {
        found.push(
            ...storeDeclarations(scope, {
                webOnly: true,
                // A relative import of another server file of the module, by its exact name.
                resolve: (source) =>
                    source.startsWith("./") || source.startsWith("../")
                        ? scopes.get(posix.join(posix.dirname(path), source))
                        : undefined,
            }),
        );
    }

    const first = found[0];

    if (first === undefined) {
        return undefined;
    }

    // Two declarations that differ cannot both be shown: the card says the tables are not readable.
    const same = found.every((each) => JSON.stringify(each) === JSON.stringify(first));

    return storeDisclosure(
        module,
        same ? first : { ...first, tables: undefined },
        storedVersions(dataDir, module),
    );
}

/**
 * At `web.store`, for a drop-in version (not an npm release: its own review checks it at activation): the store it
 * opens must be the one its files declare literally, as its card showed it. A declaration made at run time, or one
 * that differs, is refused before anything opens.
 */
export function checkDropInStore(
    dataDir: string,
    seam: {
        readonly directory: string;
        readonly file: string;
        readonly module: string;
        readonly part: { readonly staged: ReadonlyMap<string, Buffer> | undefined };
    },
    spec: CheckedStoreSpec,
): void {
    let dropIns: boolean;

    try {
        dropIns =
            realpathSync.native(seam.directory) ===
            realpathSync.native(join(dataDir, "extensions"));
    } catch {
        dropIns = false;
    }

    // An npm release or a machine build: its own review covers the store, also on a first install, where the
    // release file is only staged yet.
    if (
        !dropIns ||
        existsSync(join(seam.directory, `${seam.module}.npm.json`)) ||
        seam.part.staged?.has(`${seam.module}.npm.json`) === true
    ) {
        return;
    }

    const files = seam.part.staged ?? moduleTree(seam.directory, seam.module);

    checkDisclosed(spec, dropInStoreDisclosure(dataDir, seam.module, files));
}
