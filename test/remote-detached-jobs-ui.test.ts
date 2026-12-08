// Unit and private Chromium E2E tests for the owner-only DetachedJobsView subview.
// Part A uses mocked Preact VNodes; Part B uses a real loopback sshd + disposable fake systemctl
// script (never touching real systemctl/systemd) and private Chromium at 390x844 and 1440x900.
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
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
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
const XSS =
    '<script>window.__jobXss=1;</script><a href="https://evil.example">x</a><iframe src="https://evil.example"></iframe>';
const html = (
    htm as unknown as {
        bind: (fn: typeof h) => (s: TemplateStringsArray, ...v: unknown[]) => VNode | VNode[];
    }
).bind(h);
const viewModuleUrl = new URL(
    "../src/server/extensions/remote-machines/detached-jobs-view.js",
    import.meta.url,
).href;

interface ViewMod {
    readonly validateDetachedJobUnitInput: (
        u: unknown,
    ) => { ok: true; unit: string } | { ok: false; error: string };
    readonly formatDetachedJobCount: (j: unknown) => string;
    readonly DetachedJobsView: (props: Record<string, unknown>) => VNode;
}
interface TreeNode {
    readonly type: string;
    readonly props: Record<string, unknown>;
    readonly children: (TreeNode | string)[];
}

function norm(node: unknown): (TreeNode | string)[] {
    if (node === null || node === undefined || typeof node === "boolean") {
        return [];
    }

    if (Array.isArray(node)) {
        return node.flatMap((c) => norm(c));
    }

    if (typeof node === "string" || typeof node === "number") {
        return [String(node)];
    }

    const v = node as { type?: unknown; props?: Record<string, unknown> };

    if (typeof v.type !== "string") {
        return [];
    }

    const props = { ...(v.props ?? {}) };
    const kids = props.children;

    delete props.children;

    return [{ type: v.type, props, children: norm(kids) }];
}

const textOf = (nodes: readonly (TreeNode | string)[]): string =>
    nodes.map((n) => (typeof n === "string" ? n : textOf(n.children))).join("");

function findAll(
    nodes: readonly (TreeNode | string)[],
    pred: (n: TreeNode) => boolean,
): TreeNode[] {
    const out: TreeNode[] = [];

    for (const n of nodes) {
        if (typeof n !== "string") {
            if (pred(n)) {
                out.push(n);
            }

            out.push(...findAll(n.children, pred));
        }
    }

    return out;
}

function btn(nodes: readonly (TreeNode | string)[], label: string): TreeNode {
    const m = findAll(nodes, (n) => n.type === "button" && textOf(n.children).trim() === label)[0];

    assert.ok(m !== undefined, `missing button "${label}"`);

    return m;
}

function byTid(nodes: readonly (TreeNode | string)[], id: string): TreeNode {
    const m = findAll(nodes, (n) => n.props["data-testid"] === id)[0];

    assert.ok(m !== undefined, `missing [data-testid="${id}"]`);

    return m;
}

function assertInert(nodes: readonly (TreeNode | string)[], ctx: string): void {
    assert.equal(
        findAll(nodes, (n) => n.type === "a" || n.type === "iframe" || n.type === "script").length,
        0,
        `${ctx}: tag`,
    );
    assert.equal(
        findAll(nodes, (n) => "href" in n.props || "dangerouslySetInnerHTML" in n.props).length,
        0,
        `${ctx}: prop`,
    );
}

function mountView(Component: ViewMod["DetachedJobsView"], initProps: Record<string, unknown>) {
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    const slots: { deps?: unknown[]; cleanup?: () => void }[][] = [[], []];
    let mounted = true;
    let busy = false;
    let dirty = false;
    let props = { ...initProps };
    let tree: (TreeNode | string)[] = [];
    let si = 0;
    let ri = 0;
    let ei = [0, 0];
    let queued: { idx: number; fn: () => void | (() => void); deps?: unknown[] }[][] = [[], []];

    const pocket = {
        html,
        user: { id: "owner-1", role: "owner" },
        formatAgo: () => "just now",
        useState(init: unknown) {
            const idx = si++;

            if (idx >= states.length) {
                states.push(typeof init === "function" ? (init as () => unknown)() : init);
            }

            const set = (next: unknown) => {
                if (!mounted) {
                    return;
                }

                const val =
                    typeof next === "function"
                        ? (next as (v: unknown) => unknown)(states[idx])
                        : next;

                if (Object.is(states[idx], val)) {
                    return;
                }

                states[idx] = val;

                if (busy) {
                    dirty = true;
                } else {
                    render();
                }
            };

            return [states[idx], set];
        },
        useRef(init: unknown) {
            const idx = ri++;

            if (idx >= refs.length) {
                refs.push({ current: init });
            }

            return refs[idx];
        },
        useLayoutEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
            queued[0]!.push({ idx: ei[0]!++, fn, deps }),
        useEffect: (fn: () => void | (() => void), deps?: unknown[]) =>
            queued[1]!.push({ idx: ei[1]!++, fn, deps }),
    };

    function render(): void {
        for (let pass = 0; mounted && pass < 12; pass += 1) {
            dirty = false;
            busy = true;
            si = ri = 0;
            ei = [0, 0];
            queued = [[], []];
            tree = norm(Component({ pocket, ...props }));

            for (const kind of [0, 1] as const) {
                for (const item of queued[kind]!) {
                    const prev = slots[kind]![item.idx];
                    const changed =
                        !prev ||
                        !prev.deps ||
                        !item.deps ||
                        prev.deps.length !== item.deps.length ||
                        prev.deps.some((v, i) => !Object.is(v, item.deps![i]));

                    if (changed) {
                        prev?.cleanup?.();
                        slots[kind]![item.idx] = { deps: item.deps };
                        const clean = item.fn();

                        slots[kind]![item.idx] = {
                            deps: item.deps,
                            cleanup: typeof clean === "function" ? clean : undefined,
                        };
                    }
                }
            }

            busy = false;

            if (!dirty) {
                break;
            }
        }
    }

    render();

    return {
        tree: () => tree,
        text: () => textOf(tree),
        rerender(next: Record<string, unknown>) {
            props = { ...props, ...next };
            render();
        },
        unmount() {
            mounted = false;

            for (const s of [...slots[0]!, ...slots[1]!]) {
                s?.cleanup?.();
            }
        },
    };
}

const flush = async () => {
    for (let i = 0; i < 8; i += 1) {
        await Promise.resolve();
    }
};

const MACHINE = {
    id: "lab",
    name: "Lab Box",
    enabled: true,
    key: "accepted",
    platform: { platform: "linux", arch: "x64" },
};
const snap = (
    activeState: string,
    subState: string,
    invocationId: string | null,
    unit = "inert-worker.service",
) => ({
    unit,
    manager: "systemd-user",
    loadState: "loaded",
    activeState,
    subState,
    result: "success",
    invocationId,
    observedAt: Date.now(),
});

function mockApi(over?: Partial<Record<string, (...a: unknown[]) => Promise<unknown>>>) {
    const calls: Record<string, unknown[][]> = {
        list: [],
        add: [],
        remove: [],
        status: [],
        start: [],
        stop: [],
    };

    const wrap =
        (k: string, def: (...a: unknown[]) => Promise<unknown>) =>
        (...a: unknown[]) => {
            calls[k]!.push(a);

            return (over?.[k] ?? def)(...a);
        };

    return {
        calls,
        api: {
            listDetachedJobs: wrap("list", async () => ({
                machineId: "lab",
                supported: true,
                unavailableReason: null,
                jobs: [
                    {
                        id: "worker",
                        name: "Worker",
                        manager: "systemd-user",
                        unit: "inert-worker.service",
                        freshness: "unknown",
                        lastKnown: null,
                    },
                ],
            })),
            addDetachedJob: wrap("add", async (_m, job) => ({ job })),
            removeDetachedJob: wrap("remove", async () => ({ ok: true, remoteUnchanged: true })),
            checkDetachedJobStatus: wrap("status", async () => ({
                ok: true,
                action: "status",
                machineId: "lab",
                jobId: "worker",
                unit: "inert-worker.service",
                freshness: "live",
                status: snap("inactive", "dead", null),
            })),
            startDetachedJob: wrap("start", async () => ({
                ok: true,
                action: "start",
                machineId: "lab",
                jobId: "worker",
                unit: "inert-worker.service",
                freshness: "live",
                status: snap("active", "running", "inv-live-9001"),
            })),
            stopDetachedJob: wrap("stop", async () => ({
                ok: true,
                action: "stop",
                machineId: "lab",
                jobId: "worker",
                unit: "inert-worker.service",
                freshness: "live",
                status: snap("inactive", "dead", null),
            })),
        },
    };
}

describe("DetachedJobsView unit", () => {
    let mod: ViewMod;

    before(async () => {
        mod = (await import(viewModuleUrl)) as ViewMod;
    });

    test("mount calls only listDetachedJobs (zero SSH) and distinguishes Unknown vs Last known", async () => {
        assert.deepEqual(mod.validateDetachedJobUnitInput("inert-worker.service"), {
            ok: true,
            unit: "inert-worker.service",
        });

        for (const bad of [
            "",
            "a@.service",
            "../a.service",
            "a..b.service",
            "a.timer",
            "-x.service",
        ]) {
            assert.equal(mod.validateDetachedJobUnitInput(bad).ok, false, bad);
        }

        assert.deepEqual(
            [
                mod.formatDetachedJobCount([]),
                mod.formatDetachedJobCount([{}]),
                mod.formatDetachedJobCount([{}, {}]),
            ],
            ["0 jobs", "1 job", "2 jobs"],
        );

        const mock = mockApi({
            list: async () => ({
                machineId: "lab",
                supported: true,
                unavailableReason: null,
                jobs: [
                    {
                        id: "u",
                        name: "Unchecked",
                        manager: "systemd-user",
                        unit: "alpha.service",
                        freshness: "unknown",
                        lastKnown: null,
                    },
                    {
                        id: "c",
                        name: "Cached",
                        manager: "systemd-user",
                        unit: "beta.service",
                        freshness: "last-known",
                        lastKnown: snap("active", "running", "inv-cached-1", "beta.service"),
                    },
                ],
            }),
        });
        const view = mountView(mod.DetachedJobsView, {
            api: mock.api,
            machine: MACHINE,
            contextKey: "c1",
            onBack: () => {},
        });

        try {
            await flush();
            assert.equal(mock.calls.list!.length, 1);
            assert.equal(
                mock.calls.status!.length + mock.calls.start!.length + mock.calls.stop!.length,
                0,
            );
            assert.ok(
                view.text().includes("systemctl --user") &&
                    view.text().includes("keep running if SSH drops"),
            );
            assert.deepEqual(
                findAll(view.tree(), (n) => n.props["data-testid"] === "job-freshness").map((n) =>
                    textOf(n.children).trim(),
                ),
                ["Unknown", "Last known"],
            );
            assert.ok(textOf([byTid(view.tree(), "job-last-known")]).includes("Cached state only"));
            assertInert(view.tree(), "mount");
        } finally {
            view.unmount();
        }
    });

    test("non-Linux supported=false renders Unavailable notice and disables controls", async () => {
        const mock = mockApi({
            list: async () => ({
                machineId: "mac",
                supported: false,
                unavailableReason: "Detached jobs require Linux with systemd --user.",
                jobs: [
                    {
                        id: "worker",
                        name: "Worker",
                        manager: "systemd-user",
                        unit: "inert-worker.service",
                        freshness: "unknown",
                        lastKnown: null,
                    },
                ],
            }),
        });
        const view = mountView(mod.DetachedJobsView, {
            api: mock.api,
            machine: { ...MACHINE, id: "mac", platform: { platform: "darwin" } },
            contextKey: "mac",
            onBack: () => {},
        });

        try {
            await flush();
            assert.ok(
                textOf([byTid(view.tree(), "detached-jobs-unavailable")]).includes(
                    "Linux with systemd --user",
                ),
            );
            assert.equal(btn(view.tree(), "Check status").props.disabled, true);
            assert.equal(btn(view.tree(), "Start").props.disabled, true);
            assert.equal(btn(view.tree(), "Stop").props.disabled, true);
        } finally {
            view.unmount();
        }
    });

    test("Start opens pinned confirmation, checkbox gates submit, Live shows invocationId, confirmation resets", async () => {
        const mock = mockApi();
        const view = mountView(mod.DetachedJobsView, {
            api: mock.api,
            machine: MACHINE,
            contextKey: "c1",
            onBack: () => {},
        });

        try {
            await flush();
            (btn(view.tree(), "Start").props.onClick as () => void)();
            assert.equal(mock.calls.start!.length, 0);
            assert.ok(
                textOf([byTid(view.tree(), "job-action-confirm")]).includes(
                    "Start inert-worker.service on Lab Box (lab) via systemctl --user",
                ),
            );
            assert.equal(btn(view.tree(), "Confirm start").props.disabled, true);
            (
                findAll(view.tree(), (n) => n.props.id === "rm-job-confirm-check")[0]!.props
                    .onChange as (e: unknown) => void
            )({ currentTarget: { checked: true } });
            assert.equal(btn(view.tree(), "Confirm start").props.disabled, false);
            (btn(view.tree(), "Confirm start").props.onClick as () => void)();
            await flush();

            assert.equal(mock.calls.start!.length, 1);
            assert.deepEqual(mock.calls.start![0]!.slice(0, 3), [
                "lab",
                "worker",
                {
                    confirmed: true,
                    machineId: "lab",
                    unit: "inert-worker.service",
                    action: "start",
                },
            ]);
            assert.equal(
                findAll(view.tree(), (n) => n.props["data-testid"] === "job-action-confirm").length,
                0,
            );
            assert.equal(textOf([byTid(view.tree(), "job-freshness")]).trim(), "Live");
            assert.equal(textOf([byTid(view.tree(), "job-invocation-id")]).trim(), "inv-live-9001");

            (btn(view.tree(), "Remove").props.onClick as () => void)();
            assert.ok(
                textOf([byTid(view.tree(), "job-remove-confirm")]).includes(
                    "removes it from Pi Pocket only. It does not stop or restart inert-worker.service",
                ),
            );
            view.rerender({ contextKey: "c2" });
            await flush();
            assert.equal(
                findAll(view.tree(), (n) => n.props["data-testid"] === "job-remove-confirm").length,
                0,
            );
            assert.equal(mock.calls.list!.length, 2);
        } finally {
            view.unmount();
        }
    });

    test("uncertain response shows Uncertain — check status, clears confirmation without retry, keeps Last known, allows Check status", async () => {
        const mock = mockApi({
            stop: async () => ({
                ok: false,
                action: "stop",
                kind: "uncertain",
                machineId: "lab",
                jobId: "worker",
                unit: "inert-worker.service",
                freshness: "unknown",
                reason: "SSH dropped before stop completed.",
                lastKnown: snap("active", "running", "inv-prev-42"),
                retrySafe: false,
            }),
        });
        const view = mountView(mod.DetachedJobsView, {
            api: mock.api,
            machine: MACHINE,
            contextKey: "c1",
            onBack: () => {},
        });

        try {
            await flush();
            (btn(view.tree(), "Stop").props.onClick as () => void)();
            (
                findAll(view.tree(), (n) => n.props.id === "rm-job-confirm-check")[0]!.props
                    .onChange as (e: unknown) => void
            )({ currentTarget: { checked: true } });
            (btn(view.tree(), "Confirm stop").props.onClick as () => void)();
            await flush();

            assert.equal(mock.calls.stop!.length, 1);
            assert.equal(
                findAll(view.tree(), (n) => n.props.id === "rm-job-confirm-check").length,
                0,
            );
            const warn = textOf([byTid(view.tree(), "job-uncertain-box")]);

            assert.ok(
                warn.includes("Uncertain — check status") &&
                    warn.includes("did not retry") &&
                    warn.includes("did not assume success"),
            );
            assert.ok(textOf([byTid(view.tree(), "job-last-known")]).includes("inv-prev-42"));
            (btn(view.tree(), "Check status").props.onClick as () => void)();
            await flush();
            assert.equal(mock.calls.status!.length, 1);
            assert.equal(textOf([byTid(view.tree(), "job-freshness")]).trim(), "Live");
        } finally {
            view.unmount();
        }
    });

    test("inert rendering keeps XSS payloads in job name, reason, and error strictly as plain text", async () => {
        const mock = mockApi({
            list: async () => ({
                machineId: "lab",
                supported: true,
                unavailableReason: null,
                jobs: [
                    {
                        id: "xss",
                        name: XSS,
                        manager: "systemd-user",
                        unit: "inert-worker.service",
                        freshness: "unknown",
                        lastKnown: null,
                    },
                ],
            }),
            status: async () => ({
                ok: false,
                action: "status",
                kind: "failed",
                machineId: "lab",
                jobId: "xss",
                unit: "inert-worker.service",
                freshness: "unknown",
                reason: `Err ${XSS}`,
                lastKnown: null,
                retrySafe: true,
            }),
            remove: async () => {
                throw new Error(`Throw ${XSS}`);
            },
        });
        const view = mountView(mod.DetachedJobsView, {
            api: mock.api,
            machine: MACHINE,
            contextKey: "xss",
            onBack: () => {},
        });

        try {
            await flush();
            (btn(view.tree(), "Check status").props.onClick as () => void)();
            await flush();
            assert.ok(textOf([byTid(view.tree(), "job-failure-box")]).includes(XSS));
            assertInert(view.tree(), "xss failure");
            (btn(view.tree(), "Remove").props.onClick as () => void)();
            (btn(view.tree(), "Confirm remove").props.onClick as () => void)();
            await flush();
            assert.ok(view.text().includes(`Throw ${XSS}`));
            assertInert(view.tree(), "xss error");
        } finally {
            view.unmount();
        }
    });
});

function createFakeSystemctl(dir: string) {
    mkdirSync(dir, { recursive: true });
    const script = join(dir, "fake-systemctl");
    const stateFile = join(dir, "state.json");
    const modeFile = join(dir, "mode.txt");
    const callsLog = join(dir, "calls.log");

    writeFileSync(
        stateFile,
        JSON.stringify({
            counter: 0,
            units: {
                "inert-worker.service": {
                    loadState: "loaded",
                    activeState: "inactive",
                    subState: "dead",
                    result: "success",
                    invocationId: "",
                },
            },
        }),
    );
    writeFileSync(callsLog, "");
    writeFileSync(
        script,
        `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const base = process.env.FAKE_SYSTEMCTL_DIR || ${JSON.stringify(dir)};
const stateFile = path.join(base, "state.json"), modeFile = path.join(base, "mode.txt"), callsLog = path.join(base, "calls.log");
const raw = process.argv.slice(2), pos = [];
for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === "--") { pos.push(...raw.slice(i + 1)); break; }
    if (raw[i] === "-p" || raw[i] === "--property") { i += 1; continue; }
    if (!raw[i].startsWith("-")) { pos.push(raw[i]); }
}
const [cmd = "", unit = ""] = pos;
fs.appendFileSync(callsLog, cmd + " " + unit + "\\n");
const data = JSON.parse(fs.readFileSync(stateFile, "utf8")), u = data.units[unit];
if (fs.existsSync(modeFile) && fs.readFileSync(modeFile, "utf8").trim() === "hang-once" && (cmd === "start" || cmd === "stop")) {
    fs.rmSync(modeFile, { force: true }); setTimeout(() => process.exit(1), 10000); return;
}
if (cmd === "show") {
    const o = u || { loadState: "not-found", activeState: "inactive", subState: "dead", result: "", invocationId: "" };
    process.stdout.write(["Id=" + unit, "LoadState=" + o.loadState, "ActiveState=" + o.activeState, "SubState=" + o.subState, "Result=" + o.result, "InvocationID=" + o.invocationId].join("\\n") + "\\n");
    process.exit(0);
}
if (!u) { process.stderr.write("Unit " + unit + " not found.\\n"); process.exit(5); }
if (cmd === "start" && u.activeState !== "active") {
    data.counter += 1; Object.assign(u, { activeState: "active", subState: "running", result: "success", invocationId: "a1b2c3d4e5f60718293a4b5c" + String(data.counter).padStart(8, "0") });
    fs.writeFileSync(stateFile, JSON.stringify(data));
} else if (cmd === "stop") {
    Object.assign(u, { activeState: "inactive", subState: "dead", result: "success", invocationId: "" });
    fs.writeFileSync(stateFile, JSON.stringify(data));
}
process.exit(0);
`,
        { mode: 0o755 },
    );
    chmodSync(script, 0o755);

    return { script, modeFile, callsLog };
}

const e2eSkip =
    findBrowser() === undefined
        ? "no Chromium-based browser on this machine"
        : (sshdSkipReason() ?? false);

describe("DetachedJobsView private Chromium E2E", { skip: e2eSkip }, () => {
    const seamKey = "__rmDetachedJobsUiSeam";
    const extPrefix = "/api/x/rm-jobs-e2e";
    let runtimeSkip: string | undefined;
    let sshd: SshdFixture | undefined;
    let app: App | undefined;
    let server: Server | undefined;
    let ownerBrowsers: Browsers | undefined;
    let guestBrowsers: Browsers | undefined;
    let ownerPage: BrowserPage | undefined;
    let guestPage: BrowserPage | undefined;
    let fake: ReturnType<typeof createFakeSystemctl> | undefined;
    let base = "";
    let guestToken = "";

    const inPage = async <T>(p: BrowserPage, js: string): Promise<T> =>
        JSON.parse(await p.evaluate(js)) as T;

    const apiJson = async (token: string, method: string, path: string, body?: unknown) => {
        const res = await fetch(`${base}${path}`, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                "x-pocket": "1",
                ...(body === undefined ? {} : { "content-type": "application/json" }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });

        return {
            status: res.status,
            data: (await res.json().catch(() => ({}))) as Record<string, unknown>,
        };
    };

    const clickBtn = async (p: BrowserPage, label: string) => {
        await until(
            () =>
                inPage<boolean>(
                    p,
                    `return JSON.stringify([...document.querySelectorAll(".rm-sheet button")].some((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled))`,
                ),
            `button ${label}`,
            15_000,
        );
        await p.evaluate(
            `[...document.querySelectorAll(".rm-sheet button")].find((b) => b.textContent.trim() === ${JSON.stringify(label)} && !b.disabled).click();`,
        );
    };

    before(async () => {
        const started = await startSshdOrSkip({ baseDir: root });

        if (started.skip !== undefined || started.fixture === undefined) {
            runtimeSkip = started.skip ?? "sshd fixture unavailable";

            return;
        }

        sshd = started.fixture;
        const fakeDir = join(root, "fake-systemctl-dir");
        const dataDir = join(root, "jobs-ui-data");
        const dropInDir = join(dataDir, "extensions");

        fake = createFakeSystemctl(fakeDir);
        mkdirSync(dropInDir, { recursive: true });
        cpSync(
            join(process.cwd(), "src/server/extensions/remote-machines"),
            join(dropInDir, "remote-machines"),
            {
                recursive: true,
                filter: (s) =>
                    s.endsWith("remote-machines") || s.endsWith(".js") || s.endsWith(".css"),
            },
        );
        (globalThis as Record<string, unknown>)[seamKey] = {
            extensionName: "rm-jobs-e2e",
            jobsLimits: {
                managerCommand: fake.script,
                managerEnv: { FAKE_SYSTEMCTL_DIR: fakeDir },
                timeoutMs: 1_500,
            },
        };
        writeFileSync(
            join(dropInDir, "rm-jobs-e2e.ts"),
            `/** Disposable seam for detached jobs E2E UI test. */\nimport createRemoteMachines from ${JSON.stringify(pathToFileURL(join(process.cwd(), "src/server/extensions/remote-machines.ts")).href)};\nexport const pocketApi = 2;\nexport default function (h, w) { return createRemoteMachines(h, w, globalThis[${JSON.stringify(seamKey)}]); }\n`,
        );

        app = await openApp(scriptedModel(), dataDir);
        await app.setExtensionEnabled(owner(app), "rm-jobs-e2e.ts", true);
        const sid = await newSession(app);

        guestToken = app.config.addUser("Guest", "guest").token;
        server = createServer(
            createHandler({ app, listen: { host: "127.0.0.1", port: 0 }, restart: () => {} }),
        );
        await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

        assert.equal(
            (
                await apiJson(app.config.ownerToken, "POST", `${extPrefix}/machines`, {
                    id: "jobsbox",
                    name: "Jobs Box",
                    mode: "managed",
                    host: "127.0.0.1",
                    port: sshd.port,
                    user: userInfo().username,
                    identityFile: sshd.userKeyFile,
                })
            ).status,
            200,
        );
        const scan = await apiJson(
            app.config.ownerToken,
            "POST",
            `${extPrefix}/machines/jobsbox/scan`,
            {},
        );

        assert.equal(
            (
                await apiJson(
                    app.config.ownerToken,
                    "POST",
                    `${extPrefix}/machines/jobsbox/accept`,
                    { token: scan.data.token },
                )
            ).status,
            200,
        );
        assert.equal(
            (await apiJson(app.config.ownerToken, "POST", `${extPrefix}/machines/jobsbox/test`, {}))
                .data.ok,
            true,
        );

        ownerBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "jobs-owner-b-")),
            load: async () => undefined,
            save: () => {},
        });
        ownerPage = await ownerBrowsers.open(1);
        await ownerPage.setViewport(MOBILE);
        await ownerPage.navigate(
            `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=${encodeURIComponent(`/s/${sid}`)}`,
        );
        await until(
            () =>
                inPage<boolean>(
                    ownerPage!,
                    `return JSON.stringify(document.querySelector('[aria-label="Menu"]') !== null)`,
                ),
            "owner Menu",
            20_000,
        );

        guestBrowsers = new Browsers({
            dataDir: mkdtempSync(join(root, "jobs-guest-b-")),
            load: async () => undefined,
            save: () => {},
        });
        guestPage = await guestBrowsers.open(2);
        await guestPage.setViewport(MOBILE);
        await guestPage.navigate(
            `${base}/login?token=${encodeURIComponent(guestToken)}&next=${encodeURIComponent(`/s/${sid}`)}`,
        );
        await until(
            () =>
                inPage<boolean>(
                    guestPage!,
                    `return JSON.stringify(document.readyState === "complete" && document.body.textContent.trim().length > 0)`,
                ),
            "guest load",
            20_000,
        );
    });

    after(async () => {
        delete (globalThis as Record<string, unknown>)[seamKey];
        await ownerBrowsers?.closeAll({ final: true });
        await guestBrowsers?.closeAll({ final: true });
        server?.closeAllConnections();
        server?.close();
        await app?.close();
        await sshd?.stop();
        cleanUp();
    });

    test(
        "owner desktop 1440x900 + mobile 390x844: lifecycle, reconnect invocationId, uncertain, stop, remove, zero overflow",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const p = ownerPage!;

            await p.setViewport(MOBILE);
            await p.click({ selector: '[aria-label="Menu"]' });
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify([...document.querySelectorAll("button")].some((b) => b.textContent.includes("SSH machines")))`,
                    ),
                "Machines menu",
                10_000,
            );
            await p.evaluate(
                `[...document.querySelectorAll("button")].find((b) => b.textContent.includes("SSH machines")).click();`,
            );
            await clickBtn(p, "More");
            await clickBtn(p, "Jobs");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector('[data-testid="detached-jobs-view"]') !== null)`,
                    ),
                "DetachedJobsView",
                10_000,
            );

            await p.evaluate(
                `for (const [id, v] of [["#rm-job-id","worker"],["#rm-job-unit","inert-worker.service"]]) { const el = document.querySelector(id); el.value = v; el.dispatchEvent(new Event("input",{bubbles:true})); }`,
            );
            await clickBtn(p, "Add job");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector('[data-testid="detached-job-worker"]') !== null)`,
                    ),
                "worker card",
                10_000,
            );

            await clickBtn(p, "Check status");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `const t = document.querySelector('[data-testid="detached-job-worker"]')?.textContent ?? ""; return JSON.stringify(t.includes("Live") && t.includes("inactive"));`,
                    ),
                "Live inactive",
                15_000,
            );

            await clickBtn(p, "Start");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector("#rm-job-confirm-check") !== null)`,
                    ),
                "confirm checkbox (start)",
                10_000,
            );
            await p.evaluate(`document.querySelector("#rm-job-confirm-check").click();`);
            await clickBtn(p, "Confirm start");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(/^[0-9a-f]{32}$/.test(document.querySelector('[data-testid="job-invocation-id"]')?.textContent?.trim() ?? ""))`,
                    ),
                "Live invocationId",
                15_000,
            );
            const inv1 = await inPage<string>(
                p,
                `return JSON.stringify(document.querySelector('[data-testid="job-invocation-id"]').textContent.trim())`,
            );

            // SSH disconnect/reconnect preserves exact invocationId.
            await apiJson(app!.config.ownerToken, "POST", `${extPrefix}/machines/jobsbox/enabled`, {
                on: false,
            });
            await apiJson(app!.config.ownerToken, "POST", `${extPrefix}/machines/jobsbox/enabled`, {
                on: true,
            });
            await clickBtn(p, "Check status");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector('[data-testid="job-invocation-id"]')?.textContent?.trim() === ${JSON.stringify(inv1)})`,
                    ),
                "same invocationId after reconnect",
                15_000,
            );

            // Uncertain outcome: no auto-retry, confirmation cleared.
            writeFileSync(fake!.modeFile, "hang-once");
            await clickBtn(p, "Stop");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector("#rm-job-confirm-check") !== null)`,
                    ),
                "confirm checkbox (stop)",
                10_000,
            );
            await p.evaluate(`document.querySelector("#rm-job-confirm-check").click();`);
            await clickBtn(p, "Confirm stop");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector('[data-testid="job-uncertain-box"]') !== null)`,
                    ),
                "Uncertain notice",
                15_000,
            );
            assert.equal(
                await inPage<boolean>(
                    p,
                    `return JSON.stringify(document.querySelector("#rm-job-confirm-check") !== null)`,
                ),
                false,
            );
            assert.equal(
                readFileSync(fake!.callsLog, "utf8")
                    .split("\n")
                    .filter((l) => l.startsWith("stop ")).length,
                1,
            );

            // Clean stop -> inactive, verify zero overflow at 390x844 and 1440x900, remove leaves remote untouched.
            await clickBtn(p, "Stop");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector("#rm-job-confirm-check") !== null)`,
                    ),
                "confirm checkbox (stop)",
                10_000,
            );
            await p.evaluate(`document.querySelector("#rm-job-confirm-check").click();`);
            await clickBtn(p, "Confirm stop");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `const t = document.querySelector('[data-testid="detached-job-worker"]')?.textContent ?? ""; return JSON.stringify(t.includes("Live") && t.includes("inactive"));`,
                    ),
                "inactive after stop",
                15_000,
            );

            for (const vp of [MOBILE, DESKTOP]) {
                await p.setViewport(vp);
                const m = await inPage<{ d: number; sw: number; cw: number }>(
                    p,
                    `const s = document.querySelector(".rm-sheet"); return JSON.stringify({ d: document.documentElement.scrollWidth, sw: s.scrollWidth, cw: s.clientWidth });`,
                );

                assert.ok(m.d <= vp.width && m.sw <= m.cw + 1, `overflow at ${vp.width}`);
            }

            const logBefore = readFileSync(fake!.callsLog, "utf8");

            await clickBtn(p, "Remove");
            await clickBtn(p, "Confirm remove");
            await until(
                () =>
                    inPage<boolean>(
                        p,
                        `return JSON.stringify(document.querySelector('[data-testid="detached-job-worker"]') === null)`,
                    ),
                "removed card",
                10_000,
            );
            assert.equal(readFileSync(fake!.callsLog, "utf8"), logBefore);
        },
    );

    test(
        "guest refusal, changed trust/pin refusal (409), and owner auth rotation refusal (401/403)",
        { timeout: 60_000 },
        async (t) => {
            if (runtimeSkip !== undefined) {
                t.skip(runtimeSkip);

                return;
            }

            const guestUi = await inPage<{ m: boolean; j: boolean }>(
                guestPage!,
                `return JSON.stringify({ m: [...document.querySelectorAll("button")].some((b) => b.textContent.includes("Machines")), j: document.querySelector('[data-testid="detached-jobs-view"]') !== null })`,
            );

            assert.deepEqual(guestUi, { m: false, j: false });

            for (const [method, path] of [
                ["GET", `${extPrefix}/machines/jobsbox/jobs`],
                ["POST", `${extPrefix}/machines/jobsbox/jobs`],
                ["GET", "/api/x/remote-machines/machines/jobsbox/jobs"],
                ["POST", "/api/x/remote-machines/machines/jobsbox/jobs/worker/start"],
            ] as const) {
                const res = await apiJson(
                    guestToken,
                    method,
                    path,
                    method === "POST" ? {} : undefined,
                );

                assert.ok(
                    res.status === 403 || res.status === 404,
                    `${method} ${path} -> ${res.status}`,
                );
            }

            const oldToken = app!.config.ownerToken;

            assert.equal(
                (
                    await apiJson(oldToken, "POST", `${extPrefix}/machines/jobsbox/jobs`, {
                        id: "worker",
                        name: "Worker",
                        manager: "systemd-user",
                        unit: "inert-worker.service",
                    })
                ).status,
                200,
            );
            assert.equal(
                (await apiJson(oldToken, "POST", `${extPrefix}/machines/jobsbox/forget`, {}))
                    .status,
                200,
            );
            assert.equal(
                (
                    await apiJson(
                        oldToken,
                        "POST",
                        `${extPrefix}/machines/jobsbox/jobs/worker/status`,
                        { machineId: "jobsbox", unit: "inert-worker.service" },
                    )
                ).status,
                409,
            );

            app!.config.rotateOwnerToken();
            const afterRotate = await apiJson(
                oldToken,
                "POST",
                `${extPrefix}/machines/jobsbox/jobs/worker/status`,
                { machineId: "jobsbox", unit: "inert-worker.service" },
            );

            assert.ok(
                afterRotate.status === 401 || afterRotate.status === 403,
                `got ${afterRotate.status}`,
            );
        },
    );
});
