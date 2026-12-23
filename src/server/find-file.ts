/**
 * Finding the file that a path in a message means. Pi writes paths as it thinks of them: from the working folder, with
 * that folder's own name in front, from the top of the repository, or from a folder it moved to. This module only says
 * where to look and which names end the same way. It opens nothing: `Workspace.findFile` checks each place with the
 * person's own rights.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { expandHome } from "./paths.ts";
import type { ClientEntry } from "./projection.ts";

/** How many files and folders of a session's tool calls are kept, the newest last. */
const FILES_KEPT = 500;
const FOLDERS_KEPT = 20;

/** How many of a session's newest entries are read for them. */
export const ENTRIES_READ = 2000;

/** The longest path that is looked for in more places than the one it names. */
export const PATH_LONGEST = 1024;

/** How many matches a search gives, and how many names it checks on the disk for them. */
export const MATCHES_SHOWN = 12;
export const MATCHES_CHECKED = 50;

/** The files and folders a session's tool calls named, as whole paths, the newest last. */
export type ToolPlaces = { files: string[]; folders: string[] };

/** A path as written, and without the quotes around it or the punctuation that ends the sentence it is in. */
export function writtenForms(path: string): string[] {
    const trimmed = path
        .trim()
        .replace(/^(["'`])(.+)\1/, "$2")
        .replace(/([^./\\])[.,;:!?)\]}'"`]+$/, "$1");

    return trimmed === "" ? [path] : [...new Set([path, trimmed])];
}

/** The top of the git repository or worktree that holds `folder`, spelled as `folder` is. */
export function repositoryRoot(folder: string): string | undefined {
    return repositoryRoots([folder])[0];
}

/** The repositories that hold these folders, each once. A folder above several of them is looked at once. */
function repositoryRoots(folders: readonly string[]): string[] {
    const seen = new Set<string>();
    const roots = new Set<string>();

    for (const folder of folders) {
        for (let at = resolve(folder); !seen.has(at); at = dirname(at)) {
            seen.add(at);

            if (existsSync(join(at, ".git"))) {
                roots.add(at);
                break;
            }
        }
    }

    return [...roots];
}

/** `path` without the end of `folder` that it repeats: `app/a.ts` in `/work/app` is `a.ts`, or undefined. */
export function withoutRepeat(folder: string, path: string): string | undefined {
    const above = folder.split(sep).filter(Boolean);
    const parts = path.replace(/^(?:\.\/)+/, "").split(sep === "\\" ? /[/\\]/ : "/");

    for (let count = Math.min(above.length, parts.length - 1); count > 0; count--) {
        if (above.slice(-count).every((name, index) => name === parts[index])) {
            return parts.slice(count).join("/") || ".";
        }
    }

    return undefined;
}

/** The words of a shell command, without their quotes; what separates two commands is a word of its own. */
function words(command: string): string[] {
    return [...command.matchAll(/"([^"]*)"|'([^']*)'|(&&|\|\||[;|&\n()])|([^\s;|&()"'<>]+)/g)].map(
        (match) => match[1] ?? match[2] ?? match[3] ?? match[4]!,
    );
}

/** What a shell command names: the folders it moves to (`cd`, `git -C`), and its words that look like files. */
function commandPlaces(cwd: string, command: string): ToolPlaces {
    const files: string[] = [];
    const folders: string[] = [];
    const all = words(command);
    let at = cwd;

    all.forEach((word, index) => {
        const before = all[index - 1];

        if (before === "cd" || before === "pushd" || before === "-C") {
            if (/^[-$]/.test(word)) {
                return;
            }

            const folder = resolve(at, expandHome(word));

            folders.push(folder);

            // `git -C` works elsewhere for one command only.
            if (before !== "-C") {
                at = folder;
            }
        } else if (/^[^-$*?{}]*[^/$*?{}]\.[A-Za-z0-9]{1,10}$/.test(word) && !word.includes("://")) {
            files.push(resolve(at, expandHome(word)));
        }
    });

    return { files, folders };
}

/**
 * The places that these entries' tool calls named. `cwd` is the session's folder. `scripts`: with the calls of codemode's
 * scripts, which only the owner sees.
 */
export function toolPlaces(
    entries: readonly ClientEntry[],
    cwd: string,
    scripts = true,
): ToolPlaces {
    const files: string[] = [];
    const folders: string[] = [];

    const add = (args: Record<string, unknown>) => {
        for (const name of ["cwd", "folder", "workdir"]) {
            const folder = args[name];

            if (typeof folder === "string" && folder !== "") {
                folders.push(resolve(cwd, expandHome(folder)));
            }
        }

        if (typeof args.path === "string" && args.path !== "") {
            files.push(resolve(cwd, expandHome(args.path)));
        }

        if (typeof args.command === "string") {
            const named = commandPlaces(cwd, args.command);

            files.push(...named.files);
            folders.push(...named.folders);
        }
    };

    for (const entry of entries) {
        if (entry.kind === "assistant") {
            for (const block of entry.blocks) {
                if (block.type === "toolCall") {
                    add(block.args);
                }
            }
        } else if (entry.kind === "toolResult" && scripts) {
            const calls = (entry.details as { calls?: unknown } | undefined)?.calls;

            for (const call of Array.isArray(calls) ? (calls as unknown[]) : []) {
                if (typeof call === "object" && call !== null) {
                    add({ path: (call as { path?: unknown }).path });
                }
            }
        }
    }

    return { files, folders };
}

/** Two lists of places as one: each place once, where it was named last, and the oldest dropped. */
export function joinPlaces(before: ToolPlaces, after: ToolPlaces): ToolPlaces {
    const newest = (paths: string[], kept: number) =>
        [...new Set(paths.reverse())].slice(0, kept).reverse();

    return {
        files: newest([...before.files, ...after.files], FILES_KEPT),
        folders: newest([...before.folders, ...after.folders], FOLDERS_KEPT),
    };
}

/** Whether a path as written is whole (`/…`, `~/…`). */
const isWhole = (written: string) => isAbsolute(expandHome(writtenForms(written).at(-1)!));

/** Whether a path says where it starts, or goes up (`/…`, `~/…`, `./…`, `../…`, `C:\…`), in quotes or not. */
export const isAnchored = (written: string) =>
    isWhole(written) ||
    /^["'`\s]*(?:[/\\~]|\.{1,2}(?:[/\\]|$)|[A-Za-z]:[/\\])|(?:^|[/\\])\.\.(?:[/\\]|$)/.test(
        written,
    );

/**
 * Where a written path may lead by itself, best first: the working folder, the same without a repeated folder name,
 * then the top of the repository in the same two ways.
 */
export function directPlaces(written: string, cwd: string): string[] {
    const forms = writtenForms(written);
    const places = forms.map((form) => resolve(cwd, expandHome(form)));

    if (isWhole(written)) {
        return [...new Set(places)];
    }

    // `../a.ts` goes up from the working folder, not from the repository.
    const root = forms.some((form) => form.split("/").includes("..")) ? cwd : repositoryRoot(cwd);

    for (const folder of new Set([cwd, root ?? cwd])) {
        places.push(...forms.map((form) => resolve(folder, form)));

        for (const form of forms) {
            const rest = withoutRepeat(folder, form);

            if (rest !== undefined) {
                places.push(resolve(folder, rest));
            }
        }
    }

    return [...new Set(places)];
}

/**
 * Where a written path may lead by what the session's tool calls named (`used`): the files that end with it, then the
 * folders, their repositories, and `others` (the linked sessions' folders), the newest first. None is surer than
 * another: when several are there, a person chooses.
 */
export function usedPlaces(
    written: string,
    used: ToolPlaces,
    others: readonly string[] = [],
): string[] {
    if (isAnchored(written)) {
        return [];
    }

    const forms = writtenForms(written);
    const files = used.files.toReversed();
    const folders = used.folders.toReversed();
    const roots = repositoryRoots([
        ...folders,
        ...files.slice(0, FOLDERS_KEPT).map((file) => dirname(file)),
    ]);
    const places = forms.flatMap((form) => files.filter((file) => file.endsWith(join(sep, form))));

    for (const folder of new Set([...folders, ...roots, ...others])) {
        places.push(...forms.map((form) => resolve(folder, form)));
    }

    return [...new Set(places)];
}

/**
 * The names among `files` that end as `written` does. `whole`: they end with all of it. Otherwise they share its last
 * name and as many folders before it as any of them does: a file that moved, say. A folder matches when no file does.
 * The nearest to the top come first.
 */
export function sameEnding(
    files: readonly string[],
    written: string,
): { whole: boolean; paths: string[] } {
    const parts = (writtenForms(written).at(-1) ?? written)
        .split(/[/\\]/)
        .filter((part) => part !== "" && part !== "." && part !== ".." && part !== "~");
    const name = parts.at(-1);

    if (name === undefined) {
        return { whole: false, paths: [] };
    }

    let best = 1;
    let paths: string[] = [];

    const look = (path: string) => {
        if (path !== name && !path.endsWith(`/${name}`)) {
            return;
        }

        const own = path.split("/");
        let shared = 1;

        while (
            shared < own.length &&
            shared < parts.length &&
            own.at(-1 - shared) === parts.at(-1 - shared)
        ) {
            shared++;
        }

        if (shared > best) {
            best = shared;
            paths = [];
        }

        if (shared === best) {
            paths.push(path);
        }
    };

    if (!/[/\\]$/.test(written)) {
        files.forEach(look);
    }

    if (paths.length === 0) {
        const folders = new Set<string>();

        for (const file of files) {
            const inside = `/${file}`;

            for (
                let at = inside.indexOf(`/${name}/`);
                at !== -1;
                at = inside.indexOf(`/${name}/`, at + 1)
            ) {
                folders.add(inside.slice(1, at + name.length + 1));
            }
        }

        folders.forEach(look);
    }

    const depth = (path: string) => path.split("/").length;

    return {
        whole: best === parts.length,
        paths: paths.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : 1)),
    };
}
