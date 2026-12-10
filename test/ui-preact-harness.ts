// Pure Preact hook runtime and VDOM inspection helpers for browser-module unit tests.
// Side-effect free on import: exports pure functions and per-call factories only.
import assert from "node:assert/strict";
import htm from "htm";
import { h, type VNode } from "preact";

export const html = (
    htm as unknown as {
        bind: (
            fn: typeof h,
        ) => (strings: TemplateStringsArray, ...values: unknown[]) => VNode | VNode[];
    }
).bind(h);

export interface TreeNode {
    readonly type: string;
    readonly props: Record<string, unknown>;
    readonly children: TreeChild[];
}

export type TreeChild = TreeNode | string;

export interface MountViewOptions {
    readonly user?: { id: string; role: string };
    readonly pocketExtras?: Record<string, unknown>;
    readonly maxPasses?: number;
}

export interface MountedView {
    readonly tree: () => TreeChild[];
    readonly text: () => string;
    readonly rerender: (nextProps: Record<string, unknown>) => void;
    readonly setUser: (nextUser: { id: string; role: string }) => void;
    readonly unmount: () => void;
    readonly updatesAfterUnmount: () => number;
}

export interface RenderedOnce {
    readonly tree: TreeChild[];
    readonly dispose: () => void;
}

interface EffectSlot {
    deps: unknown[] | undefined;
    cleanup?: () => void;
}

interface PendingEffect {
    idx: number;
    fn: () => void | (() => void);
    deps: unknown[] | undefined;
}

export function normalizeNode(node: unknown): TreeChild[] {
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

export function walkTree(nodes: readonly TreeChild[], visitor: (node: TreeNode) => void): void {
    for (const item of nodes) {
        if (typeof item === "string") {
            continue;
        }

        visitor(item);
        walkTree(item.children, visitor);
    }
}

export function treeText(nodes: readonly TreeChild[]): string {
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

export function findAll(
    nodes: readonly TreeChild[],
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

export function findButton(nodes: readonly TreeChild[], label: string): TreeNode {
    const match = findAll(
        nodes,
        (node) => node.type === "button" && treeText(node.children).trim() === label,
    )[0];

    assert.ok(match !== undefined, `expected button "${label}"`);

    return match;
}

export function findById(nodes: readonly TreeChild[], id: string): TreeNode {
    const match = findAll(nodes, (node) => node.props.id === id)[0];

    assert.ok(match !== undefined, `expected element #${id}`);

    return match;
}

export function findByTestId(nodes: readonly TreeChild[], testId: string): TreeNode {
    const match = findAll(nodes, (node) => node.props["data-testid"] === testId)[0];

    assert.ok(match !== undefined, `expected element [data-testid="${testId}"]`);

    return match;
}

export function assertInertTree(nodes: readonly TreeChild[], context: string): void {
    const forbiddenTags = findAll(
        nodes,
        (node) => node.type === "a" || node.type === "iframe" || node.type === "script",
    );
    const forbiddenProps = findAll(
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

export function assertNoCapabilityLeaked(
    nodes: readonly TreeChild[],
    capability: string,
    context: string,
): void {
    const text = treeText(nodes);

    assert.equal(
        text.includes(capability),
        false,
        `${context}: capability leaked in rendered text`,
    );

    for (const node of findAll(nodes, () => true)) {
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

export function depsChanged(prev: unknown[] | undefined, next: unknown[] | undefined): boolean {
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

export function mountView(
    Component: (props: Record<string, unknown>) => VNode,
    initialProps: Record<string, unknown>,
    options: MountViewOptions = {},
): MountedView {
    const states: unknown[] = [];
    const refs: { current: unknown }[] = [];
    const layoutEffects: EffectSlot[] = [];
    const effects: EffectSlot[] = [];
    const maxPasses = options.maxPasses ?? 15;

    let mounted = true;
    let rendering = false;
    let dirty = false;
    let updatesAfterUnmount = 0;
    let currentProps = { ...initialProps };
    let currentTree: TreeChild[] = [];

    let stateIdx = 0;
    let refIdx = 0;
    let layoutIdx = 0;
    let effectIdx = 0;
    let pendingLayout: PendingEffect[] = [];
    let pendingEffects: PendingEffect[] = [];

    const pocket: Record<string, unknown> = {
        ...(options.pocketExtras ?? {}),
        html,
        user: options.user ?? { id: "owner-1", role: "owner" },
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

    function flushList(slots: EffectSlot[], pending: PendingEffect[]): void {
        for (const item of pending) {
            const existing = slots[item.idx];

            if (existing?.cleanup !== undefined) {
                existing.cleanup();
            }

            slots[item.idx] = { deps: item.deps };
            const cleanup = item.fn();

            slots[item.idx] = {
                deps: item.deps,
                cleanup: typeof cleanup === "function" ? cleanup : undefined,
            };
        }
    }

    function renderNow(): void {
        if (!mounted) {
            return;
        }

        let passes = 0;

        do {
            passes += 1;

            if (passes > maxPasses) {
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

export function renderOnce(
    Component: (props: Record<string, unknown>) => VNode,
    props: Record<string, unknown>,
): RenderedOnce {
    const cleanups: (() => void)[] = [];
    const pocket = {
        html,
        useState: (initial: unknown) => [initial, () => {}],
        useRef: (initial: unknown) => ({ current: initial }),
        useEffect: (fn: () => void | (() => void)) => {
            const cleanup = fn();

            if (typeof cleanup === "function") {
                cleanups.push(cleanup);
            }
        },
    };
    const tree = normalizeNode(Component({ ...props, pocket }));

    return {
        tree,
        dispose: () => {
            for (const cleanup of cleanups) {
                cleanup();
            }
        },
    };
}
