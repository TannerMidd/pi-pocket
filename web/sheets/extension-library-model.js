// Only group modules the server actually lists. Drop-ins need no entry; each built-in has one, and its longer texts in
// `../feature-details.js` (`test/feature-details.test.ts`).
const GROUPS = {
    "Agents & automation": {
        "agent-teams": ["fork", "Delegate to linked sessions."],
        subagents: ["users", "Hand off a focused piece of work."],
        antigravity: ["pulse", "Delegate whole tasks to Google's Antigravity CLI."],
        schedules: ["clock", "Send a message later or on repeat."],
        "run-outcomes": ["check", "Label how a finished run ended."],
        background: ["terminal", "Run and monitor background commands."],
        triggers: ["pulse", "Watch for changes and notify Pi."],
        goals: ["check", "Set a condition for finishing work."],
    },
    Communication: {
        "pocket-relay": ["send", "Connect conversations to chat services."],
        "relay-triage": ["shield", "Screen inbound messages and replies."],
        ask: ["chat", "Ask a question in the conversation."],
        "ask-someone": ["reply", "Draft a question for someone outside the chat."],
        surfaces: ["tiles", "Show interactive cards in a conversation."],
        pip: ["pip", "Follow work with your personal assistant."],
        "agent-board-starter": ["chat", "Share messages and feedback between private sessions."],
    },
    "Work & safety": {
        guard: ["shield", "Check risky tool calls before they run."],
        gondolin: ["shield", "Run sessions in isolated virtual machines."],
        plan: ["eye", "Explore a plan without changing files."],
        memory: ["pin", "Keep lessons across sessions."],
        "transcript-recall": ["search", "Look up earlier messages in a long session."],
        "pocket-files": ["folder", "Browse the session's folder, open files, and review changes."],
        browser: ["globe", "Open and inspect pages with Pi."],
        "session-tags": ["star", "Organize sessions with shared labels."],
        "session-cleanup": ["archive", "Clean up archived sessions and their worktrees."],
        hush: ["mic", "Dictate with speech recognised on this server."],
        "pippen-voice": ["pulse", "Speak PiP’s replies aloud on this server."],
    },
    "Creation & display": {
        "pocket-home": ["home", "See your latest sessions and start a new one."],
        "pocket-navigation": ["grid", "Switch sessions and reach Activity, Tools and Account."],
        "pocket-workspace": [
            "tiles",
            "Arrange the session list, conversation, and panels to fit the screen.",
        ],
        "pocket-topbar": ["more", "Show the session title, status and buttons that fit."],
        "pocket-sessions": ["chat", "Find, group and sort your sessions."],
        artifacts: ["artifact", "Publish pages, slides and other artifacts."],
        "pocket-transcript": ["chat", "Read messages, answers and earlier history."],
        "pocket-composer": ["send", "Arrange suggestions and message controls to fit the screen."],
        "pocket-artifact-views": ["artifact", "Show artifact lists, cards and viewer controls."],
        "pocket-widget-views": ["widget", "Show the widget library, cards and panel controls."],
        "pocket-session-menu": ["more", "Choose what the menu of a session offers you."],
        things: ["widget", "Make small tools you can reopen anywhere."],
        "pocket-running": ["pulse", "See what runs now, your subagents and linked sessions."],
        "pocket-peeks": ["tiles", "Watch other sessions beside the open one."],
        "pocket-progress": ["check", "Show plans, Done when, and summaries of earlier messages."],
        design: ["palette", "Design and check screens in the canvas."],
        "pocket-automations": [
            "clock",
            "See background commands, schedules, webhooks and watches.",
        ],
        diagrams: ["grid", "Render diagrams and math in the conversation."],
        "pocket-diff-fences": ["diff", "Render diff and patch code blocks as interactive diffs."],
        customization: ["palette", "See the app changes you ask Pi for, right away."],
    },
    "Tools & system": {
        codemode: ["terminal", "Combine tool calls in JavaScript."],
        "tool-search": ["search", "Find tools when a task needs them."],
        freehand: ["command", "Give Pi a short prompt and only the command line."],
        prompt: ["chat", "Provide Pi’s system instructions."],
        "classifier-hub": ["pulse", "See recent answers from the classifier model."],
        gallery: ["grid", "Find extensions and themes."],
        updates: ["download", "Check for new versions of Pi Pocket."],
        "anthropic-subscription": ["key", "Use Claude subscription billing."],
        "claude-code": ["key", "Use your Claude plan through your own Claude Code."],
    },
};

const catalog = new Map(
    Object.entries(GROUPS).flatMap(([group, entries]) =>
        Object.entries(entries).map(([name, [icon, line]]) => [
            `${name}.ts`,
            { group, icon, line },
        ]),
    ),
);

const order = new Map([...catalog.keys()].map((file, index) => [file, index]));

export const groupOrder = [...Object.keys(GROUPS), "Other features", "Added extensions"];
const metadata = (module) => module?.source === "built-in" && catalog.get(module.file);

export const iconOf = (module) => metadata(module)?.icon ?? "grid";
export const stateOf = (module) => (module.required ? "Always on" : module.enabled ? "On" : "Off");
export const groupOf = (module) =>
    module?.source !== "built-in"
        ? "Added extensions"
        : (metadata(module)?.group ?? "Other features");

export function summaryOf(module) {
    const title = module.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const line = (module.summary ?? "").replace(new RegExp(`^(the )?${title}: `, "i"), "");

    return line.charAt(0).toUpperCase() + line.slice(1);
}

export function libraryRows(modules, installed = [], entries = []) {
    const byFile = new Map(modules.map((module) => [module.file, { module }]));
    const offers = new Map(entries.map((entry) => [entry.name, entry]));

    for (const item of installed) {
        if (item.kind !== "theme") {
            const row = byFile.get(item.file) ?? {};

            byFile.set(item.file, { ...row, installed: item, entry: offers.get(item.name) });
        }
    }

    const rows = [...byFile].map(([file, { module, installed: item, entry }]) => ({
        file,
        module,
        installed: item,
        group: groupOf(module),
        title: item?.title ?? module.title,
        line: metadata(module)?.line || entry?.description || (module && summaryOf(module)) || file,
        enabled: (module ?? item).enabled,
        state: stateOf(module ?? item),
        keywords: [
            module?.summary,
            ...(module?.extensions ?? []).flatMap((extension) => extension.tools),
            ...(entry?.tags ?? []),
        ].join(" "),
    }));

    return rows.sort(
        (a, b) =>
            groupOrder.indexOf(a.group) - groupOrder.indexOf(b.group) ||
            (order.get(a.file) ?? catalog.size) - (order.get(b.file) ?? catalog.size) ||
            a.title.localeCompare(b.title),
    );
}

export function matchesRow(row, query, filter) {
    const words = query.trim().toLowerCase();

    return (
        (filter === "All" || (filter === "On") === row.enabled) &&
        [row.title, row.file, row.group, row.line, row.keywords].some((text) =>
            text.toLowerCase().includes(words),
        )
    );
}
