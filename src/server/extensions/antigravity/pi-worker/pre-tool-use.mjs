import { readStdinJson } from "./lib/inbox.mjs";

const WRAPPERS = new Set(["exec", "command", "time", "nice", "sudo", "builtin"]);

/** Command base name past leading assignments and common wrappers (`env`, `exec`, `sudo`, ...). */
function commandName(words) {
    let i = 0;

    while (i < words.length) {
        const current = words[i];

        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(current)) {
            i += 1;
            continue;
        }

        const name = current.split("/").pop();

        if (name === "env") {
            i += 1;

            while (
                i < words.length &&
                (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))
            ) {
                i += words[i] === "-u" || words[i] === "-C" ? 2 : 1;
            }

            continue;
        }

        if (WRAPPERS.has(name)) {
            i += 1;

            while (i < words.length && words[i].startsWith("-")) {
                i += words[i] === "-n" || words[i] === "-u" ? 2 : 1;
            }

            continue;
        }

        return name;
    }

    return undefined;
}

/**
 * Best-effort check for detached daemon launches (`setsid`, `daemonize`, `nohup ... &`, `disown`)
 * at command position. Quoted strings and `#` comments are masked first so mentions in arguments pass.
 */
export function detectDetachedLaunch(command) {
    const masked = command
        .replace(/'[^']*'|"(?:\\.|[^"\\])*"|(?:^|(?<=\s))#[^\n]*/g, (match) =>
            match.startsWith("#") ? "" : "Q",
        )
        .replace(/[<>]&|&>>?/g, " ");
    const parts = masked.split(/(\n|&&|\|\||[;()&])/);

    for (let i = 0; i < parts.length; i += 2) {
        const background = parts[i + 1] === "&";

        for (const segment of parts[i].split("|")) {
            const words = segment.trim().split(/\s+/).filter(Boolean);
            const name = commandName(words);

            if (name === "setsid" || name === "daemonize" || name === "disown") {
                return name;
            }

            if (name === "nohup" && background) {
                return "nohup ... &";
            }
        }
    }

    return undefined;
}

function main() {
    const payload = readStdinJson();
    const toolCall =
        payload.toolCall !== null && typeof payload.toolCall === "object"
            ? payload.toolCall
            : undefined;

    if (toolCall?.name !== "run_command") {
        return;
    }

    const args = toolCall.args !== null && typeof toolCall.args === "object" ? toolCall.args : {};
    const command =
        typeof args.CommandLine === "string"
            ? args.CommandLine
            : typeof args.command === "string"
              ? args.command
              : "";
    const detached = detectDetachedLaunch(command);

    if (detached !== undefined) {
        const reason =
            `Do not launch detached daemons (${detached}) inside an agy turn — stopping the agy run stops what it started. ` +
            "Run a short smoke check in-turn and return the full runnable command in launch_requests for Pi to start via background.";

        process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
    }
}

try {
    main();
} catch {
    // Passthrough (empty stdout) on unexpected hook input.
}
