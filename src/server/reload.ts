/**
 * Live editing. Extension modules are imported again when they change and installed under the same names, which
 * replaces them in one step: a tool call already running finishes on the old code, the next one uses the new code.
 * Web files only need the browsers to reload.
 *
 * Modules come from two folders: Pi Pocket's own (`src/server/extensions/`), and the owner's drop-ins
 * (`extensions/` in the data folder), which load after them and stay off until the owner turns them on. The owner
 * can turn modules off and on from the app. A module that is off is not loaded, and turning one off uninstalls what
 * it installed; a tool call already running still finishes. What a module adds to the app (routes, a browser module,
 * commands) is kept by `ExtensionWebs` and goes in and out with its extensions.
 *
 * A built-in module that the owner edited (`module-edits.ts`) loads from the version they allowed, under its own name.
 */
import { createHash } from "node:crypto";
import {
    accessSync,
    constants,
    existsSync,
    type FSWatcher,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    watch,
    writeFileSync,
} from "node:fs";
import { basename, dirname, join, normalize, relative, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import {
    type BrowserFailure,
    browserReport,
    builtInStatus,
    type DropInStatus,
    MAX_FAILURES,
    statusOf,
    writeStatus,
} from "./dropin-status.ts";
import { describe, HttpError } from "./errors.ts";
import { pathKey, type Traced } from "./checked-sources.ts";
import {
    documentImports,
    dropInEntry,
    expectSources,
    OutsideCode,
    sharedHelper,
    stagedEntry,
} from "./extension-document-imports.ts";
import {
    consentTo,
    type GroupStore,
    type GroupTarget,
    type GroupPhase,
    GroupRefusal,
    helperOperations,
    groupBlocked,
    liveSource,
    memberFailure,
    reaches,
    reverses,
} from "./group-activation.ts";
import type { GroupSpec, StagedGroup } from "./staged-groups.ts";
import type { LoaderHooks } from "./loader-hooks.ts";
import { hash, load } from "./staged-group-paths.ts";
import { canPrepare, type NextRegistry } from "./group-registry.ts";
import { preflight } from "./record-stores.ts";
import type { History } from "./record-schema.ts";
import {
    ExtensionWebs,
    markOf,
    OLDEST_POCKET_API,
    POCKET_API,
    type SourceProbe,
    type WebPart,
} from "./extension-web.ts";
import type { ExtensionModule, PocketHost, WebAccess } from "./host.ts";
import { editRefusal } from "./api/module-edits.ts";
import type { ModuleManifest } from "./api/manifest.ts";
import type { ManifestFound } from "./module-manifest.ts";
import type { ModuleReach } from "./config.ts";
import { type ModuleEdit, type ModuleEditInfo, type ModuleEdits, wider } from "./module-edits.ts";
import { resolveMessageRecovery } from "./app/message-recovery.ts";
import { moduleFiles, PluginCatalog, shippedPlugins } from "./plugin-metadata.ts";
import {
    checkLive,
    checkOwn,
    checkStage,
    differences,
    digestsOf,
    read as readOwn,
    stageHelpers,
    putLive,
    readStage,
    readUndo,
    recoverStages,
    type Staged,
    stageSaved,
    versionOf,
} from "./staged-dropins.ts";
import { checkManifestPart, readManifest } from "./module-manifest.ts";
import { bindWebData } from "./data-web.ts";
import { startManifestEntries } from "./manifest-entries.ts";

/**
 * How long a module may take to load (its import, and an async default export) before its load fails. At the server's
 * start the modules share it: once it is spent, each module after has a fifteenth of it (2 s).
 */
const LOAD_LIMIT_MS = 30_000;
/** What a browser module does before it runs: a new version of an edit that fails in one of these goes back. */
const STARTS: ReadonlySet<BrowserFailure["problem"]> = new Set([
    "import",
    "api",
    "default-export",
    "registration",
    "setup",
    "stopped",
]);
/** How long a look at a drop-in's sources (`probe`) holds the server at a time, but for a single large file. */
const PROBE_SLICE_MS = 8;
/** Loads so far in this process: each import of a module gets an address of its own. */
let imports = 0;

/** The built-in modules' names (their files' without `.ts`): a drop-in with one of them is never loaded. */
export const BUILT_IN_MODULES: ReadonlySet<string> = shippedPlugins.names();
/**
 * Always on: the module the app cannot work without, and the one that only holds the settings of a provider. Core says
 * so here: a module's own declaration (`plugin-metadata.ts`) cannot.
 */
const REQUIRED = new Set(["prompt.ts", "claude-code.ts"]);

/**
 * Names Pi Pocket keeps for itself, whether the module that uses them is on or off. Installing an extension, or a tool,
 * with a name already taken replaces it in place, so a drop-in that used one would quietly replace a built-in (or be
 * replaced by it when the built-in is turned on), and turning the drop-in off would remove the built-in too.
 */
export const RESERVED_EXTENSIONS = /^(pocket-.*|coding-tools)$/;

/** The tools of Pi Durable's coding tools, and those that the built-in modules keep, on or off. */
export const BUILT_IN_TOOLS: ReadonlySet<string> = new Set([
    "read",
    "write",
    "edit",
    "bash",
    ...shippedPlugins.tools(),
]);

/** Pi Pocket's own modules, or the owner's from the drop-in folder. */
export type ModuleSource = "built-in" | "drop-in";

export interface ExtensionInfo {
    file: string;
    title: string;
    source: ModuleSource;
    /** Where a drop-in's file is. */
    path?: string;
    /** The first sentence of the module's doc comment. */
    summary: string;
    enabled: boolean;
    required: boolean;
    /** Its extensions also go to PiP's conversation: the module says so (`export const pip = true`). */
    pip?: boolean;
    /**
     * What the module installed: each extension's tools (and which of them say they only read), the hooks' handlers,
     * prompt sections, and the tools and sections it wraps (`tool bash`).
     */
    extensions: {
        name: string;
        tools: string[];
        readOnlyTools: string[];
        hooks: string[];
        sections: string[];
        wraps: string[];
    }[];
    /**
     * What it adds to the app: its routes (`GET status`), who loads its browser module, when it has one, the widest
     * access of the two, its commands (`conversation /name`, `global /name`), and whether it draws pages for anyone with
     * one of its public links.
     */
    web?: {
        routes: string[];
        client?: WebAccess;
        transcript?: true;
        editor?: true;
        screens?: true;
        access?: WebAccess;
        commands?: string[];
        publicPage?: boolean;
        service?: boolean;
        settings?: boolean;
        preferences?: boolean;
    };
    /** Why the module is not loaded, when it failed. */
    error?: string;
    /** The owner's edit of a built-in module. */
    edit?: ModuleEditInfo;
    /** A built-in module that always runs as installed (`EDIT_LOCKED`). */
    editLocked?: true;
}

/** `edit`: the version of a built-in module that runs in the place of the installed one, from its own folder. */
type Module = { file: string; directory: string; source: ModuleSource; edit?: ModuleEdit };

/** How a version of an edit takes its place, in the same step as it installs. */
interface Swap {
    module: Module;
    /** What it may reach. */
    allowed: ModuleReach | undefined;
    /** Choose it for good. Returns how to take that back, when it does not install after all. */
    choose(): () => void;
    /** A drop-in's version from its staged folder, whose files are put in place in that same step. */
    staged?: {
        change: Staged;
        /** The version loaded and installs next: the last wait before it does. Throws to refuse it. */
        ready(part: WebPart, tools: string[]): Promise<void>;
        /** Release the attempted version's source buffers. */
        stop?: () => void;
    };
    /** One of several that go live as one (`members`): it loaded whole, and `applyGroup` installs it with the others. */
    group?: { members: ReadonlySet<string>; explicit: boolean; hold(version: Held): void };
    /** The owner's card (or an Undo to bytes they approved) covers this version's powers: it may reach further. */
    approved?: boolean;
    /** What the staged files are, once in place (`Powers.captureStaged`): the approved files when it goes live. */
    capture?: Capture;
    /** What the owner's card named of what it reaches further (`LoadAsk.shown`). */
    shown?: readonly string[];
    /** An Undo: checked as a load with no card, and what it restores is the approved baseline once it is live. */
    undo?: boolean;
}

/** A version that loaded and is not installed. Whoever holds it installs it, or discards its part. */
interface Held {
    readonly module: Module;
    readonly version: string;
    readonly change: Staged;
    readonly used: ReadonlySet<string>;
    readonly part: WebPart;
    /** As the module gave them, and as they install. */
    readonly extensions: readonly Extension[];
    readonly installed: Extension[];
    readonly tools: readonly string[];
    readonly pip: boolean;
}

/** A staged version's browser module, for the tab that tries it before it is live. */
export interface StagedClient {
    readonly url: string;
    /** The address of the version that runs. */
    readonly replaces: string | undefined;
    /** Check a diagnostic against the very sources tried, not a later save. Never goes in the hint. */
    readonly browserCode: () => string;
    readonly title: string;
    readonly tools: string[];
    readonly preferences: boolean;
}

/**
 * Make the drop-in folder, with a `node_modules` link to Pi Pocket's own packages for editors; drop-ins import them
 * without it too. A `node_modules` folder the owner made stays; a link to another place is replaced. Where npm split
 * the packages between folders, the link leads to a hidden folder with a link to each. A link the system refuses is
 * left out: the first such error comes back, for one line in the log.
 */
export function prepareDropInFolder(
    directory: string,
    appModules: string,
    packageModules: Readonly<Record<string, string>> = {},
): unknown {
    mkdirSync(directory, { recursive: true });
    // A junction on Windows: no administrator rights needed.
    const type = process.platform === "win32" ? "junction" : "dir";
    let target = appModules;
    let failure: unknown;

    const link = (path: string, to: string) => {
        try {
            keepLink(path, to, type);
        } catch (error) {
            failure ??= error;
        }
    };

    // All in one folder, as in a checkout and most installs: one link to it, as before.
    if (Object.values(packageModules).some((modules) => modules !== appModules)) {
        target = join(directory, ".pocket-packages");
        mkdirSync(target, { recursive: true });

        for (const [name, modules] of Object.entries(packageModules)) {
            if (existsSync(join(modules, name))) {
                mkdirSync(dirname(join(target, name)), { recursive: true });
                link(join(target, name), join(modules, name));
            }
        }
    }

    link(join(directory, "node_modules"), target);

    return failure;
}

/** The first line of a copy of the types that Pi Pocket made where it cannot link: it refreshes only such a copy. */
const TYPES_COPY =
    "// A copy of Pi Pocket's types/pocket.d.ts: Pi Pocket refreshes it at each start. Edits here are lost.\n";

/**
 * Link `_pocket.d.ts` in the drop-in folder to Pi Pocket's public types (`types/pocket.d.ts`), so a drop-in imports them
 * from beside it on any machine. Its leading `_` keeps it from loading as a module. A link that leads to a file that can
 * be read stays as it is, wherever it leads (the owner's own checkout, say); a link to nowhere is made again. A file the
 * owner made stays as it is. Where links cannot be made (Windows, or a system that refuses them), it is a copy
 * instead, refreshed when the types change.
 */
export function linkTypes(directory: string, types: string): void {
    const link = join(directory, "_pocket.d.ts");
    let found: ReturnType<typeof lstatSync> | undefined;

    try {
        found = lstatSync(link);
    } catch {
        // Missing: made below.
    }

    if (found?.isSymbolicLink() === true) {
        try {
            accessSync(link, constants.R_OK);

            if (statSync(link).isFile()) {
                return;
            }
        } catch {
            // A link to nowhere, or to something unreadable: made again below.
        }

        rmSync(link, { force: true });
    } else if (found !== undefined) {
        if (found.isFile() && readFileSync(link, "utf8").startsWith(TYPES_COPY)) {
            copyTypes(link, types);
        }

        return;
    }

    if (process.platform !== "win32") {
        try {
            symlinkSync(types, link, "file");

            return;
        } catch {
            // Refused (`EPERM`, `EACCES`, a policy): a copy instead, below.
        }
    }

    copyTypes(link, types);
}

/** Write a copy of the types at `link`, unless it is the same already. */
function copyTypes(link: string, types: string): void {
    const content = TYPES_COPY + readFileSync(types, "utf8");

    try {
        if (readFileSync(link, "utf8") === content) {
            return;
        }
    } catch {
        // Missing: written below.
    }

    writeFileSync(link, content);
}

/** Make `link` lead to `target`, unless it does already, or is a file or folder of its own. */
function keepLink(link: string, target: string, type: "dir" | "file" | "junction"): void {
    let current: string | undefined;

    try {
        if (!lstatSync(link).isSymbolicLink()) {
            return;
        }

        current = realpathSync(link);
    } catch {
        // Missing, or a link to nowhere: made below.
    }

    if (current === realpathSync(target)) {
        return;
    }

    rmSync(link, { force: true });
    symlinkSync(target, link, type);
}

export class ExtensionLoader {
    readonly #registry: Registry;
    readonly #host: PocketHost;
    readonly #builtIn: string;
    readonly #dropIn: string | undefined;
    readonly #choice: (file: string) => boolean | undefined;
    readonly #webs: ExtensionWebs;
    readonly #recordHistory?: (module: string) => Promise<History[] | undefined>;
    /** Extension names each file installed, to uninstall the ones a new version no longer provides. */
    readonly #installed = new Map<string, Extension[]>();
    readonly #errors = new Map<string, string>();
    readonly #timers = new Map<string, NodeJS.Timeout>();
    /** Drop-ins already reported for having a built-in module's name, so each is reported once. */
    readonly #clashes = new Set<string>();
    readonly #watchers = new Map<string, FSWatcher>();
    #watching = false;
    readonly #notify: (level: "info" | "warning" | "error", message: string) => void;
    /**
     * Each file's latest load, counted. A load counts only while it is the latest: one that finishes after a newer load
     * started, or after the module was turned off or removed, or after the server began to stop, installs nothing.
     */
    readonly #generations = new Map<string, number>();
    readonly #loadLimitMs: number;
    readonly #stopDocumentImports: () => void = () => {};
    /** Relative ES imports of the latest attempt, including an attempt that failed in a helper. */
    readonly #helpers = new Map<string, HelperGraph>();
    /** The digest of each source of the latest attempt, taken as its import began (`digestOf`). */
    readonly #digests = new Map<string, Map<string, string | undefined>>();
    /** The folder of each file's latest load: its removal from that folder takes that version away. */
    readonly #sources = new Map<string, string>();
    /** Each module file's stamp at its latest load (`stampOf`): an event that leaves the file so loads nothing. */
    readonly #stamps = new Map<string, string | undefined>();
    /** What the version that runs was loaded from. It stays when a later load fails, unlike `#stamps` and `#helpers`. */
    readonly #running = new Map<string, RunningSources>();
    /** The load of each file that is under way, by its number (`#generations`). */
    readonly #loading = new Map<string, number>();
    /** How to end each load still waiting for its module: the server stopping ends them. */
    readonly #waiting = new Set<() => void>();
    /** The files whose installed extensions also go to PiP (`export const pip = true`). */
    readonly #pip = new Set<string>();
    readonly #pipChanged: () => void;
    /** When each module's latest load began, for the drop-ins' status file. */
    readonly #tried = new Map<string, number>();
    /** What the owner's tabs said of each drop-in's browser module, at the address of the version they loaded. */
    readonly #browser = new Map<string, { url: string; failures: BrowserFailure[]; at: number }>();
    #statusTimer: NodeJS.Timeout | undefined;
    /** What the built-in modules declare, and the modules it was read for (`#declared`). */
    #catalog = shippedPlugins;
    #catalogKey: string | undefined;
    #closed = false;
    /** The owner's edits of the built-in modules. */
    readonly #edits: ModuleEdits | undefined;
    /** One change of a module's edit at a time, by file. */
    readonly #swaps = new Map<string, Promise<unknown>>();
    /** Drop-ins that a cut-off first version left on, and that could not be turned off: they do not load. */
    readonly #barred = new Set<string>();
    readonly #turnOff: ((file: string) => void) | undefined;
    readonly #groups: GroupStore | undefined;
    /**
     * Drop-ins whose files on disk may be of 2 versions, by the shared helper that changed with them: a change of it
     * failed, and a save at that moment kept its files from going back. What runs of them stays, and nothing of them
     * loads before the next start put their files in order.
     */
    readonly #stuck = new Map<string, readonly string[]>();
    /** The last change of a helper that went live, with the loads it was: what may go back once, by itself. */
    readonly #reversible = new WeakMap<StagedGroup, ReadonlyMap<string, number>>();
    /** The import rules of each edited version's folder, kept while the server runs: old code may still import. */
    readonly #editImports = new Map<string, () => void>();
    readonly #editFailed: (file: string, revision: string, why: string) => void;
    readonly #holdSave: HoldSave | undefined;
    readonly #powers: Powers | undefined;
    /** What each drop-in version that loads reaches, and whether the owner approved it, until it is published. */
    readonly #reaches = new WeakMap<WebPart, { reach: ModuleReach; approved: boolean }>();
    /** The own files of each drop-in version that runs, as they were when it went live: a held save goes back to them. */
    readonly #ranFiles = new Map<string, Map<string, Buffer>>();
    /** The shared helpers that each running drop-in imported, as they were when it went live. */
    readonly #ranHelpers = new Map<string, Map<string, Buffer>>();
    /** Drop-ins whose direct save waits for the owner's card: what runs is not what is on disk. */
    readonly #held = new Set<string>();
    /** The depth tracks' hooks of staged changes (`loader-hooks.ts`). None while every depth flag is off. */
    readonly #hooks: LoaderHooks | undefined;

    /**
     * `folders` are where the built-in modules and the owner's drop-ins are. `choice` says whether the owner turned a
     * module on (true) or off (false), or never chose (undefined, so the module's default applies). It is read again
     * on every load. `webs` keeps what modules add to the app. `notify` tells about modules (loaded, failed, removed):
     * the owner's, as a module's errors can name the server's folders or quote what a provider said.
     */
    constructor(
        registry: Registry,
        host: PocketHost,
        folders: { builtIn: string; dropIn?: string },
        choice: (file: string) => boolean | undefined = () => undefined,
        options: {
            webs?: ExtensionWebs;
            recordHistory?: (module: string) => Promise<History[] | undefined>;
            notify?: (level: "info" | "warning" | "error", message: string) => void;
            /** How long a load may take; tests make it short. */
            loadLimitMs?: number;
            /** Called after a module whose extensions go to PiP installs, goes, or stops sending them there. */
            pipChanged?: () => void;
            edits?: ModuleEdits;
            /** A new version's browser part failed in the owner's tab, before any tab had loaded it. */
            editFailed?: (file: string, revision: string, why: string) => void;
            /** Turn a drop-in off for good, before it loads: a start found its first version cut off (`recoverStages`). */
            turnOff?: (file: string) => void;
            /** The staged changes of a shared helper with the drop-ins that use it. Without it there are none. */
            groups?: GroupStore;
            /** The depth tracks' hooks (`loader-hooks.ts`). Without it, none run. */
            hooks?: LoaderHooks;
            /**
             * A direct save of a drop-in that is on waits for a card when this names its app (design §2.4 rule 7: a
             * wider power, or "Let Pi update this app" off): the version that runs stays. Undefined: it loads.
             */
            holdSave?: HoldSave;
            /**
             * The 1 rule for a drop-in's powers (design §2.4 rule 7, §3): a version that the owner did not approve and that
             * reaches further than the approved one is not published. Undefined: no check, as in beta 4.
             */
            powers?: Powers;
        } = {},
    ) {
        this.#registry = registry;
        this.#host = host;
        this.#builtIn = folders.builtIn;
        this.#choice = choice;
        this.#webs = options.webs ?? new ExtensionWebs();
        this.#recordHistory = options.recordHistory;
        this.#notify = options.notify ?? ((level, message) => host.notice(level, message));
        this.#loadLimitMs = options.loadLimitMs ?? LOAD_LIMIT_MS;
        this.#pipChanged = options.pipChanged ?? (() => {});
        this.#webs.clientChanged = () => this.#tellStatus();
        this.#webs.runsLatest = (file) => this.#runsLatest(file);
        this.#edits = options.edits;
        this.#editFailed = options.editFailed ?? (() => {});
        this.#turnOff = options.turnOff;
        this.#groups = options.groups;
        this.#hooks = options.hooks;
        this.#holdSave = options.holdSave;
        this.#powers = options.powers;

        if (options.holdSave !== undefined) {
            // A browser module's save waits for the same card (`extension-web.ts`).
            this.#webs.holdSave = (file) => {
                // A staged change that puts its files in place is no save: it asked already.
                if (this.#loading.has(file)) {
                    return undefined;
                }

                const app = options.holdSave!(file, "save");

                if (app !== undefined) {
                    this.#hold(file, app, "the version before still runs");
                }

                return app;
            };
        }

        if (options.powers !== undefined) {
            const powers = options.powers;

            this.#webs.gateBrowser = (file) => {
                if (this.#loading.has(file) || this.#module(file)?.directory !== this.#dropIn) {
                    return () => {};
                }

                const gate = powers.gate(file, {});

                if (gate.app !== undefined) {
                    this.#hold(file, gate.app, "the version before still runs");

                    return undefined;
                }

                const capture = gate.capture;

                // A browser save that went live within the approved powers: its files are the approved ones (Opus R5).
                return () => {
                    if (capture !== undefined && powers.same(file, capture)) {
                        powers.loaded(file, capture, undefined, false);

                        if (capture.files !== undefined) {
                            this.#ranFiles.set(file, new Map(capture.files));
                        }
                    }
                };
            };
        }

        this.#webs.loaderHooks = options.hooks;

        if (this.#edits) {
            // Undo of a held edit changes the choice without reloading any code.
            this.#edits.changed = () => this.#tellStatus();
        }

        if (folders.dropIn !== undefined) {
            // Windows can give us a short path such as C:\Users\RUNNER~1. Use the native name for imports and
            // watches so the link checks compare only what is below this root. Never resolve a helper here.
            try {
                this.#dropIn = realpathSync.native(folders.dropIn);
            } catch {
                // The folder may not exist yet. Keep its configured path, as for a folder missing at a later load.
                this.#dropIn = folders.dropIn;
            }

            this.#stopDocumentImports = documentImports(
                this.#dropIn,
                (message) => this.#notify("warning", message),
                (file, version, path, source) => {
                    const graph = this.#helpers.get(file);

                    // Imports after a reload or removal still belong to their original version, not to its successor.
                    if (graph?.version !== version || graph.stamps.has(path)) {
                        return;
                    }

                    graph.stamps.set(path, stampOf(path));
                    this.#digests
                        .get(file)
                        ?.set(
                            path,
                            source === undefined
                                ? digestOf(path)
                                : createHash("sha256").update(source).digest("hex"),
                        );

                    if (!this.#watchers.has(dirname(path))) {
                        this.#syncWatches();
                    }
                },
                undefined,
                options.powers !== undefined,
            );
        }
    }

    /**
     * What the built-in modules declare. Read again when a module comes or goes, as one that a change of the checkout
     * adds is listed at once; an edited declaration counts from the next start.
     */
    #declared(files: readonly string[]): PluginCatalog {
        const key = [...files].sort().join("\0");

        if (key !== this.#catalogKey) {
            this.#catalogKey = key;
            this.#catalog = new PluginCatalog(this.#builtIn, files);

            for (const [file, problem] of this.#catalog.problems) {
                this.#notify("error", `The declaration of ${file} does not hold: ${problem}`);
            }
        }

        return this.#catalog;
    }

    /** A module's title in the Extensions sheet: a built-in's own, or a drop-in's file name. */
    #titleOf({ file, source }: Module): string {
        return (
            (source === "built-in" ? this.#catalog.get(file)?.title : undefined) ??
            file.replace(/\.ts$/, "")
        );
    }

    /** Every module, built-in ones first in install order. A drop-in with a built-in's name is left out. */
    #modules(): Module[] {
        const present = moduleFiles(this.#builtIn);
        const builtIn = this.#declared(present).inOrder(present);
        const dropIns = this.#dropIn === undefined ? [] : moduleFiles(this.#dropIn).sort();

        return [
            ...builtIn.map((file) => {
                const edit = this.#edits?.running(file);

                return {
                    file,
                    directory: edit?.directory ?? this.#builtIn,
                    source: "built-in" as const,
                    ...(edit === undefined ? {} : { edit }),
                };
            }),
            ...dropIns
                .filter((file) => !builtIn.includes(file))
                .map((file) => ({ file, directory: this.#dropIn!, source: "drop-in" as const })),
        ];
    }

    #module(file: string): Module | undefined {
        return this.#modules().find((module) => module.file === file);
    }

    /** Tell the owner about drop-ins that have a built-in module's name, each once: they are never loaded. */
    #reportClashes(): void {
        if (this.#dropIn === undefined) {
            return;
        }

        const builtIn = moduleFiles(this.#builtIn);

        for (const file of moduleFiles(this.#dropIn)) {
            if (!builtIn.includes(file) || this.#clashes.has(file)) {
                continue;
            }

            this.#clashes.add(file);
            this.#notify(
                "warning",
                `The drop-in extension ${file} has the name of a built-in one and is not loaded. Rename it.`,
            );
        }
    }

    #isOn(module: Module): boolean {
        if (module.source === "drop-in" && this.#barred.has(module.file)) {
            return false;
        }

        return (
            REQUIRED.has(module.file) ||
            (this.#choice(module.file) ??
                (module.source === "built-in" && this.#catalog.startsOn(module.file, false)))
        );
    }

    /** Say how each module stands in the drop-in folder, once for a burst of changes (`dropin-status.ts`). */
    #tellStatus(): void {
        const folder = this.#dropIn;

        if (folder === undefined || this.#closed) {
            return;
        }

        clearTimeout(this.#statusTimer);
        this.#statusTimer = setTimeout(() => {
            const extensions: Record<string, DropInStatus> = {};
            const builtIns: Record<string, ReturnType<typeof builtInStatus>> = {};

            for (const module of this.#modules()) {
                const { file } = module;
                const enabled = this.#isOn(module);
                const running = this.#installed.has(file);
                const error = this.#errors.get(file);
                const status = statusOf({
                    enabled,
                    running,
                    error,
                    triedAt: this.#tried.get(file),
                    browser: this.#browserOf(file),
                });

                if (module.source === "drop-in") {
                    extensions[file] = status;
                } else if (!enabled || running || error !== undefined) {
                    // Omit a pending first load. Only #browserOf's current URL can speak for this revision.
                    builtIns[file] = builtInStatus(
                        status,
                        this.#edits?.info(file),
                        module.edit?.revision,
                    );
                }
            }

            writeStatus(folder, extensions, builtIns, this.#host.pocketVersion);
        }, 20);
        this.#statusTimer.unref();
    }

    /** The address of a module's browser module as it is now: another version has another one. */
    #clientUrl(file: string): string | undefined {
        const name = file.replace(/\.ts$/, "");

        return this.#webs.clients({ role: "owner" }).find((each) => each.module === name)?.url;
    }

    /** How the present version of a drop-in's browser module did in the owner's tabs; undefined until one says. */
    browserStatus(file: string): DropInStatus["browser"] {
        return statusOf({ enabled: true, running: true, browser: this.#browserOf(file) }).browser;
    }

    /** What tabs said of a drop-in's browser module, if that is still the version there is. */
    #browserOf(file: string) {
        const said = this.#browser.get(file);

        return said !== undefined && said.url === this.#clientUrl(file) ? said : undefined;
    }

    /**
     * One of the owner's tabs says how a drop-in's browser module did there. False when that is not the version there is
     * now, or not a drop-in that runs: then it changes nothing. A tab that failed before with this version, and loads it
     * now, takes the failures back (`recovered`).
     */
    browserSays(file: string, body: Record<string, unknown>): boolean {
        const report = browserReport(body);
        const module = this.#module(file);

        if (
            module === undefined ||
            (module.source !== "drop-in" && module.edit === undefined) ||
            !this.#installed.has(file) ||
            report.url !== this.#clientUrl(file)
        ) {
            return false;
        }

        const said = this.#browserOf(file);
        const at = Date.now();

        if ("loaded" in report) {
            this.#edits?.loaded(file);

            if (said === undefined || report.recovered) {
                this.#browser.set(file, { url: report.url, failures: [], at });
                this.#tellStatus();
            }

            return true;
        }

        const { failure, place } = report;

        // A client that cannot run it says nothing about the web app: never a failure, and never the first load.
        if (failure.problem === "unsupported") {
            return true;
        }

        const failures = said?.failures ?? [];
        // Only a file that the module serves: its place in the drop-in folder is then no news to whoever reads that.
        const found =
            place && this.#webs.file(basename(file, ".ts"), place.path, { role: "owner" });

        if (found) {
            const path = relative(realpathSync(module.directory), found.file);

            failure.at = `${path.split(sep).join("/")}:${place!.line}`;
        }

        const same = (each: BrowserFailure) => JSON.stringify(each) === JSON.stringify(failure);

        if (failures.length < MAX_FAILURES && !failures.some(same)) {
            this.#browser.set(file, { url: report.url, failures: [...failures, failure], at });
            this.#tellStatus();
        }

        // It never started in a tab: both of its parts go. A view that throws later has the app's own guard.
        if (module.edit && STARTS.has(failure.problem) && this.#edits?.choice(file)?.trial) {
            this.#editFailed(
                file,
                module.edit.revision,
                `Its browser part failed in the owner's tab${failure.at ? ` at ${failure.at}` : ""}: ${failure.message}`,
            );
        }

        return true;
    }

    enabled(file: string): boolean {
        const module = this.#module(file);

        return module !== undefined && this.#isOn(module);
    }

    files(): string[] {
        return this.#modules().map((module) => module.file);
    }

    /** Load every module that is on. A module that fails to load at startup is reported and skipped. */
    async loadAll(): Promise<void> {
        this.#reportClashes();

        // First of all: a crash can have left some of a staged version's files in place.
        const off = (file: string) => {
            this.#barred.add(file);

            if (this.#turnOff !== undefined) {
                this.#turnOff(file);
                this.#barred.delete(file);
            }
        };

        for (const message of this.#dropIn === undefined ? [] : recoverStages(this.#dropIn, off)) {
            this.#notify("warning", message);
        }

        // The same for several that changed as one. Those that could not go back all together stay off, until a start can.
        if (this.#dropIn !== undefined && this.#groups !== undefined) {
            let found: ReturnType<GroupStore["recoverGroups"]>;

            try {
                found = this.#groups.recoverGroups(this.#dropIn);
            } catch (error) {
                // Nobody knows which files belong together: none of them runs.
                found = {
                    messages: [
                        `The staged changes of shared helpers could not be checked, so no drop-in runs until a restart can: ${describe(error)}`,
                    ],
                    blocked: moduleFiles(this.#dropIn),
                };
            }

            for (const file of found.blocked) {
                this.#barred.add(file);
            }

            for (const message of found.messages) {
                this.#notify("warning", message);
            }
        }

        // One limit for them all: modules that hang cannot each hold up the start by the whole of it.
        const spent = Date.now() + this.#loadLimitMs;

        for (const module of this.#modules()) {
            // The server stopping during its start: the modules not loaded yet stay so.
            if (this.#closed) {
                return;
            }

            if (!this.#isOn(module)) {
                continue;
            }

            // A member of an app whose files are not the ones the owner approved does not load: it waits for a card.
            const held =
                module.directory === this.#dropIn
                    ? this.#holdSave?.(module.file, "start")
                    : undefined;

            if (held !== undefined) {
                this.#hold(module.file, held, "no version of it runs");
                continue;
            }

            try {
                await this.#load(
                    module.file,
                    false,
                    Math.max(spent, Date.now() + this.#loadLimitMs / 15),
                    undefined,
                    { start: true },
                );
            } catch (error) {
                if (error instanceof Overtaken) {
                    continue;
                }

                try {
                    if (await this.#installedInstead(module, error)) {
                        continue;
                    }
                } catch (failure) {
                    if (failure instanceof Overtaken) {
                        continue;
                    }

                    error = failure;
                }

                this.#errors.set(module.file, describe(error));
                this.#notify(
                    "error",
                    `Extension ${module.file} failed to load: ${describe(error)}`,
                );
            }
        }

        this.#tellStatus();
    }

    /**
     * Install a module that was turned on, or uninstall one that was turned off (after `choice` already says so).
     * Throws when a module that was turned on fails to load; it stays on, and the error shows in `list()`.
     */
    async apply(file: string): Promise<void> {
        if (!this.files().includes(file)) {
            throw new Error(`There is no extension module ${file}`);
        }

        if (this.enabled(file)) {
            // The owner turned it on with these files: they are the approved ones (`Powers.gate`).
            const loaded = await this.#reload(file, { approved: true });

            // A newer save overtook the files that the owner turned on: nothing of them went live (Neon round 3).
            if (loaded === undefined && this.enabled(file)) {
                throw new HttpError(
                    409,
                    `${file} changed on disk while it turned on, so nothing went live. Its new files are a new save, with a check of their own.`,
                );
            }

            this.#held.delete(file);

            return;
        }

        this.#uninstall(file);
    }

    #uninstall(file: string): void {
        // A load still running for it installs nothing.
        this.#generation(file);
        this.#ranFiles.delete(file);
        this.#ranHelpers.delete(file);
        this.#sources.delete(file);
        this.#helpers.delete(file);
        this.#syncWatches();

        for (const extension of this.#installed.get(file) ?? []) {
            try {
                this.#registry.uninstall(extension);
            } catch (error) {
                // A listener that threw: the registry changed all the same. What the module added to the app goes too.
                this.#notify(
                    "warning",
                    `Uninstalling the extension ${extension.name} reported: ${describe(error)}`,
                );
            }
        }

        this.#webs.remove(file);
        this.#installed.delete(file);
        this.#errors.delete(file);
        this.#stamps.delete(file);
        this.#running.delete(file);
        this.#digests.delete(file);
        this.#tried.delete(file);
        this.#browser.delete(file);
        this.#tellStatus();

        if (this.#pip.delete(file)) {
            this.#pipChanged();
        }
    }

    /**
     * Import a module again and install what it builds. When a newer load (or turning the module off) overtakes this
     * one, it installs nothing and answers what is installed: the newer one reports for itself. A drop-in whose files
     * wait for the owner's card (`holdSave`) does not load: it throws `HeldSave`. `card`: the digest of the files that
     * the owner's card showed, which load.
     */
    async reload(file: string, card?: string, shown?: readonly string[]): Promise<Extension[]> {
        const module = this.#module(file);

        if (module?.source === "drop-in" && module.directory === this.#dropIn) {
            const app = this.#holdSave?.(file, "save", card);

            if (app !== undefined) {
                this.#hold(
                    file,
                    app,
                    this.#running.has(file)
                        ? "the version before still runs"
                        : "no version of it runs",
                );

                throw new HeldSave(file, app);
            }
        }

        const loaded = await this.#reload(
            file,
            card === undefined ? {} : { approved: true, card, ...(shown && { shown }) },
        );

        // A card's files that a newer save overtook did not go live: no answer may say that they did (Opus round 3).
        if (loaded === undefined && card !== undefined) {
            throw new HttpError(
                409,
                `${file} changed on disk before the files that the card showed went live, so nothing went live: the version before still runs. Ask again: the next card shows the new files.`,
            );
        }

        return loaded ?? this.#installed.get(file) ?? [];
    }

    /**
     * `reload`, answering nothing when a newer load overtook this one. `ask.approved`: the owner approved these files (a
     * card, or turning it on), so they may reach further than the version before.
     */
    async #reload(file: string, ask: LoadAsk = {}): Promise<Extension[] | undefined> {
        const module = this.#module(file);

        try {
            return await this.#load(file, true, undefined, undefined, ask);
        } catch (failure) {
            let error = failure;

            try {
                // Turned on, and its edit does not load: a version that runs already stays.
                if (
                    module &&
                    !this.#installed.has(file) &&
                    !(error instanceof Overtaken) &&
                    (await this.#installedInstead(module, error))
                ) {
                    return this.#installed.get(file);
                }
            } catch (second) {
                error = second;
            }

            if (error instanceof Overtaken) {
                return undefined;
            }

            this.#errors.set(file, describe(error));

            throw error;
        } finally {
            this.#tellStatus();
        }
    }

    /** The edit of a module does not load: hold it, and load the installed version. False when there is no edit. */
    async #installedInstead(module: Module, error: unknown): Promise<boolean> {
        if (module.edit === undefined || this.#edits === undefined) {
            return false;
        }

        this.#edits.hold(module.file, describe(error));
        this.#notify(
            "warning",
            `Your edit of ${this.#titleOf(module)} did not load, so the installed version runs: ${describe(error)}`,
        );
        await this.#load(module.file, true);

        return true;
    }

    /**
     * Run a version of the owner's edit of a built-in module, or the installed one again (`edit` undefined). The routes,
     * tools, and browser part change in one step. When it does not load, what ran before still runs, and is still chosen.
     * `expected` is what must run now: a change in the meantime makes it a conflict.
     */
    edit(
        file: string,
        edit: ModuleEdit | undefined,
        options: {
            expected: string | undefined;
            /** What it may reach. Not for a version that ran before: the owner allowed that. */
            allowed?: ModuleReach;
            choose: () => () => void;
        },
    ): Promise<void> {
        const run = async () => {
            const module = this.#module(file);

            if (module?.source !== "built-in" || editRefusal(file) !== undefined) {
                throw new Error(editRefusal(file) ?? `${file} is not a built-in module`);
            }

            if (!this.#isOn(module)) {
                throw new HttpError(409, `${this.#titleOf(module)} is off`);
            }

            if (module.edit?.revision !== options.expected) {
                throw new HttpError(409, `${this.#titleOf(module)} changed meanwhile`);
            }

            try {
                await this.#load(file, true, undefined, {
                    module: {
                        file,
                        source: "built-in",
                        directory: edit?.directory ?? this.#builtIn,
                        ...(edit === undefined ? {} : { edit }),
                    },
                    allowed: options.allowed,
                    choose: options.choose,
                });
                this.#browser.delete(file);
            } catch (failure) {
                // What runs did not change.
                throw failure instanceof Overtaken
                    ? new HttpError(409, `${this.#titleOf(module)} changed meanwhile`)
                    : failure;
            } finally {
                this.#edits?.tell();
                this.#tellStatus();
            }
        };

        const next = (this.#swaps.get(file) ?? Promise.resolve()).then(run, run);

        this.#swaps.set(file, next);

        return next;
    }

    /**
     * Put the staged version of a drop-in that is on live (`staged-dropins.ts`), or take the last one back (`undo`): its
     * server's part, its browser module, and its files on disk, in one step with no wait in it. Until then the version
     * that runs stays whole, for each tab. It throws when the new one does not load, `attempt` refuses it, or anything
     * changed meanwhile, and then nothing is different. What its code did by itself as it loaded is not taken back.
     *
     * `attempt` tries its browser module, and `still` throws when whoever asked may not have it any more.
     *
     * `first`: a drop-in that is new or off goes on with the version that the owner allowed, given as it was read then.
     * It is off until that same step, and stays off, with its files as they were, when anything refuses it.
     */
    applyStaged(
        file: string,
        options: {
            undo?: boolean;
            /** The approved version in memory, rather than an editable draft. */
            release?: Staged;
            /** Check a release's actual service registration before trying its browser module. */
            checkService?: (part: WebPart) => void;
            attempt?: (client: StagedClient) => Promise<void>;
            still: () => void;
            first?: {
                change: Staged;
                /** Turn it on for good, now. Returns how to take that back. */
                turnOn: () => () => void;
            };
            /** 1 member of an app change: the app's notice says it, not 1 for each member. */
            quiet?: boolean;
            /**
             * The owner's card covers this version, so it may reach further than the approved one. Default: true for an
             * Undo (it goes back to bytes the owner approved) and for a first version (its card turned it on).
             */
            approved?: boolean;
            /** What the owner's card named of what it reaches further: only that is approved. */
            shown?: readonly string[];
        },
    ): Promise<readonly string[]> {
        const { first } = options;

        const run = async () => {
            const module = first === undefined ? this.#module(file) : this.#idle(file);

            if (this.#dropIn === undefined || module?.source !== "drop-in") {
                throw new HttpError(409, `${file} is not a drop-in extension`);
            }

            const directory = this.#dropIn;
            const change =
                first?.change ??
                options.release ??
                (options.undo ? readUndo : readStage)(directory, file);

            // An Undo takes back the very change that was checked, with its store snapshot: not one that a change
            // queued before it left in its place.
            if (options.undo && options.release !== undefined && first === undefined) {
                checkStage(directory, change);
            }

            // The version that runs is the one that comes back when this one fails: it must be the one on disk.
            const settled = (generation?: number) => {
                if (first !== undefined) {
                    this.#idle(file, generation);
                    checkLive(directory, change);

                    return;
                }

                const running = this.#ran(file, generation);

                checkLive(directory, change);
                this.#runsFrom(directory, file, running, change.base, change.sharedDigests, true);
            };

            options.still();
            settled();

            const generation = this.#generation(file);
            let put: ReturnType<typeof putLive> | undefined;
            let written = false;
            const stage = { directory, file, module: file.replace(/\.ts$/, ""), change };
            let rollback: (() => Promise<void>) | undefined;

            const swap: Swap = {
                module,
                allowed: undefined,
                // An Undo goes back to the approved files that ran before (`#runsFrom` with `own`), and is checked against
                // the approved baseline like every other load: what reaches further asks with a card.
                approved: options.approved ?? first !== undefined,
                undo: options.undo === true,
                ...(options.shown === undefined ? {} : { shown: options.shown }),
                choose: () => {
                    options.still();
                    settled(generation);
                    checkStage(directory, change);
                    written = true;
                    put = putLive(directory, change, this.#hooks?.extraDigests(stage));
                    // The approved files are the staged ones: read once they are in place, and only if they still are.
                    swap.capture = this.#powers?.captureStaged(file, change.files);

                    const { takeBack } = put;

                    if (first === undefined) {
                        return takeBack;
                    }

                    let turnOff: () => void;

                    try {
                        turnOff = first.turnOn();
                    } catch (error) {
                        takeBack();

                        throw error;
                    }

                    return () => {
                        // Off first: while this fails, `applying/` stays, and the next start does both.
                        turnOff();
                        takeBack();
                    };
                },
                staged: {
                    change,
                    ready: async (part, tools) => {
                        options.checkService?.(part);

                        const client = this.#client(
                            module,
                            part,
                            change,
                            tools,
                            first === undefined,
                        );

                        if (client !== undefined && options.attempt !== undefined) {
                            await options.attempt(client);
                        }

                        // Stored data after the trial, as a group does: an owned store migrates (or an Undo puts its
                        // snapshot back) only for a version that passed it, and the version before waits from then on.
                        if (this.#hooks !== undefined) {
                            rollback = await this.#hooks.beforeStageActivate(stage);
                        }
                    },
                },
            };

            this.#loading.set(file, generation);

            try {
                await this.#build(module, generation, true, Date.now() + this.#loadLimitMs, swap);
            } catch (failure) {
                if (rollback !== undefined) {
                    await rollback();
                }

                if (written && first === undefined && this.#isLatest(file, generation)) {
                    // Files that were put back have other times: they are still the ones that run.
                    this.#loading.delete(file);
                    this.reapply(file);
                }

                throw failure instanceof Overtaken
                    ? new HttpError(409, `${file} changed meanwhile, so nothing was applied`)
                    : failure;
            } finally {
                swap.staged?.stop?.();

                if (this.#loading.get(file) === generation) {
                    this.#loading.delete(file);
                }

                this.#webs.look(file);

                this.#syncWatches();
                this.#tellStatus();
            }

            try {
                put!.done();
            } catch (error) {
                this.#notify(
                    "warning",
                    `The staged version of ${file} runs, but its folder could not be put in order: ${describe(error)}. A restart can bring the files from before back${first === undefined ? "" : ", and turn it off"}.`,
                );
            }

            if (this.#hooks !== undefined) {
                await this.#hooks.afterStagePublish(stage);
            }

            if (options.quiet !== true) {
                this.#notify("info", `Applied the staged version of ${file}.`);
            }

            return change.changes;
        };

        const next = (this.#swaps.get(file) ?? Promise.resolve()).then(run, run);

        this.#swaps.set(file, next);

        return next;
    }

    /** The browser module of a staged version, for the tab that tries it. `runs`: another version of it is live. */
    #client(
        module: Module,
        part: WebPart,
        change: Staged,
        tools: string[],
        runs: boolean,
    ): StagedClient | undefined {
        const url = this.#webs.staged(part);

        return url === undefined
            ? undefined
            : {
                  url,
                  replaces: runs ? this.#clientUrl(module.file) : undefined,
                  browserCode: () =>
                      [...change.files]
                          .filter(([path]) => /\.[cm]?js$/.test(path))
                          .map(([, bytes]) => bytes.toString("utf8"))
                          .join("\n"),
                  title: this.#titleOf(module),
                  tools,
                  preferences: part.preferences !== undefined,
              };
    }

    /** What a drop-in that is on runs. Throws when that is not known, or not all there is of it. */
    #ran(file: string, own?: number): RunningSources {
        const running = this.#settled(file, own);

        if (running === undefined) {
            throw new HttpError(
                409,
                `${file} is off, did not load, or loads right now. Only a drop-in that runs as it is on disk can change this way.`,
            );
        }

        return running;
    }

    /** A drop-in's files on disk wait for the owner's card: said once, with the app and the file. */
    #hold(file: string, app: string, runs: string): void {
        if (this.#held.has(file)) {
            return;
        }

        this.#held.add(file);
        this.#notify(
            "warning",
            `${file} changed on disk, and ${runs}: the app ${app} asks before this change (a wider power always asks). Ask Pi to apply it: the card shows the change.`,
        );
    }

    /**
     * A held save that the owner's card approved, as a staged change (`stageSaved`): its files go to the staged folder,
     * and those of the version that runs go back in place, so the normal staged apply tries it and keeps an Undo.
     * Undefined when no version of it runs: then nothing can go back, and the save loads as it is.
     */
    /**
     * The approved files of the version that runs: its own files and the shared helpers that it imports, as they were
     * when it went live. What the host's rollback of a held save puts back. Undefined when they are not known.
     */
    ranOf(
        file: string,
    ): { files: ReadonlyMap<string, Buffer>; helpers: ReadonlyMap<string, Buffer> } | undefined {
        const files = this.#ranFiles.get(file);
        const helpers = this.#ranHelpers.get(file);

        return files === undefined || helpers === undefined || !this.#running.has(file)
            ? undefined
            : { files: new Map(files), helpers: new Map(helpers) };
    }

    stageSaved(file: string): Staged | undefined {
        const running = this.#ranFiles.get(file);
        const module = this.#module(file);

        if (
            running === undefined ||
            this.#dropIn === undefined ||
            module?.directory !== this.#dropIn ||
            !this.#running.has(file) ||
            this.#loading.has(file)
        ) {
            return undefined;
        }

        // Only its own files changed: a changed shared helper is no version that can go back (Opus R3). Then the saved
        // files load as they are, with no Undo.
        const sources = this.#running.get(file)!;
        const helperMoved = [...sources.digests].some(
            ([path, digest]) => path !== sources.path && digestOf(path) !== digest,
        );
        let own: Map<string, Buffer>;

        try {
            own = readOwn(this.#dropIn, file);
        } catch {
            return undefined;
        }

        const same =
            JSON.stringify(Object.entries(digestsOf(own)).sort()) ===
            JSON.stringify(Object.entries(digestsOf(running)).sort());

        if (helperMoved || same) {
            return undefined;
        }

        let change: Staged;

        try {
            change = stageSaved(this.#dropIn, file, running);
        } catch {
            return undefined;
        }

        // The files in place are the ones that run: the watch's event for them loads nothing.
        this.#stamps.set(file, stampOf(join(this.#dropIn, file)));
        this.#held.delete(file);

        return change;
    }

    /**
     * Take out a version that a held save loaded, when the app change that loaded it goes back: nothing of it runs, it
     * stays on, and its files stay on disk and wait for a card (`held`).
     */
    unload(file: string): void {
        this.#uninstall(file);
        this.#held.add(file);
        this.#tellStatus();
    }

    /**
     * Whether a direct save of this drop-in waits for the owner's card: its files on disk are not the ones that run,
     * also when no watch saw the save yet. Over once the version on disk runs, or the files are put back.
     */
    held(file: string): boolean {
        const module = this.#module(file);

        if (
            module?.source !== "drop-in" ||
            module.directory !== this.#dropIn ||
            !this.#isOn(module) ||
            this.#loading.has(file)
        ) {
            return this.#held.has(file);
        }

        const app = this.#holdSave?.(file, "save");

        // Its files are the approved ones (put back, or approved since), or Pi may update them: over.
        if (app === undefined) {
            this.#held.delete(file);

            return false;
        }

        this.#hold(
            file,
            app,
            this.#running.has(file) ? "the version before still runs" : "no version of it runs",
        );

        return true;
    }

    /** Pin a switch even when no version runs: a failed load, reload or uninstall changes this number. */
    loadGeneration(file: string): number | undefined {
        return this.#generations.get(file);
    }

    /** The installed revision stays the same during a private trial, but not across a reload or off/on. */
    runningVersion(file: string): string | undefined {
        return this.#running.get(file)?.graph?.version;
    }

    /** Do not import a peer to inspect it. Pin the running version as well as its files. */
    checkPeer(file: string, digests: Readonly<Record<string, string>>, local = false): string {
        const running = this.#ran(file);

        this.#runsFrom(this.#dropIn!, file, running, digests, {});

        if (
            !running.graph ||
            (local &&
                (!running.contract ||
                    running.contract !== digests[file.replace(/\.ts$/, ".contract.json")]))
        ) {
            throw new HttpError(409, `Reload ${file} with the current contract.`);
        }

        return running.graph.version;
    }

    /** Throw when a drop-in does not run exactly these files, own and shared, by path in the folder. */
    #runsFrom(
        directory: string,
        file: string,
        running: RunningSources,
        base: Readonly<Record<string, string>>,
        shared: Readonly<Record<string, string>>,
        /**
         * Every own file, the manifest too, must be the approved one that runs (`#ranFiles`): what a change keeps for
         * its Undo and its rollback is the approved version, never a held save on disk.
         */
        own = false,
    ): void {
        const ran = own ? this.#ranFiles.get(file) : undefined;

        if (ran !== undefined) {
            const approved = digestsOf(ran);
            const paths = new Set([...Object.keys(approved), ...Object.keys(base)]);

            if ([...paths].some((path) => approved[path] !== base[path])) {
                throw new HttpError(
                    409,
                    `The files of ${file} on disk are a held save, not the approved version that runs. Apply the held save with its card (change apply with this file, and no draft), or put the approved files back.`,
                );
            }
        }

        const same = [running.path, ...(running.graph?.stamps.keys() ?? [])].every((path) => {
            const digest = running.digests.get(path);
            const name = relative(directory, path).split(sep).join("/");

            // The bytes of a late import with no digest cannot be proved by looking at today's disk.
            return digest !== undefined && digest === (base[name] ?? shared[name]);
        });

        if (!same || !this.#webs.runs(file, base)) {
            throw new HttpError(
                409,
                `The files of ${file} on disk are not the ones that run. Wait for the last save to go live, or mend it in place.`,
            );
        }
    }

    // ─── A shared helper with the drop-ins that use it ───────────────────────

    /** Whether this server can change several drop-ins as one: without a journal or a registry for it, it never tries. */
    get groups(): boolean {
        return (
            this.#groups !== undefined && this.#dropIn !== undefined && canPrepare(this.#registry)
        );
    }

    #groupStore(): { directory: string; store: GroupStore } {
        if (!this.groups) {
            throw new HttpError(409, "This Pi Pocket cannot change a shared helper as one.");
        }

        return { directory: this.#dropIn!, store: this.#groups! };
    }

    /** Resolve public arguments once. The key is never itself accepted as a helper name. */
    groupKey(target: GroupTarget): string {
        const { store } = this.#groupStore();

        if (typeof target === "string") {
            if (!sharedHelper(target)) {
                throw new HttpError(409, "Give a shared root helper: this file is not one.");
            }

            return target;
        }

        if (
            target?.schema !== "group-2" ||
            !Array.isArray(target.members) ||
            !Array.isArray(target.helpers) ||
            Object.keys(target).some((key) => !["schema", "members", "helpers"].includes(key))
        ) {
            throw new HttpError(
                409,
                "Give schema group-2 and both exact sorted lists: members and helpers.",
            );
        }

        return store.groupKey(target.members, target.helpers);
    }

    /** Scan once per graph, not once per helper. An outside consumer never joins by implication. */
    #consumers(
        helpers: readonly string[],
        expected?: GroupSpec,
        own?: ReadonlyMap<string, number>,
    ): string[] {
        const { directory } = this.#groupStore();
        const members = expected?.members;
        const found: string[] = [];
        const builtIns = new Set(
            readdirSync(this.#builtIn).map((name) => name.normalize("NFC").toLowerCase()),
        );
        const conflict = [...(members ?? []), ...helpers].find((name) =>
            builtIns.has(name.normalize("NFC").toLowerCase()),
        );

        if (conflict) {
            throw new GroupRefusal(conflict, "validate", "built-in-name");
        }

        const active = this.#modules().filter(
            (module) => module.source === "drop-in" && this.#isOn(module),
        );

        if (
            [...this.#running].some(
                ([file, running]) =>
                    running.directory === directory &&
                    !active.some((module) => module.file === file),
            )
        ) {
            throw new GroupRefusal(undefined, "reach", "unsettled-root");
        }

        for (const { file } of active) {
            const running = this.#ran(file, own?.get(file));
            const paths = [running.path, ...(running.graph?.stamps.keys() ?? [])];

            if (
                paths.some(
                    (path) =>
                        running.digests.get(path) === undefined ||
                        running.digests.get(path) !== digestOf(path),
                )
            ) {
                throw new HttpError(
                    409,
                    `The files of ${file} on disk are not the ones that run. Wait for the last save to go live, or mend it first.`,
                );
            }

            if (this.#timers.has(timerKey(file, directory))) {
                throw new GroupRefusal(
                    members?.includes(file) ? file : undefined,
                    "reach",
                    "pending-reload",
                );
            }

            const loaded = paths.map((path) => relative(directory, path).split(sep).join("/"));
            const named = reaches(file, [file], liveSource(directory, file));

            if (loaded.some((path) => !named.has(path))) {
                throw new GroupRefusal(
                    members?.includes(file) ? file : undefined,
                    "reach",
                    "unexpected-live-import",
                );
            }

            for (const path of named) {
                if (!loaded.includes(path)) {
                    throw new HttpError(
                        409,
                        `${file} names ${path}, and did not import it during setup. Make that import part of its setup first, or take it out.`,
                    );
                }
            }

            const helper = helpers.find((path) => named.has(path));

            if (helper !== undefined) {
                if (members && !members.includes(file)) {
                    if (expected?.helpers) {
                        throw new GroupRefusal(helper, "reach", "omitted-enabled-consumer");
                    }

                    throw new HttpError(
                        409,
                        `${file} uses ${helper} too, and is not in this change. Begin again.`,
                    );
                }

                found.push(file);
            }
        }

        if (!members && found.some((file) => builtIns.has(file.toLowerCase()))) {
            throw new GroupRefusal(undefined, "validate", "built-in-name");
        }

        return found.sort();
    }

    consumers(helper: string): string[] {
        return this.#consumers([helper]);
    }

    /** Copy only approved, settled roots. The proposed graph is checked after editing, before the card. */
    beginGroup(target: GroupTarget): GroupSpec & { folder: string; files: string[] } {
        const { directory, store } = this.#groupStore();
        const helper = this.groupKey(target);
        let spec: GroupSpec;

        if (typeof target === "string") {
            if (!existsSync(join(directory, helper))) {
                throw new HttpError(
                    409,
                    `There is no shared helper ${helper} in the drop-in folder.`,
                );
            }

            const members = this.consumers(helper);

            if (members.length < 2) {
                throw new HttpError(
                    409,
                    members.length === 0
                        ? `No drop-in that is on uses ${helper}.`
                        : `Only ${members[0]} uses ${helper}. Give schema group-2, members and helpers instead of file.`,
                );
            }

            spec = { helper, members };
        } else {
            spec = { helper, members: target.members, helpers: target.helpers };
            this.#consumers(target.helpers, spec);
        }

        const { sharedDigests } = stageHelpers(directory, new Map());

        for (const file of spec.members) {
            this.#runsFrom(
                directory,
                file,
                this.#ran(file),
                digestsOf(readOwn(directory, file)),
                sharedDigests,
                true,
            );
        }

        return { ...spec, ...store.beginGroup(directory, spec) };
    }

    groupConsent(group: StagedGroup, binding: string): string {
        return consentTo(
            group,
            binding,
            group.members.map((file) => this.#generations.get(file) ?? 0),
        );
    }

    /** Check both sides before requesting approval, on the tap and again before any candidate executes. */
    readGroup(helper: string, undo = false): StagedGroup {
        const { directory, store } = this.#groupStore();
        const group = store.readGroup(directory, store.groupSpec(directory, helper, undo), undo);

        this.#checkGroup(directory, group);

        return group;
    }

    #checkGroup(directory: string, group: StagedGroup, own?: ReadonlyMap<string, number>): void {
        const { helper, members, stages, baseShared, undo } = group;
        const helpers = group.helpers ?? [helper];
        const after = stages[0]?.sharedDigests;
        const same = (one: unknown, two: unknown) => JSON.stringify(one) === JSON.stringify(two);

        if (
            group.schema !== "group-2" ||
            !group.id ||
            undo !== Boolean(group.reverses) ||
            !after ||
            (group.helpers === undefined
                ? !sharedHelper(helper) || members.length < 2
                : this.groupKey({ schema: "group-2", members, helpers }) !== helper) ||
            !same(
                stages.map((stage) => stage.file),
                members,
            ) ||
            !same(differences(baseShared, after), helpers) ||
            stages.some(
                (stage) =>
                    stage.first ||
                    stage.undo !== undo ||
                    differences(after, stage.sharedDigests).length,
            )
        ) {
            throw new GroupRefusal(undefined, "validate", "inconsistent-group");
        }

        const operations = helperOperations(group);
        const removes = operations.some((each) => each.operation === "remove-created");

        if (
            (removes && !undo) ||
            operations.some((each) => each.operation === "create" && undo) ||
            (group.helpers === undefined && operations.some((each) => each.operation !== "edit"))
        ) {
            throw new GroupRefusal(undefined, "validate", "invalid-helper-operation");
        }

        this.#consumers(helpers, group, own);

        const named = new Set<string>();

        for (const stage of stages) {
            const { file, base } = stage;
            const running = this.#ran(file, own?.get(file));

            this.#runsFrom(directory, file, running, base, baseShared, true);

            if (removes && running.group !== group.reverses) {
                throw new GroupRefusal(
                    file,
                    "undo",
                    "created-helper-needs-original-live-generation",
                );
            }

            for (const path of this.#proposedImports(stage)) {
                named.add(path);
            }
        }

        for (const { file, operation } of operations) {
            if (operation === "create" && !named.has(file)) {
                throw new GroupRefusal(file, "static-walk", "unreachable-new-helper");
            }
        }
    }

    #proposedImports({ file, files, shared }: Staged): ReadonlySet<string> {
        try {
            return reaches(file, [file], (path) =>
                (files.get(path) ?? shared.get(path))?.toString("utf8"),
            );
        } catch {
            throw new GroupRefusal(file, "static-walk", "unverified-import");
        }
    }

    /**
     * Install the entire approved set of drop-ins and helpers, or none of it. All of them load and are
     * tried first (`attempt`, with the browser modules by file). Then their files, extensions, routes and browser modules
     * change in one step with no wait in it, and nothing of a module runs between two of them. Until then each version
     * that runs stays whole. What their code did by itself as it loaded is not taken back.
     *
     * `consent` is what the owner allowed (`consentTo`). `reverse` is a change that just went live: it goes back without a
     * new yes, once, and only while its own loads are the ones that run. `still` throws when whoever asked may not have it any more.
     */
    applyGroup(
        helper: string,
        options: {
            consent: string;
            binding: string;
            undo?: boolean;
            reverse?: StagedGroup;
            attempt?: (clients: ReadonlyMap<string, StagedClient>) => Promise<void>;
            still: () => void;
        },
    ): Promise<StagedGroup> {
        const { directory, store } = this.#groupStore();
        const { members } = store.groupSpec(directory, helper, options.undo);

        const run = async () => {
            const group = this.readGroup(helper, options.undo);

            if (
                this.groupConsent(group, options.binding) !== options.consent ||
                String(group.members) !== String(members)
            ) {
                throw new HttpError(409, `The staged change of ${helper} changed meanwhile.`);
            }

            options.still();

            if (options.reverse !== undefined) {
                const last = this.#reversible.get(options.reverse);

                this.#reversible.delete(options.reverse);

                if (
                    !last ||
                    !reverses(group, options.reverse) ||
                    [...last].some(([file, load]) => !this.#isLatest(file, load))
                ) {
                    throw new GroupRefusal(undefined, "rollback", "no-longer-current");
                }
            }

            const names = new Set(members);
            const own = new Map(members.map((file) => [file, this.#generation(file)]));
            const deadline = Date.now() + this.#loadLimitMs;
            const swaps: Swap[] = [];
            const held: Held[] = [];
            const clients = new Map<string, StagedClient>();
            const releases: (() => void)[] = [];
            let put: ReturnType<GroupStore["putGroup"]> | undefined;
            let registry: NextRegistry | undefined;
            let tell: ReturnType<ExtensionWebs["place"]> | undefined;
            let written = false;
            let live = false;
            let phase: GroupPhase = "server-load";
            let member: string | undefined;
            // Each member as the depth hooks see it, and how to take back what they did before it went live.
            const stages = group.stages.map((change) => ({
                directory,
                file: change.file,
                module: change.file.replace(/\.ts$/, ""),
                change,
            }));
            const rollbacks: (() => Promise<void>)[] = [];

            for (const [file, generation] of own) {
                this.#loading.set(file, generation);
            }

            const latest = () => own.forEach((each, file) => this.#stillLatest(file, each));

            const allowed = () => {
                options.still();
                latest();
            };

            try {
                // Every server's part, before a tab is asked for anything.
                for (const change of group.stages) {
                    const { file } = change;
                    const module: Module = { file, directory, source: "drop-in" };
                    const swap: Swap = {
                        module,
                        allowed: undefined,
                        choose: () => {
                            throw new Error("a member of a group does not install by itself");
                        },
                        staged: {
                            change,
                            ready: async (part, tools) => {
                                const client = this.#client(module, part, change, tools, true);

                                if (client !== undefined) {
                                    clients.set(file, client);
                                }
                            },
                        },
                        group: {
                            members: names,
                            explicit: group.helpers !== undefined,
                            hold: (each) => held.push(each),
                        },
                    };

                    member = file;
                    allowed();
                    swaps.push(swap);
                    await this.#build(module, own.get(file)!, true, deadline, swap);
                }

                phase = "reach";

                for (const each of held) {
                    member = each.module.file;
                    this.#checkImports(each);

                    // What ran a moment ago reaches no further than the owner allowed before.
                    if (options.reverse === undefined) {
                        this.#checkReach(each);
                    }
                }

                for (const path of group.helpers ?? [helper]) {
                    if (!group.undo && !held.some(({ used }) => used.has(path))) {
                        throw new GroupRefusal(path, "reach", "unused-helper");
                    }
                }

                member = undefined;
                phase = "browser-prepare";
                allowed();

                if (clients.size > 0) {
                    await options.attempt?.(clients);
                    latest();
                }

                phase = "records";

                // Stored data first: an owned store migrates (or an Undo puts its snapshot back) before anything goes live.
                if (this.#hooks !== undefined) {
                    for (const stage of stages) {
                        member = stage.file;

                        const rollback = await this.#hooks.beforeStageActivate(stage);

                        if (rollback !== undefined) {
                            rollbacks.push(rollback);
                        }

                        latest();
                    }

                    member = undefined;
                }

                // Every place in the queues at once, so that 2 groups never wait for each other.
                if (this.#recordHistory !== undefined) {
                    const turns = held.map(({ part }) => this.#webs.stores.reserve(part.module));

                    releases.push(...turns.map(({ release }) => release));

                    await this.#within(
                        Promise.all(turns.map(({ ready }) => ready)),
                        deadline,
                        helper,
                    );
                    latest();

                    const stored = await this.#within(
                        Promise.all(held.map(({ part }) => this.#recordHistory!(part.module))),
                        deadline,
                        helper,
                    );

                    for (const [at, { part }] of held.entries()) {
                        member = members[at];
                        preflight(part.records, stored[at]);
                    }

                    // Close admission for every affected old route before waiting for any of them.
                    // On refusal reopen them all before a queued records operation can take its turn.
                    const pending: Promise<void>[] = [];

                    for (const { part } of held) {
                        const drain = this.#webs.drainRecordWrites(part);

                        if (drain) {
                            releases.unshift(drain.release);
                            pending.push(drain.ready);
                        }
                    }

                    if (pending.length > 0) {
                        await this.#within(Promise.all(pending), deadline, helper);
                    }
                }

                // From here nothing waits, and none of the modules' code runs. The whole of what will run is checked first.
                member = undefined;
                phase = "fence";
                allowed();
                this.#checkGroup(directory, group, own);

                phase = "registry";

                for (const each of held) {
                    const { module, extensions, part } = each;
                    const others = held.filter((item) => item.part !== part);

                    member = module.file;

                    if (!options.reverse) {
                        this.#checkReach(each);
                    }

                    this.#checkNames(module.file, extensions, undefined, names, others);
                    this.#webs.check(
                        part,
                        others.map((each) => each.part),
                    );
                }

                member = undefined;
                registry = this.#nextRegistry(held);
                phase = "commit";

                const extra =
                    this.#hooks === undefined
                        ? undefined
                        : Object.fromEntries(
                              stages.flatMap((stage) => {
                                  const kept = this.#hooks!.extraDigests(stage);

                                  return kept === undefined ? [] : [[stage.file, kept]];
                              }),
                          );

                put = store.putGroup(
                    directory,
                    group,
                    () => {
                        allowed();
                        this.#checkGroup(directory, group, own);
                        written = true;
                    },
                    extra,
                );

                const sources = held.map(({ module, version, change, used, part }) => {
                    member = module.file;
                    this.#webs.settle(part);

                    return { ...stagedRunning(module, version, change, used), group: group.id };
                });

                member = undefined;
                allowed();
                put.done();
                live = true;
                registry.swap();

                for (const [at, each] of held.entries()) {
                    this.#runs(
                        each.module,
                        each.installed,
                        sources[at]!,
                        true,
                        each.part,
                        this.#powers?.captureStaged(each.module.file, each.change.files),
                    );
                }

                // All of them are in place, and the files are theirs. Only now does code that is not the app's hear it.
                tell = this.#webs.place(held);

                if (!group.undo) {
                    this.#reversible.set(group, own);
                }
            } catch (failure) {
                if (!live) {
                    // What the hooks did, last member first: a store goes back to its snapshot.
                    for (const rollback of rollbacks.splice(0).reverse()) {
                        await rollback();
                    }
                }

                if (live) {
                    // It is not to be reached: nothing after `done` can fail. The registry must not stay shut for it.
                    registry!.tell(() => {});
                } else if (this.#putBack(group, put, failure) && written) {
                    // Files that were put back have other times: they are still the ones that run.
                    for (const [file, generation] of own) {
                        if (this.#isLatest(file, generation)) {
                            this.#loading.delete(file);
                            this.reapply(file);
                        }
                    }
                }

                if (group.helpers && !(failure instanceof GroupRefusal)) {
                    throw new GroupRefusal(
                        member,
                        phase,
                        phase === "reach" ? "wider-or-unverified-access" : "group-refused",
                    );
                }

                throw failure instanceof Overtaken
                    ? new HttpError(409, `${failure.message}, so nothing was applied`)
                    : failure;
            } finally {
                for (const release of releases) {
                    release();
                }

                for (const { staged } of swaps) {
                    staged?.stop?.();
                }

                if (tell !== undefined) {
                    this.#tellGroup(helper, held, tell, registry!);
                }

                if (!live) {
                    for (const { part } of held) {
                        this.#webs.discard(part);
                    }
                }

                for (const [file, generation] of own) {
                    if (this.#loading.get(file) === generation) {
                        this.#loading.delete(file);
                    }

                    this.#webs.look(file);
                }

                this.#syncWatches();
                this.#tellStatus();
            }

            if (this.#hooks !== undefined) {
                for (const stage of stages) {
                    await this.#hooks.afterStagePublish(stage);
                }
            }

            this.#notify(
                "info",
                `Applied ${[...members, ...(group.helpers ?? [helper])].join(", ")} together.`,
            );

            return group;
        };

        // One change of each of them at a time, as for a single one.
        const next = Promise.allSettled(members.map((file) => this.#swaps.get(file))).then(run);

        for (const file of members) {
            this.#swaps.set(file, next);
        }

        return next;
    }

    /** The files of a group that did not install go back. Whether all did: else what they are for loads nothing more. */
    #putBack(
        { helper, members, helpers }: StagedGroup,
        put: ReturnType<GroupStore["putGroup"]> | undefined,
        failure: unknown,
    ): boolean {
        try {
            if (put !== undefined) {
                put.takeBack();
            } else if (groupBlocked(failure)) {
                throw failure;
            }
        } catch (error) {
            for (const file of members) {
                this.#stuck.set(file, helpers ?? [helper]);
            }

            this.#notify(
                "error",
                `The files of ${helper} and ${members.join(", ")} could not all be put back: ${describe(error)}. What ran before still runs, and saves of them load nothing. Restart Pi Pocket to put them in order.`,
            );

            return false;
        }

        return true;
    }

    /** Every static local edge must resolve during setup. Nothing else may enter that graph. */
    #checkImports({ change, used }: Held): void {
        const named = this.#proposedImports(change);

        if (named.size !== used.size || [...named].some((path) => !used.has(path))) {
            throw new GroupRefusal(change.file, "reach", "unexpected-or-late-import");
        }
    }

    /** Throw when a new version reaches further than the one that runs. */
    #checkReach({ module: { file }, part, extensions, tools, pip }: Held): void {
        const live = this.#webs.live(file);
        const before = this.#installed.get(file) ?? [];
        const reach = (
            of: WebPart,
            all: readonly Extension[],
            names: readonly string[],
            to: boolean,
        ) => ({
            ...this.#webs.reach(
                of,
                { extensions: all.map(({ name }) => name), tools: [...names] },
                to,
            ),
            server: true,
        });

        if (live === undefined) {
            throw new HttpError(409, `${file} went meanwhile`);
        }

        const more = wider(
            reach(
                live,
                before,
                before.flatMap((each) => declared(each).tools),
                this.#pip.has(file),
            ),
            reach(part, extensions, tools, pip),
        );

        if (more.length > 0) {
            throw new Error(
                `${file} would reach further than now: ${more.join("; ")}. Make that a change of its own`,
            );
        }
    }

    /** The cleanups of the versions before, and then all who listen, once each. What one of them throws stops no other. */
    #tellGroup(
        helper: string,
        held: readonly Held[],
        tell: ReturnType<ExtensionWebs["place"]>,
        registry: NextRegistry,
    ): void {
        const failed = (error: unknown) =>
            this.#notify("warning", `After the change of ${helper}: ${describe(error)}`);

        const each = (run: () => void) => {
            try {
                run();
            } catch (error) {
                failed(error);
            }
        };

        tell(each);
        each(() => this.#sendsToPip(new Map(held.map(({ module, pip }) => [module.file, pip]))));
        registry.tell(failed);
    }

    /** The registry with several versions in the place of those before: Durable checked the whole of it. */
    #nextRegistry(versions: readonly Held[]): NextRegistry {
        const next = new Map(
            versions.flatMap(({ installed }) => installed.map((each) => [each.name, each])),
        );
        const before = new Set(
            versions.flatMap(({ module }) => this.#installed.get(module.file) ?? []),
        );
        const kept: Extension[] = [];

        for (const extension of this.#registry.snapshot().installed()) {
            const same = next.get(extension.name);

            if (!before.has(extension)) {
                kept.push(extension);
            } else if (same !== undefined) {
                kept.push(same);
                next.delete(extension.name);
            }
        }

        if (!canPrepare(this.#registry)) {
            throw new Error("this registry cannot install several versions at once");
        }

        return this.#registry.prepare([...kept, ...next.values()]);
    }

    /**
     * A drop-in that is new or off, with nothing of it running or loading but the load that asks (`own`). Throws for any
     * other. A new one can have a yes from before its file was deleted: it does not count here.
     */
    #idle(file: string, own?: number): Module {
        const module = this.#module(file);

        if (
            this.#dropIn === undefined ||
            moduleFiles(this.#builtIn).includes(file) ||
            (module !== undefined && this.#isOn(module)) ||
            this.#installed.has(file) ||
            this.#loading.get(file) !== own ||
            this.#barred.has(file) ||
            this.#closed ||
            this.#paused
        ) {
            throw new HttpError(409, `${file} is not a drop-in that is off right now.`);
        }

        return module ?? { file, directory: this.#dropIn, source: "drop-in" };
    }

    /**
     * Take back what turned a new or off drop-in on (`applyStaged`, `first`): it goes off, and then the files from before
     * come back, in one step. `expected` is the version that this is about (`versionOf`), when the caller knows it. When
     * other files are live, another change came since, or `still` throws, nothing is different, and it stays on.
     *
     * `turnOff` turns it off for good and uninstalls it before it waits for anything (`setExtensionEnabled`).
     */
    withdrawStaged(
        file: string,
        options: {
            expected?: string;
            removal?: Staged;
            /** The Undo that was checked (`readUndo`): nothing else is taken back. */
            approved?: Staged;
            still: () => void;
            turnOff: () => Promise<void>;
        },
    ): Promise<void> {
        const run = async () => {
            if (this.#dropIn === undefined || this.#closed || this.#paused) {
                throw new HttpError(409, `${file} cannot change right now.`);
            }

            const directory = this.#dropIn;

            if (options.approved !== undefined) {
                checkStage(directory, options.approved);
            }

            const withdrawing = options.expected !== undefined;
            // The Undo that was checked is the one taken back: it is not read again.
            const change =
                options.removal ?? options.approved ?? readUndo(directory, file, withdrawing);

            if (options.removal) {
                checkStage(directory, change);
            }

            if (
                !change.first ||
                (withdrawing &&
                    options.expected !==
                        versionOf({
                            digests: change.base,
                            base: change.digests,
                            sharedDigests: change.sharedDigests,
                        }))
            ) {
                throw new HttpError(409, `Another change of ${file} came since.`);
            }

            // A shared edit stops source restoration, but not turning off a failed start of this exact revision.
            (withdrawing ? checkOwn : checkLive)(directory, change);

            if (this.#loading.has(file)) {
                throw new HttpError(409, `${file} loads right now.`);
            }

            options.still();

            const off = this.enabled(file) ? options.turnOff() : undefined;

            // Nothing of it runs from here, or it could not be turned off, and that says why.
            if (this.enabled(file)) {
                await off;

                throw new HttpError(409, `${file} is still on.`);
            }

            const stage = { directory, file, module: file.replace(/\.ts$/, ""), change };
            let rollback: (() => Promise<void>) | undefined;

            // Before the files from before come back: a store that the withdrawn version migrated goes back to its
            // snapshot (`recorded` is what the hooks kept with that change). With no hooks, nothing waits here. `still`
            // is not asked again: it is off for good now, and `still` can check what ran before (its browser part).
            if (this.#hooks !== undefined) {
                try {
                    rollback = await this.#hooks.beforeStageActivate(stage);
                } catch (error) {
                    await rollback?.();
                    await off;

                    throw error;
                }
            }

            try {
                putLive(directory, change).done();
            } catch (error) {
                await rollback?.();

                throw error;
            } finally {
                this.#syncWatches();
                this.#tellStatus();
                await off;
            }

            await this.#hooks?.withdrawn(stage);
        };

        // A manual first-activation Undo has no candidate to preflight: it can remove the only
        // installed copy of the code the data needs. Check after pending saves, then keep the
        // record fence through run's synchronous source checks, switch and file change.
        const guarded = async () => {
            if (options.expected !== undefined || options.removal || !this.#recordHistory) {
                return run();
            }

            const module = file.replace(/\.ts$/, "");
            const turn = this.#webs.stores.reserve(module);

            try {
                await turn.ready;
                const stored = await this.#recordHistory(module);

                if (
                    stored?.some(
                        (set) =>
                            !set.mode && set.versions.some((step) => step.earlier === "refuse"),
                    )
                ) {
                    throw new HttpError(
                        409,
                        "These records need newer code. Turn the extension off and review Recover records in Extensions before Undo.",
                    );
                }

                return run();
            } finally {
                turn.release();
            }
        };

        const next = (this.#swaps.get(file) ?? Promise.resolve()).then(guarded, guarded);

        this.#swaps.set(file, next);

        return next;
    }

    /** Start a file's next load, or end the one running: the number of the load that counts from now. */
    #generation(file: string): number {
        const next = (this.#generations.get(file) ?? 0) + 1;

        this.#generations.set(file, next);

        return next;
    }

    /** Whether a load still counts: no newer load started, the module was not turned off or removed, the server runs. */
    #isLatest(file: string, generation: number): boolean {
        return !this.#closed && this.#generations.get(file) === generation;
    }

    /** Throw when a load no longer counts. */
    #stillLatest(file: string, generation: number): void {
        if (!this.#isLatest(file, generation)) {
            throw new Overtaken(file);
        }
    }

    list(): ExtensionInfo[] {
        return this.#modules().map((module) => {
            const { file } = module;
            const error = this.#errors.get(file);
            const web = this.#webs.describe(file);
            const edit = this.#edits?.info(file);

            return {
                file,
                title: this.#titleOf(module),
                source: module.source,
                ...(module.source === "drop-in" ? { path: join(module.directory, file) } : {}),
                summary: summary(join(module.directory, file)),
                enabled: this.#isOn(module),
                required: REQUIRED.has(file),
                ...(module.source === "built-in" && editRefusal(file) !== undefined
                    ? { editLocked: true as const }
                    : {}),
                ...(this.#pip.has(file) ? { pip: true } : {}),
                extensions: (this.#installed.get(file) ?? []).map(declared),
                ...(web === undefined ? {} : { web }),
                ...(error === undefined ? {} : { error }),
                ...(edit === undefined ? {} : { edit }),
            };
        });
    }

    /**
     * The message box commands that the app's own modules say they add (`plugin.json`), and whether each module runs.
     * Hints for people: a command is there only while its browser module adds it.
     */
    declaredCommands(): { name: string; module: string; title: string; on: boolean }[] {
        return this.#modules()
            .filter(({ source }) => source === "built-in")
            .flatMap((module) => {
                const metadata = this.#catalog.get(module.file);

                return (metadata?.commands ?? []).map((name) => ({
                    name,
                    module: module.file.replace(/\.ts$/, ""),
                    title: metadata!.title,
                    on: this.#installed.has(module.file),
                }));
            });
    }

    extensionNames(): string[] {
        return [...this.#installed.values()].flat().map((extension) => extension.name);
    }

    /**
     * The extensions that also go to PiP, as their modules say, in the order the modules installed. From what is
     * installed, not from the folders: a file an editor removes for a moment while it saves keeps its place.
     */
    pipExtensions(): string[] {
        return [...this.#installed].flatMap(([file, extensions]) =>
            this.#pip.has(file) ? extensions.map((extension) => extension.name) : [],
        );
    }

    async #load(
        file: string,
        cacheBust: boolean,
        until?: number,
        swap?: Swap,
        ask: LoadAsk = {},
    ): Promise<Extension[]> {
        const module = swap?.module ?? this.#module(file);

        if (module === undefined) {
            throw new Error(`There is no extension module ${file}`);
        }

        // Nothing loads once the server stops, and a module that is off never runs: the name may lead to the other
        // folder's module by now (a built-in removed while the server starts leaves its drop-in), whose choice counts.
        if (this.#closed || !this.#isOn(module)) {
            throw new Overtaken(file);
        }

        if (this.#stuck.has(file)) {
            throw new Error(
                `the files of a group change of ${file} could not all be put back: restart Pi Pocket first`,
            );
        }

        const generation = this.#generation(file);
        // Its own limit, or less when the server's start has spent the shared one.
        const deadline = Math.min(Date.now() + this.#loadLimitMs, until ?? Infinity);

        this.#sources.set(file, module.directory);
        this.#tried.set(file, Date.now());
        this.#stamps.set(file, stampOf(join(module.directory, file)));
        this.#loading.set(file, generation);

        const path = join(module.directory, file);

        this.#digests.set(
            file,
            new Map(module.source === "drop-in" ? [[path, digestOf(path)]] : []),
        );

        try {
            return await this.#build(module, generation, cacheBust, deadline, swap, ask);
        } catch (error) {
            // A load that no longer counts fails quietly too: the newer load, or the module turned off, says what holds.
            if (!(error instanceof Overtaken) && !this.#isLatest(file, generation)) {
                throw new Overtaken(file);
            }

            // A failed load is tried again at the next event about its file, even one that leaves the file as it was.
            if (!(error instanceof Overtaken)) {
                this.#stamps.delete(file);
            }

            throw error;
        } finally {
            this.#syncWatches();

            if (this.#loading.get(file) === generation) {
                this.#loading.delete(file);
                // Its browser module may have changed since this load read it.
                this.#webs.look(file);
            }
        }
    }

    async #build(
        module: Module,
        generation: number,
        cacheBust: boolean,
        deadline: number,
        swap?: Swap,
        ask: LoadAsk = {},
    ): Promise<Extension[]> {
        const check: { undo?: () => void } = {};

        try {
            return await this.#buildOnce(module, generation, cacheBust, deadline, swap, ask, check);
        } catch (error) {
            // A load that fails leaves the check of the version before as the newest (Neon round 6).
            check.undo?.();

            throw error;
        }
    }

    async #buildOnce(
        module: Module,
        generation: number,
        cacheBust: boolean,
        deadline: number,
        swap: Swap | undefined,
        ask: LoadAsk,
        check: { undo?: () => void },
    ): Promise<Extension[]> {
        const { file } = module;
        // An address for this load alone, even in the same millisecond. Drop-ins always get a fresh helper graph,
        // also when a second loader opens the same folder in this process.
        const version = `${Date.now()}-${++imports}`;
        const change = swap?.staged?.change;
        const contract = !change && module.source === "drop-in" ? localContract(module) : undefined;
        const staged =
            change && stagedEntry(module.directory, file, version, change.files, change.shared);
        let url: string;

        if (staged !== undefined) {
            swap!.staged!.stop = staged.stop;
            url = staged.url;
        } else if (module.source === "drop-in") {
            this.#helpers.set(file, { version, stamps: new Map() });
            url = dropInEntry(module.directory, file, version);
        } else if (module.edit !== undefined) {
            this.#helpers.delete(file);
            this.#importsOf(module.directory, file);
            url = dropInEntry(module.directory, file, version);
        } else {
            this.#helpers.delete(file);
            url =
                pathToFileURL(join(module.directory, file)).href +
                (cacheBust ? `?v=${version}` : "");
        }

        const failure = (error: unknown, phase: "import" | "setup") =>
            swap?.group === undefined ? error : memberFailure(error, change!, url, phase);
        const fromFolder =
            staged === undefined &&
            module.source === "drop-in" &&
            module.directory === this.#dropIn &&
            this.#powers !== undefined;
        // The check right before the import, bound to it: what it read is what this load may approve (`#runs`).
        let capture: Capture | undefined;

        if (fromFolder) {
            const gate = this.#powers!.gate(file, ask);

            if (gate.app !== undefined) {
                this.#hold(
                    file,
                    gate.app,
                    this.#running.has(file)
                        ? "the version before still runs"
                        : "no version of it runs",
                );

                throw new HeldSave(file, gate.app);
            }

            capture = gate.capture;

            // The import loads the checked bytes only, and traces each file that it imports (`expectSources`).
            if (capture !== undefined) {
                check.undo = expectSources(
                    url,
                    capture,
                    module.directory,
                    file.replace(/\.ts$/, ""),
                );
            }
        }

        // A staged version: the stage serves its own files; each other file that it loads is checked against the
        // approved record. New code from outside (a new package) needs the owner's card, as for a direct edit (Opus
        // round 13). Its trace joins its record once it is live.
        const stagedCheck =
            staged !== undefined && module.directory === this.#dropIn && this.#powers !== undefined
                ? {
                      sources: this.#powers.recorded(file),
                      late: new Map<string, string>(),
                      sourcePaths: new Map<string, string>(),
                      trace: new Map<string, Traced>(),
                      record: swap?.approved === true,
                      open: true,
                      state: { live: false } as { live: boolean; late?: () => void },
                  }
                : undefined;

        if (stagedCheck !== undefined) {
            check.undo = expectSources(
                url,
                stagedCheck,
                module.directory,
                file.replace(/\.ts$/, ""),
            );
        }

        let loaded: ExtensionModule;

        try {
            loaded = (await this.#within(import(url), deadline, file)) as ExtensionModule;
        } catch (error) {
            let outside: unknown = error;

            // The first `OutsideCode` in its causes.
            for (
                let depth = 0;
                outside instanceof Error && !(outside instanceof OutsideCode);
                depth++
            ) {
                outside = depth < 8 ? outside.cause : undefined;
            }

            // A staged version with new code from outside: it asks with a card.
            throw failure(
                stagedCheck !== undefined && outside instanceof OutsideCode
                    ? new WiderReach(file, [
                          `it imports code from outside its folder: ${outside.paths.join(", ")}`,
                      ])
                    : error,
                "import",
            );
        }

        // The import can take a while (a module may wait at its top level): the module may be off by now, or edited.
        this.#stillLatest(file, generation);

        for (const helper of module.source === "drop-in"
            ? new Set([...this.#stuck.values()].flat())
            : []) {
            if (
                staged?.used.has(helper) ||
                this.#helpers.get(file)?.stamps.has(join(module.directory, helper))
            ) {
                throw new Error(
                    `it uses ${helper}, whose last change could not be put back whole: restart Pi Pocket first`,
                );
            }
        }

        if (typeof loaded.default !== "function") {
            throw new Error("the module has no default export function");
        }

        const needs = loaded.pocketApi;

        if (typeof needs === "number" && Number.isInteger(needs) && needs < OLDEST_POCKET_API) {
            throw new Error(
                `the module was written for version ${String(needs)} of Pi Pocket's extension API, and this Pi Pocket loads ${OLDEST_POCKET_API} to ${POCKET_API}: update the module`,
            );
        }

        if (
            needs !== undefined &&
            (typeof needs !== "number" || !Number.isInteger(needs) || !(needs <= POCKET_API))
        ) {
            throw new Error(
                `the module needs version ${String(needs)} of Pi Pocket's extension API, and this Pi Pocket has ${POCKET_API}: update Pi Pocket`,
            );
        }

        const pip: unknown = loaded.pip;

        if (pip !== undefined && typeof pip !== "boolean") {
            throw new Error("the module's `pip` export must be true or false");
        }

        // What it adds to the app counts only once it installed; a version that fails leaves the one before in place,
        // and what it set up (its cleanups) goes. The new version starts before the old one's cleanups run.
        const { part, web } = this.#webs.stage(
            file,
            module.directory,
            this.#titleOf(module),
            module.edit,
            change?.files,
            swap?.group?.members,
        );

        // A load from the folder reads its manifest from what the check read, never from the disk after the import.
        if (capture !== undefined) {
            part.checked = capture.manifest;
        }

        let committed = false;
        let release: (() => void) | undefined;
        let drain: ReturnType<ExtensionWebs["drainRecordWrites"]>;

        try {
            let built: unknown;

            try {
                const returned = loaded.default(this.#host, web) as unknown;

                // An async default export: it may register until it settles.
                built = isThenable(returned)
                    ? await this.#within(Promise.resolve(returned), deadline, file)
                    : returned;
            } catch (error) {
                throw failure(error, "setup");
            }

            this.#stillLatest(file, generation);

            // Beta 5 (design §2.3): a declared manifest binds the code. Code that asks for more does not load, and
            // the error names the manifest line to change. Read once, for the entries, this check and the agent tools.
            const manifest = readManifest({
                module: part.module,
                directory: module.directory,
                file,
                staged:
                    change ??
                    (part.checked === undefined
                        ? undefined
                        : ({ file, files: part.checked } as unknown as Staged)),
            });

            // The manifest's browser and agent entries: the host starts the ones that the code did not start itself.
            if (manifest !== undefined) {
                startManifestEntries(manifest, web, part);
            }

            // Beta 5: `web.data` declares its tables now that the module's code has said which names its own
            // `web.records` and `web.store` take (a mix is allowed in the deprecation period: 1 API for each name).
            bindWebData(part);

            const extensions = (
                built === undefined || built === null ? [] : Array.isArray(built) ? built : [built]
            ) as Extension[];

            // A default export that forgot to return its extensions would load as nothing at all.
            if (
                (built === undefined || built === null) &&
                part.empty &&
                part.disposers.length === 0
            ) {
                throw new Error(
                    "the module returned no extensions and added nothing to the app: return its extensions",
                );
            }

            const names = extensions.map((extension) => extension?.name);

            if (names.some((name) => typeof name !== "string" || name === "")) {
                throw new Error("the module returns an extension without a name");
            }

            const twice = names.find((name, index) => names.indexOf(name) !== index);

            if (twice !== undefined) {
                throw new Error(`the module returns two extensions named ${twice}`);
            }

            const reached = {
                extensions: extensions.map((extension) => extension.name),
                tools: extensions.flatMap((extension) => declared(extension).tools),
            };

            if (manifest !== undefined) {
                checkManifestPart(manifest, part, { exports: { pip } });
            }

            // Beta 5 (design §2.5, `beta5-contracts.md`): the agent entry's tools that the manifest lists are the
            // module's own, in the staged trial and once it is live, with no agent entry code run. None with no manifest.
            const agentTools = (manifest?.agent?.tools ?? []).map(
                (name) => `${part.module}__${name}`,
            );

            if (part.records && (module.source !== "drop-in" || !this.#recordHistory)) {
                throw new Error("web.records needs a drop-in and a host with record storage");
            }

            if (module.source === "drop-in") {
                // Finish registration before the first host wait. Delayed code cannot add a store after preflight.
                part.sealed = true;
                this.#checkNames(file, extensions, undefined, swap?.group?.members);

                // The 1 rule for powers, before any trial or publication: what the owner did not approve reaches no
                // further than what they approved last. A group change always had its card.
                const approved =
                    ask.approved === true || swap?.approved === true || swap?.group !== undefined;
                const reach: ModuleReach = {
                    ...this.#webs.reach(
                        part,
                        {
                            extensions: reached.extensions,
                            tools: [...reached.tools, ...agentTools],
                        },
                        pip === true,
                    ),
                    server: true,
                    ...reachOfManifest(part, manifest),
                };

                this.#reaches.set(part, { reach, approved: approved || swap?.undo === true });

                // A card's tap approves only what the card named (`shown`, Opus R6): what reaches further than that asks
                // again, with a card that names it.
                const shown = ask.shown ?? swap?.shown;

                if (
                    (!approved || shown !== undefined) &&
                    module.directory === this.#dropIn &&
                    this.#powers !== undefined
                ) {
                    const more = this.#powers
                        .check(file, reach, capture, change?.files, approved, ask.start === true)
                        .filter((line) => shown === undefined || !shown.includes(line));

                    if (more.length > 0) {
                        if (swap?.staged === undefined) {
                            this.#hold(
                                file,
                                this.#holdSave?.(file, "save") ?? file.replace(/\.ts$/, ""),
                                this.#running.has(file)
                                    ? "the version before still runs"
                                    : "no version of it runs",
                            );
                        }

                        throw new WiderReach(file, more);
                    }
                }
            } else if (this.#edits !== undefined) {
                const reach = {
                    ...this.#webs.reach(part, reached, pip === true),
                    server: module.edit?.server ?? false,
                };

                if (module.edit === undefined) {
                    this.#edits.installed(file, reach);
                } else {
                    const allowed = swap?.allowed ?? this.#edits.allowed(file);

                    // The module's own names are its own. Others are free, or are refused as a drop-in's are.
                    this.#checkNames(file, extensions, allowed);

                    if (allowed !== undefined) {
                        this.#edits.check(allowed, reach);
                    }
                }
            }

            if (swap?.staged !== undefined) {
                // Setup has ended. An import while a tab tries the change must not extend the graph either.
                staged!.stop();

                // Neither part would show that it changed: how it is used is not known here.
                const other = swap.staged.change.changes.find(
                    (path) =>
                        !path.endsWith(".ts") &&
                        path !== file.slice(0, -3) + ".npm.json" &&
                        // The manifest (design §2.3): the card reads it, and no code imports it.
                        path !== `${file.slice(0, -3)}/pocket.json` &&
                        !staged!.used.has(path) &&
                        swap.staged!.change.files.has(path) &&
                        !this.#webs.serves(part, path),
                );

                if (other !== undefined) {
                    throw new Error(
                        `${other} is no part of the browser module and was not imported during server setup: it cannot be staged`,
                    );
                }

                this.#webs.check(part);

                if (this.#recordHistory) {
                    try {
                        preflight(
                            part.records,
                            await this.#within(this.#recordHistory(part.module), deadline, file),
                        );
                    } catch (error) {
                        if (swap.group?.explicit) {
                            throw new GroupRefusal(file, "records", "incompatible-records");
                        }

                        throw error;
                    }

                    this.#stillLatest(file, generation);
                }

                await swap.staged.ready(part, [...reached.tools, ...agentTools]);
                this.#stillLatest(file, generation);
                // Another module may have taken a name meanwhile.
                this.#checkNames(file, extensions, undefined, swap?.group?.members);
            }

            // Read even for an omitted declaration. The old module could have written during the browser check.
            // Drain through settlement, then keep the fence across choose, replace and publication (also for Undo).
            // Several that go live as one take their fences together (`applyGroup`).
            if (module.source === "drop-in" && this.#recordHistory && swap?.group === undefined) {
                const turn = this.#webs.stores.reserve(part.module);

                release = turn.release;
                await this.#within(turn.ready, deadline, file);
                this.#stillLatest(file, generation);
                const stored = await this.#within(this.#recordHistory(part.module), deadline, file);

                this.#stillLatest(file, generation);
                preflight(part.records, stored);
                drain = this.#webs.drainRecordWrites(part);

                if (drain) {
                    await this.#within(drain.ready, deadline, file);
                    this.#stillLatest(file, generation);
                }

                this.#checkNames(file, extensions);
            }

            // PiP's runs end in the commit that settles their inputs, which assistant mode's `seenAt` needs (`pip.ts`).
            const late = extensions.find((extension) =>
                (extension.hooks ?? []).some((each) => "afterRun" in each.handlers),
            );

            if (pip === true && late !== undefined) {
                throw new Error(
                    `the module sends its extensions to PiP, but ${late.name} has an afterRun hook, which PiP's runs cannot have`,
                );
            }

            // A new array, so that one the module froze or keeps is not changed.
            const installed = (
                module.source === "drop-in"
                    ? extensions.map((extension) => keepsContent(extension, this.#webs, part))
                    : extensions
            ).map((extension) => resolveMessageRecovery(extension, module));

            if (swap?.group !== undefined && staged !== undefined) {
                swap.group.hold({
                    module,
                    version,
                    change: change!,
                    used: staged.used,
                    part,
                    extensions,
                    installed,
                    tools: [
                        ...installed.flatMap((extension) => declared(extension).tools),
                        ...agentTools,
                    ],
                    pip: pip === true,
                });
                committed = true;

                return installed;
            }

            let sources: RunningSources = {
                contract,
                directory: module.directory,
                path: join(module.directory, file),
                stamp: this.#stamps.get(file),
                helpers: this.#helpers.get(file)?.stamps,
                graph: this.#helpers.get(file),
                // Read before the import and again after it: what is the same both times is what the import read.
                digests: new Map(
                    [...(this.#digests.get(file) ?? [])].filter(
                        ([path, digest]) => digest !== undefined && digest === digestOf(path),
                    ),
                ),
            };

            // Saved again since this load began: its browser module may be the newer one already, so the version before
            // stays until the next load has both.
            if (
                swap === undefined &&
                this.#watching &&
                !this.#paused &&
                this.#installed.has(file) &&
                !unchanged(sources)
            ) {
                this.#schedule(file, module.directory);

                throw new Overtaken(file);
            }

            // The files in the folder changed since the check before the import: what loaded may not be what was
            // checked. The version before stays, and the new files are a new save, with a check of their own.
            if (capture !== undefined && !this.#powers!.same(file, capture)) {
                if (this.#watching && !this.#paused) {
                    this.#schedule(file, module.directory);

                    throw new Overtaken(file);
                }

                throw new HttpError(
                    409,
                    `${file} changed on disk while it loaded, so it did not go live: the version before stays. Load it again: its new files are checked as a new save.`,
                );
            }

            if (
                part.records &&
                !swap &&
                (!this.#isOn(module) ||
                    this.#module(file)?.directory !== module.directory ||
                    !unchanged(sources))
            ) {
                throw new Error(
                    "The drop-in changed during its records check. Save the complete version again.",
                );
            }

            this.#webs.check(part);

            // Kept for the next start before it runs: a disk that is full changes nothing.
            const takeBack = swap?.choose();

            try {
                if (swap?.staged !== undefined && staged !== undefined) {
                    this.#webs.settle(part);
                    sources = stagedRunning(module, version, swap.staged.change, staged.used);
                }

                this.#replace(installed, this.#installed.get(file) ?? []);
            } catch (error) {
                takeBack?.();

                throw error;
            }

            const ran = capture ?? swap?.capture;

            // What a staged version loaded from outside joins its record (Opus round 13).
            for (const [key, traced] of stagedCheck?.trace ?? []) {
                ran?.trace.set(key, traced);
            }

            this.#runs(module, installed, sources, staged !== undefined, part, ran);

            // From now on, its late imports check against its check, and join its record.
            if (stagedCheck !== undefined) {
                stagedCheck.state.live = true;

                stagedCheck.state.late = () => {
                    for (const [key, traced] of stagedCheck.trace) {
                        ran?.trace.set(key, traced);
                    }

                    ran?.state.late?.();
                };
            }

            this.#webs.commit(part, [
                ...installed.flatMap((extension) => declared(extension).tools),
                ...agentTools,
            ]);
            committed = true;

            // Only now, when it is live: a version that fails a check before never touches what the one before uses.
            if (swap?.staged === undefined) {
                this.#hooks?.loadPublished({ module: part.module, file, part });
            }

            this.#sendsToPip(new Map([[file, pip === true]]));

            return installed;
        } finally {
            drain?.release();
            release?.();

            if (!committed) {
                this.#webs.discard(part);
            }
        }
    }

    /** Keep what a version that installed runs, and what it was loaded from. `staged`: no load of its files on disk was. */
    #runs(
        { file, directory }: Module,
        installed: Extension[],
        sources: RunningSources,
        staged = true,
        part?: WebPart,
        capture?: Capture,
    ): void {
        this.#installed.set(file, installed);
        this.#errors.delete(file);
        this.#running.set(file, sources);
        this.#held.delete(file);

        // What runs now is what the owner approved (or a version from before apps asked): its digest is kept.
        if (directory === this.#dropIn) {
            // The own files that ran: those that the check before the import read, or the staged ones. Never a new read.
            const ran = capture?.files;

            if (ran === undefined) {
                this.#ranFiles.delete(file);
            } else {
                this.#ranFiles.set(file, new Map(ran));
            }

            if (capture?.helpers === undefined) {
                this.#ranHelpers.delete(file);
            } else {
                this.#ranHelpers.set(file, new Map(capture.helpers));
            }

            const reached = part === undefined ? undefined : this.#reaches.get(part);

            // A staged version loaded from its staged bytes, which are in place now: they are its trace, with what it
            // loaded from outside (put in before this).
            if (capture !== undefined && staged) {
                for (const [path, digest] of sources.digests) {
                    const real = digest === undefined ? undefined : realOf(path);

                    if (real !== undefined) {
                        capture.trace.set(pathKey(real), { real, digest: digest! });
                    }
                }
            }

            // The files that the check before the import read (or the staged files, once in place): never a new read.
            this.#powers?.loaded(file, capture, reached?.reach, reached?.approved ?? false);

            if (capture !== undefined) {
                capture.state.live = true;
            }
        }

        if (staged && sources.graph !== undefined) {
            this.#sources.set(file, directory);
            this.#tried.set(file, Date.now());
            this.#stamps.set(file, sources.stamp);
            this.#helpers.set(file, sources.graph);
            this.#digests.set(file, new Map(sources.digests));
        }
    }

    /** PiP's list changes when a version sends its extensions there, or the one before did. */
    #sendsToPip(files: ReadonlyMap<string, boolean>): void {
        let changed = false;

        for (const [file, sends] of files) {
            changed = this.#pip.delete(file) || sends || changed;

            if (sends) {
                this.#pip.add(file);
            }
        }

        if (changed) {
            this.#pipChanged();
        }
    }

    /**
     * `promise`, or a failure once `deadline` passed. The load then has failed, whatever the module does later: what it
     * staged is discarded, and what it would return is never installed.
     */
    async #within<T>(promise: Promise<T>, deadline: number, file: string): Promise<T> {
        let timer: NodeJS.Timeout | undefined;

        let stop = () => {};

        const late = new Promise<never>((_resolve, reject) => {
            // The server stopping: the load ends now, as one that no longer counts.
            stop = () => reject(new Overtaken(file));
            timer = setTimeout(
                () => {
                    reject(
                        new Error(
                            `it did not finish loading in time (${this.#loadLimitMs / 1000} s at most, less at the server's start): a module must not wait for long while it loads`,
                        ),
                    );
                },
                Math.max(0, deadline - Date.now()),
            );
        });

        this.#waiting.add(stop);

        // The server stopped before this load began to wait: it ends now too.
        if (this.#closed) {
            stop();
        }

        try {
            return await Promise.race([promise, late]);
        } finally {
            clearTimeout(timer);
            this.#waiting.delete(stop);
        }
    }

    /**
     * Put a version's extensions in place of the previous version's, all or none: when the registry refuses one, or a
     * listener of it throws, the registry is put back as it was before, every extension in its place.
     */
    #replace(extensions: readonly Extension[], previous: readonly Extension[]): void {
        const before = this.#registry.snapshot().installed();

        try {
            for (const extension of extensions) {
                this.#registry.install(extension);
            }

            for (const old of previous) {
                if (!extensions.some((extension) => extension.name === old.name)) {
                    this.#registry.uninstall(old);
                }
            }
        } catch (error) {
            this.#restore(before);

            throw error;
        }
    }

    /**
     * Make the registry hold `before` again, in its order: from the first place it differs, take out what is there
     * (last first), then put back what was (in order). Taking out first frees what the extensions own (a task's name),
     * so putting them back meets no clash.
     */
    #restore(before: readonly Extension[]): void {
        const now = () => this.#registry.snapshot().installed();

        // A listener that throws once the registry changed: what counts is what it holds after.
        const quietly = (change: () => void) => {
            try {
                change();
            } catch {
                // Checked below.
            }
        };

        const current = now();
        let from = 0;

        while (from < before.length && current[from] === before[from]) {
            from++;
        }

        for (const extension of current.slice(from).reverse()) {
            quietly(() => this.#registry.uninstall(extension));
        }

        for (const extension of before.slice(from)) {
            quietly(() => this.#registry.install(extension));
        }

        const after = now();

        if (after.length !== before.length || after.some((each, at) => each !== before[at])) {
            this.#notify(
                "error",
                "Could not put the extensions back as they were: restart the server to load them again",
            );
        }
    }

    /**
     * Refuse a drop-in that would take a name Pi Pocket keeps, or one another module installed: installing it would
     * replace that one. Throws before anything is installed, so a version that loaded before keeps running. `members` go in
     * the same step as it, and `beside` are the other new versions that come in it.
     */
    #checkNames(
        file: string,
        extensions: readonly Extension[],
        own?: Pick<ModuleReach, "extensions" | "tools">,
        members: ReadonlySet<string> = new Set(),
        beside: readonly Held[] = [],
    ): void {
        const owners = new Map<string, string>();
        const tools = new Map<string, string>();

        for (const [other, installed] of [
            ...[...this.#installed].filter(([each]) => !members.has(each)),
            ...beside.map(({ module, extensions: each }) => [module.file, each] as const),
        ]) {
            if (other === file) {
                continue;
            }

            for (const extension of installed) {
                owners.set(extension.name, other);

                for (const tool of extension.tools ?? []) {
                    tools.set(tool.name, other);
                }
            }
        }

        for (const extension of extensions) {
            if (
                RESERVED_EXTENSIONS.test(extension.name) &&
                !own?.extensions.includes(extension.name)
            ) {
                throw new Error(
                    `the extension name ${extension.name} is Pi Pocket's own: give it a name of your own`,
                );
            }

            if (owners.has(extension.name)) {
                throw new Error(
                    `${owners.get(extension.name)} already installs an extension named ${extension.name}: give it a name of your own`,
                );
            }

            for (const tool of extension.tools ?? []) {
                if (BUILT_IN_TOOLS.has(tool.name) && !own?.tools.includes(tool.name)) {
                    throw new Error(
                        `the tool name ${tool.name} is a built-in tool's: give it a name of your own`,
                    );
                }

                if (tools.has(tool.name)) {
                    throw new Error(
                        `${tools.get(tool.name)} already has a tool named ${tool.name}: give it a name of your own`,
                    );
                }
            }
        }
    }

    /** What an edited version may import: its own files, and what the installed module can. */
    #importsOf(directory: string, file: string): void {
        if (!this.#editImports.has(directory)) {
            this.#editImports.set(
                directory,
                documentImports(
                    directory,
                    (message) => this.#notify("warning", message),
                    () => {},
                    (kind, version) => this.#edits?.checkDocument(file, kind, version),
                ),
            );
        }
    }

    /**
     * Whether the version that runs is the one on disk, with no load under way or to come and none that failed: an edit
     * of its browser module alone belongs to it. Otherwise the 2 can belong together, and wait for a load that works.
     */
    #runsLatest(file: string): boolean {
        const running = this.#running.get(file);

        if (
            running === undefined ||
            this.#loading.has(file) ||
            this.#errors.has(file) ||
            this.#stuck.has(file)
        ) {
            return false;
        }

        if (this.#timers.has(timerKey(file, running.directory))) {
            return false;
        }

        if (unchanged(running)) {
            return true;
        }

        // The event of that edit is still on its way, or never comes (it was saved while loads were paused).
        this.#schedule(file, running.directory);

        return false;
    }

    /**
     * A drop-in that is on is applied again. When what is on disk is byte for byte what runs, nothing loads: its server's
     * part, its address, and what people do on its pages stay ("same"). An edit of its browser module alone goes live
     * without a load ("edited"). Otherwise none: only `reload` can say what holds, also after a failure or while a load
     * is under way. `reload` itself always loads.
     */
    reapply(file: string): "same" | "edited" | undefined {
        const running = this.#running.get(file);
        const module = this.#module(file);

        if (
            running === undefined ||
            module?.source !== "drop-in" ||
            module.directory !== running.directory ||
            !this.#isOn(module) ||
            this.#closed ||
            this.#stuck.has(file) ||
            this.#loading.has(file) ||
            this.#errors.has(file) ||
            this.browserStatus(file)?.state === "failed"
        ) {
            return undefined;
        }

        // The stamp first: an edit after it is seen by the watches.
        const now = [running.path, ...(running.graph?.stamps.keys() ?? [])].map((path) => ({
            path,
            stamp: stampOf(path),
            digest: digestOf(path),
        }));

        if (
            now.some(
                ({ path, digest }) =>
                    digest === undefined ||
                    digest !== running.digests.get(path) ||
                    (path !== running.path && !isPlain(path)),
            )
        ) {
            return undefined;
        }

        // Its browser part publishes only through the same check as a browser save (Neon round 3).
        const published =
            this.#webs.gateBrowser === undefined ? () => {} : this.#webs.gateBrowser(file);

        if (published === undefined) {
            return undefined;
        }

        const found = this.#webs.reapply(file);

        if (found === undefined) {
            return undefined;
        }

        published();

        // Files that were only touched: an event of theirs that is still to come loads nothing. The helpers watched are
        // those of the version that runs again, also after an edit that was taken back before it loaded.
        for (const { path, stamp } of now) {
            if (path === running.path) {
                this.#stamps.set(file, stamp);
                this.#running.set(file, { ...running, stamp });
            } else {
                running.graph?.stamps.set(path, stamp);
            }
        }

        if (running.graph !== undefined) {
            this.#helpers.set(file, running.graph);
        }

        this.#syncWatches();

        return found;
    }

    /**
     * Whether every source of a drop-in that runs, server's part and browser module, is byte for byte the one on disk.
     * Only a look: unlike `reapply` and `#runsLatest` it schedules, watches, keeps, and publishes nothing. "unknown"
     * when it cannot tell: off, failed, a load under way or to come, loads paused, or a helper with no digest. A large
     * module takes a while, so the rest of the server goes on in between, and `going` is asked each time: once it says
     * no, nothing more is read ("unknown").
     */
    async probe(file: string, going: () => boolean = () => true): Promise<SourceProbe> {
        const work = this.#probing(file);
        let since = performance.now();

        for (let step = work.next(); ; step = work.next()) {
            if (step.done) {
                return step.value;
            }

            if (performance.now() - since >= PROBE_SLICE_MS) {
                await setImmediate();

                if (!going()) {
                    return { state: "unknown" };
                }

                since = performance.now();
            }
        }
    }

    *#probing(file: string): Generator<undefined, SourceProbe> {
        const running = this.#settled(file);

        if (running === undefined) {
            return { state: "unknown" };
        }

        const paths = [running.path, ...(running.graph?.stamps.keys() ?? [])];

        if (paths.some((path) => running.digests.get(path) === undefined)) {
            return { state: "unknown" };
        }

        const marks = new Map<string, string | undefined>();

        for (const path of paths) {
            marks.set(path, fileMark(path));

            if (
                digestOf(path) !== running.digests.get(path) ||
                (path !== running.path && !isPlain(path))
            ) {
                return { state: "stale" };
            }

            yield;
        }

        const found = yield* this.#webs.probing(file);

        if (found.state !== "current") {
            return found;
        }

        // Nothing waits from here on. What changed since its bytes were compared is another version.
        if (paths.some((path) => fileMark(path) !== marks.get(path))) {
            return { state: "stale" };
        }

        return this.#settled(file) === running &&
            !this.#timers.has(timerKey(file, running.directory))
            ? found
            : { state: "unknown" };
    }

    /**
     * What a drop-in that is on runs, when no load of it failed or is under way, and loads are not paused. `own`: the
     * load that asks.
     */
    #settled(file: string, own?: number): RunningSources | undefined {
        const running = this.#running.get(file);
        const module = this.#module(file);

        return running !== undefined &&
            module?.source === "drop-in" &&
            module.directory === running.directory &&
            this.#isOn(module) &&
            !this.#closed &&
            !this.#paused &&
            !this.#stuck.has(file) &&
            this.#loading.get(file) === own &&
            !this.#errors.has(file)
            ? running
            : undefined;
    }

    /** While an update moves the checkout, edits load nothing: the restart after it loads the new version. */
    #paused = false;

    /** Stop or start loading modules again when they change, as `watch` does (`updates.ts`). */
    pause(paused: boolean): void {
        this.#paused = paused;
        this.#webs.pause(paused);

        if (paused) {
            for (const timer of this.#timers.values()) {
                clearTimeout(timer);
            }

            this.#timers.clear();
        }
    }

    /** Watch both folders and reload a module shortly after it changes. Keeps the old code when the new one fails. */
    watch(): void {
        this.#webs.watch();
        this.#watching = true;
        this.#syncWatches();
    }

    /** Watch the two roots and just the folders of imported helpers, never a recursive walk into packages. */
    #syncWatches(): void {
        if (!this.#watching) {
            return;
        }

        const folders = new Set([this.#builtIn, this.#dropIn]);

        for (const { stamps } of this.#helpers.values()) {
            for (const path of stamps.keys()) {
                folders.add(dirname(path));
            }
        }

        for (const [directory, watcher] of this.#watchers) {
            if (!folders.has(directory)) {
                watcher.close();
                this.#watchers.delete(directory);
            }
        }

        for (const directory of folders) {
            if (directory === undefined || this.#watchers.has(directory)) {
                continue;
            }

            const warn = (error: unknown) =>
                this.#notify(
                    "warning",
                    `Extensions in ${directory} are not reloaded when edited: ${describe(error)}`,
                );

            try {
                const watcher = watch(
                    directory,
                    (_event, name) =>
                        name !== null && this.#changed(basename(name.toString()), directory),
                );

                watcher.on("error", warn);
                this.#watchers.set(directory, watcher);
            } catch (error) {
                warn(error);
            }
        }
    }

    /** Release directory handles without unloading the extensions. */
    stopWatching(): void {
        this.#watching = false;

        for (const watcher of this.#watchers.values()) {
            watcher.close();
        }

        this.#watchers.clear();
    }

    #changed(file: string, directory: string): void {
        if (this.#paused || !this.#watching) {
            return;
        }

        if (directory === this.#builtIn || directory === this.#dropIn) {
            // A browser module's file, or its folder: tabs load the new version.
            this.#webs.touched(directory, file);
        }

        if (
            directory !== this.#builtIn &&
            (directory !== this.#dropIn || file.startsWith("_") || file.endsWith(".js"))
        ) {
            const path = join(directory, file);

            for (const [entry, { stamps }] of this.#helpers) {
                if (stamps.has(path) && helperChanged(path, stamps.get(path))) {
                    this.#schedule(entry, this.#dropIn!);
                }
            }

            return;
        }

        if (!file.endsWith(".ts") || file.endsWith(".test.ts") || file.startsWith("_")) {
            return;
        }

        if (directory === this.#dropIn) {
            this.#reportClashes();
        }

        this.#schedule(file, directory);
    }

    #schedule(file: string, directory: string): void {
        // A moment later, for an edit and a removal alike: an editor that saves by writing a new file and renaming it
        // over the old one removes the file for an instant, and that is no removal. One wait for each file in each
        // folder: a built-in's edit and a drop-in's of the same name do not share one.
        const key = timerKey(file, directory);

        clearTimeout(this.#timers.get(key));
        this.#timers.set(
            key,
            setTimeout(() => {
                this.#timers.delete(key);
                this.#settle(file, directory);
            }, 300),
        );
    }

    /** After a module's file changed: take away a drop-in that is gone, or load the new version of one that is on. */
    #settle(file: string, directory: string): void {
        const module = this.#module(file);

        // Files of 2 versions: neither a load nor a file that is missing for now says what should run.
        if (directory === this.#dropIn && this.#stuck.has(file)) {
            return;
        }

        // Gone from the folder its version came from (or from both folders): that version goes, and a load of it still
        // running (its first, say) installs nothing. A module of that name in the other folder is not loaded by this.
        if (
            !existsSync(join(directory, file)) &&
            (module === undefined || this.#sources.get(file) === directory)
        ) {
            const installed = this.#installed.has(file);

            this.#uninstall(file);

            if (installed) {
                this.#notify(
                    "info",
                    directory === this.#dropIn
                        ? `Removed the drop-in extension ${file}.`
                        : `Removed the extension module ${file}.`,
                );
            }

            return;
        }

        // A module that is off stays off when its file is edited; turning it on loads the new code.
        this.#tellStatus();

        if (module?.directory !== directory || !this.enabled(file)) {
            return;
        }

        // The file as it was loaded: Windows reports a read or a new attribute too (the Extensions sheet reads each file).
        if (
            this.#stamps.has(file) &&
            unchanged({
                path: join(directory, file),
                stamp: this.#stamps.get(file),
                helpers: this.#helpers.get(file)?.stamps,
            })
        ) {
            this.#held.delete(file);
            // An edit of its browser module waited for this.
            this.#webs.look(file);

            return;
        }

        // A member of an app that asks before each change: the save waits for its card (`customizations.ts`).
        const app = directory === this.#dropIn ? this.#holdSave?.(file, "save") : undefined;

        if (app !== undefined) {
            this.#hold(file, app, "the version before still runs");

            return;
        }

        const loaded = this.#installed.has(file);

        this.#reload(file).then(
            (extensions) => {
                if (extensions !== undefined) {
                    this.#notify(
                        "info",
                        `Reloaded ${file}: ${extensions.map((extension) => extension.name).join(", ") || "it adds to the app"}`,
                    );
                }
            },
            (error: unknown) =>
                this.#notify(
                    "error",
                    loaded
                        ? `Kept the previous ${file}; the edited one failed to load: ${describe(error)}`
                        : `${file} failed to load: ${describe(error)}`,
                ),
        );
    }

    /** Stop watching, and run every module's cleanups: settles once they finished, the ones that wait included. */
    close(): Promise<void> {
        // Loads still running install nothing, and those waiting for their module end now.
        this.#closed = true;
        this.#stopDocumentImports();
        this.#edits?.settle();

        for (const stop of this.#editImports.values()) {
            stop();
        }

        clearTimeout(this.#statusTimer);

        for (const stop of this.#waiting) {
            stop();
        }

        this.stopWatching();

        for (const timer of this.#timers.values()) {
            clearTimeout(timer);
        }

        return this.#webs.close();
    }
}

/**
 * Asked before a drop-in's files load from its folder (`customizations.ts` `holdSave`): the app's name when they wait
 * for the owner's card. `loaded`: a version went live, or the owner turned it on. `card`: the digest that a card showed.
 */
type HoldSave = (file: string, event: "save" | "start", card?: string) => string | undefined;

/** What the check before an import read of a drop-in's files: the digest and powers that the load is bound to. */
export type Capture = {
    readonly digest: string;
    readonly powers: string[] | undefined;
    /** The drop-in's own files as they were read, by path: a held save goes back to them (`stageSaved`). */
    readonly files: ReadonlyMap<string, Buffer> | undefined;
    /** The shared helpers that its own files import, as they were read, by name: a rollback puts them back too. */
    readonly helpers?: ReadonlyMap<string, Buffer>;
    /** The digest of its own code files and the shared helpers that they name, by path key, as the check read them. */
    readonly mine: ReadonlyMap<string, string>;
    /** The digest of each own code file and traced file, by path key, as the check read it (`checked-sources.ts`). */
    readonly sources: ReadonlyMap<string, string>;
    /** Its JSON, by path key, as the check read it: a version that may add files may import it, and it joins the trace. */
    readonly late: ReadonlyMap<string, string>;
    /** The key of the real path that each own path resolved to at the check: a changed link is refused. */
    readonly sourcePaths: ReadonlyMap<string, string>;
    /** What this load imports, filled by the import hook: the approved record keeps it once the version is live. */
    readonly trace: Map<string, Traced>;
    /** The owner approved this load (a card, or the switch): code from outside the module may join the trace. */
    readonly record: boolean;
    /** Its saves go live with no card: a new file of its own may join the trace, until the version is live. */
    readonly open: boolean;
    /** The version is live: a file that the check did not read is refused from then on. */
    readonly state: { live: boolean; late?: () => void };
    /** The manifest file as the check read it (`<module>/pocket.json`, or none): what the load reads after its import. */
    readonly manifest: ReadonlyMap<string, Buffer>;
    /** The module's manifest as the check found it (declared, derived, or none). */
    readonly found?: ManifestFound;
};

/** The 1 rule for a drop-in's powers (`customizations.ts`): `check` answers what reaches further, in words. */
type Powers = {
    /**
     * The check right before an import from the folder, and what it read (`capture`): `app` when the files wait for a
     * card. `card`: the digest that the owner's card showed. `approved` with no card: the owner turned it on with
     * these files, which are recorded at once.
     */
    gate(
        file: string,
        options: { start?: boolean; card?: string; approved?: boolean },
    ): { app?: string; capture?: Capture };
    /** Whether the files in the folder are still the ones that `capture` read. */
    same(file: string, capture: Capture): boolean;
    /** The digests of the files that the approved record of `file` traced, as they are on disk now. */
    recorded(file: string): Map<string, string>;
    /** What a staged version's files are once they are in place and still the same; undefined when they are not. */
    captureStaged(file: string, files: ReadonlyMap<string, Buffer>): Capture | undefined;
    /**
     * What a version has that the approved one does not: its reach, and its manifest powers. `capture`: the files in the
     * folder that it loaded from; `staged`: the staged files that it loaded from.
     */
    check(
        file: string,
        reach: ModuleReach,
        capture: Capture | undefined,
        staged: ReadonlyMap<string, Buffer> | undefined,
        /** After a card's tap: only what no manifest line showed counts. */
        card: boolean,
        /** A start: with no approved reach, what is there is what ran before. */
        start: boolean,
    ): string[];
    /** A version went live: the captured files, never a new read, are the approved ones; and its reach, by the rule. */
    loaded(
        file: string,
        capture: Capture | undefined,
        reach: ModuleReach | undefined,
        approved: boolean,
    ): void;
};

/** How a load from the folder is asked for. `card`: the digest of the files that the owner's card showed. */
type LoadAsk = {
    approved?: boolean;
    card?: string;
    start?: boolean;
    /** What the owner's card named of what it reaches further: only that is approved. */
    shown?: readonly string[];
};

/** A version that reaches further than the owner approved is not published: only a card can allow it. */
export class WiderReach extends HttpError {
    readonly file: string;
    readonly more: readonly string[];

    constructor(file: string, more: readonly string[]) {
        super(
            409,
            `${file} reaches further than the owner approved: ${more.join("; ")}. The version before still runs. It needs the owner's card: call change apply with this file.`,
        );
        this.file = file;
        this.more = more;
    }
}

/** A drop-in's files that wait for the owner's card do not load: the version before runs. */
export class HeldSave extends HttpError {
    constructor(file: string, app: string) {
        super(
            409,
            `${file} changed on disk and waits for the owner's card: the app ${app} asks before this change. Ask Pi to apply it: the card shows the change.`,
        );
    }
}

/** A load that a newer one, or turning the module off, overtook: it installs nothing, and is no failure. */
class Overtaken extends Error {
    constructor(file: string) {
        super(`a newer load of ${file} replaced this one`);
    }
}

/**
 * Pi Durable 1.2 renamed a tool result's `content` to `output`. A drop-in written before still returns `content`, and
 * would give the model nothing: read it as `output`, so those modules keep working.
 */
function keepsContent(extension: Extension, webs: ExtensionWebs, part: WebPart): Extension {
    if (extension.tools === undefined) {
        return extension;
    }

    const tools = extension.tools.map((tool) =>
        withValues(tool, {
            execute: async (...args: Parameters<typeof tool.execute>) => {
                const readOnly =
                    (tool as { annotations?: { readOnlyHint?: unknown } }).annotations
                        ?.readOnlyHint === true;
                const close = webs.bindRecordTool(part, tool.name, args[1], args[2], readOnly);
                let result;

                try {
                    result = await tool.execute(...args);
                } finally {
                    close?.();
                }

                if (typeof result !== "object" || result === null) {
                    return result;
                }

                const { content, ...rest } = result as typeof result & { content?: unknown };

                return content === undefined || result.output !== undefined
                    ? result
                    : ({ ...rest, output: content } as typeof result);
            },
        }),
    );

    return withValues(extension, { tools });
}

/** A copy of `object` with these values replaced: its prototype, getters, and other properties stay as they were. */
function withValues<T extends object>(object: T, values: Partial<T>): T {
    return Object.create(Object.getPrototypeOf(object), {
        ...Object.getOwnPropertyDescriptors(object),
        ...Object.fromEntries(
            Object.entries(values).map(([key, value]) => [
                key,
                { value, enumerable: true, writable: true, configurable: true },
            ]),
        ),
    }) as T;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        typeof (value as { then?: unknown }).then === "function"
    );
}

/** What an extension installs, by name: what the Extensions sheet and the gallery's index say it does. */
function declared(extension: Extension): ExtensionInfo["extensions"][number] {
    const tools = extension.tools ?? [];

    return {
        name: extension.name,
        tools: tools.map((tool) => tool.name),
        readOnlyTools: tools
            .filter(
                (tool) =>
                    (tool as { annotations?: { readOnlyHint?: unknown } }).annotations
                        ?.readOnlyHint === true,
            )
            .map((tool) => tool.name),
        hooks: [...new Set((extension.hooks ?? []).flatMap((each) => Object.keys(each.handlers)))],
        sections: (extension.sections ?? []).map((each) => each.key),
        wraps: (extension.wraps ?? []).map((each) =>
            "tool" in each ? `tool ${each.tool}` : `section ${each.section}`,
        ),
    };
}

/** The first sentence of a module's doc comment: its description in the Extensions sheet. */
function summary(path: string): string {
    try {
        const comment = /^\s*\/\*\*([\s\S]*?)\*\//.exec(readFileSync(path, "utf8"))?.[1] ?? "";
        const text = comment
            .replace(/^\s*\* ?/gm, "")
            .replace(/\s+/g, " ")
            .trim();

        return /^(.*?[.!?])(\s|$)/.exec(text)?.[1] ?? text;
    } catch {
        return "";
    }
}

/**
 * A file's inode, size, and time of last change, "folder" for a folder, or undefined when it is gone. Reading a file, or
 * changing its attributes, leaves it as it was: Windows reports those to a watch too. The inode tells a file saved by a
 * rename from the one before, also when a coarse clock gives both the same time.
 */
function stampOf(path: string): string | undefined {
    try {
        const stats = statSync(path);

        return stats.isDirectory() ? "folder" : `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
    } catch {
        return undefined;
    }
}

/** What a version of a module was loaded from: its file, and a drop-in's helpers, each with its stamp (`stampOf`). */
interface Sources {
    readonly path: string;
    readonly stamp: string | undefined;
    readonly helpers: ReadonlyMap<string, string | undefined> | undefined;
}

/** What the version that runs was loaded from. */
interface RunningSources extends Sources {
    readonly directory: string;
    /** An optional local service declaration, as it was when this revision loaded. */
    readonly contract?: string;
    /** Only this installed generation can undo its own helper creation. Not reconstructed at restart. */
    readonly group?: string;
    /** Its helpers, as `#helpers` had them. One that it imports later is in here too, but not in `digests`. */
    readonly graph: HelperGraph | undefined;
    /** The digests of the bytes that it was loaded from, by path. */
    readonly digests: ReadonlyMap<string, string | undefined>;
}

/** Metadata is optional. Never follow a link or fail a drop-in's own setup for an invalid declaration. */
function localContract({ directory, file }: Module): string | undefined {
    const path = join(directory, file.replace(/\.ts$/, ".contract.json"));

    try {
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) {
            return hash(load(path));
        }
    } catch {
        // Not eligible as a local peer.
    }

    return undefined;
}

/** The same for a staged version whose files are in place now: it was loaded from the bytes that they have. */
function stagedRunning(
    { directory, file }: Module,
    version: string,
    { digests, sharedDigests }: Staged,
    used: ReadonlySet<string>,
): RunningSources {
    const paths = [...new Set([file, ...used])].map((name) => ({
        path: join(directory, ...name.split("/")),
        digest: digests[name] ?? sharedDigests[name],
    }));
    const path = join(directory, file);
    const graph: HelperGraph = {
        version,
        stamps: new Map(
            paths
                .filter((each) => each.path !== path)
                .map((each) => [each.path, stampOf(each.path)]),
        ),
    };

    return {
        directory,
        path,
        contract: digests[file.replace(/\.ts$/, ".contract.json")],
        stamp: stampOf(path),
        helpers: graph.stamps,
        graph,
        digests: new Map(paths.map((each) => [each.path, each.digest])),
    };
}

/** The relative ES imports of one version of a drop-in, each with its stamp. */
interface HelperGraph {
    readonly version: string;
    readonly stamps: Map<string, string | undefined>;
}

/** The digest of a file's bytes, or undefined when it cannot be read. */
function realOf(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

function digestOf(path: string): string | undefined {
    try {
        return createHash("sha256").update(readFileSync(path)).digest("hex");
    } catch {
        return undefined;
    }
}

/** `markOf` a file, or undefined when it is gone. */
function fileMark(path: string): string | undefined {
    try {
        return markOf(statSync(path));
    } catch {
        return undefined;
    }
}

/** Whether a path leads to its file through no link. */
function isPlain(path: string): boolean {
    try {
        return realpathSync.native(path) === path;
    } catch {
        return false;
    }
}

/** Whether a version's files are still as it was loaded from them. */
function unchanged({ path, stamp, helpers }: Sources): boolean {
    return (
        stamp === stampOf(path) &&
        ![...(helpers ?? [])].some(([helper, was]) => helperChanged(helper, was))
    );
}

/** The wait after an edit of a module's file, in the folder where it was edited. */
function timerKey(file: string, directory: string): string {
    return `${directory}\0${file}`;
}

/** A removal merits a load error. A link replacing a local helper must not activate its target by itself. */
function helperChanged(path: string, stamp: string | undefined): boolean {
    const now = stampOf(path);

    if (stamp === now) {
        return false;
    }

    try {
        return realpathSync.native(path) === path;
    } catch {
        return now === undefined;
    }
}

/**
 * Calls `onChange` shortly after a file or folder under `directory` is added, removed, or written: not after an event
 * that leaves it as it was (`stampOf`).
 */
export function watchTree(
    directory: string,
    onChange: (file: string) => void,
    warn: (message: string) => void = console.warn,
): () => void {
    const stamps = new Map<string, string>();

    const keep = (name: string, stamp: string | undefined) =>
        stamp === undefined ? stamps.delete(name) : stamps.set(name, stamp);

    for (const name of readdirSync(directory, { recursive: true }) as string[]) {
        keep(normalize(name), stampOf(join(directory, name)));
    }

    const pending = new Set<string>();
    let timer: NodeJS.Timeout | undefined;

    const settle = () => {
        const changed = [...pending].filter((name) => {
            // An event with no name: something changed, and it does not say what.
            if (name === "") {
                return true;
            }

            const was = stamps.get(name);
            const now = stampOf(join(directory, name));

            keep(name, now);

            return now !== was;
        });

        pending.clear();

        if (changed.length > 0) {
            onChange(changed[0]!);
        }
    };

    const watcher = watch(directory, { recursive: true }, (_event, name) => {
        pending.add(name === null ? "" : normalize(name.toString()));
        clearTimeout(timer);
        timer = setTimeout(settle, 200);
    });

    watcher.on("error", (error) =>
        warn(`Changes under ${directory} will not reload: ${describe(error)}`),
    );

    return () => {
        clearTimeout(timer);
        watcher.close();
    };
}

/** What a version's store quota adds to its `ModuleReach`: the store's own, else the manifest's. */
function reachOfManifest(
    part: WebPart,
    manifest: ModuleManifest | undefined,
): Pick<ModuleReach, "quotaMiB"> {
    const store = part.depth.get("owned-stores") as { spec?: { quotaMiB?: number } } | undefined;
    const quotaMiB = store?.spec?.quotaMiB ?? manifest?.data?.quotaMiB;

    return quotaMiB === undefined ? {} : { quotaMiB };
}
