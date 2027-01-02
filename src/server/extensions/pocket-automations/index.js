// Each place can be chosen separately. None of these drawings is the switch that starts or stops the work.
import { createBackground } from "./background.js";
import { createHooks } from "./hooks.js";
import { createSchedules } from "./schedules.js";
import { BackgroundPill, createSchedulesPill, createWatchBar } from "./status.js";
import { kit } from "./ui.js";

export const pocketApi = 2;

function schedulesHint({ count, paused }) {
    const coming = count - paused;

    if (count === 0) {
        return "none";
    }

    return [coming > 0 && `${coming} coming`, paused > 0 && `${paused} paused`]
        .filter(Boolean)
        .join(" · ");
}

export default function setup(pocket) {
    const ui = kit(pocket);
    const service = () => pocket.use("core:automations");
    const current = () => service().get();
    const open = (kind) => service().open(pocket.conversationId(), kind);

    for (const [id, title, component] of [
        ["background", "Background commands", createBackground(pocket, ui)],
        ["background-status", "Background status", BackgroundPill],
        ["schedules", "Scheduled messages", createSchedules(pocket, ui)],
        ["schedules-status", "Scheduled messages status", createSchedulesPill(pocket, ui)],
        ["webhooks", "Webhooks and watches", createHooks(pocket, ui)],
        ["watch-bar", "Pull request watch", createWatchBar(pocket)],
    ]) {
        pocket.contribute(`core:${id}`, { id, title, component });
    }

    pocket.launcher({
        id: "background",
        label: "Background",
        detail: "running commands",
        icon: "terminal",
        available: () => current().background,
        run: () => open("background"),
    });
    // The open session's, in Activity.
    pocket.menu({
        id: "here-background",
        label: "Background",
        icon: "terminal",
        group: "activity",
        keepMenu: true,
        available: () => current().commands,
        run: () => open("background"),
    });
    pocket.menu({
        id: "here-schedules",
        label: "Scheduled messages",
        icon: "clock",
        group: "activity",
        keepMenu: true,
        available: () => current().schedules,
        run: () => open("schedules"),
    });
    const schedules = {
        id: "schedules",
        label: "Scheduled messages",
        available: () => current().schedules,
        run: () => open("schedules"),
    };

    pocket.menu({
        ...schedules,
        group: "automation",
        keepMenu: true,
        getHint: () => schedulesHint(current()),
    });
    pocket.launcher({ ...schedules, icon: "pulse", detail: "" });
    pocket.launcher({
        ...schedules,
        id: "schedule",
        listed: false,
        available: () => current().schedule,
        slash: {
            name: "schedule",
            args: "<when> <message>",
            description:
                "Send Pi a message later or on repeat: in 2h …, tomorrow 9:00 …, every weekday 8:00 …",
            run: (arg) =>
                arg === "" ? open("schedules") : service().schedule(pocket.conversationId(), arg),
        },
    });
    const watch = {
        id: "watch",
        label: "Watch pull request",
        available: () => current().watch && !current().watching,
        run: () => service().watch(pocket.conversationId()),
    };
    const detail = "fix CI, answer reviews";

    pocket.menu({ ...watch, group: "automation", hint: detail });
    pocket.launcher({ ...watch, detail, icon: "fork", keywords: ["github", "pr"] });
    pocket.launcher({
        ...watch,
        id: "watch-command",
        listed: false,
        available: () => current().watch,
        slash: {
            name: "watch",
            args: "[PR number or URL]",
            description:
                "Watch this session's pull request: Pi fixes failed checks and answers reviews until it is merged",
            run: (arg) => service().watch(pocket.conversationId(), arg),
        },
    });
    const hooks = {
        id: "webhooks",
        label: "Webhooks and watches",
        available: () => current().webhooks,
        run: () => open("webhooks"),
    };

    pocket.menu({ ...hooks, keepMenu: true });
    pocket.launcher({
        ...hooks,
        detail: "",
        icon: "external",
        keywords: ["github", "hooks", "triggers", "watch", "pull request"],
    });
}
