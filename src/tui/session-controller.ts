/**
 * Session controller for pocket-tui: manages session switching, per-session scroll memory, protocol-5 paged loading of
 * earlier entries, full-entry fetches for clipped rows, prompt/file autocomplete caches, and outgoing typing indicators.
 */
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { ClientEntry } from "../server/projection.ts";
import { allSlashCommands, type PromptCommand, type SlashCommandDef } from "./commands.ts";
import { type Clock, systemClock } from "./clock.ts";
import type { Live } from "./live.ts";
import type { ScreenMode } from "./rex-bridge.ts";
import {
    loadedFrom,
    mergeEarlierEntries,
    mergeFullEntry,
    type Row,
    type SessionView,
} from "./state.ts";

export interface SavedScroll {
    scrollTop: number;
    followingEnd: boolean;
}

/**
 * Determine whether the active session should load the next page of earlier entries.
 * Returns the `before` entry id to request, or `undefined` when no load is needed.
 */
export function shouldLoadEarlier(
    mode: ScreenMode,
    view: SessionView | undefined,
    loadingSession: number | undefined,
    scrollTop: number,
    selectedIndex: number,
): number | undefined {
    if (mode !== "session" || view === undefined || loadingSession === view.id) {
        return undefined;
    }

    const start = loadedFrom(view);

    if (start <= 0) {
        return undefined;
    }

    const nearTop = scrollTop <= 6;
    const selectingTop = selectedIndex >= 0 && selectedIndex <= 3;

    if (!nearTop && !selectingTop) {
        return undefined;
    }

    return view.order[start];
}

/** Return the entry ids that must be fetched in full when `row` is expanded. */
export function fullEntryIdsToFetch(row: Row): number[] {
    const ids: number[] = [];

    if (row.kind === "thinking" && row.partial === true && row.entryId !== undefined) {
        ids.push(row.entryId);
    } else if (row.kind === "call") {
        if ((row.partial === true || row.argsClipped !== undefined) && row.entryId !== undefined) {
            ids.push(row.entryId);
        }

        if (
            (row.partial === true || row.resultClipped !== undefined) &&
            row.resultEntryId !== undefined
        ) {
            ids.push(row.resultEntryId);
        }
    }

    return ids;
}

/** Resolve a user-entered local attachment path against `~` and the session folder. */
export function resolveLocalAttachPath(rawPath: string, cwd: string, home = homedir()): string {
    const expanded = rawPath.startsWith("~/")
        ? resolve(home, rawPath.slice(2))
        : rawPath === "~"
          ? home
          : rawPath;

    return isAbsolute(expanded) ? expanded : resolve(cwd, expanded);
}

/** Extract the user's own previous messages from `view` for composer ↑ history seeding. */
export function userHistoryMessages(view: SessionView, me: string | undefined): string[] {
    return view.order
        .map((id) => view.entries.get(id))
        .filter(
            (entry): entry is Extract<ClientEntry, { kind: "user" }> =>
                entry?.kind === "user" && (entry.from === undefined || entry.from === me),
        )
        .map((entry) => entry.text);
}

export interface SessionControllerHooks {
    getMode(): ScreenMode;
    getScrollState(): SavedScroll;
    getSelectedIndex(): number;
    getTranscriptLineCount(): number;
    renderTranscriptLines(): number;
    anchorScroll(scrollTop: number): void;
    onViewMutated(): void;
    requestRender(): void;
}

/** Stateful controller for session switching, paging, caches, and typing signals. */
export class SessionController {
    readonly #live: Live;
    readonly #hooks: SessionControllerHooks;
    readonly #clock: Clock;
    readonly #scrollPositions = new Map<number, SavedScroll>();
    #pendingScrollRestore: ({ session: number } & SavedScroll) | undefined;
    #promptsCache: { session: number; cwd: string; at: number; list: PromptCommand[] } | undefined;
    #filesCache:
        { session: number; cwd: string; version: string; at: number; files: string[] } | undefined;
    #loadingEarlierSession: number | undefined;
    #lastTypingSent = 0;
    #typingActive = false;

    constructor(live: Live, hooks: SessionControllerHooks, clock: Clock = systemClock) {
        this.#live = live;
        this.#hooks = hooks;
        this.#clock = clock;
    }

    /** Save the active session's scroll position before switching away. */
    saveScrollPosition(): void {
        const current = this.#live.state.session;

        if (current !== undefined && this.#live.state.view?.id === current) {
            this.#scrollPositions.set(current, this.#hooks.getScrollState());
        }
    }

    /**
     * Prepare to open `id`. Returns `{ sameSession, hasSavedScroll }` so the shell knows whether to reset UI state
     * and whether to jump to the end once the view arrives.
     */
    prepareOpen(id: number): { sameSession: boolean; hasSavedScroll: boolean } {
        this.saveScrollPosition();
        const sameSession = this.#live.state.session === id && this.#live.state.view?.id === id;

        if (!sameSession) {
            this.#promptsCache = undefined;
            this.#filesCache = undefined;
            const saved = this.#scrollPositions.get(id);

            this.#pendingScrollRestore =
                saved === undefined ? undefined : { session: id, ...saved };
            this.#live.open(id);
        }

        return { sameSession, hasSavedScroll: this.#pendingScrollRestore !== undefined };
    }

    /** Consume any pending scroll restore for `sessionId` once its first view has rendered. */
    takeScrollRestore(sessionId: number): SavedScroll | undefined {
        if (
            this.#pendingScrollRestore === undefined ||
            this.#pendingScrollRestore.session !== sessionId
        ) {
            return undefined;
        }

        const restore = this.#pendingScrollRestore;

        this.#pendingScrollRestore = undefined;

        return { scrollTop: restore.scrollTop, followingEnd: restore.followingEnd };
    }

    /** Load the next page of earlier entries when scrolled near the top of a long session. */
    maybeLoadEarlier(): void {
        const view = this.#live.state.view;
        const scroll = this.#hooks.getScrollState();
        const before = shouldLoadEarlier(
            this.#hooks.getMode(),
            view,
            this.#loadingEarlierSession,
            scroll.scrollTop,
            this.#hooks.getSelectedIndex(),
        );

        if (before === undefined || view === undefined) {
            return;
        }

        this.#loadingEarlierSession = view.id;
        void this.#loadEarlierPage(view.id, before);
    }

    async #loadEarlierPage(sessionId: number, before: number): Promise<void> {
        const prevLines = this.#hooks.getTranscriptLineCount();
        const prevTop = this.#hooks.getScrollState().scrollTop;

        try {
            const earlier = (await this.#live.client.loadEarlier(
                sessionId,
                before,
                80,
            )) as ClientEntry[];
            const view = this.#live.state.view;

            if (view === undefined || view.id !== sessionId) {
                return;
            }

            if (earlier.length > 0) {
                this.#live.state.view = mergeEarlierEntries(view, earlier);
                this.#hooks.onViewMutated();
                const nextLines = this.#hooks.renderTranscriptLines();
                const delta = Math.max(0, nextLines - prevLines);

                this.#hooks.anchorScroll(prevTop + delta);
                this.#hooks.requestRender();
            }
        } catch {
            // Transient fetch failure: user can scroll up again to retry.
        } finally {
            if (this.#loadingEarlierSession === sessionId) {
                this.#loadingEarlierSession = undefined;
            }
        }
    }

    /** Fetch the full entry from the server when a partial or clipped row is expanded. */
    async fetchFullIfNeeded(row: Row): Promise<void> {
        const session = this.#live.state.session;

        if (session === undefined) {
            return;
        }

        for (const entryId of fullEntryIdsToFetch(row)) {
            try {
                const entry = await this.#live.client.api<ClientEntry>(
                    `c/${session}/entry/${entryId}`,
                );

                if (this.#live.state.session === session && this.#live.state.view !== undefined) {
                    this.#live.state.view = mergeFullEntry(this.#live.state.view, entry);
                    this.#hooks.onViewMutated();
                }
            } catch {
                // Ignore transient errors when fetching full details; truncated preview stays visible.
            }
        }
    }

    /** Current slash commands (built-ins, server extension commands, and cached session prompts/skills). */
    slashCommands(): SlashCommandDef[] {
        const state = this.#live.state;
        const session = state.session;
        const cwd = state.view?.agent?.cwd ?? state.view?.cwd ?? "";

        if (
            session !== undefined &&
            (this.#promptsCache === undefined ||
                this.#promptsCache.session !== session ||
                this.#promptsCache.cwd !== cwd ||
                this.#clock.now() - this.#promptsCache.at > 30_000)
        ) {
            void this.#refreshPrompts(session, cwd);
        }

        const cached = this.#promptsCache;
        const prompts =
            cached !== undefined && cached.session === session && cached.cwd === cwd
                ? cached.list
                : [];

        return allSlashCommands({
            extensions: state.server?.extensions ?? [],
            extensionCommands: state.server?.extensionCommands ?? [],
            prompts,
        });
    }

    async #refreshPrompts(session: number, cwd: string): Promise<void> {
        const prev =
            this.#promptsCache?.session === session && this.#promptsCache.cwd === cwd
                ? this.#promptsCache.list
                : [];

        this.#promptsCache = { session, cwd, at: this.#clock.now(), list: prev };

        try {
            const list = await this.#live.client.prompts(session);

            if (this.#live.state.session === session) {
                this.#promptsCache = { session, cwd, at: this.#clock.now(), list };
            }
        } catch {
            // Optional route / transient failure.
        }
    }

    /** Load and cache workspace file paths for `@` completion in the open session. */
    async loadSessionFiles(): Promise<readonly string[]> {
        const session = this.#live.state.session;
        const cwd = this.#live.state.view?.agent?.cwd ?? this.#live.state.view?.cwd ?? "";

        if (session === undefined) {
            return [];
        }

        const cached = this.#filesCache;

        if (
            cached !== undefined &&
            cached.session === session &&
            cached.cwd === cwd &&
            this.#clock.now() - cached.at < 15_000
        ) {
            return cached.files;
        }

        try {
            const since =
                cached !== undefined && cached.session === session && cached.cwd === cwd
                    ? cached.version
                    : undefined;
            const res = await this.#live.client.files(session, since);
            const files =
                res.same === true && cached !== undefined ? cached.files : (res.files ?? []);

            this.#filesCache = { session, cwd, version: res.version, at: this.#clock.now(), files };

            return files;
        } catch {
            return cached?.files ?? [];
        }
    }

    /** Report throttled outgoing typing indicators as composer text changes. */
    onComposerChange(text: string): void {
        const session = this.#live.state.session;

        if (session === undefined || this.#hooks.getMode() !== "session") {
            return;
        }

        const hasText = text.trim() !== "";
        const now = this.#clock.now();

        if (hasText) {
            if (!this.#typingActive || now - this.#lastTypingSent >= 4000) {
                this.#typingActive = true;
                this.#lastTypingSent = now;
                void this.#live.client.setTyping(session, "pi").catch(() => {});
            }
        } else if (this.#typingActive) {
            this.#typingActive = false;
            void this.#live.client.setTyping(session, null).catch(() => {});
        }
    }
}
