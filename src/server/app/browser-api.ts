/**
 * `host.browserForCall`: a session's page for one tool call, with what Pi's own browser tool does. The page itself, with
 * its connection and its frames, stays in core, and what a module holds works only until its call ends.
 */
import type { Context } from "@earendil-works/chord/context";
import { awaitWithContext } from "@earendil-works/chord/context";
import type { BrowserCallPage, BrowserTarget, ToolCallRef } from "pi-pocket";
import type { PocketApp } from "../app.ts";
import type { Target } from "../browser/page.ts";
import { normalizeUrl, REMOTE_FILES } from "../browser/urls.ts";
import { viewportFrom } from "../browser/viewport.ts";
import { HttpError } from "../errors.ts";
import { pageSnapshot } from "../extension-points.ts";
import { runningCall } from "./tool-call.ts";

/** A target with only the parts that are given, as the page takes it. */
function targetOf(given: BrowserTarget): Target {
    const { ref, selector, label, x, y } = given ?? {};

    return {
        ...(typeof ref === "string" ? { ref } : {}),
        ...(typeof selector === "string" ? { selector } : {}),
        ...(typeof label === "string" ? { label } : {}),
        ...(typeof x === "number" && typeof y === "number" ? { x, y } : {}),
    };
}

export async function browserForCall(
    app: PocketApp,
    given: ToolCallRef,
    options: { restore?: boolean },
    context: Context,
): Promise<BrowserCallPage> {
    const { conversationId } = await runningCall(app, given);
    const signal = context.abortSignal;

    const current = () => {
        signal?.throwIfAborted();

        if (!app.browserOn()) {
            throw new HttpError(404, "The browser is off. The owner turns it on in Extensions.");
        }

        if (app.isIsolatedConversation(conversationId)) {
            throw new HttpError(403, "The host browser is not available in an isolated sandbox.");
        }
    };

    current();
    const page = await awaitWithContext(
        app.browsers.open(Number(conversationId), { restore: options?.restore !== false }),
        context,
    );
    const stops = signal === undefined ? {} : { signal };

    /** One action: only while the call runs, and no longer waited for once it is stopped. */
    const act = async <T>(run: () => Promise<T>): Promise<T> => {
        current();
        await runningCall(app, given);
        current();

        return await awaitWithContext(run(), context);
    };

    return Object.freeze({
        get url() {
            return page.url;
        },
        get title() {
            return page.title;
        },
        get viewport() {
            return Object.freeze({ ...page.viewport });
        },
        navigate: (address: string, how: { timeoutMs?: number } = {}) =>
            act(async () => {
                const cwd = app.cwdOf(conversationId);
                const url = normalizeUrl(String(address), { trusted: true, cwd });

                if (url === undefined) {
                    throw new Error(
                        `"${address}" is not an address the browser opens: give an http(s) URL, host:port, or a file path.`,
                    );
                }

                // A session on another machine: its files are not this machine's.
                if (url.startsWith("file:") && app.workspaceScheme(cwd) !== undefined) {
                    throw new Error(REMOTE_FILES);
                }

                const result = await page.navigate(url, {
                    timeoutMs: how.timeoutMs ?? 30_000,
                    ...stops,
                });

                return { url, ...result };
            }),
        go: (by: -1 | 1) => act(() => page.go(by === -1 ? -1 : 1, stops)),
        reload: () => act(() => page.reload(stops)),
        setViewport: (size: string) =>
            act(async () => {
                const viewport = viewportFrom(size);

                if (viewport === undefined) {
                    throw new Error("viewport needs mobile, tablet, desktop, or WIDTHxHEIGHT.");
                }

                await page.setViewport(viewport);

                return { ...viewport };
            }),
        snapshot: () => act(() => pageSnapshot(page)),
        screenshot: (how: { fullPage?: boolean } = {}) =>
            act(() => page.screenshot({ fullPage: how.fullPage === true })),
        click: (target: BrowserTarget) => act(() => page.click(targetOf(target), stops)),
        hover: (target: BrowserTarget) => act(() => page.hover(targetOf(target))),
        type: (
            target: BrowserTarget | undefined,
            text: string,
            how: { append?: boolean; submit?: boolean } = {},
        ) =>
            act(() =>
                page.type(target === undefined ? undefined : targetOf(target), String(text), {
                    ...(how.append === undefined ? {} : { append: how.append }),
                    ...(how.submit === undefined ? {} : { submit: how.submit }),
                    ...stops,
                }),
            ),
        press: (key: string) => act(() => page.press(String(key), stops)),
        select: (target: BrowserTarget, value: string) =>
            act(() => page.select(targetOf(target), String(value))),
        scroll: (target?: BrowserTarget, dy?: number) =>
            act(() => page.scroll(target === undefined ? undefined : targetOf(target), dy)),
        waitFor: (what: { text?: string; selector?: string; timeoutMs?: number }) =>
            act(() =>
                page.waitFor({
                    ...(what.text === undefined ? {} : { text: what.text }),
                    ...(what.selector === undefined ? {} : { selector: what.selector }),
                    ...(what.timeoutMs === undefined
                        ? {}
                        : { timeoutMs: what.timeoutMs, ms: what.timeoutMs }),
                    ...stops,
                }),
            ),
        evaluate: (script: string, how: { timeoutMs?: number } = {}) =>
            act(() => page.evaluate(String(script), { timeoutMs: how.timeoutMs ?? 30_000 })),
        console: (after?: number) => {
            current();

            return page.logs(after).map((entry) => Object.freeze({ ...entry }));
        },
        get consoleSeq() {
            return page.logSeq;
        },
        clearConsole: () => {
            current();
            page.clearLogs();
        },
    } satisfies BrowserCallPage);
}
