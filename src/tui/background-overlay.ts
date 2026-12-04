/**
 * Background tasks overlay (`Alt+G` or `/bg`): lists the session's background tasks from `GET /api/c/:id/background`,
 * lets the person inspect a task's tail output (`Enter`), stop a running task (`x`), or refresh (`r`).
 */
import {
    type Component,
    type Focusable,
    matchesKey,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import type { BackgroundTask, PocketTransport } from "./client.ts";
import { formatDuration, spread, truncate } from "./format.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine, sanitizeMultiline } from "./sanitize.ts";
import { theme } from "./theme.ts";

export class BackgroundOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #client: PocketTransport;
    readonly #session: number;
    readonly #onClose: () => void;
    readonly #onRender: () => void;
    readonly #onFlash: (msg: string) => void;
    #tasks: BackgroundTask[] = [];
    #loading = true;
    #error: string | undefined;
    #cursor = 0;
    #expandedId: string | undefined;
    #outputText = "";

    constructor(options: {
        client: PocketTransport;
        session: number;
        onClose: () => void;
        onRender: () => void;
        onFlash: (msg: string) => void;
    }) {
        this.#client = options.client;
        this.#session = options.session;
        this.#onClose = options.onClose;
        this.#onRender = options.onRender;
        this.#onFlash = options.onFlash;
        void this.#refresh();
    }

    async #refresh(): Promise<void> {
        this.#loading = true;
        this.#error = undefined;
        this.#onRender();

        try {
            const res = await this.#client.backgroundTasks(this.#session);

            this.#tasks = res.tasks ?? [];
            this.#loading = false;
        } catch (error) {
            this.#loading = false;
            this.#error = (error as Error).message;
        }

        this.#onRender();
    }

    async #toggleOutput(task: BackgroundTask): Promise<void> {
        if (this.#expandedId === task.id) {
            this.#expandedId = undefined;
            this.#outputText = "";
            this.#onRender();

            return;
        }

        this.#expandedId = task.id;
        this.#outputText = "Loading output…";
        this.#onRender();

        try {
            const res = await this.#client.backgroundOutput(this.#session, task.id, 3000);

            if (this.#expandedId === task.id) {
                this.#outputText = res.text.trim() === "" ? "(no output)" : res.text.trimEnd();
            }
        } catch (error) {
            if (this.#expandedId === task.id) {
                this.#outputText = `Error: ${(error as Error).message}`;
            }
        }

        this.#onRender();
    }

    async #stopTask(task: BackgroundTask): Promise<void> {
        if (task.status !== "running") {
            return;
        }

        try {
            await this.#client.stopBackgroundTask(this.#session, task.taskId ?? task.id);
            this.#onFlash("Stopped background task.");
            await this.#refresh();
        } catch (error) {
            this.#onFlash(`Cannot stop task: ${(error as Error).message}`);
        }
    }

    handleInput(data: string): void {
        if (matchesKey(data, "escape") || data === "q") {
            this.#onClose();
        } else if (matchesKey(data, "up") || data === "k") {
            this.#cursor = Math.max(0, this.#cursor - 1);
            this.#onRender();
        } else if (matchesKey(data, "down") || data === "j") {
            this.#cursor = Math.min(Math.max(0, this.#tasks.length - 1), this.#cursor + 1);
            this.#onRender();
        } else if (data === "r") {
            void this.#refresh();
        } else if (matchesKey(data, "enter") || data === " ") {
            const task = this.#tasks[this.#cursor];

            if (task !== undefined) {
                void this.#toggleOutput(task);
            }
        } else if (data === "x") {
            const task = this.#tasks[this.#cursor];

            if (task !== undefined && task.status === "running") {
                void this.#stopTask(task);
            }
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(20, width - 4);

        if (this.#loading && this.#tasks.length === 0) {
            return frameBox("Background tasks", [theme.muted("Loading…")], width, "Esc close");
        }

        if (this.#error !== undefined) {
            return frameBox(
                "Background tasks",
                [theme.danger(sanitizeLine(this.#error))],
                width,
                "r retry · Esc close",
            );
        }

        if (this.#tasks.length === 0) {
            return frameBox(
                "Background tasks",
                [theme.muted("No background tasks in this session.")],
                width,
                "r refresh · Esc close",
            );
        }

        this.#cursor = Math.min(this.#cursor, this.#tasks.length - 1);
        const now = Date.now();
        const body: string[] = [];

        this.#tasks.slice(0, 12).forEach((task, idx) => {
            const here = idx === this.#cursor;
            const running = task.status === "running";
            const failed = task.status !== "running" && task.code !== 0 && task.code !== null;
            const mark = running
                ? theme.warning("●")
                : failed
                  ? theme.danger("✗")
                  : theme.success("✓");
            const dur = formatDuration((task.endedAt ?? now) - task.startedAt);
            const state = running
                ? theme.warning("running")
                : task.code !== null && task.code !== 0
                  ? theme.danger(`exit ${task.code}`)
                  : theme.muted(sanitizeLine(task.outcome ?? task.status));
            const cmd = sanitizeLine(task.command.replace(/\s+/g, " "));
            const left = `${here ? theme.accent("›") : " "} ${mark} ${here ? theme.bold(cmd) : cmd}`;
            const right = `${state}${dur ? ` ${theme.faint(dur)}` : ""}`;

            body.push(spread(left, right, inner));

            if (this.#expandedId === task.id) {
                const wrapped = sanitizeMultiline(this.#outputText)
                    .split("\n")
                    .slice(-10)
                    .flatMap((line) => wrapTextWithAnsi(line, Math.max(10, inner - 6)));

                for (const line of wrapped.slice(-8)) {
                    body.push(truncate(`    ${theme.faint("│")} ${theme.muted(line)}`, inner));
                }
            }
        });

        const runningCount = this.#tasks.filter((task) => task.status === "running").length;
        const title =
            runningCount > 0 ? `Background tasks (${runningCount} running)` : "Background tasks";

        return frameBox(title, body, width, ["Enter output", "x stop", "Esc close", "r refresh"]);
    }
}
