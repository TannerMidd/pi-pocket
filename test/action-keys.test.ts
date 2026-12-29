// The keys of actions (`web/keys.js`): who gets which key, what a press runs, and what a person can record.
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

interface Key {
    ctrlKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    metaKey: boolean;
    key: string;
}

interface Row {
    id: string;
    label: string;
    key: Key | null;
    taken: string | null;
}

type Choices = Record<string, string | null>;

// By a computed name: the browser's modules have no types.
const web = (name: string) => import(new URL(`../web/${name}`, import.meta.url).href);
const { parseActionKey } = (await web("box-keys.js")) as {
    parseActionKey(text: string, apple?: boolean): Key | null;
};
const {
    ACTIONS,
    actionChips,
    actionKeys,
    actionRow,
    actionText,
    bindActions,
    keyText,
    pressedAction,
    recordAction,
    reservedKey,
    resolveKeys,
    runKey,
    withKey,
    writeKey,
} = (await web("keys.js")) as {
    ACTIONS: Record<string, { label: string; keys: string }>;
    actionChips(id: string): string | undefined;
    actionKeys(): Row[];
    actionRow(id: string): Row;
    actionText(id: string): string;
    bindActions(given: Record<string, unknown>): void;
    keyText(key: Key, apple?: boolean): string;
    pressedAction(event: unknown): Row | undefined;
    recordAction(
        event: unknown,
        id: string,
        apple?: boolean,
    ): { pending?: true; cancel?: true; reason?: string; key?: Key; taken?: Row };
    reservedKey(event: unknown): boolean;
    resolveKeys(entries: Record<string, unknown>[]): Row[];
    runKey(event: unknown, where?: Record<string, unknown>): boolean;
    withKey(choices: Choices, id: string, key: Key | null | undefined): Choices;
    writeKey(key: Key): string;
};

let choices: Choices = {};
let extensions: Record<string, unknown>[] = [];
let assistant: Record<string, unknown> | null = null;
let ran: string[] = [];
let off = new Set<string>();
let blocked = new Set<string>();
let declines = new Set<string>();

const extension = (id: string, keys?: string) => ({
    id: `ext:${id}`,
    label: id,
    module: "Test",
    keys,
    run: () => ran.push(`ext:${id}`),
});

// These actions now arrive through the launcher with the ids of the saved shortcuts.
const panels = [
    { id: "core:files", keyLabel: "Toggle Files & Changes panel", keys: "Alt+E" },
    { id: "core:next-widget", keyLabel: "Go to the next widget", keys: "Alt+W" },
    { id: "core:browser", keyLabel: "Open or close the browser", keys: "Alt+B", overPage: true },
    // The shipped `pip` module's, with the id that saved choices have.
    { id: "core:pip", keyLabel: "Toggle PiP", keys: "Alt+A", overPage: true },
    // `pocket-peeks` has it now.
    { id: "core:peeks", keyLabel: "Show or hide peek tiles", keys: "Alt+P" },
];

beforeEach(() => {
    choices = {};
    extensions = [];
    assistant = null;
    ran = [];
    off = new Set();
    blocked = new Set();
    declines = new Set();
    bindActions({
        choices: () => choices,
        extensions: () => [
            ...extensions,
            ...panels
                .filter(({ id }) => !off.has(id))
                .map((panel) => ({
                    ...panel,
                    label: "Launch",
                    run: () => ran.push("not the keyboard action"),
                    runKey: () => ran.push(panel.id),
                    when: () => !blocked.has(panel.id),
                })),
        ],
        assistant: () => assistant,
        actions: Object.fromEntries(
            Object.keys(ACTIONS).map((id) => [
                id,
                {
                    available: () => !off.has(id),
                    when: () => !blocked.has(id),
                    run() {
                        ran.push(id);

                        return !declines.has(id);
                    },
                },
            ]),
        ),
    });
});

/** A keydown, as a browser gives it: `press("Alt+N")` on a US keyboard, or with its own `key` and `code`. */
function press(text: string, over: Record<string, unknown> = {}) {
    const key = parseActionKey(text, false) ?? { key: text };
    const plain = key.key;

    return {
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        ...key,
        code: /^[a-z]$/.test(plain)
            ? `Key${plain.toUpperCase()}`
            : /^\d$/.test(plain)
              ? `Digit${plain}`
              : plain,
        isTrusted: true,
        isComposing: false,
        repeat: false,
        prevented: false,
        getModifierState: () => false,
        preventDefault() {
            this.prevented = true;
        },
        ...over,
    };
}

const run = (event: ReturnType<typeof press>, where: Record<string, unknown> = {}) => {
    ran = [];
    const took = runKey(event, { apple: false, ...where });

    assert.equal(
        event.prevented,
        took,
        "a key the app takes is taken from the browser, and no other",
    );

    return ran[0] ?? null;
};

const row = (id: string) => actionRow(id);

test("the keys that the app starts with are the ones it had", () => {
    const { ctrlKey } = parseActionKey("Mod+B")!;
    const mod = ctrlKey ? "Ctrl+" : "Meta+";

    assert.deepEqual(
        Object.fromEntries(actionKeys().map((each) => [each.id, each.key && writeKey(each.key)])),
        {
            "core:previous-session": "Alt+ArrowUp",
            "core:next-session": "Alt+ArrowDown",
            "core:new-session": "Alt+N",
            "core:sidebar": `${mod}B`,
            "core:browser": "Alt+B",
            "core:files": "Alt+E",
            "core:pip": "Alt+A",
            "core:peeks": "Alt+P",
            "core:next-widget": "Alt+W",
            "core:thinking": "Alt+T",
            "core:find": `${mod}F`,
            "core:dictation": "Alt+V",
        },
    );
    assert.equal(run(press("Alt+E")), "core:files");
    // By its place on the keyboard: Option types another sign, and a Dvorak keyboard another letter.
    assert.equal(run(press("Alt+E", { key: "´" })), "core:files");
    assert.equal(run(press("Alt+N", { key: "b" })), "core:new-session");
    // Shift held too, as before.
    assert.equal(run(press("Alt+Shift+N")), "core:new-session");
    assert.equal(run(press(`${mod}Shift+F`)), null);
    assert.equal(run(press("Alt+J")), null);
});

test("saved panel keys survive unloading, and only global keys stay with the app over a page", () => {
    choices = { "core:browser": "Alt+L" };
    assert.equal(reservedKey(press("Alt+E")), false);
    assert.equal(reservedKey(press("Alt+B")), false);
    assert.equal(reservedKey(press("Alt+L")), true);
    assert.equal(reservedKey(press("k", { ctrlKey: true })), true);
    assert.equal(reservedKey(press("Alt+3", { altKey: true, code: "Digit3" })), true);
    assert.equal(run(press("Alt+L")), "core:browser");
    off.add("core:browser");
    assert.equal(reservedKey(press("Alt+L")), false);
    assert.equal(run(press("Alt+L")), null);
    off.delete("core:browser");
    assert.equal(run(press("Alt+L")), "core:browser");
});

test("nothing that decides, sends, or spends has a key here", () => {
    assert.doesNotMatch(
        Object.values(ACTIONS)
            .map(({ label }) => label)
            .join("\n"),
        /allow|deny|approve|send|spend|stop pi|restart|sign/i,
    );
});

test("a person's key comes first, then the app's, then an extension's in the server's order", () => {
    extensions = [
        extension("a", "Alt+E"),
        extension("b", "Alt+Shift+D"),
        extension("c", "Alt+Shift+D"),
    ];
    assert.equal(run(press("Alt+E")), "core:files");
    assert.equal(row("ext:a").key, null);
    assert.equal(row("ext:a").taken, "Toggle Files & Changes panel");
    assert.equal(run(press("Alt+Shift+D")), "ext:b");
    assert.equal(row("ext:c").taken, "b");

    choices = { "ext:c": "Alt+E" };
    assert.equal(run(press("Alt+E")), "ext:c");
    assert.equal(row("core:files").taken, "c");
    assert.equal(actionText("core:files"), "");
    assert.equal(actionChips("core:files"), undefined);
    assert.equal(row("ext:a").taken, "c");

    // Gone with its module, and back with it: the choice stays, and holds nothing meanwhile.
    extensions = [];
    assert.equal(run(press("Alt+E")), "core:files");
    // An extension's Shift key is its own, though the app's key takes Shift too.
    extensions = [extension("d", "Alt+Shift+N")];
    assert.equal(run(press("Alt+Shift+N")), "ext:d");
    assert.equal(run(press("Alt+N")), "core:new-session");
});

test("the key a person gives Done when starts its command, and is free while it is off", async () => {
    const { dockAvailable, launcherAction } = (await web("panel-dock.js")) as {
        dockAvailable(spec: Record<string, unknown>): boolean;
        launcherAction(...given: unknown[]): Record<string, unknown>;
    };
    const { default: setup } = (await import(
        new URL("../src/server/extensions/goals/index.js", import.meta.url).href
    )) as { default(pocket: Record<string, unknown>): void };
    const { keyFits } = (await web("shipped-points.js")) as {
        keyFits(item: string, draft: string): boolean;
    };
    const inserted: unknown[] = [];
    // The message box: what is in it, and what is selected there.
    let box = { draft: "", selection: [0, 0] };
    const adds = new Map<string, Record<string, unknown>>();
    let on = true;

    setup({
        use: (service: string) => service === "core:goals" && { available: () => on },
        insertText(text: string, options: unknown) {
            inserted.push([text, options]);
            box = { draft: `${box.draft}${text}`, selection: [text.length, text.length] };
        },
        launcher: (spec: Record<string, unknown>) => adds.set(String(spec.id), spec),
    });

    const spec = adds.get("until")!;
    const record = { title: "Done when", gone: false, adds: { launcher: adds } };

    // As `extension-ui.js` gives the module's action, with the name that people's choices are saved under.
    const offered = () => {
        extensions = [
            ...(dockAvailable(spec)
                ? [
                      {
                          ...launcherAction(
                              record,
                              spec,
                              "core:until",
                              (_: unknown, it: typeof spec) => (it.run as () => void)(),
                          ),
                          when: () => keyFits("core:until", box.draft),
                      },
                  ]
                : []),
            extension("a", "Alt+U"),
        ];
    };

    // It asks for no key: another module's stays where it was.
    offered();
    assert.equal(row("core:until").key, null);
    assert.equal(run(press("Alt+U")), "ext:a");
    assert.deepEqual(inserted, []);

    choices = { "core:until": "Alt+U" };
    assert.equal(runKey(press("Alt+U"), { apple: false }), true);
    assert.deepEqual(inserted, [["/until ", { inline: true }]]);
    assert.equal(box.draft, "/until ");
    assert.equal(row("ext:a").taken, "Done when");

    // With words in the box, the key does nothing: they stay as they are, with what is selected in them.
    for (const draft of ["Fix the tests", "/until ", " "]) {
        box = { draft, selection: [0, 1] };
        const event = press("Alt+U");

        assert.equal(runKey(event, { apple: false, typing: true }), false);
        assert.equal(event.prevented, false);
        assert.deepEqual(box, { draft, selection: [0, 1] });
        assert.equal(inserted.length, 1);
    }

    assert.equal(keyFits("core:plan", "Fix the tests"), true, "only a key that starts a command");
    box = { draft: "", selection: [0, 0] };

    // Off, it has no row and holds no key. The choice stays for when it is on again.
    on = false;
    offered();
    assert.equal(row("core:until"), undefined);
    assert.equal(run(press("Alt+U")), "ext:a");
    on = true;
    offered();
    assert.equal(run(press("Alt+U")), null, "not the other module's");
    assert.equal(inserted.length, 2);
});

test("a changed key stops working where it was, and none is none", () => {
    choices = { "core:new-session": "Alt+J", "core:files": null };
    assert.equal(run(press("Alt+J")), "core:new-session");
    assert.equal(run(press("Alt+N")), null);
    assert.equal(run(press("Alt+Shift+J")), null);
    assert.equal(run(press("Alt+E")), null);
    assert.equal(actionText("core:new-session"), "Alt+J");
    // What storage cannot mean is no choice.
    choices = { "core:new-session": "N", "core:files": 7 as never, "core:pip": "Alt+3" };
    assert.equal(run(press("Alt+N")), "core:new-session");
    assert.equal(run(press("Alt+E")), "core:files");
    assert.equal(run(press("Alt+A")), "core:pip");
});

test("a key does nothing where its action cannot run, and holds none where its feature is off", () => {
    blocked.add("core:pip");
    assert.equal(run(press("Alt+A")), null);
    declines.add("core:dictation");
    assert.equal(runKey(press("Alt+V")), false);
    extensions = [extension("a", "Alt+B")];
    off.add("core:browser");
    assert.equal(row("core:browser"), undefined);
    assert.equal(run(press("Alt+B")), "ext:a");
});

test("an extension's action does not run under a sheet, nor again while its key is held", () => {
    extensions = [extension("a", "Alt+Shift+D")];
    assert.equal(run(press("Alt+Shift+D"), { covered: true }), null);
    const held = press("Alt+Shift+D", { repeat: true });

    assert.equal(run(held), null, "no second run");
    assert.equal(held.prevented, true, "and the browser does not get the key");
});

test("a text field keeps what types, moves, and deletes", () => {
    extensions = [
        extension("a", "Ctrl+E"),
        extension("b", "Ctrl+ArrowLeft"),
        extension("c", "Alt+Backspace"),
        extension("d", "Ctrl+Alt+J"),
    ];
    const field = { typing: true };

    assert.equal(run(press("Alt+N"), field), "core:new-session");
    assert.equal(run(press("Alt+ArrowDown"), field), "core:next-session");
    assert.equal(run(press("Ctrl+ArrowLeft"), field), null);
    assert.equal(run(press("Ctrl+ArrowLeft")), "ext:b");
    assert.equal(run(press("Alt+Backspace"), field), null);
    assert.equal(run(press("Ctrl+E"), field), "ext:a");

    const mac = { typing: true, apple: true };

    assert.equal(run(press("Alt+N"), mac), null);
    assert.equal(run(press("Alt+ArrowDown"), mac), null);
    assert.equal(run(press("Ctrl+E"), mac), null);
    assert.equal(run(press("Ctrl+Alt+J"), mac), "ext:d");
    assert.equal(run(press("Alt+N"), { apple: true }), "core:new-session");
    assert.equal(run(press("Alt+N", { getModifierState: () => true })), null, "AltGr types");
    assert.equal(pressedAction(press("n")), undefined);
});

test("Assistant mode and the sessions' numbers keep their keys", () => {
    assistant = { code: "Space", alt: true, anyShift: true };
    extensions = [
        extension("a", "Alt+Space"),
        extension("b", "Alt+Shift+Space"),
        extension("c", "Alt+Shift+2"),
    ];
    assert.deepEqual(
        extensions.map(({ id }) => row(id as string).taken),
        ["Assistant mode", "Assistant mode", "Jump to a session"],
    );
    assistant = null;
    assert.equal(row("ext:a").taken, null);
});

test("recording takes a real press of a key that an action can have", () => {
    const record = (event: ReturnType<typeof press>, apple = false) =>
        recordAction(event, "core:files", apple);

    assert.deepEqual(record(press("Alt", { altKey: true })), { pending: true });
    assert.deepEqual(record(press("Escape")), { cancel: true });
    assert.deepEqual(record(press("Alt+J", { isTrusted: false })), { pending: true });
    assert.deepEqual(record(press("Alt+J", { isComposing: true })), { pending: true });
    assert.match(record(press("j")).reason!, /^Hold Ctrl or Alt/);

    for (const [key, more] of [
        ["c", { ctrlKey: true }],
        ["k", { ctrlKey: true }],
        ["Enter", { ctrlKey: true }],
        ["3", { altKey: true }],
        ["3", { altKey: true, shiftKey: true }],
    ] as const) {
        assert.ok(record(press(key, more)).reason, key);
    }

    assert.ok(record(press("Alt+J", { getModifierState: () => true })).reason);
    // Option+J on a Mac types ∆, and Option+/ types ÷.
    assert.equal(writeKey(record(press("Alt+J", { key: "∆" }), true).key!), "Alt+J");
    assert.equal(writeKey(record(press("÷", { altKey: true, code: "Slash" }), true).key!), "Alt+/");
    assert.equal(writeKey(record(press(" ", { altKey: true, code: "Space" })).key!), "Alt+Space");
    assert.equal(writeKey(record(press("+", { ctrlKey: true, altKey: false })).key!), "Ctrl++");
    assert.equal(writeKey(record(press("F8")).key!), "F8");
    // What it records is what it then runs on, and reads back the same.
    choices = {
        "core:files": writeKey(record(press("?", { ctrlKey: true, shiftKey: true })).key!),
    };
    assert.equal(run(press("?", { ctrlKey: true, shiftKey: true })), "core:files");
    assert.equal(record(press("Alt+A")).taken?.id, "core:pip");
    assert.equal(record(press("Alt+E")).taken, undefined, "its own key is free to it");
});

test("a key moves from one action to another, and Reset gives it back", () => {
    const set = (id: string, text: string | null | undefined) => {
        choices = withKey(choices, id, typeof text === "string" ? parseActionKey(text) : text);
    };

    set("core:pip", "Alt+E");
    assert.deepEqual(choices, { "core:pip": "Alt+E" });
    assert.equal(row("core:files").taken, "Toggle PiP");
    set("core:pip", undefined);
    assert.deepEqual(choices, {});
    assert.equal(run(press("Alt+E")), "core:files");

    // From an action that the person gave it to: that one has none then.
    set("core:pip", "Alt+J");
    set("core:peeks", "Alt+J");
    assert.deepEqual(choices, { "core:pip": null, "core:peeks": "Alt+J" });
    // The key it starts with is no choice.
    set("core:pip", "Alt+A");
    assert.deepEqual(choices, { "core:peeks": "Alt+J" });
    set("core:peeks", null);
    assert.equal(row("core:peeks").key, null);

    // An extension's own key, which the app's comes before: only a choice gets it.
    choices = {};
    extensions = [extension("a", "Alt+E")];
    set("ext:a", "Alt+E");
    assert.deepEqual(choices, { "ext:a": "Alt+E" });
    assert.equal(run(press("Alt+E")), "ext:a");
});

test("keys read as each system writes them", () => {
    assert.equal(keyText(parseActionKey("Mod+Shift+J", true)!, true), "Shift+⌘J");
    assert.equal(keyText(parseActionKey("Mod+Shift+J", false)!, false), "Ctrl+Shift+J");
    assert.equal(keyText(parseActionKey("Alt+ArrowUp")!), "Alt+↑");
    assert.equal(resolveKeys([{ id: "a", label: "A", core: true }])[0]!.key, null);
});
