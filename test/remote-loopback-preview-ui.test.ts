// Unit and private Chromium E2E tests for the owner-approved SSH loopback port preview subview.
// Uses strictly disposable 127.0.0.1 servers, a real user-mode loopback sshd fixture, and private Chromium.
import {
    type App,
    cleanUp,
    newSession,
    openApp,
    owner,
    root,
    scriptedModel,
    until,
} from "./helpers.ts";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { Socket } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import htm from "htm";
import { h, type VNode } from "preact";
import { Browsers } from "../src/server/browser.ts";
import { findBrowser } from "../src/server/browser/discovery.ts";
import type { BrowserPage } from "../src/server/browser/page.ts";
import { VIEWPORTS } from "../src/server/browser/viewport.ts";
import { createHandler } from "../src/server/http.ts";
import { type SshdFixture, sshdSkipReason, startSshdOrSkip } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const MOBILE = { width: 390, height: 844, scale: 1, mobile: true };
const DESKTOP = VIEWPORTS.desktop;
const XSS_PAYLOAD =
    '<script>window.__previewXss = true;</script><img src=x onerror=alert(1)><a href="https://evil.example">click</a>';

const html = (
    htm as unknown as {
        bind: (
            fn: typeof h,
        ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
    }
).bind(h);

const loopbackPreviewModuleUrl = new URL(
    "../src/server/extensions/remote-machines/loopback-preview-view.js",
    import.meta.url,
).href;

interface LoopbackPreviewModule {
    readonly parsePortInput: (
        raw: unknown,
    ) => { ok: true; port: number } | { ok: false; error: string };
    readonly formatFixedPreviewRequest: (port: unknown) => string;
    readonly previewFailureHeading: (kind: unknown) => string;
    readonly LoopbackPreviewView: (props: Record<string, unknown>) => VNode;
}

interface TreeNode {
    readonly type: string;
    readonly props: Record<string, unknown>;
    readonly children: (TreeNode | string)[];
}

function normalizeNode(node: unknown): (TreeNode | string)[] {
    if (node === null || node === undefined || typeof node === "boolean") {
        return [];
    }

    if (Array.isArray(node)) {
        return node.flatMap((child) => normalizeNode(child));
    }

    if (typeof node === "string" || typeof node === "number") {
        return [String(node)];
    }

    const vnode = node as { type?: unknown; props?: Record<string, unknown> };

    if (typeof vnode.type !== "string") {
        return [];
    }

    const props = { ...(vnode.props ?? {}) };
    const rawChildren = props.children;

    delete props.children;

    return [
        {
            type: vnode.type,
            props,
            children: normalizeNode(rawChildren),
        },
    ];
}

function walkTree(nodes: readonly (TreeNode | string)[], visitor: (node: TreeNode) => void): void {
    for (const item of nodes) {
        if (typeof item === "string") {
            continue;
        }

        visitor(item);
        walkTree(item.children, visitor);
    }
}

function treeText(nodes: readonly (TreeNode | string)[]): string {
    let out = "";

    for (const item of nodes) {
        if (typeof item === "string") {
            out += item;
        } else {
            out += treeText(item.children);
        }
    }

    return out;
}

function findNodes(
    nodes: readonly (TreeNode | string)[],
    predicate: (node: TreeNode) => boolean,
): TreeNode[] {
    const matches: TreeNode[] = [];

    walkTree(nodes, (node) => {
        if (predicate(node)) {
            matches.push(node);
        }
    });

    return matches;
}

function assertInertTree(nodes: readonly (TreeNode | string)[], context: string): void {
    const forbiddenTags = findNodes(
        nodes,
        (node) => node.type === "a" || node.type === "iframe" || node.type === "script",
    );
    const forbiddenProps = findNodes(
        nodes,
        (node) => "href" in node.props || "dangerouslySetInnerHTML" in node.props,
    );

    assert.equal(
        forbiddenTags.length,
        0,
        `${context}: expected zero <a>/<iframe>/<script> nodes, found ${forbiddenTags.map((n) => n.type).join(",")}`,
    );
    assert.equal(
        forbiddenProps.length,
        0,
        `${context}: expected zero href/dangerouslySetInnerHTML props`,
    );
}

interface EffectSlot {
    deps: unknown[] | undefined;
    cleanup?: () => void;
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
    if (prev === undefined || next === undefined) {
        return true;
    }

    if (prev.length !== next.length) {
        return true;
    }

    for (let i = 0; i < prev.length; i += 1) {
        if (!Object.is(prev[i], next[i])) {
            return true;
        }
    }

    return false;
}

function mountView(
    Component: LoopbackPreviewModule["LoopbackPreviewView"],
    initialProps: Record<string, unknown>,
) {
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    const layoutEffects: EffectSlot[] = [];
    const effects: EffectSlot[] = [];

    let mounted = true;
    let rendering = false;
    let dirty = false;
    let updatesAfterUnmount = 0;
    let currentProps = { ...initialProps };
    let currentTree: (TreeNode | string)[] = [];

    let stateIdx = 0;
    let refIdx = 0;
    let layoutIdx = 0;
    let effectIdx = 0;
    let pendingLayout: {
        idx: number;
        fn: () => void | (() => void);
        deps: unknown[] | undefined;
    }[] = [];
    let pendingEffects: {
        idx: number;
        fn: () => void | (() => void);
        deps: unknown[] | undefined;
    }[] = [];

    const pocket = {
        html,
        user: { id: "owner-1", role: "owner" },
        useState(initial: unknown) {
            const idx = stateIdx;

            stateIdx += 1;

            if (idx >= states.length) {
                states.push(typeof initial === "function" ? (initial as () => unknown)() : initial);
            }

            const setState = (next: unknown) => {
                if (!mounted) {
                    updatesAfterUnmount += 1;

                    return;
                }

                const prev = states[idx];
                const resolved =
                    typeof next === "function" ? (next as (value: unknown) => unknown)(prev) : next;

                if (Object.is(prev, resolved)) {
                    return;
                }

                states[idx] = resolved;

                if (rendering) {
                    dirty = true;
                } else {
                    renderNow();
                }
            };

            return [states[idx], setState];
        },
        useRef(initial: unknown) {
            const idx = refIdx;

            refIdx += 1;

            if (idx >= refs.length) {
                refs.push({ current: initial });
            }

            return refs[idx];
        },
        useLayoutEffect(fn: () => void | (() => void), deps?: unknown[]) {
            const idx = layoutIdx;

            layoutIdx += 1;

            if (idx >= layoutEffects.length || depsChanged(layoutEffects[idx]?.deps, deps)) {
                pendingLayout.push({ idx, fn, deps });
            }
        },
        useEffect(fn: () => void | (() => void), deps?: unknown[]) {
            const idx = effectIdx;

            effectIdx += 1;

            if (idx >= effects.length || depsChanged(effects[idx]?.deps, deps)) {
                pendingEffects.push({ idx, fn, deps });
            }
        },
    };

    function flushList(
        slots: EffectSlot[],
        pending: { idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }[],
    ) {
        for (const item of pending) {
            const existing = slots[item.idx];

            if (existing?.cleanup !== undefined) {
                existing.cleanup();
            }

            const cleanup = item.fn();

            slots[item.idx] = {
                deps: item.deps,
                cleanup: typeof cleanup === "function" ? cleanup : undefined,
            };
        }
    }

    function renderNow() {
        if (!mounted) {
            return;
        }

        let passes = 0;

        do {
            passes += 1;

            if (passes > 15) {
                throw new Error("Exceeded maximum synchronous render passes in test harness");
            }

            dirty = false;
            rendering = true;
            stateIdx = 0;
            refIdx = 0;
            layoutIdx = 0;
            effectIdx = 0;
            pendingLayout = [];
            pendingEffects = [];

            const vnode = Component({ ...currentProps, pocket });

            currentTree = normalizeNode(vnode);
            flushList(layoutEffects, pendingLayout);
            flushList(effects, pendingEffects);
            rendering = false;
        } while (dirty && mounted);
    }

    renderNow();

    return {
        tree: () => currentTree,
        text: () => treeText(currentTree),
        rerender(nextProps: Record<string, unknown>) {
            currentProps = { ...currentProps, ...nextProps };
            renderNow();
        },
        unmount() {
            if (!mounted) {
                return;
            }

            mounted = false;

            for (const slot of layoutEffects) {
                slot.cleanup?.();
            }

            for (const slot of effects) {
                slot.cleanup?.();
            }
        },
        updatesAfterUnmount: () => updatesAfterUnmount,
    };
}

async function flushMicrotasks(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("LoopbackPreviewView unit tests", () => {
    test("unit: parsePortInput, formatFixedPreviewRequest, and previewFailureHeading", async () => {
        const { parsePortInput, formatFixedPreviewRequest, previewFailureHeading } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        for (const [raw, expected] of [
            [1, 1],
            ["1", 1],
            [80, 80],
            ["80", 80],
            [3000, 3000],
            ["  3000  ", 3000],
            [65535, 65535],
            ["65535", 65535],
        ] as const) {
            assert.deepEqual(
                parsePortInput(raw),
                { ok: true, port: expected },
                `expected valid port for ${JSON.stringify(raw)}`,
            );
        }

        for (const bad of [
            "",
            "   ",
            "0",
            "65536",
            "-1",
            "+80",
            "80/admin",
            "http://127.0.0.1:80/",
            "080",
            "3000.5",
            "30 00",
            "abc",
            null,
            undefined,
        ]) {
            const parsed = parsePortInput(bad);

            assert.equal(parsed.ok, false, `expected rejection for ${JSON.stringify(bad)}`);
            assert.ok(
                !parsed.ok && parsed.error.length > 0,
                `expected error text for ${JSON.stringify(bad)}`,
            );
        }

        assert.equal(formatFixedPreviewRequest(1), "GET http://127.0.0.1:1/");
        assert.equal(formatFixedPreviewRequest(3000), "GET http://127.0.0.1:3000/");
        assert.equal(formatFixedPreviewRequest(65535), "GET http://127.0.0.1:65535/");
        assert.equal(formatFixedPreviewRequest(0), "");
        assert.equal(formatFixedPreviewRequest(65536), "");
        assert.equal(formatFixedPreviewRequest(3000.5), "");
        assert.equal(formatFixedPreviewRequest("3000"), "");
        assert.equal(formatFixedPreviewRequest(null), "");

        assert.equal(previewFailureHeading("unavailable"), "Loopback preview unavailable");
        assert.equal(previewFailureHeading("redirect"), "Redirect not followed");
        assert.equal(previewFailureHeading("oversized"), "Response exceeded size limit");
        assert.equal(previewFailureHeading("compressed"), "Compressed content refused");
        assert.equal(previewFailureHeading("active"), "Active web content refused");
        assert.equal(previewFailureHeading("non-text"), "Non-text content refused");
        assert.equal(previewFailureHeading("unsupported"), "Unsupported content refused");
        assert.equal(previewFailureHeading("malformed"), "Malformed HTTP response");
        assert.equal(previewFailureHeading("timeout"), "Preview timed out");
        assert.equal(previewFailureHeading("network"), "Could not connect on loopback");
        assert.equal(previewFailureHeading("unknown-kind"), "Loopback preview failed");
        assert.equal(previewFailureHeading(undefined), "Loopback preview failed");
    });

    test("unit: zero requests on mount or typing, requires valid port + confirmation, renders inert plain text", async () => {
        const { LoopbackPreviewView } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        const calls: {
            id: string;
            port: number;
            confirmed: boolean;
            request: string;
            signal: AbortSignal;
        }[] = [];

        const api = {
            previewLoopbackPort: async (
                id: string,
                port: number,
                confirmed: boolean,
                request: string,
                signal: AbortSignal,
            ) => {
                calls.push({ id, port, confirmed, request, signal });

                return {
                    ok: true,
                    status: 200,
                    statusText: "OK",
                    request,
                    contentType: "text/plain; charset=utf-8",
                    bytes: XSS_PAYLOAD.length,
                    byteLimit: 65536,
                    body: XSS_PAYLOAD,
                };
            },
        };

        const view = mountView(LoopbackPreviewView, {
            api,
            machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
            contextKey: "ctx-1",
            canPreview: true,
            onBack: () => {},
        });

        try {
            // Zero requests on initial mount.
            assert.equal(calls.length, 0, "zero requests on mount");
            assert.ok(
                view.text().includes("Not live browser hosting"),
                "operator copy distinguishes preview from browser hosting",
            );

            const getPortInput = () =>
                findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.id === "rm-preview-port",
                )[0]!;
            const getConfirmBox = () =>
                findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.type === "checkbox",
                )[0]!;
            const getSubmitBtn = () =>
                findNodes(view.tree(), (n) => n.type === "button" && n.props.type === "submit")[0]!;
            const getForm = () => findNodes(view.tree(), (n) => n.type === "form")[0]!;

            assert.equal(
                getConfirmBox().props.disabled,
                true,
                "checkbox disabled before valid port",
            );
            assert.equal(getSubmitBtn().props.disabled, true, "submit disabled before valid port");

            // Invalid port keeps submit and checkbox disabled, triggers zero requests.
            (getPortInput().props.onInput as (e: unknown) => void)({
                currentTarget: { value: "http://127.0.0.1:80/" },
            });
            assert.equal(calls.length, 0, "zero requests on invalid port input");
            assert.equal(getConfirmBox().props.disabled, true);
            assert.equal(getSubmitBtn().props.disabled, true);

            // Valid port enables checkbox, displays fixed request, keeps submit disabled, triggers zero requests.
            (getPortInput().props.onInput as (e: unknown) => void)({
                currentTarget: { value: "3000" },
            });
            assert.equal(calls.length, 0, "zero requests on valid port typing before confirm");
            assert.ok(
                view.text().includes("GET http://127.0.0.1:3000/"),
                "exact fixed request displayed",
            );
            assert.equal(getConfirmBox().props.disabled, false, "checkbox enabled for valid port");
            assert.equal(
                getSubmitBtn().props.disabled,
                true,
                "submit still disabled before confirm",
            );

            // Submitting while unconfirmed is a no-op.
            (getForm().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
            await flushMicrotasks();
            assert.equal(calls.length, 0, "unconfirmed submit must not call API");

            // Check confirmation -> submit becomes enabled.
            (getConfirmBox().props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            assert.equal(getSubmitBtn().props.disabled, false, "submit enabled once confirmed");

            // Submit once -> API called with exact arguments and confirmation resets to false.
            (getForm().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
            await flushMicrotasks();

            assert.equal(calls.length, 1);
            assert.equal(calls[0]!.id, "devbox");
            assert.equal(calls[0]!.port, 3000);
            assert.equal(calls[0]!.confirmed, true);
            assert.equal(calls[0]!.request, "GET http://127.0.0.1:3000/");
            assert.equal(getConfirmBox().props.checked, false, "confirmation resets after submit");
            assert.equal(
                getSubmitBtn().props.disabled,
                true,
                "submit disabled again until reconfirmed",
            );

            // Inert rendering check on hostile payload.
            assertInertTree(view.tree(), "inert plain-text response");

            const preNodes = findNodes(
                view.tree(),
                (n) => n.type === "pre" && n.props["data-testid"] === "loopback-preview-body",
            );

            assert.equal(preNodes.length, 1, "expected exactly one <pre> body node");
            assert.deepEqual(preNodes[0]!.children, [XSS_PAYLOAD]);
            assert.ok(view.text().includes("HTTP 200 OK"));
            assert.ok(view.text().includes("text/plain; charset=utf-8"));
            assert.ok(view.text().includes("Inert plain text only"));

            // Editing port clears prior result.
            (getPortInput().props.onInput as (e: unknown) => void)({
                currentTarget: { value: "3001" },
            });
            assert.equal(
                findNodes(view.tree(), (n) => n.props["data-testid"] === "loopback-preview-result")
                    .length,
                0,
                "editing port clears prior result",
            );
        } finally {
            view.unmount();
        }

        // Empty response body renders explicit empty-body note and no <pre>.
        const emptyApi = {
            previewLoopbackPort: async (
                _id: string,
                _port: number,
                _confirmed: boolean,
                request: string,
            ) => ({
                ok: true,
                status: 204,
                statusText: "No Content",
                request,
                contentType: null,
                bytes: 0,
                byteLimit: 65536,
                body: "",
            }),
        };
        const emptyView = mountView(LoopbackPreviewView, {
            api: emptyApi,
            machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
            contextKey: "ctx-empty",
            canPreview: true,
            onBack: () => {},
        });

        try {
            const portInput = findNodes(
                emptyView.tree(),
                (n) => n.type === "input" && n.props.id === "rm-preview-port",
            )[0]!;

            (portInput.props.onInput as (e: unknown) => void)({ currentTarget: { value: "3002" } });

            const confirmBox = findNodes(
                emptyView.tree(),
                (n) => n.type === "input" && n.props.type === "checkbox",
            )[0]!;

            (confirmBox.props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });

            const form = findNodes(emptyView.tree(), (n) => n.type === "form")[0]!;

            (form.props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
            await flushMicrotasks();

            assert.ok(emptyView.text().includes("HTTP 204 No Content"));
            assert.ok(emptyView.text().includes("No content type"));
            assert.ok(emptyView.text().includes("(Empty response body)"));
            assert.equal(
                findNodes(emptyView.tree(), (n) => n.type === "pre").length,
                0,
                "empty body renders no <pre>",
            );
        } finally {
            emptyView.unmount();
        }
    });

    test("unit: failure cards render cleanly for every failure kind with zero active nodes", async () => {
        const { LoopbackPreviewView, previewFailureHeading } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        const failureKinds = [
            "redirect",
            "active",
            "unsupported",
            "oversized",
            "compressed",
            "non-text",
            "unavailable",
            "timeout",
            "network",
            "malformed",
        ] as const;

        for (const kind of failureKinds) {
            const api = {
                previewLoopbackPort: async () => ({
                    ok: false,
                    kind,
                    status: kind === "redirect" ? 302 : kind === "active" ? 200 : undefined,
                    statusText:
                        kind === "redirect" ? "Found" : kind === "active" ? "OK" : undefined,
                    contentType: kind === "active" ? "text/html; charset=utf-8" : undefined,
                    reason: `Refused (${kind}): <a href="https://evil.example">do not link</a>`,
                }),
            };

            const view = mountView(LoopbackPreviewView, {
                api,
                machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
                contextKey: `ctx-${kind}`,
                canPreview: true,
                onBack: () => {},
            });

            try {
                const portInput = findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.id === "rm-preview-port",
                )[0]!;

                (portInput.props.onInput as (e: unknown) => void)({
                    currentTarget: { value: "8080" },
                });

                const confirmBox = findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.type === "checkbox",
                )[0]!;

                (confirmBox.props.onChange as (e: unknown) => void)({
                    currentTarget: { checked: true },
                });

                const form = findNodes(view.tree(), (n) => n.type === "form")[0]!;

                (form.props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
                await flushMicrotasks();

                assertInertTree(view.tree(), `failure kind ${kind}`);

                const renderedText = view.text();

                assert.ok(
                    renderedText.includes(previewFailureHeading(kind)),
                    `expected heading for ${kind}`,
                );
                assert.ok(
                    renderedText.includes(`Refused (${kind}):`),
                    `expected reason for ${kind}`,
                );

                if (kind === "active") {
                    assert.ok(
                        renderedText.includes("not live browser hosting"),
                        "active refusal must remind operator that preview is not browser hosting",
                    );
                }
            } finally {
                view.unmount();
            }
        }
    });

    test("unit: unmount aborts in-flight request and ignores late resolution", async () => {
        const { LoopbackPreviewView } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        let capturedSignal: AbortSignal | undefined;
        let resolveRequest: ((value: unknown) => void) | undefined;

        const api = {
            previewLoopbackPort: (
                _id: string,
                _port: number,
                _confirmed: boolean,
                _request: string,
                signal: AbortSignal,
            ) => {
                capturedSignal = signal;

                return new Promise((resolve) => {
                    resolveRequest = resolve;
                });
            },
        };

        const view = mountView(LoopbackPreviewView, {
            api,
            machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
            contextKey: "ctx-unmount",
            canPreview: true,
            onBack: () => {},
        });

        const portInput = findNodes(
            view.tree(),
            (n) => n.type === "input" && n.props.id === "rm-preview-port",
        )[0]!;

        (portInput.props.onInput as (e: unknown) => void)({ currentTarget: { value: "4000" } });

        const confirmBox = findNodes(
            view.tree(),
            (n) => n.type === "input" && n.props.type === "checkbox",
        )[0]!;

        (confirmBox.props.onChange as (e: unknown) => void)({ currentTarget: { checked: true } });

        const form = findNodes(view.tree(), (n) => n.type === "form")[0]!;

        (form.props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
        assert.ok(capturedSignal !== undefined, "expected in-flight signal");
        assert.equal(capturedSignal.aborted, false);

        // Unmount (e.g. closing the sheet) must synchronously abort the in-flight request.
        view.unmount();
        assert.equal(capturedSignal.aborted, true, "unmount must abort in-flight signal");

        // Late promise resolution must be completely ignored.
        resolveRequest?.({
            ok: true,
            status: 200,
            statusText: "OK",
            request: "GET http://127.0.0.1:4000/",
            contentType: "text/plain",
            bytes: 4,
            byteLimit: 65536,
            body: "late",
        });
        await flushMicrotasks();

        assert.equal(
            view.updatesAfterUnmount(),
            0,
            "late resolution must not trigger setState after unmount",
        );

        // Cancel button while running aborts in-flight request and returns to idle cleanly,
        // and late rejection after unmount triggers zero state updates.
        let cancelSignal: AbortSignal | undefined;
        let rejectAfterUnmount: ((err: unknown) => void) | undefined;
        let secondSignal: AbortSignal | undefined;
        let invokeCount = 0;

        const cancelApi = {
            previewLoopbackPort: (
                _id: string,
                _port: number,
                _confirmed: boolean,
                _request: string,
                signal: AbortSignal,
            ) => {
                invokeCount += 1;

                if (invokeCount === 1) {
                    cancelSignal = signal;

                    return new Promise(() => {});
                }

                secondSignal = signal;

                return new Promise((_resolve, reject) => {
                    rejectAfterUnmount = reject;
                });
            },
        };

        const view2 = mountView(LoopbackPreviewView, {
            api: cancelApi,
            machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
            contextKey: "ctx-cancel",
            canPreview: true,
            onBack: () => {},
        });

        const getPortInput2 = () =>
            findNodes(
                view2.tree(),
                (n) => n.type === "input" && n.props.id === "rm-preview-port",
            )[0]!;
        const getConfirmBox2 = () =>
            findNodes(view2.tree(), (n) => n.type === "input" && n.props.type === "checkbox")[0]!;
        const getForm2 = () => findNodes(view2.tree(), (n) => n.type === "form")[0]!;

        (getPortInput2().props.onInput as (e: unknown) => void)({
            currentTarget: { value: "4001" },
        });
        (getConfirmBox2().props.onChange as (e: unknown) => void)({
            currentTarget: { checked: true },
        });
        (getForm2().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });

        const cancelBtn = findNodes(
            view2.tree(),
            (n) => n.type === "button" && treeText(n.children).trim() === "Cancel",
        )[0]!;

        assert.ok(cancelBtn !== undefined, "Cancel button must render while running");
        (cancelBtn.props.onClick as () => void)();
        assert.equal(cancelSignal?.aborted, true, "Cancel button must abort in-flight request");
        assert.equal(
            findNodes(
                view2.tree(),
                (n) => n.type === "button" && treeText(n.children).trim() === "Cancel",
            ).length,
            0,
            "Cancel button disappears after returning to idle",
        );

        // Start a second request, unmount, and reject late -> zero updates after unmount.
        (getConfirmBox2().props.onChange as (e: unknown) => void)({
            currentTarget: { checked: true },
        });
        (getForm2().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
        view2.unmount();
        assert.equal(secondSignal?.aborted, true);
        rejectAfterUnmount?.(new Error("late failure"));
        await flushMicrotasks();
        assert.equal(
            view2.updatesAfterUnmount(),
            0,
            "late rejection must not trigger setState after unmount",
        );
    });

    test("unit: stale contextKey change aborts in-flight request, clears prior result, and resets confirmation", async () => {
        const { LoopbackPreviewView } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        const signals: AbortSignal[] = [];
        let pendingResolve: ((value: unknown) => void) | undefined;
        let callNumber = 0;

        const api = {
            previewLoopbackPort: (
                _id: string,
                _port: number,
                _confirmed: boolean,
                request: string,
                signal: AbortSignal,
            ) => {
                signals.push(signal);
                callNumber += 1;

                if (callNumber === 1) {
                    return Promise.resolve({
                        ok: true,
                        status: 200,
                        statusText: "OK",
                        request,
                        contentType: "text/plain",
                        bytes: 5,
                        byteLimit: 65536,
                        body: "first",
                    });
                }

                return new Promise((resolve) => {
                    pendingResolve = resolve;
                });
            },
        };

        const view = mountView(LoopbackPreviewView, {
            api,
            machine: { id: "devbox", name: "Dev Box", enabled: true, key: "accepted" },
            contextKey: "ctx-a",
            canPreview: true,
            onBack: () => {},
        });

        try {
            const getPortInput = () =>
                findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.id === "rm-preview-port",
                )[0]!;
            const getConfirmBox = () =>
                findNodes(
                    view.tree(),
                    (n) => n.type === "input" && n.props.type === "checkbox",
                )[0]!;
            const getForm = () => findNodes(view.tree(), (n) => n.type === "form")[0]!;

            // Complete first fetch so a prior result is rendered.
            (getPortInput().props.onInput as (e: unknown) => void)({
                currentTarget: { value: "5000" },
            });
            (getConfirmBox().props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (getForm().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
            await flushMicrotasks();
            assert.ok(view.text().includes("first"), "first result should be visible");

            // Check confirmation and change contextKey -> clears result and resets confirmation.
            (getConfirmBox().props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            assert.equal(getConfirmBox().props.checked, true);

            view.rerender({ contextKey: "ctx-b" });
            assert.equal(
                getConfirmBox().props.checked,
                false,
                "context change resets confirmation",
            );
            assert.equal(
                view.text().includes("first"),
                false,
                "context change clears prior result",
            );
            assert.ok(
                view
                    .text()
                    .includes(
                        "Machine settings, host-key trust, or access changed. Review and confirm again before fetching.",
                    ),
            );

            // Start second (in-flight) fetch, then change contextKey -> aborts in-flight and ignores late reply.
            (getConfirmBox().props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (getForm().props.onSubmit as (e: unknown) => void)({ preventDefault: () => {} });
            assert.equal(signals.length, 2);
            assert.equal(signals[1]!.aborted, false);

            view.rerender({ contextKey: "ctx-c" });
            assert.equal(signals[1]!.aborted, true, "context change must abort in-flight request");

            pendingResolve?.({
                ok: true,
                status: 200,
                statusText: "OK",
                request: "GET http://127.0.0.1:5000/",
                contentType: "text/plain",
                bytes: 5,
                byteLimit: 65536,
                body: "stale",
            });
            await flushMicrotasks();

            assert.equal(
                view.text().includes("stale"),
                false,
                "stale late response must never render after contextKey change",
            );
        } finally {
            view.unmount();
        }
    });

    test("unit: unavailable machine and Windows remote disable preview with clear warnings", async () => {
        const { LoopbackPreviewView } = (await import(
            loopbackPreviewModuleUrl
        )) as LoopbackPreviewModule;

        const api = {
            previewLoopbackPort: async () => {
                throw new Error("should never be called");
            },
        };

        const disabledView = mountView(LoopbackPreviewView, {
            api,
            machine: { id: "offbox", name: "Off Box", enabled: false, key: "accepted" },
            contextKey: "ctx-off",
            canPreview: false,
            onBack: () => {},
        });

        try {
            assert.ok(disabledView.text().includes("unavailable, disabled, or untrusted"));
            const portInput = findNodes(
                disabledView.tree(),
                (n) => n.type === "input" && n.props.id === "rm-preview-port",
            )[0]!;

            (portInput.props.onInput as (e: unknown) => void)({
                currentTarget: { value: "3000" },
            });
            const confirmBox = findNodes(
                disabledView.tree(),
                (n) => n.type === "input" && n.props.type === "checkbox",
            )[0]!;
            const submitBtn = findNodes(
                disabledView.tree(),
                (n) => n.type === "button" && n.props.type === "submit",
            )[0]!;

            assert.equal(confirmBox.props.disabled, true);
            assert.equal(submitBtn.props.disabled, true);
        } finally {
            disabledView.unmount();
        }

        const winView = mountView(LoopbackPreviewView, {
            api,
            machine: {
                id: "winbox",
                name: "Win Box",
                enabled: true,
                key: "accepted",
                platform: { platform: "win32", arch: "x64" },
            },
            contextKey: "ctx-win",
            canPreview: true,
            onBack: () => {},
        });

        try {
            assert.ok(winView.text().includes("Windows remotes"));
            const portInput = findNodes(
                winView.tree(),
                (n) => n.type === "input" && n.props.id === "rm-preview-port",
            )[0]!;

            (portInput.props.onInput as (e: unknown) => void)({
                currentTarget: { value: "3000" },
            });
            const confirmBox = findNodes(
                winView.tree(),
                (n) => n.type === "input" && n.props.type === "checkbox",
            )[0]!;
            const submitBtn = findNodes(
                winView.tree(),
                (n) => n.type === "button" && n.props.type === "submit",
            )[0]!;

            assert.equal(confirmBox.props.disabled, true);
            assert.equal(submitBtn.props.disabled, true);
        } finally {
            winView.unmount();
        }
    });
});

const chromium = findBrowser();
const sshdPrecheck = sshdSkipReason();
const e2eSkip =
    chromium === undefined
        ? "no Chromium-based browser on this machine"
        : sshdPrecheck !== undefined
          ? sshdPrecheck
          : false;

interface LoopbackFixtureServer {
    readonly server: Server;
    readonly port: number;
    readonly close: () => Promise<void>;
}

async function startLoopbackHttpServer(
    handler: (
        req: import("node:http").IncomingMessage,
        res: import("node:http").ServerResponse,
    ) => void,
): Promise<LoopbackFixtureServer> {
    const sockets = new Set<Socket>();
    const server = createServer(handler);

    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });

    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => {
            server.off("error", reject);
            resolve();
        });
    });

    const address = server.address();

    if (address === null || typeof address === "string") {
        throw new Error("Could not determine loopback fixture port");
    }

    return {
        server,
        port: address.port,
        close: async () => {
            for (const socket of sockets) {
                socket.destroy();
            }

            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        },
    };
}

describe("LoopbackPreviewView private Chromium E2E", { skip: e2eSkip }, () => {
    let runtimeSkip: string | undefined;
    let sshd: SshdFixture | undefined;
    let app: App | undefined;
    let pocketServer: Server | undefined;
    let ownerBrowsers: Browsers | undefined;
    let guestBrowsers: Browsers | undefined;
    let ownerPage: BrowserPage | undefined;
    let guestPage: BrowserPage | undefined;
    let base = "";
    let guestToken = "";

    let plainFixture: LoopbackFixtureServer | undefined;
    let redirectTargetFixture: LoopbackFixtureServer | undefined;
    let redirectFixture: LoopbackFixtureServer | undefined;
    let activeHtmlFixture: LoopbackFixtureServer | undefined;
    let slowFixture: LoopbackFixtureServer | undefined;

    let plainHits = 0;
    let redirectTargetHits = 0;
    let slowHits = 0;
    let slowAborted = false;
    const serverRequests: { method: string; url: string; status: number }[] = [];

    function countPreviewRequests(machineId: string): number {
        const target = `/api/x/remote-machines/machines/${machineId}/loopback-preview`;

        return serverRequests.filter((entry) => entry.method === "POST" && entry.url === target)
            .length;
    }

    async function inPage<T>(page: BrowserPage, script: string): Promise<T> {
        return JSON.parse(await page.evaluate(script)) as T;
    }

    async function apiJson(
        token: string,
        method: string,
        path: string,
        body?: unknown,
    ): Promise<{ status: number; data: Record<string, unknown> }> {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;

        return { status: res.status, data };
    }

    async function openMachinesSheet(page: BrowserPage): Promise<void> {
        await page.click({ selector: '[aria-label="Menu"]' });
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")))`,
                ),
            "Machines menu row",
            10_000,
        );
        await page.evaluate(`
            const btn = [...document.querySelectorAll("button")].find((b) =>
                b.textContent.includes("Machines"),
            );
            btn.click();
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `return JSON.stringify(document.querySelector(".rm-sheet") !== null && document.querySelector(".rm-sheet").textContent.includes("SSH machines"))`,
                ),
            "Machines sheet SSH machines section",
            10_000,
        );
    }

    async function clickMachineButton(
        page: BrowserPage,
        machineName: string,
        buttonLabel: string,
    ): Promise<void> {
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `
                    const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                        li.textContent.includes(${JSON.stringify(machineName)}),
                    );
                    if (!row) {
                        return JSON.stringify(false);
                    }
                    const btn = [...row.querySelectorAll("button")].find(
                        (b) => b.textContent.trim() === ${JSON.stringify(buttonLabel)} && !b.disabled,
                    );
                    return JSON.stringify(Boolean(btn));
                    `,
                ),
            `machine "${machineName}" button "${buttonLabel}"`,
            15_000,
        );
        await page.evaluate(`
            const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                li.textContent.includes(${JSON.stringify(machineName)}),
            );
            const btn = [...row.querySelectorAll("button")].find(
                (b) => b.textContent.trim() === ${JSON.stringify(buttonLabel)} && !b.disabled,
            );
            btn.click();
        `);
    }

    async function setPreviewPort(page: BrowserPage, value: string): Promise<void> {
        await page.evaluate(`
            const input = document.querySelector("#rm-preview-port");
            input.value = ${JSON.stringify(value)};
            input.dispatchEvent(new Event("input", { bubbles: true }));
        `);
    }

    async function confirmAndSubmitPreview(page: BrowserPage): Promise<void> {
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `
                    const box = document.querySelector("#rm-preview-confirm");
                    return JSON.stringify(box !== null && !box.disabled);
                    `,
                ),
            "enabled preview confirmation checkbox",
            10_000,
        );
        await page.evaluate(`
            const box = document.querySelector("#rm-preview-confirm");
            if (!box.checked) {
                box.click();
            }
        `);
        await until(
            async () =>
                await inPage<boolean>(
                    page,
                    `
                    const btn = [...document.querySelectorAll('.rm-sheet button[type="submit"]')].find(
                        (b) => b.textContent.trim() === "Fetch preview once",
                    );
                    return JSON.stringify(btn !== undefined && !btn.disabled);
                    `,
                ),
            "enabled Fetch preview once button",
            10_000,
        );
        await page.evaluate(`
            const btn = [...document.querySelectorAll('.rm-sheet button[type="submit"]')].find(
                (b) => b.textContent.trim() === "Fetch preview once",
            );
            btn.click();
        `);
    }

    before(async () => {
        const started = await startSshdOrSkip({ baseDir: root });

        if (started.skip !== undefined || started.fixture === undefined) {
            runtimeSkip = started.skip ?? "sshd fixture unavailable";

            return;
        }

        sshd = started.fixture;

        plainFixture = await startLoopbackHttpServer((_req, res) => {
            plainHits += 1;
            res.writeHead(200, "OK", { "content-type": "text/plain; charset=utf-8" });
            res.end(`${XSS_PAYLOAD}\nHello loopback preview!`);
        });

        redirectTargetFixture = await startLoopbackHttpServer((_req, res) => {
            redirectTargetHits += 1;
            res.writeHead(200, "OK", { "content-type": "text/plain; charset=utf-8" });
            res.end("SHOULD_NEVER_BE_FETCHED");
        });

        redirectFixture = await startLoopbackHttpServer((_req, res) => {
            res.writeHead(302, "Found", {
                location: `http://127.0.0.1:${redirectTargetFixture!.port}/secret`,
            });
            res.end();
        });

        activeHtmlFixture = await startLoopbackHttpServer((_req, res) => {
            res.writeHead(200, "OK", { "content-type": "text/html; charset=utf-8" });
            res.end(
                "<!doctype html><html><body><h1>Active page</h1><script>window.__previewXss = true;</script></body></html>",
            );
        });

        slowFixture = await startLoopbackHttpServer((req, res) => {
            slowHits += 1;
            const timer = setTimeout(() => {
                if (!res.writableEnded) {
                    res.writeHead(200, "OK", { "content-type": "text/plain; charset=utf-8" });
                    res.end("LATE_SLOW_BODY");
                }
            }, 15_000);

            timer.unref();
            req.once("close", () => {
                slowAborted = true;
                clearTimeout(timer);
            });
        });

        app = await openApp(scriptedModel(), join(root, "lp-ui-data"));
        await app.setExtensionEnabled(owner(app), "remote-machines.ts", true);
        const firstSession = await newSession(app);
        const guest = app.config.addUser("Guest", "guest");

        guestToken = guest.token;

        const handler = createHandler({
            app,
            listen: { host: "127.0.0.1", port: 0 },
            restart: () => {},
        });

        pocketServer = createServer((req, res) => {
            res.on("finish", () => {
                serverRequests.push({
                    method: req.method ?? "GET",
                    url: req.url ?? "",
                    status: res.statusCode,
                });
            });
            handler(req, res);
        });
        await new Promise<void>((resolve) => pocketServer!.listen(0, "127.0.0.1", resolve));
        base = `http://127.0.0.1:${(pocketServer.address() as { port: number }).port}`;

        const currentUser = userInfo().username;
        const addRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines",
            {
                id: "loopbox",
                name: "Loopback Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd.port,
                user: currentUser,
                identityFile: sshd.userKeyFile,
            },
        );

        assert.equal(addRes.status, 200, `failed to add machine: ${JSON.stringify(addRes.data)}`);

        const scanRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/loopbox/scan",
            {},
        );

        assert.equal(scanRes.status, 200);

        const acceptRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/loopbox/accept",
            { token: scanRes.data.token },
        );

        assert.equal(acceptRes.status, 200);

        const testRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/loopbox/test",
            {},
        );

        assert.equal(testRes.status, 200);
        assert.equal(testRes.data.ok, true);

        ownerBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "lp-owner-browser-")),
            load: async () => undefined,
            save: () => {},
        });
        ownerPage = await ownerBrowsers.open(1);
        await ownerPage.setViewport(MOBILE);
        await ownerPage.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${firstSession}`)}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    ownerPage!,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "owner Menu button",
            20_000,
        );
        await ownerPage.evaluate(`
            window.__lpSpy = { errors: [], fetches: [], abortedPreviews: 0 };
            window.addEventListener("error", (e) => window.__lpSpy.errors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__lpSpy.errors.push(String(e.reason)));
            const origFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
                const resolved = new URL(raw, window.location.href).href;
                window.__lpSpy.fetches.push(resolved);
                if (resolved.includes("/loopback-preview") && init?.signal) {
                    init.signal.addEventListener("abort", () => {
                        window.__lpSpy.abortedPreviews += 1;
                    }, { once: true });
                }
                return origFetch(input, init);
            };
        `);

        guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "lp-guest-browser-")),
            load: async () => undefined,
            save: () => {},
        });
        guestPage = await guestBrowsers.open(2);
        await guestPage.setViewport(MOBILE);
        await guestPage.navigate(
            `${base}/login?token=${encodeURIComponent(guestToken)}&next=${encodeURIComponent(`/s/${firstSession}`)}`,
        );
        await until(
            async () =>
                await inPage<boolean>(
                    guestPage!,
                    `return JSON.stringify(document.readyState === "complete" && document.body.textContent.trim().length > 0)`,
                ),
            "guest page load",
            20_000,
        );
    });

    after(async () => {
        await ownerBrowsers?.closeAll({ final: true });
        await guestBrowsers?.closeAll({ final: true });
        await plainFixture?.close();
        await redirectFixture?.close();
        await redirectTargetFixture?.close();
        await activeHtmlFixture?.close();
        await slowFixture?.close();
        pocketServer?.closeAllConnections();
        pocketServer?.close();
        await app?.close();
        await sshd?.stop();
        cleanUp();
    });

    test(
        "mobile 390x844 and desktop 1440x900: zero pre-confirm fetch, inert 200 OK preview, 302 redirect refusal, active text/html refusal, and clean cancel on sheet close",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const page = ownerPage!;

            await page.setViewport(MOBILE);
            await openMachinesSheet(page);
            await clickMachineButton(page, "Loopback Box", "More");
            await clickMachineButton(page, "Loopback Box", "Preview port");

            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector('[data-testid="loopback-preview-view"]') !== null)`,
                    ),
                "LoopbackPreviewView subview",
                10_000,
            );

            // Opening preview subview and typing port triggers zero loopback-preview requests.
            await setPreviewPort(page, String(plainFixture!.port));
            await new Promise((resolve) => setTimeout(resolve, 350));
            assert.equal(
                countPreviewRequests("loopbox"),
                0,
                "zero loopback-preview HTTP requests before explicit confirmation",
            );
            assert.equal(plainHits, 0, "loopback HTTP server must not be contacted before confirm");

            // Check mobile 390x844 layout (no horizontal overflow and >= 40 px button height).
            const mobileLayout = await inPage<{
                docScrollWidth: number;
                sheetScrollWidth: number;
                sheetClientWidth: number;
                minButtonHeight: number;
                showsFixedRequest: boolean;
                submitDisabled: boolean;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                const buttons = [...sheet.querySelectorAll("button")].filter((b) => {
                    const r = b.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });
                const submit = sheet.querySelector('button[type="submit"]');
                return JSON.stringify({
                    docScrollWidth: document.documentElement.scrollWidth,
                    sheetScrollWidth: sheet.scrollWidth,
                    sheetClientWidth: sheet.clientWidth,
                    minButtonHeight: buttons.length > 0 ? Math.min(...buttons.map((b) => b.getBoundingClientRect().height)) : 0,
                    showsFixedRequest: sheet.textContent.includes(${JSON.stringify(`GET http://127.0.0.1:${plainFixture!.port}/`)}),
                    submitDisabled: Boolean(submit && submit.disabled),
                });
                `,
            );

            assert.ok(
                mobileLayout.docScrollWidth <= 390,
                `mobile docScrollWidth overflowed 390px: ${mobileLayout.docScrollWidth}`,
            );
            assert.ok(
                mobileLayout.sheetScrollWidth <= mobileLayout.sheetClientWidth + 1,
                `mobile sheet overflowed: ${mobileLayout.sheetScrollWidth} > ${mobileLayout.sheetClientWidth}`,
            );
            assert.ok(
                mobileLayout.minButtonHeight >= 39.5,
                `mobile button height < 40px: ${mobileLayout.minButtonHeight}`,
            );
            assert.equal(mobileLayout.showsFixedRequest, true);
            assert.equal(mobileLayout.submitDisabled, true);

            // Confirm and fetch plain-text preview (with HTML/script payload) -> inert HTTP 200 OK.
            await confirmAndSubmitPreview(page);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector('[data-testid="loopback-preview-result"]') !== null)`,
                    ),
                "HTTP 200 OK loopback preview result",
                15_000,
            );

            const plainResult = await inPage<{
                heading: string;
                bodyText: string;
                xssRan: boolean;
                anchors: number;
                hrefs: number;
                iframes: number;
                scripts: number;
                confirmChecked: boolean;
                sheetScrollWidth: number;
                sheetClientWidth: number;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                const card = sheet.querySelector('[data-testid="loopback-preview-result"]');
                const pre = sheet.querySelector('[data-testid="loopback-preview-body"]');
                const box = sheet.querySelector("#rm-preview-confirm");
                return JSON.stringify({
                    heading: card.querySelector(".rm-card-title")?.textContent?.trim() ?? "",
                    bodyText: pre ? pre.textContent : "",
                    xssRan: window.__previewXss === true,
                    anchors: sheet.querySelectorAll("a").length,
                    hrefs: sheet.querySelectorAll("[href]").length,
                    iframes: sheet.querySelectorAll("iframe").length,
                    scripts: sheet.querySelectorAll("script").length,
                    confirmChecked: Boolean(box && box.checked),
                    sheetScrollWidth: sheet.scrollWidth,
                    sheetClientWidth: sheet.clientWidth,
                });
                `,
            );

            assert.equal(plainResult.heading, "HTTP 200 OK");
            assert.ok(plainResult.bodyText.includes(XSS_PAYLOAD));
            assert.ok(plainResult.bodyText.includes("Hello loopback preview!"));
            assert.equal(plainResult.xssRan, false, "script in preview body must never execute");
            assert.equal(plainResult.anchors, 0, "zero <a> elements inside sheet");
            assert.equal(plainResult.hrefs, 0, "zero [href] elements inside sheet");
            assert.equal(plainResult.iframes, 0, "zero <iframe> elements inside sheet");
            assert.equal(plainResult.scripts, 0, "zero <script> elements inside sheet");
            assert.equal(plainResult.confirmChecked, false, "checkbox resets after submit");
            assert.ok(
                plainResult.sheetScrollWidth <= plainResult.sheetClientWidth + 1,
                `mobile sheet overflowed with result: ${plainResult.sheetScrollWidth} > ${plainResult.sheetClientWidth}`,
            );

            // Switch to desktop 1440x900 and verify clean layout.
            await page.setViewport(DESKTOP);
            const desktopLayout = await inPage<{
                sheetScrollWidth: number;
                sheetClientWidth: number;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                return JSON.stringify({
                    sheetScrollWidth: sheet.scrollWidth,
                    sheetClientWidth: sheet.clientWidth,
                });
                `,
            );

            assert.ok(
                desktopLayout.sheetScrollWidth <= desktopLayout.sheetClientWidth + 1,
                `desktop sheet overflowed: ${desktopLayout.sheetScrollWidth} > ${desktopLayout.sheetClientWidth}`,
            );

            // 302 redirect loopback server -> "Redirect not followed" and 0 target hits.
            await setPreviewPort(page, String(redirectFixture!.port));
            await confirmAndSubmitPreview(page);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector('[data-testid="loopback-preview-failure"]')?.textContent?.includes("Redirect not followed") === true)`,
                    ),
                "Redirect not followed refusal",
                15_000,
            );
            assert.equal(
                redirectTargetHits,
                0,
                "redirect target loopback server must receive 0 requests",
            );

            // Active text/html loopback server -> "Active web content refused".
            await setPreviewPort(page, String(activeHtmlFixture!.port));
            await confirmAndSubmitPreview(page);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector('[data-testid="loopback-preview-failure"]')?.textContent?.includes("Active web content refused") === true)`,
                    ),
                "Active web content refused",
                15_000,
            );

            const xssAfterHtml = await inPage<boolean>(
                page,
                `return JSON.stringify(window.__previewXss === true)`,
            );

            assert.equal(xssAfterHtml, false);

            // Slow loopback preview cancelled cleanly when closing the Machines sheet.
            await setPreviewPort(page, String(slowFixture!.port));
            await confirmAndSubmitPreview(page);
            await until(
                async () =>
                    slowHits > 0 ||
                    (await inPage<boolean>(
                        page,
                        `return JSON.stringify([...document.querySelectorAll(".rm-sheet button")].some((b) => b.textContent.trim() === "Cancel"))`,
                    )),
                "slow preview in flight",
                15_000,
            );

            await page.evaluate(`
                const closeBtn = [...document.querySelectorAll('button[aria-label="Close"], .sheet-head button, .sheet-close')].find((b) =>
                    b.getAttribute("aria-label") === "Close" || b.textContent.trim() === "×" || b.textContent.trim() === "Close",
                );
                if (closeBtn) {
                    closeBtn.click();
                }
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector(".rm-sheet") === null)`,
                    ),
                "Machines sheet closed during slow preview",
                10_000,
            );

            const cancelReport = await inPage<{
                errors: string[];
                abortedPreviews: number;
                fetches: string[];
            }>(page, `return JSON.stringify(window.__lpSpy)`);

            assert.ok(
                cancelReport.abortedPreviews >= 1 || slowAborted,
                "closing sheet during slow preview must abort the in-flight request",
            );
            assert.deepEqual(
                cancelReport.errors,
                [],
                "zero page errors across loopback preview E2E",
            );

            for (const url of cancelReport.fetches) {
                assert.ok(
                    url.startsWith(`${base}/`) || url === base,
                    `unexpected external fetch from browser: ${url}`,
                );
            }
        },
    );

    test(
        "guest Chromium session sees no Machines sheet or loopback preview controls and direct POST is rejected",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const page = guestPage!;
            const hitsBefore = plainHits;

            const menuExists = await inPage<boolean>(
                page,
                `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
            );

            if (menuExists) {
                await page.click({ selector: '[aria-label="Menu"]' });
                await new Promise((resolve) => setTimeout(resolve, 250));
            }

            const guestDom = await inPage<{
                hasMachinesButton: boolean;
                hasRmSheet: boolean;
                hasPreviewControls: boolean;
            }>(
                page,
                `
                const buttons = [...document.querySelectorAll("button")];
                return JSON.stringify({
                    hasMachinesButton: buttons.some((b) => b.textContent.includes("Machines")),
                    hasRmSheet: document.querySelector(".rm-sheet") !== null,
                    hasPreviewControls:
                        document.querySelector("#rm-preview-port") !== null ||
                        document.querySelector('[data-testid="loopback-preview-view"]') !== null,
                });
                `,
            );

            assert.equal(
                guestDom.hasMachinesButton,
                false,
                "guest must not see Machines menu item",
            );
            assert.equal(guestDom.hasRmSheet, false, "guest must not see Machines sheet");
            assert.equal(
                guestDom.hasPreviewControls,
                false,
                "guest must not see loopback preview controls",
            );

            const directRes = await apiJson(
                guestToken,
                "POST",
                "/api/x/remote-machines/machines/loopbox/loopback-preview",
                {
                    port: plainFixture!.port,
                    confirmed: true,
                    request: `GET http://127.0.0.1:${plainFixture!.port}/`,
                },
            );

            assert.ok(
                directRes.status === 403 || directRes.status === 404,
                `expected 403 or 404 for guest loopback-preview POST, got HTTP ${directRes.status}`,
            );
            assert.equal(
                plainHits,
                hitsBefore,
                "rejected guest request must never reach loopback HTTP server",
            );
        },
    );
});
