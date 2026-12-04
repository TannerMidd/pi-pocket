/**
 * Session controller for pocket-tui: manages session switching, per-session scroll memory, protocol-5 paged loading of
 * earlier entries, full-entry fetches for clipped rows, prompt/file autocomplete caches, and outgoing typing indicators.
 */
import type { ClientEntry } from "../server/projection.ts";
import { type Clock, systemClock } from "./clock.ts";
import { allSlashCommands, type PromptCommand, type SlashCommandDef } from "./commands.ts";
import type { Live } from "./live.ts";
import {
    fullEntryIdsToFetch,
    MAX_ATTACH_BYTES,
    readLocalFileBounded,
    resolveLocalAttachPath,
    shouldLoadEarlier,
    userHistoryMessages,
} from "./local-attach.ts";
import type { ScreenMode } from "./rex-bridge.ts";
import type { Scope } from "./scope.ts";
import { loadedFrom, mergeEarlierEntries, mergeFullEntry, type Row } from "./state.ts";
import type { ScrollAnchor } from "./transcript.ts";

export {
    fullEntryIdsToFetch,
    MAX_ATTACH_BYTES,
    readLocalFileBounded,
    resolveLocalAttachPath,
    shouldLoadEarlier,
    userHistoryMessages,
};

export interface SavedScroll {
    scrollTop: number;
    followingEnd: boolean;
    anchor?: ScrollAnchor;
}

interface OpenSessionState {
    promptsCache?: { session: number; cwd: string; at: number; list: PromptCommand[] };
    filesCache?: { session: number; cwd: string; version: string; at: number; files: string[] };
    loadingEarlierSession?: number;
    /** Finding 43: latch failed or no-progress page loads until explicit new user scroll/key input. */
    latchedPage?: { sessionId: number; before: number; reason: "error" | "empty" };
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
    #sessionScope: Scope | undefined;
    #sessionState: OpenSessionState = {};
    #lastTypingSent = 0;
    #typingActive = false;
    #typingSession: number | undefined;

    constructor(live: Live, hooks: SessionControllerHooks, clock: Clock = systemClock) {
        this.#live = live;
        this.#hooks = hooks;
        this.#clock = clock;
    }

    /** Return transient per-open-session state, rebuilding it from empty whenever the active scope changes. */
    #state(): OpenSessionState {
        if (this.#sessionScope !== this.#live.scope) {
            this.#sessionScope = this.#live.scope;
            this.#sessionState = {};
        }

        return this.#sessionState;
    }

    /** Clear all person/session-scoped caches and scroll memory on identity loss or change (finding 37). */
    resetIdentityState(): void {
        this.#scrollPositions.clear();
        this.#pendingScrollRestore = undefined;
        this.#sessionScope = this.#live.scope;
        this.#sessionState = {};
        this.#typingActive = false;
        this.#typingSession = undefined;
        this.#lastTypingSent = 0;
    }

    /** Clear any outgoing typing indicator on session or mode change (finding 44). */
    clearTyping(): void {
        if (this.#typingActive && this.#typingSession !== undefined) {
            const prev = this.#typingSession;

            if (!this.#live.state.signIn && this.#live.state.me?.id) {
                void this.#live.client
                    .setTyping(prev, null, this.#live.authScope.signal)
                    .catch(() => {});
            }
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
            const saved = this.#scrollPositions.get(id);

            this.#pendingScrollRestore =
                saved === undefined ? undefined : { session: id, ...saved };
            this.#live.open(id);
            this.#state();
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
        const scope = this.#live.scope;
        const s = this.#state();
        const targetId = anchor.entryId;
        const viewNow = this.#live.state.view;

        if (targetId === undefined || viewNow?.entries.has(targetId) === true) {
            if (targetId === undefined || viewNow?.id === sessionId) {
                this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
                this.#hooks.requestRender();
            }

            return;
        }

        if (viewNow === undefined || viewNow.id !== sessionId) {
            return;
        }

        if (!viewNow.order.includes(targetId)) {
            this.#hooks.flash("Saved reading position is no longer in this context.");
            this.#hooks.schedulePostLayoutAnchor(anchor, expectedScrollSeq);
            this.#hooks.requestRender();

            return;
        }

        s.loadingEarlierSession = sessionId;
        let pagesLoaded = 0;

        for (let pages = 0; pages < 12; pages++) {
            const view = this.#live.state.view;

            if (
                !scope.alive ||
                view === undefined ||
                view.id !== sessionId ||
                this.#hooks.getScrollSeq() !== expectedScrollSeq
            ) {
                if (scope.alive) {
                    s.loadingEarlierSession = undefined;
                }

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
            const res = await scope.run(
                this.#live.client.loadEarlier(sessionId, before, 80, scope.signal) as Promise<
                    ClientEntry[]
                >,
            );

            if (res === undefined) {
                return;
            }

            if (!res.ok) {
                s.loadingEarlierSession = undefined;
                this.#hooks.flash(
                    `Failed to load earlier entries: ${(res.error as Error).message} (PgUp to retry)`,
                );
                this.#hooks.requestRender();

                return;
            }

            if (res.value.length === 0) {
                break;
            }

            const fresh = this.#live.state.view;

            if (fresh === undefined || fresh.id !== sessionId) {
                s.loadingEarlierSession = undefined;

                return;
            }

            this.#live.state.view = mergeEarlierEntries(fresh, res.value);
            pagesLoaded++;
            this.#hooks.onViewMutated();
        }

        s.loadingEarlierSession = undefined;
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
    }

    /** Load the next page of earlier entries when scrolled near the top of a long session. */
    maybeLoadEarlier(userInitiated = false): void {
        const s = this.#state();

        if (userInitiated) {
            s.latchedPage = undefined;
        }

        const view = this.#live.state.view;
        const scroll = this.#hooks.getScrollState();
        const before = shouldLoadEarlier(
            this.#hooks.getMode(),
            view,
            s.loadingEarlierSession,
            scroll.scrollTop,
            this.#hooks.getSelectedIndex(),
        );

        if (before === undefined || view === undefined) {
            return;
        }

        // Finding 43: never auto-retry a failed or no-progress page on layout passes; wait for new user input.
        if (
            !userInitiated &&
            s.latchedPage !== undefined &&
            s.latchedPage.sessionId === view.id &&
            s.latchedPage.before === before
        ) {
            return;
        }

        s.loadingEarlierSession = view.id;
        void this.#loadEarlierPage(this.#live.scope, s, view.id, before);
    }

    async #loadEarlierPage(
        scope: Scope,
        s: OpenSessionState,
        sessionId: number,
        before: number,
    ): Promise<void> {
        const anchor = this.#hooks.captureAnchor();
        const prevScrollSeq = this.#hooks.getScrollSeq();
        const prevLines = this.#hooks.getTranscriptLineCount();
        const prevTop = this.#hooks.getScrollState().scrollTop;
        const res = await scope.run(
            this.#live.client.loadEarlier(sessionId, before, 80, scope.signal) as Promise<
                ClientEntry[]
            >,
        );

        if (res === undefined) {
            return;
        }

        s.loadingEarlierSession = undefined;

        if (!res.ok) {
            // Findings 17 & 43: latch this failed page and surface ONE clear error until new user input retries.
            s.latchedPage = { sessionId, before, reason: "error" };
            this.#hooks.flash(
                `Failed to load earlier entries: ${(res.error as Error).message} (scroll up / PgUp to retry)`,
            );
            this.#hooks.requestRender();

            return;
        }

        const view = this.#live.state.view;

        if (view === undefined || view.id !== sessionId) {
            return;
        }

        const earlier = res.value;
        const prevStart = loadedFrom(view);
        const merged = earlier.length === 0 ? view : mergeEarlierEntries(view, earlier);

        if (earlier.length === 0 || loadedFrom(merged) >= prevStart) {
            // Finding 43: guard against empty or no-progress pages causing repeated layout-driven loads.
            s.latchedPage = { sessionId, before, reason: "empty" };

            return;
        }

        s.latchedPage = undefined;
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
    }

    /** Fetch the full entry from the server when a partial or clipped row is expanded, viewed, or copied. */
    async fetchFullIfNeeded(row: Row): Promise<{ fetched: boolean; error?: string }> {
        const scope = this.#live.scope;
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
            const res = await scope.run(
                this.#live.client.api<ClientEntry>(
                    `c/${session}/entry/${entryId}`,
                    undefined,
                    scope.signal,
                ),
            );

            if (res === undefined) {
                return { fetched: false };
            }

            if (!res.ok) {
                lastError = (res.error as Error).message;
                continue;
            }

            if (this.#live.state.view !== undefined) {
                this.#live.state.view = mergeFullEntry(this.#live.state.view, res.value);
                this.#hooks.onViewMutated();
                fetched = true;
            }
        }

        return lastError === undefined ? { fetched } : { fetched, error: lastError };
    }

    /** Current slash commands (built-ins, server extension commands, and cached session prompts/skills). */
    slashCommands(): SlashCommandDef[] {
        const state = this.#live.state;
        const session = state.session;
        const cwd = state.view?.agent?.cwd ?? state.view?.cwd ?? "";
        const s = this.#state();

        if (
            session !== undefined &&
            (s.promptsCache === undefined ||
                s.promptsCache.session !== session ||
                s.promptsCache.cwd !== cwd ||
                this.#clock.now() - s.promptsCache.at > 30_000)
        ) {
            void this.#refreshPrompts(this.#live.scope, s, session, cwd);
        }

        const cached = s.promptsCache;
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

    async #refreshPrompts(
        scope: Scope,
        s: OpenSessionState,
        session: number,
        cwd: string,
    ): Promise<void> {
        const prev =
            s.promptsCache?.session === session && s.promptsCache.cwd === cwd
                ? s.promptsCache.list
                : [];

        s.promptsCache = { session, cwd, at: this.#clock.now(), list: prev };

        const res = await scope.run(this.#live.client.prompts(session, scope.signal));

        if (res === undefined || !res.ok) {
            return;
        }

        s.promptsCache = { session, cwd, at: this.#clock.now(), list: res.value };
    }

    /** Load and cache workspace file paths for `@` completion in the open session. */
    async loadSessionFiles(): Promise<readonly string[]> {
        const scope = this.#live.scope;
        const s = this.#state();
        const session = this.#live.state.session;
        const cwd = this.#live.state.view?.agent?.cwd ?? this.#live.state.view?.cwd ?? "";

        if (session === undefined) {
            return [];
        }

        const cached = s.filesCache;

        if (
            cached !== undefined &&
            cached.session === session &&
            cached.cwd === cwd &&
            this.#clock.now() - cached.at < 15_000
        ) {
            return cached.files;
        }

        const since =
            cached !== undefined && cached.session === session && cached.cwd === cwd
                ? cached.version
                : undefined;
        const res = await scope.run(this.#live.client.files(session, since, scope.signal));

        if (res === undefined) {
            return [];
        }

        if (!res.ok) {
            return cached?.files ?? [];
        }

        const files =
            res.value.same === true && cached !== undefined
                ? cached.files
                : (res.value.files ?? []);

        s.filesCache = { session, cwd, version: res.value.version, at: this.#clock.now(), files };

        return files;
    }

    /** Report throttled outgoing typing indicators as composer text changes. */
    onComposerChange(text: string): void {
        const session = this.#live.state.session;

        if (
            session === undefined ||
            this.#hooks.getMode() !== "session" ||
            !this.#live.isSessionAuthenticated(session)
        ) {
            return;
        }

        if (this.#typingSession !== undefined && this.#typingSession !== session) {
            this.clearTyping();
        }

        const scope = this.#live.scope;
        const hasText = text.trim() !== "";
        const now = this.#clock.now();

        if (hasText) {
            if (!this.#typingActive || now - this.#lastTypingSent >= 4000) {
                this.#typingActive = true;
                this.#typingSession = session;
                this.#lastTypingSent = now;
                void this.#live.client.setTyping(session, "pi", scope.signal).catch(() => {});
            }
        } else if (this.#typingActive) {
            this.#typingActive = false;
            this.#typingSession = undefined;
            void this.#live.client.setTyping(session, null, scope.signal).catch(() => {});
        }
    }
}
