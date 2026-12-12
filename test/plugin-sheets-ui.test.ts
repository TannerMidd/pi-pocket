import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import htm from "htm";

// The plugins' sheets, drawn without a browser: `html` builds a tree, function components are called, and the hooks
// keep their values by the order they are called in, from one drawing to the next.

type Node = { type: unknown; props: Record<string, unknown>; children: unknown[] };
type Element = { type: string; props: Record<string, unknown>; text: string };

const h = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]): Node => ({
    type,
    props: props ?? {},
    children,
});
// The types of `htm` miss its `bind`, which the app uses (web/ui.js).
const html = (
    htm as unknown as { bind: (make: typeof h) => (...parts: unknown[]) => unknown }
).bind(h);
const extensions = join(import.meta.dirname, "..", "src", "server", "extensions");

/** The app's `Confirm`, stood in for: its words, Keep it, and the danger button. */
const CONFIRM = `export const Confirm = ({ title, text, yes, onYes, onNo }) => ({
    type: "div",
    props: {},
    children: [title, " ", text,
        { type: "button", props: { onClick: onNo }, children: ["Keep it"] },
        { type: "button", props: { class: "danger", onClick: onYes }, children: [yes] }],
});`;

registerHooks({
    resolve: (specifier, context, next) =>
        specifier === "/model-confirm.js"
            ? { url: `data:text/javascript,${encodeURIComponent(CONFIRM)}`, shortCircuit: true }
            : next(specifier, context),
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function hooks() {
    const slots: unknown[] = [];
    let next = 0;
    let effects: (() => unknown)[] = [];
    const cleanups: (() => void)[] = [];

    return {
        start: () => {
            next = 0;
        },
        useState: (init: unknown) => {
            const at = next++;

            if (!(at in slots)) {
                slots[at] = typeof init === "function" ? (init as () => unknown)() : init;
            }

            const set = (value: unknown) => {
                slots[at] =
                    typeof value === "function"
                        ? (value as (was: unknown) => unknown)(slots[at])
                        : value;
            };

            return [slots[at], set];
        },
        useEffect: (effect: () => unknown, deps?: unknown[]) => {
            const at = next++;
            const was = slots[at] as unknown[] | undefined;

            if (
                deps === undefined ||
                was === undefined ||
                deps.some((each, index) => !Object.is(each, was[index]))
            ) {
                slots[at] = deps ?? [];
                effects.push(effect);
            }
        },
        useRef: (init: unknown = null) => {
            const at = next++;

            slots[at] ??= { current: init };

            return slots[at];
        },
        effects: () => {
            const ran = effects;

            effects = [];

            for (const effect of ran) {
                const cleanup = effect();

                if (typeof cleanup === "function") {
                    cleanups.push(cleanup as () => void);
                }
            }
        },
        dispose: () => {
            for (const cleanup of cleanups.splice(0)) {
                cleanup();
            }
        },
    };
}

/** The sheets' effects to undo (timers, listeners) when a test ends. */
const disposers: (() => void)[] = [];

afterEach(() => {
    for (const dispose of disposers.splice(0)) {
        dispose();
    }
});

function fakePocket(api: (path: string, body?: unknown, options?: unknown) => Promise<unknown>) {
    // Each sheet keeps its own hooks.
    const states = new Map<string, ReturnType<typeof hooks>>();
    let state = hooks();

    disposers.push(() => {
        for (const each of states.values()) {
            each.dispose();
        }
    });
    const sheets = new Map<string, (props: Record<string, unknown>) => unknown>();
    const handle = { update: () => {}, remove: () => {} };
    const listeners: { conversation?: (id: number | null) => void } = {};
    const pocket = {
        html,
        useState: (init: unknown) => state.useState(init),
        useEffect: (effect: () => unknown, deps?: unknown[]) => state.useEffect(effect, deps),
        useRef: (init?: unknown) => state.useRef(init),
        Loader: ({ label }: { label: string }) => `Loader: ${label}`,
        api,
        style: () => {},
        notify: () => {},
        on: () => () => {},
        onDispose: () => {},
        menu: () => handle,
        launcher: () => handle,
        status: () => handle,
        sheet: (spec: { id: string; component: (props: Record<string, unknown>) => unknown }) => {
            sheets.set(spec.id, spec.component);
        },
        openSheet: () => {},
        onConversation: (listener: (id: number | null) => void) => {
            listeners.conversation = listener;

            return () => {};
        },
        conversationId: () => null,
        replyAction: () => {},
        toolCall: () => {},
        insertText: () => {},
    };

    /** Draws a sheet, runs its effects, waits for its reads, and draws it again. */
    const show = async (id: string, props: Record<string, unknown> = {}) => {
        state = states.get(id) ?? hooks();
        states.set(id, state);

        const once = () => {
            state.start();

            return draw(html`<${sheets.get(id)} ...${props} />`);
        };

        once();
        state.effects();
        await settle();

        return once();
    };

    return { pocket, listeners, show };
}

/** The text of a drawn tree, and each of its elements with its own text. */
function draw(node: unknown) {
    const elements: Element[] = [];

    const text = (each: unknown): string => {
        if (each === null || each === undefined || each === false || each === true) {
            return "";
        }

        if (Array.isArray(each)) {
            return each.map(text).join("");
        }

        if (typeof each !== "object") {
            return String(each);
        }

        const element = each as Node;

        if (typeof element.type === "function") {
            return text(
                (element.type as (props: unknown) => unknown)({
                    ...element.props,
                    children: element.children,
                }),
            );
        }

        const record = { type: String(element.type), props: element.props, text: "" };

        elements.push(record);

        record.text = element.children.map(text).join("").replace(/\s+/g, " ").trim();

        return record.text;
    };

    return { text: text(node).replace(/\s+/g, " "), elements };
}

/** Calls an element's onClick, as a tap does, and gives back what it returns. */
const press = (element: Element) => (element.props.onClick as () => unknown)();

const button = (elements: Element[], label: string) =>
    elements.find((each) => each.type === "button" && each.text === label);

test("Questions asks before a Delete, and only its confirmation deletes", async () => {
    const ask = await import(join(extensions, "ask-someone", "index.js"));

    for (const question of [
        { id: "d1", status: "draft", title: "Ferry times", text: "Which ferry?" },
        {
            id: "a2",
            status: "answered",
            title: "Map colors",
            text: "Which color?",
            answer: { text: "Blue for the harbor.", at: 0 },
            used: false,
        },
    ]) {
        const deleted: string[] = [];
        const { pocket, show, listeners } = fakePocket(async (path, _body, options) => {
            if ((options as { method?: string } | undefined)?.method === "DELETE") {
                deleted.push(path.split("/").at(-1)!);

                return {};
            }

            return { questions: [{ conversation: 3, ...question }] };
        });

        ask.default(pocket);
        listeners.conversation!(3);
        await settle();

        let drawn = await show("questions", { close: () => {} });

        press(button(drawn.elements, "Delete")!);
        drawn = await show("questions", { close: () => {} });
        assert.match(drawn.text, /cannot be restored/);
        press(button(drawn.elements, "Keep it")!);
        drawn = await show("questions", { close: () => {} });
        assert.deepEqual(deleted, [], "Delete asks first, and Keep it keeps");

        press(button(drawn.elements, "Delete")!);
        drawn = await show("questions", { close: () => {} });
        await press(drawn.elements.find((each) => each.props.class === "danger")!);
        await settle();
        assert.deepEqual(deleted, [question.id]);
    }
});

test('a Gondolin diff that cannot be read again drops the old one: no "No changes", no apply', async () => {
    let reads = 0;
    const { pocket, show, listeners } = fakePocket(async (path) => {
        if (path === "status") {
            return {
                check: { ok: true, lines: [] },
                sandboxes: [],
                sandboxByConversation: { 7: "sb-1" },
            };
        }

        reads++;

        if (reads > 1) {
            throw new Error("This sandbox no longer exists.");
        }

        return { ok: true, patch: "", files: [], totalAdded: 0, totalRemoved: 0 };
    });
    const gondolin = await import(join(extensions, "gondolin", "index.js"));

    gondolin.default(pocket);
    await settle();
    listeners.conversation!(7);

    let drawn = await show("diff");

    assert.match(drawn.text, /No changes in \/workspace/);
    press(button(drawn.elements, "Refresh")!);
    drawn = await show("diff");
    drawn = await show("diff");
    assert.match(drawn.text, /This sandbox no longer exists\./);
    assert.doesNotMatch(drawn.text, /No changes in \/workspace/);
    assert.equal(button(drawn.elements, "Apply to new branch"), undefined);
});
