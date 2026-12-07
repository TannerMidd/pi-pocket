// Browser-module contract, XSS/plain-text rendering (rule 24), state-machine controls,
// token-only host-key accept (rule 3), and calm audit fallback tests for the Machines sheet.
import assert from "node:assert/strict";
import { test } from "node:test";
import htm from "htm";
import { h, type VNode } from "preact";

const html = (
    htm as unknown as {
        bind: (
            fn: typeof h,
        ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
    }
).bind(h);

interface ApiCallRecord {
    readonly path: string;
    readonly body: unknown;
    readonly options: { method?: string; signal?: AbortSignal } | undefined;
}

interface HookInstance {
    readonly states: unknown[];
    readonly refs: { current: unknown }[];
    readonly memos: { deps: unknown[] | undefined; value: unknown }[];
    readonly effects: {
        deps: unknown[] | undefined;
        cleanup?: () => void;
    }[];
}

interface ResolvedNode {
    readonly type: string;
    readonly props: Record<string, unknown>;
    readonly children: ResolvedChild[];
}

type ResolvedChild = ResolvedNode | string;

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

/**
 * Lightweight Preact-compatible renderer for testing extension browser modules in Node without a
 * DOM: supports `useState`, `useEffect`, `useMemo`, `useRef`, async effects, and button clicks.
 */
function createPocketHarness(
    apiHandler: (
        path: string,
        body: unknown,
        options?: { method?: string; signal?: AbortSignal },
    ) => unknown | Promise<unknown>,
) {
    const sheets: Record<string, unknown>[] = [];
    const menus: Record<string, unknown>[] = [];
    const launchers: Record<string, unknown>[] = [];
    const styles: string[] = [];
    const disposes: (() => void)[] = [];
    const eventHandlers = new Map<string, Set<(data?: unknown) => void>>();
    const apiCalls: ApiCallRecord[] = [];
    const openedConversations: (number | string)[] = [];
    let sheetCloseCount = 0;
    let backLayer: { open: boolean; close: () => void } = { open: false, close: () => {} };

    const instances = new Map<string, HookInstance>();
    let activeInstance: HookInstance | null = null;
    let stateIdx = 0;
    let refIdx = 0;
    let memoIdx = 0;
    let effectIdx = 0;
    let pendingEffects: (() => void)[] = [];
    let dirty = false;

    const pocket = {
        html,
        useState(initial: unknown) {
            const inst = activeInstance!;
            const slot = stateIdx++;

            if (!(slot in inst.states)) {
                inst.states[slot] =
                    typeof initial === "function" ? (initial as () => unknown)() : initial;
            }

            const setState = (next: unknown) => {
                const value =
                    typeof next === "function"
                        ? (next as (prev: unknown) => unknown)(inst.states[slot])
                        : next;

                if (!Object.is(inst.states[slot], value)) {
                    inst.states[slot] = value;
                    dirty = true;
                }
            };

            return [inst.states[slot], setState];
        },
        useRef(initial: unknown) {
            const inst = activeInstance!;
            const slot = refIdx++;

            if (!(slot in inst.refs)) {
                inst.refs[slot] = { current: initial };
            }

            return inst.refs[slot];
        },
        useMemo(factory: () => unknown, deps?: unknown[]) {
            const inst = activeInstance!;
            const slot = memoIdx++;
            const prev = inst.memos[slot];

            if (prev === undefined || depsChanged(prev.deps, deps)) {
                const value = factory();

                inst.memos[slot] = { deps, value };

                return value;
            }

            return prev.value;
        },
        useEffect(effect: () => unknown, deps?: unknown[]) {
            const inst = activeInstance!;
            const slot = effectIdx++;
            const prev = inst.effects[slot];

            if (prev === undefined || depsChanged(prev.deps, deps)) {
                const entry = prev ?? { deps: undefined };

                inst.effects[slot] = entry;
                pendingEffects.push(() => {
                    entry.cleanup?.();
                    entry.deps = deps;
                    const cleanup = effect();

                    entry.cleanup =
                        typeof cleanup === "function" ? (cleanup as () => void) : undefined;
                });
            }
        },
        Loader: ({ label }: { label?: string }) => html`<span class="loader">${label}</span>`,
        Switch: ({
            on,
            label,
            onChange,
        }: {
            on: boolean;
            label: string;
            onChange: (next: boolean) => void;
        }) =>
            html`<button
                type="button"
                role="switch"
                aria-label=${label}
                aria-checked=${on ? "true" : "false"}
                onClick=${() => onChange(!on)}
            >
                ${on ? "On" : "Off"}
            </button>`,
        formatAgo: (at: number) => `ago(${at})`,
        useBack: (open: boolean, close: () => void) => {
            backLayer = { open: Boolean(open), close };
        },
        style: (path: string) => {
            styles.push(path);
        },
        api: async (
            path: string,
            body?: unknown,
            options?: { method?: string; signal?: AbortSignal },
        ) => {
            apiCalls.push({ path, body, options });

            return await apiHandler(path, body, options);
        },
        notify: () => {},
        on: (event: string, listener: (data?: unknown) => void) => {
            let set = eventHandlers.get(event);

            if (set === undefined) {
                set = new Set();
                eventHandlers.set(event, set);
            }

            set.add(listener);

            return () => {
                set?.delete(listener);
            };
        },
        onDispose: (fn: () => void) => {
            disposes.push(fn);
        },
        openConversation: (id: number | string) => {
            openedConversations.push(id);
        },
        closeSheet: () => {
            sheetCloseCount += 1;
        },
        menu: (spec: Record<string, unknown>) => {
            menus.push(spec);
        },
        launcher: (spec: Record<string, unknown>) => {
            launchers.push(spec);
        },
        sheet: (spec: Record<string, unknown>) => {
            sheets.push(spec);
        },
    };

    function resolveNode(node: unknown, path: string, mountedKeys: Set<string>): ResolvedChild[] {
        if (node === null || node === undefined || typeof node === "boolean") {
            return [];
        }

        if (typeof node === "string" || typeof node === "number") {
            return [String(node)];
        }

        if (Array.isArray(node)) {
            const out: ResolvedChild[] = [];

            for (let i = 0; i < node.length; i += 1) {
                out.push(...resolveNode(node[i], `${path}.${i}`, mountedKeys));
            }

            return out;
        }

        if (typeof node === "object" && "type" in node && "props" in node) {
            const vnode = node as { type: unknown; props: Record<string, unknown>; key?: unknown };

            if (typeof vnode.type === "function") {
                const key = `${path}:${vnode.type.name || "anon"}:${String(vnode.key ?? "")}`;

                mountedKeys.add(key);

                let inst = instances.get(key);

                if (inst === undefined) {
                    inst = { states: [], refs: [], memos: [], effects: [] };
                    instances.set(key, inst);
                }

                const prevInst = activeInstance;
                const prevS = stateIdx;
                const prevR = refIdx;
                const prevM = memoIdx;
                const prevE = effectIdx;

                activeInstance = inst;
                stateIdx = 0;
                refIdx = 0;
                memoIdx = 0;
                effectIdx = 0;

                let rendered: unknown;

                try {
                    rendered = (vnode.type as (props: Record<string, unknown>) => unknown)(
                        vnode.props ?? {},
                    );
                } finally {
                    activeInstance = prevInst;
                    stateIdx = prevS;
                    refIdx = prevR;
                    memoIdx = prevM;
                    effectIdx = prevE;
                }

                return resolveNode(rendered, `${key}>`, mountedKeys);
            }

            const type = typeof vnode.type === "string" ? vnode.type : "fragment";
            const children = resolveNode(vnode.props?.children, `${path}.c`, mountedKeys);

            return [{ type, props: vnode.props ?? {}, children }];
        }

        return [];
    }

    function render(
        component: (props: Record<string, unknown>) => unknown,
        props = {},
    ): ResolvedChild[] {
        let tree: ResolvedChild[] = [];

        for (let pass = 0; pass < 10; pass += 1) {
            dirty = false;
            pendingEffects = [];
            const mountedKeys = new Set<string>();

            tree = resolveNode(h(component as never, props), "root", mountedKeys);

            // Clean up unmounted child component instances.
            for (const [key, inst] of [...instances.entries()]) {
                if (!mountedKeys.has(key)) {
                    for (const effect of inst.effects) {
                        effect.cleanup?.();
                    }

                    instances.delete(key);
                }
            }

            const effectsToRun = pendingEffects.splice(0);

            for (const run of effectsToRun) {
                run();
            }

            if (!dirty) {
                break;
            }
        }

        return tree;
    }

    async function flush(component: (props: Record<string, unknown>) => unknown, props = {}) {
        let tree = render(component, props);

        for (let i = 0; i < 6; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 10));
            tree = render(component, props);
        }

        return tree;
    }

    function unmountAll() {
        for (const inst of instances.values()) {
            for (const effect of inst.effects) {
                effect.cleanup?.();
            }
        }

        instances.clear();
    }

    function emitEvent(event: string, data?: unknown) {
        for (const listener of [...(eventHandlers.get(event) ?? [])]) {
            listener(data);
        }
    }

    function disposeAll() {
        unmountAll();

        for (const fn of disposes.splice(0)) {
            fn();
        }
    }

    return {
        pocket,
        sheets,
        menus,
        launchers,
        styles,
        apiCalls,
        openedConversations,
        get sheetCloseCount() {
            return sheetCloseCount;
        },
        get backLayer() {
            return backLayer;
        },
        render,
        flush,
        unmountAll,
        emitEvent,
        disposeAll,
    };
}

function collectText(nodes: ResolvedChild | ResolvedChild[]): string {
    const list = Array.isArray(nodes) ? nodes : [nodes];
    const parts: string[] = [];

    for (const item of list) {
        if (typeof item === "string") {
            parts.push(item);
        } else {
            parts.push(collectText(item.children));
        }
    }

    return parts.join(" ").replace(/\s+/g, " ").trim();
}

function walkNodes(
    nodes: ResolvedChild | ResolvedChild[],
    visit: (node: ResolvedNode) => void,
): void {
    const list = Array.isArray(nodes) ? nodes : [nodes];

    for (const item of list) {
        if (typeof item !== "string") {
            visit(item);
            walkNodes(item.children, visit);
        }
    }
}

function findButtons(tree: ResolvedChild[], label?: string): ResolvedNode[] {
    const matches: ResolvedNode[] = [];

    walkNodes(tree, (node) => {
        if (node.type !== "button") {
            return;
        }

        if (label === undefined || collectText(node) === label) {
            matches.push(node);
        }
    });

    return matches;
}

const moduleUrl = new URL("../src/server/extensions/remote-machines/index.js", import.meta.url)
    .href;

test("Start here waits for child navigation and uses the resolved folder", async () => {
    const { FolderPickerView } = await import(new URL("./views.js", moduleUrl).href);
    const harness = createPocketHarness(() => ({}));
    const starts: string[] = [];
    const child = Promise.withResolvers<{ path: string; folders: never[] }>();
    const props = {
        pocket: harness.pocket,
        machine: { id: "dev", name: "Dev", platform: { home: "/home/dev" } },
        api: {
            listFolders: async (_id: string, path: string) =>
                path === "/home/dev" ? { path, folders: [{ name: "project" }] } : child.promise,
            startSession: async (_id: string, path: string) => {
                starts.push(path);

                return { id: 1 };
            },
        },
    };

    try {
        const parent = await harness.flush(FolderPickerView, props);

        (findButtons(parent, "project")[0]!.props.onClick as () => void)();

        const pending = findButtons(harness.render(FolderPickerView, props), "Start here")[0]!;

        assert.equal(pending.props.disabled, true);
        (pending.props.onClick as () => void)();
        assert.deepEqual(starts, []);
        child.resolve({ path: "/projects/canonical", folders: [] });

        const ready = findButtons(await harness.flush(FolderPickerView, props), "Start here")[0]!;

        assert.equal(ready.props.disabled, false);
        (ready.props.onClick as () => void)();
        assert.deepEqual(starts, ["/projects/canonical"]);
    } finally {
        harness.disposeAll();
    }
});

test("contract: registers sheet, menu, launcher, style, and loads nothing until sheet opens", async () => {
    const mod = (await import(moduleUrl)) as {
        pocketApi: number;
        default: (pocket: Record<string, unknown>) => void;
    };

    assert.equal(mod.pocketApi, 2);

    const harness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path === "pockets") {
            return { pockets: [] };
        }

        return {};
    });

    try {
        mod.default(harness.pocket);
        await new Promise((resolve) => setTimeout(resolve, 15));

        assert.deepEqual(harness.styles, ["style.css"]);
        assert.equal(harness.sheets.length, 1);
        assert.equal(harness.sheets[0]!.id, "machines");
        assert.equal(harness.sheets[0]!.title, "Machines");
        assert.equal(harness.menus.length, 1);
        assert.equal(harness.menus[0]!.id, "machines");
        assert.equal(harness.menus[0]!.sheet, "machines");
        assert.equal(harness.launchers.length, 1);
        assert.equal(harness.launchers[0]!.sheet, "machines");

        // Zero API calls before the sheet opens, even when `changed` fires while closed.
        assert.equal(harness.apiCalls.length, 0);
        harness.emitEvent("changed");
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(harness.apiCalls.length, 0);

        // Opening the sheet fetches both `machines` and `pockets`.
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;

        await harness.flush(Sheet, { close: () => {} });
        assert.ok(harness.apiCalls.some((c) => c.path === "machines"));
        assert.ok(harness.apiCalls.some((c) => c.path === "pockets"));

        // `changed` while open reloads both sections.
        const countOpen = harness.apiCalls.length;

        harness.emitEvent("changed");
        await harness.flush(Sheet, { close: () => {} });
        assert.ok(harness.apiCalls.length >= countOpen + 2);

        // Closing the sheet stops reloading on `changed`.
        harness.unmountAll();
        const countClosed = harness.apiCalls.length;

        harness.emitEvent("changed");
        await new Promise((resolve) => setTimeout(resolve, 15));
        assert.equal(harness.apiCalls.length, countClosed);
    } finally {
        harness.disposeAll();
    }
});

test("rule 24: XSS payloads and escape sequences render strictly as plain text across list, key review, folders, and activity", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };
    const payload = "<img src=x onerror=alert(1)>\x1b[31mRED\x1b[0m";

    const hostileMachine = {
        id: "evil",
        name: payload,
        mode: "managed",
        host: payload,
        enabled: true,
        key: "accepted",
        fingerprints: [{ type: "ssh-ed25519", sha256: `SHA256:${payload}` }],
        route: ["evil"],
        unavailable: null,
        sessions: 2,
        platform: { platform: "linux", arch: "x64", home: "/srv/app" },
        log: [`stderr ${payload}`],
    };
    const changedMachine = {
        id: "changed-box",
        name: `Changed ${payload}`,
        mode: "managed",
        host: "changed.example",
        enabled: true,
        key: "changed",
        fingerprints: [{ type: "ssh-ed25519", sha256: `SHA256:${payload}` }],
        route: ["changed-box"],
        unavailable: `Key mismatch: ${payload}`,
        sessions: 0,
        log: [],
    };

    const harness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [hostileMachine, changedMachine],
                ssh: { version: `OpenSSH_10.1p1 ${payload}`, state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path === "pockets") {
            return { pockets: [] };
        }

        if (path.startsWith("machines/evil/folders")) {
            return {
                path: "/srv/app",
                parent: "/srv",
                folders: [{ name: payload }],
            };
        }

        if (path.startsWith("audit?")) {
            return {
                records: [
                    {
                        at: 1700000000000,
                        kind: "bash",
                        machine: "evil",
                        by: { id: "u1", name: payload },
                        folder: "/srv/app",
                        subject: payload,
                        exitCode: 0,
                        error: payload,
                    },
                ],
            };
        }

        return {};
    });

    function assertSafeTree(tree: ResolvedChild[], label: string) {
        let foundImg = false;
        let foundDangerous = false;
        const machineLinks: unknown[] = [];

        walkNodes(tree, (node) => {
            if (node.type === "img") {
                foundImg = true;
            }

            if ("dangerouslySetInnerHTML" in node.props) {
                foundDangerous = true;
            }

            if (node.type === "a") {
                machineLinks.push(node.props.href);
            }
        });

        assert.equal(foundImg, false, `${label}: must not render <img> element`);
        assert.equal(foundDangerous, false, `${label}: must not use dangerouslySetInnerHTML`);
        assert.deepEqual(
            machineLinks,
            [],
            `${label}: must not render any <a> href built from machine data`,
        );
    }

    try {
        mod.default(harness.pocket);
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;

        // 1. Main list view
        const listTree = await harness.flush(Sheet, { close: () => {} });

        assertSafeTree(listTree, "main list");
        const listText = collectText(listTree);

        assert.ok(listText.includes(payload), "hostile machine text must appear verbatim as text");
        assert.ok(listText.includes("Host key changed"));

        // 2. Folder picker view
        const startBtn = findButtons(listTree, "Start a session")[0];

        assert.ok(startBtn !== undefined, "expected Start a session button");
        (startBtn.props.onClick as () => void)();
        const folderTree = await harness.flush(Sheet, { close: () => {} });

        assertSafeTree(folderTree, "folder picker");
        assert.ok(collectText(folderTree).includes(payload));

        // Return to list, open Activity view
        (findButtons(folderTree, "Back")[0]!.props.onClick as () => void)();
        const backList = await harness.flush(Sheet, { close: () => {} });
        const activityBtn = findButtons(backList, "Activity")[0];

        assert.ok(activityBtn !== undefined, "expected Activity button");
        (activityBtn.props.onClick as () => void)();
        const activityTree = await harness.flush(Sheet, { close: () => {} });

        assertSafeTree(activityTree, "activity view");
        const activityText = collectText(activityTree);

        assert.ok(activityText.includes(`stderr ${payload}`), "log line must appear as text");
        assert.ok(activityText.includes(payload), "audit record must appear as text");

        // Return to list, open Changed host key view
        (findButtons(activityTree, "Back")[0]!.props.onClick as () => void)();
        const backList2 = await harness.flush(Sheet, { close: () => {} });
        const forgetBtn = findButtons(backList2, "Forget the old key")[0];

        assert.ok(forgetBtn !== undefined, "expected Forget the old key button");
        (forgetBtn.props.onClick as () => void)();
        const changedTree = await harness.flush(Sheet, { close: () => {} });

        assertSafeTree(changedTree, "changed key view");
        assert.ok(collectText(changedTree).includes(`SHA256:${payload}`));
    } finally {
        harness.disposeAll();
    }
});

test("states: buttons and controls match no-key, ready, changed, off, ssh-unsupported, and jumps-disallowed", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };

    // Case 1: four machine states side by side (no-key, ready, changed, off)
    const stateHarness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "nokey",
                        name: "No Key Box",
                        mode: "managed",
                        host: "10.0.0.1",
                        enabled: true,
                        key: "none",
                        fingerprints: [],
                        route: ["nokey"],
                        unavailable: "The host key is not trusted yet.",
                        sessions: 0,
                        log: [],
                    },
                    {
                        id: "ready",
                        name: "Ready Box",
                        mode: "managed",
                        host: "10.0.0.2",
                        user: "alice",
                        port: 2222,
                        enabled: true,
                        key: "accepted",
                        fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:ok" }],
                        route: ["ready"],
                        unavailable: null,
                        sessions: 1,
                        platform: { platform: "linux", arch: "x64", home: "/home/alice" },
                        log: [],
                    },
                    {
                        id: "changed",
                        name: "Changed Box",
                        mode: "managed",
                        host: "10.0.0.3",
                        enabled: true,
                        key: "changed",
                        fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:old" }],
                        route: ["changed"],
                        unavailable: "Host key changed",
                        sessions: 0,
                        log: [],
                    },
                    {
                        id: "offbox",
                        name: "Off Box",
                        mode: "managed",
                        host: "10.0.0.4",
                        enabled: false,
                        key: "accepted",
                        fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:off" }],
                        route: ["offbox"],
                        unavailable: 'Remote machine "offbox" is turned off.',
                        sessions: 0,
                        log: [],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        return { pockets: [] };
    });

    try {
        mod.default(stateHarness.pocket);
        const Sheet = stateHarness.sheets[0]!.component as (
            props: Record<string, unknown>,
        ) => unknown;
        const tree = await stateHarness.flush(Sheet, { close: () => {} });

        const rows = new Map<string, ResolvedNode>();

        walkNodes(tree, (node) => {
            if (node.type === "li" && String(node.props.class ?? "").includes("rm-ssh-item")) {
                const text = collectText(node);

                for (const name of ["No Key Box", "Ready Box", "Changed Box", "Off Box"]) {
                    if (text.includes(name)) {
                        rows.set(name, node);
                    }
                }
            }
        });

        // no key -> Check host key, NO Start a session
        const noKeyRow = rows.get("No Key Box")!;

        assert.ok(findButtons([noKeyRow], "Check host key").length === 1);
        assert.equal(findButtons([noKeyRow], "Start a session").length, 0);
        assert.ok(collectText(noKeyRow).includes("Not accepted yet"));

        // ready -> Start a session, Ready · linux x64, endpoint alice@10.0.0.2:2222
        const readyRow = rows.get("Ready Box")!;

        assert.ok(findButtons([readyRow], "Start a session").length === 1);
        assert.ok(collectText(readyRow).includes("Ready · linux x64"));
        assert.ok(collectText(readyRow).includes("alice@10.0.0.2:2222"));

        // changed -> Forget the old key, NO Accept, NO Start a session
        const changedRow = rows.get("Changed Box")!;

        assert.ok(findButtons([changedRow], "Forget the old key").length === 1);
        assert.equal(findButtons([changedRow], "Accept this key").length, 0);
        assert.equal(findButtons([changedRow], "Start a session").length, 0);
        assert.ok(collectText(changedRow).includes("Host key changed"));

        // off -> Turn on, NO Start a session
        const offRow = rows.get("Off Box")!;

        assert.ok(findButtons([offRow], "Turn on").length === 1);
        assert.equal(findButtons([offRow], "Start a session").length, 0);
        assert.ok(collectText(offRow).includes("Off"));
    } finally {
        stateHarness.disposeAll();
    }

    // Case 2: ssh unsupported -> NO Add machine button
    const unsupportedHarness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [],
                ssh: {
                    version: "OpenSSH_8.2p1",
                    state: "unsupported",
                    advice: "Upgrade OpenSSH to 9.9p2+ or 10.1+.",
                },
                jump: { allowed: true },
                problems: [],
            };
        }

        return { pockets: [] };
    });

    try {
        mod.default(unsupportedHarness.pocket);
        const Sheet = unsupportedHarness.sheets[0]!.component as (
            props: Record<string, unknown>,
        ) => unknown;
        const tree = await unsupportedHarness.flush(Sheet, { close: () => {} });

        assert.equal(findButtons(tree, "Add machine").length, 0, "unsupported ssh must hide Add");
        assert.ok(collectText(tree).includes("OpenSSH_8.2p1"));
        assert.ok(collectText(tree).includes("Upgrade OpenSSH"));
    } finally {
        unsupportedHarness.disposeAll();
    }

    // Case 3: jumps not allowed -> no "Jump through" select and no "Use my SSH config" switch
    const noJumpHarness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "bastion",
                        name: "Bastion",
                        mode: "managed",
                        host: "bastion.example",
                        enabled: true,
                        key: "accepted",
                        fingerprints: [],
                        route: ["bastion"],
                        unavailable: null,
                        sessions: 0,
                        log: [],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: {
                    allowed: false,
                    reason: "Data folder path contains spaces; ProxyJump and SSH config mode are disabled.",
                },
                problems: [],
            };
        }

        return { pockets: [] };
    });

    try {
        mod.default(noJumpHarness.pocket);
        const Sheet = noJumpHarness.sheets[0]!.component as (
            props: Record<string, unknown>,
        ) => unknown;
        const listTree = await noJumpHarness.flush(Sheet, { close: () => {} });

        assert.ok(collectText(listTree).includes("Data folder path contains spaces"));
        (findButtons(listTree, "Add machine")[0]!.props.onClick as () => void)();
        const formTree = await noJumpHarness.flush(Sheet, { close: () => {} });
        const formText = collectText(formTree);

        assert.equal(
            formText.includes("Jump through"),
            false,
            "must hide Jump through when disallowed",
        );
        assert.equal(
            formText.includes("Use my SSH config"),
            false,
            "must hide Use my SSH config when disallowed",
        );

        let foundSelect = false;

        walkNodes(formTree, (node) => {
            if (node.type === "select") {
                foundSelect = true;
            }
        });
        assert.equal(foundSelect, false, "must not render Jump through <select>");
    } finally {
        noJumpHarness.disposeAll();
    }
});

test("rule 3: accepting a host key sends only { token } and nothing else", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };

    const harness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "dev",
                        name: "Dev Box",
                        mode: "managed",
                        host: "dev.example",
                        enabled: true,
                        key: "none",
                        fingerprints: [],
                        route: ["dev"],
                        unavailable: "Not trusted yet",
                        sessions: 0,
                        log: [],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path === "machines/dev/scan") {
            return {
                token: "scan-token-abc123",
                fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:abc123fingerprint" }],
                route: [{ id: "dev", name: "Dev Box", host: "dev.example" }],
                command: "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
            };
        }

        if (path === "machines/dev/accept") {
            return {
                ok: true,
                fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:abc123fingerprint" }],
            };
        }

        return { pockets: [] };
    });

    try {
        mod.default(harness.pocket);
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;
        const listTree = await harness.flush(Sheet, { close: () => {} });

        (findButtons(listTree, "Check host key")[0]!.props.onClick as () => void)();
        const scanTree = await harness.flush(Sheet, { close: () => {} });
        const scanText = collectText(scanTree);

        assert.ok(scanText.includes("SHA256:abc123fingerprint"));
        assert.ok(scanText.includes("ssh-ed25519"));
        assert.ok(scanText.includes("not proof by itself"));
        assert.ok(scanText.includes("Other ways"));

        const acceptBtn = findButtons(scanTree, "Accept this key")[0];

        assert.ok(acceptBtn !== undefined, "expected Accept this key button");
        (acceptBtn.props.onClick as () => void)();
        await harness.flush(Sheet, { close: () => {} });

        const acceptCalls = harness.apiCalls.filter((c) => c.path === "machines/dev/accept");

        assert.equal(acceptCalls.length, 1);
        assert.deepEqual(acceptCalls[0]!.body, { token: "scan-token-abc123" });
        assert.deepEqual(Object.keys(acceptCalls[0]!.body as Record<string, unknown>), ["token"]);
        assert.equal(acceptCalls[0]!.options?.method, "POST");
    } finally {
        harness.disposeAll();
    }
});

test("activity view handles missing audit route (404) calmly and still displays recent connection logs", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };

    const harness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "box",
                        name: "Box",
                        mode: "managed",
                        host: "box.example",
                        enabled: true,
                        key: "accepted",
                        fingerprints: [],
                        route: ["box"],
                        unavailable: null,
                        sessions: 0,
                        log: ["connected to box.example"],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path.startsWith("audit?")) {
            const err = new Error("Not found") as Error & { status?: number };

            err.status = 404;

            throw err;
        }

        return { pockets: [] };
    });

    try {
        mod.default(harness.pocket);
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;
        const listTree = await harness.flush(Sheet, { close: () => {} });

        (findButtons(listTree, "Activity")[0]!.props.onClick as () => void)();
        const activityTree = await harness.flush(Sheet, { close: () => {} });
        const text = collectText(activityTree);

        assert.ok(text.includes("Activity log is not available yet."));
        assert.ok(text.includes("connected to box.example"));
    } finally {
        harness.disposeAll();
    }
});

test("U4, U5, U6, U7, U8: ISO audit rows, subview focus, useBack, muted-to-warn SSH config, and folder truncated flag", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };
    const isoAt = "2026-12-07T01:02:03.000Z";
    const expectedMs = Date.parse(isoAt);
    let folderResponse: {
        path: string;
        parent: string | null;
        folders: { name: string }[];
        truncated?: boolean;
    } = {
        path: "/srv",
        parent: "/",
        folders: [{ name: "a" }, { name: "b" }],
        truncated: true,
    };

    const harness = createPocketHarness((path) => {
        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "box",
                        name: "Box",
                        mode: "managed",
                        host: "box.example",
                        enabled: true,
                        key: "accepted",
                        fingerprints: [],
                        route: ["box"],
                        unavailable: null,
                        sessions: 0,
                        platform: { platform: "linux", arch: "x64", home: "/srv" },
                        log: [],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path.startsWith("audit?")) {
            return {
                records: [
                    {
                        at: isoAt,
                        kind: "exec",
                        machine: "box",
                        folder: "/srv",
                        subject: "uname -a",
                        exitCode: 0,
                    },
                ],
            };
        }

        if (path.startsWith("machines/box/folders")) {
            return folderResponse;
        }

        return { pockets: [] };
    });

    try {
        mod.default(harness.pocket);
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;
        const listTree = await harness.flush(Sheet, { close: () => {} });

        assert.ok(collectText(listTree).includes("Other Pi Pockets"));
        assert.equal(harness.backLayer.open, false);

        // U5 + U6 + U7: Open Add machine -> hides Other Pi Pockets, activates useBack, warning starts muted.
        (findButtons(listTree, "Add machine")[0]!.props.onClick as () => void)();
        const addTree = await harness.flush(Sheet, { close: () => {} });

        assert.equal(
            collectText(addTree).includes("Other Pi Pockets"),
            false,
            "U5: subview must hide Other Pi Pockets",
        );
        assert.equal(harness.backLayer.open, true, "U6: subview must register useBack(true, ...)");

        let warnClassOff = "";

        walkNodes(addTree, (node) => {
            if (node.type === "p" && collectText(node).includes("local sessions can edit it")) {
                warnClassOff = String(node.props.class ?? "");
            }
        });
        assert.equal(warnClassOff, "small muted", "U7: SSH config warning must be muted while off");

        // Toggle "Use my SSH config" switch on -> warning changes to rm-warn.
        let switchBtn: ResolvedNode | undefined;

        walkNodes(addTree, (node) => {
            if (node.type === "button" && node.props.role === "switch") {
                switchBtn = node;
            }
        });
        assert.ok(switchBtn !== undefined, "expected Use my SSH config switch");
        (switchBtn.props.onClick as () => void)();
        const addOnTree = await harness.flush(Sheet, { close: () => {} });
        let warnClassOn = "";

        walkNodes(addOnTree, (node) => {
            if (node.type === "p" && collectText(node).includes("local sessions can edit it")) {
                warnClassOn = String(node.props.class ?? "");
            }
        });
        assert.equal(
            warnClassOn,
            "small rm-warn",
            "U7: SSH config warning must use rm-warn when on",
        );

        // Trigger useBack close -> returns to list and restores Other Pi Pockets.
        harness.backLayer.close();
        const backTree = await harness.flush(Sheet, { close: () => {} });

        assert.equal(harness.backLayer.open, false);
        assert.ok(collectText(backTree).includes("Other Pi Pockets"));

        // U4: Activity renders ISO time via formatAgo (with full title), "Pi Pocket" when no `by`,
        // kind+subject on line 2, folder + exit 0 on line 3.
        (findButtons(backTree, "Activity")[0]!.props.onClick as () => void)();
        const actTree = await harness.flush(Sheet, { close: () => {} });
        let auditRow: ResolvedNode | undefined;

        walkNodes(actTree, (node) => {
            if (node.type === "li" && String(node.props.class ?? "").includes("rm-audit-row")) {
                auditRow = node;
            }
        });
        assert.ok(auditRow !== undefined, "expected audit row");
        const rowDivs = auditRow.children.filter(
            (child): child is ResolvedNode => typeof child !== "string" && child.type === "div",
        );

        assert.equal(rowDivs.length, 3, "U4: audit row should have 3 calm lines");
        assert.ok(
            collectText(rowDivs[0]!).includes(`ago(${expectedMs})`),
            "line 1 has formatAgo time",
        );
        assert.ok(
            collectText(rowDivs[0]!).includes("Pi Pocket"),
            "line 1 defaults actor to Pi Pocket",
        );
        assert.ok(
            collectText(rowDivs[1]!).includes("exec · uname -a"),
            "line 2 has kind and subject",
        );
        assert.ok(collectText(rowDivs[2]!).includes("/srv"), "line 3 has folder");
        assert.ok(collectText(rowDivs[2]!).includes("exit 0"), "line 3 has exit result");

        let timeTitle = "";

        walkNodes(rowDivs[0]!, (node) => {
            if (node.type === "span" && typeof node.props.title === "string") {
                timeTitle = node.props.title;
            }
        });
        assert.ok(timeTitle.length > 0, "U4: time span must include full time title tooltip");

        // Close Activity via useBack, then test U8 (folder picker truncated boolean + fallback).
        harness.backLayer.close();
        const listAgain = await harness.flush(Sheet, { close: () => {} });

        (findButtons(listAgain, "Start a session")[0]!.props.onClick as () => void)();
        const truncTrueTree = await harness.flush(Sheet, { close: () => {} });

        assert.ok(
            collectText(truncTrueTree).includes("More folders exist; type a path below."),
            "U8: truncated=true must show truncation notice",
        );

        // truncated=false must NOT show notice even with 500 folders.
        folderResponse = {
            path: "/srv",
            parent: "/",
            folders: Array.from({ length: 500 }, (_, i) => ({ name: `dir-${i}` })),
            truncated: false,
        };
        (findButtons(truncTrueTree, "Refresh")[0]!.props.onClick as () => void)();
        const truncFalseTree = await harness.flush(Sheet, { close: () => {} });

        assert.equal(
            collectText(truncFalseTree).includes("More folders exist"),
            false,
            "U8: truncated=false must not show truncation notice",
        );

        // Missing truncated field falls back to >= 500.
        folderResponse = {
            path: "/srv",
            parent: "/",
            folders: Array.from({ length: 500 }, (_, i) => ({ name: `dir-${i}` })),
        };
        (findButtons(truncFalseTree, "Refresh")[0]!.props.onClick as () => void)();
        const fallbackTree = await harness.flush(Sheet, { close: () => {} });

        assert.ok(
            collectText(fallbackTree).includes("More folders exist; type a path below."),
            "U8: missing truncated field should fall back to >= 500",
        );
    } finally {
        harness.disposeAll();
    }
});

test("host-key helpers: known_hosts copy (including 404), SSH CA trust, and ca=true row display", async () => {
    const mod = (await import(moduleUrl)) as {
        default: (pocket: Record<string, unknown>) => void;
    };

    function assertSafeTree(tree: ResolvedChild[], label: string) {
        walkNodes(tree, (node) => {
            assert.notEqual(node.type, "img", `${label}: must not render <img>`);
            assert.equal(
                "dangerouslySetInnerHTML" in node.props,
                false,
                `${label}: must not use dangerouslySetInnerHTML`,
            );
        });
    }

    let knownHosts404 = true;
    const calls: { path: string; body: unknown; method: string | undefined }[] = [];
    const harness = createPocketHarness((path, body, options) => {
        calls.push({ path, body, method: options?.method as string | undefined });

        if (path === "machines") {
            return {
                machines: [
                    {
                        id: "box",
                        name: "Build Box",
                        mode: "managed",
                        host: "build.example.net",
                        enabled: true,
                        key: "none",
                        ca: false,
                        fingerprints: [],
                        route: ["box"],
                        unavailable: "The host key is not trusted yet.",
                        sessions: 0,
                        log: [],
                    },
                    {
                        id: "cabox",
                        name: "CA Box",
                        mode: "managed",
                        host: "ca.example.net",
                        enabled: true,
                        key: "accepted",
                        ca: true,
                        fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:ca-root-fp-123" }],
                        route: ["cabox"],
                        unavailable: null,
                        sessions: 0,
                        platform: { platform: "linux", arch: "x64", home: "/home/bot" },
                        log: [],
                    },
                ],
                ssh: { version: "OpenSSH_10.1p1", state: "ok", advice: null },
                jump: { allowed: true },
                problems: [],
            };
        }

        if (path === "machines/box/scan") {
            return {
                token: "scan-tok-1",
                fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:scanned-fp" }],
                route: [{ id: "box", name: "Build Box", host: "build.example.net" }],
                command: "ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub",
            };
        }

        if (path === "machines/box/known-hosts") {
            if (knownHosts404) {
                const err = new Error(
                    "No matching host keys were found in your known_hosts file.",
                ) as Error & { status: number };

                err.status = 404;

                throw err;
            }

            return {
                token: "kh-tok-42",
                lines: 2,
                fingerprints: [
                    { type: "ssh-ed25519", sha256: "SHA256:kh-ed25519" },
                    { type: "ssh-rsa", sha256: "SHA256:kh-rsa" },
                ],
            };
        }

        if (path === "machines/box/accept") {
            return { ok: true, fingerprints: [] };
        }

        if (path === "machines/box/ca") {
            return {
                token: "ca-tok-99",
                type: "ssh-ed25519",
                fingerprint: "SHA256:ca-inspected-fp",
            };
        }

        if (path === "machines/box/ca/accept") {
            return {
                ok: true,
                type: "ssh-ed25519",
                fingerprint: "SHA256:ca-inspected-fp",
                fingerprints: [{ type: "ssh-ed25519", sha256: "SHA256:ca-inspected-fp" }],
            };
        }

        return { pockets: [] };
    });

    try {
        mod.default(harness.pocket);
        const Sheet = harness.sheets[0]!.component as (props: Record<string, unknown>) => unknown;
        const listTree = await harness.flush(Sheet, { close: () => {} });

        // Machine row with ca: true shows CA label and CA fingerprint as plain text.
        const listText = collectText(listTree);

        assert.ok(listText.includes("Trusted through a certificate authority"));
        assert.ok(listText.includes("SHA256:ca-root-fp-123"));
        assertSafeTree(listTree, "machine list with ca=true");

        // Open HostKeyView for Build Box.
        (findButtons(listTree, "Check host key")[0]!.props.onClick as () => void)();
        const keyTree = await harness.flush(Sheet, { close: () => {} });

        // 1. Copy from my known_hosts -> 404 shows calm message.
        const khBtn = findButtons(keyTree, "Copy from my known_hosts")[0];

        assert.ok(khBtn !== undefined, "expected Copy from my known_hosts button");
        (khBtn.props.onClick as () => void)();
        const kh404Tree = await harness.flush(Sheet, { close: () => {} });

        assert.ok(
            collectText(kh404Tree).includes(
                "No matching host keys were found in your known_hosts file.",
            ),
            "404 known_hosts lookup should show calm message",
        );

        // 2. Copy from my known_hosts -> success shows count + fingerprints; accept sends ONLY { token }.
        knownHosts404 = false;
        (findButtons(kh404Tree, "Copy from my known_hosts")[0]!.props.onClick as () => void)();
        const khFoundTree = await harness.flush(Sheet, { close: () => {} });
        const khText = collectText(khFoundTree);

        assert.ok(khText.includes("Found 2 keys in your known_hosts file."));
        assert.ok(khText.includes("SHA256:kh-ed25519"));
        assert.ok(khText.includes("SHA256:kh-rsa"));
        assertSafeTree(khFoundTree, "known_hosts review");

        const acceptKhBtn = findButtons(khFoundTree, "Accept these keys")[0];

        assert.ok(acceptKhBtn !== undefined, "expected Accept these keys button");
        (acceptKhBtn.props.onClick as () => void)();
        await harness.flush(Sheet, { close: () => {} });

        const acceptCall = calls.find((c) => c.path === "machines/box/accept");

        assert.ok(acceptCall !== undefined);
        assert.deepEqual(acceptCall.body, { token: "kh-tok-42" });

        // 3. Re-open Check host key and use "Trust an SSH certificate authority".
        const listTree2 = await harness.flush(Sheet, { close: () => {} });

        (findButtons(listTree2, "Check host key")[0]!.props.onClick as () => void)();
        const keyTree2 = await harness.flush(Sheet, { close: () => {} });

        (
            findButtons(keyTree2, "Trust an SSH certificate authority")[0]!.props
                .onClick as () => void
        )();
        const caFormTree = await harness.flush(Sheet, { close: () => {} });
        const caFormText = collectText(caFormTree);

        assert.ok(caFormText.includes("pocket-box"), "CA help text must mention pocket-<id>");
        assert.ok(
            caFormText.includes("ssh-keygen -s ca_key"),
            "CA help text must show ssh-keygen signing example",
        );

        let textarea: ResolvedNode | undefined;

        walkNodes(caFormTree, (node) => {
            if (node.type === "textarea") {
                textarea = node;
            }
        });
        assert.ok(textarea !== undefined, "expected CA public key textarea");
        (textarea.props.onInput as (ev: { currentTarget: { value: string } }) => void)({
            currentTarget: { value: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAITestCaKey" },
        });
        const caTypedTree = await harness.flush(Sheet, { close: () => {} });

        (findButtons(caTypedTree, "Review CA key")[0]!.props.onClick as () => void)();
        const caReviewTree = await harness.flush(Sheet, { close: () => {} });
        const caReviewText = collectText(caReviewTree);

        assert.ok(caReviewText.includes("ssh-ed25519"));
        assert.ok(caReviewText.includes("SHA256:ca-inspected-fp"));
        assertSafeTree(caReviewTree, "CA review");

        (
            findButtons(caReviewTree, "Trust this certificate authority")[0]!.props
                .onClick as () => void
        )();
        await harness.flush(Sheet, { close: () => {} });

        const caAcceptCall = calls.find((c) => c.path === "machines/box/ca/accept");

        assert.ok(caAcceptCall !== undefined);
        assert.deepEqual(caAcceptCall.body, { token: "ca-tok-99" });
    } finally {
        harness.disposeAll();
    }
});
