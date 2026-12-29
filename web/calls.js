// A tool call in one line, as transcripts and peek tiles show it.

const short = (text, max = 90) => {
    const flat = String(text ?? "")
        .replace(/\s+/g, " ")
        .trim();

    return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
};

/**
 * How extensions' browser modules show their own tools' calls (`pocket.toolCall`): `extension-ui.js` sets it, and it
 * gives `{ label, subject, iconPath? }` in text, or undefined for the default display.
 */
let ownDescription = () => undefined;
/**
 * What extensions draw of their own tools' results (`pocket.toolCall`): `extension-ui.js` sets it, and it gives
 * `{ outcome?(call), draw?({ call, load }, original) }`, or undefined when a tool has neither.
 */
let ownView = () => undefined;
/** Goes up when what extensions describe changes, so that calls drawn before draw again. */
let ownRevision = 0;

const shown = (value) => (typeof value === "string" ? value : JSON.stringify(value, null, 2));

function argsLine(args) {
    const named = Object.entries(args ?? {}).filter(
        ([, value]) => value !== undefined && value !== null && value !== "",
    );

    if (named.length === 1 && typeof named[0][1] !== "object") {
        return String(named[0][1]);
    }

    return named
        .map(
            ([name, value]) =>
                `${name} ${typeof value === "object" ? JSON.stringify(value) : value}`,
        )
        .join(" · ");
}

export function argsText(args) {
    return Object.entries(args ?? {})
        .map(([name, value]) => `${name}: ${shown(value)}`)
        .join("\n");
}

export function setCallDescriber(describe) {
    ownDescription = describe;
}

export function setCallView(find) {
    ownView = find;
}

export const callView = (tool) => ownView(tool);

function deepFreeze(value) {
    if (typeof value === "object" && value !== null) {
        Object.values(value).forEach(deepFreeze);
        Object.freeze(value);
    }

    return value;
}

/** What an extension gets of a call: a copy, which it cannot change for the app or for itself. */
export const callFacts = (facts) => deepFreeze(structuredClone(facts));

export function describersChanged() {
    ownRevision++;
}

export const describersRevision = () => ownRevision;

/**
 * A tool call in one line: an icon, a label, and what it acts on. Peek tiles describe calls this way too. `own` marks a
 * call an extension described.
 */
export function describeCall(call) {
    const args = call.args ?? {};

    switch (call.name) {
        case "read": {
            const range = args.offset ? `:${args.offset}${args.limit ? `+${args.limit}` : ""}` : "";

            return { icon: "▤", label: "Read", subject: `${args.path ?? ""}${range}`, mono: true };
        }

        case "write":
            return { icon: "✎", label: "Write", subject: args.path ?? "", mono: true };
        case "edit":
            return { icon: "✎", label: "Edit", subject: args.path ?? "", mono: true };
        case "bash":
            return { icon: ">_", label: "", subject: short(args.command, 140), mono: true };
        case "widget":
            return {
                icon: "▦",
                label: "Widget",
                subject: [args.action, args.name ?? args.thing].filter(Boolean).join(" · "),
                mono: false,
            };
        case "artifact":
        case "artifact_inline":
            return {
                icon: "✦",
                label: "Artifact",
                subject: args.title ?? args.id ?? "",
                mono: false,
            };

        case "ui": {
            const labels = {
                patch: "Updated card",
                wait: "Waiting on card",
                close: "Closed card",
                a2ui: "Card (A2UI)",
            };
            const shows = args.action === undefined || args.action === "show";
            const replaces = shows && typeof args.id === "string" && args.id !== "";

            return {
                icon: "▦",
                label: shows
                    ? replaces
                        ? "Replaced card"
                        : "Showed card"
                    : (labels[args.action] ?? "Card"),
                subject:
                    shows && !replaces
                        ? typeof args.title === "string"
                            ? `“${short(args.title, 60)}”`
                            : ""
                        : String(args.id ?? ""),
                mono: false,
            };
        }

        case "codemode": {
            // The first line that does something: not the options line, a comment, or blank.
            const line = String(args.code ?? "")
                .split("\n")
                .map((each) => each.trim())
                .find((each) => each !== "" && !each.startsWith("//"));

            return { icon: "{}", label: "Codemode", subject: short(line ?? "", 140), mono: true };
        }

        case "browser": {
            const firstLine = String(args.script ?? "")
                .split("\n")
                .find((each) => each.trim() !== "");
            const what =
                args.url ??
                (args.ref ? `[${String(args.ref).replace(/^\[|\]$/g, "")}]` : undefined) ??
                args.selector ??
                (args.label ? `“${args.label}”` : undefined) ??
                args.key ??
                args.viewport ??
                firstLine ??
                (args.text !== undefined ? `“${args.text}”` : "");
            const typed =
                args.action === "type" && args.text !== undefined && what !== `“${args.text}”`
                    ? ` ← “${args.text}”`
                    : "";

            return {
                icon: "◎",
                label: `Browser ${args.action ?? ""}`,
                subject: short(`${what}${typed}`, 120),
                mono: true,
            };
        }

        case "ask": {
            const questions = Array.isArray(args.questions) ? args.questions : [];

            return {
                icon: "?",
                label: "Ask",
                // A peek line's call carries only short scalar arguments (`peekArgs`): no questions, no subject.
                subject:
                    questions.length === 0
                        ? ""
                        : questions.length === 1
                          ? short(String(questions[0]?.question ?? ""), 120)
                          : questions
                                .map((each) => each?.header)
                                .filter(Boolean)
                                .join(" · "),
                mono: false,
            };
        }

        case "subagent":
            return {
                icon: "⧉",
                label: `Subagent ${args.action ?? ""}`,
                subject: [args.name, args.message && short(args.message, 60)]
                    .filter(Boolean)
                    .join(" · "),
                mono: true,
            };

        case "transcript_search":
            return {
                icon: "⌕",
                label: "Search history",
                subject: [
                    args.query ? `“${short(args.query, 60)}”` : "",
                    args.role && args.role !== "all" ? args.role : "",
                ]
                    .filter(Boolean)
                    .join(" · "),
                mono: false,
            };

        case "transcript_read":
            return {
                icon: "↩",
                label: "Read history",
                subject: args.entryId !== undefined ? `e#${args.entryId}` : "",
                mono: true,
            };

        default: {
            const own = ownDescription(call.name, args);

            if (own !== undefined) {
                return { icon: "⚙", mono: false, own: true, ...own };
            }

            return {
                icon: "⚙",
                label: call.name,
                subject: short(argsLine(args), 100),
                mono: true,
            };
        }
    }
}
