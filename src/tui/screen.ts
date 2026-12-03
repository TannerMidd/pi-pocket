/**
 * pocket-tui's screen shell, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): wires together the
 * header, transcript (with selection, expand/fold, and copy), waiting card, status strip, composer, context-aware
 * footer, session picker, overlays (help, dialogs), spinner animation, and Rex terminal protocols.
 */
import {
    getNativeClipboard,
    matchesKey,
    ProcessTerminal,
    ScrollView,
    TuiAltScreen,
    VStack,
} from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import type { ClientEntry } from "../server/projection.ts";
import { BackgroundOverlay } from "./background-overlay.ts";
import {
    allSlashCommands,
    parseShellCommand,
    parseSlashCommand,
    PocketAutocompleteProvider,
    type PromptCommand,
    type SlashCommandDef,
} from "./commands.ts";
import { Composer } from "./composer.ts";
import { formatCost, formatTokens, shortModelName, tilde } from "./format.ts";
import { Header } from "./header.ts";
import type { KeyContext } from "./keys.ts";
import type { Live, ModelSummary, SessionSummary } from "./live.ts";
import { ModelPickerOverlay } from "./model-picker.ts";
import { NewSessionOverlay } from "./new-session.ts";
import { ConfirmOverlay, HelpOverlay, InputOverlay, OverlayManager } from "./overlays.ts";
import { Picker } from "./picker.ts";
import { type QueueEntry, QueueOverlay } from "./queue-overlay.ts";
import type { ResumeCommand, StatusReport } from "./rex.ts";
import {
    type Approval,
    loadedFrom,
    mergeEarlierEntries,
    mergeFullEntry,
    type Row,
    rowCopyText,
    StatusTracker,
    type SubagentSummary,
    transcript,
} from "./state.ts";
import { StatusBar, StatusStrip } from "./status-bar.ts";
import { SubagentsOverlay, SubagentTranscriptOverlay } from "./subagents-overlay.ts";
import type { ResumeOutput, StatusOutput, TitleOutput } from "./terminal.ts";
import { theme } from "./theme.ts";
import { type RowBounds, TranscriptView } from "./transcript.ts";
import { WaitingCard } from "./waiting-card.ts";

export { ago } from "./format.ts";
export { filterSessions } from "./picker.ts";

export interface ScreenOptions {
    live: Live;
    status: StatusOutput;
    resume: ResumeOutput;
    /** Optional OSC 2 terminal title writer (sets Rex tab title to the active session title). */
    title?: TitleOutput;
    /** Enable terminal mouse capture for wheel scrolling (default false to keep native Rex text selection). */
    mouse?: boolean;
    /** The resume command for a session, or for the picker. */
    resumeCommand: (session: number | undefined) => ResumeCommand;
    /** Called when the person quits on purpose. */
    quit: () => void;
}

export class Screen {
    readonly tui: TuiAltScreen;
    readonly overlays: OverlayManager;
    readonly #options: ScreenOptions;
    readonly #live: Live;
    readonly #tracker = new StatusTracker();
    readonly #header = new Header();
    readonly #transcript = new TranscriptView();
    readonly #scroll: ScrollView;
    readonly #card = new WaitingCard();
    readonly #statusStrip = new StatusStrip();
    readonly #composer: Composer;
    readonly #footer = new StatusBar();
    readonly #picker = new Picker();
    readonly #sessionRoot: VStack;
    readonly #pickerRoot: VStack;
    #mode: "picker" | "session" = "picker";
    #cardFor: string | undefined;
    #sending = false;
    #spinnerTick = 0;
    #spinnerTimer: ReturnType<typeof setInterval> | undefined;
    /** Saved scroll position for each visited session during this run. */
    readonly #scrollPositions = new Map<number, { scrollTop: number; followingEnd: boolean }>();
    /** Pending scroll position to restore once the switched session's first view renders. */
    #pendingScrollRestore:
        { session: number; scrollTop: number; followingEnd: boolean } | undefined;
    /** Cached prompt templates/skills for the active session. */
    #promptsCache: { session: number; cwd: string; at: number; list: PromptCommand[] } | undefined;
    /** Cached file list for `@` completion in the active session. */
    #filesCache:
        { session: number; cwd: string; version: string; at: number; files: string[] } | undefined;
    /** In-flight earlier-entries page request (deduplicated per session). */
    #loadingEarlierSession: number | undefined;
    /** Last time we sent a typing indicator to the server (ms). */
    #lastTypingSent = 0;
    #typingActive = false;
    readonly #onResize = () => {
        this.#header.invalidate();
        this.#statusStrip.invalidate();
        this.#footer.invalidate();
        this.#transcript.invalidate();
        this.tui.requestRender(true);
    };

    constructor(options: ScreenOptions) {
        this.#options = options;
        this.#live = options.live;
        this.tui = new TuiAltScreen(new ProcessTerminal(), true, undefined, {
            mouse: options.mouse === true,
            wheelScrollLines: "auto",
            openUrl: (url) => openUrl(url),
            scrollToEndIndicator: () => theme.chip("↓ Latest · Ctrl+End", "accent"),
        });
        this.overlays = new OverlayManager(this.tui);
        this.#composer = new Composer(this.tui, (text) => void this.#send(text));
        this.#composer.editor.onChange = (text) => this.#onComposerChange(text);
        this.#composer.setAutocompleteProvider(
            new PocketAutocompleteProvider(
                () => this.#slashCommands(),
                () => this.#loadSessionFiles(),
            ),
        );
        this.#scroll = new ScrollView(this.#transcript, {
            follow: "end",
            primary: true,
            overscroll: "chain",
            scrollbar: "auto",
            scrollbarTrackStyle: theme.faint,
            scrollbarThumbStyle: theme.muted,
        });
        this.#sessionRoot = new VStack([
            { component: this.#header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
            { component: this.#scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
            {
                component: new VStack([
                    { component: this.#card, shrink: 1, minSize: 0 },
                    { component: this.#composer.queue, shrink: 1, minSize: 0 },
                    { component: this.#composer.chips, shrink: 1, minSize: 0 },
                    { component: this.#statusStrip, shrink: 0, minSize: 1 },
                    { component: this.#composer.editor, shrink: 1, minSize: 3 },
                    { component: this.#footer, shrink: 0, minSize: 1 },
                ]),
                basis: "auto",
                grow: 0,
                shrink: 1,
                minSize: 1,
            },
        ]);
        this.#pickerRoot = new VStack([
            { component: this.#header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
            {
                component: this.#picker,
                basis: 0,
                grow: 1,
                shrink: 1,
                minSize: 1,
            },
            { component: this.#footer, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
        ]);
        // The screen less the header and the footer.
        this.#picker.height = () => this.tui.terminal.rows - 2;
        this.#picker.onPick = (session) => this.openSession(session.id);

        this.#picker.onBack = () => {
            if (this.#live.state.session !== undefined) {
                this.#showSession();
            }
        };

        this.#picker.onNew = () => this.#openNewSession();
        this.#picker.onRename = (session) => this.#openRenameSession(session);
        this.#picker.onArchive = (session) => this.#openArchiveConfirm(session);
        this.#picker.onChange = () => this.tui.requestRender();

        this.#transcript.onSelectChange = (bounds) => {
            this.#ensureVisible(bounds);
            this.#maybeLoadEarlier();
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.#transcript.onToggleExpand = (row, expanded) => {
            if (expanded) {
                void this.#fetchFullIfNeeded(row);
            }

            this.tui.requestRender();
        };

        this.#transcript.onCopy = (row) => this.#copyRow(row);

        this.#transcript.onLeave = () => {
            this.#transcript.clearSelection();
            this.tui.setFocus(this.#composer.editor);
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.#card.onAnswer = (approval, allow, values) =>
            void this.#answer(approval, allow, values);

        this.#card.onLeave = () => {
            this.tui.setFocus(this.#composer.editor);
            this.#updateFooter();
            this.tui.requestRender();
        };

        this.tui.addInputListener((data) => this.#key(data));
        this.#live.onChange = () => this.#changed();
        this.#live.onNotice = (text) => this.tui.flash(text);
    }

    start(session: number | undefined): void {
        this.tui.start();
        process.stdout.on("resize", this.#onResize);

        if (session === undefined) {
            this.#showPicker();
        } else {
            this.openSession(session);
        }
    }

    openSession(id: number): void {
        this.#saveScrollPosition();
        const sameSession = this.#live.state.session === id && this.#live.state.view?.id === id;

        if (!sameSession) {
            this.#transcript.resetSessionState();
            this.#composer.resetSession();
            this.#promptsCache = undefined;
            this.#filesCache = undefined;
            const saved = this.#scrollPositions.get(id);

            this.#pendingScrollRestore =
                saved === undefined ? undefined : { session: id, ...saved };
            this.#live.open(id);
            this.#options.resume.report(this.#options.resumeCommand(id));
        }

        this.#showSession();

        if (this.#pendingScrollRestore === undefined && !sameSession) {
            this.#scroll.scrollToEnd();
        }
    }

    #saveScrollPosition(): void {
        const current = this.#live.state.session;

        if (current !== undefined && this.#live.state.view?.id === current) {
            this.#scrollPositions.set(current, {
                scrollTop: this.#scroll.scrollTop,
                followingEnd: this.#scroll.isFollowingEnd,
            });
        }
    }

    #showSession(): void {
        this.#mode = "session";
        this.tui.setLayoutRoot(this.#sessionRoot);
        this.tui.setFocus(this.#composer.editor);
        this.#changed();
    }

    #showPicker(): void {
        this.#saveScrollPosition();
        this.#mode = "picker";
        this.#picker.cursor = 0;
        this.#picker.filter = "";

        // Showing the list alone: the stream stops naming a session, and the resume command opens the picker.
        if (this.#live.state.session === undefined) {
            this.#live.open(undefined);
            this.#options.resume.report(this.#options.resumeCommand(undefined));
        }

        this.tui.setLayoutRoot(this.#pickerRoot);
        this.tui.setFocus(this.#picker);
        this.#changed();
    }

    #focusContext(): Exclude<KeyContext, "global"> {
        if (this.#mode === "picker") {
            return "picker";
        }

        const focused = this.tui.getFocusedComponent();

        if (focused === this.#card) {
            return "waiting";
        }

        if (focused === this.#transcript) {
            return "transcript";
        }

        return "session";
    }

    #updateFooter(): void {
        this.#footer.update(this.#focusContext(), this.#live.state, this.#live.client.base);
    }

    #ensureVisible(bounds: RowBounds | undefined): void {
        if (bounds === undefined) {
            return;
        }

        const top = this.#scroll.scrollTop;
        const height = Math.max(1, this.#scroll.viewportHeight);

        if (bounds.start < top) {
            this.#scroll.scrollTo(bounds.start, { disableFollow: true });
        } else if (bounds.end > top + height) {
            this.#scroll.scrollTo(Math.max(0, bounds.end - height), { disableFollow: true });
        }
    }

    /** Load the next page of earlier entries when scrolled near the top of a long session. */
    #maybeLoadEarlier(): void {
        const view = this.#live.state.view;

        if (
            this.#mode !== "session" ||
            view === undefined ||
            this.#loadingEarlierSession === view.id
        ) {
            return;
        }

        const start = loadedFrom(view);

        if (start <= 0) {
            return;
        }

        // Load when near the top of the viewport, or when selecting near the top of the transcript.
        if (this.#scroll.scrollTop > 6 && this.#transcript.selectedIndex > 3) {
            return;
        }

        const before = view.order[start];

        if (before === undefined) {
            return;
        }

        this.#loadingEarlierSession = view.id;
        const sessionId = view.id;

        void this.#loadEarlierPage(sessionId, before);
    }

    async #loadEarlierPage(sessionId: number, before: number): Promise<void> {
        const prevLines = this.#transcript.lineCount;
        const prevTop = this.#scroll.scrollTop;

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
                this.#changed();
                const width = Math.max(20, this.tui.terminal.columns);
                const nextLines = this.#transcript.render(width).length;
                const delta = Math.max(0, nextLines - prevLines);

                this.#scroll.scrollTo(prevTop + delta, { disableFollow: true });
                this.tui.requestRender();
            }
        } catch {
            // Transient fetch failure: user can scroll up again to retry.
        } finally {
            if (this.#loadingEarlierSession === sessionId) {
                this.#loadingEarlierSession = undefined;
            }
        }
    }

    #openHelp(): void {
        if (this.overlays.open) {
            return;
        }

        const help = new HelpOverlay(() => this.overlays.closeTop());

        this.overlays.show(help, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    #openNewSession(): void {
        if (this.overlays.open) {
            return;
        }

        const state = this.#live.state;
        const initialCwd = state.view?.agent?.cwd ?? state.view?.cwd ?? state.server?.defaultCwd;
        const recent = [...new Set(state.sessions.map((session) => session.cwd))].slice(0, 8);
        const overlay = new NewSessionOverlay({
            client: this.#live.client,
            favorites: state.folderFavorites,
            recent,
            ...(initialCwd === undefined ? {} : { initialCwd }),
            onCreate: (cwd, worktree) => {
                this.overlays.closeTop();
                void this.#createSession(cwd, worktree);
            },
            onCancel: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
        });

        this.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    async #createSession(cwd: string, worktree: boolean): Promise<void> {
        try {
            const created = await this.#live.client.createSession({
                cwd,
                ...(worktree ? { worktree: true } : {}),
            });

            this.openSession(created.id);
        } catch (error) {
            this.tui.flash(`Could not create session: ${(error as Error).message}`);
        }
    }

    #openRenameSession(session: SessionSummary): void {
        if (this.overlays.open) {
            return;
        }

        const overlay = new InputOverlay({
            title: `Rename #${session.id}`,
            initialValue: session.title ?? "",
            placeholder: "Session title",
            onSubmit: (value) => {
                this.overlays.closeTop();
                const title = value.trim();

                if (title !== "") {
                    void this.#renameSession(session.id, title);
                }
            },
            onCancel: () => this.overlays.closeTop(),
        });

        this.overlays.show(overlay, { width: "76%", minWidth: 34 });
    }

    async #renameSession(id: number, title: string): Promise<void> {
        try {
            await this.#live.client.updateSession(id, { title });
            this.tui.flash(`Renamed #${id}.`);
        } catch (error) {
            this.tui.flash(`Could not rename: ${(error as Error).message}`);
        }
    }

    #openArchiveConfirm(session: SessionSummary): void {
        if (this.overlays.open) {
            return;
        }

        const archive = session.archived !== true;
        const name = session.title ?? `Session #${session.id}`;
        const overlay = new ConfirmOverlay(
            archive ? "Archive session?" : "Restore session?",
            `${archive ? "Archive" : "Unarchive"} #${session.id} "${name}"?`,
            (confirmed) => {
                this.overlays.closeTop();

                if (confirmed) {
                    void this.#setArchived(session.id, archive);
                }
            },
        );

        this.overlays.show(overlay, { width: "72%", minWidth: 34 });
    }

    async #setArchived(id: number, archived: boolean): Promise<void> {
        try {
            await this.#live.client.updateSession(id, { archived });
            this.tui.flash(archived ? `Archived #${id}.` : `Restored #${id}.`);
        } catch (error) {
            this.tui.flash(`Could not update session: ${(error as Error).message}`);
        }
    }

    #slashCommands(): SlashCommandDef[] {
        const state = this.#live.state;
        const session = state.session;
        const cwd = state.view?.agent?.cwd ?? state.view?.cwd ?? "";

        if (
            session !== undefined &&
            (this.#promptsCache === undefined ||
                this.#promptsCache.session !== session ||
                this.#promptsCache.cwd !== cwd ||
                Date.now() - this.#promptsCache.at > 30_000)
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

        this.#promptsCache = { session, cwd, at: Date.now(), list: prev };

        try {
            const list = await this.#live.client.prompts(session);

            if (this.#live.state.session === session) {
                this.#promptsCache = { session, cwd, at: Date.now(), list };
            }
        } catch {
            // Optional route / transient failure.
        }
    }

    async #loadSessionFiles(): Promise<readonly string[]> {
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
            Date.now() - cached.at < 15_000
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

            this.#filesCache = { session, cwd, version: res.version, at: Date.now(), files };

            return files;
        } catch {
            return cached?.files ?? [];
        }
    }

    #openModelPicker(initialQuery?: string): void {
        if (this.overlays.open) {
            return;
        }

        const state = this.#live.state;
        const session = state.session;

        if (session === undefined) {
            return;
        }

        const overlay = new ModelPickerOverlay({
            models: state.models,
            currentModel: state.view?.agent?.model ?? null,
            currentThinking: state.view?.agent?.thinkingLevel ?? "off",
            ...(initialQuery === undefined ? {} : { initialQuery }),
            onSelect: (model, thinkingLevel) => {
                this.overlays.closeTop();
                void this.#applyModel(session, model, thinkingLevel);
            },
            onCancel: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
        });

        this.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "82%" });
    }

    async #applyModel(session: number, model: ModelSummary, thinkingLevel: string): Promise<void> {
        try {
            await this.#live.client.configure(session, {
                model: { provider: model.provider, modelId: model.id },
                thinkingLevel,
            });
            this.tui.flash(
                `Model: ${shortModelName(model.name)}${thinkingLevel !== "off" ? ` (${thinkingLevel})` : ""}`,
            );
        } catch (error) {
            this.tui.flash(`Could not switch model: ${(error as Error).message}`);
        }
    }

    #openQueueOverlay(): void {
        if (this.overlays.open) {
            return;
        }

        const session = this.#live.state.session;

        if (session === undefined) {
            return;
        }

        const getEntries = (): QueueEntry[] => {
            const view = this.#live.state.view;

            if (view === undefined) {
                return [];
            }

            return [
                ...view.inbox.map((item): QueueEntry => ({ kind: "queued", item })),
                ...view.held.map((item): QueueEntry => ({ kind: "held", item })),
            ];
        };

        const overlay = new QueueOverlay(getEntries, {
            onEditQueued: (item) => {
                this.overlays.closeTop();
                void this.#editQueued(session, item.id);
            },
            onWithdrawQueued: (item) => {
                void this.#withdrawQueued(session, item.id);
            },
            onMoveQueued: (item, nextMode) => {
                void this.#moveQueued(session, item.id, nextMode);
            },
            onEditHeld: (item) => {
                this.overlays.closeTop();
                void this.#editHeld(session, item.key);
            },
            onDropHeld: (item) => {
                void this.#dropHeld(session, item.key);
            },
            onSendAllHeld: () => {
                this.overlays.closeTop();
                void this.#sendAllHeld(session);
            },
            onClose: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
        });

        this.overlays.show(overlay, { width: "84%", minWidth: 36, maxHeight: "75%" });
    }

    async #editQueued(session: number, submissionId: number): Promise<void> {
        try {
            const edited = await this.#live.client.editQueued(session, submissionId);

            this.#composer.setText(edited.text);

            if (edited.attachments !== undefined && edited.attachments.length > 0) {
                this.#composer.setAttachments(edited.attachments);
            }

            this.tui.setFocus(this.#composer.editor);
            this.tui.flash("Moved queued message into composer.");
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    async #withdrawQueued(session: number, submissionId: number): Promise<void> {
        try {
            await this.#live.client.withdrawQueued(session, submissionId);
            this.tui.flash("Withdrawn from queue.");
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    async #moveQueued(
        session: number,
        submissionId: number,
        mode: "steer" | "followUp",
    ): Promise<void> {
        try {
            await this.#live.client.moveQueued(session, submissionId, mode);
            this.tui.flash(`Moved to ${mode === "steer" ? "steer" : "follow-up"}.`);
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    async #editHeld(session: number, key: string): Promise<void> {
        try {
            const edited = await this.#live.client.heldAction(session, "edit", key);

            if (edited.text !== undefined) {
                this.#composer.setText(edited.text);
            }

            if (edited.attachments !== undefined && edited.attachments.length > 0) {
                this.#composer.setAttachments(edited.attachments);
            }

            this.tui.setFocus(this.#composer.editor);
            this.tui.flash("Moved held message into composer.");
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    async #dropHeld(session: number, key: string): Promise<void> {
        try {
            await this.#live.client.heldAction(session, "drop", key);
            this.tui.flash("Dropped held message.");
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    async #sendAllHeld(session: number): Promise<void> {
        try {
            const res = await this.#live.client.heldAction(session, "send");

            this.tui.flash(`Sent ${res.sent ?? 0} held message(s).`);
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.requestRender();
    }

    #openAttachPrompt(): void {
        if (this.overlays.open || this.#live.state.session === undefined) {
            return;
        }

        const overlay = new InputOverlay({
            title: "Attach local file",
            placeholder: "path to file (relative to session folder or absolute)",
            onSubmit: (value) => {
                this.overlays.closeTop();
                const path = value.trim();

                if (path !== "") {
                    void this.#attachLocalFile(path);
                }
            },
            onCancel: () => this.overlays.closeTop(),
        });

        this.overlays.show(overlay, { width: "80%", minWidth: 34 });
    }

    async #attachLocalFile(rawPath: string): Promise<void> {
        const session = this.#live.state.session;

        if (session === undefined) {
            return;
        }

        const expanded = rawPath.startsWith("~/")
            ? resolve(homedir(), rawPath.slice(2))
            : rawPath === "~"
              ? homedir()
              : rawPath;
        const cwd =
            this.#live.state.view?.agent?.cwd ?? this.#live.state.view?.cwd ?? process.cwd();
        const fullPath = isAbsolute(expanded) ? expanded : resolve(cwd, expanded);

        try {
            const bytes = readFileSync(fullPath);
            const uploaded = await this.#live.client.uploadFile(session, basename(fullPath), bytes);

            this.#composer.addAttachment(uploaded);
            this.tui.flash(`Attached ${uploaded.name}.`);
        } catch (error) {
            this.tui.flash(`Could not attach file: ${(error as Error).message}`);
        }

        this.tui.requestRender();
    }

    #copyRow(row: Row): void {
        const text = rowCopyText(row);

        if (text === "") {
            this.tui.flash("Nothing to copy.");

            return;
        }

        copyToClipboard(text);
        this.tui.flash("Copied to clipboard.");
    }

    async #fetchFullIfNeeded(row: Row): Promise<void> {
        const session = this.#live.state.session;

        if (session === undefined) {
            return;
        }

        const ids: number[] = [];

        if (row.kind === "thinking" && row.partial === true && row.entryId !== undefined) {
            ids.push(row.entryId);
        } else if (row.kind === "call") {
            if (
                (row.partial === true || row.argsClipped !== undefined) &&
                row.entryId !== undefined
            ) {
                ids.push(row.entryId);
            }

            if (
                (row.partial === true || row.resultClipped !== undefined) &&
                row.resultEntryId !== undefined
            ) {
                ids.push(row.resultEntryId);
            }
        }

        for (const entryId of ids) {
            try {
                const entry = await this.#live.client.api<ClientEntry>(
                    `c/${session}/entry/${entryId}`,
                );

                if (this.#live.state.session === session && this.#live.state.view !== undefined) {
                    this.#live.state.view = mergeFullEntry(this.#live.state.view, entry);
                    this.#changed();
                }
            } catch {
                // Ignore transient errors when fetching full details; truncated preview stays visible.
            }
        }
    }

    #syncSpinner(): void {
        const state = this.#live.state;
        const needsSpinner =
            this.#mode === "session" &&
            (state.connection === "connecting" || state.view?.live.busy === true);

        if (needsSpinner && this.#spinnerTimer === undefined) {
            this.#spinnerTimer = setInterval(() => {
                this.#spinnerTick = (this.#spinnerTick + 1) % 10;
                this.#transcript.tick = this.#spinnerTick;
                this.#statusStrip.update(this.#live.state, this.#statusStripOptions());
                this.tui.requestRender();
            }, 100);
            this.#spinnerTimer.unref();
        } else if (!needsSpinner && this.#spinnerTimer !== undefined) {
            clearInterval(this.#spinnerTimer);
            this.#spinnerTimer = undefined;
        }
    }

    /** Keys for the whole screen, before the part with the focus. */
    #key(data: string): { consume?: boolean } | undefined {
        // The person is here: a run's end that waited to be seen is seen now.
        if (this.#tracker.ended) {
            this.#tracker.seen();
            this.#report();
        }

        if (matchesKey(data, "ctrl+c")) {
            if (this.overlays.open) {
                this.overlays.closeTop();

                return { consume: true };
            }

            if (
                this.#mode === "session" &&
                this.tui.getFocusedComponent() === this.#composer.editor &&
                this.#composer.getText() !== ""
            ) {
                this.#composer.setText("");
                this.tui.requestRender();

                return { consume: true };
            }

            this.#options.quit();

            return { consume: true };
        }

        if (matchesKey(data, "f1")) {
            if (this.overlays.open) {
                this.overlays.closeTop();
            } else {
                this.#openHelp();
            }

            return { consume: true };
        }

        if (this.overlays.open) {
            return undefined;
        }

        // `?` opens help when not actively typing into an editor or filter.
        if (data === "?") {
            const focused = this.tui.getFocusedComponent();
            const canOpenHelp =
                (this.#mode === "picker" && this.#picker.filter === "") ||
                (this.#mode === "session" &&
                    ((focused === this.#composer.editor && this.#composer.getText() === "") ||
                        focused === this.#transcript));

            if (canOpenHelp) {
                this.#openHelp();

                return { consume: true };
            }
        }

        if (matchesKey(data, "ctrl+o")) {
            this.#showPicker();

            return { consume: true };
        }

        if (matchesKey(data, "ctrl+n")) {
            this.#openNewSession();

            return { consume: true };
        }

        if (this.#mode !== "session") {
            return undefined;
        }

        if (
            matchesKey(data, "ctrl+d") &&
            this.tui.getFocusedComponent() === this.#composer.editor &&
            this.#composer.getText() === ""
        ) {
            this.#options.quit();

            return { consume: true };
        }

        if (matchesKey(data, "pageUp") || matchesKey(data, "ctrl+home")) {
            setImmediate(() => this.#maybeLoadEarlier());
        }

        // Move transcript selection from anywhere with Ctrl+Up/Down or Alt+Up/Down.
        if (matchesKey(data, "ctrl+up") || matchesKey(data, "alt+up")) {
            this.#transcript.selectPrev();

            return { consume: true };
        }

        if (matchesKey(data, "ctrl+down") || matchesKey(data, "alt+down")) {
            this.#transcript.selectNext();

            return { consume: true };
        }

        if (
            matchesKey(data, "alt+e") ||
            (matchesKey(data, "ctrl+e") && this.#composer.getText() === "")
        ) {
            this.#transcript.toggleSelectedOrLatest();

            return { consume: true };
        }

        if (matchesKey(data, "alt+s")) {
            this.#openSubagentsOverlay();

            return { consume: true };
        }

        if (matchesKey(data, "alt+g")) {
            this.#openBackgroundOverlay();

            return { consume: true };
        }

        if (matchesKey(data, "alt+p")) {
            this.#showPeopleFlash();

            return { consume: true };
        }

        if (matchesKey(data, "ctrl+l")) {
            this.#openModelPicker();

            return { consume: true };
        }

        if (matchesKey(data, "ctrl+q")) {
            this.#openQueueOverlay();

            return { consume: true };
        }

        if (matchesKey(data, "ctrl+t") && this.#live.state.view?.live.busy === true) {
            const mode = this.#composer.cycleSendMode();

            this.tui.flash(`Send mode: ${mode}`);
            this.tui.requestRender();

            return { consume: true };
        }

        if (
            matchesKey(data, "alt+a") ||
            (matchesKey(data, "ctrl+u") && this.#composer.getText() === "")
        ) {
            this.#openAttachPrompt();

            return { consume: true };
        }

        if (
            matchesKey(data, "ctrl+k") &&
            this.#composer.getText() === "" &&
            this.#composer.attachments.length > 0
        ) {
            const removed = this.#composer.removeLastAttachment();

            if (removed !== undefined) {
                this.tui.flash(`Removed ${removed.name}.`);
                this.tui.requestRender();

                return { consume: true };
            }
        }

        // Tab cycles focus: composer -> waiting card (if any) -> transcript -> composer.
        if (matchesKey(data, "tab")) {
            const focused = this.tui.getFocusedComponent();

            if (focused === this.#composer.editor && this.#composer.isShowingAutocomplete()) {
                return undefined;
            }

            if (focused === this.#composer.editor) {
                if (this.#card.approval !== undefined) {
                    this.tui.setFocus(this.#card);
                } else {
                    if (this.#transcript.selectedIndex === -1 && this.#transcript.rows.length > 0) {
                        this.#transcript.selectIndex(this.#transcript.rows.length - 1);
                    }

                    this.tui.setFocus(this.#transcript);
                }
            } else if (focused === this.#card) {
                this.tui.setFocus(this.#composer.editor);
            } else {
                this.#transcript.clearSelection();
                this.tui.setFocus(this.#composer.editor);
            }

            this.#updateFooter();
            this.tui.requestRender();

            return { consume: true };
        }

        if (
            matchesKey(data, "escape") &&
            this.tui.getFocusedComponent() === this.#composer.editor
        ) {
            if (this.#transcript.selectedIndex !== -1) {
                this.#transcript.clearSelection();
                this.tui.requestRender();

                return { consume: true };
            }

            if (this.#live.state.view?.live.busy === true) {
                void this.#stop();
            }

            return { consume: true };
        }

        return undefined;
    }

    async #send(text: string): Promise<void> {
        const session = this.#live.state.session;
        const message = text.trim();
        const attachments = [...this.#composer.attachments];

        if (
            session === undefined ||
            (message === "" && attachments.length === 0) ||
            this.#sending
        ) {
            return;
        }

        // `!command` (shared with Pi) and `!!command` (private shell output).
        const shell = attachments.length === 0 ? parseShellCommand(message) : null;

        if (shell !== null) {
            this.#composer.addToHistory(message);
            this.#composer.setText("");

            try {
                await this.#live.client.runShell(session, shell.command, shell.context);
                this.tui.flash(
                    shell.context
                        ? `Running !${shell.command}`
                        : `Running !!${shell.command} (private)`,
                );
            } catch (error) {
                this.#composer.setText(message);
                this.tui.flash(`Shell failed: ${(error as Error).message}`);
            }

            this.tui.requestRender();

            return;
        }

        // Slash commands (built-in or extension commands; prompt templates/skills submit through `/submit`).
        const parsed =
            attachments.length === 0 ? parseSlashCommand(message, this.#slashCommands()) : null;

        if (
            parsed !== null &&
            (parsed.command.source === "builtin" || parsed.command.source === "extension")
        ) {
            this.#composer.addToHistory(message);
            this.#composer.setText("");
            await this.#runSlashCommand(session, parsed.command, parsed.arg);
            this.tui.requestRender();

            return;
        }

        this.#sending = true;
        this.#composer.addToHistory(message);
        this.#composer.setText("");
        this.#composer.clearAttachments();
        this.#transcript.clearSelection();
        this.#scroll.scrollToEnd();
        const busy = this.#live.state.view?.live.busy === true;
        const mode = busy ? this.#composer.sendMode : undefined;

        try {
            await this.#live.client.submit(session, message, undefined, {
                ...(mode === undefined ? {} : { mode }),
                ...(attachments.length === 0 ? {} : { attachments }),
            });
        } catch (error) {
            // Not sent: restore text and attachments.
            this.#composer.setText(message);
            this.#composer.setAttachments(attachments);
            this.tui.flash(`Not sent: ${(error as Error).message}`);
        } finally {
            this.#sending = false;
            this.tui.requestRender();
        }
    }

    async #runSlashCommand(session: number, command: SlashCommandDef, arg: string): Promise<void> {
        const view = this.#live.state.view;

        try {
            if (command.source === "extension" && command.extensionId !== undefined) {
                const res = await this.#live.client.extensionCommand(
                    session,
                    command.extensionId,
                    arg,
                );

                if (res?.type === "toast" && typeof res.message === "string") {
                    this.tui.flash(res.message);
                }

                return;
            }

            switch (command.name) {
                case "model":
                    if (arg === "") {
                        this.#openModelPicker();
                    } else {
                        const needle = arg.toLowerCase();
                        const models = this.#live.state.models;
                        const exact = models.filter((model) =>
                            [`${model.provider}/${model.id}`, model.id, model.name].some(
                                (each) => each.toLowerCase() === needle,
                            ),
                        );
                        const found =
                            exact.length > 0
                                ? exact
                                : models.filter((model) =>
                                      needle
                                          .split(/\s+/)
                                          .every((word) =>
                                              `${model.provider}/${model.id} ${model.name}`
                                                  .toLowerCase()
                                                  .includes(word),
                                          ),
                                  );

                        if (found.length === 1) {
                            await this.#applyModel(
                                session,
                                found[0]!,
                                view?.agent?.thinkingLevel ?? "off",
                            );
                        } else {
                            this.#openModelPicker(found.length === 0 ? "" : arg);
                        }
                    }

                    break;

                case "thinking": {
                    if (arg === "") {
                        this.#openModelPicker();
                        break;
                    }

                    const levels = view?.agent?.levels ?? ["off"];
                    const level = arg.toLowerCase();

                    if (!levels.includes(level)) {
                        this.tui.flash(
                            levels.length > 1
                                ? `Thinking can be: ${levels.join(", ")}`
                                : "Current model does not support thinking levels.",
                        );
                        break;
                    }

                    await this.#live.client.configure(session, { thinkingLevel: level });
                    this.tui.flash(`Thinking: ${level}`);
                    break;
                }

                case "compact":
                    await this.#live.client.compact(session, arg || undefined);
                    this.tui.flash("Compacting context…");
                    break;

                case "reset":
                    await this.#live.client.reset(session, arg || undefined);
                    this.tui.flash("Started a new context.");
                    break;

                case "new":
                    if (arg === "") {
                        this.#openNewSession();
                    } else {
                        await this.#createSession(arg, false);
                    }

                    break;

                case "name":
                    if (arg === "") {
                        const summary = this.#live.state.sessions.find((s) => s.id === session);

                        if (summary !== undefined) {
                            this.#openRenameSession(summary);
                        }
                    } else {
                        await this.#renameSession(session, arg);
                    }

                    break;

                case "cwd":
                    if (arg === "") {
                        this.tui.flash(`Folder: ${tilde(view?.agent?.cwd ?? view?.cwd ?? "")}`);
                    } else {
                        await this.#live.client.configure(session, { cwd: arg });
                        this.tui.flash(`Changed folder to ${arg}`);
                    }

                    break;

                case "plan": {
                    const next = !(view?.plan.on ?? false);

                    await this.#live.client.setPlan(session, next);
                    this.tui.flash(next ? "Plan mode is on." : "Plan mode is off.");
                    break;
                }

                case "instructions":
                    if (arg === "") {
                        this.tui.flash(
                            view?.agent?.instructions
                                ? `Instructions: ${view.agent.instructions.slice(0, 80)}`
                                : "No session instructions set.",
                        );
                    } else {
                        await this.#live.client.setInstructions(session, arg);
                        this.tui.flash("Updated session instructions.");
                    }

                    break;

                case "until":
                    if (arg === "") {
                        this.tui.flash("Usage: /until <command>");
                    } else {
                        await this.#live.client.setGoal(session, arg);
                        this.tui.flash(`Goal set: ${arg}`);
                    }

                    break;

                case "attach":
                    if (arg === "") {
                        this.#openAttachPrompt();
                    } else {
                        await this.#attachLocalFile(arg);
                    }

                    break;

                case "queue":
                    this.#openQueueOverlay();
                    break;

                case "stop":
                    await this.#stop();
                    break;

                case "copy": {
                    const rows = this.#transcript.rows;
                    const last = [...rows].reverse().find((row) => row.kind === "assistant");

                    if (last === undefined) {
                        this.tui.flash("Pi has not replied yet.");
                    } else {
                        this.#copyRow(last);
                    }

                    break;
                }

                case "session": {
                    const model = shortModelName(
                        view?.agent?.modelName ?? view?.agent?.model?.modelId ?? "?",
                    );
                    const win = view?.agent?.contextWindow;
                    const ctx =
                        win !== undefined && win > 0 && view?.stats?.contextTokens !== undefined
                            ? `ctx ${Math.round((view.stats.contextTokens / win) * 100)}% of ${formatTokens(win)}`
                            : "";
                    const cost = formatCost(view?.stats?.cost ?? 0);
                    const cwd = tilde(view?.agent?.cwd ?? view?.cwd ?? "");

                    this.tui.flash([model, ctx, cost, cwd].filter(Boolean).join(" · "));
                    break;
                }

                case "resume":
                    this.#showPicker();
                    break;

                case "subagents":
                    this.#openSubagentsOverlay();
                    break;

                case "bg":
                    this.#openBackgroundOverlay();
                    break;

                case "people":
                    this.#showPeopleFlash();
                    break;

                case "help":
                    this.#openHelp();
                    break;

                default:
                    this.tui.flash(`Unknown command /${command.name}`);
                    break;
            }
        } catch (error) {
            this.tui.flash(`/${command.name}: ${(error as Error).message}`);
        }
    }

    async #stop(): Promise<void> {
        const session = this.#live.state.session;

        if (session === undefined) {
            return;
        }

        try {
            await this.#live.client.stop(session);
            this.tui.flash("Stopping…");
        } catch (error) {
            this.tui.flash(`Cannot stop: ${(error as Error).message}`);
        }
    }

    async #answer(
        approval: Approval,
        allow: boolean,
        values?: Record<string, string>,
    ): Promise<void> {
        try {
            await this.#live.client.answer(approval.id, allow, values);
            this.tui.flash(
                approval.form === undefined
                    ? allow
                        ? "Allowed."
                        : "Declined."
                    : allow
                      ? "Answered."
                      : "Declined.",
            );
        } catch (error) {
            this.tui.flash((error as Error).message);
        }

        this.tui.setFocus(this.#composer.editor);
        this.#updateFooter();
        this.tui.requestRender();
    }

    /** Draw what `Live` has now, and tell the terminal. */
    #changed(): void {
        const state = this.#live.state;
        const view = state.view;

        this.#header.update(this.#mode, state);
        this.#statusStrip.update(state, this.#statusStripOptions());
        this.#updateFooter();

        if (this.#mode === "picker") {
            this.#picker.sessions = state.sessions;
            this.#picker.seenAt = state.seenAt;
            this.#picker.sinceServer = state.sinceServer;
            this.#picker.loaded = state.sessionsLoaded;
        } else {
            this.#transcript.empty =
                state.missing ??
                (view === undefined
                    ? "Loading the session…"
                    : "No messages yet. Say something below.");
            this.#transcript.me = state.me?.name ?? "";
            this.#transcript.multiplayer = (view?.viewers.length ?? 0) > 1;
            this.#transcript.tick = this.#spinnerTick;
            this.#transcript.setRows(
                view === undefined ? [] : transcript(view, this.#live.client.base),
            );

            if (
                view !== undefined &&
                this.#pendingScrollRestore !== undefined &&
                this.#pendingScrollRestore.session === view.id
            ) {
                const restore = this.#pendingScrollRestore;

                this.#pendingScrollRestore = undefined;

                if (restore.followingEnd) {
                    this.#scroll.scrollToEnd();
                } else {
                    this.#scroll.scrollTo(restore.scrollTop, { disableFollow: true });
                }
            }

            this.#composer.setBusy(view?.live.busy === true);
            this.#composer.setQueue(view?.inbox ?? [], view?.held ?? []);

            if (view !== undefined) {
                const me = state.me?.name;
                const historyMessages = view.order
                    .map((id) => view.entries.get(id))
                    .filter(
                        (entry): entry is Extract<ClientEntry, { kind: "user" }> =>
                            entry?.kind === "user" &&
                            (entry.from === undefined || entry.from === me),
                    )
                    .map((entry) => entry.text);

                this.#composer.seedHistory(view.id, historyMessages);
            }

            const waiting = view?.approvals[0];

            this.#card.show(waiting);

            // A new call that waits takes the focus, unless the person is typing.
            if (waiting !== undefined && waiting.id !== this.#cardFor) {
                this.#cardFor = waiting.id;

                if (this.#composer.getText() === "") {
                    this.tui.setFocus(this.#card);
                    this.#updateFooter();
                }
            } else if (waiting === undefined) {
                this.#cardFor = undefined;

                if (this.tui.getFocusedComponent() === this.#card) {
                    this.tui.setFocus(this.#composer.editor);
                    this.#updateFooter();
                }
            }
        }

        this.#syncSpinner();
        this.#report();
        this.tui.requestRender();
    }

    /** Tell the terminal what the session does now. */
    #report(): void {
        const state = this.#live.state;

        // A session on its way: its status comes with its view.
        if (state.session !== undefined && state.view === undefined && !state.signIn) {
            return;
        }

        const status: StatusReport = this.#tracker.status(state.view, state.signIn);

        this.#options.status.set(status);
        this.#options.title?.set(
            this.#mode === "picker"
                ? "π Pi Pocket"
                : state.view !== undefined
                  ? `π ${state.view.title}`
                  : `π Session #${state.session ?? ""}`,
        );
    }

    #openSubagentsOverlay(): void {
        if (this.overlays.open || this.#live.state.view === undefined) {
            return;
        }

        const overlay = new SubagentsOverlay({
            getSubagents: () => this.#live.state.view?.subagents ?? [],
            onOpen: (agent) => this.#openSubagentTranscript(agent),
            onClose: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
        });

        this.overlays.show(overlay, { width: "86%", minWidth: 36, maxHeight: "82%" });
    }

    #openSubagentTranscript(agent: SubagentSummary): void {
        const viewer = new SubagentTranscriptOverlay({
            client: this.#live.client,
            agent,
            onClose: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
        });

        this.overlays.show(viewer, { width: "92%", minWidth: 36, maxHeight: "88%" }, () =>
            viewer.dispose(),
        );
    }

    #openBackgroundOverlay(): void {
        const session = this.#live.state.session;

        if (this.overlays.open || session === undefined) {
            return;
        }

        const overlay = new BackgroundOverlay({
            client: this.#live.client,
            session,
            onClose: () => this.overlays.closeTop(),
            onRender: () => this.tui.requestRender(),
            onFlash: (msg) => this.tui.flash(msg),
        });

        this.overlays.show(overlay, { width: "86%", minWidth: 36, maxHeight: "82%" });
    }

    #showPeopleFlash(): void {
        const state = this.#live.state;
        const people = state.presence;

        if (people.length === 0) {
            const viewers = state.view?.viewers ?? [];

            this.tui.flash(viewers.length === 0 ? "Only you here." : `Here: ${viewers.join(", ")}`);

            return;
        }

        const described = people.map((person) => {
            const tag =
                person.typing !== undefined ? " (typing)" : person.away === true ? " (away)" : "";

            return `${person.name}${tag}`;
        });

        this.tui.flash(`Here (${people.length}): ${described.join(", ")}`);
    }

    #onComposerChange(text: string): void {
        const session = this.#live.state.session;

        if (session === undefined || this.#mode !== "session") {
            return;
        }

        const hasText = text.trim() !== "";
        const now = Date.now();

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

    #statusStripOptions() {
        const state = this.#live.state;
        const summary = state.sessions.find((session) => session.id === state.session);
        const backgroundCount = summary?.background ?? 0;
        const subagentCount = (state.view?.subagents ?? []).filter(
            (agent) => agent.busy || agent.waiting === true || agent.reporting === true,
        ).length;
        const othersTyping = state.presence
            .filter((person) => person.id !== state.me?.id && person.typing !== undefined)
            .map((person) => person.name);
        const typingText =
            othersTyping.length === 0
                ? undefined
                : `${othersTyping.slice(0, 2).join(", ")} typing…`;
        const peopleCount =
            state.presence.length > 0 ? state.presence.length : (state.view?.viewers.length ?? 0);

        return {
            tick: this.#spinnerTick,
            backgroundCount,
            subagentCount,
            peopleCount,
            ...(typingText === undefined ? {} : { typingText }),
        };
    }

    /** Stop drawing: the terminal is the shell's again. */
    stop(): void {
        process.stdout.off("resize", this.#onResize);

        if (this.#spinnerTimer !== undefined) {
            clearInterval(this.#spinnerTimer);
            this.#spinnerTimer = undefined;
        }

        this.overlays.closeAll();
        this.#live.stop();
        this.tui.stop();
    }

    /** The terminal came back after a stop: report again what another program may have replaced. */
    resumed(): void {
        this.#options.status.again();
        this.#options.resume.again();
        this.tui.requestRender(true);
    }
}

/** Copy text using OSC 52 (works over SSH / Rex / tmux) and native clipboard when available. */
function copyToClipboard(text: string): void {
    try {
        const encoded = Buffer.from(text, "utf8").toString("base64");

        process.stdout.write(`\x1b]52;c;${encoded}\x1b\\`);
    } catch {
        // Ignore stdout write errors.
    }

    try {
        void getNativeClipboard()
            ?.setText?.(text)
            ?.catch(() => {});
    } catch {
        // Native clipboard is optional (headless / remote sessions).
    }
}

/** Open `url` in the desktop's browser, if it has one: a terminal on a server has none, and nothing happens. */
function openUrl(url: string): void {
    const command =
        process.platform === "darwin"
            ? "open"
            : process.platform === "win32"
              ? "explorer"
              : "xdg-open";

    try {
        spawn(command, [url], { detached: true, stdio: "ignore" })
            .on("error", () => {})
            .unref();
    } catch {
        // No browser here.
    }
}
