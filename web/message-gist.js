// What a message to Pi says at a glance: who or what sent it, and its words, without the app's wrapping. The boards and
// the peek tiles show it.
import { linkedAddress, takeOutcome } from "./agent-messages.js";
import { plainText, splitAttachments } from "./ui.js";

const FENCE_TAGS = /<\/?(?:subagent-report|linked-session-message|background-output)>\n?/g;
const VIA_HEAD = /^\[via ([^\]\n]{1,300})\] /;
const REPORT_HEAD = /(?:^|\n\n)\[subagent (\S+) (answered|failed|stopped|stalled)[^\]\n]*\]\s?/g;
const LINKED_OPEN = "<linked-session-message>\n";

// The board cuts the message at 2000 characters, so a closing tag may be gone.
export function messageGist(message) {
    let rest = splitAttachments(message).at(0).trim();
    let source;

    if (rest.startsWith("[scheduled] ")) {
        source = "Scheduled";
        rest = rest.slice("[scheduled] ".length);
    }

    const via = VIA_HEAD.exec(rest);

    if (via) {
        const linked = linkedAddress(via[1]) !== undefined;
        const open = rest.indexOf(LINKED_OPEN);

        source = linked ? "From a linked session" : `Via ${via[1]}`;
        rest =
            linked && open !== -1
                ? rest.slice(open + LINKED_OPEN.length)
                : rest.slice(via[0].length);
    }

    const heads = [...rest.matchAll(REPORT_HEAD)];

    if (heads.length > 0 && heads[0].index === 0) {
        const reports = heads.map((head, i) => {
            const body = rest.slice(
                head.index + head[0].length,
                heads[i + 1]?.index ?? rest.length,
            );
            const words = plainText(takeOutcome(body.replace(FENCE_TAGS, "")).text).trim();

            return { name: head[1], verb: head[2], words };
        });

        if (reports.length === 1) {
            const [{ name, verb, words }] = reports;

            return {
                source: `${verb === "answered" ? "Report" : capital(verb)} from subagent ${name}`,
                text: words || "No words",
            };
        }

        return {
            source: `Reports from ${reports.length} subagents`,
            text: reports
                .map(({ name, verb, words }) => `${name} (${verb}): ${words.split("\n")[0]}`)
                .join("\n"),
        };
    }

    return { source, text: plainText(rest.replace(FENCE_TAGS, "")).trim() || "No words" };
}

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
