import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { APP_ROOT } from "./api/app-root.ts";
import type { SavedLayouts } from "./layout-profiles.ts";
import { shippedPlugins } from "./plugin-metadata.ts";

/** The repository root: `web/` and `src/` live here, and `node_modules/` too, except in an npx or local install. */
export { APP_ROOT };

/**
 * The node_modules folder with the package `name`, as Node looks for it from `from`: Pi Pocket's own, or one above
 * it, where npm puts Pi Pocket's packages in an npx or local install. Pi Pocket's own when none has it.
 */
export function modulesWith(name: string, from = APP_ROOT): string {
    for (let folder = from; ;) {
        const modules = basename(folder) === "node_modules" ? folder : join(folder, "node_modules");

        if (existsSync(join(modules, name, "package.json"))) {
            return modules;
        }

        const parent = dirname(folder);

        if (parent === folder) {
            return join(from, "node_modules");
        }

        folder = parent;
    }
}

/** Where Pi Pocket keeps its database, users, uploads, and logs. */
export function dataDir(): string {
    return process.env.PI_POCKET_DIR ?? join(homedir(), ".pi-pocket");
}

/** owner: everything. guest: steers Pi (which can run commands here). viewer: reads, chats, and reacts, never steers. */
export type Role = "owner" | "guest" | "viewer";

/** Whom a module reaches, and the names it has. An edit of it gets no more without the owner's yes (`module-edits.ts`). */
export interface ModuleReach {
    /** By method and path: `GET tags`. */
    routes: Record<string, "owner" | "steer" | "view">;
    client?: "owner" | "steer" | "view";
    transcript?: true;
    editor?: true;
    screens?: true;
    /** It draws public pages. */
    page: boolean;
    pip: boolean;
    /** Those that guests can run too: `conversation /name`. */
    commands: string[];
    extensions: string[];
    tools: string[];
    /** Edits of what the server runs, not only of the browser's part. */
    server: boolean;
    /** Its agent entry (`web.agentFacet`): the services it uses, and whether it runs in subagents too. */
    facet?: { services: string[]; subagents?: true };
    /** Its store's quota in MiB (`web.store`, the manifest's `data.quotaMiB`). */
    quotaMiB?: number;
    /** The service that it provides (`web.provide`): its capability, else the module's name. */
    provides?: string;
}

/** The owner's edit of one of the app's own modules (`module-edits.ts`): having one is their yes to it. */
export interface ModuleEditChoice {
    /** The digest of what runs; absent while the installed version does. */
    revision?: string;
    /** The edited versions before it, oldest first. */
    undo: string[];
    /** Saved source of the last edit that had to be reapplied. Not a runnable Undo target. */
    previousHeld?: string;
    reach: ModuleReach;
    /** Who allowed it, and when it was chosen. */
    by: string;
    at: number;
    /** No tab of the owner has loaded its browser part yet. */
    trial?: true;
    /** Why the installed version runs all the same. */
    held?: string;
}

type ModuleSettings = Record<string, Record<string, string | number | boolean>>;

export interface User {
    id: string;
    name: string;
    role: Role;
    /** sha256 of the user's login token; the token itself is only kept for the owner. */
    tokenHash: string;
    /** Changes when sign-out cannot persist revocation in the push store. */
    pushGeneration?: string;
    createdAt: number;
    lastSeen?: number;
    /** Conversation ids of the only sessions this person may open; absent means every session. */
    sessions?: string[];
    /**
     * The Cloudflare quick tunnel host (`abc-def.trycloudflare.com`) this person's device signed in through. Its sign-in
     * cookie works only there, and each tunnel gets a new address, so they are removed once that tunnel is gone.
     */
    tunnel?: string;
    /** The most Pi may spend for this person, in dollars; never for the owner. */
    budget?: number;
    /** When their profile picture was set (`avatars.ts`); absent means they have none. */
    avatar?: number;
    /**
     * Tiled windows start off for them, until they turn them on in a browser (`theme.js`). Set when a person is made;
     * absent in people made before 0.37.0 had this, so an update moves nothing for them.
     */
    tilingOff?: boolean;
    /** Personal display choices for extension clients. Not in hello or the owner's extensionSettings. */
    extensionPreferences?: ModuleSettings;
    /** Personal appearance snapshots. Never part of the people list or a module's settings. */
    savedLayouts?: SavedLayouts;
}

/** Who is signed in, as `hello` says it to a tab, and as the app page carries it (`serveApp`). */
export function helloUser(user: User) {
    return {
        id: user.id,
        name: user.name,
        role: user.role,
        ...(user.sessions === undefined ? {} : { sessions: user.sessions.map(Number) }),
        ...(user.tilingOff ? { tilingOff: true } : {}),
    };
}

/** An invite not yet used, kept by its code's sha256 (the code itself is only shown to whoever made it). */
export interface StoredInvite {
    codeHash: string;
    role: Role;
    /** The one session it is for; absent means every session. Never set for an owner invite. */
    session?: string;
    expiresAt: number;
    /** Who made it: it works only while they may still invite. */
    createdBy: string;
}

/** The theme (a theme folder's id, or "pocket") and the colors ("desktop", a palette's id, or a folder's) a browser
 * starts with until its person chooses. */
export interface ThemeDefault {
    look: string;
    colors: string;
}
export interface ModelChoice {
    provider: string;
    modelId: string;
    thinkingLevel?: string;
}

export interface WorktreeAutoCleanupConfig {
    enabled: boolean;
    idleDays: number;
}

export const DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS = 30;
export const MIN_WORKTREE_AUTO_CLEANUP_DAYS = 7;
export const MAX_WORKTREE_AUTO_CLEANUP_DAYS = 365;

export const DEFAULT_WORKTREE_CLEANUP_DELAY_HOURS = 2;
/** 0 is at once. The app offers 0, 2, 24, and 168; the others are choices of 0.36.0 that a config may still have. */
export const WORKTREE_CLEANUP_DELAY_CHOICES = [0, 1, 2, 4, 12, 24, 168] as const;

export { afterLabel } from "./api/agents.ts";

export function isValidWorktreeAutoCleanupDays(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= MIN_WORKTREE_AUTO_CLEANUP_DAYS &&
        value <= MAX_WORKTREE_AUTO_CLEANUP_DAYS
    );
}

export function isValidWorktreeCleanupDelayHours(
    value: unknown,
): value is (typeof WORKTREE_CLEANUP_DELAY_CHOICES)[number] {
    return (
        typeof value === "number" &&
        Number.isInteger(value) &&
        (WORKTREE_CLEANUP_DELAY_CHOICES as readonly number[]).includes(value)
    );
}

/** The exact entry turned on for a transformation, not a history of who used it. */
export type ExtensionActivation = { transformation: string; entry: string };

interface PocketConfig {
    version: 1;
    /** Printed in the login URL at every start. Keep this file private. */
    ownerToken: string;
    users: User[];
    /** Invites not yet used: kept here so one that lasts a day or a week outlives a restart. */
    invites?: StoredInvite[];
    lastModel?: ModelChoice;
    /** The model and thinking level new sessions start with, as the owner chose; absent: the last one picked. */
    defaultModel?: ModelChoice;
    /** The theme and colors of browsers that have not chosen their own (`theme.js`), as the owner chose; absent: Pocket. */
    themeDefault?: ThemeDefault;
    /** Extension modules (file names in `src/server/extensions/`) the owner turned off. */
    disabledExtensions?: string[];
    /** Extension modules enabled at profile creation or by the owner; overrides the loader's defaults. */
    enabledExtensions?: string[];
    extensionActivations?: Record<string, ExtensionActivation>;
    /**
     * The owner's choice of "Let Pi update this app" (design §2.4 rule 7, owner's decision 1), by the app's key. Absent:
     * the default, on for a local app and off for one from npm, the gallery or a build (`customizations.ts`). It never
     * covers a new member, new third-party bytes or a wider power. An older Pi Pocket ignores it.
     */
    piUpdates?: Record<string, boolean>;
    /**
     * The digest of each app member's files that the owner approved last (`dropInDigest`), by file: a direct save or
     * a start that finds other files holds the member for a card (design §2.4 rule 7). An older Pi Pocket ignores it.
     */
    approvedDigests?: Record<string, string>;
    /**
     * The powers that the manifest of the files in `approvedDigests` asks for (`manifestPowers`), by file: a direct save
     * or a start that asks for more waits for a card, also with "Let Pi update this app" on. An older Pi Pocket ignores
     * it.
     */
    approvedPowers?: Record<string, string[]>;
    /**
     * What the version that the owner approved last reaches (`ModuleReach`), by drop-in file: a version that loads with
     * no card and reaches further is not published (design §2.4 rule 7). An older Pi Pocket ignores it.
     */
    approvedReach?: Record<string, ModuleReach>;
    /**
     * The one-time adoption is done: the first beta 5 start recorded the reach of each drop-in that ran (beta 4 had it
     * on). From then on a missing record means "not approved", also at a start. Written after all the records.
     */
    approvalsAdopted?: true;
    /**
     * The drop-ins that beta 4 had on, with the digest of their files, written once before any load of the first beta 5
     * start: only these, with these very bytes, are adopted (`approvalsAdopted`). A retry uses the same list.
     */
    adoptionCandidates?: Record<string, string>;
    /** The owner's edits of the app's own modules, by file. An older Pi Pocket ignores it, and runs the installed ones. */
    moduleEdits?: Record<string, ModuleEditChoice>;
    /**
     * True in profiles made since 0.37.0: a module with no saved choice is off, also a built-in one that a later version
     * adds. Absent in older profiles, where the loader's defaults apply.
     */
    cleanSlate?: boolean;
    /** The first-run walkthrough: waiting for the owner, or finished. Absent in older profiles: it never opens by itself. */
    onboarding?: Onboarding;
    /** "others": a guest cannot allow a risky call that their own message led to. Absent: anyone who can steer may. */
    approvals?: ApprovalRule;
    /** The tokens of context above which PiP compacts itself once idle; 0: only as sessions do. Absent: the default. */
    pipCompactAt?: number;
    /** Optional per-model auto-compaction thresholds for ordinary sessions (`provider/modelId` → tokens). */
    modelAutoCompactAt?: Record<string, number>;
    /**
     * The models (`provider/modelId`) Pi may start subagents on, as the owner allowed them.
     * Absent or empty: none, and subagents always run on their session's model.
     */
    subagentModels?: string[];
    /**
     * The classifier model (`provider/modelId`) modules use when their own setting is empty, as the owner chose it in
     * Providers. Absent: none chosen, and the classifier features do nothing.
     */
    classifierModel?: string;
    /** The most hours a run waits for a model's limit to clear (`limit-gate.ts`); 0: it does not wait. Absent: 6. */
    limitWaitHours?: number;
    /**
     * The owner's values for the settings extension modules declare (`web.settings`), by module and setting name. A
     * setting with no value here has its default. Since 0.22.0; an older Pi Pocket ignores it.
     */
    extensionSettings?: ModuleSettings;
    /**
     * Opt-in automatic cleanup of idle, clean, Pocket-owned archived session worktrees (`session-cleanup.ts`).
     * Disabled by default; an older Pi Pocket ignores it.
     */
    worktreeAutoCleanup?: WorktreeAutoCleanupConfig;
    /** Whether Pocket may create new managed git worktrees. Absent (default): true. */
    worktreesEnabled?: boolean;
    /**
     * Whether linked workers' own worktrees go by themselves after their lead accepts or archives them, or the owner
     * archives them. Separate from `worktreeAutoCleanup`. Absent (default): true.
     */
    worktreeCleanupOnComplete?: boolean;
    /**
     * Hours of inactivity after explicit acceptance or manual archive before releasing a clean finished worker's
     * worktree (`WORKTREE_CLEANUP_DELAY_CHOICES`). Absent (default): 2.
     */
    worktreeCleanupDelayHours?: number;
    /**
     * Monotonic generation incremented whenever the owner disables `worktreeCleanupOnComplete`. Persisted so a prior
     * release handoff can never be replayed after a rapid off/on toggle or restart.
     */
    worktreeCleanupOnCompleteGen?: number;
}

export type Onboarding = "pending" | "done";

/** The hours a run waits for a model's limit to clear, until the owner says otherwise. */
export const DEFAULT_LIMIT_WAIT_HOURS = 6;

/** Who may allow a risky tool call: anyone who can steer, or (for guests) only someone other than who asked. */
export type ApprovalRule = "anyone" | "others";

function newToken(): string {
    return randomBytes(24).toString("base64url");
}

function hashToken(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}

function sameHash(a: string, b: string): boolean {
    const left = Buffer.from(a, "hex");
    const right = Buffer.from(b, "hex");

    return left.length === right.length && timingSafeEqual(left, right);
}

/** The most invites one person keeps live at once. */
export const MAX_INVITES = 50;

/** `config.json` in the data directory, written atomically with mode 0600. */
export class ConfigStore {
    readonly file: string;
    #config: PocketConfig;

    constructor(directory: string) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, "config.json");

        if (existsSync(this.file)) {
            const text = readFileSync(this.file, "utf8");

            try {
                this.#config = JSON.parse(text) as PocketConfig;
            } catch {
                // The error of `JSON.parse` quotes the file, which has the owner's token.
                throw new Error(`${this.file} is damaged: it is not valid JSON.`);
            }
        } else {
            const ownerToken = newToken();

            this.#config = {
                version: 1,
                ownerToken,
                // New profiles only: without these fields, an existing profile keeps its old meaning.
                cleanSlate: true,
                onboarding: "pending",
                enabledExtensions: ["updates.ts"],
                users: [
                    {
                        id: randomUUID(),
                        name: "Owner",
                        role: "owner",
                        tokenHash: hashToken(ownerToken),
                        createdAt: Date.now(),
                        tilingOff: true,
                    },
                ],
            };
            this.save();
        }
    }

    get ownerToken(): string {
        return this.#config.ownerToken;
    }

    get users(): readonly User[] {
        return this.#config.users;
    }

    get lastModel(): ModelChoice | undefined {
        return this.#config.lastModel;
    }

    set lastModel(choice: ModelChoice | undefined) {
        this.#config.lastModel = choice;
        this.save();
    }

    get themeDefault(): ThemeDefault | undefined {
        return this.#config.themeDefault;
    }

    set themeDefault(choice: ThemeDefault | undefined) {
        if (choice === undefined) {
            delete this.#config.themeDefault;
        } else {
            this.#config.themeDefault = choice;
        }

        this.save();
    }

    get defaultModel(): ModelChoice | undefined {
        return this.#config.defaultModel;
    }

    set defaultModel(choice: ModelChoice | undefined) {
        if (choice === undefined) {
            delete this.#config.defaultModel;
        } else {
            this.#config.defaultModel = choice;
        }

        this.save();
    }

    /** The owner's values for a module's settings (`web.settings`): a copy, by name. */
    extensionSettings(module: string): Record<string, string | number | boolean> {
        return { ...(this.#config.extensionSettings?.[module] ?? {}) };
    }

    /** The modules the owner set values for, on or off. */
    extensionSettingModules(): string[] {
        return Object.keys(this.#config.extensionSettings ?? {});
    }

    /** Keep a module's values, all of them at once; none drops its entry. */
    setExtensionSettings(module: string, values: ModuleSettings[string]): void {
        this.#saveModuleValues(this.#config, "extensionSettings", module, values);
    }

    setExtensionPreferences(user: User, module: string, values: ModuleSettings[string]): void {
        this.#saveModuleValues(user, "extensionPreferences", module, values);
    }

    #saveModuleValues(
        target: { extensionSettings?: ModuleSettings; extensionPreferences?: ModuleSettings },
        key: "extensionSettings" | "extensionPreferences",
        module: string,
        values: ModuleSettings[string],
    ): void {
        const before = target[key];
        const all = { ...before };

        if (Object.keys(values).length === 0) {
            delete all[module];
        } else {
            all[module] = { ...values };
        }

        if (Object.keys(all).length === 0) {
            delete target[key];
        } else {
            target[key] = all;
        }

        try {
            this.save();
        } catch (error) {
            target[key] = before;

            throw error;
        }
    }

    /** The owner's choice of when PiP compacts itself (`pip-compact.ts`); undefined: its default. */
    get pipCompactAt(): number | undefined {
        return this.#config.pipCompactAt;
    }

    set pipCompactAt(tokens: number | undefined) {
        if (tokens === undefined) {
            delete this.#config.pipCompactAt;
        } else {
            this.#config.pipCompactAt = tokens;
        }

        this.save();
    }

    /** Optional per-model auto-compaction thresholds for ordinary sessions (`provider/modelId` → tokens). */
    get modelAutoCompactAt(): Readonly<Record<string, number>> {
        const raw = this.#config.modelAutoCompactAt;

        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return {};
        }

        const out: Record<string, number> = {};

        for (const [spec, tokens] of Object.entries(raw)) {
            const key = spec.trim();
            const slash = key.indexOf("/");

            if (
                slash > 0 &&
                slash < key.length - 1 &&
                typeof tokens === "number" &&
                Number.isSafeInteger(tokens) &&
                tokens > 0
            ) {
                out[key] = tokens;
            }
        }

        return out;
    }

    setModelAutoCompactAt(model: string, tokens: number | undefined): void {
        const key = model.trim();
        const next: Record<string, number> = { ...this.modelAutoCompactAt };

        if (tokens === undefined) {
            delete next[key];
        } else {
            next[key] = tokens;
        }

        if (Object.keys(next).length === 0) {
            delete this.#config.modelAutoCompactAt;
        } else {
            this.#config.modelAutoCompactAt = next;
        }

        this.save();
    }

    /** The models Pi may start subagents on (`provider/modelId`); empty: none. */
    get subagentModels(): readonly string[] {
        const models = this.#config.subagentModels;

        // Read from a file people may have edited: only provider/modelId strings count.
        return Array.isArray(models)
            ? models
                  .filter((each) => typeof each === "string")
                  .map((each) => each.trim())
                  .filter((each) => each.indexOf("/") > 0)
            : [];
    }

    set subagentModels(models: readonly string[]) {
        if (models.length === 0) {
            delete this.#config.subagentModels;
        } else {
            this.#config.subagentModels = [...models];
        }

        this.save();
    }

    /** The owner's shared classifier model (`provider/modelId`); undefined: none chosen. */
    get classifierModel(): string | undefined {
        const model = this.#config.classifierModel;

        // Read from a file people may have edited: only a provider/modelId string counts.
        return typeof model === "string" && model.indexOf("/") > 0 ? model.trim() : undefined;
    }

    set classifierModel(model: string | undefined) {
        if (model === undefined) {
            delete this.#config.classifierModel;
        } else {
            this.#config.classifierModel = model;
        }

        this.save();
    }

    /** How many hours a run waits for a limit to clear, at most; 0: not at all. */
    get limitWaitHours(): number {
        const hours = this.#config.limitWaitHours;

        return typeof hours === "number" && Number.isFinite(hours) && hours >= 0
            ? Math.min(hours, 24)
            : DEFAULT_LIMIT_WAIT_HOURS;
    }

    set limitWaitHours(hours: number) {
        if (hours === DEFAULT_LIMIT_WAIT_HOURS) {
            delete this.#config.limitWaitHours;
        } else {
            this.#config.limitWaitHours = Math.min(Math.max(hours, 0), 24);
        }

        this.save();
    }

    get approvalRule(): ApprovalRule {
        return this.#config.approvals ?? "anyone";
    }

    set approvalRule(rule: ApprovalRule) {
        if (rule === "anyone") {
            delete this.#config.approvals;
        } else {
            this.#config.approvals = rule;
        }

        this.save();
    }

    /** Opt-in automatic cleanup of clean, idle, Pocket-owned archived worktrees. Fails closed to disabled. */
    get worktreeAutoCleanup(): WorktreeAutoCleanupConfig {
        const raw = this.#config.worktreeAutoCleanup;

        if (raw === undefined || typeof raw !== "object" || raw === null || Array.isArray(raw)) {
            return { enabled: false, idleDays: DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS };
        }

        if (typeof raw.enabled !== "boolean" || !isValidWorktreeAutoCleanupDays(raw.idleDays)) {
            return { enabled: false, idleDays: DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS };
        }

        return {
            enabled: raw.enabled,
            idleDays: raw.idleDays,
        };
    }

    set worktreeAutoCleanup(next: WorktreeAutoCleanupConfig) {
        if (typeof next.enabled !== "boolean" || !isValidWorktreeAutoCleanupDays(next.idleDays)) {
            throw new RangeError(
                `worktreeAutoCleanup must have a boolean enabled flag and an integer idleDays from ${MIN_WORKTREE_AUTO_CLEANUP_DAYS} to ${MAX_WORKTREE_AUTO_CLEANUP_DAYS}.`,
            );
        }

        const { enabled, idleDays } = next;

        if (!enabled && idleDays === DEFAULT_WORKTREE_AUTO_CLEANUP_DAYS) {
            delete this.#config.worktreeAutoCleanup;
        } else {
            this.#config.worktreeAutoCleanup = { enabled, idleDays };
        }

        this.save();
    }

    get worktreesEnabled(): boolean {
        const raw = this.#config.worktreesEnabled;

        return raw === undefined ? true : raw === true;
    }

    set worktreesEnabled(enabled: boolean) {
        if (enabled) {
            delete this.#config.worktreesEnabled;
        } else {
            this.#config.worktreesEnabled = false;
        }

        this.save();
    }

    get worktreeCleanupOnComplete(): boolean {
        const raw = this.#config.worktreeCleanupOnComplete;

        return raw === undefined ? true : raw === true;
    }

    /** Policy generation for completion-release handoffs; corrupt values return -1 (fail-closed mismatch). */
    get worktreeCleanupOnCompleteGeneration(): number {
        const raw = this.#config.worktreeCleanupOnCompleteGen;

        if (raw === undefined) {
            return 0;
        }

        return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : -1;
    }

    set worktreeCleanupOnComplete(enabled: boolean) {
        if (enabled) {
            delete this.#config.worktreeCleanupOnComplete;
        } else {
            const current = this.worktreeCleanupOnCompleteGeneration;

            this.#config.worktreeCleanupOnComplete = false;
            this.#config.worktreeCleanupOnCompleteGen = current >= 0 ? current + 1 : 1;
        }

        this.save();
    }

    get worktreeCleanupDelayHours(): number {
        const raw = this.#config.worktreeCleanupDelayHours;

        return isValidWorktreeCleanupDelayHours(raw) ? raw : DEFAULT_WORKTREE_CLEANUP_DELAY_HOURS;
    }

    set worktreeCleanupDelayHours(hours: number) {
        if (!isValidWorktreeCleanupDelayHours(hours)) {
            throw new RangeError(
                `worktreeCleanupDelayHours must be one of ${WORKTREE_CLEANUP_DELAY_CHOICES.join(", ")}.`,
            );
        }

        if (hours === DEFAULT_WORKTREE_CLEANUP_DELAY_HOURS) {
            delete this.#config.worktreeCleanupDelayHours;
        } else {
            this.#config.worktreeCleanupDelayHours = hours;
        }

        this.save();
    }

    get disabledExtensions(): readonly string[] {
        return this.#config.disabledExtensions ?? [];
    }

    get enabledExtensions(): readonly string[] {
        return this.#config.enabledExtensions ?? [];
    }

    /** Where the first-run walkthrough stands; undefined in a profile older than it. */
    get onboarding(): Onboarding | undefined {
        const state = this.#config.onboarding;

        // Read from a file people may have edited.
        return state === "pending" || state === "done" ? state : undefined;
    }

    set onboarding(state: Onboarding) {
        const before = { ...this.#config };

        this.#config.onboarding = state;
        this.#saveOrRestore(before);
    }

    /**
     * Whether a module is on or off by the owner's choice. Without a choice: off in a clean-slate profile, and undefined
     * in an older one, or for one of the app's own that starts on in every profile (`plugin.json`), so its default applies.
     */
    extensionChoice(file: string): boolean | undefined {
        if (this.#config.disabledExtensions?.includes(file)) {
            return false;
        }

        if (this.#config.enabledExtensions?.includes(file)) {
            return true;
        }

        return this.#config.cleanSlate === true && !shippedPlugins.startsOn(file, true)
            ? false
            : undefined;
    }

    get moduleEdits(): Readonly<Record<string, ModuleEditChoice>> {
        return this.#config.moduleEdits ?? {};
    }

    setModuleEdit(file: string, choice: ModuleEditChoice | undefined): void {
        const before = { ...this.#config };
        const { [file]: _, ...others } = this.moduleEdits;
        const edits = choice === undefined ? others : { ...others, [file]: choice };

        if (Object.keys(edits).length === 0) {
            delete this.#config.moduleEdits;
        } else {
            this.#config.moduleEdits = edits;
        }

        this.#saveOrRestore(before);
    }

    get extensionActivations(): Readonly<Record<string, ExtensionActivation>> {
        return this.#config.extensionActivations ?? {};
    }

    /** The owner's own choice of "Let Pi update this app" for the app with this key, or undefined: the default. */
    piUpdates(key: string): boolean | undefined {
        return this.#config.piUpdates?.[key];
    }

    /** The digest of the files of an app member that the owner approved last, if any. */
    approvedDigest(file: string): string | undefined {
        return this.#config.approvedDigests?.[file];
    }

    /** All that is kept of a drop-in's approval (digest, powers, reach), to put it back as it was (`restoreApproval`). */
    approvalOf(file: string): {
        digest: string | undefined;
        powers: string[] | undefined;
        reach: ModuleReach | undefined;
    } {
        return {
            digest: this.#config.approvedDigests?.[file],
            powers: this.#config.approvedPowers?.[file],
            reach: this.#config.approvedReach?.[file],
        };
    }

    /** Put a drop-in's approval back as `approvalOf` read it: a value that was not there goes. */
    restoreApproval(file: string, approval: ReturnType<ConfigStore["approvalOf"]>): void {
        const before = { ...this.#config };

        const put = <T>(all: Record<string, T> | undefined, value: T | undefined) => {
            const { [file]: _, ...others } = all ?? {};

            return value === undefined ? others : { ...others, [file]: value };
        };

        this.#config.approvedDigests = put(this.#config.approvedDigests, approval.digest);
        this.#config.approvedPowers = put(this.#config.approvedPowers, approval.powers);
        this.#config.approvedReach = put(this.#config.approvedReach, approval.reach);
        this.#saveOrRestore(before);
    }

    /**
     * A version went live: its digest, its powers and (when known) its reach are the approved baseline now, in 1 write.
     */
    setApproval(
        file: string,
        digest: string,
        powers: string[] | undefined,
        reach: ModuleReach | undefined,
    ): void {
        const before = { ...this.#config };
        const { [file]: _, ...others } = this.#config.approvedPowers ?? {};

        this.#config.approvedDigests = { ...this.#config.approvedDigests, [file]: digest };
        this.#config.approvedPowers = powers === undefined ? others : { ...others, [file]: powers };

        if (reach !== undefined) {
            this.#config.approvedReach = { ...this.#config.approvedReach, [file]: reach };
        }

        this.#saveOrRestore(before);
    }

    /** Whether the one-time adoption of what ran before beta 5 is done (`approvalsAdopted`). */
    approvalsAdopted(): boolean {
        return this.#config.approvalsAdopted === true;
    }

    /** The digest that a drop-in had at the first beta 5 start, if it is a candidate for the one-time adoption. */
    adoptionCandidate(file: string): string | undefined {
        return this.#config.adoptionCandidates?.[file];
    }

    /** Write the candidates of the one-time adoption, once: a list that exists stays as it is. */
    setAdoptionCandidates(candidates: Record<string, string>): void {
        if (this.#config.adoptionCandidates !== undefined || this.#config.approvalsAdopted === true) {
            return;
        }

        const before = { ...this.#config };

        this.#config.adoptionCandidates = candidates;
        this.#saveOrRestore(before);
    }

    setApprovalsAdopted(): void {
        if (this.#config.approvalsAdopted === true) {
            return;
        }

        const before = { ...this.#config };

        this.#config.approvalsAdopted = true;
        this.#saveOrRestore(before);
    }

    /** What the version of a drop-in that the owner approved last reaches, if known. */
    approvedReach(file: string): ModuleReach | undefined {
        return this.#config.approvedReach?.[file];
    }

    setApprovedReach(file: string, reach: ModuleReach): void {
        if (JSON.stringify(this.#config.approvedReach?.[file]) === JSON.stringify(reach)) {
            return;
        }

        const before = { ...this.#config };

        this.#config.approvedReach = { ...this.#config.approvedReach, [file]: reach };
        this.#saveOrRestore(before);
    }

    /** The powers of those files' manifest, if known: none when they could not be read. */
    approvedPowers(file: string): readonly string[] | undefined {
        const powers = this.#config.approvedPowers?.[file];

        return Array.isArray(powers) ? powers : undefined;
    }

    setApprovedDigest(file: string, digest: string, powers: string[] | undefined): void {
        if (
            this.#config.approvedDigests?.[file] === digest &&
            JSON.stringify(this.#config.approvedPowers?.[file]) === JSON.stringify(powers)
        ) {
            return;
        }

        const before = { ...this.#config };
        const { [file]: _, ...others } = this.#config.approvedPowers ?? {};

        this.#config.approvedDigests = { ...this.#config.approvedDigests, [file]: digest };
        this.#config.approvedPowers = powers === undefined ? others : { ...others, [file]: powers };
        this.#saveOrRestore(before);
    }

    setPiUpdates(key: string, on: boolean): void {
        const before = { ...this.#config };

        this.#config.piUpdates = { ...this.#config.piUpdates, [key]: on };
        this.#saveOrRestore(before);
    }

    setExtensionEnabled(file: string, enabled: boolean, activation?: ExtensionActivation): void {
        const before = { ...this.#config };
        const disabled = new Set(this.#config.disabledExtensions ?? []);
        const turnedOn = new Set(this.#config.enabledExtensions ?? []);
        // Save the receipt in the same write as the switch. A later manual turn-on never inherits it.
        const { [file]: _, ...others } = this.#config.extensionActivations ?? {};

        if (enabled && activation) {
            others[file] = activation;
        }

        if (Object.keys(others).length) {
            this.#config.extensionActivations = others;
        } else {
            delete this.#config.extensionActivations;
        }

        if (enabled) {
            disabled.delete(file);
            turnedOn.add(file);
        } else {
            disabled.add(file);
            turnedOn.delete(file);
        }

        if (disabled.size === 0) {
            delete this.#config.disabledExtensions;
        } else {
            this.#config.disabledExtensions = [...disabled].sort();
        }

        if (turnedOn.size === 0) {
            delete this.#config.enabledExtensions;
        } else {
            this.#config.enabledExtensions = [...turnedOn].sort();
        }

        this.#saveOrRestore(before);
    }

    userByToken(token: string): User | undefined {
        const hash = hashToken(token);

        return this.#config.users.find((user) => sameHash(user.tokenHash, hash));
    }

    userById(id: string): User | undefined {
        return this.#config.users.find((user) => user.id === id);
    }

    pushCredential(id: string): string | undefined {
        const user = this.userById(id);

        return user?.tokenHash
            ? hashToken(`push:${user.tokenHash}:${user.pushGeneration ?? ""}`)
            : undefined;
    }

    revokeUserPush(id: string): void {
        const user = this.userById(id);

        if (user !== undefined) {
            const previous = user.pushGeneration;

            user.pushGeneration = randomUUID();

            try {
                this.save();
            } catch (error) {
                user.pushGeneration = previous;

                throw error;
            }
        }
    }

    addUser(name: string, role: Role, sessions?: string[]): { user: User; token: string } {
        const token = newToken();
        const user: User = {
            id: randomUUID(),
            name,
            role,
            tokenHash: hashToken(token),
            createdAt: Date.now(),
            tilingOff: true,
            ...(sessions === undefined ? {} : { sessions: [...sessions] }),
        };

        this.#config.users.push(user);
        this.save();

        return { user, token };
    }

    updateUser(
        id: string,
        patch: Partial<
            Pick<User, "name" | "lastSeen" | "role" | "sessions" | "tunnel" | "budget" | "avatar">
        >,
    ): void {
        const user = this.userById(id);

        if (user === undefined) {
            return;
        }

        // The owner stays the owner, and nobody else becomes one.
        if (patch.role !== undefined && (user.role === "owner" || patch.role === "owner")) {
            delete patch.role;
        }

        if ("sessions" in patch && user.role === "owner") {
            delete patch.sessions;
        }

        if ("budget" in patch && user.role === "owner") {
            delete patch.budget;
        }

        Object.assign(user, patch);

        if (user.sessions === undefined) {
            delete user.sessions;
        }

        if (user.budget === undefined) {
            delete user.budget;
        }

        if (user.avatar === undefined) {
            delete user.avatar;
        }

        this.save();
    }

    /** Remove someone (never the owner), and the invites they made, which could no longer be used. */
    removeUser(id: string): void {
        this.#config.users = this.#config.users.filter(
            (user) => user.id !== id || user.role === "owner",
        );

        if (!this.#config.users.some((user) => user.id === id)) {
            this.#config.invites = this.#config.invites?.filter(
                (invite) => invite.createdBy !== id,
            );
        }

        this.save();
    }

    /** Keep a new invite. A person keeps at most `MAX_INVITES` live: beyond that, their oldest ends. */
    addInvite(code: string, invite: Omit<StoredInvite, "codeHash">): void {
        this.#pruneInvites();
        const theirs = (this.#config.invites ?? []).filter(
            (each) => each.createdBy === invite.createdBy,
        );
        const ending = new Set(theirs.slice(0, Math.max(0, theirs.length - MAX_INVITES + 1)));

        this.#config.invites = [
            ...(this.#config.invites ?? []).filter((each) => !ending.has(each)),
            { codeHash: hashToken(code), ...invite },
        ];
        this.save();
    }

    /** A live invite by its code, or undefined when there is none or it expired. */
    invite(code: string): StoredInvite | undefined {
        this.#pruneInvites();
        const hash = hashToken(code);

        return this.#config.invites?.find((invite) => sameHash(invite.codeHash, hash));
    }

    /** Remove an invite, and say whether it was there (and live). */
    removeInvite(code: string): boolean {
        const found = this.invite(code);

        if (found === undefined) {
            return false;
        }

        this.#config.invites = this.#config.invites?.filter((invite) => invite !== found);
        this.save();

        return true;
    }

    #pruneInvites(): void {
        const now = Date.now();
        const live = (this.#config.invites ?? []).filter((invite) => invite.expiresAt >= now);

        if (live.length !== (this.#config.invites ?? []).length) {
            this.#config.invites = live;
            this.save();
        }
    }

    /**
     * Replace the owner token, signing out every device that used the old one. Owner invites not yet used go too: one
     * spent later would hand out the new token.
     */
    rotateOwnerToken(): string {
        const token = newToken();

        this.#config.ownerToken = token;
        const owner = this.#config.users.find((user) => user.role === "owner");

        if (owner !== undefined) {
            owner.tokenHash = hashToken(token);
        }

        if (this.#config.invites !== undefined) {
            this.#config.invites = this.#config.invites.filter((invite) => invite.role !== "owner");
        }

        this.save();

        return token;
    }

    /** Save, or go back to `before` when the file cannot be written: a retry then tries again. */
    #saveOrRestore(before: PocketConfig): void {
        try {
            this.save();
        } catch (error) {
            this.#config = before;

            throw error;
        }
    }

    save(): void {
        mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
        const temp = `${this.file}.${process.pid}.tmp`;

        writeFileSync(temp, `${JSON.stringify(this.#config, null, "\t")}\n`, { mode: 0o600 });
        // A file left from before keeps its mode. The rename is last: a save that throws has replaced nothing.
        chmodSync(temp, 0o600);
        renameSync(temp, this.file);
    }
}
