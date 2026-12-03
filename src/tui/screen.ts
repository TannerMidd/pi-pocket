/**
 * pocket-tui's screen shell, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): wires together the
 * header, transcript, waiting card, composer, status bar, session picker, overlays, and terminal protocols.
 */
import {
    matchesKey,
    ProcessTerminal,
    ScrollView,
    TuiAltScreen,
    VStack,
} from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { Composer } from "./composer.ts";
import { Header } from "./header.ts";
import type { Live } from "./live.ts";
import { OverlayManager } from "./overlays.ts";
import { Picker } from "./picker.ts";
import type { ResumeCommand, StatusReport } from "./rex.ts";
import { type Approval, StatusTracker, transcript } from "./state.ts";
import { StatusBar } from "./status-bar.ts";
import type { ResumeOutput, StatusOutput } from "./terminal.ts";
import { inverse } from "./theme.ts";
import { TranscriptView } from "./transcript.ts";
import { WaitingCard } from "./waiting-card.ts";

export { ago } from "./format.ts";
export { filterSessions } from "./picker.ts";

export interface ScreenOptions {
    live: Live;
    status: StatusOutput;
    resume: ResumeOutput;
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
    readonly #composer: Composer;
    readonly #footer = new StatusBar();
    readonly #picker = new Picker();
    readonly #sessionRoot: VStack;
    readonly #pickerRoot: VStack;
    #mode: "picker" | "session" = "picker";
    #cardFor: string | undefined;
    #sending = false;

    constructor(options: ScreenOptions) {
        this.#options = options;
        this.#live = options.live;
        this.tui = new TuiAltScreen(new ProcessTerminal(), true, undefined, {
            mouse: true,
            wheelScrollLines: "auto",
            openUrl: (url) => openUrl(url),
            scrollToEndIndicator: () => inverse(" ↓ Jump to the latest message · Ctrl+End "),
        });
        this.overlays = new OverlayManager(this.tui);
        this.#composer = new Composer(this.tui, (text) => void this.#send(text));
        this.#scroll = new ScrollView(this.#transcript, {
            follow: "end",
            primary: true,
            overscroll: "chain",
            scrollbar: "auto",
        });
        this.#sessionRoot = new VStack([
            { component: this.#header, basis: "auto", grow: 0, shrink: 0, minSize: 1 },
            { component: this.#scroll, basis: 0, grow: 1, shrink: 1, minSize: 1 },
            {
                component: new VStack([
                    { component: this.#card, shrink: 1, minSize: 0 },
                    { component: this.#composer.queue, shrink: 1, minSize: 0 },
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

        this.#card.onAnswer = (approval, allow, values) =>
            void this.#answer(approval, allow, values);
        this.#card.onLeave = () => this.tui.setFocus(this.#composer.editor);
        this.tui.addInputListener((data) => this.#key(data));
        this.#live.onChange = () => this.#changed();
        this.#live.onNotice = (text) => this.tui.flash(text);
    }

    start(session: number | undefined): void {
        this.tui.start();

        if (session === undefined) {
            this.#showPicker();
        } else {
            this.openSession(session);
        }
    }

    openSession(id: number): void {
        this.#live.open(id);
        this.#options.resume.report(this.#options.resumeCommand(id));
        this.#showSession();
        this.#scroll.scrollToEnd();
    }

    #showSession(): void {
        this.#mode = "session";
        this.tui.setLayoutRoot(this.#sessionRoot);
        this.tui.setFocus(this.#composer.editor);
        this.#changed();
    }

    #showPicker(): void {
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

        if (this.overlays.open) {
            return undefined;
        }

        if (matchesKey(data, "ctrl+o")) {
            this.#showPicker();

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

        if (matchesKey(data, "tab") && this.#card.approval !== undefined) {
            this.tui.setFocus(
                this.tui.getFocusedComponent() === this.#card ? this.#composer.editor : this.#card,
            );
            this.tui.requestRender();

            return { consume: true };
        }

        if (
            matchesKey(data, "escape") &&
            this.tui.getFocusedComponent() === this.#composer.editor
        ) {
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

        if (session === undefined || message === "" || this.#sending) {
            return;
        }

        this.#sending = true;
        this.#composer.addToHistory(message);
        this.#composer.setText("");
        this.#scroll.scrollToEnd();

        try {
            await this.#live.client.submit(session, message);
        } catch (error) {
            // Not sent: the words go back in the box.
            this.#composer.setText(message);
            this.tui.flash(`Not sent: ${(error as Error).message}`);
        } finally {
            this.#sending = false;
            this.tui.requestRender();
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
        this.tui.requestRender();
    }

    /** Draw what `Live` has now, and tell the terminal. */
    #changed(): void {
        const state = this.#live.state;
        const view = state.view;

        this.#header.update(this.#mode, state);
        this.#footer.update(this.#mode, state, this.#live.client.base);

        if (this.#mode === "picker") {
            this.#picker.sessions = state.sessions;
            this.#picker.loaded = state.sessionsLoaded;
        } else {
            this.#transcript.empty =
                state.missing ??
                (view === undefined
                    ? "Loading the session…"
                    : "No messages yet. Say something below.");
            this.#transcript.me = state.me?.name ?? "";
            this.#transcript.setRows(
                view === undefined ? [] : transcript(view, this.#live.client.base),
            );
            this.#composer.setQueue(view?.inbox ?? []);
            const waiting = view?.approvals[0];

            this.#card.show(waiting);

            // A new call that waits takes the focus, unless the person is typing.
            if (waiting !== undefined && waiting.id !== this.#cardFor) {
                this.#cardFor = waiting.id;

                if (this.#composer.getText() === "") {
                    this.tui.setFocus(this.#card);
                }
            } else if (waiting === undefined) {
                this.#cardFor = undefined;

                if (this.tui.getFocusedComponent() === this.#card) {
                    this.tui.setFocus(this.#composer.editor);
                }
            }
        }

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
    }

    /** Stop drawing: the terminal is the shell's again. */
    stop(): void {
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
