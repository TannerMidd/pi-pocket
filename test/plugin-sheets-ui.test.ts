import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
        useMemo: (make: () => unknown) => {
            next++;

            return make();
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
    const opened: unknown[][] = [];
    // The launcher's actions that the module offers now, by id.
    const launched = new Map<string, Record<string, unknown>>();
    // The session list's chips and filter that the module added, as it updates them.
    const added: Record<string, Record<string, unknown>> = {};
    const handle = { update: () => {}, remove: () => {} };
    const listeners: { conversation?: (id: number | null) => void } = {};
    const pocket = {
        html,
        useState: (init: unknown) => state.useState(init),
        useEffect: (effect: () => unknown, deps?: unknown[]) => state.useEffect(effect, deps),
        useRef: (init?: unknown) => state.useRef(init),
        useMemo: (make: () => unknown) => state.useMemo(make),
        Loader: ({ label }: { label: string }) => `Loader: ${label}`,
        Spinner: () => "",
        Switch: () => "",
        api,
        style: () => {},
        notify: () => {},
        on: () => () => {},
        onDispose: () => {},
        menu: () => handle,
        launcher: (spec: { id: string }) => {
            launched.set(spec.id, spec);

            return {
                update: () => {},
                remove: () => {
                    if (launched.get(spec.id) === spec) {
                        launched.delete(spec.id);
                    }
                },
            };
        },
        status: () => handle,
        sheet: (spec: { id: string; component: (props: Record<string, unknown>) => unknown }) => {
            sheets.set(spec.id, spec.component);
        },
        openSheet: (...args: unknown[]) => opened.push(args),
        onConversation: (listener: (id: number | null) => void) => {
            listeners.conversation = listener;

            return () => {};
        },
        conversationId: () => null,
        replyAction: () => {},
        toolCall: () => {},
        insertText: () => {},
        sessionChips: (spec: Record<string, unknown>) => {
            added.chips = spec;

            return { update: (patch: object) => Object.assign(spec, patch), remove: () => {} };
        },
        sessionSearch: () => handle,
        sessionFilter: (spec: Record<string, unknown>) => {
            added.filter = spec;

            return { update: (patch: object) => Object.assign(spec, patch), remove: () => {} };
        },
        sessionAction: () => {},
        topbar: () => {},
        me: () => ({ role: "owner" }),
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

    return { pocket, sheets, opened, listeners, launched, added, show };
}

/** The element that has the focus: a drawn element's `ref` gets a node whose `focus` sets it. */
let focused: Element | undefined;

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
        const from = elements.push(record);

        record.text = element.children.map(text).join("").replace(/\s+/g, " ").trim();

        const ref = element.props.ref as { current: unknown } | undefined;

        if (ref && typeof ref === "object") {
            const inside = elements.slice(from);

            ref.current = {
                focus: () => {
                    focused = record;
                },
                scrollIntoView: () => {},
                // Only `[name]` selectors, and `dataset` from `data-*` props: what the sheets ask.
                querySelectorAll: (selector: string) =>
                    inside
                        .filter((each) => selector.slice(1, -1) in each.props)
                        .map((each) => ({
                            dataset: Object.fromEntries(
                                Object.entries(each.props)
                                    .filter(([key]) => key.startsWith("data-"))
                                    .map(([key, value]) => [key.slice(5), value]),
                            ),
                            focus: () => {
                                focused = each;
                            },
                        })),
            };
        }

        return record.text;
    };

    return { text: text(node).replace(/\s+/g, " "), elements };
}

/** Calls an element's onClick, as a tap does, and gives back what it returns. */
const press = (element: Element) => (element.props.onClick as () => unknown)();

const button = (elements: Element[], label: string) =>
    elements.find((each) => each.type === "button" && each.text === label);

globalThis.document ??= {
    addEventListener: () => {},
    removeEventListener: () => {},
    visibilityState: "visible",
} as unknown as Document;

test("the Relay list reads the connectors again each time it opens, and says when that fails", async () => {
    let reads = 0;
    let fail = false;
    const { pocket, show } = fakePocket(async (path) => {
        assert.equal(path, "connectors");
        reads++;

        if (fail) {
            throw new Error("Relay is unavailable.");
        }

        return { connectors: [], kinds: [], sessions: [] };
    });
    const relay = await import(join(extensions, "pocket-relay", "index.js"));

    relay.default(pocket);
    await settle();
    assert.equal(reads, 1);

    fail = true;

    const drawn = await show("relay");

    assert.equal(reads, 2, "opening the list reads it again");
    assert.match(drawn.text, /Could not read the list again: Relay is unavailable\./);
    assert.match(drawn.text, /Add connector/);
});

test("a Relay form shows what is wrong under its field, goes to that field, and takes it back on a change", async () => {
    const slack = {
        kind: "slack",
        label: "Slack",
        description: "A Slack app.",
        reply: true,
        mentions: true,
        authorLimit: true,
        fields: [
            { name: "appToken", label: "App token", type: "secret", required: true },
            { name: "channels", label: "Channel IDs", type: "text" },
        ],
    };
    const posted: unknown[] = [];
    const { pocket, show } = fakePocket(async (path, body) => {
        if (body !== undefined) {
            posted.push(body);
        }

        return {
            connectors: [],
            kinds: [slack],
            sessions: [{ id: 3, title: "Prepare ferry map" }],
        };
    });
    const focused: string[] = [];
    const page = globalThis.document as unknown as { getElementById?: unknown };
    const before = page.getElementById;

    page.getElementById = (id: string) => ({ focus: () => focused.push(id) });

    try {
        const relay = await import(join(extensions, "pocket-relay", "index.js"));

        relay.default(pocket);
        await settle();

        let drawn = await show("relay-add", { kind: "slack" });
        const submit = () =>
            (
                drawn.elements.find((each) => each.type === "form")!.props.onSubmit as (
                    event: unknown,
                ) => Promise<void>
            )({ preventDefault: () => {} });

        await submit();
        drawn = await show("relay-add", { kind: "slack" });

        const field = drawn.elements.find(
            (each) => each.props.class === "relay-field" && each.text.startsWith("App token"),
        )!;

        assert.match(field.text, /Fill in App token\./, "the message is under its field");
        assert.deepEqual(focused, ["relay-field-appToken"]);
        assert.equal(posted.length, 0, "nothing is sent");
        assert.equal(
            drawn.elements.some((each) => each.props.class === "error-box"),
            false,
            "no second message at the foot of the form",
        );

        const input = drawn.elements.find((each) => each.props.id === "relay-field-appToken")!;

        (input.props.onInput as (event: unknown) => void)({
            currentTarget: { value: "xapp-inert" },
        });
        drawn = await show("relay-add", { kind: "slack" });
        assert.doesNotMatch(drawn.text, /Fill in App token/, "a change takes the message back");
    } finally {
        page.getElementById = before;
    }
});

test("a Relay connector of a kind that is not loaded can still be removed, or left", async () => {
    const calls: unknown[][] = [];
    const connector = {
        id: "c4",
        name: "Old IRC room",
        kind: "irc",
        enabled: true,
        target: 1,
        status: { state: "no-connector", delivered: 0, dropped: 0, pending: 0 },
    };
    const { pocket, show, opened } = fakePocket(async (path, body, options) => {
        calls.push([path, options]);

        return { connectors: [connector], kinds: [], sessions: [] };
    });
    const relay = await import(join(extensions, "pocket-relay", "index.js"));

    relay.default(pocket);
    await settle();

    let drawn = await show("relay-edit", { id: "c4" });

    assert.match(drawn.text, /irc is not loaded\./);
    press(button(drawn.elements, "Back to the list")!);
    assert.deepEqual(opened.at(-1), ["relay"]);

    press(button(drawn.elements, "Remove")!);
    drawn = await show("relay-edit", { id: "c4" });
    assert.match(drawn.text, /Remove Old IRC room\? Its messages stop\./);
    assert.ok(button(drawn.elements, "Keep it"));

    await press(button(drawn.elements, "Remove")!);
    assert.deepEqual(calls.at(-1), ["connectors/c4", { method: "DELETE" }]);
    assert.deepEqual(opened.at(-1), ["relay"]);
});

test("Questions shows its read while it runs, and a failed read with Try again, never an empty list", async () => {
    let answer: (value: unknown) => void = () => {};

    let refuse: (error: Error) => void = () => {};

    const { pocket, show, listeners } = fakePocket(
        () =>
            new Promise((resolve, reject) => {
                answer = resolve;
                refuse = reject;
            }),
    );
    const ask = await import(join(extensions, "ask-someone", "index.js"));

    ask.default(pocket);
    listeners.conversation!(3);

    let drawn = await show("questions");

    assert.match(drawn.text, /Loader: Reading the questions/);
    assert.doesNotMatch(drawn.text, /No questions yet/);

    refuse(new Error("Questions are unavailable."));
    await settle();
    drawn = await show("questions");
    assert.match(drawn.text, /Could not read the questions: Questions are unavailable\./);
    assert.doesNotMatch(drawn.text, /No questions yet/);

    press(button(drawn.elements, "Try again")!);
    drawn = await show("questions");
    assert.match(drawn.text, /Loader: Reading the questions/);

    answer({ questions: [] });
    await settle();
    drawn = await show("questions");
    assert.match(drawn.text, /No questions yet/);
});

test("Questions asks before a Delete, with Keep first and focused, and moves the focus after it", async () => {
    const draft = {
        id: "d1",
        conversation: 3,
        status: "draft",
        title: "Ferry times",
        text: "Which ferry?",
    };
    const answered = {
        id: "a2",
        conversation: 3,
        status: "answered",
        title: "Map colors",
        text: "Which color?",
        answer: { text: "Blue for the harbor.", at: 0 },
        used: false,
    };
    const ask = await import(join(extensions, "ask-someone", "index.js"));

    // A sheet of its own for each list: the test's hooks go by order, not by key, so a card that goes would
    // give its hooks to the card after it.
    const open = async (start: Record<string, unknown>[]) => {
        let questions = start;
        const deleted: string[] = [];
        const { pocket, show, listeners } = fakePocket(async (path, body, options) => {
            if ((options as { method?: string } | undefined)?.method === "DELETE") {
                const id = path.split("/").at(-1)!;

                deleted.push(id);
                questions = questions.filter((each) => each.id !== id);

                return {};
            }

            return { questions };
        });

        ask.default(pocket);
        listeners.conversation!(3);
        await settle();

        return { deleted, show: () => show("questions", { close: () => {} }) };
    };

    // The buttons of one card: the elements after it, up to the next card.
    const card = (drawn: ReturnType<typeof draw>, id: string) => {
        const at = drawn.elements.findIndex((each) => each.props["data-question"] === id);
        const rest = drawn.elements.slice(at + 1);
        const next = rest.findIndex((each) => "data-question" in each.props);

        return rest.slice(0, next < 0 ? undefined : next).filter((each) => each.type === "button");
    };

    const two = await open([draft, answered]);
    let drawn = await two.show();

    press(button(card(drawn, "a2"), "Delete")!);
    drawn = await two.show();
    assert.deepEqual(two.deleted, [], "Delete asks first");
    assert.match(drawn.text, /Delete this question and its answer\? They cannot be restored\./);
    assert.deepEqual(
        card(drawn, "a2").map((each) => each.text),
        ["Keep", "Delete"],
    );
    assert.match(String(card(drawn, "a2")[1]!.props.class), /danger/);
    assert.equal(focused?.text, "Keep", "Enter keeps the question");

    press(focused!);
    drawn = await two.show();
    assert.equal(
        focused?.props.ref,
        button(card(drawn, "a2"), "Delete")!.props.ref,
        "Keep gives the focus back to the card's Delete",
    );
    assert.deepEqual(two.deleted, []);

    press(button(card(drawn, "a2"), "Delete")!);
    drawn = await two.show();
    await press(card(drawn, "a2")[1]!);
    await settle();
    await two.show();
    assert.deepEqual(two.deleted, ["a2"]);
    assert.equal(focused?.props["data-question"], "d1", "the focus goes to the card that is left");

    const one = await open([draft]);

    drawn = await one.show();
    press(button(card(drawn, "d1"), "Delete")!);
    drawn = await one.show();
    assert.match(drawn.text, /Delete this draft\? It cannot be restored\./);
    assert.equal(focused?.text, "Keep");
    await press(card(drawn, "d1").find((each) => String(each.props.class).includes("danger"))!);
    await settle();
    drawn = await one.show();
    assert.deepEqual(one.deleted, ["d1"]);
    assert.match(drawn.text, /No questions yet/);
    assert.equal(focused?.props.class, "ask-sheet", "with no card left, the sheet has the focus");
});

test("a Gondolin patch blocked for its size does not say that nothing changed", async () => {
    const blocked = {
        ok: false,
        patch: "",
        files: [],
        blocked: ["Patch exceeds the 10 MiB limit."],
        totalAdded: 0,
        totalRemoved: 0,
    };
    const { pocket, show, listeners } = fakePocket(async (path) =>
        path === "status"
            ? {
                  check: { ok: true, lines: [] },
                  sandboxes: [],
                  sandboxByConversation: { 7: "sb-1" },
              }
            : blocked,
    );
    const gondolin = await import(join(extensions, "gondolin", "index.js"));

    gondolin.default(pocket);
    await settle();
    listeners.conversation!(7);

    const drawn = await show("diff");

    assert.match(drawn.text, /Patch exceeds the 10 MiB limit\./);
    assert.doesNotMatch(drawn.text, /No changes in \/workspace/);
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

test("a failed Gondolin create, row action, or apply says so beside what failed", async () => {
    const status = {
        check: { ok: true, lines: [] },
        sandboxes: [
            { id: "sb-1", name: "Map review", state: "running", networkMode: "off" },
            { id: "sb-2", name: "Station symbols", state: "running", networkMode: "off" },
        ],
        sandboxByConversation: { 7: "sb-1" },
    };
    const diff = {
        ok: true,
        patch: "+a",
        patchHash: "h",
        files: [{ path: "a", status: "added", added: 1, removed: 0 }],
    };
    const { pocket, show, listeners } = fakePocket(async (path) => {
        if (path === "status") {
            return status;
        }

        if (path.endsWith("/diff")) {
            return diff;
        }

        throw new Error(
            path.endsWith("/apply") ? "Not a git repository." : "The VM did not answer.",
        );
    });
    const gondolin = await import(join(extensions, "gondolin", "index.js"));

    gondolin.default(pocket);
    await settle();

    let drawn = await show("main", { close: () => {} });
    const stops = drawn.elements.filter((each) => each.type === "button" && each.text === "Stop");

    await press(stops[1]!);
    drawn = await show("main", { close: () => {} });

    const rows = drawn.elements.filter((each) => each.type === "li");

    assert.match(
        rows.find((each) => each.text.includes("Station symbols"))!.text,
        /The VM did not answer\./,
    );
    assert.doesNotMatch(
        rows.find((each) => each.text.includes("Map review"))!.text,
        /did not answer/,
    );

    const create = drawn.elements.find((each) => each.type === "form")!;

    await (create.props.onSubmit as (event: unknown) => Promise<void>)({
        preventDefault: () => {},
    });
    drawn = await show("main", { close: () => {} });
    assert.match(
        drawn.elements.find((each) => each.type === "form")!.text,
        /The VM did not answer\..*Create sandboxed session/,
        "the create form's error shows above its button, where the button was",
    );

    listeners.conversation!(7);
    drawn = await show("diff");

    const form = drawn.elements.find((each) => each.type === "form")!;

    await (form.props.onSubmit as (event: unknown) => Promise<void>)({ preventDefault: () => {} });
    drawn = await show("diff");
    assert.match(
        drawn.elements.find((each) => each.type === "form")!.text,
        /Not a git repository\..*Apply to new branch/,
    );
});

test("a Gondolin reset or delete asks with Keep first and focused, and the focus stays in the list after it", async () => {
    const calls: unknown[][] = [];
    let sandboxes = [
        { id: "sb-1", name: "Map review", state: "running", networkMode: "off" },
        { id: "sb-2", name: "Station symbols", state: "running", networkMode: "off" },
    ];
    const { pocket, show } = fakePocket(async (path, body, options) => {
        calls.push([path, options]);

        if ((options as { method?: string } | undefined)?.method === "DELETE") {
            sandboxes = sandboxes.filter((each) => `sandboxes/${each.id}` !== path);
        }

        return { check: { ok: true, lines: [] }, sandboxes };
    });
    const gondolin = await import(join(extensions, "gondolin", "index.js"));

    gondolin.default(pocket);
    await settle();

    // The buttons of one row: the elements after its `li`, up to the next row.
    const row = (drawn: ReturnType<typeof draw>, name: string) => {
        const at = drawn.elements.findIndex(
            (each) => each.type === "li" && each.text.includes(name),
        );
        const rest = drawn.elements.slice(at + 1);
        const next = rest.findIndex((each) => each.type === "li");

        return rest.slice(0, next < 0 ? undefined : next).filter((each) => each.type === "button");
    };

    for (const kind of ["Reset", "Delete"]) {
        let drawn = await show("main", { close: () => {} });

        press(button(row(drawn, "Station symbols"), kind)!);
        drawn = await show("main", { close: () => {} });

        const asking = row(drawn, "Station symbols");

        assert.deepEqual(
            asking.map((each) => each.text),
            ["Keep", kind],
            "the safe choice comes first",
        );
        assert.match(String(asking[1]!.props.class), /danger/);
        assert.equal(focused?.text, "Keep", "Enter keeps the sandbox");

        press(focused!);
        drawn = await show("main", { close: () => {} });
        assert.equal(focused?.text, kind, "the row's button gets the focus back");
        assert.equal(focused?.props["data-sandbox"], "sb-2");
        assert.ok(button(row(drawn, "Station symbols"), kind));
    }

    assert.equal(
        calls.filter(([path]) => String(path).startsWith("sandboxes/")).length,
        0,
        "Keep resets and deletes nothing",
    );

    // A confirmed Reset: the row stays, and its Reset gets the focus back.
    let drawn = await show("main", { close: () => {} });

    press(button(row(drawn, "Station symbols"), "Reset")!);
    drawn = await show("main", { close: () => {} });
    await press(row(drawn, "Station symbols")[1]!);
    drawn = await show("main", { close: () => {} });
    assert.deepEqual(calls.at(-2), ["sandboxes/sb-2/reset", { method: "POST" }]);
    assert.equal(focused?.text, "Reset");
    assert.equal(focused?.props["data-sandbox"], "sb-2");

    // A confirmed Delete: the row is gone, so the row in its place gets the focus.
    press(button(row(drawn, "Map review"), "Delete")!);
    drawn = await show("main", { close: () => {} });
    await press(row(drawn, "Map review")[1]!);
    drawn = await show("main", { close: () => {} });
    assert.deepEqual(calls.at(-2), ["sandboxes/sb-1", { method: "DELETE" }]);
    assert.equal(focused?.props["data-row"], "sb-2", "the next row gets the focus");

    // The last one: the list goes, as its `ref` does in the app, and its section gets the focus.
    press(button(row(drawn, "Station symbols"), "Delete")!);
    drawn = await show("main", { close: () => {} });
    await press(row(drawn, "Station symbols")[1]!);
    (
        drawn.elements.find((each) => each.props.class === "gondolin-list")!.props.ref as {
            current: unknown;
        }
    ).current = null;
    drawn = await show("main", { close: () => {} });
    assert.match(drawn.text, /No sandboxes created yet\./);
    assert.equal(focused?.type, "section", "with no row left, the list's section has the focus");
    assert.match(focused!.text, /^Sandboxes \(0\)/);
});

test("Cleanup and Relay ask with the safe choice focused, and give the focus back on a No", async () => {
    const plan = {
        id: 4,
        title: "Old ferry notes",
        uploads: { bytes: 0, kept: false },
        logs: 1024,
        ends: {},
    };
    const cleanup = fakePocket(async (path) =>
        path === "plan"
            ? {
                  sessions: [plan],
                  storage: {
                      databaseBytes: 4e9,
                      pendingPurge: 0,
                      largeDatabase: true,
                      availableBytes: 0,
                      estimatedCompactBytes: 0,
                  },
              }
            : {},
    );
    const sessionCleanup = await import(join(extensions, "session-cleanup", "index.js"));

    sessionCleanup.default(cleanup.pocket);
    await settle();

    let drawn = await cleanup.show("cleanup", { close: () => {} });

    press(button(drawn.elements, "Remove 1 session…")!);
    drawn = await cleanup.show("cleanup", { close: () => {} });
    assert.equal(focused?.text, "Cancel", "Enter keeps the sessions");
    assert.ok(
        drawn.elements.indexOf(button(drawn.elements, "Cancel")!) <
            drawn.elements.indexOf(button(drawn.elements, "Remove 1 session")!),
    );

    press(focused!);
    drawn = await cleanup.show("cleanup", { close: () => {} });
    assert.equal(focused?.text, "Remove 1 session…");

    press(button(drawn.elements, "Compact on next restart")!);
    drawn = await cleanup.show("cleanup", { close: () => {} });
    assert.equal(focused?.text, "Cancel");
    press(focused!);
    await cleanup.show("cleanup", { close: () => {} });
    assert.equal(focused?.text, "Compact on next restart");

    const connector = {
        id: "c2",
        name: "Ferry desk",
        kind: "webhook",
        enabled: true,
        target: 1,
        config: { url: "https://example.invalid/hook" },
        status: { state: "ok", delivered: 0, dropped: 0, pending: 0 },
    };
    const relay = fakePocket(async () => ({
        connectors: [connector],
        kinds: [{ kind: "webhook", label: "HTTP", fields: [] }],
        sessions: [],
    }));
    const pocketRelay = await import(join(extensions, "pocket-relay", "index.js"));

    pocketRelay.default(relay.pocket);
    await settle();
    drawn = await relay.show("relay-edit", { id: "c2" });
    press(button(drawn.elements, "Remove")!);
    drawn = await relay.show("relay-edit", { id: "c2" });
    assert.equal(focused?.text, "Keep it");
    press(focused!);
    await relay.show("relay-edit", { id: "c2" });
    assert.equal(focused?.text, "Remove", "Remove gets the focus back after Keep it");
});

test("Updates offers Try again when its first read fails, and shows the read again while it runs", async () => {
    let reads = 0;
    const { pocket, show } = fakePocket(() => {
        reads++;

        return new Promise((resolve, reject) => {
            if (reads <= 2) {
                reject(new Error("Version service unavailable."));
            }
        });
    });
    const updates = await import(join(extensions, "updates", "index.js"));

    updates.default(pocket);

    let drawn = await show("updates");

    assert.match(drawn.text, /Version service unavailable\./);

    const before = reads;

    press(button(drawn.elements, "Try again")!);
    assert.equal(reads, before + 1, "Try again reads the status again");
    drawn = await show("updates");
    assert.match(drawn.text, /Loader: Reading the version/);
});

test("the tags sheet keeps its focused field in sight when a phone's keyboard shrinks the window", async () => {
    let resize: (() => void) | undefined;
    let scrolled = 0;
    const field = { focus: () => {}, scrollIntoView: () => scrolled++ };
    const saved = { window: globalThis.window, matchMedia: globalThis.matchMedia };

    globalThis.window = {
        visualViewport: {
            addEventListener: (type: string, listener: () => void) => {
                assert.equal(type, "resize");
                resize = listener;
            },
            removeEventListener: () => {},
        },
    } as unknown as Window & typeof globalThis;
    globalThis.matchMedia = (() => ({ matches: true })) as unknown as typeof matchMedia;

    try {
        const { pocket, show } = fakePocket(async () => ({ tags: {} }));
        const tags = await import(join(extensions, "session-tags", "index.js"));

        tags.default(pocket);
        await settle();

        const drawn = await show("edit", { sessions: [3], close: () => {} });
        const input = drawn.elements.find((each) => each.props.class === "tags-input")!;

        (input.props.ref as { current: unknown }).current = field;
        assert.ok(resize, "the sheet listens for the window's size");

        resize!();
        assert.equal(scrolled, 0, "a field without the focus stays where it is");

        (globalThis.document as unknown as { activeElement: unknown }).activeElement = field;
        resize!();
        assert.equal(scrolled, 1);
    } finally {
        globalThis.window = saved.window;
        globalThis.matchMedia = saved.matchMedia;
    }
});

test("the launcher offers a session's tags and questions only while a session is open", async () => {
    for (const name of ["session-tags", "ask-someone"]) {
        const { pocket, listeners, launched } = fakePocket(async () => ({
            tags: {},
            questions: [],
        }));
        const action = name === "session-tags" ? "edit" : "questions";
        const module = await import(join(extensions, name, "index.js"));

        module.default(pocket);
        await settle();

        listeners.conversation!(null);
        assert.equal(launched.has(action), false, `${name} offers nothing on Home`);

        listeners.conversation!(3);
        assert.equal(launched.has(action), true, `${name} offers it in a session`);

        listeners.conversation!(21);
        listeners.conversation!(null);
        assert.equal(launched.has(action), false, `${name} takes it back on Home`);

        if (name === "session-tags") {
            assert.ok(launched.has("filter"), "the tag filter stays on Home");
        }
    }
});

test("the session list's filter note names the chosen tags", async () => {
    const saved = { sessionStorage: globalThis.sessionStorage };

    globalThis.sessionStorage = {
        getItem: () => null,
        setItem: () => {},
    } as unknown as Storage;

    try {
        const { pocket, added } = fakePocket(async () => ({
            tags: { 3: ["access", "ferry", "revised", "rush", "south"] },
        }));
        const tags = await import(join(extensions, "session-tags", "index.js"));

        tags.default(pocket);
        await settle();
        assert.equal(added.filter!.title, "Filter by tag");

        const chips = () =>
            (added.chips!.chips as (session: object) => { label: string; run: () => void }[])({
                id: 3,
            });
        const tap = (name: string) =>
            chips()
                .find((chip) => chip.label === name)!
                .run();

        tap("ferry");
        assert.equal(added.filter!.title, "Tag: ferry");

        for (const name of ["access", "rush", "south"]) {
            tap(name);
        }

        assert.equal(added.filter!.title, "Tags: ferry, access, rush and 1 more");
    } finally {
        globalThis.sessionStorage = saved.sessionStorage;
    }
});

test("the plugins' styles keep a checkbox its size, let buttons wrap, and give a finger a taller status item", () => {
    const css = (name: string) => readFileSync(join(extensions, name, "style.css"), "utf8");

    assert.match(
        css("gondolin"),
        /\.gondolin-check input\[type="checkbox"\] \{[^}]*flex: none;[^}]*width: auto;/,
    );
    assert.match(css("session-cleanup"), /\.cleanup-buttons \{[^}]*flex-wrap: wrap;/);
    assert.match(
        css("gondolin"),
        /@media \(max-width: 640px\) \{\s*\.gondolin-confirm-note \{\s*flex-basis: 100%;/,
        "on a phone Keep and the danger button wrap together",
    );

    for (const name of ["ask-someone", "gondolin"]) {
        const coarse = css(name).split("@media (pointer: coarse)").slice(1).join("");

        assert.match(
            coarse,
            new RegExp(
                `button\\.ext-status\\[data-module="${name}"\\]::before \\{[^}]*inset: -4px -7px;`,
            ),
        );
    }
});
