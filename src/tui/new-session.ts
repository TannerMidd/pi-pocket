/**
 * New-session overlay: choose a folder from the person's favorite folders, recent folders, or by typing/completing a
 * path on the server (`GET /api/fs`), with optional git worktree creation (`Ctrl+W`).
 */
import {
    type Component,
    type Focusable,
    fuzzyFilter,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
} from "@earendil-works/pi-tui";
import type { FolderListing, PocketTransport } from "./client.ts";
import { shortFolder, tilde, truncate } from "./format.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import { Scope } from "./scope.ts";
import { theme } from "./theme.ts";

export interface FolderChoice {
    path: string;
    group: "favorite" | "recent" | "subdir" | "current";
    label: string;
}

/** Build a deduplicated list of folder choices from favorites, recent folders, and browsed subdirectories. */
export function buildFolderChoices(options: {
    favorites: readonly string[];
    recent: readonly string[];
    listing?: FolderListing;
    currentCwd?: string;
    home?: string;
}): FolderChoice[] {
    const seen = new Set<string>();
    const out: FolderChoice[] = [];
    const home = options.home ?? options.listing?.home;

    const add = (path: string, group: FolderChoice["group"], label?: string) => {
        if (path === "" || seen.has(path)) {
            return;
        }

        seen.add(path);
        out.push({ path, group, label: label ?? tilde(path, home) });
    };

    if (options.currentCwd !== undefined) {
        add(options.currentCwd, "current", `${tilde(options.currentCwd, home)} (current)`);
    }

    for (const fav of options.favorites) {
        add(fav, "favorite");
    }

    for (const rec of options.recent) {
        add(rec, "recent");
    }

    for (const dir of options.listing?.dirs ?? []) {
        add(dir.path, "subdir", `${dir.name}/`);
    }

    return out;
}

export class NewSessionOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #client: PocketTransport;
    readonly #scope: Scope;
    readonly #favorites: readonly string[];
    readonly #recentFallback: readonly string[];
    readonly #currentCwd: string | undefined;
    readonly #home: string | undefined;
    readonly #onCreate: (cwd: string, worktree: boolean) => void;
    readonly #onCancel: () => void;
    readonly #onRender: () => void;
    readonly #maxHeight: () => number;
    readonly #input: Input;
    #browseScope: Scope | undefined;
    #listing: FolderListing | undefined;
    #loading = true;
    #error: string | undefined;
    #cursor = 0;
    #top = 0;
    #worktree = false;

    constructor(options: {
        client: PocketTransport;
        scope?: Scope;
        favorites: readonly string[];
        recent: readonly string[];
        initialCwd?: string;
        home?: string;
        onCreate: (cwd: string, worktree: boolean) => void;
        onCancel: () => void;
        onRender: () => void;
        maxHeight?: () => number;
    }) {
        this.#client = options.client;
        this.#scope = options.scope ?? new Scope();
        this.#favorites = options.favorites;
        this.#recentFallback = options.recent;
        this.#currentCwd = options.initialCwd;
        this.#home = options.home;
        this.#onCreate = options.onCreate;
        this.#onCancel = options.onCancel;
        this.#onRender = options.onRender;
        this.#maxHeight = options.maxHeight ?? (() => 12);
        this.#input = new Input({
            prompt: "Path: ",
            placeholder: "folder or pick below",
        });
        this.#input.focused = true;
        this.#input.onEscape = () => this.#onCancel();
        this.#input.onSubmit = () => this.#submit();

        void this.#browse(options.initialCwd ?? "~");
    }

    async #browse(path: string): Promise<void> {
        this.#browseScope?.close();
        const browseScope = this.#scope.child();

        this.#browseScope = browseScope;
        this.#loading = true;
        this.#error = undefined;
        this.#onRender();

        const res = await browseScope.run(
            this.#client.listFolders(path, false, browseScope.signal),
        );

        if (res === undefined) {
            return;
        }

        this.#loading = false;

        if (res.ok) {
            this.#listing = res.value;
            this.#error = undefined;
        } else {
            this.#error = (res.error as Error).message;
        }

        this.#onRender();
    }

    #resolvedHome(): string | undefined {
        return this.#home ?? this.#listing?.home;
    }

    #choices(): FolderChoice[] {
        const home = this.#resolvedHome();
        const all = buildFolderChoices({
            favorites: this.#favorites,
            recent: this.#listing?.recent ?? this.#recentFallback,
            ...(this.#listing === undefined ? {} : { listing: this.#listing }),
            ...(this.#currentCwd === undefined ? {} : { currentCwd: this.#currentCwd }),
            ...(home === undefined ? {} : { home }),
        });
        const query = this.#input.getValue().trim();

        if (query === "") {
            return all;
        }

        // If typing a path with slashes, match by path prefix or fuzzy match.
        return fuzzyFilter(all, query, (item) => `${item.path} ${item.label}`);
    }

    #submit(): void {
        const typed = this.#input.getValue().trim();
        const choices = this.#choices();
        const picked = choices[this.#cursor];

        // If the user explicitly typed an absolute or ~/ path that isn't a filter match, use it directly.
        if (
            typed !== "" &&
            (typed.startsWith("/") || typed.startsWith("~")) &&
            (picked === undefined || picked.path === typed)
        ) {
            this.#onCreate(typed, this.#worktree);

            return;
        }

        const target = picked?.path ?? (typed !== "" ? typed : (this.#currentCwd ?? "~"));

        this.#onCreate(target, this.#worktree);
    }

    #completePath(): void {
        const typed = this.#input.getValue().trim();
        const choices = this.#choices();
        const picked = choices[this.#cursor];

        if (picked !== undefined) {
            const shown = sanitizeLine(tilde(picked.path, this.#resolvedHome()));

            this.#input.setValue(shown.endsWith("/") ? shown : `${shown}/`);
            this.#cursor = 0;
            void this.#browse(picked.path);

            return;
        }

        if (typed.startsWith("/") || typed.startsWith("~")) {
            const slash = typed.lastIndexOf("/");
            const dir = slash <= 0 ? (typed.startsWith("~") ? "~" : "/") : typed.slice(0, slash);

            void this.#browse(dir);
        }
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const choices = this.#choices();

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                this.#onCancel();
            }
        } else if (matchesKey(data, "up")) {
            this.#cursor = Math.max(0, this.#cursor - 1);
            this.#onRender();
        } else if (matchesKey(data, "down")) {
            this.#cursor = Math.min(Math.max(0, choices.length - 1), this.#cursor + 1);
            this.#onRender();
        } else if (matchesKey(data, "tab")) {
            if (!repeat) {
                this.#completePath();
            }
        } else if (matchesKey(data, "ctrl+w")) {
            if (!repeat) {
                this.#worktree = !this.#worktree;
                this.#onRender();
            }
        } else if (matchesKey(data, "enter")) {
            if (!repeat) {
                this.#submit();
            }
        } else {
            const before = this.#input.getValue();

            this.#input.handleInput(data);
            const after = this.#input.getValue();

            if (after !== before) {
                this.#cursor = 0;

                if (after.endsWith("/") && (after.startsWith("/") || after.startsWith("~"))) {
                    void this.#browse(after.slice(0, -1) || "/");
                }
            }

            this.#onRender();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);
        const rows: string[] = [...this.#input.render(inner), theme.faint("─".repeat(inner))];
        const choices = this.#choices();
        const maxRows = Math.max(4, Math.min(12, this.#maxHeight()));

        this.#cursor = Math.min(this.#cursor, Math.max(0, choices.length - 1));
        this.#top = Math.min(
            Math.max(this.#top, this.#cursor - maxRows + 1),
            this.#cursor,
            Math.max(0, choices.length - maxRows),
        );
        this.#top = Math.max(0, this.#top);

        if (this.#error !== undefined) {
            rows.push(theme.danger(truncate(sanitizeLine(this.#error), inner)));
        }

        if (choices.length === 0) {
            rows.push(
                theme.muted(
                    this.#loading ? "Loading folders…" : "Press Enter to open the typed path.",
                ),
            );
        } else {
            const home = this.#resolvedHome();
            const labelMax = Math.max(12, inner - 4);

            choices.slice(this.#top, this.#top + maxRows).forEach((choice, offset) => {
                const at = this.#top + offset;
                const here = at === this.#cursor;
                const badge =
                    choice.group === "favorite"
                        ? theme.warning("★")
                        : choice.group === "current"
                          ? theme.accent("●")
                          : choice.group === "recent"
                            ? theme.cyan("↺")
                            : theme.muted("▸");
                const display = sanitizeLine(
                    choice.group === "subdir"
                        ? truncate(sanitizeLine(choice.label), labelMax)
                        : choice.group === "current"
                          ? `${shortFolder(sanitizeLine(choice.path), Math.max(8, labelMax - 10), home)} (current)`
                          : shortFolder(sanitizeLine(choice.path), labelMax, home),
                );
                const text = here ? theme.accent(theme.bold(display)) : display;

                rows.push(truncate(`${here ? theme.accent("›") : " "} ${badge} ${text}`, inner));
            });
        }

        const worktreeNote = this.#worktree
            ? theme.magenta("worktree: on")
            : theme.muted("worktree: off");
        const title = `New session${this.#worktree ? " (worktree)" : ""}`;

        rows.push("", `${worktreeNote} ${theme.faint("· Ctrl+W toggle")}`);

        return frameBox(title, rows, width, [
            "Enter create",
            "Esc cancel",
            "Tab complete",
            "↑↓ pick",
        ]);
    }
}
