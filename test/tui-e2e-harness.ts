/**
 * End-to-end test harness for pocket-tui: injects a FakeTerminal (capturing raw output bytes and feeding real key
 * sequences through TuiAltScreen's full listener stack), a FakeClock, and a FakePocketClient (with controllable SSE
 * streams, delays, and failures) into the real `Screen` without mocking production components.
 */
import type { ProgramStatus, Terminal } from "@earendil-works/pi-tui";
import type {
    BackgroundTask,
    FolderListing,
    PocketTransport,
    UploadedAttachment,
} from "../src/tui/client.ts";
import type { ServerEvent } from "../src/tui/sse.ts";
import type { Clock, TimerHandle } from "../src/tui/clock.ts";
import type { HerdrReporter } from "../src/tui/herdr.ts";
import type { KeyOverrides } from "../src/tui/key-bindings.ts";
import { Live } from "../src/tui/live.ts";
import type { ModelSummary, ServerInfo, SessionSummary } from "../src/tui/live-types.ts";
import type { ClipboardPolicy, NativeClipboardLike } from "../src/tui/rex-bridge.ts";
import { Screen } from "../src/tui/screen.ts";
import type { ViewEvent } from "../src/tui/state.ts";
import { ResumeOutput, StatusOutput, TitleOutput } from "../src/tui/terminal.ts";
import type { TerminalColorScheme, TuiTheme } from "../src/tui/theme.ts";

/** Strip well-formed CSI and OSC ANSI sequences for plain-text frame assertions. */
export function stripAnsi(text: string): string {
    return text
        .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
        .replace(/\x1b\[[0-9:;?]*[ -/]*[@-~]/g, "")
        .replace(/\x1b_[^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
}

/** Build a Kitty CSI-u sequence: eventType 1 = press, 2 = repeat, 3 = release. */
export function kittyKey(codepoint: number, modifiers = 1, eventType: 1 | 2 | 3 = 1): string {
    return `\x1b[${codepoint};${modifiers}:${eventType}u`;
}

interface ScheduledTimer {
    id: number;
    at: number;
    intervalMs: number | undefined;
    fn: () => void;
    active: boolean;
}

/** Deterministic clock for testing reconnect backoffs, pings, spinners, and caching without sleeps. */
export class FakeClock implements Clock {
    #now: number;
    #nextId = 1;
    readonly #timers = new Map<number, ScheduledTimer>();

    constructor(startMs = 1_700_000_000_000) {
        this.#now = startMs;
    }

    now(): number {
        return this.#now;
    }

    setTimeout(fn: () => void, ms: number): TimerHandle {
        const id = this.#nextId++;
        const entry: ScheduledTimer = {
            id,
            at: this.#now + Math.max(0, ms),
            intervalMs: undefined,
            fn,
            active: true,
        };

        this.#timers.set(id, entry);

        return {
            unref: () => {},
            ...({ _id: id } as object),
        };
    }

    clearTimeout(handle: TimerHandle): void {
        const id = (handle as { _id?: number })._id;

        if (id !== undefined) {
            const entry = this.#timers.get(id);

            if (entry !== undefined) {
                entry.active = false;
                this.#timers.delete(id);
            }
        }
    }

    setInterval(fn: () => void, ms: number): TimerHandle {
        const id = this.#nextId++;
        const intervalMs = Math.max(1, ms);
        const entry: ScheduledTimer = {
            id,
            at: this.#now + intervalMs,
            intervalMs,
            fn,
            active: true,
        };

        this.#timers.set(id, entry);

        return {
            unref: () => {},
            ...({ _id: id } as object),
        };
    }

    clearInterval(handle: TimerHandle): void {
        this.clearTimeout(handle);
    }

    /** Advance virtual time by `ms`, firing all due timers in chronological order. */
    advance(ms: number): void {
        const target = this.#now + Math.max(0, ms);

        while (true) {
            let earliest: ScheduledTimer | undefined;

            for (const entry of this.#timers.values()) {
                if (!entry.active || entry.at > target) {
                    continue;
                }

                if (earliest === undefined || entry.at < earliest.at || entry.id < earliest.id) {
                    earliest = entry;
                }
            }

            if (earliest === undefined) {
                break;
            }

            this.#now = earliest.at;

            if (earliest.intervalMs !== undefined) {
                earliest.at += earliest.intervalMs;
            } else {
                earliest.active = false;
                this.#timers.delete(earliest.id);
            }

            earliest.fn();
        }

        this.#now = target;
    }

    pendingCount(): number {
        return this.#timers.size;
    }
}

/** In-memory Terminal capturing every written byte and feeding real key sequences into TuiAltScreen. */
export class FakeTerminal implements Terminal {
    #columns: number;
    #rows: number;
    #kittyProtocolActive: boolean;
    #onInput: ((data: string) => void) | undefined;
    #onResize: (() => void) | undefined;
    output = "";
    started = false;
    stopped = false;
    title = "";
    programStatus: ProgramStatus | undefined;

    constructor(columns = 80, rows = 24, kittyProtocolActive = true) {
        this.#columns = columns;
        this.#rows = rows;
        this.#kittyProtocolActive = kittyProtocolActive;
    }

    get columns(): number {
        return this.#columns;
    }

    get rows(): number {
        return this.#rows;
    }

    get kittyProtocolActive(): boolean {
        return this.#kittyProtocolActive;
    }

    set kittyProtocolActive(value: boolean) {
        this.#kittyProtocolActive = value;
    }

    start(onInput: (data: string) => void, onResize: () => void): void {
        this.#onInput = onInput;
        this.#onResize = onResize;
        this.started = true;
        this.stopped = false;
    }

    stop(): void {
        this.stopped = true;
        this.#onInput = undefined;
        this.#onResize = undefined;
    }

    async drainInput(): Promise<void> {}

    write(data: string): void {
        this.output += data;
    }

    moveBy(_lines: number): void {}
    hideCursor(): void {}
    showCursor(): void {}
    clearLine(): void {}
    clearFromCursor(): void {}
    clearScreen(): void {}

    setTitle(title: string): void {
        this.title = title;
    }

    setProgress(_active: boolean): void {}

    setProgramStatus(status: ProgramStatus): void {
        this.programStatus = status;
    }

    /** Feed raw key bytes (including legacy ESC and Kitty CSI-u press/repeat/release sequences). */
    feed(data: string): void {
        this.#onInput?.(data);
    }

    /** Resize the virtual terminal and fire the registered resize handler. */
    resize(columns: number, rows: number): void {
        this.#columns = columns;
        this.#rows = rows;
        this.#onResize?.();
    }

    clearOutput(): void {
        this.output = "";
    }
}

export interface RecordedCall {
    method: string;
    args: unknown[];
    signal?: AbortSignal;
}

export interface Deferred<T = unknown> {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (error: unknown) => void;
}

export function createDeferred<T = unknown>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

interface ActiveStream {
    session: number | undefined;
    protocol: number;
    onEvent: (event: ServerEvent) => void;
    signal: AbortSignal;
    resolve: () => void;
    reject: (error: unknown) => void;
    closed: boolean;
}

/** Controllable fake transport implementing `PocketTransport` for deterministic E2E tests. */
export class FakePocketClient implements PocketTransport {
    readonly base: string;
    readonly tab = "test-tab-id";
    readonly calls: RecordedCall[] = [];
    readonly streams: ActiveStream[] = [];
    reloadToken?: () => boolean;
    readonly #handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
    readonly #deferredQueues = new Map<string, Deferred[]>();
    #nextSubmissionId = 1;
    #nextTaskId = 1;

    constructor(base = "https://pocket.example") {
        this.base = base;
    }

    /** Override a transport method with a custom async handler. */
    on(method: string, handler: (...args: unknown[]) => Promise<unknown>): void {
        this.#handlers.set(method, handler);
    }

    /** Enqueue a deferred promise that will be returned by the next call to `method`. */
    defer<T = unknown>(method: string): Deferred<T> {
        const d = createDeferred<T>();
        const queue = this.#deferredQueues.get(method) ?? [];

        // A test can reject it before the client has taken it: that is the test's assertion to report, not an
        // unhandled rejection.
        d.promise.catch(() => {});

        queue.push(d as Deferred);
        this.#deferredQueues.set(method, queue);

        return d;
    }

    /** Most recent active SSE stream (if open). */
    get activeStream(): ActiveStream | undefined {
        for (let i = this.streams.length - 1; i >= 0; i--) {
            if (!this.streams[i]!.closed) {
                return this.streams[i]!;
            }
        }

        return undefined;
    }

    /** Push a server SSE event to the active stream. */
    emit(event: ServerEvent): void {
        const stream = this.activeStream;

        if (stream === undefined) {
            throw new Error(`No active SSE stream to receive event "${event.event}"`);
        }

        stream.onEvent(event);
    }

    /** End the active SSE stream cleanly (EOF). */
    endStream(): void {
        const stream = this.activeStream;

        if (stream !== undefined) {
            stream.closed = true;
            stream.resolve();
        }
    }

    /** Fail the active SSE stream with an error (e.g. ApiError(401, ...)). */
    failStream(error: unknown): void {
        const stream = this.activeStream;

        if (stream !== undefined) {
            stream.closed = true;
            stream.reject(error);
        }
    }

    #invoke<T>(
        method: string,
        args: unknown[],
        fallback: () => T,
        signal?: AbortSignal,
    ): Promise<T> {
        this.calls.push({ method, args, ...(signal === undefined ? {} : { signal }) });

        const queue = this.#deferredQueues.get(method);

        if (queue !== undefined && queue.length > 0) {
            return queue.shift()!.promise as Promise<T>;
        }

        const handler = this.#handlers.get(method);

        if (handler !== undefined) {
            return handler(...args) as Promise<T>;
        }

        return Promise.resolve(fallback());
    }

    listen(
        session: number | undefined,
        onEvent: (event: ServerEvent) => void,
        signal: AbortSignal,
        protocol = 6,
    ): Promise<void> {
        this.calls.push({ method: "listen", args: [session, protocol] });

        const queue = this.#deferredQueues.get("listen");

        if (queue !== undefined && queue.length > 0) {
            return queue.shift()!.promise as Promise<void>;
        }

        const handler = this.#handlers.get("listen");

        if (handler !== undefined) {
            return handler(session, onEvent, signal, protocol) as Promise<void>;
        }

        return new Promise<void>((resolve, reject) => {
            const stream: ActiveStream = {
                session,
                protocol,
                onEvent,
                signal,
                resolve,
                reject,
                closed: false,
            };

            this.streams.push(stream);
            signal.addEventListener(
                "abort",
                () => {
                    if (!stream.closed) {
                        stream.closed = true;
                        resolve();
                    }
                },
                { once: true },
            );
        });
    }

    api<T = unknown>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
        return this.#invoke("api", [path, body, signal], () => ({}) as T, signal);
    }

    submit(
        session: number,
        text: string,
        requestId?: string,
        options?: {
            mode?: "steer" | "followUp" | "interrupt";
            attachments?: UploadedAttachment[];
            inlineFiles?: boolean;
        },
        signal?: AbortSignal,
    ): Promise<{ submissionId: number }> {
        return this.#invoke(
            "submit",
            [session, text, requestId, options],
            () => ({
                submissionId: this.#nextSubmissionId++,
            }),
            signal,
        );
    }

    stop(session: number, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("stop", [session], () => ({ ok: true }), signal);
    }

    answer(
        id: string,
        allow: boolean,
        values?: Record<string, string>,
        signal?: AbortSignal,
    ): Promise<unknown> {
        return this.#invoke("answer", [id, allow, values], () => ({ ok: true }), signal);
    }

    createSession(
        options: {
            cwd?: string;
            title?: string;
            worktree?: boolean;
        },
        signal?: AbortSignal,
    ): Promise<{ id: number; title?: string; cwd: string }> {
        return this.#invoke(
            "createSession",
            [options],
            () => ({
                id: 99,
                ...(options.title === undefined ? {} : { title: options.title }),
                cwd: options.cwd ?? "/tmp/project",
            }),
            signal,
        );
    }

    updateSession(
        session: number,
        patch: { title?: string; archived?: boolean },
        signal?: AbortSignal,
    ): Promise<{ ok: boolean; repeating?: number }> {
        return this.#invoke("updateSession", [session, patch], () => ({ ok: true }), signal);
    }

    listFolders(path?: string, hidden = false, signal?: AbortSignal): Promise<FolderListing> {
        return this.#invoke(
            "listFolders",
            [path, hidden],
            () => ({
                path: path ?? "/tmp",
                parent: "/",
                home: "/home/user",
                dirs: [],
                recent: [],
            }),
            signal,
        );
    }

    configure(
        session: number,
        patch: {
            model?: { provider: string; modelId: string };
            thinkingLevel?: string;
            cwd?: string;
        },
        signal?: AbortSignal,
    ): Promise<unknown> {
        return this.#invoke("configure", [session, patch], () => ({ ok: true }), signal);
    }

    withdrawQueued(session: number, submissionId: number, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke(
            "withdrawQueued",
            [session, submissionId],
            () => ({ ok: true }),
            signal,
        );
    }

    editQueued(
        session: number,
        submissionId: number,
        signal?: AbortSignal,
    ): Promise<{ text: string; attachments?: UploadedAttachment[] }> {
        return this.#invoke(
            "editQueued",
            [session, submissionId],
            () => ({
                text: "",
                attachments: [],
            }),
            signal,
        );
    }

    moveQueued(
        session: number,
        submissionId: number,
        mode: "steer" | "followUp",
        signal?: AbortSignal,
    ): Promise<unknown> {
        return this.#invoke(
            "moveQueued",
            [session, submissionId, mode],
            () => ({ ok: true }),
            signal,
        );
    }

    heldAction(
        session: number,
        action: "send" | "drop" | "edit",
        key?: string,
        signal?: AbortSignal,
    ): Promise<{ text?: string; attachments?: UploadedAttachment[]; sent?: number; ok?: boolean }> {
        return this.#invoke("heldAction", [session, action, key], () => ({ ok: true }), signal);
    }

    runShell(
        session: number,
        command: string,
        context: boolean,
        requestId?: string,
        signal?: AbortSignal,
    ): Promise<{ taskId: number }> {
        return this.#invoke(
            "runShell",
            [session, command, context, requestId],
            () => ({
                taskId: this.#nextTaskId++,
            }),
            signal,
        );
    }

    stopShell(session: number, taskId: number, signal?: AbortSignal): Promise<{ ok: boolean }> {
        return this.#invoke("stopShell", [session, taskId], () => ({ ok: true }), signal);
    }

    prompts(
        session: number,
        signal?: AbortSignal,
    ): Promise<{ name: string; description: string; argumentHint?: string; skill?: boolean }[]> {
        return this.#invoke("prompts", [session], () => [], signal);
    }

    extensionCommand(
        session: number,
        commandId: string,
        args: string,
        requestId?: string,
        signal?: AbortSignal,
    ): Promise<{ taskId: number; type?: string; level?: string; message?: string }> {
        return this.#invoke(
            "extensionCommand",
            [session, commandId, args, requestId],
            () => ({
                taskId: this.#nextTaskId++,
                type: "toast",
                message: "ok",
            }),
            signal,
        );
    }

    files(
        session: number,
        since?: string,
        signal?: AbortSignal,
    ): Promise<{ files?: string[]; truncated?: boolean; version: string; same?: boolean }> {
        return this.#invoke(
            "files",
            [session, since],
            () => ({
                files: [],
                version: "v1",
            }),
            signal,
        );
    }

    compact(session: number, instructions?: string, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("compact", [session, instructions], () => ({ ok: true }), signal);
    }

    reset(session: number, note?: string, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("reset", [session, note], () => ({ ok: true }), signal);
    }

    setPlan(session: number, on: boolean, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("setPlan", [session, on], () => ({ ok: true }), signal);
    }

    setInstructions(session: number, text: string, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("setInstructions", [session, text], () => ({ ok: true }), signal);
    }

    setGoal(session: number, command: string, signal?: AbortSignal): Promise<unknown> {
        return this.#invoke("setGoal", [session, command], () => ({ ok: true }), signal);
    }

    loadEarlier(
        session: number,
        before: number,
        rows = 80,
        signal?: AbortSignal,
    ): Promise<unknown[]> {
        return this.#invoke("loadEarlier", [session, before, rows], () => [], signal);
    }

    backgroundTasks(session: number, signal?: AbortSignal): Promise<{ tasks: BackgroundTask[] }> {
        return this.#invoke("backgroundTasks", [session], () => ({ tasks: [] }), signal);
    }

    backgroundOutput(
        session: number,
        taskId: string,
        chars = 3000,
        signal?: AbortSignal,
    ): Promise<{ text: string; from: number; to: number; skipped?: boolean }> {
        return this.#invoke(
            "backgroundOutput",
            [session, taskId, chars],
            () => ({
                text: "",
                from: 0,
                to: 0,
            }),
            signal,
        );
    }

    stopBackgroundTask(
        session: number,
        taskId: string | number,
        signal?: AbortSignal,
    ): Promise<{ ok: boolean }> {
        return this.#invoke("stopBackgroundTask", [session, taskId], () => ({ ok: true }), signal);
    }

    setTyping(session: number, where: "pi" | null, signal?: AbortSignal): Promise<{ ok: boolean }> {
        return this.#invoke("setTyping", [session, where], () => ({ ok: true }), signal);
    }

    uploadFile(
        session: number,
        name: string,
        bytes: Uint8Array,
        mime = "application/octet-stream",
        signal?: AbortSignal,
    ): Promise<UploadedAttachment> {
        return this.#invoke(
            "uploadFile",
            [session, name, bytes, mime, signal],
            () => ({
                id: `att-${name}`,
                name,
                mime,
                size: bytes.byteLength,
                path: `/uploads/${name}`,
            }),
            signal,
        );
    }
}

export interface ScreenHarnessOptions {
    cols?: number;
    rows?: number;
    kittyProtocol?: boolean;
    base?: string;
    mouse?: boolean;
    clockStartMs?: number;
    localCwd?: string;
    clipboardPolicy?: ClipboardPolicy;
    nativeClipboard?: NativeClipboardLike;
    useRealClipboard?: boolean;
    keyOverrides?: KeyOverrides;
    herdr?: HerdrReporter;
    resumeArgv?: (session: number | undefined) => string[];
    colorScheme?: TerminalColorScheme;
    activeTheme?: TuiTheme;
}

export interface RenderedFrame {
    rawLines: string[];
    plainLines: string[];
    text: string;
}

export interface ScreenHarness {
    readonly terminal: FakeTerminal;
    readonly clock: FakeClock;
    readonly client: FakePocketClient;
    readonly live: Live;
    readonly screen: Screen;
    readonly statusWrites: string[];
    readonly resumeWrites: string[];
    readonly titleWrites: string[];
    readonly openedUrls: string[];
    readonly copiedTexts: string[];
    readonly resumeCommands: (number | undefined)[];
    quitCount: number;
    start(session?: number): void;
    emitHello(overrides?: {
        user?: { id: string; name: string; role: string };
        users?: { id: string; name: string; role: string }[];
        models?: ModelSummary[];
        server?: ServerInfo;
        folderFavorites?: string[];
    }): void;
    emitSessions(sessions: SessionSummary[]): void;
    emitView(view: ViewEvent): void;
    feed(data: string): void;
    type(text: string): void;
    flush(): Promise<RenderedFrame>;
    /**
     * Wait, in real time, until the fake client has `count` calls of `method`. Work that reads a real file first
     * (an attachment) reaches the client after a number of turns that differs by machine: a fixed number of
     * flushes is too few on a slow one.
     */
    untilCalled(method: string, count?: number, timeoutMs?: number): Promise<void>;
    frame(): RenderedFrame;
    stop(): void;
}

/** Build a complete `Screen` test harness wired identically to production. */
export function createScreenHarness(options: ScreenHarnessOptions = {}): ScreenHarness {
    const terminal = new FakeTerminal(
        options.cols ?? 80,
        options.rows ?? 24,
        options.kittyProtocol ?? true,
    );
    const clock = new FakeClock(options.clockStartMs ?? 1_700_000_000_000);
    const client = new FakePocketClient(options.base ?? "https://pocket.example");
    const live = new Live(client, clock);
    const statusWrites: string[] = [];
    const resumeWrites: string[] = [];
    const titleWrites: string[] = [];
    const openedUrls: string[] = [];
    const copiedTexts: string[] = [];
    const resumeCommands: (number | undefined)[] = [];

    const status = new StatusOutput((seq) => statusWrites.push(seq), true);
    const resume = new ResumeOutput(
        (seq) => resumeWrites.push(seq),
        "0123456789abcdef0123456789abcdef",
    );
    const title = new TitleOutput((seq) => titleWrites.push(seq));

    const harness: ScreenHarness = {
        terminal,
        clock,
        client,
        live,
        screen: undefined as unknown as Screen,
        statusWrites,
        resumeWrites,
        titleWrites,
        openedUrls,
        copiedTexts,
        resumeCommands,
        quitCount: 0,
        start(session?: number) {
            harness.screen.start(session);
            harness.screen.tui.renderNow(true);
        },
        emitHello(overrides = {}) {
            const user = overrides.user ?? { id: "u1", name: "Owner", role: "owner" };

            client.emit({
                event: "hello",
                data: {
                    user,
                    users: overrides.users ?? [user],
                    models: overrides.models ?? [],
                    server: {
                        home: "/home/owner",
                        defaultCwd: "/home/owner/dev",
                        now: clock.now(),
                        ...overrides.server,
                    },
                    folderFavorites: overrides.folderFavorites ?? [],
                },
            });
        },
        emitSessions(sessions) {
            client.emit({ event: "sessions", data: sessions });
        },
        emitView(view) {
            client.emit({ event: "view", data: view });
        },
        feed(data: string) {
            terminal.feed(data);
        },
        type(text: string) {
            for (const ch of text) {
                terminal.feed(ch);
            }
        },
        async untilCalled(method: string, count = 1, timeoutMs = 5000): Promise<void> {
            const deadline = Date.now() + timeoutMs;
            const seen = (): number => client.calls.filter((c) => c.method === method).length;

            while (seen() < count) {
                if (Date.now() > deadline) {
                    throw new Error(
                        `Timed out waiting for ${count} call(s) of ${method}; saw ${seen()}`,
                    );
                }

                await new Promise<void>((r) => setTimeout(r, 5));
            }

            await harness.flush();
        },
        async flush(): Promise<RenderedFrame> {
            await new Promise<void>((r) => setImmediate(r));
            await new Promise<void>((r) => setImmediate(r));
            harness.screen.tui.renderNow(true);

            return harness.frame();
        },
        frame(): RenderedFrame {
            const rawLines = harness.screen.tui.getScreenLines();
            const plainLines = rawLines.map(stripAnsi);

            return { rawLines, plainLines, text: plainLines.join("\n") };
        },
        stop() {
            harness.screen.stop();
        },
    };

    const useRealClipboard =
        options.useRealClipboard === true ||
        options.clipboardPolicy !== undefined ||
        options.nativeClipboard !== undefined;

    const screen = new Screen({
        live,
        status,
        resume,
        title,
        ...(options.herdr === undefined ? {} : { herdr: options.herdr }),
        ...(options.mouse === undefined ? {} : { mouse: options.mouse }),
        terminal,
        clock,
        openUrl: (url) => openedUrls.push(url),
        ...(useRealClipboard
            ? {
                  ...(options.clipboardPolicy === undefined
                      ? {}
                      : { clipboardPolicy: options.clipboardPolicy }),
                  ...(options.nativeClipboard === undefined
                      ? {}
                      : { nativeClipboard: options.nativeClipboard }),
              }
            : {
                  clipboardPolicy: "both",
                  copyToClipboard: (text) => {
                      copiedTexts.push(text);
                  },
              }),
        ...(options.keyOverrides === undefined ? {} : { keyOverrides: options.keyOverrides }),
        ...(options.localCwd === undefined ? {} : { localCwd: options.localCwd }),
        ...(options.colorScheme === undefined ? {} : { colorScheme: options.colorScheme }),
        ...(options.activeTheme === undefined ? {} : { activeTheme: options.activeTheme }),
        resumeCommand: (session) => {
            resumeCommands.push(session);

            return {
                argv:
                    options.resumeArgv !== undefined
                        ? options.resumeArgv(session)
                        : [
                              "pocket-tui",
                              "--url",
                              client.base,
                              ...(session === undefined ? [] : ["--session", String(session)]),
                          ],
                cwd: "/home/owner",
            };
        },
        quit: () => {
            harness.quitCount++;
        },
    });

    (harness as { screen: Screen }).screen = screen;

    return harness;
}

/** Helper to construct a minimal valid `ViewEvent` for end-to-end tests. */
export function makeViewEvent(
    id: number,
    overrides: Partial<ViewEvent> & {
        title?: string;
        cwd?: string;
        busy?: boolean;
    } = {},
): ViewEvent {
    const title = overrides.title ?? `Session ${id}`;
    const cwd = overrides.cwd ?? "/home/owner/dev";
    const busy = overrides.busy ?? false;

    const isFull = overrides.full ?? true;

    return {
        full: isFull,
        conversation: overrides.conversation ?? {
            id,
            title,
            cwd,
        },
        entries: overrides.entries ?? [],
        ...("order" in overrides
            ? overrides.order === undefined
                ? {}
                : { order: overrides.order }
            : isFull
              ? { order: [] }
              : {}),
        ...(overrides.orderFrom === undefined ? {} : { orderFrom: overrides.orderFrom }),
        live: overrides.live ?? { busy },
        inbox: overrides.inbox ?? [],
        held: overrides.held ?? [],
        approvals: overrides.approvals ?? [],
        plan: overrides.plan ?? { on: false },
        viewers: overrides.viewers ?? ["Owner"],
        ...(overrides.agent === undefined ? {} : { agent: overrides.agent }),
        ...(overrides.stats === undefined ? {} : { stats: overrides.stats }),
        ...(overrides.subagents === undefined ? {} : { subagents: overrides.subagents }),
    };
}
