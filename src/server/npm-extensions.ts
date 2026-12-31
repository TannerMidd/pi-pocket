/** npm distributes a drop-in. The normal staged transaction owns its live files, activation and recovery. */
import { readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { PocketApp } from "./app.ts";
import type { User } from "./config.ts";
import { HttpError } from "./errors.ts";
import {
    compatible,
    contract,
    npmPackage,
    packageSpec,
    type Receipt,
    type Requirement,
    receipt,
    semver,
} from "./npm-package.ts";
import type { StagedClient } from "./reload.ts";
import {
    differences,
    digestsOf,
    packageStage,
    read,
    recordedNpm,
    type Staged,
    versionOf,
} from "./staged-dropins.ts";
import { hash, load } from "./staged-group-paths.ts";

export type NpmAction = "install" | "update" | "remove";
const conflict = (message: string) => new HttpError(409, message);
const changed = () =>
    conflict("The npm release, installed files or requirements changed. Review a new preview.");

const rangeOf = (need: Requirement) => (typeof need === "string" ? need : need.version);
const namesPeer = (item: Receipt, name: string, need: Requirement) =>
    item.name === name || (typeof need !== "string" && need.contract.name === item.module);

function installedAt(directory: string, module: string) {
    try {
        const bytes = load(join(directory, module + ".npm.json"));
        const item = receipt(bytes);

        if (item.module === module && recordedNpm(directory, module, hash(bytes))) {
            return item;
        }
    } catch {
        // Unrelated or damaged local files are not evidence of an install. checkFree protects them.
    }

    return undefined;
}

/** Source information for the owner's ordinary Installed inspector and turn-on prompt. */
export function npmSource(directory: string, file: string): string | undefined {
    if (!/^[a-z0-9][a-z0-9_-]{1,63}\.ts$/.test(file)) {
        return;
    }

    const item = installedAt(realpathSync.native(directory), file.slice(0, -3));

    if (!item) {
        return;
    }

    const needs = Object.entries(item.requires).map(([name, need]) =>
        typeof need === "string"
            ? name + " " + need
            : `${name} ${need.version} (service ${need.contract.name} ${need.contract.version})`,
    );

    return `npm · ${item.name}@${item.version}${needs.length ? ". Requires " + needs.join(", ") : ""}`;
}

/** Look up by publisher's exact package name, never just the local file name. */
function installed(directory: string) {
    const list = new Map<string, Receipt>();

    for (const path of readdirSync(directory)) {
        if (!/^[a-z0-9][a-z0-9_-]{1,63}\.npm\.json$/.test(path)) {
            continue;
        }

        const item = installedAt(directory, path.slice(0, -".npm.json".length));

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

/** Dependents are advisory. Read their declarations once, even if a provider is no longer healthy. */
export function npmDependents(directory: string, enabled: ReadonlySet<string>) {
    const result = new Map<string, string[]>();
    const items = [...enabled]
        .filter((file) => /^[a-z0-9][a-z0-9_-]{1,63}\.ts$/.test(file))
        .map((file) => installedAt(directory, file.slice(0, -3)))
        .filter((item) => item !== undefined);

    for (const item of items) {
        for (const [name, need] of Object.entries(item.requires)) {
            const provider =
                typeof need === "string"
                    ? items.find((each) => each.name === name)?.module
                    : need.contract.name;
            const file = provider + ".ts";

            if (!provider || !enabled.has(file)) {
                continue;
            }

            const names = result.get(file) ?? [];

            if (!names.includes(item.name)) {
                names.push(item.name);
                result.set(file, names.sort());
            }
        }
    }

    return result;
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
    const named = list.get(name);
    const module = service?.name ?? named?.module;

    if (!module) {
        throw conflict("not installed. Install a compatible version first.");
    }

    const file = module + ".ts";
    const peer = named ?? [...list.values()].find((item) => item.module === module);
    let source: string;
    let digests;

    if (peer) {
        if (peer.module !== module) {
            throw conflict(`ambiguous provider. ${name} uses ${peer.module}.ts, not ${file}.`);
        }

        if (!compatible(name, need, peer)) {
            throw conflict(
                `found ${peer.name}@${peer.version}${service ? ` with ${module} contract ${peer.contract?.version ?? "missing"} (need ${service.version})` : ""}. Install a compatible version first.`,
            );
        }

        digests = unchanged(directory, peer);
        source =
            (peer === named ? peer.version : peer.name + "@" + peer.version) +
            (service ? ` · ${module} contract ${peer.contract!.version}` : "");
    } else {
        const files = read(directory, file);
        const bytes = files.get(module + ".contract.json");

        if (!service || !bytes || files.has(module + ".npm.json")) {
            throw conflict(
                `not installed. Install a compatible version or provide ${module} contract ${service?.version} locally.`,
            );
        }

        const offered = contract(JSON.parse(bytes.toString()), module);

        if (!semver.satisfies(offered.version, service.version)) {
            throw conflict(
                `local ${module} contract ${offered.version} does not satisfy ${service.version}.`,
            );
        }

        digests = digestsOf(files);
        source = `local ${module} contract ${offered.version}, not npm`;
    }

    if (service && app.webs.provider(module) !== module) {
        throw conflict(`turn on ${file} and check that it provides the ${module} service.`);
    }

    const revision = app.loader.checkPeer(file, digests, !peer);

    return { pin: hash(JSON.stringify([revision, digests])), source: `${source} (${file}) is on.` };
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
            if (namesPeer(item, name, need) && (remove || !compatible(name, need, item))) {
                lines.push(
                    `${other.name}@${other.version} needs ${name} ${rangeOf(need)} and may stop working.`,
                );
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
    const summary = [
        `${file} · npm${old && !remove ? ` · replaces ${old.version}` : ""}`,
        ...needs.lines,
        ...(release?.provided ?? []),
        ...(!remove && !Object.keys(item.requires).length ? ["No other extensions required."] : []),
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
            needs,
            summary,
            reason,
        ]),
    );
    const preview: NpmPreview = { action, file, title, summary, reason, digest };

    function still() {
        if (
            signal?.aborted ||
            app.closing ||
            app.loader.enabled(file) !== on ||
            JSON.stringify(peers(app, directory, item, installed(directory), remove)) !==
                JSON.stringify(needs)
        ) {
            throw changed();
        }
    }

    return { preview, change, still, target };
}

/** Both callers supply the exact preview the owner saw. The second resolution cannot substitute a new release. */
export async function applyNpm(
    app: PocketApp,
    user: User,
    plan: Awaited<ReturnType<typeof prepareNpm>>,
    digest: unknown,
    trial?: { still(): void; attempt(client: StagedClient): Promise<void> },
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

        await app.loader.applyStaged(file, {
            still,
            attempt: trial?.attempt,
            release: change,
            ...(change.first ? { first: { change, turnOn: () => turnOn(app, change) } } : {}),
        });
        app.customizations.switched(file);

        if (change.first) {
            await app.extensionTurnedOn(user, file);
        } else {
            await app.moduleChanged();
        }
    });

    return preview.action === "remove"
        ? `Removed ${target}. Stored data stays.`
        : `${target} (${file}) is on. Its server part loaded. Staged Undo restores files, not data.`;
}

/** Called by the staged transaction after all its checks. Restore a former off choice on rollback. */
export function turnOn(app: PocketApp, { file }: Pick<Staged, "file">) {
    const before = app.config.extensionChoice(file) === true;

    if (!before) {
        app.config.setExtensionEnabled(file, true);
    }

    return () => {
        if (!before) {
            app.config.setExtensionEnabled(file, false);
        }
    };
}
