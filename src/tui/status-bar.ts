/**
 * Status strip (session telemetry: spinner/run state, model, thinking, context %, cost, people, queued) and compact
 * context-aware key footer (reads from `keys.ts`).
 */
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { fitSegments, formatCost, Line, shortModelName, spinnerFrame, spread } from "./format.ts";
import { effectiveActionHint, footerHints, type KeyContext, type KeyOverrides } from "./keys.ts";
import type { LiveState } from "./live.ts";
import { safeHyperlink, sanitizeLine } from "./sanitize.ts";
import { sessionLink } from "./state.ts";
import { theme, type TuiTheme } from "./theme.ts";

export interface StatusStripOptions {
    tick: number;
    backgroundCount?: number;
    shellCount?: number;
    subagentCount?: number;
    otherWaitingCount?: number;
    cardFocused?: boolean;
    replacedWaitNotice?: string;
    sessionsKey?: string;
    typingText?: string;
    peopleCount?: number;
    scrolledUp?: boolean;
    activeTheme?: TuiTheme;
}

/** Build the one-line session status strip for `width` columns (pure, unit-testable). */
export function formatStatusStrip(
    state: Pick<LiveState, "connection" | "signIn" | "error" | "missing" | "view">,
    width: number,
    options: StatusStripOptions,
): string {
    const t = options.activeTheme ?? theme;
    const view = state.view;

    if (view === undefined) {
        if (state.signIn) {
            return ` ${t.danger("✗ sign in again: pocket-tui login (press r to retry)")}`;
        }

        if (state.connection === "closed") {
            const err = state.error ? ` · ${sanitizeLine(state.error)}` : "";

            return ` ${t.danger(`● offline${err}`)}`;
        }

        if (state.missing !== undefined) {
            return ` ${t.muted("● session unavailable")}`;
        }

        return ` ${t.warning(`${spinnerFrame(options.tick)} ${state.connection === "open" ? "loading…" : "connecting…"}`)}`;
    }

    const segments: string[] = [];

    // 1. Run state / calm waiting banner (highest priority, never covers header or transcript).
    const waiting = view.approvals[0];

    if (state.signIn) {
        segments.push(t.danger("✗ sign in again (r retry)"));
    } else if (state.connection === "closed") {
        segments.push(t.danger("● reconnecting…"));
    } else if (waiting !== undefined) {
        if (options.replacedWaitNotice !== undefined && options.replacedWaitNotice !== "") {
            segments.push(
                t.warning(`! ${sanitizeLine(options.replacedWaitNotice)}`) +
                    (options.cardFocused === true ? "" : ` ${t.bold("· Tab")}`),
            );
        } else {
            const count = view.approvals.length;
            const allQuestions = view.approvals.every((each) => each.form !== undefined);
            const allApprovals = view.approvals.every((each) => each.form === undefined);
            const noun = allQuestions
                ? count === 1
                    ? "question"
                    : "questions"
                : allApprovals
                  ? count === 1
                      ? "approval"
                      : "approvals"
                  : "waiting";
            const label = noun === "waiting" ? `${count} waiting` : `${count} ${noun} waiting`;
            const nextAction = options.cardFocused === true ? "" : ` ${t.bold("· Tab")}`;

            segments.push(
                (waiting.form === undefined ? t.warning(`! ${label}`) : t.magenta(`? ${label}`)) +
                    nextAction,
            );
        }
    } else if (view.live.limit !== undefined) {
        segments.push(t.warning(`◐ ${sanitizeLine(view.live.limit.provider)} limit`));
    } else if (view.live.generation?.retry !== undefined) {
        segments.push(t.danger(`${spinnerFrame(options.tick)} retrying`));
    } else if (view.live.busy) {
        const running = (view.live.tools ?? []).find((slot) => slot.status !== "done");
        const verb = running === undefined ? "working" : sanitizeLine(running.name);

        segments.push(t.accent(`${spinnerFrame(options.tick)} ${verb}`));
    } else {
        segments.push(t.success("● ready"));
    }

    if ((options.otherWaitingCount ?? 0) > 0) {
        const n = options.otherWaitingCount!;
        const key = options.sessionsKey ?? "Ctrl+O";
        const otherText =
            width < 58
                ? `${n} other wait · ${key}`
                : `${n} other session${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} · ${key}`;

        segments.push(t.warning(otherText));
    }

    if (options.scrolledUp === true) {
        segments.push(t.accent("↓ Latest · Ctrl+End"));
    }

    if ((options.shellCount ?? 0) > 0) {
        segments.push(t.warning(`⚙ ${options.shellCount} shell`));
    }

    if (view.plan.on) {
        segments.push(t.magenta("plan"));
    }

    // 2. Model & thinking level.
    const modelRaw = view.agent?.modelName ?? view.agent?.model?.modelId;

    if (modelRaw !== undefined) {
        const thinking =
            view.agent?.reasoning === true &&
            view.agent.thinkingLevel !== "" &&
            view.agent.thinkingLevel !== "off"
                ? ` ${t.magenta(sanitizeLine(view.agent.thinkingLevel))}`
                : "";

        segments.push(`${t.muted(shortModelName(sanitizeLine(modelRaw)))}${thinking}`);
    }

    // 3. Context %.
    const windowSize = view.agent?.contextWindow;
    const usedTokens = view.stats?.contextTokens;

    if (windowSize !== undefined && windowSize > 0 && usedTokens !== undefined) {
        const pct = Math.min(100, Math.round((usedTokens / windowSize) * 100));
        const label = `ctx ${pct}%`;
        const styled = pct >= 90 ? t.danger(label) : pct >= 75 ? t.warning(label) : t.muted(label);

        segments.push(styled);
    }

    // 4. Cost.
    if (view.stats?.cost !== undefined && view.stats.cost > 0) {
        segments.push(t.muted(formatCost(view.stats.cost)));
    }

    // 5. Queued / held messages.
    const queuedCount = view.inbox.length + view.held.length;

    if (queuedCount > 0) {
        segments.push(t.accent(`${queuedCount} queued`));
    }

    // 6. Subagents & background tasks.
    if ((options.subagentCount ?? 0) > 0) {
        segments.push(t.magenta(`${options.subagentCount} sub`));
    }

    if ((options.backgroundCount ?? 0) > 0) {
        segments.push(t.cyan(`${options.backgroundCount} bg`));
    }

    // 7. People here / typing.
    const peopleCount = options.peopleCount ?? view.viewers.length;

    if (options.typingText !== undefined && options.typingText !== "") {
        segments.push(t.muted(sanitizeLine(options.typingText)));
    } else if (peopleCount > 1) {
        segments.push(t.muted(`${peopleCount} here`));
    }

    const inner = Math.max(8, width - 2);

    return ` ${fitSegments(segments, t.faint(" · "), inner)}`;
}

/** One-line session status strip above the composer. */
export class StatusStrip implements Component {
    readonly #line = new Line();

    update(state: LiveState, options: StatusStripOptions): void {
        this.#line.draw = (width) => formatStatusStrip(state, width, options);
    }

    render(width: number): readonly string[] {
        return this.#line.render(width);
    }

    invalidate(): void {
        this.#line.invalidate();
    }
}

export type PickerFooterState = "populated" | "empty" | "no-match";

export interface StartFooterInfo {
    totalActive: number;
    shownCount: number;
}

/** Build the compact context-aware key footer for `width` columns (pure, unit-testable). */
export function formatFooter(
    context: Exclude<KeyContext, "global">,
    options: {
        busy?: boolean;
        connectionState?: "open" | "connecting" | "closed" | "signIn";
        webUrl?: string;
        width: number;
        activeTheme?: TuiTheme;
        keyOverrides?: KeyOverrides;
        cardRights?: { canAllow: boolean; canDecline: boolean };
        pickerState?: PickerFooterState;
        startInfo?: StartFooterInfo;
    },
): string {
    const t = options.activeTheme ?? theme;
    const cleanWebUrl = options.webUrl === undefined ? "" : sanitizeLine(options.webUrl);
    const webLink =
        cleanWebUrl === "" ? "" : t.muted(`web: ${safeHyperlink(cleanWebUrl, cleanWebUrl)}`);
    const showLink = webLink !== "" && options.width >= visibleWidth(webLink) + 46;
    const isHome = context === "picker" || context === "start";
    const leftPad = isHome ? "  " : " ";
    const margin = leftPad.length + 1;
    const hintBudget = Math.max(
        10,
        options.width - margin - (showLink ? visibleWidth(webLink) + 2 : 0),
    );
    const conn = options.connectionState ?? "open";
    const sep = t.faint(" · ");

    if (context === "start") {
        const total = options.startInfo?.totalActive ?? 0;
        const shown = options.startInfo?.shownCount ?? 0;

        if (total === 0 || shown === 0) {
            const segments = [
                `${t.bold("n / Ctrl+N")} new`,
                `${t.bold("m")} menu`,
                `${t.bold("?")} help`,
            ];

            return `${leftPad}${fitSegments(segments, sep, hintBudget)}`;
        }

        const range = shown <= 1 ? "1" : `1-${Math.min(9, shown)}`;
        const fullSegments = [
            `${t.bold(range)} open`,
            `${t.bold("s")} all sessions (${total})`,
            `${t.bold("n")} new`,
            `${t.bold("?")} help`,
        ];

        if (visibleWidth(fullSegments.join(sep)) <= hintBudget) {
            return `${leftPad}${fullSegments.join(sep)}`;
        }

        const compactSegments = [
            `${t.bold(range)} open`,
            `${t.bold("s")} all (${total})`,
            `${t.bold("n")} new`,
            `${t.bold("?")} help`,
        ];

        if (visibleWidth(compactSegments.join(sep)) <= hintBudget) {
            return `${leftPad}${compactSegments.join(sep)}`;
        }

        const tightSegments = [
            t.bold(range),
            `${t.bold("s")} all (${total})`,
            `${t.bold("n")} new`,
            `${t.bold("?")} help`,
        ];

        return `${leftPad}${fitSegments(tightSegments, sep, hintBudget)}`;
    }

    if (
        context === "picker" &&
        options.pickerState !== undefined &&
        options.pickerState !== "populated"
    ) {
        const newHint =
            hintBudget >= 50 || options.pickerState === "empty"
                ? `${t.bold("n / Ctrl+N")} new`
                : `${t.bold("n")} new`;
        const segments =
            options.pickerState === "no-match"
                ? [
                      hintBudget >= 52 ? `${t.bold("Esc")} clear filter` : `${t.bold("Esc")} clear`,
                      newHint,
                      `${t.bold("m")} menu`,
                      `${t.bold("?")} help`,
                  ]
                : [newHint, `${t.bold("m")} menu`, `${t.bold("?")} help`];
        const hints = fitSegments(segments, sep, hintBudget);

        return `${leftPad}${hints}`;
    }

    if (!isHome && conn !== "open") {
        const sessionsKey = effectiveActionHint("sessions", options.keyOverrides) ?? "Ctrl+O";
        const hints = fitSegments(
            [
                conn === "signIn" ? `${t.bold("r")} retry sign-in` : `${t.bold("r")} reconnect`,
                `${t.bold(sessionsKey)} sessions`,
                `${t.bold("?")} help`,
            ],
            sep,
            hintBudget,
        );

        return showLink
            ? spread(`${leftPad}${hints}`, `${webLink} `, options.width)
            : `${leftPad}${hints}`;
    }

    // Finding 35: use default terminal foreground for critical footer key/label text so contrast holds on dark & light.
    const hints = footerHints(context, {
        busy: options.busy === true,
        maxWidth: hintBudget,
        styleKey: (key) => t.bold(key),
        styleLabel: (label) => label,
        sep,
        ...(options.keyOverrides === undefined ? {} : { overrides: options.keyOverrides }),
        ...(options.cardRights === undefined ? {} : { cardRights: options.cardRights }),
    });

    return showLink
        ? spread(`${leftPad}${hints}`, `${webLink} `, options.width)
        : `${leftPad}${hints}`;
}

/** Bottom footer bar displaying the 3–5 most useful keys for the current focus context. */
export class StatusBar implements Component {
    readonly #line = new Line();

    update(
        context: Exclude<KeyContext, "global">,
        state: LiveState,
        base: string,
        options: {
            keyOverrides?: KeyOverrides;
            cardRights?: { canAllow: boolean; canDecline: boolean };
            pickerState?: PickerFooterState;
            startInfo?: StartFooterInfo;
        } = {},
    ): void {
        const connectionState = state.signIn ? "signIn" : state.connection;
        const busy = connectionState === "open" && state.view?.live.busy === true;
        const webUrl =
            context !== "picker" && context !== "start" && state.session !== undefined
                ? sessionLink(base, state.session)
                : undefined;

        this.#line.draw = (width) =>
            formatFooter(context, {
                busy,
                connectionState,
                ...(webUrl === undefined ? {} : { webUrl }),
                width,
                ...(options.keyOverrides === undefined
                    ? {}
                    : { keyOverrides: options.keyOverrides }),
                ...(options.cardRights === undefined ? {} : { cardRights: options.cardRights }),
                ...(options.pickerState === undefined ? {} : { pickerState: options.pickerState }),
                ...(options.startInfo === undefined ? {} : { startInfo: options.startInfo }),
            });
    }

    render(width: number): readonly string[] {
        return this.#line.render(width);
    }

    invalidate(): void {
        this.#line.invalidate();
    }
}
