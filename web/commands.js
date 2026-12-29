// Slash commands in the message box ("/compact", "/model sonnet", …). They run here in the app and are never sent to Pi.
import { artifactsAvailable } from "./features.js";
import { browserModuleState, extensionLauncherItems } from "./extension-ui.js";
import { launcherCommands } from "./panel-dock.js";
import { branchAvailable } from "./sheets/branch.js";
import { memoryAvailable, remember } from "./sheets/memory.js";
import { togglePeeks } from "./peeks.js";
import { safeMode } from "./safe-mode.js";
import { askPip, openPip, pipAvailable } from "./pip.js";
import {
    actions,
    collab,
    navigate,
    notify,
    openSheet,
    scoped,
    store,
    worktreeReleasedOf,
} from "./store.js";
import {
    BASE_LOOK,
    chooseLook,
    chooseTheme,
    folderPaletteIds,
    lookIds,
    paletteOf,
    THEMES,
} from "./theme.js";
import { featureOn } from "./store-state.js";
import { trustAvailable } from "./trust.js";
import { copyText, formatTokens, formatWhen, modelLabel, replyText, shortPath } from "./ui.js";

const agent = () => store.state.view.agent;
const isSession = () => store.state.view.conversation?.kind === "session";

/** Plan mode needs its extension, which the owner can turn off. */
export const planAvailable = () => store.state.server?.extensions?.includes("pocket-plan") === true;
/** Scheduled messages need theirs, and a session; so do goals. */
export const schedulesAvailable = () =>
    isSession() && store.state.server?.extensions?.includes("pocket-schedules") === true;
export const freehandOn = () =>
    store.state.server?.extensions?.includes("pocket-freehand") === true;
const goalsAvailable = () =>
    isSession() && store.state.server?.extensions?.includes("pocket-goals") === true;

/** Webhooks need the triggers extension; so does watching a PR, which is for sessions other than PiP. */
export const triggersOn = () =>
    store.state.server?.extensions?.includes("pocket-triggers") === true;
export const watchAvailable = () =>
    isSession() &&
    !store.state.view.conversation?.pip &&
    !worktreeReleasedOf(store.state.conversationId) &&
    triggersOn();

/** Watch this session's pull request (its branch's, or `pr`), and say what that means. */
export async function watchPr(pr) {
    const { number } = await actions.watchPr(pr);

    notify(
        "info",
        `Watching PR #${number}: Pi hears when its checks fail, it has conflicts, or reviewers comment, until it is merged.`,
    );
}

/** How long a list of prompt templates is used before it is fetched again: someone may be writing one. */
const TEMPLATES_FOR_MS = 30_000;

/**
 * Fetch Pi's prompt templates for this conversation, unless a fresh list is here. Call when someone types a command. A
 * list is for a folder too: the session moved (`/cwd`, a worktree) has another project's templates and skills.
 */
export function loadTemplates() {
    const id = store.state.conversationId;
    const cwd = store.state.view.agent?.cwd;
    const cached = store.state.templates;
    const same = cached?.conversationId === id && cached?.cwd === cwd;

    if (id === null || (same && Date.now() - cached.at < TEMPLATES_FOR_MS)) {
        return;
    }

    store.set({
        templates: { conversationId: id, cwd, at: Date.now(), list: same ? cached.list : [] },
    });
    actions.prompts().then(
        (list) =>
            store.state.templates?.conversationId === id &&
            store.state.templates?.cwd === cwd &&
            store.set({ templates: { ...store.state.templates, list } }),
        () => {},
    );
}

/** The prompt templates and skills (`skill:name`) known for this conversation, as entries like the app's commands. */
function templates() {
    const cached = store.state.templates;

    if (
        cached?.conversationId !== store.state.conversationId ||
        cached.cwd !== store.state.view.agent?.cwd
    ) {
        return [];
    }

    return cached.list.map((template) => ({
        name: template.name,
        args: template.argumentHint ?? "",
        description: template.description,
        template: true,
        skill: template.skill === true,
    }));
}

/** A path as the conversation means it: absolute, `~/…`, or relative to its working directory. */
function pathFrom(arg) {
    if (arg.startsWith("/") || arg.startsWith("~")) {
        return arg;
    }

    const cwd = agent()?.cwd ?? store.state.server?.defaultCwd ?? "~";

    return `${cwd.replace(/\/$/, "")}/${arg}`;
}

/** Models matching what someone typed: exact ids or names first, then every word anywhere in the name. */
function findModels(query) {
    const needle = query.toLowerCase();
    const { models } = store.state;
    const exact = models.filter((model) =>
        [`${model.provider}/${model.id}`, model.id, model.name].some(
            (each) => each.toLowerCase() === needle,
        ),
    );

    if (exact.length > 0) {
        return exact;
    }

    const words = needle.split(/\s+/);

    return models.filter((model) => {
        const haystack = `${model.provider}/${model.id} ${model.name}`.toLowerCase();

        return words.every((word) => haystack.includes(word));
    });
}

async function switchModel(arg) {
    if (arg === "") {
        return openSheet({ type: "model" });
    }

    let found = findModels(arg);

    // The same model from several providers: keep the current provider.
    if (found.length > 1 && found.every((model) => model.id === found[0].id)) {
        const current = found.find((model) => model.provider === agent()?.model?.provider);

        if (current) {
            found = [current];
        }
    }

    if (found.length !== 1) {
        if (found.length === 0) {
            notify("info", `No model matches “${arg}”.`);
        }

        return openSheet({ type: "model", query: found.length === 0 ? "" : arg });
    }

    await actions.configure({ model: { provider: found[0].provider, modelId: found[0].id } });
}

async function setThinking(arg) {
    if (arg === "") {
        return openSheet({ type: "model" });
    }

    const levels = agent()?.levels ?? ["off"];
    const level = arg.toLowerCase();

    if (!levels.includes(level)) {
        throw new Error(
            levels.length > 1
                ? `Thinking can be ${levels.join(", ")}.`
                : `${modelLabel(agent())} does not think.`,
        );
    }

    await actions.configure({ thinkingLevel: level });
}

async function newSession(arg) {
    if (arg === "" && worktreeReleasedOf(store.state.conversationId)) {
        return openSheet({ type: "cwd", mode: "new" });
    }

    const cwd = arg === "" ? agent()?.cwd : pathFrom(arg);
    const created = await actions.createSession(cwd);

    navigate(created.id);
}

async function copyLast() {
    const { view } = store.state;

    for (let index = view.order.length - 1; index >= 0; index--) {
        const entry = view.entries.get(view.order[index]);

        if (entry?.kind !== "assistant") {
            continue;
        }

        const text = replyText(entry).trim();

        if (text === "") {
            continue;
        }

        await copyText(text);

        return notify("info", "Copied Pi’s last reply.");
    }

    notify("info", "Pi has not replied yet.");
}

function showSession() {
    const { view, server } = store.state;
    const stats = view.stats ?? {};
    const window = view.agent?.contextWindow;
    const level =
        view.agent?.reasoning && view.agent.thinkingLevel !== "off"
            ? ` (${view.agent.thinkingLevel})`
            : "";
    const parts = [`${modelLabel(view.agent)}${level}`];

    if (window) {
        parts.push(
            `context ${Math.round(((stats.contextTokens ?? 0) / window) * 100)}% of ${formatTokens(window)}`,
        );
    }

    parts.push(`$${(stats.cost ?? 0).toFixed(2)}`, shortPath(view.agent?.cwd, server?.home));
    notify("info", parts.join(" · "));
}

/**
 * `args` in brackets is optional. `available` hides a command where it does not apply;
 * `feature` names the extension it needs, and that feature for people. Keep the names the same as
 * `BUILT_IN_COMMANDS` in `src/server/extension-web.ts`, which keeps them from extensions' commands.
 */
const COMMANDS = [
    {
        name: "compact",
        args: "[what to keep]",
        description: "Summarize older messages to free up context",
        run: (arg) => actions.compact(arg || undefined),
    },
    {
        name: "reset",
        args: "[handoff note]",
        description: "Start a new context: Pi starts fresh, history stays",
        run: (arg) => actions.reset(arg || undefined),
    },
    {
        name: "instructions",
        args: "[text]",
        description: "Set what Pi is told with every message here",
        available: isSession,
        run: (arg) =>
            arg === "" ? openSheet({ type: "instructions" }) : actions.setInstructions(arg),
    },
    { name: "model", args: "[name]", description: "Switch the model", run: switchModel },
    { name: "thinking", args: "[level]", description: "Set the thinking level", run: setThinking },
    {
        name: "new",
        args: "[folder]",
        description: "Start a new session in this folder",
        available: () => !scoped(),
        run: newSession,
    },
    {
        name: "name",
        args: "[title]",
        description: "Rename this session",
        available: isSession,
        run: (arg) =>
            arg === ""
                ? openSheet({ type: "rename" })
                : actions.updateSession(store.state.view.conversation.id, { title: arg }),
    },
    {
        name: "cwd",
        args: "[folder]",
        description: "Change the working directory",
        run: (arg) =>
            arg === ""
                ? openSheet({ type: "cwd", mode: "change" })
                : actions.configure({ cwd: pathFrom(arg) }),
    },
    {
        name: "plan",
        feature: ["plan", "Plan mode"],
        description: "Plan mode on or off: Pi reads and proposes, and changes nothing",
        available: () => planAvailable() && isSession(),
        run: async () => {
            const on = !store.state.view.plan?.on;

            await actions.setPlan(on);
            notify(
                "info",
                on
                    ? "Plan mode is on: Pi proposes a plan and changes nothing until you approve it."
                    : "Plan mode is off.",
            );
        },
    },
    {
        name: "schedule",
        feature: ["schedules", "Scheduled messages"],
        args: "<when> <message>",
        description:
            "Send Pi a message later or on repeat: in 2h …, tomorrow 9:00 …, every weekday 8:00 …",
        available: schedulesAvailable,
        run: async (arg) => {
            if (arg === "") {
                return openSheet({ type: "schedules" });
            }

            const added = await actions.schedule(arg);

            notify("info", `Scheduled for ${formatWhen(added.next)}.`);
        },
    },
    {
        name: "remember",
        feature: ["memory", "Memory"],
        args: "<lesson>",
        description: "Keep a lesson for Pi in every session of this project",
        available: () => memoryAvailable() && store.state.me?.role !== "viewer",
        run: async (arg) => {
            if (arg === "") {
                return openSheet({ type: "memory" });
            }

            const lesson = await remember(arg);

            notify(
                "info",
                lesson.pending
                    ? "Remembered. Pi uses it once the owner approves it."
                    : "Remembered. Pi gets it from its next message.",
            );
        },
    },
    {
        name: "until",
        feature: ["goals", "Done when"],
        args: "<command>",
        description: "Pi keeps going until a check passes, such as npm test (5 checks at most)",
        available: goalsAvailable,
        run: async (arg) => {
            if (arg === "") {
                throw new Error("Say which command has to pass, such as /until npm test.");
            }

            await actions.setGoal(arg);
            notify("info", `Pi keeps going until ${arg} passes, checked after each answer.`);
        },
    },
    {
        name: "watch",
        feature: ["triggers", "Triggers"],
        args: "[PR number or URL]",
        description:
            "Watch this session's pull request: Pi fixes failed checks and answers reviews until it is merged",
        available: watchAvailable,
        run: (arg) => watchPr(arg),
    },
    { name: "stop", description: "Stop the current run", run: () => actions.abort() },
    { name: "copy", description: "Copy Pi’s last reply", run: copyLast },
    {
        name: "find",
        args: "[text]",
        description: "Find in this session’s messages",
        run: (arg) => openSheet({ type: "find", query: arg }),
    },
    { name: "session", description: "Show the model, context use, and cost", run: showSession },
    {
        name: "export",
        description: "Download this conversation as Markdown",
        run: () => location.assign(`/api/c/${store.state.view.conversation.id}/export`),
    },
    {
        name: "resume",
        description: "Switch to another session",
        run: () => store.set({ drawer: true }),
    },
    {
        name: "chat",
        description: "Open the people chat",
        available: collab,
        run: () => openSheet({ type: "chat" }),
    },
    {
        name: "branch",
        args: "[name]",
        description: "Switch the folder to another git branch, or make one",
        available: branchAvailable,
        run: (arg) => openSheet({ type: "branch", query: arg }),
    },
    {
        name: "pip",
        feature: ["pip", "PiP"],
        args: "[message]",
        description: "Open PiP, your assistant over every session, or ask it something",
        available: pipAvailable,
        run: (arg) => (arg === "" ? openPip() : askPip(arg)),
    },
    {
        name: "peek",
        description: "Show or hide peek tiles: other sessions' live work beside this one",
        available: () => store.state.server?.peeks === true,
        run: () => togglePeeks(),
    },
    {
        name: "artifacts",
        feature: ["artifacts", "Artifacts"],
        description: "Show artifacts",
        available: artifactsAvailable,
        run: () => openSheet({ type: "artifacts" }),
    },
    {
        name: "login",
        description: "Sign in to a model provider",
        run: () => openSheet({ type: "providers" }),
    },
    { name: "settings", description: "Open the menu", run: () => openSheet({ type: "menu" }) },
    {
        name: "trust",
        description: "Whether Pi trusts this project, for its own skills",
        available: trustAvailable,
        run: () => openSheet({ type: "trust" }),
    },
    {
        name: "theme",
        args: "[name]",
        description:
            "Change the theme or the colors: a theme, an Omarchy palette, or desktop to follow yours",
        run: setTheme,
    },
];

/**
 * `/theme lantern` (a theme folder), `/theme gruvbox`, `/theme rose`, `/theme desktop` (colors); without a name, the
 * Appearance sheet. A theme's name wins over colors' of the same name.
 */
function setTheme(arg) {
    if (arg === "") {
        return openSheet({ type: "appearance" });
    }

    const needle = arg.toLowerCase().replace(/\s+/g, "-");
    const words = arg.toLowerCase();
    // Themes that work: one broken, which Appearance shows greyed out, would leave the app on Pocket.
    const looks = lookIds().flatMap((id) => {
        const listed = store.state.themeList?.find((each) => each.id === id);

        return id === BASE_LOOK || listed?.usable
            ? [{ id, name: id === BASE_LOOK ? "Pocket" : (listed?.name ?? id) }]
            : [];
    });
    // The desktop's colors only where the server has a desktop: elsewhere "desktop" would show Tokyo Night.
    const desktop = paletteOf("desktop").desktop === true;
    const palettes = [
        ...(desktop ? ["desktop"] : []),
        ...Object.keys(THEMES),
        ...folderPaletteIds(),
    ].map((id) => ({
        id,
        name: id === "desktop" ? "desktop" : paletteOf(id).name,
    }));
    const find = (list) =>
        list.find((each) => each.id === needle) ??
        list.find(
            (each) => each.id.startsWith(needle) || each.name.toLowerCase().startsWith(words),
        );
    const look = find(looks);

    if (look) {
        chooseLook(look.id);
        notify("info", `Theme: ${look.name}.`);

        return;
    }

    const palette = find(palettes);

    if (!palette) {
        const some = [
            "pocket",
            ...Object.keys(THEMES).slice(0, 3),
            ...(desktop ? ["desktop"] : []),
        ];

        throw new Error(
            `No theme or colors called “${arg}”. Try ${some.slice(0, -1).join(", ")}, or ${some.at(-1)}.`,
        );
    }

    chooseTheme(palette.id);
    notify("info", `Colors: ${palette.id === "desktop" ? "follow your desktop" : palette.name}.`);
}

/** Extensions' commands this person may run (`hello` lists them). A prompt template of the same name keeps it. */
function extensionCommands() {
    const prompts = new Set(templates().map((template) => template.name));

    return (store.state.server?.extensionCommands ?? [])
        .filter((command) => !prompts.has(command.name))
        .map((command) => ({
            ...command,
            extension: true,
            run: async (args, requestId) => {
                const result = await actions.extensionCommand(command.id, args, requestId);

                if (result?.type === "toast") {
                    notify(result.level, result.message);
                }
            },
        }));
}

/**
 * What a person can run now: the app's own commands, the server's, then those of modules here. A command of one of the
 * app's own modules that has a place in `COMMANDS` (`item`) shows there, and wins over a template of the same name.
 */
function available() {
    const server = extensionCommands();
    const items = extensionLauncherItems();
    const placed = new Set(COMMANDS.map((command) => command.item).filter(Boolean));
    const own = COMMANDS.flatMap((command) => {
        if (command.item === undefined) {
            return (command.available?.() ?? true) ? [command] : [];
        }

        const slash = items.find((item) => item.id === command.item)?.slash;

        return slash ? [slash] : [];
    });
    const taken = new Set(
        [...COMMANDS, ...own, ...server, ...templates()].map((command) => command.name),
    );

    return [
        ...own,
        ...server,
        ...launcherCommands(
            items.filter(({ id }) => !placed.has(id)),
            taken,
        ),
    ];
}

/** What a module of the app's own says of its command `name` (`plugin.json`): words, never a command. */
const declared = (name) =>
    store.state.server?.declaredCommands?.find((command) => command.name === name);

/**
 * A command whose module runs, but whose browser module is not here: it loads, it failed, or safe mode keeps it out. It
 * must not go to Pi as words, so sending it says why it cannot run.
 */
function waitingCommand(name) {
    const command = declared(name);
    const entry =
        command?.on && store.state.server.ui?.find(({ module }) => module === command.module);

    if (!entry || browserModuleState(entry.module, entry.url)?.status === "ready") {
        return undefined;
    }

    return {
        name,
        description: `${command.title} is not loaded in this tab`,
        run() {
            throw new Error(
                safeMode()
                    ? `${command.title} is not loaded in safe mode, so /${name} did not run.`
                    : `${command.title} is not loaded in this tab yet, so /${name} did not run.`,
            );
        },
    };
}

/** The command a message runs, or null for a message to Pi (such as one starting with a path like /etc/hosts). */
export function parseCommand(text) {
    const match = /^\/([a-z][\w-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());

    if (!match) {
        return null;
    }

    const name = match[1].toLowerCase();
    const command = available().find((each) => each.name === name) ?? waitingCommand(name);

    return command ? { command, arg: (match[2] ?? "").trim() } : null;
}

/** The feature that the command `name` needs, when that feature is off: its name for people. A live command wins. */
export function offFeature(name) {
    const key = name.toLowerCase();
    const command = COMMANDS.find((each) => each.name === key);

    if (command?.feature !== undefined) {
        const [extension, title] = command.feature;

        return featureOn(extension) ? undefined : title;
    }

    const said = declared(key);

    return said === undefined || said.on || featureOn(said.module) || parseCommand(`/${key}`)
        ? undefined
        : said.title;
}

export function templatesKnown() {
    const cached = store.state.templates;

    return (
        cached?.conversationId === store.state.conversationId &&
        cached.cwd === store.state.view.agent?.cwd
    );
}

/** The prompt template a message to Pi starts with, or null. The app's own commands come first. */
export function parseTemplate(text) {
    const match = /^\/(\S+)(?:\s|$)/.exec(text.trim());

    if (!match || parseCommand(text)) {
        return null;
    }

    return templates().find((template) => template.name === match[1]) ?? null;
}

/** Commands to offer while someone types a command name: "/" lists them all, then Pi's prompt templates and skills. */
export function suggestCommands(text) {
    const match = /^\/([\w:-]*)$/.exec(text);

    if (!match) {
        return [];
    }

    const prefix = match[1].toLowerCase();
    // Still parse a typed /until so the server explains the pause instead of sending the command to Pi.
    // A template named until stays hidden too, since it would offer the command that parseCommand rejects.
    const all = available();
    const own = all.filter((command) => command.name !== "until" || !freehandOn());
    const commands = [
        ...own,
        ...templates().filter((template) => !all.some((command) => command.name === template.name)),
    ];
    const starts = commands.filter((each) => each.name.startsWith(prefix));
    // Two letters or more also find names that contain them: "/py" finds /copy.
    const contains =
        prefix.length < 2
            ? []
            : commands.filter(
                  (each) => !each.name.startsWith(prefix) && each.name.includes(prefix),
              );

    return [...starts, ...contains];
}
