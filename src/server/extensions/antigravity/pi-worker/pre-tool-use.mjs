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
 * Read a shell command into words and operators, as a POSIX shell would: quoted text stays inside its word (so
 * `tee "a.json"` names a.json, and `echo "x > y"` redirects nothing), comments are dropped, and a digit before `>`
 * belongs to the redirection.
 */
export function shellTokens(command) {
    const tokens = [];
    let word = null;
    // Whether the shell expands something in the word: an unquoted `*?[`, a leading `~`, or `$` and a backquote
    // outside single quotes. Quoted or escaped, they are literal (`'app/[slug]/page.tsx'`).
    let expands = false;

    const push = () => {
        if (word !== null) {
            tokens.push({ type: "word", value: word, expands });
            word = null;
            expands = false;
        }
    };

    const operator = /^(?:&>>|&>|>>|>\||>&|>|<<|<&|<|&&|\|\||\||;|&|\(|\))/;
    let i = 0;

    while (i < command.length) {
        const ch = command[i];

        if (ch === "'") {
            const close = command.indexOf("'", i + 1);
            const stop = close < 0 ? command.length : close;

            word = (word ?? "") + command.slice(i + 1, stop);
            i = stop + 1;
            continue;
        }

        if (ch === '"') {
            let j = i + 1;
            let text = "";

            while (j < command.length && command[j] !== '"') {
                if (
                    command[j] === "\\" &&
                    j + 1 < command.length &&
                    '"\\$`'.includes(command[j + 1])
                ) {
                    text += command[j + 1];
                    j += 2;
                } else {
                    expands ||= command[j] === "$" || command[j] === "`";
                    text += command[j];
                    j += 1;
                }
            }

            word = (word ?? "") + text;
            i = j + 1;
            continue;
        }

        if (ch === "\\" && i + 1 < command.length) {
            if (command[i + 1] !== "\n") {
                word = (word ?? "") + command[i + 1];
            }

            i += 2;
            continue;
        }

        if (ch === "#" && word === null) {
            while (i < command.length && command[i] !== "\n") {
                i += 1;
            }

            continue;
        }

        if (ch === " " || ch === "\t") {
            push();
            i += 1;
            continue;
        }

        if (ch === "\n") {
            push();
            tokens.push({ type: "op", value: ";" });
            i += 1;
            continue;
        }

        const match = operator.exec(command.slice(i));

        if (match !== null) {
            const op = match[0];

            // `2>` and `1>>`: the digits are the redirection's file descriptor, not a word.
            if ((op[0] === ">" || op[0] === "<") && word !== null && /^\d+$/.test(word)) {
                word = null;
                expands = false;
            } else {
                push();
            }

            tokens.push({ type: "op", value: op });
            i += op.length;
            continue;
        }

        expands ||= "$`*?[".includes(ch) || (ch === "~" && word === null);
        word = (word ?? "") + ch;
        i += 1;
    }

    push();

    return tokens;
}

const SEPARATORS = new Set(["&&", "||", "|", ";", "&", "(", ")"]);
const WRITES = new Set([">", ">>", ">|", "&>", "&>>"]);
/** Words that run the next word as the command. */
const WRAPPERS = new Set(["exec", "command", "time", "nice", "sudo", "builtin"]);

const baseName = (word) => word.split("/").pop();

/** The simple commands of a command line: words, redirections, and whether `&` runs them in the background. */
function simpleCommands(command) {
    const out = [];
    // How deep in `( … )` subshells a command is: a `cd` inside one ends with it.
    let depth = 0;
    let current = { words: [], expands: [], redirects: [], background: false, depth };
    // The commands of the pipeline being read: `&` at its end backgrounds all of them.
    let pipeline = [];
    const tokens = shellTokens(command);

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];

        if (token.type === "op" && SEPARATORS.has(token.value)) {
            if (token.value === "(") {
                depth += 1;
            } else if (token.value === ")") {
                depth = Math.max(0, depth - 1);
            }

            pipeline.push(current);
            current = { words: [], expands: [], redirects: [], background: false, depth };

            if (token.value !== "|") {
                for (const one of pipeline) {
                    one.background = token.value === "&";
                }

                out.push(...pipeline);
                pipeline = [];
            }

            continue;
        }

        if (token.type === "op") {
            const next = tokens[i + 1];

            if (next?.type === "word") {
                current.redirects.push({
                    op: token.value,
                    target: next.value,
                    expands: next.expands,
                });
                i += 1;
            }

            continue;
        }

        current.words.push(token.value);
        current.expands.push(token.expands);
    }

    out.push(...pipeline, current);

    return out.filter((one) => one.words.length > 0 || one.redirects.length > 0);
}

/** The command a simple command runs, past assignments and wrappers such as `env` and `exec`, by base name. */
function commandWord(words) {
    let i = 0;

    while (i < words.length) {
        const word = words[i];

        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
            i += 1;
            continue;
        }

        const name = baseName(word);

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

        return { name, at: i };
    }

    return undefined;
}

/** Detect detached daemon launches (`setsid`, `nohup ... &`, `disown`) at command position, by base name. */
export function detectDetachedLaunch(command) {
    for (const one of simpleCommands(command)) {
        const found = commandWord(one.words);

        if (found === undefined) {
            continue;
        }

        if (found.name === "setsid" || found.name === "daemonize") {
            return found.name;
        }

        if (found.name === "disown") {
            return "disown";
        }

        if (found.name === "nohup" && one.background) {
            return "nohup ... &";
        }
    }

    return undefined;
}

/**
 * Detect a redirection or `tee` that overwrites a protected shared file. Targets resolve against the folder the
 * command is in at that point: `cd` and `pushd` move it, and a `cd` inside `( … )` ends with the subshell. A target
 * whose place cannot be known (a variable, `~`, a glob, or a relative path after a `cd` that cannot be followed) is
 * reported as `unknown`, since it could be a protected file.
 */
export function detectProtectedShellWrite(command, cwd, root, patterns) {
    if (patterns.length === 0) {
        return undefined;
    }

    const start = typeof cwd === "string" && cwd.trim() !== "" ? resolve(cwd.trim()) : root;
    // The folder at each subshell depth; undefined: a `cd` that cannot be followed.
    const folders = [start];
    let lastDepth = 0;

    for (const one of simpleCommands(command)) {
        for (let d = lastDepth + 1; d <= one.depth; d++) {
            folders[d] = folders[d - 1];
        }

        lastDepth = one.depth;

        const here = folders[one.depth];
        const targets = [];

        for (const redirect of one.redirects) {
            if (redirect.op === ">&" && /^(?:\d+|-)$/.test(redirect.target)) {
                continue;
            }

            if (WRITES.has(redirect.op) || redirect.op === ">&") {
                targets.push({ path: redirect.target, expands: redirect.expands });
            }
        }

        const found = commandWord(one.words);

        if (found?.name === "tee") {
            for (let w = found.at + 1; w < one.words.length; w++) {
                if (!one.words[w].startsWith("-")) {
                    targets.push({ path: one.words[w], expands: one.expands[w] });
                }
            }
        }

        for (const { path: target, expands } of targets) {
            if (expands || (here === undefined && !isAbsolute(target))) {
                return { unknown: target };
            }

            const matched = matchProtectedPath(
                isAbsolute(target) ? target : resolve(here, target),
                start,
                root,
                patterns,
            );

            if (matched !== undefined) {
                return { path: matched };
            }
        }

        if (found?.name === "cd" || found?.name === "pushd") {
            const at = one.words.findIndex((word, w) => w > found.at && !word.startsWith("-"));
            const to = at < 0 ? undefined : one.words[at];

            folders[one.depth] =
                to === undefined || one.expands[at] || (here === undefined && !isAbsolute(to))
                    ? undefined
                    : resolve(here ?? "/", to);
        } else if (found?.name === "popd") {
            folders[one.depth] = undefined;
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

        if (protectedTarget?.path !== undefined) {
            deny(
                `Shell redirection/tee targets protected shared file "${protectedTarget.path}" (.agents/protected-files.json). ` +
                    "Do not overwrite it wholesale; use patch-json.mjs to deep-merge while preserving existing keys.",
            );

            return;
        }

        if (protectedTarget?.unknown !== undefined) {
            deny(
                `This workspace protects shared files (.agents/protected-files.json), and where "${protectedTarget.unknown}" lands cannot be known before the command runs. ` +
                    "Write to a literal path, relative to the workspace or absolute, with no variables, globs, or untraceable cd.",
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
