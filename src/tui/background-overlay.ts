/**
 * Background tasks overlay (`Alt+G` or `/bg`): lists the session's background tasks from `GET /api/c/:id/background`
 * inside the shared viewport-windowed `ScrollableList` (finding 22), lets the person inspect tail output (`Enter`),
 * stop a running task with named confirmation (`x`), or refresh (`r`).
 */
import {
    type Component,
    type Focusable,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { BackgroundTask, PocketTransport } from "./client.ts";
import { formatDuration, spread, truncate } from "./format.ts";
import { ScrollableList } from "./list-view.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { Scope } from "./scope.ts";
import { theme } from "./theme.ts";

export class BackgroundOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #client: PocketTransport;
    readonly #session: number;
    readonly #scope: Scope;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #onFlash: (msg: string) => void;
    readonly #maxHeight: () => number;
    readonly #list = new ScrollableList<BackgroundTask>();
    #outputScope: Scope | undefined;
    #tasks: BackgroundTask[] = [];
    #loading = true;
    #error: string | undefined;
    #expandedId: string | undefined;
    #outputText = "";
    #confirmStop: BackgroundTask | undefined;

    constructor(options: {
        client: PocketTransport;
        session: number;
        scope?: Scope;
        onClose: () => void;
        onRender: () => void;
        onFlash: (msg: string) => void;
        maxHeight?: () => number;
    }) {
        this.#client = options.client;
        this.#session = options.session;
        this.#scope = options.scope ?? new Scope();
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#onFlash = options.onFlash;
        this.#maxHeight = options.maxHeight ?? (() => 16);
        void this.#refresh();
    }

    async #refresh(): Promise<void> {
        const scope = this.#scope;

        this.#loading = true;
        this.#error = undefined;
        this.#onRender();

        const res = await scope.run(this.#client.backgroundTasks(this.#session, scope.signal));

        if (res === undefined) {
            return;
        }

        this.#loading = false;

        if (!res.ok) {
            this.#error = (res.error as Error).message;
            this.#onRender();

            return;
        }

        this.#tasks = res.value.tasks ?? [];
        this.#list.sync(this.#tasks, (task) => task.id);

        if (
            this.#confirmStop !== undefined &&
            !this.#tasks.some(
                (task) => task.id === this.#confirmStop!.id && task.status === "running",
            )
        ) {
            this.#confirmStop = undefined;
        }

        this.#onRender();
    }

    async #toggleOutput(task: BackgroundTask): Promise<void> {
        this.#outputScope?.close();

        if (this.#expandedId === task.id) {
            this.#expandedId = undefined;
            this.#outputText = "";
            this.#onRender();

            return;
        }

        const outputScope = this.#scope.child();

        this.#outputScope = outputScope;
        this.#expandedId = task.id;
        this.#outputText = "Loading output…";
        this.#onRender();

        const res = await outputScope.run(
            this.#client.backgroundOutput(this.#session, task.id, 3000, outputScope.signal),
        );

        if (res === undefined) {
            return;
        }

        if (res.ok) {
            this.#outputText =
                res.value.text.trim() === "" ? "(no output)" : res.value.text.trimEnd();
        } else {
            this.#outputText = `Error: ${(res.error as Error).message}`;
        }

        this.#onRender();
    }

    async #stopTask(task: BackgroundTask): Promise<void> {
        if (task.status !== "running") {
            return;
        }

        const scope = this.#scope;
        const label = sanitizeLine(task.command.replace(/\s+/g, " "));
        const res = await scope.run(
            this.#client.stopBackgroundTask(this.#session, task.taskId ?? task.id, scope.signal),
        );

        if (res === undefined) {
            return;
        }

        if (!res.ok) {
            this.#onFlash(`Cannot stop task: ${(res.error as Error).message}`);

            return;
        }

        this.#onFlash(`Stopped background task: ${label}`);
        await this.#refresh();
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);

        // Finding 22: confirm stopping a named background task before sending stop.
        if (this.#confirmStop !== undefined) {
            if (repeat) {
                return;
            }

            const pending = this.#confirmStop;

            if (data === "y" || data === "Y" || matchesKey(data, "enter")) {
                this.#confirmStop = undefined;
                this.#onRender();
                void this.#stopTask(pending);
            } else if (data === "n" || data === "N" || matchesKey(data, "escape")) {
                this.#confirmStop = undefined;
                this.#onRender();
            }

            return;
        }

        if (matchesKey(data, "escape") || data === "q") {
            if (!repeat) {
                this.#onClose();
            }

            return;
        }

        if (this.#list.handleNavigation(data, this.#tasks, (task) => task.id)) {
            this.#onRender();

            return;
        }

        if (repeat) {
            return;
        }

        if (data === "r") {
            void this.#refresh();
        } else if (matchesKey(data, "enter") || data === " " || data === "x") {
            const resolved = this.#list.resolvePresented(this.#tasks, (t) => t.id);

            if (resolved.status === "vanished") {
                this.#onFlash("Task list changed; press again to act on the highlighted task.");
                this.#onRender();

                return;
            }

            if (resolved.status === "empty") {
                return;
            }

            const task = resolved.item;

            if (matchesKey(data, "enter") || data === " ") {
                void this.#toggleOutput(task);
            } else if (data === "x" && task.status === "running") {
                this.#confirmStop = task;
                this.#onRender();
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);

        if (this.#loading && this.#tasks.length === 0) {
            return frameBox("Background tasks", [theme.muted("Loading…")], width, "Esc close");
        }

        if (this.#error !== undefined || this.#tasks.length === 0) {
            const msg =
                this.#error !== undefined
                    ? theme.danger(sanitizeLine(this.#error))
                    : theme.muted("No background tasks in this session.");

            return frameBox(
                "Background tasks",
                [msg],
                width,
                this.#error !== undefined ? "r retry · Esc close" : "r refresh · Esc close",
            );
        }

        if (this.#confirmStop !== undefined) {
            const name = sanitizeLine(this.#confirmStop.command.replace(/\s+/g, " "));
            const prompt = wrapTextWithAnsi(`Stop running task "${name}"?`, inner);

            return frameBox("Confirm stop task", prompt, width, ["y stop", "n / Esc cancel"]);
        }

        const now = Date.now();
        const view = this.#list.render(this.#tasks, {
            getId: (task) => task.id,
            maxLines: Math.max(3, this.#maxHeight()),
            renderItem: (task, here) => {
                const lines: string[] = [];
                const running = task.status === "running";
                const failed = task.status !== "running" && task.code !== 0 && task.code !== null;
                const mark = running
                    ? theme.warning("●")
                    : failed
                      ? theme.danger("✗")
                      : theme.success("✓");
                const dur =
                    inner >= 44 ? formatDuration((task.endedAt ?? now) - task.startedAt) : "";
                const state = running
                    ? theme.warning("running")
                    : task.code !== null && task.code !== 0
                      ? theme.danger(`exit ${task.code}`)
                      : theme.muted(sanitizeLine(task.outcome ?? task.status));
                const cmd = sanitizeLine(task.command.replace(/\s+/g, " "));
                const left = `${here ? theme.accent("›") : " "} ${mark} ${here ? theme.bold(cmd) : cmd}`;
                const right = `${state}${dur ? ` ${theme.faint(dur)}` : ""}`;

                lines.push(spread(left, right, inner));

                if (this.#expandedId === task.id) {
                    const wrapped = sanitizeMultiline(this.#outputText)
                        .split("\n")
                        .slice(-10)
                        .flatMap((line) => wrapTextWithAnsi(line, Math.max(10, inner - 6)));

                    for (const line of wrapped.slice(-8)) {
                        lines.push(truncate(`    ${theme.faint("│")} ${theme.muted(line)}`, inner));
                    }
                }

                return lines;
            },
        });

        const runningCount = this.#tasks.filter((task) => task.status === "running").length;
        const title =
            runningCount > 0 ? `Background tasks (${runningCount} running)` : "Background tasks";

        return frameBox(title, view.lines, width, [
            "Enter output",
            "x stop",
            "Esc close",
            "r refresh",
            ...(view.scrollInfo === "" ? [] : [view.scrollInfo]),
        ]);
    }
}
