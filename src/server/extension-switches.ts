/** Activation receipts and owner review for switching drop-ins off. No edits, installs or file restores. */
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DataTier } from "./api/data.ts";
import type { PocketApp } from "./app.ts";
import { TIER_PINS_FILE } from "./data-web.ts";
import { findManifest, manifestLines } from "./module-manifest.ts";
import type { ExtensionActivation } from "./config.ts";
import { dropInDigest, fromGallery } from "./dropin-digest.ts";
import { quoted } from "./fence.ts";
import { npmDetails } from "./npm-extensions.ts";
import { digestsOf, read } from "./staged-dropins.ts";

export const DROP_IN_FILE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}\.ts$/;
export type SwitchTarget = { members?: readonly string[]; transformation?: string };

// A label is not an identity. Even 2 wishes with the same label in one session start separate sets.
export function transformationKey(app: PocketApp, file: string, name?: string): string {
    if (name === undefined || /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)) {
        return `${name ?? file.slice(0, -3)}#${randomUUID().slice(-12)}`;
    }

    if (
        Object.values(app.config.extensionActivations).some((item) => item.transformation === name)
    ) {
        return name;
    }

    throw new Error(
        "Use a short new name like writing-desk, or the exact transformation key from extensions list.",
    );
}

// The entry can be edited in place. A replacement (even a new install under the same name) needs explicit review.
function entry(app: PocketApp, file: string): string {
    const stat = lstatSync(join(app.dataDir, "extensions", file), { bigint: true });

    return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

/**
 * True when the live file is the one that the host's last staged apply of it left (its journal,
 * `.staged/<module>/applied/change.json`, `after`): a card, "Let Pi update this app", or its Undo replaced it, not a
 * hand. Any other bytes are not the host's.
 */
function hostApplied(app: PocketApp, file: string): boolean {
    const folder = join(app.dataDir, "extensions");

    try {
        const journal = JSON.parse(
            readFileSync(
                join(folder, ".staged", file.slice(0, -3), "applied", "change.json"),
                "utf8",
            ),
        ) as { after?: Record<string, string> };
        const live = digestsOf(new Map([[file, readFileSync(join(folder, file))]]));

        return journal.after?.[file] !== undefined && journal.after[file] === live[file];
    } catch {
        return false;
    }
}

export function activation(
    app: PocketApp,
    file: string,
    transformation: string,
): ExtensionActivation {
    return { transformation, entry: entry(app, file) };
}

/** The files that the cards of the app `key` turned on, sorted. */
export function appMembers(app: PocketApp, key: string): string[] {
    return Object.entries(app.config.extensionActivations)
        .filter(([, saved]) => saved.transformation === key)
        .map(([file]) => file)
        .sort();
}

/** The key of the app with this name (the label of its key). Throws in words for Pi when none or 2 have it. */
export function appKey(app: PocketApp, name: string): string {
    const keys = [
        ...new Set(
            Object.values(app.config.extensionActivations).map((each) => each.transformation),
        ),
    ].filter((key) => key.split("#")[0] === name);

    if (keys.length !== 1) {
        throw new Error(
            keys.length === 0
                ? `No app called ${name} is on. Check change list.`
                : `${keys.length} apps are called ${name}: ${keys.join(", ")}. Turn off their members by file.`,
        );
    }

    return keys[0]!;
}

/**
 * The card's line when `file` joins an app that has members: a module joins an app only on a card that names it (design
 * §2.7). None for a new app. The tap holds only while the line is the same.
 */
export function joinLine(app: PocketApp, file: string, key: string): string | undefined {
    const members = appMembers(app, key).filter((each) => each !== file);

    if (members.length === 0) {
        return undefined;
    }

    return `Joins the app ${key.split("#")[0]} (${key}), with ${members.join(", ")}.`;
}

/** The activation of a new member, only while its app is as the card named it. Throws in words for Pi. */
export function memberActivation(
    app: PocketApp,
    file: string,
    key: string,
    named: string | undefined,
): ExtensionActivation {
    if (joinLine(app, file, key) !== named) {
        throw new Error(
            `The app ${key} changed since the card. ${file} did not join it. Another card can show the app as it is now.`,
        );
    }

    return activation(app, file, key);
}

export function listDropIns(app: PocketApp): string {
    const modules = app.loader.list().filter((item) => item.source === "drop-in");
    const details = npmDetails(app, modules);

    return JSON.stringify(
        modules.map(({ file, enabled, summary }) => {
            const saved = app.config.extensionActivations[file];

            return {
                file,
                enabled,
                description: summary ? quoted(summary) : undefined,
                gallery: fromGallery(join(app.dataDir, "extensions"), file) || undefined,
                ...details.get(file),
                transformation: saved?.transformation,
                ...(saved && saved.entry !== entry(app, file) ? { changed: true } : {}),
            };
        }),
    );
}

export function switchCode(app: PocketApp, file: string) {
    return { entry: entry(app, file), digest: dropInDigest(join(app.dataDir, "extensions"), file) };
}

/**
 * The depth hooks' lines for the card that turns a drop-in on with its live files (`LoaderHook.reviewLines`): an owned
 * store it declares. None while every depth flag is off, and then nothing is read.
 */
export function turnOnReview(app: PocketApp, file: string): string[] {
    const directory = realpathSync.native(join(app.dataDir, "extensions"));
    const files = read(directory, file);
    const manifest = cardManifestLines(app, file.slice(0, -3), files);

    if (app.loaderHooks.empty) {
        return manifest;
    }

    const digests = digestsOf(files);

    return [
        ...manifest,
        ...app.loaderHooks.reviewLines({
            directory,
            file,
            module: file.slice(0, -3),
            change: {
                file,
                files,
                digests,
                base: digests,
                shared: new Map(),
                sharedDigests: {},
                changes: [],
                undo: false,
                first: true,
            },
        }),
    ];
}

/**
 * The card's lines from a module version's manifest (design §2.3): the declared one, else the one derived from its
 * beta 4 code, else 1 line that says it has none. The tier of a table that has stored data is the pinned one. Runs no
 * module code; a manifest that is refused throws, and the card is not shown.
 */
export function cardManifestLines(
    app: PocketApp,
    module: string,
    files: ReadonlyMap<string, Buffer> | string,
): string[] {
    let pins: Record<string, DataTier> = {};

    try {
        const stored = JSON.parse(readFileSync(join(app.dataDir, TIER_PINS_FILE), "utf8")) as {
            modules?: Record<string, Record<string, DataTier>>;
        };

        pins = stored.modules?.[module] ?? {};
    } catch {
        // No table has a pinned tier yet.
    }

    return manifestLines(findManifest(module, files), (table) => pins[table]);
}

/** Resolve again at the tap. The tool supplies no display text and can never extend a saved set by inference. */
export function reviewSwitch(app: PocketApp, target: SwitchTarget) {
    const { members } = target;
    // `app:<name>` (`change off` with `app`): the host finds the key of the app with that name.
    const transformation = target.transformation?.startsWith("app:")
        ? appKey(app, target.transformation.slice(4))
        : target.transformation;
    const files =
        members ??
        Object.entries(app.config.extensionActivations)
            .filter(([, saved]) => saved.transformation === transformation)
            .map(([file]) => file);

    if (
        (members === undefined) === (transformation === undefined) ||
        !files.length ||
        new Set(files).size !== files.length
    ) {
        throw new Error(
            "Give distinct drop-in files or one exact transformation key from extensions list.",
        );
    }

    const modules = app.loader.list().filter((item) => item.source === "drop-in");
    const leaving = new Set<string>();
    const kept: string[] = [];

    for (const file of files) {
        const module = modules.find((item) => item.file === file);

        if (!DROP_IN_FILE.test(file) || !module || module.required) {
            throw new Error(`${file} is not an available drop-in. Check extensions list.`);
        }

        if (transformation && app.config.extensionActivations[file]?.entry !== entry(app, file)) {
            if (!hostApplied(app, file)) {
                throw new Error(
                    `${file} was replaced. Review the current files explicitly instead.`,
                );
            }

            // The host's own apply (a card, or "Let Pi update this app") replaced the file: keep its record.
            app.config.setExtensionEnabled(
                file,
                module.enabled,
                activation(app, file, app.config.extensionActivations[file]!.transformation),
            );
        }

        if (module.enabled) {
            leaving.add(file);
        } else {
            kept.push(`${file} is already off.`);
        }
    }

    // Keep shared providers in a saved set, including providers of other providers we keep.
    // An explicit request can name a provider directly, with the same warning as Installed.
    let details;
    let size;

    do {
        size = leaving.size;
        details = npmDetails(app, modules, leaving);

        for (const file of leaving) {
            const needs = details.get(file)?.dependents;

            if (transformation && needs?.length) {
                leaving.delete(file);
                kept.push(`${file} stays on for ${needs.join(", ")}.`);
            }
        }
    } while (size !== leaving.size);

    const lines: string[] = [];
    const changes = [...leaving].map((file) => {
        const { npm, dependents } = details.get(file) ?? {};

        lines.push(npm ? `${file} · ${npm}` : file);

        if (dependents?.length) {
            lines.push(
                `These extensions need ${file} and may stop working: ${dependents.join(", ")}.`,
            );
        }

        return {
            file,
            activation: app.config.extensionActivations[file],
            generation: app.loader.loadGeneration(file),
            revision: app.loader.runningVersion(file),
            code: switchCode(app, file),
        };
    });
    const label = changes.length > 1 ? transformation?.split("#")[0] : undefined;
    const what = changes.length === 1 ? changes[0]!.file : `${changes.length} extensions`;

    return {
        changes,
        title: `Turn off ${label ? `${label} (${what})` : what}`,
        summary: [...lines, ...kept].join("\n"),
        kept: kept.join(" "),
    };
}
