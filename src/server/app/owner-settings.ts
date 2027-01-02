/**
 * The owner's settings endpoints of `PocketApp`: extension modules on and off, Lancet Guard and Pulse Nano setup, the
 * approval rule, limit waits, module settings, PiP compaction, the default theme and model, the classifier model, and the
 * models subagents may use. `PocketApp` keeps each as a method that calls the function here.
 */
import { join } from "node:path";
import { clampThinkingLevel, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { PocketApp } from "../app.ts";
import { maxAutoCompactThreshold, minAutoCompactThreshold } from "../compaction.ts";
import {
    afterLabel,
    type ExtensionActivation,
    isValidWorktreeCleanupDelayHours,
    type User,
    WORKTREE_CLEANUP_DELAY_CHOICES,
} from "../config.ts";
import { describe, HttpError } from "../errors.ts";
import { changeSettings, shownSettings } from "../extension-settings.ts";
import { mayUse } from "../extension-web.ts";
import type { GuardStatus } from "../lancet.ts";
import { LOCAL_CLASSIFIER_SPEC, type LocalClassifierStatus } from "../local-classifier.ts";
import { isThinkingLevel, THINKING_LEVELS } from "../models.ts";
import { npmDetails } from "../npm-extensions.ts";
import { PIP_COMPACT_CHOICES } from "../pip-compact.ts";
import { type ExtensionInfo, HeldSave, WiderReach } from "../reload.ts";
import { BASE_THEME, DEFAULT_COLORS } from "../themes.ts";
import { THEME_ID } from "../themes/format.ts";

/** The extension module that runs Lancet Guard on tool calls. */
export const GUARD_FILE = "guard.ts";
/** The extension module that is PiP. */
const PIP_FILE = "pip.ts";
/** The extension module with the subagent tool, rebuilt when the models subagents may use change. */
const SUBAGENTS_FILE = "subagents.ts";
/** The hours a run may wait for a provider's limit, as the owner may choose them (0: not at all). */
const LIMIT_WAIT_CHOICES = [0, 1, 6, 12, 24];
/** The most models the owner may allow subagents. */
const MAX_SUBAGENT_MODELS = 50;

/** What these endpoints need of the app's private state, which `PocketApp` passes in. */
export type OwnerSettingsAccess = {
    /** Send clients a fresh hello, every one or those of the people `to` names. */
    refreshClients: (to?: (user: User) => boolean) => Promise<void>;
    log: (line: string) => void;
};

/** Lancet Guard as it applies here: Pi's own setting, unless the guard extension is off in Pi Pocket. */
export async function guardStatus(app: PocketApp): Promise<GuardStatus> {
    const on = app.guardOn();
    const status = await app.guard.status({ verifyClassifier: on });

    if (on) {
        return status;
    }

    return {
        available: status.available,
        enabled: false,
        detail: "Lancet Guard is off in Pi Pocket: bash, background, write, and edit calls run unchecked here.",
        ...(status.model === undefined ? {} : { model: status.model }),
    };
}

/** The extension modules, as this person may see them: where the server keeps files is for the owner only. */
export async function extensions(
    app: PocketApp,
    user: User,
): Promise<{ modules: ExtensionInfo[]; guard: GuardStatus; dropIns?: string }> {
    const owner = user.role === "owner";
    // A load error can name the server's folders too.
    // Modules' routes are the owner's to know: others see only whose tabs load a browser module.
    const installed = app.loader.list();
    const details = owner ? npmDetails(app, installed) : undefined;
    const modules = installed.map(({ path, error, web, edit, ...module }) =>
        owner
            ? {
                  ...module,
                  ...(path === undefined ? {} : { path, ...details?.get(module.file) }),
                  ...(web === undefined ? {} : { web }),
                  ...(error === undefined ? {} : { error }),
                  ...(edit === undefined ? {} : { edit }),
              }
            : {
                  ...module,
                  ...(web?.client === undefined || !mayUse(user, web.client)
                      ? {}
                      : { web: { routes: [], client: web.client } }),
                  ...(error === undefined ? {} : { error: "It failed to load." }),
              },
    );

    // The guard row shows Pi's own setting, so the owner can tell "off here" from "off everywhere".
    return {
        modules,
        guard: await app.guard.status({ verifyClassifier: app.guardOn() }),
        ...(owner ? { dropIns: join(app.dataDir, "extensions") } : {}),
    };
}

/** Turn an extension module on or off for every session, now and after restarts. */
export async function setExtensionEnabled(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    file: string,
    enabled: boolean,
    source?: "customization",
    activation?: ExtensionActivation,
): Promise<void> {
    const module = app.loader.list().find((each) => each.file === file);

    if (module === undefined) {
        throw new HttpError(404, `There is no extension module ${file}`);
    }

    if (module.required && !enabled) {
        throw new HttpError(400, `${module.title} is required and cannot be turned off`);
    }

    if (module.enabled === enabled) {
        return;
    }

    app.config.setExtensionEnabled(file, enabled, activation);
    app.customizations.switched(file);

    /** Whether this module is the one that provides a feature now. */
    const provides = (capability: string) =>
        app.webs.provider(`cap:${capability}`) === file.replace(/\.ts$/, "");
    const cleanedUp = !enabled && provides("session-cleanup");

    if (!enabled && provides("transcript-recall")) {
        app.transcriptRecall.onDisabled();
    }

    if (cleanedUp) {
        app.sessionCleanup.autoWorktreeCleanup.onExtensionDisabled();
    }

    try {
        await app.loader.apply(file);
    } catch (error) {
        throw new HttpError(500, `${module.title} is on but failed to load: ${describe(error)}`);
    } finally {
        // A module that came or went changes which of its stored values are secret.
        app.secrets.sync();
        await internal.refreshClients();
    }

    // Freehand changes the Strict lead indicator but has no browser module to refresh the list.
    if (file === "freehand.ts") {
        app.scheduleSessions();
    }

    if (file === GUARD_FILE && enabled) {
        void app.guard.warm().catch(() => {});
    }

    // No module offers the Browser any more: its pages close.
    if (!enabled && !app.browserOn()) {
        await app.browsers.closeAll();
    }

    if (file === PIP_FILE && !enabled) {
        await app.pip.stopAll();
    }

    // This module, or the one that waited behind it.
    if (
        enabled
            ? provides("session-cleanup")
            : cleanedUp && app.webs.provider("cap:session-cleanup") !== undefined
    ) {
        app.sessionCleanup.autoWorktreeCleanup.onExtensionEnabled();
    }

    // The owner who tapped the card gets a notice with Undo in that tab instead.
    app.notice(
        enabled ? "info" : "warning",
        `${user.name} turned ${module.title} ${enabled ? "on" : "off"}.`,
        undefined,
        source === "customization" ? user.id : undefined,
    );
}

/**
 * What `setExtensionEnabled` does after a module went on, for a drop-in that already runs and is on: its first staged
 * version took that step by itself (`applyStaged`). The owner who tapped gets a notice with Undo in that tab instead.
 */
export async function extensionTurnedOn(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    file: string,
): Promise<void> {
    const name = file.replace(/\.ts$/, "");

    app.secrets.sync();
    await internal.refreshClients();

    if (app.webs.provider("cap:session-cleanup") === name) {
        app.sessionCleanup.autoWorktreeCleanup.onExtensionEnabled();
    }

    app.notice("info", `${user.name} turned ${name} on.`, undefined, user.id);
}

export async function reloadExtension(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    file: string,
    card?: string,
    shown?: readonly string[],
): Promise<void> {
    const module = app.loader.list().find((each) => each.file === file);

    if (module === undefined) {
        throw new HttpError(404, `There is no extension module ${file}`);
    }

    if (!module.enabled) {
        throw new HttpError(409, `${module.title} is off`);
    }

    try {
        await app.loader.reload(file, card, shown);
    } catch (error) {
        // Files that wait for the owner's card stay as they are: the version before runs.
        if (error instanceof HeldSave || error instanceof WiderReach) {
            throw error;
        }

        throw new HttpError(500, `${module.title} failed to load: ${describe(error)}`);
    } finally {
        await internal.refreshClients();
    }
}

/**
 * The owner starts the on-demand LANCET Guard setup (installing `specpi-lancet-guard` if missing and downloading
 * the pinned LANCET Nano model). Runs in the background; every tab hears each step in the guard's status.
 */
export async function setupGuardModel(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    const current = await app.guard.model();

    if (current === undefined || current.state === "unavailable") {
        throw new HttpError(400, current?.detail ?? "specpi-lancet-guard is not available");
    }

    if (current.state === "ready" || current.state === "downloading") {
        return;
    }

    const needsInstall = app.guard.directory === undefined;
    const refresh = () => void internal.refreshClients().catch(() => {});
    const run = app.guard.setupModel(refresh);

    app.notice(
        "info",
        needsInstall
            ? `${user.name} started setting up Lancet Guard.`
            : `${user.name} started the LANCET model download.`,
    );
    refresh();
    run.then(
        () => {
            app.notice("info", "Lancet Guard is installed and ready.");

            if (app.guardOn()) {
                void app.guard.warm().catch(() => {});
            }
        },
        (error: unknown) => app.notice("warning", `Lancet Guard setup failed: ${describe(error)}`),
    ).finally(refresh);
}

/** The owner changes who may allow risky calls. */
export async function setApprovalRule(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    rule: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (rule !== "anyone" && rule !== "others") {
        throw new HttpError(400, "approvalRule must be anyone or others");
    }

    if (rule === app.config.approvalRule) {
        return;
    }

    app.config.approvalRule = rule;
    await internal.refreshClients();
    app.notice(
        "info",
        rule === "others"
            ? `${user.name} made approvals need someone other than who asked.`
            : `${user.name} let anyone who can steer allow risky calls.`,
    );
}

/** The owner finished (or skipped) the first-run walkthrough: it closes in all of their tabs. */
export async function setOnboarding(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    status: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (status !== "done") {
        throw new HttpError(400, "status must be done");
    }

    if (status === app.config.onboarding) {
        return;
    }

    app.config.onboarding = status;
    await internal.refreshClients((person) => person.role === "owner");
}

export async function setWorktreesEnabled(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    enabled: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (typeof enabled !== "boolean") {
        throw new HttpError(400, "worktreesEnabled must be true or false");
    }

    if (enabled === app.config.worktreesEnabled) {
        return;
    }

    app.config.worktreesEnabled = enabled;
    await internal.refreshClients();
    app.notice(
        "info",
        enabled
            ? `${user.name} allowed new git worktrees.`
            : `${user.name} disabled new git worktrees.`,
    );
}

export async function setWorktreeCleanupOnComplete(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    enabled: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (typeof enabled !== "boolean") {
        throw new HttpError(400, "worktreeCleanupOnComplete must be true or false");
    }

    if (enabled === app.config.worktreeCleanupOnComplete) {
        return;
    }

    app.config.worktreeCleanupOnComplete = enabled;

    if (!enabled) {
        app.sessionCleanup.autoWorktreeCleanup.cancelAllCompletionReleases();
    }

    await internal.refreshClients();
    app.notice(
        "info",
        enabled
            ? `${user.name} enabled automatic cleanup of completed linked-worker worktrees.`
            : `${user.name} disabled automatic cleanup of completed linked-worker worktrees.`,
    );
}

export async function setWorktreeCleanupDelayHours(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    hours: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (!isValidWorktreeCleanupDelayHours(hours)) {
        throw new HttpError(
            400,
            `worktreeCleanupDelayHours must be one of ${WORKTREE_CLEANUP_DELAY_CHOICES.join(", ")}`,
        );
    }

    if (hours === app.config.worktreeCleanupDelayHours) {
        return;
    }

    app.config.worktreeCleanupDelayHours = hours;
    app.sessionCleanup.autoWorktreeCleanup.rescheduleCompletionReleases();
    await internal.refreshClients();
    app.notice(
        "info",
        `${user.name} set it: a finished worker's worktree now goes ${afterLabel(hours)}.`,
    );
}

/**
 * The owner chooses how many hours a run waits for a provider's limit to clear, at most; 0 turns waiting off, and
 * runs that wait now go on at once.
 */
export async function setLimitWaitHours(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    hours: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (typeof hours !== "number" || !LIMIT_WAIT_CHOICES.includes(hours)) {
        throw new HttpError(400, `limitWaitHours must be one of ${LIMIT_WAIT_CHOICES.join(", ")}`);
    }

    if (hours === app.config.limitWaitHours) {
        return;
    }

    app.config.limitWaitHours = hours;

    // Off: the runs that wait go on at once. Another time: each wait is cut to the new longest.
    if (hours === 0) {
        app.limits.releaseAll();
    } else {
        app.limits.reconsider();
    }

    await internal.refreshClients();
}

/**
 * A module's settings as `user` may see them: the owner, and whoever its browser module is for, unless
 * the module keeps them to fewer (`web.settings`). A secret's value
 * never leaves the server: only whether it is set. 404 for anyone else, and for a module that is off or has none.
 */
export function extensionSettings(app: PocketApp, user: User, module: string) {
    const fields = app.webs.settingsOf(module);
    const access = app.webs.settingsAccess(module);

    if (
        fields === undefined ||
        (user.role !== "owner" && (access === undefined || !mayUse(user, access)))
    ) {
        throw new HttpError(404, "That module has no settings here.");
    }

    return shownSettings(fields, app.config.extensionSettings(module), false);
}

/** A browser module's personal settings. No actor in the patch and no server module callback. */
export function extensionPreferences(app: PocketApp, user: User, module: string, change?: unknown) {
    // Resolve again after reading the body: access may have changed or this person may be gone.
    const person = app.config.userById(user.id);
    const fields = person && app.webs.preferencesOf(module, person);

    if (!person || !fields) {
        throw new HttpError(404, "That module has no preferences here.");
    }

    const stored = { ...person.extensionPreferences?.[module] };

    if (change === undefined) {
        return shownSettings(fields, stored, false);
    }

    let next;

    try {
        next = changeSettings(fields, stored, change);
    } catch (error) {
        throw new HttpError(400, describe(error));
    }

    if (JSON.stringify(next) !== JSON.stringify(stored)) {
        // The server rewrites config.json on each save. Bound the part each person can grow.
        const all = { ...person.extensionPreferences, [module]: next };

        if (Object.keys(next).length > 0 && Buffer.byteLength(JSON.stringify(all)) > 128 * 1024) {
            throw new HttpError(413, "Extension preferences can take up to 128 KiB per person.");
        }

        app.config.setExtensionPreferences(person, module, next);
        app.webs.preferencesChanged(module, person.id);
    }

    return shownSettings(fields, next, false);
}

/** The owner changes a module's settings; the module hears it (`web.onSettings`). */
export function setExtensionSettings(app: PocketApp, user: User, module: string, change: unknown) {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    const fields = app.webs.settingsOf(module);

    if (fields === undefined) {
        throw new HttpError(404, "That module has no settings here.");
    }

    let next: Record<string, string | number | boolean>;

    try {
        next = changeSettings(fields, app.config.extensionSettings(module), change);
    } catch (error) {
        throw new HttpError(400, describe(error));
    }

    app.config.setExtensionSettings(module, next);
    // Hidden at once in every session: the new value, and the old one too.
    app.secrets.sync();
    app.webs.settingsChanged(module);

    if (module === app.webs.provider("cap:agent-teams")) {
        app.scheduleSessions();
    }

    return shownSettings(fields, next, false);
}

/** The owner chooses when PiP compacts itself: above so many tokens of context once idle, or (0) as sessions do. */
export async function setPipCompactAt(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    tokens: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (typeof tokens !== "number" || !PIP_COMPACT_CHOICES.includes(tokens)) {
        throw new HttpError(400, `pipCompactAt must be one of ${PIP_COMPACT_CHOICES.join(", ")}`);
    }

    if (tokens === app.pipCompaction.compactAt) {
        return;
    }

    app.config.pipCompactAt = tokens;
    await internal.refreshClients();
}

/**
 * The theme and colors browsers start with until their person chooses (`config.themeDefault`): the owner's to set,
 * or `null` for the app's own. Everyone's tabs hear it in `hello`.
 */
export async function setThemeDefault(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    choice: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner sets the default theme");
    }

    if (choice === null) {
        app.config.themeDefault = undefined;
    } else {
        const { look, colors } = (choice ?? {}) as { look?: unknown; colors?: unknown };

        if (
            typeof look !== "string" ||
            typeof colors !== "string" ||
            !THEME_ID.test(look) ||
            !THEME_ID.test(colors.replace(/@(dark|light)$/, ""))
        ) {
            throw new HttpError(
                400,
                "The default is { look, colors }: a theme's id and colors' id, or null",
            );
        }

        if (!app.themes.list().some((each) => each.id === look && each.usable)) {
            throw new HttpError(404, "No such theme");
        }

        // Colors that are not here (the desktop's, on a machine without Omarchy) would leave new browsers on none.
        if (!(await app.themes.hasColors(colors))) {
            throw new HttpError(404, "No such colors here");
        }

        app.config.themeDefault = { look, colors };
    }

    await internal.refreshClients();
}

/**
 * The owner's default after a theme went (removed in Appearance or the gallery, or its folder deleted): a theme that
 * is gone gives way to Pocket, and colors that went with it (its own) to the app's own (Pocket neutral); with both
 * gone, no default. Everyone's tabs hear it.
 */
export async function themeDefaultStillHere(
    app: PocketApp,
    internal: OwnerSettingsAccess,
): Promise<void> {
    const before = app.config.themeDefault;

    // When the owner's themes could not be read at the start, they are not gone: keep the default for the next start.
    if (before === undefined || app.themes.failure !== undefined) {
        return;
    }

    try {
        const lookGone =
            before.look !== BASE_THEME &&
            !app.themes.list().some((each) => each.id === before.look);
        // The desktop's colors and the app's own default never go.
        const colorsGone =
            before.colors !== "desktop" &&
            before.colors !== DEFAULT_COLORS &&
            !(await app.themes.hasColors(before.colors));

        if (!lookGone && !colorsGone) {
            return;
        }

        const look = lookGone ? BASE_THEME : before.look;
        const colors = colorsGone ? DEFAULT_COLORS : before.colors;

        app.config.themeDefault =
            look === BASE_THEME && colors === DEFAULT_COLORS ? undefined : { look, colors };
        await internal.refreshClients();
    } catch (error) {
        internal.log(`The default theme could not be checked: ${describe(error)}`);
    }
}

/**
 * The owner picks the model and thinking level new sessions start with: a signed-in model, its level kept to one it
 * has. Null leaves it to the last model picked, as before there was a choice.
 */
export async function setDefaultModel(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    choice: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (choice === null) {
        if (app.config.defaultModel !== undefined) {
            app.config.defaultModel = undefined;
            await internal.refreshClients();
        }

        return;
    }

    const asked = (typeof choice === "object" ? choice : {}) as {
        provider?: unknown;
        modelId?: unknown;
        thinkingLevel?: unknown;
    };

    if (
        typeof asked.provider !== "string" ||
        typeof asked.modelId !== "string" ||
        (asked.thinkingLevel !== undefined && !isThinkingLevel(asked.thinkingLevel))
    ) {
        throw new HttpError(
            400,
            `defaultModel must be null, or { provider, modelId, thinkingLevel? } with thinkingLevel one of ${THINKING_LEVELS.join(", ")}`,
        );
    }

    const model = app.models
        .getAvailableSnapshot()
        .find((each) => each.provider === asked.provider && each.id === asked.modelId);

    if (model === undefined) {
        throw new HttpError(
            400,
            `Model ${asked.provider}/${asked.modelId} is not available: sign in to its provider first.`,
        );
    }

    const thinkingLevel = clampThinkingLevel(
        model,
        (asked.thinkingLevel ?? "off") as ModelThinkingLevel,
    );
    const before = app.config.defaultModel;

    if (
        before?.provider === model.provider &&
        before.modelId === model.id &&
        before.thinkingLevel === thinkingLevel
    ) {
        return;
    }

    app.config.defaultModel = { provider: model.provider, modelId: model.id, thinkingLevel };
    await internal.refreshClients();
}

/**
 * The owner picks the models Pi may start subagents on (`provider/modelId`, models Pi
 * knows). Empty, the default: none, and the subagent tool offers Pi no choice of model at all. The tool is rebuilt
 * to match, so its description and parameters say what Pi may do. This replaces the whole list; the Providers sheet
 * changes one model at a time (`allowSubagentModel`).
 */
export async function setSubagentModels(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    models: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (
        !Array.isArray(models) ||
        models.length > MAX_SUBAGENT_MODELS ||
        models.some((each) => typeof each !== "string")
    ) {
        throw new HttpError(
            400,
            `subagentModels must be a list of at most ${String(MAX_SUBAGENT_MODELS)} models, each provider/modelId`,
        );
    }

    const chosen: string[] = [];

    for (const spec of models as string[]) {
        const slash = spec.indexOf("/");
        const model =
            slash > 0
                ? app.models.getModel(spec.slice(0, slash), spec.slice(slash + 1))
                : undefined;

        if (model === undefined) {
            throw new HttpError(400, `${spec} is not a model Pi knows (provider/modelId).`);
        }

        const key = `${model.provider}/${model.id}`;

        if (!chosen.includes(key)) {
            chosen.push(key);
        }
    }

    await saveSubagentModels(app, internal, chosen);
}

/** Status of the optional local Pulse Nano classifier bundle and ONNX runtime. */
export function localClassifierStatus(app: PocketApp, user: User): LocalClassifierStatus {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    return app.localClassifier.status();
}

/**
 * The owner starts the on-demand Pulse Nano local classifier download. Runs in the background;
 * owner tabs hear each step via `hello.server.localClassifier`, and completion triggers a notice.
 */
export async function setupLocalClassifier(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
): Promise<LocalClassifierStatus> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    const current = app.localClassifier.status();

    if (!current.runtimeAvailable) {
        throw new HttpError(400, current.detail);
    }

    if (
        current.state === "downloading" ||
        (current.state === "ready" && current.updateAvailable !== true)
    ) {
        return current;
    }

    const updating = current.state === "ready" && current.updateAvailable === true;
    const refresh = () => void internal.refreshClients().catch(() => {});
    const run = app.localClassifier.setupModel(refresh);

    app.ownerNotice(
        "info",
        updating
            ? `${user.name} started updating Pulse Nano to v${current.latestVersion ?? "latest"}.`
            : `${user.name} started the Pulse Nano local classifier download.`,
    );
    refresh();
    run.then(
        () => {
            app.ownerNotice(
                "info",
                updating
                    ? "Pulse Nano local classifier is updated and ready."
                    : "Pulse Nano local classifier is installed and ready.",
            );

            if (app.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
                void app.localClassifier.warm().catch(() => {});
            }
        },
        (error: unknown) =>
            app.ownerNotice("warning", `The Pulse Nano download failed: ${describe(error)}`),
    ).finally(refresh);

    return app.localClassifier.status();
}

/** Remove the downloaded Pulse Nano weights and clear `classifierModel` if it pointed to them. */
export async function removeLocalClassifier(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
): Promise<LocalClassifierStatus> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    await app.localClassifier.removeModel();

    if (app.config.classifierModel === LOCAL_CLASSIFIER_SPEC) {
        app.config.classifierModel = undefined;
    }

    await internal.refreshClients();

    return app.localClassifier.status();
}

/**
 * The classifier models the owner may choose: those of providers with a stored sign-in or key,
 * plus the optional local Pulse Nano model once downloaded, as `{ spec, name, provider }`.
 * Pi Pocket names none itself.
 */
export function classifierModels(
    app: PocketApp,
    user: User,
): { spec: string; name: string; provider: string }[] {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    const remote = app.models
        .getModelsOfType("classifier")
        .filter((model) => app.models.hasConfiguredAuth(model.provider))
        .map((model) => ({
            spec: `${model.provider}/${model.id}`,
            name: model.name,
            provider: model.provider,
        }));

    if (app.localClassifier.isReady()) {
        return [
            {
                spec: LOCAL_CLASSIFIER_SPEC,
                name: "Pulse Nano (Local CPU, Experimental)",
                provider: "local",
            },
            ...remote,
        ];
    }

    return remote;
}

/**
 * The owner chooses the classifier model modules use when their own setting is empty (`provider/modelId`), or null
 * for none. It must be either the installed local Pulse Nano bundle or a classifier of a provider the owner signed in to.
 */
export async function setClassifierModel(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    spec: unknown,
): Promise<void> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (spec === null || spec === "") {
        if (app.config.classifierModel !== undefined) {
            app.config.classifierModel = undefined;
            await internal.refreshClients();
        }

        return;
    }

    if (spec === LOCAL_CLASSIFIER_SPEC) {
        if (!app.localClassifier.isReady()) {
            throw new HttpError(
                400,
                `Download Pulse Nano first: ${app.localClassifier.status().detail}`,
            );
        }

        if (app.config.classifierModel !== LOCAL_CLASSIFIER_SPEC) {
            app.config.classifierModel = LOCAL_CLASSIFIER_SPEC;
            await internal.refreshClients();
        }

        void app.localClassifier.warm().catch(() => {});

        return;
    }

    const slash = typeof spec === "string" ? spec.indexOf("/") : -1;
    const model =
        typeof spec === "string" && slash > 0
            ? app.models.getModelOfType("classifier", spec.slice(0, slash), spec.slice(slash + 1))
            : undefined;

    if (model === undefined) {
        throw new HttpError(
            400,
            "classifierModel must be null, or a classifier model as provider/modelId.",
        );
    }

    if (!app.models.hasConfiguredAuth(model.provider)) {
        throw new HttpError(
            400,
            `Sign in to ${model.provider} first: ${model.provider}/${model.id} is not available.`,
        );
    }

    const key = `${model.provider}/${model.id}`;

    if (app.config.classifierModel !== key) {
        app.config.classifierModel = key;
        await internal.refreshClients();
    }
}

/**
 * The owner allows one model for subagents, or stops allowing it, and keeps the rest as they are now: what the
 * Providers sheet sends, so two quick taps, or two tabs, never undo each other. The list is read and written with no
 * wait between, so changes that come together all count. A model stopped need not be one Pi still knows. Returns the
 * list as it is then.
 */
export async function allowSubagentModel(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    model: unknown,
    allowed: unknown,
): Promise<readonly string[]> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    if (typeof model !== "string" || typeof allowed !== "boolean") {
        throw new HttpError(400, "Send model (provider/modelId) and allowed (true or false).");
    }

    const current = app.config.subagentModels;
    let chosen = current.filter((each) => each !== model);

    if (allowed) {
        const slash = model.indexOf("/");
        const found =
            slash > 0
                ? app.models.getModel(model.slice(0, slash), model.slice(slash + 1))
                : undefined;

        if (found === undefined) {
            throw new HttpError(400, `${model} is not a model Pi knows (provider/modelId).`);
        }

        const key = `${found.provider}/${found.id}`;

        chosen = current.includes(key) ? [...current] : [...current, key];

        if (chosen.length > MAX_SUBAGENT_MODELS) {
            throw new HttpError(
                400,
                `At most ${String(MAX_SUBAGENT_MODELS)} models can be allowed for subagents.`,
            );
        }
    }

    await saveSubagentModels(app, internal, chosen);

    return app.config.subagentModels;
}

/**
 * Keep the models for subagents, rebuild the subagent tool to match, and tell the owner's tabs, the only ones whose
 * hello carries the list.
 */
async function saveSubagentModels(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    chosen: readonly string[],
): Promise<void> {
    const before = app.config.subagentModels;

    if (JSON.stringify(before) === JSON.stringify(chosen)) {
        return;
    }

    app.config.subagentModels = chosen;

    // The tool offers a model only while some are allowed: rebuilt now, for the next request of every session.
    if (app.loader.enabled(SUBAGENTS_FILE)) {
        try {
            await app.loader.reload(SUBAGENTS_FILE);
        } catch (error) {
            // A module's error can name the server's folders: the owner's to read.
            app.ownerNotice("error", `Subagents failed to reload: ${describe(error)}`);
        }
    }

    await internal.refreshClients((user) => user.role === "owner");
    // What changed: the checklist shows the rest.
    const added = chosen.filter((each) => !before.includes(each));
    const removed = before.filter((each) => !chosen.includes(each));
    const said = [
        ...(added.length === 0 ? [] : [`${added.join(", ")} allowed for subagents`]),
        ...(removed.length === 0 ? [] : [`${removed.join(", ")} no longer allowed for subagents`]),
    ];

    if (said.length > 0) {
        app.ownerNotice("info", `${said.join("; ")}.`);
    }
}

/** Set or clear one model's ordinary-session auto-compaction threshold (`null` clears any spec). */
export async function setModelAutoCompactAt(
    app: PocketApp,
    internal: OwnerSettingsAccess,
    user: User,
    model: unknown,
    tokens: unknown,
): Promise<Readonly<Record<string, number>>> {
    if (user.role !== "owner") {
        throw new HttpError(403, "Only the owner can do that");
    }

    const spec = typeof model === "string" ? model.trim() : "";
    const slash = spec.indexOf("/");

    if (slash <= 0 || slash >= spec.length - 1) {
        throw new HttpError(400, "model must be provider/modelId.");
    }

    if (tokens === null) {
        app.config.setModelAutoCompactAt(spec, undefined);
    } else {
        if (typeof tokens !== "number" || !Number.isSafeInteger(tokens) || tokens <= 0) {
            throw new HttpError(400, "tokens must be null or a positive whole number.");
        }

        const found = app.models.getModel(spec.slice(0, slash), spec.slice(slash + 1));

        if (found === undefined) {
            throw new HttpError(400, `${spec} is not a model Pi knows (provider/modelId).`);
        }

        const min = minAutoCompactThreshold(app.settings, found);
        const max = maxAutoCompactThreshold(app.settings, found);

        if (found.contextWindow <= 0 || max < min) {
            throw new HttpError(
                400,
                `${found.provider}/${found.id} (${found.contextWindow.toLocaleString("en-US")} token window) leaves no room for an earlier auto-compact threshold (minimum ${min.toLocaleString("en-US")}).`,
            );
        }

        if (tokens < min || tokens > max) {
            throw new HttpError(
                400,
                `Auto-compact threshold for ${found.provider}/${found.id} must be between ${min.toLocaleString("en-US")} and ${max.toLocaleString("en-US")} tokens.`,
            );
        }

        app.config.setModelAutoCompactAt(`${found.provider}/${found.id}`, tokens);
    }

    await app.pip.tuneAll(internal.log);
    await internal.refreshClients();

    return app.config.modelAutoCompactAt;
}
