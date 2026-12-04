/**
 * Model and thinking-level picker overlay (`Ctrl+L` or `/model`): groups models by provider, toggles between scoped
 * (`enabledModels`) and all models (`Tab`), supports fuzzy search, and restricts thinking levels to the selected
 * model's supported levels.
 */
import {
    type Component,
    type Focusable,
    fuzzyFilter,
    Input,
    isKeyRelease,
    isKeyRepeat,
    matchesKey,
    visibleWidth,
} from "@earendil-works/pi-tui";
import { formatTokens, spread, truncate } from "./format.ts";
import type { ModelSummary } from "./live.ts";
import { frameBox } from "./overlays.ts";
import { sanitizeLine } from "./sanitize.ts";
import { theme } from "./theme.ts";

export interface ModelGroup {
    provider: string;
    models: ModelSummary[];
}

/** Filter and group models by provider, keeping scoped-only when `scopedOnly` is true and scoped models exist. */
export function groupModels(
    models: readonly ModelSummary[],
    query: string,
    scopedOnly: boolean,
): ModelGroup[] {
    const hasScoped = models.some((model) => model.scoped === true);
    const pool =
        scopedOnly && hasScoped ? models.filter((model) => model.scoped === true) : [...models];
    const trimmed = query.trim();
    const filtered =
        trimmed === ""
            ? pool
            : fuzzyFilter(pool, trimmed, (model) => `${model.provider}/${model.id} ${model.name}`);
    const byProvider = new Map<string, ModelSummary[]>();

    for (const model of filtered) {
        const list = byProvider.get(model.provider);

        if (list === undefined) {
            byProvider.set(model.provider, [model]);
        } else {
            list.push(model);
        }
    }

    return [...byProvider.entries()].map(([provider, list]) => ({ provider, models: list }));
}

type ModelRow =
    | { kind: "provider"; provider: string }
    | { kind: "model"; model: ModelSummary; modelIndex: number };

export class ModelPickerOverlay implements Component, Focusable {
    focused = false;
    readonly capturesViewportInput = true;
    readonly #models: readonly ModelSummary[];
    readonly #currentModel: { provider: string; modelId: string } | null;
    readonly #onSelect: (model: ModelSummary, thinkingLevel: string | undefined) => void;
    readonly #onCancel: () => void;
    readonly #onRender: () => void;
    readonly #maxHeight: () => number;
    readonly #input: Input;
    #scopedOnly: boolean;
    #thinkingLevel: string;
    #thinkingChanged = false;
    #cursor = 0;
    #top = 0;

    constructor(options: {
        models: readonly ModelSummary[];
        currentModel: { provider: string; modelId: string } | null;
        currentThinking: string;
        initialQuery?: string;
        onSelect: (model: ModelSummary, thinkingLevel: string | undefined) => void;
        onCancel: () => void;
        onRender: () => void;
        maxHeight?: () => number;
    }) {
        this.#models = options.models;
        this.#currentModel = options.currentModel;
        this.#thinkingLevel = options.currentThinking || "off";
        this.#onSelect = options.onSelect;
        this.#onCancel = options.onCancel;
        this.#onRender = options.onRender;
        this.#maxHeight = options.maxHeight ?? (() => 12);
        this.#scopedOnly = options.models.some((model) => model.scoped === true);
        this.#input = new Input({
            prompt: "Search: ",
            placeholder: "filter models…",
        });

        if (options.initialQuery !== undefined && options.initialQuery !== "") {
            this.#input.setValue(sanitizeLine(options.initialQuery));
            this.#scopedOnly = false;
        }

        this.#input.focused = true;
        this.#input.onEscape = () => this.#onCancel();
        this.#input.onSubmit = () => this.#confirm();

        // Highlight the current model initially when present.
        const flat = this.#flatModels();
        const currentIdx = flat.findIndex(
            (model) =>
                this.#currentModel !== null &&
                model.provider === this.#currentModel.provider &&
                model.id === this.#currentModel.modelId,
        );

        if (currentIdx >= 0) {
            this.#cursor = currentIdx;
        }
    }

    get #hasScoped(): boolean {
        return this.#models.some((model) => model.scoped === true);
    }

    #groups(): ModelGroup[] {
        return groupModels(this.#models, this.#input.getValue(), this.#scopedOnly);
    }

    #flatModels(): ModelSummary[] {
        return this.#groups().flatMap((group) => group.models);
    }

    #highlighted(): ModelSummary | undefined {
        const flat = this.#flatModels();

        return flat[Math.min(this.#cursor, Math.max(0, flat.length - 1))];
    }

    #effectiveThinking(model: ModelSummary | undefined): string {
        const levels = model?.levels ?? ["off"];

        if (levels.includes(this.#thinkingLevel)) {
            return this.#thinkingLevel;
        }

        return levels[0] ?? "off";
    }

    #cycleThinking(delta: number): void {
        const model = this.#highlighted();
        const levels = model?.levels ?? ["off"];

        if (levels.length <= 1) {
            return;
        }

        const current = this.#effectiveThinking(model);
        const idx = Math.max(0, levels.indexOf(current));

        this.#thinkingLevel = levels[(idx + delta + levels.length) % levels.length]!;
        this.#thinkingChanged = true;
        this.#onRender();
    }

    #confirm(): void {
        const model = this.#highlighted();

        if (model === undefined) {
            return;
        }

        // Finding 31: only send thinkingLevel when the person explicitly changed it so the server preserves
        // its remembered per-model thinking preference.
        this.#onSelect(model, this.#thinkingChanged ? this.#effectiveThinking(model) : undefined);
    }

    handleInput(data: string): void {
        if (isKeyRelease(data)) {
            return;
        }

        const repeat = isKeyRepeat(data);
        const flat = this.#flatModels();

        if (matchesKey(data, "escape")) {
            if (!repeat) {
                this.#onCancel();
            }
        } else if (matchesKey(data, "up")) {
            this.#cursor = Math.max(0, this.#cursor - 1);
            this.#onRender();
        } else if (matchesKey(data, "down")) {
            this.#cursor = Math.min(Math.max(0, flat.length - 1), this.#cursor + 1);
            this.#onRender();
        } else if (matchesKey(data, "pageUp")) {
            this.#cursor = Math.max(0, this.#cursor - 8);
            this.#onRender();
        } else if (matchesKey(data, "pageDown")) {
            this.#cursor = Math.min(Math.max(0, flat.length - 1), this.#cursor + 8);
            this.#onRender();
        } else if (matchesKey(data, "tab") && this.#hasScoped) {
            if (!repeat) {
                this.#scopedOnly = !this.#scopedOnly;
                this.#cursor = 0;
                this.#top = 0;
                this.#onRender();
            }
        } else if (matchesKey(data, "left") && this.#input.getValue() === "") {
            if (!repeat) {
                this.#cycleThinking(-1);
            }
        } else if (matchesKey(data, "right") && this.#input.getValue() === "") {
            if (!repeat) {
                this.#cycleThinking(1);
            }
        } else if (matchesKey(data, "ctrl+t")) {
            if (!repeat) {
                this.#cycleThinking(1);
            }
        } else if (matchesKey(data, "enter")) {
            if (!repeat) {
                this.#confirm();
            }
        } else {
            const before = this.#input.getValue();

            this.#input.handleInput(data);

            if (this.#input.getValue() !== before) {
                this.#cursor = 0;
                this.#top = 0;
            }

            this.#onRender();
        }
    }

    invalidate(): void {}

    render(width: number): readonly string[] {
        const inner = Math.max(22, width - 4);
        const groups = this.#groups();
        const rows: ModelRow[] = [];
        let modelIndex = 0;

        for (const group of groups) {
            rows.push({ kind: "provider", provider: group.provider });

            for (const model of group.models) {
                rows.push({ kind: "model", model, modelIndex: modelIndex++ });
            }
        }

        const totalModels = modelIndex;

        this.#cursor = Math.min(this.#cursor, Math.max(0, totalModels - 1));
        const cursorRow = rows.findIndex(
            (row) => row.kind === "model" && row.modelIndex === this.#cursor,
        );
        const maxRows = Math.max(4, Math.min(12, this.#maxHeight()));

        if (cursorRow >= 0) {
            const desiredTop =
                cursorRow > 0 && rows[cursorRow - 1]?.kind === "provider"
                    ? cursorRow - 1
                    : cursorRow;

            this.#top = Math.min(
                Math.max(this.#top, cursorRow - maxRows + 1),
                desiredTop,
                Math.max(0, rows.length - maxRows),
            );
            this.#top = Math.max(0, this.#top);
        }

        const scopeChip = this.#hasScoped
            ? this.#scopedOnly
                ? `${theme.accent(theme.bold("Scoped"))} ${theme.faint("/")} ${theme.muted("All")} ${theme.faint("(Tab)")}`
                : `${theme.muted("Scoped")} ${theme.faint("/")} ${theme.accent(theme.bold("All"))} ${theme.faint("(Tab)")}`
            : theme.muted(`${this.#models.length} models`);
        const ruleLen = Math.max(2, inner - visibleWidth(scopeChip) - 1);
        const body: string[] = [
            ...this.#input.render(inner),
            spread(theme.faint("─".repeat(ruleLen)), scopeChip, inner),
        ];

        if (totalModels === 0) {
            body.push(theme.muted("No matching models."));
        } else {
            for (const row of rows.slice(this.#top, this.#top + maxRows)) {
                if (row.kind === "provider") {
                    body.push(theme.cyan(theme.bold(sanitizeLine(row.provider))));
                    continue;
                }

                const { model, modelIndex: idx } = row;
                const here = idx === this.#cursor;
                const isCurrent =
                    this.#currentModel !== null &&
                    model.provider === this.#currentModel.provider &&
                    model.id === this.#currentModel.modelId;
                const check = isCurrent ? theme.success("✓") : " ";
                const warn = model.signIn ? ` ${theme.warning("(sign-in)")}` : "";
                const safeName = sanitizeLine(model.name);
                const label = here ? theme.accent(theme.bold(safeName)) : safeName;
                const left = `${here ? theme.accent("›") : " "} ${check} ${label}${warn}`;
                const right =
                    inner >= 44 && model.contextWindow > 0
                        ? theme.faint(formatTokens(model.contextWindow))
                        : "";

                body.push(spread(left, right, inner));
            }
        }

        // Thinking level picker for the highlighted model.
        const highlighted = this.#highlighted();
        const levels = highlighted?.levels ?? ["off"];
        const chosen = this.#effectiveThinking(highlighted);
        const levelChips = levels
            .map((level) =>
                level === chosen ? theme.magenta(theme.bold(`[${level}]`)) : theme.muted(level),
            )
            .join(" ");

        body.push(
            theme.faint("─".repeat(inner)),
            truncate(`${theme.muted("Thinking:")} ${levelChips}`, inner),
        );

        return frameBox("Model & thinking", body, width, [
            "Enter apply",
            "Ctrl+T thinking",
            ...(this.#hasScoped ? ["Tab scope"] : []),
            "Esc close",
        ]);
    }
}
