// Unit and private Chromium E2E tests for the owner-only SSH TerminalView subview.
// Uses mocked Preact VNodes for unit tests and a disposable loopback sshd + private Chromium for E2E.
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
const XSS_PAYLOAD = '<script>window.__termXss = true;</script><a href="https://evil.example">x</a>';
const E2E_XSS_PAYLOAD = '<script>window.__termXss=1</script><a href="https://e.test">x</a>';

const html = (
    htm as unknown as {
        bind: (
            fn: typeof h,
        ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
    }
).bind(h);

const terminalViewModuleUrl = new URL(
    "../src/server/extensions/remote-machines/terminal-view.js",
    import.meta.url,
).href;

interface TerminalViewModule {
    readonly MAX_DRAIN_READS: number;
    readonly validateTerminalSize: (
        colsRaw: unknown,
        rowsRaw: unknown,
    ) => { ok: true; cols: number; rows: number } | { ok: false; error: string };
    readonly TerminalView: (props: Record<string, unknown>) => VNode;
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

    return [{ type: vnode.type, props, children: normalizeNode(rawChildren) }];
}

function treeText(nodes: readonly (TreeNode | string)[]): string {
    return nodes
        .map((item) => (typeof item === "string" ? item : treeText(item.children)))
        .join("");
}

function findNodes(
    nodes: readonly (TreeNode | string)[],
    predicate: (node: TreeNode) => boolean,
): TreeNode[] {
    const matches: TreeNode[] = [];

    for (const item of nodes) {
        if (typeof item === "string") {
            continue;
        }

        if (predicate(item)) {
            matches.push(item);
        }

        matches.push(...findNodes(item.children, predicate));
    }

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

    assert.equal(forbiddenTags.length, 0, `${context}: unexpected <a>/<iframe>/<script>`);
    assert.equal(forbiddenProps.length, 0, `${context}: unexpected href/dangerouslySetInnerHTML`);
}

function assertNoCapabilityLeaked(
    nodes: readonly (TreeNode | string)[],
    capability: string,
    context: string,
): void {
    const text = treeText(nodes);

    assert.equal(
        text.includes(capability),
        false,
        `${context}: capability leaked in rendered text`,
    );

    for (const node of findNodes(nodes, () => true)) {
        for (const [key, value] of Object.entries(node.props)) {
            if (typeof value === "function") {
                continue;
            }

            const serialized = typeof value === "string" ? value : JSON.stringify(value ?? "");

            assert.equal(
                key.includes(capability) || serialized.includes(capability),
                false,
                `${context}: capability leaked in prop "${key}" of <${node.type}>`,
            );
        }
    }
}

function findButton(nodes: readonly (TreeNode | string)[], label: string): TreeNode {
    const match = findNodes(
        nodes,
        (n) => n.type === "button" && treeText(n.children).trim() === label,
    )[0];

    assert.ok(match !== undefined, `expected button "${label}"`);

    return match;
}

function findById(nodes: readonly (TreeNode | string)[], id: string): TreeNode {
    const match = findNodes(nodes, (n) => n.props.id === id)[0];

    assert.ok(match !== undefined, `expected element #${id}`);

    return match;
}

function findByTestId(nodes: readonly (TreeNode | string)[], testId: string): TreeNode {
    const match = findNodes(nodes, (n) => n.props["data-testid"] === testId)[0];

    assert.ok(match !== undefined, `expected element [data-testid="${testId}"]`);

    return match;
}

function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
    if (prev === undefined || next === undefined || prev.length !== next.length) {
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
    Component: TerminalViewModule["TerminalView"],
    initialProps: Record<string, unknown>,
) {
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    const layoutEffects: { deps: unknown[] | undefined; cleanup?: () => void }[] = [];
    const effects: { deps: unknown[] | undefined; cleanup?: () => void }[] = [];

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

    function flush(
        slots: { deps: unknown[] | undefined; cleanup?: () => void }[],
        pending: { idx: number; fn: () => void | (() => void); deps: unknown[] | undefined }[],
    ) {
        for (const item of pending) {
            slots[item.idx]?.cleanup?.();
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
                throw new Error("Exceeded maximum synchronous render passes");
            }

            dirty = false;
            rendering = true;
            stateIdx = 0;
            refIdx = 0;
            layoutIdx = 0;
            effectIdx = 0;
            pendingLayout = [];
            pendingEffects = [];

            currentTree = normalizeNode(Component({ ...currentProps, pocket }));
            flush(layoutEffects, pendingLayout);
            flush(effects, pendingEffects);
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
        setUser(nextUser: { id: string; role: string }) {
            pocket.user = nextUser;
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

interface Deferred<T> {
    readonly promise: Promise<T>;
    readonly resolve: (value: T) => void;
    readonly reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });

    return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 6): Promise<void> {
    for (let i = 0; i < turns; i += 1) {
        await Promise.resolve();
    }
}

function createAbortError(): Error {
    const err = new Error("Aborted");

    err.name = "AbortError";

    return err;
}

function createMockApi() {
    const openCalls: { id: string; body: Record<string, unknown>; signal?: AbortSignal }[] = [];
    const readCalls: {
        id: string;
        body: Record<string, unknown>;
        signal?: AbortSignal;
        deferred: Deferred<Record<string, unknown>>;
    }[] = [];
    const inputCalls: { id: string; body: Record<string, unknown> }[] = [];
    const resizeCalls: { id: string; body: Record<string, unknown> }[] = [];
    const closeCalls: { id: string; body: Record<string, unknown> }[] = [];

    let openImpl: (
        id: string,
        body: Record<string, unknown>,
        signal?: AbortSignal,
    ) => Promise<Record<string, unknown>> = async () => ({
        sessionId: "sess-1",
        capability: "cap-1",
        cols: 80,
        rows: 24,
        cwd: "/srv/app",
    });

    let inputImpl: (
        id: string,
        body: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> = async () => ({ ok: true });

    let resizeImpl: (
        id: string,
        body: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> = async (_id, body) => ({
        ok: true,
        cols: body.cols,
        rows: body.rows,
    });

    let closeImpl: (
        id: string,
        body: Record<string, unknown>,
    ) => Promise<Record<string, unknown>> = async () => ({ ok: true });

    const api = {
        openTerminal(id: string, body: Record<string, unknown>, signal?: AbortSignal) {
            openCalls.push({ id, body, signal });

            return openImpl(id, body, signal);
        },
        readTerminal(id: string, body: Record<string, unknown>, signal?: AbortSignal) {
            const d = deferred<Record<string, unknown>>();

            readCalls.push({ id, body, signal, deferred: d });

            if (signal !== undefined) {
                if (signal.aborted) {
                    d.reject(createAbortError());
                } else {
                    signal.addEventListener("abort", () => d.reject(createAbortError()), {
                        once: true,
                    });
                }
            }

            return d.promise;
        },
        sendTerminalInput(id: string, body: Record<string, unknown>) {
            inputCalls.push({ id, body });

            return inputImpl(id, body);
        },
        resizeTerminal(id: string, body: Record<string, unknown>) {
            resizeCalls.push({ id, body });

            return resizeImpl(id, body);
        },
        closeTerminal(id: string, body: Record<string, unknown>) {
            closeCalls.push({ id, body });

            return closeImpl(id, body);
        },
    };

    return {
        api,
        openCalls,
        readCalls,
        inputCalls,
        resizeCalls,
        closeCalls,
        setOpenImpl(fn: typeof openImpl) {
            openImpl = fn;
        },
        setInputImpl(fn: typeof inputImpl) {
            inputImpl = fn;
        },
        setResizeImpl(fn: typeof resizeImpl) {
            resizeImpl = fn;
        },
        setCloseImpl(fn: typeof closeImpl) {
            closeImpl = fn;
        },
    };
}

const SAMPLE_MACHINE = {
    id: "lab",
    name: "Lab Box",
    enabled: true,
    key: "accepted",
    platform: { platform: "linux", arch: "x64" },
};

describe("TerminalView unit", () => {
    let mod: TerminalViewModule;

    before(async () => {
        mod = (await import(terminalViewModuleUrl)) as TerminalViewModule;
    });

    test("validateTerminalSize enforces base-10 integer bounds 20..200 x 5..60", () => {
        assert.deepEqual(mod.validateTerminalSize(80, 24), { ok: true, cols: 80, rows: 24 });
        assert.deepEqual(mod.validateTerminalSize("20", "5"), { ok: true, cols: 20, rows: 5 });
        assert.deepEqual(mod.validateTerminalSize("200", "60"), { ok: true, cols: 200, rows: 60 });

        for (const [cols, rows] of [
            ["19", "24"],
            ["201", "24"],
            ["80", "4"],
            ["80", "61"],
            ["080", "24"],
            ["80.5", "24"],
            ["-20", "24"],
            ["", "24"],
            ["abc", "24"],
            [null, undefined],
        ]) {
            const res = mod.validateTerminalSize(cols, rows);

            assert.equal(res.ok, false, `expected (${String(cols)}, ${String(rows)}) to fail`);
        }
    });

    test("mount makes zero API calls and keeps all session controls disabled until confirmed and opened", () => {
        const mock = createMockApi();
        const view = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-1",
            canOpen: true,
            onBack: () => {},
        });

        try {
            assert.equal(mock.openCalls.length, 0);
            assert.equal(mock.readCalls.length, 0);
            assert.equal(mock.inputCalls.length, 0);
            assert.equal(mock.resizeCalls.length, 0);
            assert.equal(mock.closeCalls.length, 0);

            const text = view.text();

            assert.ok(text.includes("Terminal · Lab Box"));
            assert.ok(text.includes("Lab Box (lab)"));
            assert.ok(text.includes("pinned SSH connection"));
            assert.ok(text.includes("conservatively paused"));

            const confirmBox = findById(view.tree(), "rm-terminal-confirm");
            const openBtn = findButton(view.tree(), "Open terminal");
            const closeBtn = findButton(view.tree(), "Close terminal");
            const inputEl = findById(view.tree(), "rm-terminal-input");
            const sendBtn = findButton(view.tree(), "Send");
            const ctrlCBtn = findButton(view.tree(), "Ctrl+C");
            const resizeBtn = findButton(view.tree(), "Resize");

            assert.equal(confirmBox.props.checked, false);
            assert.equal(confirmBox.props.disabled, false);
            assert.equal(openBtn.props.disabled, true);
            assert.equal(closeBtn.props.disabled, true);
            assert.equal(inputEl.props.disabled, true);
            assert.equal(sendBtn.props.disabled, true);
            assert.equal(ctrlCBtn.props.disabled, true);
            assert.equal(resizeBtn.props.disabled, true);
            assert.equal(findById(view.tree(), "rm-terminal-cols").props.value, "80");
            assert.equal(findById(view.tree(), "rm-terminal-rows").props.value, "24");
            assertInertTree(view.tree(), "initial mount");

            (confirmBox.props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            assert.equal(findButton(view.tree(), "Open terminal").props.disabled, false);
            assert.equal(mock.openCalls.length, 0, "checking confirm box must not open terminal");
        } finally {
            view.unmount();
        }
    });

    test("explicit confirm + Open, inert XSS output, input/Ctrl+C/Resize/Close, and no replay on error", async () => {
        const mock = createMockApi();
        const view = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-1",
            canOpen: true,
            onBack: () => {},
        });

        try {
            // Confirm and open.
            (findById(view.tree(), "rm-terminal-confirm").props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (findButton(view.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            assert.equal(mock.openCalls.length, 1);
            assert.equal(mock.openCalls[0]!.id, "lab");
            assert.deepEqual(mock.openCalls[0]!.body, { confirmed: true, cols: 80, rows: 24 });
            assert.ok(
                treeText([findByTestId(view.tree(), "terminal-status")]).includes("Open · 80×24"),
            );
            assert.ok(treeText([findByTestId(view.tree(), "terminal-cwd")]).includes("/srv/app"));

            // Sequential poll receives XSS payload -> rendered strictly as inert text in <pre>.
            assert.equal(mock.readCalls.length, 1);
            assert.deepEqual(mock.readCalls[0]!.body, {
                sessionId: "sess-1",
                capability: "cap-1",
                afterSeq: 0,
                waitMs: 2500,
            });
            mock.readCalls[0]!.deferred.resolve({
                text: `${XSS_PAYLOAD}\nREADY\n`,
                nextSeq: 1,
                closed: false,
            });
            await flushMicrotasks();

            const outNode = findByTestId(view.tree(), "terminal-output");

            assert.equal(outNode.type, "pre");
            assert.ok(treeText([outNode]).includes(XSS_PAYLOAD));
            assert.ok(treeText([outNode]).includes("READY"));
            assertInertTree(view.tree(), "after XSS output");
            assert.equal(mock.readCalls.length, 2);
            assert.equal(mock.readCalls[1]!.body.afterSeq, 1);

            // Output buffer caps client-side at 65,536 characters.
            mock.readCalls[1]!.deferred.resolve({
                text: `${"A".repeat(70_000)}TAIL_END`,
                nextSeq: 2,
                closed: false,
            });
            await flushMicrotasks();

            const cappedText = treeText([findByTestId(view.tree(), "terminal-output")]);

            assert.equal(cappedText.length, 65_536);
            assert.ok(cappedText.endsWith("TAIL_END"));
            assert.equal(mock.readCalls.length, 3);
            assert.equal(mock.readCalls[2]!.body.afterSeq, 2);

            // Explicit input submit sends "hello\n" and immediately clears input.
            (findById(view.tree(), "rm-terminal-input").props.onInput as (e: unknown) => void)({
                currentTarget: { value: "hello" },
            });
            (
                findByTestId(view.tree(), "terminal-input-form").props.onSubmit as (
                    e: unknown,
                ) => void
            )({ preventDefault: () => {} });
            assert.equal(findById(view.tree(), "rm-terminal-input").props.value, "");
            await flushMicrotasks();
            assert.deepEqual(mock.inputCalls[0], {
                id: "lab",
                body: { sessionId: "sess-1", capability: "cap-1", data: "hello\n" },
            });

            // Input error displays message, stays cleared, and never replays.
            mock.setInputImpl(async () => {
                throw new Error("write rejected");
            });
            (findById(view.tree(), "rm-terminal-input").props.onInput as (e: unknown) => void)({
                currentTarget: { value: "once-only" },
            });
            (
                findByTestId(view.tree(), "terminal-input-form").props.onSubmit as (
                    e: unknown,
                ) => void
            )({ preventDefault: () => {} });
            await flushMicrotasks();
            assert.equal(mock.inputCalls.length, 2);
            assert.equal(findById(view.tree(), "rm-terminal-input").props.value, "");
            assert.ok(view.text().includes("write rejected"));

            // Ctrl+C sends "\x03".
            mock.setInputImpl(async () => ({ ok: true }));
            (findButton(view.tree(), "Ctrl+C").props.onClick as () => void)();
            await flushMicrotasks();
            assert.deepEqual(mock.inputCalls[2], {
                id: "lab",
                body: { sessionId: "sess-1", capability: "cap-1", data: "\x03" },
            });

            // Resize rejects invalid bounds without API call, accepts valid bounds.
            (findById(view.tree(), "rm-terminal-cols").props.onInput as (e: unknown) => void)({
                currentTarget: { value: "10" },
            });
            (findButton(view.tree(), "Resize").props.onClick as () => void)();
            await flushMicrotasks();
            assert.equal(mock.resizeCalls.length, 0);
            assert.ok(view.text().includes("Columns must be between 20 and 200"));

            (findById(view.tree(), "rm-terminal-cols").props.onInput as (e: unknown) => void)({
                currentTarget: { value: "100" },
            });
            (findById(view.tree(), "rm-terminal-rows").props.onInput as (e: unknown) => void)({
                currentTarget: { value: "30" },
            });
            (findButton(view.tree(), "Resize").props.onClick as () => void)();
            await flushMicrotasks();
            assert.deepEqual(mock.resizeCalls[0], {
                id: "lab",
                body: { sessionId: "sess-1", capability: "cap-1", cols: 100, rows: 30 },
            });
            assert.ok(
                treeText([findByTestId(view.tree(), "terminal-status")]).includes("Open · 100×30"),
            );

            // Close terminal aborts active read, calls closeTerminal, and clears state.
            const activeReadSignal = mock.readCalls[2]!.signal!;

            (findButton(view.tree(), "Close terminal").props.onClick as () => void)();
            await flushMicrotasks();
            assert.equal(activeReadSignal.aborted, true);
            assert.deepEqual(mock.closeCalls[0], {
                id: "lab",
                body: { sessionId: "sess-1", capability: "cap-1" },
            });
            assert.equal(findById(view.tree(), "rm-terminal-confirm").props.checked, false);
            assert.equal(findById(view.tree(), "rm-terminal-input").props.disabled, true);
            assert.equal(findButton(view.tree(), "Close terminal").props.disabled, true);
        } finally {
            view.unmount();
        }
    });

    test("Cancel aborts in-flight open, and Windows / !canOpen show alerts and disable open", async () => {
        const mock = createMockApi();
        const pendingOpen = deferred<Record<string, unknown>>();

        mock.setOpenImpl(() => pendingOpen.promise);

        const view = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-1",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (findById(view.tree(), "rm-terminal-confirm").props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (findButton(view.tree(), "Open terminal").props.onClick as () => void)();
            assert.equal(mock.openCalls.length, 1);

            const cancelBtn = findButton(view.tree(), "Cancel");

            (cancelBtn.props.onClick as () => void)();
            assert.equal(mock.openCalls[0]!.signal?.aborted, true);

            // Late open response after cancel triggers best-effort close without opening UI.
            pendingOpen.resolve({ sessionId: "late-1", capability: "late-cap" });
            await flushMicrotasks();
            assert.deepEqual(mock.closeCalls[0], {
                id: "lab",
                body: { sessionId: "late-1", capability: "late-cap" },
            });
            assert.equal(findById(view.tree(), "rm-terminal-input").props.disabled, true);
        } finally {
            view.unmount();
        }

        const winView = mountView(mod.TerminalView, {
            api: mock.api,
            machine: { ...SAMPLE_MACHINE, id: "win", platform: { platform: "win32", arch: "x64" } },
            contextKey: "ctx-win",
            canOpen: true,
            onBack: () => {},
        });

        try {
            const alerts = findNodes(winView.tree(), (n) => n.props.role === "alert");

            assert.ok(alerts.some((n) => treeText([n]).includes("Windows remotes")));
            assert.equal(findById(winView.tree(), "rm-terminal-confirm").props.disabled, true);
            assert.equal(findButton(winView.tree(), "Open terminal").props.disabled, true);
        } finally {
            winView.unmount();
        }

        const unavailableView = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-off",
            canOpen: false,
            onBack: () => {},
        });

        try {
            const alerts = findNodes(unavailableView.tree(), (n) => n.props.role === "alert");

            assert.ok(
                alerts.some((n) => treeText([n]).includes("unavailable, disabled, or untrusted")),
            );
            assert.equal(
                findById(unavailableView.tree(), "rm-terminal-confirm").props.disabled,
                true,
            );
            assert.equal(findButton(unavailableView.tree(), "Open terminal").props.disabled, true);
        } finally {
            unavailableView.unmount();
        }
    });

    test("contextKey change and unmount abort active reads and fire best-effort closeTerminal", async () => {
        const mock = createMockApi();
        const view = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-a",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (findById(view.tree(), "rm-terminal-confirm").props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (findButton(view.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            const firstSignal = mock.readCalls[0]!.signal!;

            view.rerender({ contextKey: "ctx-b" });
            assert.equal(firstSignal.aborted, true);
            assert.equal(mock.closeCalls.length, 1);
            assert.deepEqual(mock.closeCalls[0], {
                id: "lab",
                body: { sessionId: "sess-1", capability: "cap-1" },
            });
            assert.ok(
                view
                    .text()
                    .includes(
                        "Machine settings, host-key trust, or access changed. The terminal session was closed.",
                    ),
            );

            // Re-open and verify unmount teardown.
            (findById(view.tree(), "rm-terminal-confirm").props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (findButton(view.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            const secondSignal = mock.readCalls[1]!.signal!;

            view.unmount();
            assert.equal(secondSignal.aborted, true);
            assert.equal(mock.closeCalls.length, 2);
            await flushMicrotasks();
            assert.equal(view.updatesAfterUnmount(), 0);
        } finally {
            view.unmount();
        }
    });

    test("remote exit drains empty cursor, stops polling, reports Ended status, and disables input while keeping output", async () => {
        const mock = createMockApi();
        const view = mountView(mod.TerminalView, {
            api: mock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-exit",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (findById(view.tree(), "rm-terminal-confirm").props.onChange as (e: unknown) => void)({
                currentTarget: { checked: true },
            });
            (findButton(view.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            assert.equal(mock.readCalls.length, 1);
            mock.readCalls[0]!.deferred.resolve({
                text: "goodbye\n",
                nextSeq: 1,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(
                mock.readCalls.length,
                2,
                "issues immediate drain read after non-empty exit chunk",
            );
            assert.deepEqual(mock.readCalls[1]!.body, {
                sessionId: "sess-1",
                capability: "cap-1",
                afterSeq: 1,
                waitMs: 0,
            });
            assert.ok(
                treeText([findByTestId(view.tree(), "terminal-status")]).includes(
                    "Draining final output",
                ),
            );
            assert.equal(findById(view.tree(), "rm-terminal-input").props.disabled, true);
            assert.equal(findButton(view.tree(), "Resize").props.disabled, true);

            mock.readCalls[1]!.deferred.resolve({
                text: "",
                nextSeq: 1,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(mock.readCalls.length, 2, "polling stops once drain cursor proves empty");
            assert.ok(
                treeText([findByTestId(view.tree(), "terminal-status")]).includes("Ended (exit 0)"),
            );
            assert.ok(treeText([findByTestId(view.tree(), "terminal-output")]).includes("goodbye"));
            assert.equal(findById(view.tree(), "rm-terminal-input").props.disabled, true);
            assert.equal(findButton(view.tree(), "Resize").props.disabled, true);
            assert.equal(mock.closeCalls.length, 0);
        } finally {
            view.unmount();
        }
    });

    test("drains multi-page ~40 KiB final output after closed: true from readTerminal and openTerminal", async () => {
        const page1 = "A".repeat(16_384);
        const page2 = "B".repeat(16_384);
        const page3 = "C".repeat(8_192);
        const expectedTotal = page1 + page2 + page3;

        // Case 1: closed: true arrives on readTerminal with 3 pages (16 + 16 + 8 KiB = 40 KiB).
        const readMock = createMockApi();
        const readView = mountView(mod.TerminalView, {
            api: readMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-drain-read",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(readView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(readView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            assert.equal(readMock.readCalls.length, 1);
            readMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: page1,
                nextSeq: 16_384,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(readMock.readCalls.length, 2);
            assert.equal(readMock.readCalls[1]!.body.afterSeq, 16_384);
            assert.equal(readMock.readCalls[1]!.body.waitMs, 0);
            assert.equal(findButton(readView.tree(), "Open terminal").props.disabled, true);
            assert.equal(findById(readView.tree(), "rm-terminal-confirm").props.disabled, true);

            readMock.readCalls[1]!.deferred.resolve({
                ok: true,
                output: page2,
                nextSeq: 32_768,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(readMock.readCalls.length, 3);
            assert.equal(readMock.readCalls[2]!.body.afterSeq, 32_768);
            assert.equal(readMock.readCalls[2]!.body.waitMs, 0);

            readMock.readCalls[2]!.deferred.resolve({
                ok: true,
                output: page3,
                nextSeq: 40_960,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(readMock.readCalls.length, 4);
            assert.equal(readMock.readCalls[3]!.body.afterSeq, 40_960);
            assert.equal(readMock.readCalls[3]!.body.waitMs, 0);

            readMock.readCalls[3]!.deferred.resolve({
                ok: true,
                output: "",
                nextSeq: 40_960,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(readMock.readCalls.length, 4);
            assert.equal(
                treeText([findByTestId(readView.tree(), "terminal-output")]),
                expectedTotal,
            );
            assert.equal(expectedTotal.length, 40_960);
            assert.ok(
                treeText([findByTestId(readView.tree(), "terminal-status")]).includes(
                    "Ended (exit 0)",
                ),
            );
            assert.equal(readMock.closeCalls.length, 0);
        } finally {
            readView.unmount();
        }

        // Case 2: closed: true returned directly from openTerminal with remaining pages buffered.
        const openMock = createMockApi();

        openMock.setOpenImpl(async () => ({
            ok: true,
            sessionId: "sess-fast",
            capability: "cap-fast",
            cols: 80,
            rows: 24,
            cwd: "/srv/app",
            output: page1,
            nextSeq: 16_384,
            truncated: false,
            closed: true,
            exitCode: 0,
        }));

        const openView = mountView(mod.TerminalView, {
            api: openMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-drain-open",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(openView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(openView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            assert.equal(openMock.readCalls.length, 1);
            assert.deepEqual(openMock.readCalls[0]!.body, {
                sessionId: "sess-fast",
                capability: "cap-fast",
                afterSeq: 16_384,
                waitMs: 0,
            });
            assert.equal(findById(openView.tree(), "rm-terminal-input").props.disabled, true);
            assert.ok(
                treeText([findByTestId(openView.tree(), "terminal-status")]).includes(
                    "Draining final output",
                ),
            );

            openMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: page2,
                nextSeq: 32_768,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            openMock.readCalls[1]!.deferred.resolve({
                ok: true,
                output: page3,
                nextSeq: 40_960,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            openMock.readCalls[2]!.deferred.resolve({
                ok: true,
                output: "",
                nextSeq: 40_960,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(openMock.readCalls.length, 3);
            assert.equal(
                treeText([findByTestId(openView.tree(), "terminal-output")]),
                expectedTotal,
            );
            assert.ok(
                treeText([findByTestId(openView.tree(), "terminal-status")]).includes(
                    "Ended (exit 0)",
                ),
            );
        } finally {
            openView.unmount();
        }
    });

    test("drain stops bounded and non-spinning on truncated empty cursor, stagnant seq, and iteration cap", async () => {
        // Subcase A: truncated empty cursor stops immediately without extra reads.
        const truncMock = createMockApi();
        const truncView = mountView(mod.TerminalView, {
            api: truncMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-trunc",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(truncView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(truncView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            truncMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: "",
                nextSeq: 65_536,
                truncated: true,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(truncMock.readCalls.length, 1);
            assert.ok(
                treeText([findByTestId(truncView.tree(), "terminal-status")]).includes(
                    "Ended (exit 0)",
                ),
            );
        } finally {
            truncView.unmount();
        }

        // Subcase B: non-advancing nextSeq during drain stops immediately.
        const stuckMock = createMockApi();
        const stuckView = mountView(mod.TerminalView, {
            api: stuckMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-stuck",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(stuckView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(stuckView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            stuckMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: "part1",
                nextSeq: 5,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(stuckMock.readCalls.length, 2);
            stuckMock.readCalls[1]!.deferred.resolve({
                ok: true,
                output: "stagnant",
                nextSeq: 5,
                truncated: false,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(stuckMock.readCalls.length, 2);
            assert.ok(
                treeText([findByTestId(stuckView.tree(), "terminal-status")]).includes(
                    "Ended (exit 0)",
                ),
            );
        } finally {
            stuckView.unmount();
        }

        // Subcase C: misbehaving server advancing forever stops strictly at MAX_DRAIN_READS.
        const capMock = createMockApi();
        const capView = mountView(mod.TerminalView, {
            api: capMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-cap",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(capView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(capView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            for (let i = 0; i <= mod.MAX_DRAIN_READS; i += 1) {
                assert.equal(capMock.readCalls.length, i + 1);
                capMock.readCalls[i]!.deferred.resolve({
                    ok: true,
                    output: "x",
                    nextSeq: i + 1,
                    truncated: true,
                    closed: true,
                    exitCode: 0,
                });
                await flushMicrotasks();
            }

            assert.equal(capMock.readCalls.length, mod.MAX_DRAIN_READS + 1);
            assert.ok(
                treeText([findByTestId(capView.tree(), "terminal-status")]).includes(
                    "Ended (exit 0)",
                ),
            );
        } finally {
            capView.unmount();
        }
    });

    test("transient read failure closes remote PTY before dropping, separates confirmed vs unconfirmed close, blocks concurrent reopen, avoids duplicate close, and never leaks capability", async () => {
        // Case 1: Read rejection -> closeTerminal in-flight blocks reopen, then confirms close.
        const capConfirmed = "secret-cap-confirmed-999";
        const confirmedMock = createMockApi();
        const pendingClose = deferred<Record<string, unknown>>();

        confirmedMock.setOpenImpl(async () => ({
            sessionId: "sess-err-1",
            capability: capConfirmed,
            cols: 80,
            rows: 24,
            cwd: "/srv/app",
        }));
        confirmedMock.setCloseImpl(() => pendingClose.promise);

        const confirmedView = mountView(mod.TerminalView, {
            api: confirmedMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-err-1",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(confirmedView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(confirmedView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            assert.equal(confirmedMock.readCalls.length, 1);
            confirmedMock.readCalls[0]!.deferred.reject(
                new Error(`502 Bad Gateway (${capConfirmed})`),
            );
            await flushMicrotasks();

            // Best-effort closeTerminal invoked immediately with exact handle before dropping ownership.
            assert.equal(confirmedMock.closeCalls.length, 1);
            assert.deepEqual(confirmedMock.closeCalls[0], {
                id: "lab",
                body: { sessionId: "sess-err-1", capability: capConfirmed },
            });
            assert.ok(
                treeText([findByTestId(confirmedView.tree(), "terminal-status")]).includes(
                    "Closing",
                ),
            );
            assert.equal(
                findById(confirmedView.tree(), "rm-terminal-confirm").props.disabled,
                true,
            );
            assert.equal(findButton(confirmedView.tree(), "Open terminal").props.disabled, true);
            assert.equal(findById(confirmedView.tree(), "rm-terminal-input").props.disabled, true);
            assert.equal(findButton(confirmedView.tree(), "Closing…").props.disabled, true);

            // Forced concurrent open click while close is in-flight must not start a reopen.
            (findButton(confirmedView.tree(), "Open terminal").props.onClick as () => void)();
            assert.equal(confirmedMock.openCalls.length, 1);
            assertNoCapabilityLeaked(
                confirmedView.tree(),
                capConfirmed,
                "in-flight read-error close",
            );

            pendingClose.resolve({ ok: true, closed: true });
            await flushMicrotasks();

            const confirmedStatus = treeText([
                findByTestId(confirmedView.tree(), "terminal-status"),
            ]);

            assert.ok(confirmedStatus.includes("Closed"));
            assert.equal(confirmedStatus.toLowerCase().includes("unconfirmed"), false);
            assert.ok(confirmedView.text().includes("502 Bad Gateway ([redacted])"));
            assertNoCapabilityLeaked(
                confirmedView.tree(),
                capConfirmed,
                "confirmed read-error close",
            );

            // Subsequent manual Close, context change, and unmount must NOT duplicate closeTerminal.
            (findButton(confirmedView.tree(), "Close terminal").props.onClick as () => void)();
            await flushMicrotasks();
            confirmedView.rerender({ contextKey: "ctx-err-1b" });
            confirmedView.unmount();
            assert.equal(confirmedMock.closeCalls.length, 1);
        } finally {
            pendingClose.resolve({ ok: true, closed: true });
            confirmedView.unmount();
        }

        // Case 2: Read failure (ok: false) + closeTerminal rejection -> clearly unconfirmed state, no false Closed.
        const capUnconfirmed = "secret-cap-unconfirmed-888";
        const unconfirmedMock = createMockApi();

        unconfirmedMock.setOpenImpl(async () => ({
            sessionId: "sess-err-2",
            capability: capUnconfirmed,
            cols: 80,
            rows: 24,
            cwd: "/srv/app",
        }));
        unconfirmedMock.setCloseImpl(async () => {
            throw new Error(`network down for ${capUnconfirmed}`);
        });

        const unconfirmedView = mountView(mod.TerminalView, {
            api: unconfirmedMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-err-2",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(unconfirmedView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(unconfirmedView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            unconfirmedMock.readCalls[0]!.deferred.resolve({
                ok: false,
                error: `read failure ${capUnconfirmed}`,
            });
            await flushMicrotasks();

            assert.equal(unconfirmedMock.closeCalls.length, 1);
            assert.deepEqual(unconfirmedMock.closeCalls[0], {
                id: "lab",
                body: { sessionId: "sess-err-2", capability: capUnconfirmed },
            });

            const unconfirmedStatus = treeText([
                findByTestId(unconfirmedView.tree(), "terminal-status"),
            ]);

            assert.ok(unconfirmedStatus.includes("Polling stopped"));
            assert.ok(unconfirmedStatus.includes("remote close unconfirmed"));
            assert.equal(unconfirmedStatus.includes("Closed"), false);
            assert.ok(unconfirmedView.text().includes("was not confirmed"));
            assert.equal(
                findById(unconfirmedView.tree(), "rm-terminal-input").props.disabled,
                true,
            );
            assertNoCapabilityLeaked(
                unconfirmedView.tree(),
                capUnconfirmed,
                "unconfirmed read-error close",
            );

            // Manual Close, context change, and unmount must NOT duplicate closeTerminal.
            (findButton(unconfirmedView.tree(), "Close terminal").props.onClick as () => void)();
            await flushMicrotasks();
            assert.equal(unconfirmedMock.closeCalls.length, 1);
            assert.ok(
                treeText([findByTestId(unconfirmedView.tree(), "terminal-status")]).includes(
                    "remote close unconfirmed",
                ),
            );

            unconfirmedView.rerender({ contextKey: "ctx-err-2b" });
            unconfirmedView.unmount();
            assert.equal(unconfirmedMock.closeCalls.length, 1);
        } finally {
            unconfirmedView.unmount();
        }

        // Case 3: Unmount while read-error close is still in-flight -> single close call, 0 updates after unmount.
        const inflightMock = createMockApi();
        const inflightClose = deferred<Record<string, unknown>>();

        inflightMock.setCloseImpl(() => inflightClose.promise);

        const inflightView = mountView(mod.TerminalView, {
            api: inflightMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-err-3",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(inflightView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(inflightView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            inflightMock.readCalls[0]!.deferred.reject(new Error("transient read error"));
            await flushMicrotasks();

            assert.equal(inflightMock.closeCalls.length, 1);
            inflightView.unmount();
            assert.equal(inflightMock.closeCalls.length, 1, "unmount reuses in-flight close");

            inflightClose.resolve({ ok: true, closed: true });
            await flushMicrotasks();
            assert.equal(inflightView.updatesAfterUnmount(), 0);
        } finally {
            inflightClose.resolve({ ok: true, closed: true });
            inflightView.unmount();
        }
    });

    test("context change, guest revocation, and unmount abort exit drain immediately without further reads or rendering", async () => {
        // Subcase A: contextKey changes mid-drain.
        const ctxMock = createMockApi();
        const ctxView = mountView(mod.TerminalView, {
            api: ctxMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-drain-a",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(ctxView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(ctxView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            ctxMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: "page-1\n",
                nextSeq: 7,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(ctxMock.readCalls.length, 2);
            const drainSignal = ctxMock.readCalls[1]!.signal!;

            ctxView.rerender({ contextKey: "ctx-drain-b" });
            await flushMicrotasks();

            assert.equal(drainSignal.aborted, true);
            assert.equal(
                ctxMock.readCalls.length,
                2,
                "no further drain reads after context change",
            );
            assert.equal(ctxMock.closeCalls.length, 1);
            assert.ok(
                ctxView
                    .text()
                    .includes(
                        "Machine settings, host-key trust, or access changed. The terminal session was closed.",
                    ),
            );
        } finally {
            ctxView.unmount();
        }

        // Subcase B: owner revoked to guest mid-drain (even without contextKey prop changing).
        const revokeMock = createMockApi();
        const revokeView = mountView(mod.TerminalView, {
            api: revokeMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-static",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(revokeView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(revokeView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            revokeMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: "page-1\n",
                nextSeq: 7,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(revokeMock.readCalls.length, 2);
            const drainSignal = revokeMock.readCalls[1]!.signal!;

            revokeView.setUser({ id: "owner-1", role: "guest" });
            await flushMicrotasks();

            assert.equal(drainSignal.aborted, true);
            assert.equal(
                revokeMock.readCalls.length,
                2,
                "no further drain reads after guest revocation",
            );
            assert.equal(revokeMock.closeCalls.length, 1);
            assert.equal(findById(revokeView.tree(), "rm-terminal-confirm").props.disabled, true);
            assert.equal(findButton(revokeView.tree(), "Open terminal").props.disabled, true);

            revokeView.unmount();
            assert.equal(revokeMock.closeCalls.length, 1);
        } finally {
            revokeView.unmount();
        }

        // Subcase C: unmount mid-drain.
        const unmountMock = createMockApi();
        const unmountView = mountView(mod.TerminalView, {
            api: unmountMock.api,
            machine: SAMPLE_MACHINE,
            contextKey: "ctx-unmount",
            canOpen: true,
            onBack: () => {},
        });

        try {
            (
                findById(unmountView.tree(), "rm-terminal-confirm").props.onChange as (
                    e: unknown,
                ) => void
            )({ currentTarget: { checked: true } });
            (findButton(unmountView.tree(), "Open terminal").props.onClick as () => void)();
            await flushMicrotasks();

            unmountMock.readCalls[0]!.deferred.resolve({
                ok: true,
                output: "page-1\n",
                nextSeq: 7,
                closed: true,
                exitCode: 0,
            });
            await flushMicrotasks();

            assert.equal(unmountMock.readCalls.length, 2);
            const drainSignal = unmountMock.readCalls[1]!.signal!;

            unmountView.unmount();
            await flushMicrotasks();

            assert.equal(drainSignal.aborted, true);
            assert.equal(unmountMock.readCalls.length, 2);
            assert.equal(unmountMock.closeCalls.length, 1);
            assert.equal(unmountView.updatesAfterUnmount(), 0);
        } finally {
            unmountView.unmount();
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

describe("TerminalView private Chromium E2E", { skip: e2eSkip }, () => {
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
    const serverRequests: { method: string; url: string; status: number }[] = [];

    function countRequests(method: string, path: string, status?: number): number {
        return serverRequests.filter(
            (r) =>
                r.method === method &&
                r.url === path &&
                (status === undefined || r.status === status),
        ).length;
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

    before(async () => {
        const started = await startSshdOrSkip({ baseDir: root });

        if (started.skip !== undefined || started.fixture === undefined) {
            runtimeSkip = started.skip ?? "sshd fixture unavailable";

            return;
        }

        sshd = started.fixture;
        app = await openApp(scriptedModel(), join(root, "term-ui-data"));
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

        const addRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines",
            {
                id: "termbox",
                name: "Terminal Box",
                mode: "managed",
                host: "127.0.0.1",
                port: sshd.port,
                user: userInfo().username,
                identityFile: sshd.userKeyFile,
            },
        );

        assert.equal(addRes.status, 200);
        const scanRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/termbox/scan",
            {},
        );

        assert.equal(scanRes.status, 200);
        const acceptRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/termbox/accept",
            { token: scanRes.data.token },
        );

        assert.equal(acceptRes.status, 200);
        const testRes = await apiJson(
            app.config.ownerToken,
            "POST",
            "/api/x/remote-machines/machines/termbox/test",
            {},
        );

        assert.equal(testRes.status, 200);
        assert.equal(testRes.data.ok, true);

        ownerBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "term-owner-browser-")),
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
            window.__termSpy = { errors: [], fetches: [] };
            window.addEventListener("error", (e) => window.__termSpy.errors.push(String(e.message || e.error)));
            window.addEventListener("unhandledrejection", (e) => window.__termSpy.errors.push(String(e.reason)));
            const origFetch = window.fetch.bind(window);
            window.fetch = (input, init) => {
                const raw = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url ?? "");
                window.__termSpy.fetches.push(new URL(raw, window.location.href).href);
                return origFetch(input, init);
            };
        `);

        guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "term-guest-browser-")),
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
        pocketServer?.closeAllConnections();
        pocketServer?.close();
        await app?.close();
        await sshd?.stop();
        cleanUp();
    });

    test(
        "mobile 390x844 and desktop 1440x900: zero pre-confirm open, live inert shell echo, resize, and clean close",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const page = ownerPage!;

            await page.setViewport(MOBILE);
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
                const btn = [...document.querySelectorAll("button")].find((b) => b.textContent.includes("Machines"));
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `
                        const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                            li.textContent.includes("Terminal Box"),
                        );
                        return JSON.stringify(Boolean(row && [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "More" && !b.disabled)));
                        `,
                    ),
                "More button on Terminal Box",
                15_000,
            );
            await page.evaluate(`
                const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                    li.textContent.includes("Terminal Box"),
                );
                const btn = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "More");
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `
                        const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                            li.textContent.includes("Terminal Box"),
                        );
                        return JSON.stringify(Boolean(row && [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Terminal" && !b.disabled)));
                        `,
                    ),
                "Terminal button on Terminal Box",
                15_000,
            );
            await page.evaluate(`
                const row = [...document.querySelectorAll(".rm-sheet .rm-ssh-item")].find((li) =>
                    li.textContent.includes("Terminal Box"),
                );
                const btn = [...row.querySelectorAll("button")].find((b) => b.textContent.trim() === "Terminal");
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify(document.querySelector('[data-testid="terminal-view"]') !== null)`,
                    ),
                "TerminalView subview",
                10_000,
            );

            await new Promise((resolve) => setTimeout(resolve, 300));
            assert.equal(
                countRequests("POST", "/api/x/remote-machines/machines/termbox/terminal/open"),
                0,
                "zero terminal open requests before confirmation",
            );

            const preConfirm = await inPage<{
                docScrollWidth: number;
                sheetScrollWidth: number;
                sheetClientWidth: number;
                minButtonHeight: number;
                inputDisabled: boolean;
                openDisabled: boolean;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                const buttons = [...sheet.querySelectorAll("button")].filter((b) => {
                    const r = b.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                });
                const openBtn = [...sheet.querySelectorAll("button")].find((b) => b.textContent.trim() === "Open terminal");
                const input = sheet.querySelector("#rm-terminal-input");
                return JSON.stringify({
                    docScrollWidth: document.documentElement.scrollWidth,
                    sheetScrollWidth: sheet.scrollWidth,
                    sheetClientWidth: sheet.clientWidth,
                    minButtonHeight: buttons.length > 0 ? Math.min(...buttons.map((b) => b.getBoundingClientRect().height)) : 0,
                    inputDisabled: Boolean(input && input.disabled),
                    openDisabled: Boolean(openBtn && openBtn.disabled),
                });
                `,
            );

            assert.ok(preConfirm.docScrollWidth <= 390);
            assert.ok(preConfirm.sheetScrollWidth <= preConfirm.sheetClientWidth + 1);
            assert.ok(preConfirm.minButtonHeight >= 39.5);
            assert.equal(preConfirm.inputDisabled, true);
            assert.equal(preConfirm.openDisabled, true);

            // Confirm and open terminal.
            await page.evaluate(`
                document.querySelector("#rm-terminal-confirm").click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `
                        const btn = [...document.querySelectorAll(".rm-sheet button")].find((b) => b.textContent.trim() === "Open terminal");
                        return JSON.stringify(Boolean(btn && !btn.disabled));
                        `,
                    ),
                "enabled Open terminal button",
                10_000,
            );
            await page.evaluate(`
                const btn = [...document.querySelectorAll(".rm-sheet button")].find((b) => b.textContent.trim() === "Open terminal");
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `
                        const input = document.querySelector("#rm-terminal-input");
                        return JSON.stringify(Boolean(input && !input.disabled));
                        `,
                    ),
                "live terminal input enabled",
                15_000,
            );

            // Send harmless printf command containing HTML/script payload and verify inert output.
            const command = `printf 'TERM_%s_${E2E_XSS_PAYLOAD}\\n' OK`;

            await page.evaluate(`
                const input = document.querySelector("#rm-terminal-input");
                input.value = ${JSON.stringify(command)};
                input.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await page.evaluate(`
                const btn = document.querySelector('[data-testid="terminal-input-form"] button[type="submit"]');
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify((document.querySelector('[data-testid="terminal-output"]')?.textContent ?? "").includes("TERM_OK_"))`,
                    ),
                "inert TERM_OK_ output in terminal",
                15_000,
            );

            const outputReport = await inPage<{
                outputText: string;
                xssUndefined: boolean;
                anchors: number;
                hrefs: number;
                iframes: number;
                scripts: number;
                sheetScrollWidth: number;
                sheetClientWidth: number;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                const out = sheet.querySelector('[data-testid="terminal-output"]');
                return JSON.stringify({
                    outputText: out ? out.textContent : "",
                    xssUndefined: window.__termXss === undefined,
                    anchors: sheet.querySelectorAll("a").length,
                    hrefs: sheet.querySelectorAll("[href]").length,
                    iframes: sheet.querySelectorAll("iframe").length,
                    scripts: sheet.querySelectorAll("script").length,
                    sheetScrollWidth: sheet.scrollWidth,
                    sheetClientWidth: sheet.clientWidth,
                });
                `,
            );

            assert.ok(outputReport.outputText.includes(`TERM_OK_${E2E_XSS_PAYLOAD}`));
            assert.equal(outputReport.xssUndefined, true);
            assert.equal(outputReport.anchors, 0);
            assert.equal(outputReport.hrefs, 0);
            assert.equal(outputReport.iframes, 0);
            assert.equal(outputReport.scripts, 0);
            assert.ok(outputReport.sheetScrollWidth <= outputReport.sheetClientWidth + 1);

            // Desktop 1440x900 layout + resize + clean close.
            await page.setViewport(DESKTOP);
            const desktopReport = await inPage<{
                sheetScrollWidth: number;
                sheetClientWidth: number;
            }>(
                page,
                `
                const sheet = document.querySelector(".rm-sheet");
                return JSON.stringify({ sheetScrollWidth: sheet.scrollWidth, sheetClientWidth: sheet.clientWidth });
                `,
            );

            assert.ok(desktopReport.sheetScrollWidth <= desktopReport.sheetClientWidth + 1);

            await page.evaluate(`
                const cols = document.querySelector("#rm-terminal-cols");
                const rows = document.querySelector("#rm-terminal-rows");
                cols.value = "100";
                cols.dispatchEvent(new Event("input", { bubbles: true }));
                rows.value = "30";
                rows.dispatchEvent(new Event("input", { bubbles: true }));
            `);
            await page.evaluate(`
                const btn = [...document.querySelectorAll(".rm-sheet button")].find((b) => b.textContent.trim() === "Resize");
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `return JSON.stringify((document.querySelector('[data-testid="terminal-status"]')?.textContent ?? "").includes("100×30"))`,
                    ),
                "terminal resized to 100x30",
                10_000,
            );
            assert.ok(
                countRequests(
                    "POST",
                    "/api/x/remote-machines/machines/termbox/terminal/resize",
                    200,
                ) >= 1,
            );

            await page.evaluate(`
                const btn = [...document.querySelectorAll(".rm-sheet button")].find((b) => b.textContent.trim() === "Close terminal");
                btn.click();
            `);
            await until(
                async () =>
                    await inPage<boolean>(
                        page,
                        `
                        const input = document.querySelector("#rm-terminal-input");
                        const box = document.querySelector("#rm-terminal-confirm");
                        return JSON.stringify(Boolean(input && input.disabled && box && !box.checked));
                        `,
                    ),
                "terminal closed cleanly",
                10_000,
            );
            assert.ok(
                countRequests(
                    "POST",
                    "/api/x/remote-machines/machines/termbox/terminal/close",
                    200,
                ) >= 1,
            );

            const spy = await inPage<{ errors: string[]; fetches: string[] }>(
                page,
                `return JSON.stringify(window.__termSpy)`,
            );

            assert.deepEqual(spy.errors, []);

            for (const url of spy.fetches) {
                assert.ok(url.startsWith(`${base}/`) || url === base, `unexpected fetch: ${url}`);
            }
        },
    );

    test(
        "guest Chromium session sees no Machines/Terminal controls and direct POST is rejected",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const page = guestPage!;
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
                hasTerminalControls: boolean;
            }>(
                page,
                `
                const buttons = [...document.querySelectorAll("button")];
                return JSON.stringify({
                    hasMachinesButton: buttons.some((b) => b.textContent.includes("Machines")),
                    hasRmSheet: document.querySelector(".rm-sheet") !== null,
                    hasTerminalControls:
                        document.querySelector('[data-testid="terminal-view"]') !== null ||
                        document.querySelector("#rm-terminal-input") !== null,
                });
                `,
            );

            assert.equal(guestDom.hasMachinesButton, false);
            assert.equal(guestDom.hasRmSheet, false);
            assert.equal(guestDom.hasTerminalControls, false);

            const directRes = await apiJson(
                guestToken,
                "POST",
                "/api/x/remote-machines/machines/termbox/terminal/open",
                { confirmed: true, cols: 80, rows: 24 },
            );

            assert.ok(
                directRes.status === 403 || directRes.status === 404,
                `expected 403 or 404 for guest terminal open, got HTTP ${directRes.status}`,
            );
        },
    );
});
