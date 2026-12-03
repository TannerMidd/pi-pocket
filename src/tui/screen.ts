/**
 * pocket-tui's screen, drawn with Pi's own terminal library (`@earendil-works/pi-tui`): the session picker, and a
 * session's transcript with its message box, the card of a call that waits, and a footer. It reads `Live` and writes
 * the program status and the resume command as they change.
 */
import {
    type Component,
    Editor,
    type Focusable,
    hyperlink,
    Input,
    Markdown,
    type MarkdownTheme,
    matchesKey,
    ProcessTerminal,
    ScrollView,
    TuiAltScreen,
    truncateToWidth,
    visibleWidth,
    VStack,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import type { AskField } from "../server/host.ts";
import { type Live, newestFirst, type SessionSummary } from "./live.ts";
import type { ResumeCommand, StatusReport } from "./rex.ts";
import { type Approval, type Row, sessionLink, StatusTracker, transcript } from "./state.ts";
import type { ResumeOutput, StatusOutput } from "./terminal.ts";

// ─── Styles ──────────────────────────────────────────────────────────────────────────────────────────────────────────

const sgr = (open: string, close: string) => (text: string) => `\x1b[${open}m${text}\x1b[${close}m`;
const bold = sgr("1", "22");
const dim = sgr("2", "22");
const italic = sgr("3", "23");
const underline = sgr("4", "24");
const inverse = sgr("7", "27");
const red = sgr("31", "39");
const green = sgr("32", "39");
const yellow = sgr("33", "39");
const blue = sgr("34", "39");
const magenta = sgr("35", "39");
const cyan = sgr("36", "39");

const markdownTheme: MarkdownTheme = {
    heading: (text) => bold(cyan(text)),
    link: (text) => underline(blue(text)),
    linkUrl: dim,
    code: yellow,
    codeBlock: (text) => text,
    codeBlockBorder: dim,
    quote: italic,
    quoteBorder: dim,
    hr: dim,
    listBullet: cyan,
    bold,
    italic,
    strikethrough: sgr("9", "29"),
    underline,
};

const selectTheme = {
    selectedPrefix: cyan,
    selectedText: bold,
    description: dim,
    scrollInfo: dim,
    noMatch: dim,
};

/** A folder with the home folder as `~`. */
const tilde = (path: string) => {
    const home = homedir();

    return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

/** How long ago `at` was, in one short word. */
export function ago(at: number, now = Date.now()): string {
    const seconds = Math.max(0, Math.round((now - at) / 1000));

    if (seconds < 60) {
        return "now";
    }

    const minutes = Math.round(seconds / 60);

    if (minutes < 60) {
        return `${minutes}m`;
    }

    const hours = Math.round(minutes / 60);

    return hours < 48 ? `${hours}h` : `${Math.round(hours / 24)}d`;
}

/** The sessions whose number, title, or folder has every word of `filter`, newest first. */
export function filterSessions(
    sessions: readonly SessionSummary[],
    filter: string,
): SessionSummary[] {
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);

    return newestFirst(sessions).filter((session) => {
        if (words.length === 0 && session.archived === true) {
            return false;
        }

        const text = `#${session.id} ${session.title ?? ""} ${session.cwd}`.toLowerCase();

        return words.every((word) => text.includes(word));
    });
}

/** A line with `left` and `right` at the two ends of `width`. */
function spread(left: string, right: string, width: number): string {
    const room = width - visibleWidth(right) - 1;

    if (room < 8) {
        return truncateToWidth(left, width);
    }

    const shown = truncateToWidth(left, room);
    const gap = Math.max(1, width - visibleWidth(shown) - visibleWidth(right));

    return `${shown}${" ".repeat(gap)}${right}`;
}

/** One line, drawn for the width it gets, as a component. */
class Line implements Component {
    draw: (width: number) => string = () => "";

    render(width: number): readonly string[] {
        return [truncateToWidth(this.draw(width), width)];
    }

    invalidate(): void {}
}

/** Lines of text, as a component: none when empty. */
class Lines implements Component {
    lines: string[] = [];

    render(width: number): readonly string[] {
        return this.lines.flatMap((line) => (line === "" ? [""] : wrapTextWithAnsi(line, width)));
    }

    invalidate(): void {}
}

// ─── The transcript ──────────────────────────────────────────────────────────────────────────────────────────────────

const CALL_LOOK: Record<string, [string, (text: string) => string, string]> = {
    pending: ["·", dim, ""],
    running: ["◐", yellow, "running"],
    approval: ["!", yellow, "waits for approval"],
    question: ["?", magenta, "asks you"],
    done: ["✓", green, ""],
    failed: ["✗", red, "failed"],
    stopped: ["■", dim, "stopped"],
};

/** The rows of a session, drawn: each row's lines kept until it changes or the width does. */
class TranscriptView implements Component {
    #rows: Row[] = [];
    #drawn = new Map<string, { look: string; width: number; lines: string[] }>();
    #markdown = new Map<string, Markdown>();
    empty = "";
    /** The person's own name: their messages need no name on them. */
    me = "";

    setRows(rows: Row[]): void {
        this.#rows = rows;
    }

    invalidate(): void {
        this.#drawn.clear();
        this.#markdown.clear();
    }

    render(width: number): readonly string[] {
        const lines: string[] = [];
        const keys = new Set<string>();

        if (this.#rows.length === 0 && this.empty !== "") {
            return ["", dim(`  ${this.empty}`)];
        }

        for (const row of this.#rows) {
            keys.add(row.key);
            const look = JSON.stringify(row);
            let drawn = this.#drawn.get(row.key);

            if (drawn === undefined || drawn.look !== look || drawn.width !== width) {
                drawn = { look, width, lines: this.#draw(row, width) };
                this.#drawn.set(row.key, drawn);
            }

            lines.push(...drawn.lines);
        }

        for (const key of this.#drawn.keys()) {
            if (!keys.has(key)) {
                this.#drawn.delete(key);
                this.#markdown.delete(key);
            }
        }

        return lines;
    }

    #draw(row: Row, width: number): string[] {
        const inner = Math.max(10, width - 4);

        switch (row.kind) {
            case "user": {
                const who =
                    row.from === undefined || row.from === this.me ? "" : dim(` ${row.from}`);
                const text = row.text.split("\n").flatMap((line) => wrapTextWithAnsi(line, inner));

                return [
                    "",
                    `${bold(cyan("› "))}${bold(text[0] ?? "")}${who}`,
                    ...text.slice(1).map((line) => `  ${bold(line)}`),
                    ...(row.extra === undefined ? [] : [dim(`  ${row.extra}`)]),
                ];
            }

            case "assistant": {
                let markdown = this.#markdown.get(row.key);

                if (markdown === undefined) {
                    markdown = new Markdown(row.text, 2, 0, markdownTheme);
                    this.#markdown.set(row.key, markdown);
                } else {
                    markdown.setText(row.text);
                }

                return ["", ...markdown.render(width)];
            }

            case "thinking":
                return [dim(italic("  thinking…"))];

            case "call": {
                const [mark, color, word] = CALL_LOOK[row.state] ?? CALL_LOOK.pending!;
                const head = `  ${color(mark)} ${bold(row.name)} ${row.summary}`;
                const tail = word === "" ? "" : color(word);
                const lines = [spread(head, tail, width)];

                if (row.link !== undefined) {
                    const label = "    ↗ open in the web app:";
                    const link = hyperlink(row.link, row.link);

                    // The address whole, on a line of its own when the pane is narrow.
                    if (label.length + 1 + row.link.length <= width) {
                        lines.push(dim(`${label} ${link}`));
                    } else {
                        lines.push(dim(label), dim(`      ${link}`));
                    }
                }

                return lines;
            }

            case "note":
                return wrapTextWithAnsi(dim(`  · ${row.text}`), width);

            case "error":
                return wrapTextWithAnsi(red(`  ✗ ${row.text}`), width);
        }
    }
}

// ─── The card of a call that waits ───────────────────────────────────────────────────────────────────────────────────

/** What the person picked or typed for an ask's field. */
type FieldAnswer = { picked: Set<number>; other: string };

/**
 * The first call that waits for a person: an approval (y allows, n declines), or an ask's card, a field at a time
 * (arrows pick, Space marks one more where several can be, Enter goes on, Ctrl+D declines).
 */
class WaitingCard implements Component, Focusable {
    focused = false;
    approval: Approval | undefined;
    onAnswer: (approval: Approval, allow: boolean, values?: Record<string, string>) => void =
        () => {};
    onLeave: () => void = () => {};
    #field = 0;
    #cursor = 0;
    #answers: FieldAnswer[] = [];
    #typing: Input | undefined;

    /** Show `approval`; a new one starts its card afresh. */
    show(approval: Approval | undefined): void {
        if (approval?.id === this.approval?.id) {
            this.approval = approval;

            return;
        }

        this.approval = approval;
        this.#field = 0;
        this.#cursor = 0;
        this.#answers = (approval?.form?.fields ?? []).map(() => ({
            picked: new Set(),
            other: "",
        }));
        this.#typing = undefined;
        this.#startField();
    }

    get #fields(): AskField[] {
        return this.approval?.form?.fields ?? [];
    }

    /** A field with no answers to pick is typed. */
    #startField(): void {
        const field = this.#fields[this.#field];

        this.#cursor = 0;
        this.#typing = undefined;

        if (field !== undefined && (field.choices ?? []).length === 0) {
            this.#typing = this.#newInput(field);
        }
    }

    #newInput(field: AskField): Input {
        const input = new Input({
            prompt: "> ",
            ...(field.placeholder === undefined ? {} : { placeholder: field.placeholder }),
        });

        input.focused = true;
        input.onSubmit = (value) => this.#typed(value);

        input.onEscape = () => {
            const choices = field.choices ?? [];

            if (choices.length > 0) {
                this.#typing = undefined;
            } else {
                this.onLeave();
            }
        };

        return input;
    }

    #typed(value: string): void {
        const answer = this.#answers[this.#field];

        if (answer === undefined) {
            return;
        }

        answer.other = value;
        answer.picked.clear();
        this.#next();
    }

    #next(): void {
        if (this.#field + 1 < this.#fields.length) {
            this.#field++;
            this.#startField();

            return;
        }

        const approval = this.approval;

        if (approval === undefined) {
            return;
        }

        const values: Record<string, string> = {};

        this.#fields.forEach((field, at) => {
            const answer = this.#answers[at]!;
            const choices = field.choices ?? [];

            values[field.name] =
                answer.other !== ""
                    ? answer.other
                    : [...answer.picked]
                          .sort((a, b) => a - b)
                          .map((index) => choices[index]?.label ?? "")
                          .join("\n");
        });

        this.onAnswer(approval, true, values);
    }

    handleInput(data: string): void {
        const approval = this.approval;

        if (approval === undefined) {
            this.onLeave();

            return;
        }

        if (approval.form === undefined) {
            if (data === "y" || data === "Y") {
                this.onAnswer(approval, true);
            } else if (data === "n" || data === "N") {
                this.onAnswer(approval, false);
            } else if (matchesKey(data, "escape")) {
                this.onLeave();
            }

            return;
        }

        if (matchesKey(data, "ctrl+d")) {
            this.onAnswer(approval, false);

            return;
        }

        if (this.#typing !== undefined) {
            this.#typing.handleInput(data);

            return;
        }

        const field = this.#fields[this.#field];

        if (field === undefined) {
            this.#next();

            return;
        }

        const choices = field.choices ?? [];
        // The answers, then "Type my own" where the field takes one.
        const count = choices.length + (field.other === true ? 1 : 0);
        const answer = this.#answers[this.#field]!;

        if (matchesKey(data, "escape")) {
            this.onLeave();
        } else if (matchesKey(data, "up")) {
            this.#cursor = (this.#cursor + count - 1) % count;
        } else if (matchesKey(data, "down")) {
            this.#cursor = (this.#cursor + 1) % count;
        } else if (data === " " && field.multiple === true && this.#cursor < choices.length) {
            if (answer.picked.has(this.#cursor)) {
                answer.picked.delete(this.#cursor);
            } else {
                answer.picked.add(this.#cursor);
            }
        } else if (matchesKey(data, "enter")) {
            if (this.#cursor >= choices.length) {
                this.#typing = this.#newInput(field);

                return;
            }

            if (field.multiple !== true || answer.picked.size === 0) {
                answer.picked.add(this.#cursor);
            }

            answer.other = "";
            this.#next();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const approval = this.approval;

        if (approval === undefined) {
            return [];
        }

        const bar = this.focused ? yellow("┃ ") : dim("┃ ");
        const lines: string[] = [];

        const add = (text: string) => {
            for (const line of wrapTextWithAnsi(text, Math.max(10, width - 2))) {
                lines.push(`${bar}${line}`);
            }
        };

        if (approval.form === undefined) {
            add(
                bold(yellow(`Pi asks to run ${approval.tool}`)) +
                    (approval.ownerOnly === true ? dim(" (the owner must allow it)") : ""),
            );
            add(approval.subject);

            if (approval.reason !== "") {
                add(dim(`Why it asks: ${approval.reason}`));
            }

            add(
                this.focused
                    ? `${bold("y")} allow · ${bold("n")} decline · ${bold("Esc")} back to the message box`
                    : dim("Tab: answer it"),
            );

            return ["", ...lines];
        }

        const form = approval.form;
        const field = this.#fields[this.#field];

        add(
            bold(magenta(form.title)) +
                dim(
                    this.#fields.length > 1 ? `  ${this.#field + 1} of ${this.#fields.length}` : "",
                ),
        );

        if (form.text !== undefined && this.#field === 0) {
            add(form.text);
        }

        if (field !== undefined) {
            add(
                `${field.header === undefined ? "" : `${cyan(field.header)} · `}${bold(field.label)}`,
            );
            const choices = field.choices ?? [];
            const answer = this.#answers[this.#field]!;

            choices.forEach((choice, at) => {
                const here = this.focused && this.#typing === undefined && at === this.#cursor;
                const box = answer.picked.has(at) ? "[x]" : "[ ]";
                const mark =
                    field.multiple === true ? `${here ? "›" : " "}${box}` : here ? "›" : " ";
                const line = `${here ? cyan(mark) : dim(mark)} ${here ? bold(choice.label) : choice.label}${choice.description === undefined ? "" : dim(` — ${choice.description}`)}`;

                add(line);
            });

            if (field.other === true) {
                const here =
                    this.focused && this.#typing === undefined && this.#cursor === choices.length;

                add(
                    `${here ? cyan("›") : " "} ${here ? bold("Type my own answer") : dim("Type my own answer")}`,
                );
            }

            if (this.#typing !== undefined) {
                for (const line of this.#typing.render(Math.max(10, width - 2))) {
                    lines.push(`${bar}${line}`);
                }
            }
        }

        add(
            this.focused
                ? dim(
                      `${field?.multiple === true ? "Space marks · " : ""}Enter ${this.#field + 1 < this.#fields.length ? "next" : "send"} · Ctrl+D decline · Esc back to the message box`,
                  )
                : dim("Tab: answer it"),
        );

        return ["", ...lines];
    }
}

// ─── The session picker ──────────────────────────────────────────────────────────────────────────────────────────────

class Picker implements Component, Focusable {
    focused = false;
    filter = "";
    cursor = 0;
    sessions: SessionSummary[] = [];
    loaded = false;
    /** The rows the list has on screen. */
    height: () => number = () => 20;
    #top = 0;
    onPick: (session: SessionSummary) => void = () => {};
    onBack: () => void = () => {};

    shown(): SessionSummary[] {
        return filterSessions(this.sessions, this.filter);
    }

    handleInput(data: string): void {
        const shown = this.shown();

        if (matchesKey(data, "up")) {
            this.cursor = Math.max(0, this.cursor - 1);
        } else if (matchesKey(data, "down")) {
            this.cursor = Math.min(Math.max(0, shown.length - 1), this.cursor + 1);
        } else if (matchesKey(data, "pageUp")) {
            this.cursor = Math.max(0, this.cursor - 10);
        } else if (matchesKey(data, "pageDown")) {
            this.cursor = Math.min(Math.max(0, shown.length - 1), this.cursor + 10);
        } else if (matchesKey(data, "enter")) {
            const session = shown[this.cursor];

            if (session !== undefined) {
                this.onPick(session);
            }
        } else if (matchesKey(data, "escape")) {
            if (this.filter !== "") {
                this.filter = "";
                this.cursor = 0;
            } else {
                this.onBack();
            }
        } else if (matchesKey(data, "backspace")) {
            this.filter = this.filter.slice(0, -1);
            this.cursor = 0;
        } else if (data.length === 1 && data >= " " && data !== "\x7f") {
            this.filter += data;
            this.cursor = 0;
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const shown = this.shown();
        const lines = [
            "",
            `  ${dim("Filter:")} ${this.filter}${this.focused ? inverse(" ") : ""}`,
            "",
        ];

        if (!this.loaded) {
            return [...lines, dim("  Loading the sessions…")];
        }

        if (shown.length === 0) {
            return [
                ...lines,
                dim(
                    this.filter === ""
                        ? "  No sessions yet. Start one in the web app."
                        : "  No session matches.",
                ),
            ];
        }

        const now = Date.now();
        const rows = Math.max(3, this.height() - lines.length);

        // The cursor stays in the window of rows shown.
        this.cursor = Math.min(this.cursor, shown.length - 1);
        this.#top = Math.min(
            Math.max(this.#top, this.cursor - rows + 1),
            this.cursor,
            Math.max(0, shown.length - rows),
        );
        this.#top = Math.max(0, this.#top);

        shown.slice(this.#top, this.#top + rows).forEach((session, index) => {
            const at = this.#top + index;
            const here = at === this.cursor;
            const mark =
                session.waiting === true
                    ? magenta("!")
                    : session.busy === true
                      ? yellow("●")
                      : session.failed === true
                        ? red("✗")
                        : " ";
            const title = session.title ?? "New session";
            const right = dim(`${tilde(session.cwd)}  ${ago(session.updatedAt, now).padStart(3)}`);
            const left = `${here ? cyan("›") : " "} ${mark} ${dim(`#${session.id}`.padEnd(5))} ${here ? bold(title) : title}`;

            lines.push(spread(left, right, width));
        });

        return lines;
    }
}

// ─── The screen ──────────────────────────────────────────────────────────────────────────────────────────────────────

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
    readonly #options: ScreenOptions;
    readonly #live: Live;
    readonly #tracker = new StatusTracker();
    readonly #header = new Line();
    readonly #transcript = new TranscriptView();
    readonly #scroll: ScrollView;
    readonly #queue = new Lines();
    readonly #card = new WaitingCard();
    readonly #editor: Editor;
    readonly #footer = new Line();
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
        this.#editor = new Editor(this.tui, { borderColor: dim, selectList: selectTheme });
        this.#editor.onSubmit = (text) => void this.#send(text);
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
                    { component: this.#queue, shrink: 1, minSize: 0 },
                    { component: this.#editor, shrink: 1, minSize: 3 },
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
        this.#card.onLeave = () => this.tui.setFocus(this.#editor);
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
        this.tui.setFocus(this.#editor);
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
            if (
                this.#mode === "session" &&
                this.tui.getFocusedComponent() === this.#editor &&
                this.#editor.getText() !== ""
            ) {
                this.#editor.setText("");
                this.tui.requestRender();

                return { consume: true };
            }

            this.#options.quit();

            return { consume: true };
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
            this.tui.getFocusedComponent() === this.#editor &&
            this.#editor.getText() === ""
        ) {
            this.#options.quit();

            return { consume: true };
        }

        if (matchesKey(data, "tab") && this.#card.approval !== undefined) {
            this.tui.setFocus(
                this.tui.getFocusedComponent() === this.#card ? this.#editor : this.#card,
            );
            this.tui.requestRender();

            return { consume: true };
        }

        if (matchesKey(data, "escape") && this.tui.getFocusedComponent() === this.#editor) {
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
        this.#editor.addToHistory(message);
        this.#editor.setText("");
        this.#scroll.scrollToEnd();

        try {
            await this.#live.client.submit(session, message);
        } catch (error) {
            // Not sent: the words go back in the box.
            this.#editor.setText(message);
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

        this.tui.setFocus(this.#editor);
        this.tui.requestRender();
    }

    /** Draw what `Live` has now, and tell the terminal. */
    #changed(): void {
        const state = this.#live.state;
        const view = state.view;
        const who = state.me === undefined ? "" : `${state.me.name}`;
        const connection = state.signIn
            ? red("sign in again: pocket-tui login")
            : state.connection === "open"
              ? who
              : state.connection === "connecting"
                ? yellow("connecting…")
                : red(`offline: ${state.error ?? ""}`);

        if (this.#mode === "picker") {
            this.#picker.sessions = state.sessions;
            this.#picker.loaded = state.sessionsLoaded;
            this.#header.draw = (width) =>
                inverse(spread(" π Pocket · pick a session", `${connection} `, width));
            this.#footer.draw = () =>
                dim(" Type to filter · ↑↓ move · Enter open · Esc back · Ctrl+C quit");
        } else {
            const title =
                view?.title ??
                (state.missing === undefined ? `Session ${state.session}` : "Not found");
            const where = view === undefined ? "" : ` · ${tilde(view.cwd)}`;
            const others = (view?.viewers ?? []).filter((name) => name !== state.me?.name);

            this.#header.draw = (width) =>
                inverse(
                    spread(
                        ` π ${title}${where}`,
                        `${others.length > 0 ? `with ${others.join(", ")} · ` : ""}${connection} `,
                        width,
                    ),
                );
            this.#transcript.empty =
                state.missing ??
                (view === undefined
                    ? "Loading the session…"
                    : "No messages yet. Say something below.");
            this.#transcript.me = state.me?.name ?? "";
            this.#transcript.setRows(
                view === undefined ? [] : transcript(view, this.#live.client.base),
            );
            this.#queue.lines = (view?.inbox ?? [])
                .filter((item) => item.text !== undefined)
                .map((item) => dim(`  queued: ${item.text!.split("\n")[0]}`));
            const waiting = view?.approvals[0];

            this.#card.show(waiting);

            // A new call that waits takes the focus, unless the person is typing.
            if (waiting !== undefined && waiting.id !== this.#cardFor) {
                this.#cardFor = waiting.id;

                if (this.#editor.getText() === "") {
                    this.tui.setFocus(this.#card);
                }
            } else if (waiting === undefined) {
                this.#cardFor = undefined;

                if (this.tui.getFocusedComponent() === this.#card) {
                    this.tui.setFocus(this.#editor);
                }
            }

            const busy = view?.live.busy === true;
            const address =
                state.session === undefined
                    ? ""
                    : sessionLink(this.#live.client.base, state.session);
            const keys = `${busy ? "Esc stop" : "Enter send"} · PgUp/PgDn scroll · Ctrl+O sessions · Ctrl+C quit`;

            this.#footer.draw = (width) => {
                const mark = busy ? `${yellow("● working")} · ` : "";
                // The address only where it fits beside the keys.
                const link =
                    address === "" || width < visibleWidth(keys) + address.length + 16
                        ? ""
                        : `web: ${hyperlink(address, address)}`;

                return spread(` ${mark}${dim(keys)}`, dim(link), width);
            };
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
