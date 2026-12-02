import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readStdinJson } from "./lib/inbox.mjs";

function normalizePosix(filePath) {
    return filePath.split(sep).join("/").replace(/^\.\//, "");
}

/** Convert a simple glob (*, **, ?) into a RegExp matching POSIX-relative paths. */
function globToRegex(pattern) {
    const clean = normalizePosix(pattern.trim());
    let regex = "^";

    for (let i = 0; i < clean.length; i++) {
        const ch = clean[i];

        if (ch === "*" && clean[i + 1] === "*") {
            if (clean[i + 2] === "/") {
                regex += "(?:.*/)?";
                i += 2;
            } else {
                regex += ".*";
                i += 1;
            }
        } else if (ch === "*") {
            regex += "[^/]*";
        } else if (ch === "?") {
            regex += "[^/]";
        } else if (/[.+^${}()|[\]\\]/.test(ch)) {
            regex += `\\${ch}`;
        } else {
            regex += ch;
        }
    }

    regex += "$";

    return new RegExp(regex);
}

/** Walk up from start directories to find `.agents/protected-files.json`. */
function findProtectedConfig(startDirs) {
    const visited = new Set();

    for (const rawStart of startDirs) {
        if (typeof rawStart !== "string" || rawStart.trim() === "") {
            continue;
        }

        let dir = resolve(rawStart.trim());

        for (;;) {
            if (visited.has(dir)) {
                break;
            }

            visited.add(dir);

            const candidate = join(dir, ".agents", "protected-files.json");

            if (existsSync(candidate)) {
                return { root: dir, configPath: candidate };
            }

            if (existsSync(join(dir, ".git"))) {
                break;
            }

            const parent = dirname(dir);

            if (parent === dir) {
                break;
            }

            dir = parent;
        }
    }

    return undefined;
}

function loadProtectedPatterns(configPath) {
    const parsed = JSON.parse(readFileSync(configPath, "utf8"));
    const list = Array.isArray(parsed)
        ? parsed
        : parsed !== null && typeof parsed === "object" && Array.isArray(parsed.files)
          ? parsed.files
          : [];

    return list
        .filter((entry) => typeof entry === "string" && entry.trim() !== "")
        .map((entry) => ({
            pattern: entry.trim(),
            regex: globToRegex(entry.trim()),
        }));
}

function matchProtectedPath(targetPath, cwd, root, patterns) {
    if (typeof targetPath !== "string" || targetPath.trim() === "" || patterns.length === 0) {
        return undefined;
    }

    const base = typeof cwd === "string" && cwd.trim() !== "" ? cwd.trim() : root;
    const abs = isAbsolute(targetPath.trim())
        ? resolve(targetPath.trim())
        : resolve(base, targetPath.trim());
    const rel = relative(root, abs);

    if (rel === "" || rel.startsWith(`..${sep}`) || rel === ".." || isAbsolute(rel)) {
        return undefined;
    }

    const posixRel = normalizePosix(rel);

    for (const item of patterns) {
        if (item.regex.test(posixRel)) {
            return posixRel;
        }
    }

    return undefined;
}

/**
 * Strip single-quoted, double-quoted, and comment text from a shell command so strings like
 * `grep "setsid" file.js` or `echo "nohup"` do not false-positive as daemon launches.
 */
function stripQuotesAndComments(command) {
    let out = "";
    let mode = "normal";

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];

        if (mode === "single") {
            if (ch === "'") {
                mode = "normal";
            }

            out += " ";
            continue;
        }

        if (mode === "double") {
            if (ch === "\\" && i + 1 < command.length) {
                out += "  ";
                i += 1;
                continue;
            }

            if (ch === '"') {
                mode = "normal";
            }

            out += " ";
            continue;
        }

        if (ch === "\\" && i + 1 < command.length) {
            out += "  ";
            i += 1;
            continue;
        }

        if (ch === "'") {
            mode = "single";
            out += " ";
            continue;
        }

        if (ch === '"') {
            mode = "double";
            out += " ";
            continue;
        }

        if (ch === "#" && (i === 0 || /\s/.test(command[i - 1]))) {
            while (i < command.length && command[i] !== "\n") {
                i += 1;
            }

            out += "\n";
            continue;
        }

        out += ch;
    }

    return out;
}

/** Split an unquoted shell string into simple command segments on separators (including background `&`). */
function splitCommandSegments(unquoted) {
    // Split on &&, ||, ;, |, newlines, subshell parens, or standalone `&` (not `>&` or `<&`).
    return unquoted.split(/(?:&&|\|\||(?<![<>])&(?!&)|[;|\n()])/);
}

/** Return the first executable word of a command segment, skipping env/var assignments. */
function leadingCommandWord(segment) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    let idx = 0;

    while (idx < tokens.length) {
        const tok = tokens[idx];

        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
            idx += 1;
            continue;
        }

        if (tok === "env") {
            idx += 1;

            while (
                idx < tokens.length &&
                (tokens[idx].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]))
            ) {
                if (tokens[idx] === "-u" || tokens[idx] === "-C") {
                    idx += 2;
                } else {
                    idx += 1;
                }
            }

            continue;
        }

        if (tok === "exec" || tok === "command" || tok === "time") {
            idx += 1;
            continue;
        }

        return tok;
    }

    return undefined;
}

/** Detect detached daemon launches (`setsid`, `nohup ... &`, `disown`) at command position. */
function detectDetachedLaunch(command) {
    const unquoted = stripQuotesAndComments(command);
    const segments = splitCommandSegments(unquoted);

    for (const seg of segments) {
        const word = leadingCommandWord(seg);

        if (word === "setsid") {
            return "setsid";
        }

        if (word === "disown") {
            return "disown";
        }

        if (word === "nohup") {
            // Check whether the unquoted command backgrounds a job with standalone `&`.
            if (/(?:^|[^<>&])&(?!&)/.test(unquoted)) {
                return "nohup ... &";
            }
        }
    }

    return undefined;
}

/** Detect shell redirection or `tee` overwriting a protected shared file. */
function detectProtectedShellWrite(command, cwd, root, patterns) {
    if (patterns.length === 0) {
        return undefined;
    }

    // Allow sanctioned invocations of patch-json.mjs.
    if (/\bpatch-json\.mjs\b/.test(command)) {
        return undefined;
    }

    const targets = [];

    // Match `> path`, `>| path`, `>> path`, `1> path` (not `>&2` or `2>/dev/null`).
    const redirRegex = /(?:^|[^0-9&>])(?:1?>\|?|>>)\s*(?:"([^"]+)"|'([^']+)'|([^\s;|&<>]+))/g;
    let match;

    while ((match = redirRegex.exec(command)) !== null) {
        const candidate = match[1] ?? match[2] ?? match[3];

        if (candidate !== undefined && !candidate.startsWith("&")) {
            targets.push(candidate);
        }
    }

    // Match `tee [-a] path` at command position.
    const unquoted = stripQuotesAndComments(command);

    for (const seg of splitCommandSegments(unquoted)) {
        const tokens = seg.trim().split(/\s+/).filter(Boolean);

        if (tokens[0] === "tee") {
            for (const tok of tokens.slice(1)) {
                if (!tok.startsWith("-")) {
                    targets.push(tok);
                }
            }
        }
    }

    for (const target of targets) {
        const matched = matchProtectedPath(target, cwd, root, patterns);

        if (matched !== undefined) {
            return matched;
        }
    }

    return undefined;
}

/**
 * True passthrough for `PreToolUse`: exit 0 with empty stdout so Antigravity applies the
 * session's own permission mode (`--mode auto`, `accept-edits`, `skip-permissions`, etc.).
 * Note: `{}` denies with empty reason, and `{"decision":"allow"}` force-approves past prompts.
 */
function passthrough() {
    // Emit nothing on stdout.
}

function deny(reason) {
    process.stdout.write(`${JSON.stringify({ decision: "deny", reason })}\n`);
}

function main() {
    const payload = readStdinJson();
    const toolCall =
        payload.toolCall !== null && typeof payload.toolCall === "object"
            ? payload.toolCall
            : undefined;
    const toolName = typeof toolCall?.name === "string" ? toolCall.name : "";
    const args = toolCall?.args !== null && typeof toolCall?.args === "object" ? toolCall.args : {};
    const cwd = typeof payload.cwd === "string" ? payload.cwd : "";
    const workspacePaths = Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [];

    const protectedCfg = findProtectedConfig([cwd, ...workspacePaths]);
    const patterns =
        protectedCfg === undefined ? [] : loadProtectedPatterns(protectedCfg.configPath);

    if (toolName === "write_file" || toolName === "write_to_file") {
        const target =
            args.Path ?? args.TargetFile ?? args.path ?? args.target_file ?? args.FilePath;
        const matched =
            protectedCfg === undefined
                ? undefined
                : matchProtectedPath(target, cwd, protectedCfg.root, patterns);

        if (matched !== undefined) {
            deny(
                `Protected shared file "${matched}" is listed in .agents/protected-files.json. ` +
                    "Do not overwrite it wholesale; use patch-json.mjs to deep-merge while preserving existing keys.",
            );

            return;
        }

        passthrough();

        return;
    }

    if (toolName === "run_command") {
        const command =
            typeof args.CommandLine === "string"
                ? args.CommandLine
                : typeof args.command === "string"
                  ? args.command
                  : "";

        const detached = detectDetachedLaunch(command);

        if (detached !== undefined) {
            deny(
                `Do not launch detached daemons (${detached}) inside an agy turn — stopping the agy run would kill them. ` +
                    "Run a 2-5 step (or 1-item) smoke test in-turn and return the full runnable command in launch_requests for Pi to start via background.",
            );

            return;
        }

        const protectedTarget =
            protectedCfg === undefined
                ? undefined
                : detectProtectedShellWrite(command, cwd, protectedCfg.root, patterns);

        if (protectedTarget !== undefined) {
            deny(
                `Shell redirection/tee targets protected shared file "${protectedTarget}" (.agents/protected-files.json). ` +
                    "Do not overwrite it wholesale; use patch-json.mjs to deep-merge while preserving existing keys.",
            );

            return;
        }

        passthrough();

        return;
    }

    passthrough();
}

try {
    main();
} catch {
    passthrough();
}
