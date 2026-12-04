/**
 * Slash commands, `!`/`!!` shell command parsing, and composer autocomplete (`/` commands from the server + `@` file
 * paths relative to the session folder).
 */
import {
    type AutocompleteItem,
    type AutocompleteProvider,
    type AutocompleteSuggestions,
    fuzzyFilter,
} from "@earendil-works/pi-tui";
import type { ExtensionCommand } from "./live.ts";
import { sanitizeLine } from "./sanitize.ts";

/** One prompt template or skill returned by `GET /api/c/:id/prompts`. */
export interface PromptCommand {
    name: string;
    description: string;
    argumentHint?: string;
    skill?: boolean;
}

/** A command offered in `/` autocomplete and dispatched by the TUI. */
export interface SlashCommandDef {
    name: string;
    args?: string;
    description: string;
    source: "builtin" | "extension" | "prompt" | "skill";
    extensionId?: string;
}

/** Built-in slash commands matching the web app (`web/commands.js`). */
export function builtinCommands(extensions: readonly string[] = []): SlashCommandDef[] {
    const has = (name: string) => extensions.includes(name);
    const list: SlashCommandDef[] = [
        {
            name: "model",
            args: "[name]",
            description: "Switch model or open model picker",
            source: "builtin",
        },
        { name: "thinking", args: "[level]", description: "Set thinking level", source: "builtin" },
        {
            name: "compact",
            args: "[what to keep]",
            description: "Summarize older messages to free up context",
            source: "builtin",
        },
        {
            name: "reset",
            args: "[handoff note]",
            description: "Start a new context (history stays)",
            source: "builtin",
        },
        { name: "new", args: "[folder]", description: "Start a new session", source: "builtin" },
        { name: "name", args: "[title]", description: "Rename this session", source: "builtin" },
        {
            name: "cwd",
            args: "[folder]",
            description: "Change working directory",
            source: "builtin",
        },
        {
            name: "instructions",
            args: "[text]",
            description: "Set session instructions for Pi",
            source: "builtin",
        },
        {
            name: "attach",
            args: "<path>",
            description: "Upload and attach a local file",
            source: "builtin",
        },
        {
            name: "cancel-upload",
            description: "Cancel a pending local file upload",
            source: "builtin",
        },
        {
            name: "decline",
            description: "Decline the active waiting approval or question",
            source: "builtin",
        },
        { name: "queue", description: "Edit or withdraw queued messages", source: "builtin" },
        {
            name: "mode",
            args: "[steer|queue|interrupt]",
            description: "Cycle or set send mode while Pi works",
            source: "builtin",
        },
        { name: "stop", description: "Stop Pi's current run", source: "builtin" },
        {
            name: "stop-shell",
            description: "Stop a running ! or !! shell command",
            source: "builtin",
        },
        {
            name: "retry",
            args: "[drop]",
            description: "Retry a failed send/shell/command unchanged (or /retry drop)",
            source: "builtin",
        },
        {
            name: "restore-draft",
            description: "Restore a draft saved aside during queue edit",
            source: "builtin",
        },
        {
            name: "view",
            description: "Open full detail view for selected/latest entry",
            source: "builtin",
        },
        {
            name: "find",
            args: "[text]",
            description: "Search loaded transcript and jump to a match",
            source: "builtin",
        },
        { name: "copy", description: "Copy Pi's last reply to clipboard", source: "builtin" },
        {
            name: "session",
            description: "Show model, context use, cost, and folder",
            source: "builtin",
        },
        { name: "resume", description: "Switch to another session", source: "builtin" },
        { name: "subagents", description: "Inspect this session's subagents", source: "builtin" },
        { name: "bg", description: "Inspect running background tasks", source: "builtin" },
        { name: "people", description: "Show who is present in this session", source: "builtin" },
        { name: "menu", description: "Open phone-friendly action menu", source: "builtin" },
        { name: "help", description: "Show keyboard shortcuts", source: "builtin" },
    ];

    if (has("pocket-plan")) {
        list.push({
            name: "plan",
            description: "Toggle plan mode (Pi proposes before changing files)",
            source: "builtin",
        });
    }

    if (has("pocket-goals")) {
        list.push({
            name: "until",
            args: "<command>",
            description: "Keep going until a check command passes",
            source: "builtin",
        });
    }

    return list;
}

/** Combine built-in commands, server extension commands, and session prompt templates/skills without duplicates. */
export function allSlashCommands(options: {
    extensions?: readonly string[];
    extensionCommands?: readonly ExtensionCommand[];
    prompts?: readonly PromptCommand[];
}): SlashCommandDef[] {
    const builtins = builtinCommands(options.extensions);
    const seen = new Set(builtins.map((cmd) => cmd.name));
    const out: SlashCommandDef[] = [...builtins];

    const promptNames = new Set((options.prompts ?? []).map((p) => p.name));

    for (const ext of options.extensionCommands ?? []) {
        if (seen.has(ext.name) || promptNames.has(ext.name)) {
            continue;
        }

        seen.add(ext.name);
        out.push({
            name: ext.name,
            ...(ext.args === undefined ? {} : { args: ext.args }),
            description: ext.description,
            source: "extension",
            extensionId: ext.id,
        });
    }

    for (const prompt of options.prompts ?? []) {
        if (seen.has(prompt.name)) {
            continue;
        }

        seen.add(prompt.name);
        out.push({
            name: prompt.name,
            ...(prompt.argumentHint === undefined ? {} : { args: prompt.argumentHint }),
            description: prompt.description,
            source: prompt.skill === true ? "skill" : "prompt",
        });
    }

    return out;
}

/** Parse a slash command from `text`, or return null if it is a normal message (e.g. `/etc/hosts`). */
export function parseSlashCommand(
    text: string,
    commands: readonly SlashCommandDef[],
): { command: SlashCommandDef; arg: string } | null {
    const match = /^\/([a-z][\w:-]*)(?:\s+([\s\S]*))?$/i.exec(text.trim());

    if (match === null) {
        return null;
    }

    const name = match[1]!.toLowerCase();
    const command = commands.find((each) => each.name.toLowerCase() === name);

    return command === undefined ? null : { command, arg: (match[2] ?? "").trim() };
}

/** True when `text` is a bare `!` or `!!` shell prefix without a command yet (finding 6). */
export function isIncompleteShellPrefix(text: string): boolean {
    const trimmed = text.trim();

    return trimmed === "!" || trimmed === "!!";
}

/**
 * Parse `!command` (share output with Pi: `context: true`) or `!!command` (visible to people, not sent to Pi:
 * `context: false`). Returns null if `text` does not start with `!`.
 */
export function parseShellCommand(text: string): { command: string; context: boolean } | null {
    const trimmed = text.trim();

    if (!trimmed.startsWith("!")) {
        return null;
    }

    const privateRun = trimmed.startsWith("!!");
    const command = (privateRun ? trimmed.slice(2) : trimmed.slice(1)).trim();

    if (command === "") {
        return null;
    }

    return { command, context: !privateRun };
}

/** Extract an active `@path` mention prefix right before `cursorCol` in `line`, or null. */
export function extractAtMention(line: string, cursorCol: number): string | null {
    const before = line.slice(0, cursorCol);
    const match = /(?:^|[\s([{])(@(?:"[^"]*|[^\s"]*))$/.exec(before);

    return match === null ? null : match[1]!;
}

/**
 * Composer autocomplete provider:
 * - `/` at the start of the message offers built-in, extension, and prompt/skill commands with descriptions.
 * - `@` anywhere offers file-path completion relative to the session's folder (`GET /api/c/:id/files`).
 */
export class PocketAutocompleteProvider implements AutocompleteProvider {
    readonly triggerCharacters = ["/", "@"];
    readonly #getCommands: () => readonly SlashCommandDef[];
    readonly #getFiles: () => Promise<readonly string[]>;

    constructor(
        getCommands: () => readonly SlashCommandDef[],
        getFiles: () => Promise<readonly string[]>,
    ) {
        this.#getCommands = getCommands;
        this.#getFiles = getFiles;
    }

    shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
        const line = lines[cursorLine] ?? "";

        return extractAtMention(line, cursorCol) !== null;
    }

    async getSuggestions(
        lines: string[],
        cursorLine: number,
        cursorCol: number,
        options: { signal: AbortSignal; force?: boolean },
    ): Promise<AutocompleteSuggestions | null> {
        const line = lines[cursorLine] ?? "";
        const before = line.slice(0, cursorCol);

        // Slash command completion at start of first line.
        if (cursorLine === 0 && before.startsWith("/") && !before.includes(" ")) {
            const query = before.slice(1).toLowerCase();
            const commands = this.#getCommands();
            const matched =
                query === ""
                    ? commands
                    : fuzzyFilter([...commands], query, (cmd) => `${cmd.name} ${cmd.description}`);

            if (matched.length === 0) {
                return null;
            }

            const items: AutocompleteItem[] = matched.slice(0, 14).map((cmd) => {
                const cleanName = sanitizeLine(cmd.name);
                const cleanArgs = cmd.args === undefined ? "" : ` ${sanitizeLine(cmd.args)}`;

                return {
                    value: cleanName,
                    label: `/${cleanName}${cleanArgs}`,
                    description: sanitizeLine(cmd.description),
                };
            });

            return { items, prefix: before };
        }

        // @ file path completion relative to the session's folder.
        const mention = extractAtMention(line, cursorCol);

        if (mention !== null) {
            const rawQuery = mention.slice(1).replace(/^"/, "");
            const files = await this.#getFiles();

            if (options.signal.aborted || files.length === 0) {
                return null;
            }

            const matched =
                rawQuery === ""
                    ? files.slice(0, 14)
                    : fuzzyFilter([...files], rawQuery, (path) => path).slice(0, 14);

            if (matched.length === 0) {
                return null;
            }

            const items: AutocompleteItem[] = matched.map((path) => {
                const cleanPath = sanitizeLine(path);

                return {
                    value: cleanPath.includes(" ") ? `@"${cleanPath}"` : `@${cleanPath}`,
                    label: cleanPath,
                };
            });

            return { items, prefix: mention };
        }

        return null;
    }

    applyCompletion(
        lines: string[],
        cursorLine: number,
        cursorCol: number,
        item: AutocompleteItem,
        prefix: string,
    ): { lines: string[]; cursorLine: number; cursorCol: number } {
        const line = lines[cursorLine] ?? "";
        const start = Math.max(0, cursorCol - prefix.length);
        const inserted = prefix.startsWith("/") ? `/${item.value} ` : `${item.value} `;
        const nextLine = `${line.slice(0, start)}${inserted}${line.slice(cursorCol)}`;
        const nextLines = [...lines];

        nextLines[cursorLine] = nextLine;

        return {
            lines: nextLines,
            cursorLine,
            cursorCol: start + inserted.length,
        };
    }
}
