// Which activity groups in the conversation open (web/activity-fold.js): a click or a jump first, then a thought alone
// in its group by Keep activity folded and Show thinking's mode, then the newest and live groups by Keep activity folded.
import assert from "node:assert/strict";
import { test } from "node:test";

type Lone = { partial?: boolean; streaming?: boolean; text?: string };
type Args = {
    chosen?: boolean;
    lone?: Lone | null;
    live?: boolean;
    newest?: boolean;
    words?: boolean;
    fold?: boolean;
};
type Viewer = { me: { id: number } | null; conversationId: number };
type ActivityFold = {
    activityOpen: (args: Args) => boolean;
    openTools(store: {
        state: Viewer;
        subscribe(listener: (state: Viewer) => void): void;
    }): (
        session: number,
        entry: number | undefined,
        call: string,
    ) => { open: boolean; set(value: boolean): void } | undefined;
};

// A plain ES module of the web app's: a path the type checker does not follow, as it has no types of its own.
const { activityOpen, openTools } = (await import(
    new URL("../web/activity-fold.js", import.meta.url).href
)) as ActivityFold;

const thought = (fields: Partial<Lone> = {}): Lone => ({ text: "a thought", ...fields });

test("only this visit's matching tool reopens when a new provider draws it", () => {
    const state = { me: { id: 1 }, conversationId: 2 };
    let visit: (state: Viewer) => void;
    const step = openTools({
        state,
        subscribe(listener) {
            visit = listener;
        },
    });
    const first = step(2, 3, "read")!;

    first.set(true);
    visit!(state);
    assert.equal(step(2, 3, "read")?.open, true);
    assert.equal(step(2, 4, "read")?.open, false);
    assert.equal(step(2, 3, "write")?.open, false);
    assert.equal(step(2, undefined, "read"), undefined);
    assert.equal(step(4, 3, "read"), undefined);
    first.set(false);
    assert.equal(step(2, 3, "read")?.open, false);

    for (const away of [
        { ...state, conversationId: 4 },
        { ...state, me: { id: 5 } },
        { ...state, me: null },
    ]) {
        const old = step(2, 3, "read")!;

        old.set(true);
        visit!(away);
        visit!(state);
        old.set(true);
        assert.equal(step(2, 3, "read")?.open, false);
    }
});

test("a thought alone starts folded with Show thinking folded or off", () => {
    assert.equal(activityOpen({ lone: thought(), words: false, newest: true }), false);
    assert.equal(activityOpen({ lone: thought(), words: false, live: true }), false);
});

test("a thought alone opens with Show thinking on open, once it is written", () => {
    assert.equal(activityOpen({ lone: thought(), words: true }), true);
    // A thought being written shows above the live line, not here.
    assert.equal(activityOpen({ lone: thought({ streaming: true }), words: true }), false);
    // A blank one has nothing to open.
    assert.equal(activityOpen({ lone: thought({ text: "  " }), words: true }), false);
});

test("Keep activity folded keeps a thought alone shut, and a click opens it", () => {
    assert.equal(activityOpen({ lone: thought(), words: true, fold: true }), false);
    assert.equal(activityOpen({ lone: thought(), words: true, fold: true, chosen: true }), true);
});

test("a thought whose words have not come stays folded, whoever asks for it", () => {
    const lone = thought({ partial: true });

    assert.equal(activityOpen({ lone, words: true }), false);
    assert.equal(activityOpen({ lone, chosen: true }), false);
});

test("a click opens a thought that starts folded, and closes one that starts open", () => {
    assert.equal(activityOpen({ lone: thought(), words: false, chosen: true }), true);
    assert.equal(activityOpen({ lone: thought(), words: true, chosen: false }), false);
});

test("Keep activity folded keeps a group closed whatever it does", () => {
    const closed = [
        { live: true },
        { newest: true },
        { live: true, newest: true },
        { live: false, newest: false },
    ];

    for (const group of closed) {
        assert.equal(activityOpen({ ...group, fold: true }), false);
    }
});

test("without Keep activity folded, the newest and live groups open", () => {
    assert.equal(activityOpen({ live: false, newest: false }), false);
    assert.equal(activityOpen({ newest: true }), true);
    assert.equal(activityOpen({ live: true }), true);
    assert.equal(activityOpen({ live: true, fold: false }), true);
});

test("a click on a group's line wins over Keep activity folded", () => {
    assert.equal(activityOpen({ newest: true, fold: true, chosen: true }), true);
    assert.equal(activityOpen({ newest: true, chosen: false }), false);
});
