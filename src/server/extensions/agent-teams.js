// Agent Teams' browser module: how calls of its team tool show, in a line in transcripts and peek tiles, and in
// the summary of a group of calls. It only describes; it adds no routes.
export const pocketApi = 1;

const LABELS = {
    start: "start session",
    send: "message session",
    list: "list sessions",
    stop: "stop session",
    step: "set step",
};

const SUMMARIES = {
    start: { verb: "started", noun: "session" },
    send: { verb: "messaged", noun: "session", by: "to" },
    stop: { verb: "stopped", noun: "session" },
    step: { verb: "set its step" },
};

const text = (value) => (typeof value === "string" ? value : "");

const refsText = (value) => (Array.isArray(value) && value.length > 0 ? value.join(", ") : "");

export default function setup(pocket) {
    pocket.toolCall({
        tool: "team",
        icon: "fork",
        label: (args) => LABELS[args.action] ?? "linked sessions",
        subject: (args) =>
            [
                args.action === "start" ? text(args.title) : "",
                args.action === "stop" ? text(args.reason) : "",
                args.action === "stop" && args.keepJobs === true ? "keep jobs" : "",
                refsText(args.request),
                text(args.notes) || text(args.message),
            ]
                .filter((part) => part !== "")
                .join(" · "),
        summary: (args) => SUMMARIES[args.action] ?? { verb: "checked linked sessions" },
    });
}
