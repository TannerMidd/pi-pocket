// Authority stays at the existing routes. A view gets no transport, session selector, authentication data or job handle.
import { useRef, useState } from "preact/hooks";
import { agyViewer, isAgyTask, openAgyRun } from "./agy-links.js";
import {
    automationService,
    backgroundOn,
    driving,
    onSheet,
    schedulesOn,
    triggersOn,
} from "./automations.js";
import { pipAvailable } from "./pip.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    closeSheet,
    navigate,
    notify,
    openSheet,
    store,
} from "./store.js";
import { copyText, html, Sheet } from "./ui.js";
import { renderView } from "./views.js";

// Only name public fields, including on responses that carry private fields for core's own controls.
function pick(data, names) {
    return Object.fromEntries(
        names
            .split(" ")
            .filter((name) => Object.hasOwn(data, name))
            .map((name) => [name, data[name]]),
    );
}

const segment = (id) => {
    if (typeof id !== "string" || !id || id === "." || id === "..") {
        throw new Error("No such item.");
    }

    return encodeURIComponent(id);
};

// Only a new Error, never the server's response, status, stack or attached data. Server errors about a mutation
// go to the person through the app's own notice, not back into a module.
function checked(current, run, failure) {
    return async (...args) => {
        if (!current()) {
            throw new Error("This action is no longer available.");
        }

        try {
            const result = await run(...args);

            return current() ? result : undefined;
        } catch {
            if (current()) {
                throw new Error(failure);
            }
        }
    };
}

function fallback(title) {
    return html`<${Sheet} title=${title} onClose=${closeSheet}>
        <p>This view is not available. Choose another view in Appearance or turn on Automation views in Extensions.</p>
    <//>`;
}

export function BackgroundView({ sheet, conversationId }) {
    const current = onSheet(sheet);
    const job = sheet.job?.id;
    const tasks = useRef([]);
    const base = `c/${encodeURIComponent(conversationId)}/background`;
    const find = (id) => tasks.current.find((row) => row.id === id);
    const columns = "id status outcome code startedAt endedAt";
    const list = checked(
        current,
        async () => {
            const data = await api(base);
            const rows = data.tasks.filter((row) => !job || row.taskId === job);

            if (current()) {
                tasks.current = rows;
            }

            return {
                tasks: rows.map((row) => ({
                    ...pick(row, `${columns} taskId command`),
                    antigravity: isAgyTask(row),
                })),
            };
        },
        "Could not load background commands.",
    );
    const output = checked(
        current,
        async (id, from) => {
            if (!find(id) && (job || !sheet.task || sheet.task !== id)) {
                throw new Error("No such command.");
            }

            const since = Number.isSafeInteger(from) && from >= 0 ? `&from=${from}` : "";
            const data = await api(`${base}/${segment(id)}/output?chars=20000${since}`);

            return { ...pick(data, "text skipped to"), item: pick(data.item, columns) };
        },
        "Could not load this command’s output.",
    );
    const jobs = checked(
        () => current() && !job,
        async (after) => {
            const page = await api(
                `${base}/jobs${after ? `?after=${encodeURIComponent(after)}` : ""}`,
            );
            const row = (item) =>
                pick(
                    item,
                    "worker jobId attemptId attempt resumedFrom status outcome code endedAt lastOutputAt processFreshness processAlive processObservedAt",
                );

            return {
                ...pick(page, "next truncated"),
                current: page.current.map(row),
                failures: page.failures.map(row),
            };
        },
        "Could not load job status.",
    );
    const stop = checked(
        () => current() && !job && canSteer(),
        async (id) => {
            const task = find(id);

            if (!task || !["running", "starting"].includes(task.status)) {
                throw new Error("No such command.");
            }

            await api(`${base}/${segment(task.taskId)}/stop`, {});
        },
        "Could not stop this command.",
    );

    return renderView(
        "core:background",
        () => fallback("Background"),
        () => ({
            model: {
                conversationId,
                id: job ?? sheet.task,
                job,
                task: sheet.task,
                steer: !job && canSteer(),
                viewer: !job && agyViewer(),
                available: backgroundOn(),
            },
            results: { list, output, jobs, stop },
            actions: {
                close: () => current() && closeSheet(),
                openRun(id, report) {
                    if (current() && !job && agyViewer() && find(id) && isAgyTask(find(id))) {
                        openAgyRun(conversationId, id, report ? "report" : undefined);
                    }
                },
            },
        }),
    );
}

export function SchedulesView({ sheet }) {
    const { conversationId, sessions, users, view, server } = store.state;
    const current = onSheet(sheet);
    const canChange = () =>
        current() &&
        store.state.view.conversation?.id === conversationId &&
        store.state.view.conversation.kind === "session" &&
        driving();
    const update = (run, needsFeature = true) =>
        checked(
            () => canChange() && (!needsFeature || schedulesOn()),
            async (...args) => {
                await run(...args);
            },
            "Could not change this schedule. Check its time and try again.",
        );

    const item = (id) => {
        if (!store.state.view.schedules?.some((row) => row.id === id)) {
            throw new Error("No such schedule.");
        }

        segment(id);

        return id;
    };

    const body = (draft) =>
        structuredClone(pick(draft, "text next every zone compactBefore version at"));

    return renderView(
        "core:schedules",
        () => fallback("Schedules"),
        () => {
            const schedules = structuredClone(view.schedules ?? []);
            const by = new Set(schedules.flatMap((each) => [each.by, each.pausedBy]));

            return {
                model: {
                    conversationId,
                    schedules,
                    available: schedulesOn(),
                    editable: canChange(),
                    archived: sessions.some(
                        (session) => session.id === conversationId && session.archived,
                    ),
                    authors: users
                        .filter((person) => by.has(person.id))
                        .map(({ id, name }) => ({ id, name })),
                    repeatMinutes: server?.scheduleRepeatMinutes ?? 1,
                },
                actions: {
                    close: () => current() && closeSheet(),
                    running: () => current() && openSheet({ type: "running" }),
                },
                results: {
                    schedule: update((when) => actions.schedule(String(when))),
                    addSchedule: update((draft) => actions.addSchedule(body(draft))),
                    updateSchedule: update((id, draft) =>
                        actions.updateSchedule(item(id), body(draft)),
                    ),
                    pauseSchedule: update((id, paused) =>
                        actions.pauseSchedule(item(id), Boolean(paused)),
                    ),
                    cancelSchedule: update((id) => actions.cancelSchedule(item(id)), false),
                },
            };
        },
    );
}

export function WatchBar() {
    const {
        conversationId,
        view: { watch },
    } = store.state;

    if (!watch) {
        return null;
    }

    const current = () =>
        store.state.conversationId === conversationId &&
        store.state.view.conversation?.id === conversationId &&
        store.state.view.watch?.url === watch.url &&
        driving();

    return renderView(
        "core:watch-bar",
        () => null,
        () => ({
            model: {
                conversationId,
                id: watch.url,
                watch: pick(watch, "url number status checks title sent max unchecked errors note"),
                editable: current(),
                available: automationService.get().watch,
            },
            actions: { stop: () => current() && attempt(actions.unwatchPr) },
        }),
    );
}

// The credential never crosses the view boundary. Only the real row's trusted copy controls can see it.
function hookParts({ hooks, base }, fresh, current) {
    const parts = {};

    for (const hook of hooks) {
        const address = `${(base ?? location.origin).replace(/\/$/, "")}${hook.path}`;

        const copy = (text, what) => {
            if (current()) {
                copyText(text).then(
                    () => notify("info", what),
                    () => notify("error", "Could not copy."),
                );
            }
        };

        parts[`copy:${hook.id}`] = () =>
            current() &&
            html`<button class="button small"
            onClick=${() => copy(address, hook.signed ? "Address copied: GitHub's Payload URL." : "Address copied. Keep it secret: anyone with it can message Pi.")}
        >Copy address</button>
        ${hook.signed && html`<button class="button small" onClick=${() => copy(hook.secret, "Secret copied: GitHub's Secret.")}>Copy secret</button>`}`;

        if (hook.id === fresh) {
            parts[`address:${hook.id}`] = () =>
                current() &&
                html`<div class="mono small hook-address">${address}</div>
                ${
                    hook.signed &&
                    html`<div class="mono small hook-address">Secret: ${hook.secret}</div>
                    <div class="muted small">GitHub: Settings → Webhooks → Add webhook (application/json).</div>`
                }`;
        }
    }

    return parts;
}

export function HooksView({ sheet }) {
    const { conversationId } = store.state;
    const active = onSheet(sheet);
    const current = () => active() && canSteer() && triggersOn();

    const here = () => {
        const session = store.state.view.conversation;

        return session?.kind === "session" && session.id === conversationId && !session.pip;
    };

    const [privateList, keep] = useState(null);
    const fresh = useRef(null);
    const load = checked(
        current,
        async () => {
            const result = await api("hooks");

            if (current()) {
                keep(result);
            }

            const fields = "id target targetTitle pip instructions count anyone";

            return {
                publicAddress: Boolean(result.base),
                hooks: result.hooks.map((row) => pick(row, `${fields} name signed lastAt`)),
                repoWatches: result.repoWatches.map((row) =>
                    pick(row, `${fields} repo label assigned events branch lastNewsAt note errors`),
                ),
            };
        },
        "Could not load webhooks.",
    );
    const change = (run) => checked(current, run, "Could not change this webhook or watch.");
    const mutate = (collection, verb, data) =>
        change(async (id, value) => {
            const rows = collection === "hooks" ? privateList?.hooks : privateList?.repoWatches;

            if (!rows?.some((row) => row.id === id)) {
                throw new Error("No such item.");
            }

            await api(`${collection}/${segment(id)}${verb}`, data ? data(value) : {});

            if (current() && verb === "/rotate") {
                fresh.current = id;
            }
        });
    const create = change(async ({ target, name, instructions, signed, anyone }) => {
        if (!(target === "here" && here()) && !(target === "pip" && pipAvailable())) {
            throw new Error("Choose a destination.");
        }

        const hook = await api("hooks", {
            target: target === "here" ? conversationId : "pip",
            name: String(name),
            instructions: String(instructions),
            signed: Boolean(signed),
            anyone: Boolean(signed && anyone),
        });

        if (current()) {
            fresh.current = hook.id;
        }

        return hook.id;
    });

    if (!active() || !canSteer() || !triggersOn()) {
        return fallback("Webhooks and watches");
    }

    return renderView(
        "core:webhooks",
        () => fallback("Webhooks and watches"),
        () => ({
            model: {
                conversationId,
                here: here(),
                pip: pipAvailable(),
                editable: true,
                available: true,
            },
            parts: privateList ? hookParts(privateList, fresh.current, current) : {},
            actions: {
                close: () => current() && closeSheet(),
                visit(id) {
                    if (
                        current() &&
                        privateList &&
                        [...privateList.hooks, ...privateList.repoWatches].some(
                            (item) => item.target === id && !item.pip,
                        )
                    ) {
                        closeSheet();
                        navigate(id);
                    }
                },
            },
            results: {
                list: load,
                create,
                edit: mutate("hooks", "", (instructions) => ({
                    instructions: String(instructions),
                })),
                remove: mutate("hooks", "/remove"),
                rotate: mutate("hooks", "/rotate"),
                unwatch: mutate("repo-watches", "/remove"),
                setAnyone: mutate("repo-watches", "/anyone", (anyone) => ({
                    anyone: Boolean(anyone),
                })),
            },
        }),
    );
}
