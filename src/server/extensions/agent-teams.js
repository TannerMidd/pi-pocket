// Agent Teams' browser module: how calls of its team tool show, in a line in transcripts and peek tiles, and in
// the summary of a group of calls. It only describes; it adds no routes.
export const pocketApi = 1;

const LABELS = {
    start: "start session",
    send: "message session",
    list: "list sessions",
    read: "read session",
    accept: "accept worker",
    stop: "stop session",
    step: "set step",
};

const SUMMARIES = {
    start: { verb: "started", noun: "session" },
    send: { verb: "messaged", noun: "session", by: "to" },
    read: { verb: "read", noun: "session" },
    accept: { verb: "accepted", noun: "worker" },
    stop: { verb: "stopped", noun: "session" },
    step: { verb: "set its step" },
};

const text = (value) => (typeof value === "string" ? value : "");

export default function setup(pocket) {
    pocket.toolCall({
        tool: "team",
        icon: "fork",
        label: (args) =>
            args.action === "read" && args.history === true
                ? "read worker history"
                : (LABELS[args.action] ?? "linked sessions"),
        subject: (args) =>
            [
                args.action === "start" ? text(args.title) : "",
                args.action === "stop" ? text(args.reason) : "",
                args.action === "stop" && args.keepJobs === true ? "keep jobs" : "",
                text(args.message),
            ]
                .filter((part) => part !== "")
                .join(" · "),
        summary: (args) => SUMMARIES[args.action] ?? { verb: "checked linked sessions" },
    });
}
