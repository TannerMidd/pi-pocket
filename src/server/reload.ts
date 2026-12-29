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
 */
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
import { pathToFileURL } from "node:url";
import type { Extension, Registry } from "@earendil-works/pi-durable";
import {
    type BrowserFailure,
    browserReport,
    type DropInStatus,
    MAX_FAILURES,
    statusOf,
    writeStatus,
} from "./dropin-status.ts";
import { describe } from "./errors.ts";
import { documentImports, dropInEntry } from "./extension-document-imports.ts";
import { ExtensionWebs, OLDEST_POCKET_API, POCKET_API } from "./extension-web.ts";
import type { ExtensionModule, PocketHost, WebAccess } from "./host.ts";

/**
 * How long a module may take to load (its import, and an async default export) before its load fails. At the server's
 * start the modules share it: once it is spent, each module after has a fifteenth of it (2 s).
 */
const LOAD_LIMIT_MS = 30_000;
/** Loads so far in this process: each import of a module gets an address of its own. */
let imports = 0;

/** Built-in extension modules, in install order. Other `.ts` files in the directory load after them, by name. */
const ORDER = [
    "prompt.ts",
    "freehand.ts",
    "artifacts.ts",
    "things.ts",
    "browser.ts",
    "diagrams.ts",
    "subagents.ts",
    "agent-teams.ts",
    "schedules.ts",
    "background.ts",
    "antigravity.ts",
    "goals.ts",
    "plan.ts",
    "anthropic-subscription.ts",
    "claude-code.ts",
    "guard.ts",
    "codemode.ts",
    "memory.ts",
    "transcript-recall.ts",
    "pip.ts",
    "triggers.ts",
    "pocket-relay.ts",
    "relay-triage.ts",
    "run-outcomes.ts",
    "classifier-hub.ts",
    "gallery.ts",
    "session-cleanup.ts",
    "session-tags.ts",
    "ask.ts",
    "ask-someone.ts",
    "surfaces.ts",
    "customization.ts",
    "updates.ts",
    "design.ts",
    "tool-search.ts",
    "gondolin.ts",
    "hush.ts",
    "pippen-voice.ts",
];

/** The built-in modules' names (their files' without `.ts`): a drop-in with one of them is never loaded. */
export const BUILT_IN_MODULES: ReadonlySet<string> = new Set(
    ORDER.map((file) => file.replace(/\.ts$/, "")),
);
/** Always on: the module the app cannot work without, and the one that only holds the settings of a provider. */
const REQUIRED = new Set(["prompt.ts", "claude-code.ts"]);
/**
 * The built-in modules that are off in a profile older than 0.37.0 with no saved choice. In a newer profile every module
 * is off until the owner turns it on (`cleanSlate` in `config.ts`). Drop-ins are off in both.
 */
const OFF_BY_DEFAULT = new Set([
    "freehand.ts",
    "guard.ts",
    "agent-teams.ts",
    "anthropic-subscription.ts",
    "session-tags.ts",
    "ask-someone.ts",
    "pocket-relay.ts",
    "relay-triage.ts",
    "run-outcomes.ts",
    "tool-search.ts",
    "gondolin.ts",
    "hush.ts",
    "pippen-voice.ts",
    "antigravity.ts",
]);
const TITLES: Record<string, string> = {
    "prompt.ts": "System prompt",
    "freehand.ts": "Freehand (experimental)",
    "artifacts.ts": "Artifacts",
    "things.ts": "Widgets",
    "browser.ts": "Browser",
    "diagrams.ts": "Diagrams",
    "subagents.ts": "Subagents",
    "agent-teams.ts": "Agent Teams",
    "schedules.ts": "Scheduled messages",
    "background.ts": "Background tasks",
    "antigravity.ts": "Antigravity",
    "goals.ts": "Done when",
    "plan.ts": "Plan mode",
    "anthropic-subscription.ts": "Claude subscription billing",
    "claude-code.ts": "Claude Code",
    "guard.ts": "Lancet Guard",
    "codemode.ts": "Codemode",
    "memory.ts": "Memory",
    "transcript-recall.ts": "Total Recall",
    "pip.ts": "PiP",
    "triggers.ts": "Triggers",
    "pocket-relay.ts": "Relay",
    "relay-triage.ts": "Relay triage",
    "run-outcomes.ts": "Run outcomes",
    "classifier-hub.ts": "Classifier Hub",
    "gallery.ts": "Extension gallery",
    "session-tags.ts": "Session tags",
    "session-cleanup.ts": "Session cleanup",
    "ask.ts": "Ask",
    "ask-someone.ts": "Ask someone",
    "surfaces.ts": "Surfaces",
    "customization.ts": "App changes",
    "updates.ts": "Pi Pocket updates",
    "design.ts": "Design",
    "tool-search.ts": "Tool search",
    "gondolin.ts": "Gondolin sandboxes",
    "hush.ts": "Hush",
    "pippen-voice.ts": "Pippen voice",
};

/**
 * Names Pi Pocket keeps for itself, whether the module that uses them is on or off. Installing an extension, or a tool,
 * with a name already taken replaces it in place, so a drop-in that used one would quietly replace a built-in (or be
 * replaced by it when the built-in is turned on), and turning the drop-in off would remove the built-in too.
 */
export const RESERVED_EXTENSIONS = /^(pocket-.*|coding-tools)$/;

/** The tools of Pi Durable's coding tools and of the built-in modules, kept in step with what they install by hand. */
export const BUILT_IN_TOOLS: ReadonlySet<string> = new Set([
    "read",
    "read_plan",
    "write_plan",
    "write",
    "edit",
    "bash",
    "artifact",
    // Not a tool since 0.28.0, but kept: old sessions hold its calls, and a drop-in must not take the name (`legacyInline`).
    "artifact_inline",
    "widget",
    "browser",
    "subagent",
    "team",
    "schedule",
    "background",
    "antigravity",
    "codemode",
    "tool_search",
    "memory",
    "transcript_search",
    "transcript_read",
    "sessions",
    "session_read",
    "session_start",
    "session_send",
    "session_follow",
    "session_stop",
    "session_archive",
    "session_schedule",
    "approvals",
    "watch_pr",
    "repo_watch",
    "session_watch_pr",
    "ask",
    "ask_someone",
    "ui",
    "apply_customization",
    "design_preview",
    "design_export",
    "design_system",
    "relay_reply",
    "relay_fetch",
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
        access?: WebAccess;
        commands?: string[];
        publicPage?: boolean;
        service?: boolean;
        settings?: boolean;
        preferences?: boolean;
    };
    /** Why the module is not loaded, when it failed. */
    error?: string;
}

type Module = { file: string; directory: string; source: ModuleSource };

/** Extension modules in a folder: `.ts` files, except tests and files starting with `_`. A missing folder has none. */
function moduleFiles(directory: string): string[] {
    try {
        return readdirSync(directory).filter(
            (file) => file.endsWith(".ts") && !file.endsWith(".test.ts") && !file.startsWith("_"),
        );
    } catch {
        return [];
    }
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
    /** Relative TypeScript imports of the latest attempt, including an attempt that failed in a helper. */
    readonly #helpers = new Map<
        string,
        { version: string; stamps: Map<string, string | undefined> }
    >();
    /** The folder of each file's latest load: its removal from that folder takes that version away. */
    readonly #sources = new Map<string, string>();
    /** Each module file's stamp at its latest load (`stampOf`): an event that leaves the file so loads nothing. */
    readonly #stamps = new Map<string, string | undefined>();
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
    #closed = false;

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
            notify?: (level: "info" | "warning" | "error", message: string) => void;
            /** How long a load may take; tests make it short. */
            loadLimitMs?: number;
            /** Called after a module whose extensions go to PiP installs, goes, or stops sending them there. */
            pipChanged?: () => void;
        } = {},
    ) {
        this.#registry = registry;
        this.#host = host;
        this.#builtIn = folders.builtIn;
        this.#choice = choice;
        this.#webs = options.webs ?? new ExtensionWebs();
        this.#notify = options.notify ?? ((level, message) => host.notice(level, message));
        this.#loadLimitMs = options.loadLimitMs ?? LOAD_LIMIT_MS;
        this.#pipChanged = options.pipChanged ?? (() => {});
        this.#webs.clientChanged = () => this.#tellStatus();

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
                (file, version, path) => {
                    const graph = this.#helpers.get(file);

                    // Imports after a reload or removal still belong to their original version, not to its successor.
                    if (graph?.version !== version || graph.stamps.has(path)) {
                        return;
                    }

                    graph.stamps.set(path, stampOf(path));

                    if (!this.#watchers.has(dirname(path))) {
                        this.#syncWatches();
                    }
                },
            );
        }
    }

    /** Every module, built-in ones first in install order. A drop-in with a built-in's name is left out. */
    #modules(): Module[] {
        const present = moduleFiles(this.#builtIn);
        const builtIn = [
            ...ORDER.filter((file) => present.includes(file)),
            ...present.filter((file) => !ORDER.includes(file)).sort(),
        ];
        const dropIns = this.#dropIn === undefined ? [] : moduleFiles(this.#dropIn).sort();

        return [
            ...builtIn.map((file) => ({
                file,
                directory: this.#builtIn,
                source: "built-in" as const,
            })),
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
        return (
            REQUIRED.has(module.file) ||
            (this.#choice(module.file) ??
                (module.source === "built-in" && !OFF_BY_DEFAULT.has(module.file)))
        );
    }

    /** Say how each drop-in stands in the drop-in folder, once for a burst of changes (`dropin-status.ts`). */
    #tellStatus(): void {
        const folder = this.#dropIn;

        if (folder === undefined || this.#closed) {
            return;
        }

        clearTimeout(this.#statusTimer);
        this.#statusTimer = setTimeout(() => {
            const status: Record<string, DropInStatus> = {};

            for (const module of this.#modules().filter((each) => each.source === "drop-in")) {
                status[module.file] = statusOf({
                    enabled: this.#isOn(module),
                    running: this.#installed.has(module.file),
                    error: this.#errors.get(module.file),
                    triedAt: this.#tried.get(module.file),
                    browser: this.#browserOf(module.file),
                });
            }

            writeStatus(folder, status);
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
            module?.source !== "drop-in" ||
            !this.#installed.has(file) ||
            report.url !== this.#clientUrl(file)
        ) {
            return false;
        }

        const said = this.#browserOf(file);
        const at = Date.now();

        if ("loaded" in report) {
            if (said === undefined || report.recovered) {
                this.#browser.set(file, { url: report.url, failures: [], at });
                this.#tellStatus();
            }

            return true;
        }

        const { failure, place } = report;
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

            try {
                await this.#load(
                    module.file,
                    false,
                    Math.max(spent, Date.now() + this.#loadLimitMs / 15),
                );
            } catch (error) {
                if (error instanceof Overtaken) {
                    continue;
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
            await this.reload(file);

            return;
        }

        this.#uninstall(file);
    }

    #uninstall(file: string): void {
        // A load still running for it installs nothing.
        this.#generation(file);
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
        this.#tried.delete(file);
        this.#browser.delete(file);
        this.#tellStatus();

        if (this.#pip.delete(file)) {
            this.#pipChanged();
        }
    }

    /**
     * Import a module again and install what it builds. When a newer load (or turning the module off) overtakes this
     * one, it installs nothing and answers what is installed: the newer one reports for itself.
     */
    async reload(file: string): Promise<Extension[]> {
        return (await this.#reload(file)) ?? this.#installed.get(file) ?? [];
    }

    /** `reload`, answering nothing when a newer load overtook this one. */
    async #reload(file: string): Promise<Extension[] | undefined> {
        try {
            return await this.#load(file, true);
        } catch (error) {
            if (error instanceof Overtaken) {
                return undefined;
            }

            this.#errors.set(file, describe(error));

            throw error;
        } finally {
            this.#tellStatus();
        }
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

            return {
                file,
                title: titleOf(file),
                source: module.source,
                ...(module.source === "drop-in" ? { path: join(module.directory, file) } : {}),
                summary: summary(join(module.directory, file)),
                enabled: this.#isOn(module),
                required: REQUIRED.has(file),
                ...(this.#pip.has(file) ? { pip: true } : {}),
                extensions: (this.#installed.get(file) ?? []).map(declared),
                ...(web === undefined ? {} : { web }),
                ...(error === undefined ? {} : { error }),
            };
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

    async #load(file: string, cacheBust: boolean, until?: number): Promise<Extension[]> {
        const module = this.#module(file);

        if (module === undefined) {
            throw new Error(`There is no extension module ${file}`);
        }

        // Nothing loads once the server stops, and a module that is off never runs: the name may lead to the other
        // folder's module by now (a built-in removed while the server starts leaves its drop-in), whose choice counts.
        if (this.#closed || !this.#isOn(module)) {
            throw new Overtaken(file);
        }

        const generation = this.#generation(file);
        // Its own limit, or less when the server's start has spent the shared one.
        const deadline = Math.min(Date.now() + this.#loadLimitMs, until ?? Infinity);

        this.#sources.set(file, module.directory);
        this.#tried.set(file, Date.now());
        this.#stamps.set(file, stampOf(join(module.directory, file)));

        try {
            return await this.#build(module, generation, cacheBust, deadline);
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
        }
    }

    async #build(
        module: Module,
        generation: number,
        cacheBust: boolean,
        deadline: number,
    ): Promise<Extension[]> {
        const { file } = module;
        // An address for this load alone, even in the same millisecond. Drop-ins always get a fresh helper graph,
        // also when a second loader opens the same folder in this process.
        const version = `${Date.now()}-${++imports}`;
        let url: string;

        if (module.source === "drop-in") {
            this.#helpers.set(file, { version, stamps: new Map() });
            url = dropInEntry(module.directory, file, version);
        } else {
            this.#helpers.delete(file);
            url =
                pathToFileURL(join(module.directory, file)).href +
                (cacheBust ? `?v=${version}` : "");
        }

        const loaded = (await this.#within(import(url), deadline, file)) as ExtensionModule;

        // The import can take a while (a module may wait at its top level): the module may be off by now, or edited.
        this.#stillLatest(file, generation);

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
        const { part, web } = this.#webs.stage(file, module.directory, titleOf(file));
        let committed = false;

        try {
            const returned = loaded.default(this.#host, web) as unknown;
            // An async default export: it may register until it settles.
            const built = isThenable(returned)
                ? await this.#within(Promise.resolve(returned), deadline, file)
                : returned;

            this.#stillLatest(file, generation);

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

            if (module.source === "drop-in") {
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
            const installed =
                module.source === "drop-in" ? extensions.map(keepsContent) : extensions;

            this.#webs.check(part);
            this.#replace(installed, this.#installed.get(file) ?? []);
            this.#installed.set(file, installed);
            this.#errors.delete(file);
            this.#webs.commit(
                part,
                installed.flatMap((extension) => declared(extension).tools),
            );
            committed = true;

            // PiP's list changes when this version sends its extensions there, or the one before did.
            if (this.#pip.delete(file) || pip === true) {
                if (pip === true) {
                    this.#pip.add(file);
                }

                this.#pipChanged();
            }

            return installed;
        } finally {
            if (!committed) {
                this.#webs.discard(part);
            }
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
     * replace that one. Throws before anything is installed, so a version that loaded before keeps running.
     */
    #checkNames(file: string, extensions: readonly Extension[]): void {
        const owners = new Map<string, string>();
        const tools = new Map<string, string>();

        for (const [other, installed] of this.#installed) {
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
            if (RESERVED_EXTENSIONS.test(extension.name)) {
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
                if (BUILT_IN_TOOLS.has(tool.name)) {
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

        if (directory !== this.#builtIn && (directory !== this.#dropIn || file.startsWith("_"))) {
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
        const key = `${directory}\0${file}`;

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
        const helpers = this.#helpers.get(file)?.stamps;

        if (
            this.#stamps.has(file) &&
            this.#stamps.get(file) === stampOf(join(directory, file)) &&
            (helpers === undefined ||
                ![...helpers].some(([path, stamp]) => helperChanged(path, stamp)))
        ) {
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
function keepsContent(extension: Extension): Extension {
    if (extension.tools === undefined) {
        return extension;
    }

    const tools = extension.tools.map((tool) =>
        withValues(tool, {
            execute: async (...args: Parameters<typeof tool.execute>) => {
                const result = await tool.execute(...args);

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

/** A module's title in the Extensions sheet: a built-in's own, or a drop-in's file name. */
function titleOf(file: string): string {
    return TITLES[file] ?? file.replace(/\.ts$/, "");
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
