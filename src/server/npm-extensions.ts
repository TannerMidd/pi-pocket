/** npm distributes a drop-in. The normal staged transaction owns its live files, activation and recovery. */
import { readdirSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { PocketApp } from "./app.ts";
import { browserSummary, withinReview } from "./browser-review.ts";
import type { ExtensionActivation, User } from "./config.ts";
import { cardManifestLines } from "./extension-switches.ts";
import { HttpError } from "./errors.ts";
import type { WebPart } from "./extension-web.ts";
import { checkNpmCode } from "./npm-code.ts";
import { npmHooks } from "./npm-hooks.ts";
import { recordReview } from "./npm-records.ts";
import { pocketPackage } from "./versions.ts";
import {
    bundledSummary,
    compatible,
    contract,
    type Contract,
    npmPackage,
    packageSpec,
    type Receipt,
    type Requirement,
    receipt,
    semver,
    serviceKey,
} from "./npm-package.ts";
import type { StagedClient } from "./reload.ts";
import {
    differences,
    digestsOf,
    packageStage,
    read,
    recordedNpm,
    type Staged,
    stageHelpers,
    versionOf,
} from "./staged-dropins.ts";
import { hash, load } from "./staged-group-paths.ts";

export type NpmAction = "install" | "update" | "remove";
const conflict = (message: string) => new HttpError(409, message);
const changed = () =>
    conflict("The npm release, installed files or requirements changed. Review a new preview.");

const rangeOf = (need: Requirement) => (typeof need === "string" ? need : need.version);

/** Warn for the module the consumer calls now, even if its receipt or declaration was damaged. */
const serviceModule = (app: PocketApp, service: Contract, unique = false) =>
    "name" in service ? service.name : app.webs.provider(serviceKey(service), { unique });

function namesPeer(app: PocketApp, item: Receipt, name: string, need: Requirement) {
    if (typeof need === "string") {
        return item.name === name;
    }

    return (
        serviceModule(app, need.contract) === item.module ||
        ("name" in need.contract && item.name === name)
    );
}

function installedAt(directory: string, module: string, strict = false) {
    let bytes: Buffer;
    let item: Receipt;

    try {
        bytes = load(join(directory, module + ".npm.json"));
        item = receipt(bytes);
    } catch {
        // Unrelated or damaged local files are not evidence of an install. checkFree protects them.
        return;
    }

    if (item.module === module && recordedNpm(directory, module, hash(bytes))) {
        return item;
    }

    if (strict && item.module !== module) {
        throw conflict(`Check the npm receipts for ${item.name} in the extensions folder.`);
    }
}

const dropIn = /^[a-z0-9][a-z0-9_-]{1,63}\.ts$/;

function source(item: Receipt) {
    const needs = Object.entries(item.requires).map(([name, need]) =>
        typeof need === "string"
            ? name + " " + need
            : `${name} ${need.version} (service ${serviceKey(need.contract)} ${need.contract.version})`,
    );

    return `npm · ${item.name}@${item.version}${needs.length ? ". Requires " + needs.join(", ") : ""}`;
}

/** A disabled installation has no live web part. Read the local files, not the registry or an
 * asserted receipt field. An old or edited tree can need a manual review. */
function onAgain(directory: string, item: Receipt) {
    try {
        const files = read(directory, `${item.module}.ts`);

        files.delete(`${item.module}.npm.json`);
        const facts = checkNpmCode(
            item.module,
            item.api,
            files,
            new Set(Object.keys(pocketPackage.dependencies ?? {})),
            undefined,
            {
                application: item.application,
                server: item.server === "bundle",
                bundled: item.bundled,
            },
        );

        return [...browserSummary(facts, undefined, false), ...bundledSummary(item.bundled)].join(
            " ",
        );
    } catch {
        return "Could not verify browser access and files. Check the installed code before turning it on.";
    }
}

/** Source information for the owner's turn-on prompt. */
export function npmSource(directory: string, file: string): string | undefined {
    if (!dropIn.test(file)) {
        return;
    }

    const item = installedAt(realpathSync.native(directory), file.slice(0, -3));

    return item && [source(item), onAgain(directory, item)].filter(Boolean).join("\n");
}

/** Look up by publisher's exact package name, never just the local file name. */
function installed(directory: string) {
    const list = new Map<string, Receipt>();

    for (const path of readdirSync(directory)) {
        if (!/^[a-z0-9][a-z0-9_-]{1,63}\.npm\.json$/.test(path)) {
            continue;
        }

        const item = installedAt(directory, path.slice(0, -".npm.json".length), true);

        if (!item) {
            continue;
        }

        if (list.has(item.name)) {
            throw conflict(`Check the npm receipts for ${item.name} in the extensions folder.`);
        }

        list.set(item.name, item);
    }

    return list;
}

/** Owner-only inspector details. Even a damaged provider can still have active dependents. */
export function npmDetails(
    app: PocketApp,
    modules = app.loader.list(),
    leaving?: ReadonlySet<string>,
) {
    const details = new Map<
        string,
        { npm?: string; browserReview?: string; dependents?: string[] }
    >();
    const active = new Map<string, Receipt>();

    for (const { file, enabled, path } of modules) {
        if (!path) {
            continue;
        }

        const item = dropIn.test(file) ? installedAt(dirname(path), file.slice(0, -3)) : undefined;

        details.set(
            file,
            item
                ? {
                      npm: source(item),
                      ...(!enabled && !leaving && { browserReview: onAgain(dirname(path), item) }),
                  }
                : {},
        );

        if (item && enabled) {
            active.set(item.name, item);
        }
    }

    for (const item of active.values()) {
        if (leaving?.has(item.module + ".ts")) {
            continue;
        }

        for (const [name, need] of Object.entries(item.requires)) {
            const provider =
                typeof need === "string"
                    ? active.get(name)?.module
                    : serviceModule(app, need.contract);
            const detail = provider && details.get(provider + ".ts");

            if (detail && !detail.dependents?.includes(item.name)) {
                (detail.dependents ??= []).push(item.name);
                detail.dependents.sort();
            }
        }
    }

    return details;
}

function unchanged(directory: string, item: Receipt) {
    const current = read(directory, `${item.module}.ts`);
    const digests = digestsOf(current);
    const files = { ...digests };

    delete files[`${item.module}.npm.json`];

    if (!digests[`${item.module}.npm.json`] || differences(item.files, files).length) {
        throw conflict(
            `Keep your local edits to ${item.module} separately. Its files differ from the npm release.`,
        );
    }

    return digests;
}

/** An alternate provider is useful only under the name the dependent actually calls with web.use().
 * Never fall back from a damaged or incompatible install of the named package to a local claim. */
function resolvePeer(
    app: PocketApp,
    directory: string,
    list: Map<string, Receipt>,
    name: string,
    need: Requirement,
) {
    const service = typeof need === "string" ? undefined : need.contract;
    const key = service && serviceKey(service);
    const installed = list.get(name);
    const module = service ? serviceModule(app, service, true) : installed?.module;

    if (!module && key) {
        throw conflict(`turn on one provider of ${key} and check its service declaration.`);
    }

    if (!module) {
        throw conflict("not installed. Install a compatible version first.");
    }

    const file = module + ".ts";
    // Turning a capability provider off is an explicit switch, not permission to bypass a failed load.
    const named =
        installed &&
        service &&
        "capability" in service &&
        app.config.extensionChoice(installed.module + ".ts") === false
            ? undefined
            : installed;
    const peer = named ?? [...list.values()].find((item) => item.module === module);
    let source: string;
    let digests;

    if (peer) {
        if (peer.module !== module) {
            throw conflict(`ambiguous provider. ${name} uses ${peer.module}.ts, not ${file}.`);
        }

        if (!compatible(name, need, peer)) {
            const offered = peer.contract
                ? `${serviceKey(peer.contract)} contract ${peer.contract.version}`
                : "no contract";
            const detail = service ? ` with ${offered} (need ${key} ${service.version})` : "";

            throw conflict(
                `found ${peer.name}@${peer.version}${detail}. Install a compatible version first.`,
            );
        }

        digests = unchanged(directory, peer);
        source =
            (peer === named ? peer.version : peer.name + "@" + peer.version) +
            (service ? ` · ${key} contract ${peer.contract!.version}` : "");
    } else {
        const files = read(directory, file);
        const bytes = files.get(module + ".contract.json");

        if (files.has(module + ".npm.json")) {
            throw conflict(
                `check the npm receipt for ${file}. It does not match the installed release.`,
            );
        }

        if (!service || !bytes) {
            throw conflict(
                `not installed. Install a compatible version or provide ${key} contract ${service?.version} locally.`,
            );
        }

        const offered = contract(JSON.parse(bytes.toString()), module);

        if (serviceKey(offered) !== key) {
            throw conflict(`${file} declares ${serviceKey(offered)}, not ${key}.`);
        }

        if (!semver.satisfies(offered.version, service.version)) {
            throw conflict(
                `local ${key} contract ${offered.version} does not satisfy ${service.version}.`,
            );
        }

        digests = { ...digestsOf(files), ...stageHelpers(directory, files).sharedDigests };
        source = `local ${key} contract ${offered.version}, not npm`;
    }

    if (key && app.webs.provider(key) !== module) {
        throw conflict(`turn on ${file} and check that it provides the ${key} service.`);
    }

    const revision = app.loader.checkPeer(file, digests, !peer);

    const range = service ? ` (need ${service.version})` : "";

    return {
        pin: hash(JSON.stringify([revision, digests])),
        source: `${source}${range} (${file}) is on.`,
    };
}

/** The same check runs again just before the loader starts and before publication. No implicit installs. */
function peers(
    app: PocketApp,
    directory: string,
    item: Receipt,
    list: Map<string, Receipt>,
    remove: boolean,
) {
    const lines: string[] = [];
    const pins: string[] = [];
    const missing: string[] = [];

    if (!remove) {
        for (const [name, need] of Object.entries(item.requires)) {
            const label = `${name} ${rangeOf(need)}`;

            try {
                const resolved = resolvePeer(app, directory, list, name, need);

                pins.push(resolved.pin);
                lines.push(`Requires ${label}: ${resolved.source}`);
            } catch (error) {
                missing.push(
                    `${label}: ${error instanceof HttpError ? error.message : "check the provider's contract and installed files."}`,
                );
            }
        }

        if (missing.length) {
            throw conflict(
                `${item.name}@${item.version} needs other extensions. Nothing was installed.\n${missing.join("\n")}`,
            );
        }
    }

    for (const other of list.values()) {
        for (const [name, need] of Object.entries(other.requires)) {
            if (namesPeer(app, item, name, need) && (remove || !compatible(name, need, item))) {
                const label =
                    typeof need !== "string" && "capability" in need.contract
                        ? `${serviceKey(need.contract)} ${need.contract.version}`
                        : `${name} ${rangeOf(need)}`;

                lines.push(`${other.name}@${other.version} needs ${label} and may stop working.`);
            }
        }
    }

    return { lines, pins };
}

export interface NpmPreview {
    action: NpmAction;
    file: string;
    title: string;
    summary: string;
    reason: string;
    digest: string;
}

export async function prepareNpm(
    app: PocketApp,
    action: unknown,
    input: unknown,
    signal?: AbortSignal,
) {
    if (action !== "install" && action !== "update" && action !== "remove") {
        throw new HttpError(400, "Use install, update or remove with an npm package name.");
    }

    const spec = packageSpec(input);
    const directory = realpathSync.native(join(app.dataDir, "extensions"));
    const remove = action === "remove";
    const release = remove ? undefined : await npmPackage(app.gallery.fetch, spec, signal);
    const list = installed(directory);
    const old = list.get(spec.name);

    if (action === "install" && old) {
        throw conflict(`${old.name}@${old.version} is installed. Use update instead.`);
    }

    if (action !== "install" && !old) {
        throw conflict(`${spec.name} is not installed from npm.`);
    }

    const item = release?.entry ?? old!;

    if (
        old &&
        (old.module !== item.module || (remove && spec.version && old.version !== spec.version))
    ) {
        throw conflict(
            `The installed release is ${old.name}@${old.version} (${old.module}.ts). Its identity must stay the same.`,
        );
    }

    if (old && !remove && !semver.gt(item.version, old.version)) {
        throw conflict(
            `${old.name}@${old.version} is installed. Choose a newer release to update.`,
        );
    }

    const file = `${item.module}.ts`;
    const on = app.loader.enabled(file);
    const revision = app.loader.runningVersion(file);
    const base = old ? unchanged(directory, old) : {};
    const change = packageStage(directory, file, release?.files ?? new Map(), base, !on);
    const target = `${item.name}@${item.version}`;
    const verb = remove
        ? "Remove"
        : action === "install"
          ? "Install and turn on"
          : on
            ? "Update"
            : "Update and turn on";
    const title = `${verb} ${target}`;
    const needs = peers(app, directory, item, list, remove);
    const live = app.webs.live(file);
    const records = release ? recordReview(release.records, live, change.first) : undefined;
    const summary = [
        `${file} · npm${old && !remove ? ` · replaces ${old.version}` : ""}`,
        ...(records?.lines ?? []),
        ...(release ? browserSummary(release.browser, live, action === "update") : []),
        ...needs.lines,
        ...(item.contract && "capability" in item.contract
            ? [`Provides ${serviceKey(item.contract)} contract ${item.contract.version}.`]
            : []),
        ...(release?.provided ?? []),
        ...npmHooks.lines(release?.depth),
        ...(!remove && !Object.keys(item.requires).length ? ["No other extensions required."] : []),
        // The card is drawn from the release's manifest too (design §2.3): no code of it runs for that.
        ...(release ? cardManifestLines(app, item.module, release.files) : []),
        `Files: ${Object.keys(item.files).join(", ")}`,
    ].join("\n");
    const reason = remove
        ? "This removes the extension, not its stored data or other extensions."
        : "Not reviewed by the gallery. Runs with your rights, outside Lancet Guard. Browser code runs with each user's rights. Later saves go live.";
    const digest = hash(
        JSON.stringify([
            action,
            spec,
            item.integrity,
            versionOf(change),
            on,
            revision,
            needs,
            summary,
            reason,
        ]),
    );
    const preview: NpmPreview = { action, file, title, summary, reason, digest };

    function still() {
        const latest = installed(directory);

        if (
            signal?.aborted ||
            app.closing ||
            app.loader.enabled(file) !== on ||
            app.loader.runningVersion(file) !== revision ||
            !isDeepStrictEqual(latest.get(spec.name), old) ||
            !isDeepStrictEqual(peers(app, directory, item, latest, remove), needs)
        ) {
            throw changed();
        }
    }

    function checkService(part: WebPart) {
        if (records && !records.covers(part)) {
            throw conflict(
                `${file} registered a record change outside its preview. Use explicit web.records or web.adoptRecords calls with literal list names.`,
            );
        }

        if (release && !withinReview(release.browser, part)) {
            throw conflict(
                `${file} registered access outside its preview. Use explicit web.client and web.route registrations.`,
            );
        }

        if (
            item.contract &&
            "capability" in item.contract &&
            part.capability !== serviceKey(item.contract)
        ) {
            throw conflict(
                `${file} must provide its declared service ${serviceKey(item.contract)}.`,
            );
        }

        for (const need of Object.values(item.requires)) {
            if (typeof need !== "string" && part.capability === serviceKey(need.contract)) {
                throw conflict(
                    `${file} cannot also provide its required service ${part.capability}.`,
                );
            }
        }

        npmHooks.checkPart(file, part, release?.depth);
    }

    return { preview, change, still, target, checkService };
}

/** Both callers supply the exact preview the owner saw. The second resolution cannot substitute a new release. */
export async function applyNpm(
    app: PocketApp,
    user: User,
    plan: Awaited<ReturnType<typeof prepareNpm>>,
    digest: unknown,
    trial?: {
        still(): void;
        attempt(client: StagedClient): Promise<void>;
        published(): void;
        activation?(): ExtensionActivation;
    },
) {
    const { change, preview, target } = plan;
    const { file } = change;

    if (digest !== preview.digest) {
        throw changed();
    }

    const still = () => {
        if (
            user.role !== "owner" ||
            user.sessions !== undefined ||
            !app.config.users.some((each) => each.id === user.id && each.role === "owner")
        ) {
            throw new HttpError(403, "Only the owner can change npm extensions.");
        }

        trial?.still();
        plan.still();
    };

    await app.gallery.exclusive(async () => {
        if (preview.action === "remove") {
            await app.loader.withdrawStaged(file, {
                removal: change,
                still,
                turnOff: () => app.setExtensionEnabled(user, file, false),
            });

            return;
        }

        // After the npm card: new third-party bytes always have one.
        await app.loader.applyStaged(file, {
            approved: true,
            still,
            attempt: trial?.attempt,
            release: change,
            checkService: plan.checkService,
            ...(change.first
                ? { first: { change, turnOn: () => turnOn(app, change, trial?.activation?.()) } }
                : {}),
        });
        app.customizations.switched(file);
        trial?.published();

        if (change.first) {
            await app.extensionTurnedOn(user, file);
        } else {
            await app.moduleChanged();
        }
    });

    // Without owned stores, no change migrates a store: beta 3's words.
    const undoes = app.depth.flags.ownedStores
        ? "files, and data only in a store that this change migrated"
        : "files, not data";

    return preview.action === "remove"
        ? `Removed ${target}. Stored data stays.`
        : `${target} (${file}) is on. Its server part loaded. Staged Undo restores ${undoes}.${!trial && preview.action === "update" ? ` Ask Pi in an owner conversation to undo the last staged update of ${file}.` : ""}`;
}

/** Called by the staged transaction after all its checks. Restore a former off choice on rollback. */
export function turnOn(
    app: PocketApp,
    { file }: Pick<Staged, "file">,
    activation?: ExtensionActivation,
) {
    const before = app.config.extensionChoice(file) === true;
    const previous = app.config.extensionActivations[file];

    if (!before || activation) {
        app.config.setExtensionEnabled(file, true, activation);
    }

    return () => {
        if (!before || activation) {
            app.config.setExtensionEnabled(file, before, previous);
        }
    };
}
