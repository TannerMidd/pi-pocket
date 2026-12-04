/**
 * Session controller for pocket-tui: manages session switching, per-session scroll memory, protocol-5 paged loading of
 * earlier entries, full-entry fetches for clipped rows, prompt/file autocomplete caches, and outgoing typing indicators.
 */
import { constants as fsConstants } from "node:fs";
import { open as openFile } from "node:fs/promises";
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
import type { ScrollAnchor } from "./transcript.ts";

export interface SavedScroll {
    scrollTop: number;
    followingEnd: boolean;
    anchor?: ScrollAnchor;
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

/** Return the entry ids that must be fetched in full when `row` is expanded, viewed in detail, or copied. */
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
    } else if (row.kind === "note" && row.truncated !== undefined && row.entryId !== undefined) {
        ids.push(row.entryId);
    }

    return ids;
}

/** Maximum local attachment size (matches the server's 50 MiB upload limit). */
export const MAX_ATTACH_BYTES = 50 * 1024 * 1024;

/** Resolve a user-entered local attachment path against `~` and the local launch directory (finding 21). */
export function resolveLocalAttachPath(
    rawPath: string,
    localCwd: string,
    home = homedir(),
): string {
    const expanded = rawPath.startsWith("~/")
        ? resolve(home, rawPath.slice(2))
        : rawPath === "~"
          ? home
          : rawPath;

    return isAbsolute(expanded) ? expanded : resolve(localCwd, expanded);
}

/**
 * Read a local file asynchronously with a strict byte cap, accepting only regular files and supporting cancellation
 * (finding 21). Uses `O_NONBLOCK` on POSIX so opening a FIFO or special device cannot block the TUI event loop.
 */
export async function readLocalFileBounded(
    fullPath: string,
    options: { maxBytes?: number; signal?: AbortSignal } = {},
): Promise<Uint8Array> {
    const maxBytes = options.maxBytes ?? MAX_ATTACH_BYTES;
    const signal = options.signal;

    if (signal?.aborted) {
        const err = new Error("Attachment cancelled.");

        err.name = "AbortError";

        throw err;
    }

    const flags =
        fsConstants.O_RDONLY |
        (typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0);
    const handle = await openFile(fullPath, flags);

    try {
        const stat = await handle.stat();

        if (!stat.isFile()) {
            throw new Error("Only regular files can be attached.");
        }

        if (stat.size > maxBytes) {
            throw new Error(
                `File is too large (${Math.ceil(stat.size / (1024 * 1024))} MiB; limit is ${Math.floor(maxBytes / (1024 * 1024))} MiB).`,
            );
        }

        const chunkSize = Math.min(64 * 1024, Math.max(4096, maxBytes));
        const chunks: Buffer[] = [];
        let total = 0;

        while (true) {
            if (signal?.aborted) {
                const err = new Error("Attachment cancelled.");

                err.name = "AbortError";

                throw err;
            }

            const buf = Buffer.allocUnsafe(chunkSize);
            const { bytesRead } = await handle.read(buf, 0, chunkSize, null);

            if (bytesRead === 0) {
                break;
            }

            total += bytesRead;

            if (total > maxBytes) {
                throw new Error(
                    `File exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB attachment limit.`,
                );
            }

            chunks.push(bytesRead === chunkSize ? buf : buf.subarray(0, bytesRead));
        }

        return Buffer.concat(chunks, total);
    } finally {
        await handle.close().catch(() => {});
    }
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
    getScrollSeq(): number;
    captureAnchor(): ScrollAnchor | undefined;
    lineForAnchor(anchor: ScrollAnchor): number | undefined;
    getSelectedIndex(): number;
    getTranscriptLineCount(): number;
    renderTranscriptLines(): number;
    anchorScroll(scrollTop: number): void;
    schedulePostLayoutAnchor(anchor: ScrollAnchor, expectedScrollSeq: number): void;
    onViewMutated(): void;
    flash(message: string): void;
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
    /** Finding 43: latch failed or no-progress page loads until explicit new user scroll/key input. */
    #latchedPage: { sessionId: number; before: number; reason: "error" | "empty" } | undefined;
    #lastTypingSent = 0;
    #typingActive = false;
    #typingSession: number | undefined;

    constructor(live: Live, hooks: SessionControllerHooks, clock: Clock = systemClock) {
        this.#live = live;
        this.#hooks = hooks;
        this.#clock = clock;
    }

    /** Clear all person/session-scoped caches and scroll memory on identity loss or change (finding 37). */
    resetIdentityState(): void {
        this.#scrollPositions.clear();
        this.#pendingScrollRestore = undefined;
        this.#promptsCache = undefined;
        this.#filesCache = undefined;
        this.#loadingEarlierSession = undefined;
        this.#latchedPage = undefined;
        this.#typingActive = false;
        this.#typingSession = undefined;
        this.#lastTypingSent = 0;
    }

    /** Clear any outgoing typing indicator on session or mode change (finding 44). */
    clearTyping(): void {
        if (this.#typingActive && this.#typingSession !== undefined) {
            const prev = this.#typingSession;

            void this.#live.client.setTyping(prev, null).catch(() => {});
        }

        this.#typingActive = false;
        this.#typingSession = undefined;
        this.#lastTypingSent = 0;
    }

    /** Save the active session's scroll position and entry reading anchor before switching away. */
    saveScrollPosition(): void {
        const current = this.#live.state.session;

        if (current !== undefined && this.#live.state.view?.id === current) {
            const scroll = this.#hooks.getScrollState();
            const anchor = scroll.followingEnd ? undefined : this.#hooks.captureAnchor();

            this.#scrollPositions.set(current, {
                scrollTop: scroll.scrollTop,
                followingEnd: scroll.followingEnd,
                ...(anchor === undefined ? {} : { anchor }),
            });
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
            this.clearTyping();
            this.#promptsCache = undefined;
            this.#filesCache = undefined;
            this.#latchedPage = undefined;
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

        return {
            scrollTop: restore.scrollTop,
            followingEnd: restore.followingEnd,
            ...(restore.anchor === undefined ? {} : { anchor: restore.anchor }),
        };
    }

    /**
     * When returning to a session whose saved anchor entry lies before the initially loaded tail, page backward until
     * that entry is loaded, then restore the exact entry anchor after layout (finding 17).
     */
    async restoreAnchorWithPaging(
        sessionId: number,
        anchor: ScrollAnchor,
        expectedScrollSeq: number,
    ): Promise<void> {
        const targetId = anchor.entryId;

        if (targetId === undefined) {
            this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
            this.#hooks.requestRender();

            return;
        }

        const viewNow = this.#live.state.view;

        if (viewNow === undefined || viewNow.id !== sessionId) {
            return;
        }

        if (viewNow.entries.has(targetId)) {
            this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
            this.#hooks.requestRender();

            return;
        }

        if (!viewNow.order.includes(targetId)) {
            // Finding 17: surface an explicit outcome when the saved reading anchor is no longer in context.
            this.#hooks.flash("Saved reading position is no longer in this context.");
            this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
            this.#hooks.requestRender();

            return;
        }

        this.#loadingEarlierSession = sessionId;
        const maxPages = 12;
        let pagesLoaded = 0;

        try {
            for (let pages = 0; pages < maxPages; pages++) {
                const view = this.#live.state.view;

                if (
                    view === undefined ||
                    view.id !== sessionId ||
                    this.#hooks.getScrollSeq() !== expectedScrollSeq
                ) {
                    return;
                }

                if (view.entries.has(targetId)) {
                    break;
                }

                const start = loadedFrom(view);

                if (start <= 0) {
                    break;
                }

                const before = view.order[start]!;
                const earlier = (await this.#live.client.loadEarlier(
                    sessionId,
                    before,
                    80,
                )) as ClientEntry[];

                if (earlier.length === 0) {
                    break;
                }

                const fresh = this.#live.state.view;

                if (fresh === undefined || fresh.id !== sessionId) {
                    return;
                }

                this.#live.state.view = mergeEarlierEntries(fresh, earlier);
                pagesLoaded++;
                this.#hooks.onViewMutated();
            }

            const finalView = this.#live.state.view;

            if (
                finalView !== undefined &&
                finalView.id === sessionId &&
                this.#hooks.getScrollSeq() === expectedScrollSeq
            ) {
                if (finalView.entries.has(targetId)) {
                    this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
                } else {
                    // Finding 17: stop with an explicit recoverable outcome when the target wasn't reached in budget.
                    this.#hooks.anchorScroll(0);
                    this.#hooks.flash(
                        pagesLoaded > 0
                            ? `Saved reading position is further back (loaded ${pagesLoaded} page${pagesLoaded === 1 ? "" : "s"}; PgUp to load more).`
                            : "Could not reach saved reading position (PgUp to load earlier entries).",
                    );
                }

                this.#hooks.requestRender();
            }
        } catch (error) {
            this.#hooks.flash(
                `Failed to load earlier entries: ${(error as Error).message} (PgUp to retry)`,
            );
            this.#hooks.requestRender();
        } finally {
            if (this.#loadingEarlierSession === sessionId) {
                this.#loadingEarlierSession = undefined;
            }
        }
    }

    /** Load the next page of earlier entries when scrolled near the top of a long session. */
    maybeLoadEarlier(userInitiated = false): void {
        if (userInitiated) {
            this.#latchedPage = undefined;
        }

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

        // Finding 43: never auto-retry a failed or no-progress page on layout passes; wait for new user input.
        if (
            !userInitiated &&
            this.#latchedPage !== undefined &&
            this.#latchedPage.sessionId === view.id &&
            this.#latchedPage.before === before
        ) {
            return;
        }

        this.#loadingEarlierSession = view.id;
        void this.#loadEarlierPage(view.id, before);
    }

    async #loadEarlierPage(sessionId: number, before: number): Promise<void> {
        const anchor = this.#hooks.captureAnchor();
        const prevScrollSeq = this.#hooks.getScrollSeq();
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

            if (earlier.length === 0) {
                // Finding 43: guard against empty successful pages causing repeated layout-driven loads.
                this.#latchedPage = { sessionId, before, reason: "empty" };

                return;
            }

            const prevStart = loadedFrom(view);
            const merged = mergeEarlierEntries(view, earlier);
            const nextStart = loadedFrom(merged);

            if (nextStart >= prevStart) {
                // Finding 43: guard against no-progress responses causing unbounded layout retries.
                this.#latchedPage = { sessionId, before, reason: "empty" };

                return;
            }

            this.#latchedPage = undefined;
            this.#live.state.view = merged;
            this.#hooks.onViewMutated();

            // Finding 17: only restore anchor if the person did not scroll while waiting; restore after layout
            // at the actual content width so ScrollView.scrollTo does not clamp against the previous height.
            if (this.#hooks.getScrollSeq() === prevScrollSeq) {
                if (anchor !== undefined) {
                    this.#hooks.schedulePostLayoutAnchor(anchor, prevScrollSeq);
                } else {
                    const nextLines = this.#hooks.renderTranscriptLines();
                    const delta = Math.max(0, nextLines - prevLines);

                    this.#hooks.anchorScroll(prevTop + delta);
                }
            }

            this.#hooks.requestRender();
        } catch (error) {
            // Findings 17 & 43: latch this failed page and surface ONE clear error until new user input retries.
            this.#latchedPage = { sessionId, before, reason: "error" };
            this.#hooks.flash(
                `Failed to load earlier entries: ${(error as Error).message} (scroll up / PgUp to retry)`,
            );
            this.#hooks.requestRender();
        } finally {
            if (this.#loadingEarlierSession === sessionId) {
                this.#loadingEarlierSession = undefined;
            }
        }
    }

    /** Fetch the full entry from the server when a partial or clipped row is expanded, viewed, or copied. */
    async fetchFullIfNeeded(row: Row): Promise<{ fetched: boolean; error?: string }> {
        const session = this.#live.state.session;

        if (session === undefined) {
            return { fetched: false };
        }

        const ids = fullEntryIdsToFetch(row);

        if (ids.length === 0) {
            return { fetched: false };
        }

        let fetched = false;
        let lastError: string | undefined;

        for (const entryId of ids) {
            try {
                const entry = await this.#live.client.api<ClientEntry>(
                    `c/${session}/entry/${entryId}`,
                );

                if (this.#live.state.session === session && this.#live.state.view !== undefined) {
                    this.#live.state.view = mergeFullEntry(this.#live.state.view, entry);
                    this.#hooks.onViewMutated();
                    fetched = true;
                }
            } catch (error) {
                lastError = (error as Error).message;
            }
        }

        return lastError === undefined ? { fetched } : { fetched, error: lastError };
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

        if (this.#typingSession !== undefined && this.#typingSession !== session) {
            this.clearTyping();
        }

        const hasText = text.trim() !== "";
        const now = this.#clock.now();

        if (hasText) {
            if (!this.#typingActive || now - this.#lastTypingSent >= 4000) {
                this.#typingActive = true;
                this.#typingSession = session;
                this.#lastTypingSent = now;
                void this.#live.client.setTyping(session, "pi").catch(() => {});
            }
        } else if (this.#typingActive) {
            this.#typingActive = false;
            this.#typingSession = undefined;
            void this.#live.client.setTyping(session, null).catch(() => {});
        }
    }
}
