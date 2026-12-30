// Local to one opening of a page, sheet or panel, or to one place where the app draws what modules add. No storage, model
// fields, replay or DOM reads of input values.
import { Component, createContext, createRef, h } from "preact";
import { useContext, useLayoutEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import { store } from "./store-state.js";

const editor = (element) =>
    element.matches('textarea, input[type="text"], input:not([type]), input[type="search"]');

/** An owned panel has no host element. Mark just the original drawing inside its guard, not a wrapper's
 * siblings or the surrounding workspace. No layout box, global lookup or private Preact fields. */
export function ownedDock() {
    const start = createRef();
    const end = createRef();

    return {
        mark: (node) => [h("template", { ref: start }), node, h("template", { ref: end })],
        get current() {
            const root = start.current?.nextElementSibling;

            return root &&
                end.current &&
                root.nextElementSibling === end.current &&
                root.hasAttribute("data-dock")
                ? root
                : null;
        },
    };
}

/**
 * The same for a view, which can draw any number of elements, or none. The app's styles look at its place in the window,
 * so it gets no element around it: only a mark on each side. It has the 2 things that `ScreenDraft` asks of a body.
 */
export function ownedPlace() {
    const start = createRef();
    const end = createRef();

    const after = (one, other) =>
        one.isConnected &&
        other.isConnected &&
        one.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING;

    const place = {
        scrollTop: 0,
        contains: (node) =>
            Boolean(
                start.current &&
                end.current &&
                after(start.current, node) &&
                after(node, end.current),
            ),
    };

    return {
        mark: (node) => [h("template", { ref: start }), node, h("template", { ref: end })],
        get current() {
            return start.current && end.current ? place : null;
        },
    };
}

/**
 * The places inside a drawing of the app, by what each is about. When the drawing changes for a new version, they go and
 * come back in the same commit: what `turn` holds then is for the same place there, and `settle` ends the rest. It
 * belongs to that drawing: it ends with it, and nothing is left for a later one.
 */
const nest = () => ({ places: new Map(), turning: false, version: undefined });

const Inside = createContext(null);

/** Before what is around the places draws another version. */
function turn(inside, version) {
    if (inside.version !== version) {
        inside.version = version;
        inside.turning = true;
    }
}

/** After it drew. `waiting`: there is only something in between now, and the version to come can still have them. */
function settle(inside, waiting) {
    inside.turning = false;

    if (!waiting) {
        for (const [key, held] of inside.places) {
            if (!held.mounted) {
                inside.places.delete(key);
                endMounts(held);
            }
        }
    }
}

function endMounts({ mounts }) {
    for (const { opening } of mounts.values()) {
        opening.end();
    }

    mounts.clear();
}

/** Around places that go with something other than a draft: rows, when another view or version draws them. */
export function Nest({ version, children }) {
    const around = useContext(Inside);
    const own = useMemo(nest, []);
    const inside = around ?? own;
    const last = useRef(version);

    if (last.current !== version) {
        last.current = version;
        inside.turning = true;
    }

    useLayoutEffect(() => {
        if (inside.turning) {
            settle(inside);
        }
    });

    return h(Inside.Provider, { value: inside }, children);
}

/**
 * What one opening keeps, from when it shows until `open()` first says no. It is not the frame's: another arrangement of
 * the window draws the same open page in another place, and the frame there goes on with it. It listens to the store, so
 * it ends with a close (the app closes what a module had open when it goes) or another session or person, whether a
 * frame is there or not. `gone` hears that the store ended it.
 */
export function draftOpening(open, gone) {
    let ended = !open();
    let stop;

    const opening = {
        values: new Map(),
        scroll: new Map(),
        focus: null,
        top: undefined,
        schema: undefined,
        inside: nest(),
        current: () => !ended && open(),
        keep(name, value) {
            if (!ended) {
                opening.values.set(name, value);
            }
        },
        end() {
            ended = true;
            stop?.();
            opening.clear();

            for (const held of opening.inside.places.values()) {
                endMounts(held);
            }

            opening.inside.places.clear();
        },
        forgetFocus() {
            opening.focus?.stop.abort();
            opening.focus = null;
        },
        clear() {
            opening.values.clear();
            opening.scroll.clear();
            opening.forgetFocus();
            opening.top = undefined;
        },
    };

    if (!ended) {
        stop = store.subscribe(() => {
            if (!open()) {
                opening.end();
                gone?.();
            }
        });
    }

    return opening;
}

let openings = 0;

/**
 * The drafts of what modules add to one place that the app draws, such as a step, a view or a row. They belong to the
 * component that calls this, for as long as it is mounted: two mounts of the same place share nothing, and nothing waits
 * for the next one. Only a new version of the drawing around it (`nest`) hands them to the same place inside itself.
 *
 * `target` is what the place is about, by the app's own ids. The answer gives `{ key, body, opening }` for a contribution
 * by its id, never by its position. One that this draw did not ask for ends, unless `waits(id, point)` says that a new
 * version is on its way: then its words stay here while there is nothing to draw.
 */
export function useDraftMounts(conversationId, target, waits, body = createRef) {
    const [, again] = useReducer((n) => n + 1, 0);
    const around = useContext(Inside);
    const at = `${conversationId} ${target}`;
    const held = useMemo(() => {
        const before = around?.places.get(at);

        if (before && !before.mounted) {
            before.mounted = true;

            return before;
        }

        const now = { mounts: new Map(), mounted: true };

        // A second one of the same place keeps its own, and hands it to nobody.
        if (around && !before) {
            around.places.set(at, now);
        }

        return now;
    }, [around, at]);
    const { mounts } = held;
    const drawn = new Set();

    held.again = again;

    useLayoutEffect(() => {
        for (const [id, { point, opening }] of mounts) {
            if (!drawn.has(id) && !waits(id, point)) {
                mounts.delete(id);
                opening.end();
            }
        }
    });
    useLayoutEffect(
        () => () => {
            const kept = around?.places.get(at) === held;

            held.mounted = false;

            if (!kept || !around.turning) {
                endMounts(held);

                if (kept) {
                    around.places.delete(at);
                }
            }
        },
        [held],
    );

    const draftOf = (id, point, instance) => {
        const before = mounts.get(id);

        drawn.add(id);

        if (before?.point === point && before.instance === instance && before.opening.current()) {
            return before;
        }

        const { me } = store.state;
        const same = (now) =>
            now === me ||
            (now?.id === me?.id &&
                now?.role === me?.role &&
                String(now?.sessions) === String(me?.sessions));
        const visited = store.state.conversationId === conversationId;
        const opening = draftOpening(
            () =>
                same(store.state.me) && (!visited || store.state.conversationId === conversationId),
            () => held.again(),
        );
        const mount = { key: `draft:${++openings}`, body: body(), point, instance, opening };

        before?.opening.end();
        mounts.set(id, mount);

        return mount;
    };

    return Object.assign(draftOf, { any: mounts.size > 0 });
}

/**
 * Around what a place shows while its view is on its way: the places in both are the same ones. Without `mount` it only
 * keeps this position in the tree.
 */
export function Meanwhile({ mount, children }) {
    const around = useContext(Inside);
    const inside = mount?.opening.inside;

    if (inside) {
        turn(inside, null);
    }

    useLayoutEffect(() => {
        if (inside) {
            settle(inside, true);
        }
    });

    return h(Inside.Provider, { value: inside ?? around }, children);
}

/** The view is here. What stood in for it goes before the frame below draws. */
export function resume({ opening: { inside } }) {
    if (inside.version === null) {
        inside.turning = true;
    }
}

/**
 * The frame survives a loader or a failed setup, and its opening survives the frame. Only its owner gets this hook, never
 * a wrapper.
 */
export class ScreenDraft extends Component {
    elements = new Map();
    uses = new Set();

    // Finish the local composition before replacing the native field. The retired module has already
    // lost its registrations and route access. A close or a different opening never waits.
    shouldComponentUpdate(next) {
        this.waits =
            this.composing &&
            next.record !== this.shown &&
            next.opening === this.drawn?.opening &&
            next.opening.current();

        return !this.waits;
    }

    start = (event) => {
        this.composing = { field: event.target };
    };

    finish = (event) => {
        const turn = this.composing;

        if (turn?.field === event.target) {
            // The final input can follow compositionend. Do not cut off a newer composition.
            setTimeout(() => {
                if (this.composing === turn) {
                    this.composing = null;

                    // Only what waited. Between a new setup and its first draw, the props here are of the version that
                    // went: to draw that again would mount it again, and lose the focus.
                    if (this.waits) {
                        this.waits = false;
                        this.forceUpdate();
                    }
                }
            }, 0);
        }
    };

    useDraft(name, initial, ref) {
        const { opening } = this.props;
        const [, again] = useReducer((n) => n + 1, 0);
        // A view can stay where it is while the session or row that it shows becomes another. Its words are not of that
        // one: it starts again with the opening, and a setter from before does nothing.
        const { cell, set } = useMemo(() => {
            const resumed = opening.values.has(name);
            const cell = {
                resumed,
                value: resumed
                    ? structuredClone(opening.values.get(name))
                    : typeof initial === "function"
                      ? initial()
                      : initial,
            };

            return {
                cell,
                set: (next) => {
                    const value = typeof next === "function" ? next(cell.value) : next;

                    if (this.props.opening === opening && !Object.is(value, cell.value)) {
                        cell.value = value;
                        again();
                    }
                },
            };
        }, [opening]);
        const { value, resumed } = cell;

        useLayoutEffect(() => {
            this.uses.add(again);

            return () => this.uses.delete(again);
        }, []);
        // Keep only committed data. A setter retained after unmount cannot change the next drawing.
        useLayoutEffect(() => {
            opening.keep(name, value);
        }, [value, opening]);
        useLayoutEffect(() => {
            const field = ref?.current;

            if (!field || !this.props.body.current?.contains(field)) {
                return;
            }

            const stop = new AbortController();
            const { signal } = stop;

            this.elements.set(name, field);

            if (editor(field)) {
                field.addEventListener("compositionstart", this.start, { signal });
                field.addEventListener("compositionend", this.finish, { signal });
                field.addEventListener("blur", this.finish, { signal });
            }

            // A detail editor may not even mount until a fetch finishes. Its layout effects can size it first.
            if (opening.scroll.has(name) || opening.focus?.name === name) {
                queueMicrotask(() => this.restore(name, field));
            }

            return () => {
                // A field that goes in the middle of a word sends no end of its own.
                this.finish({ target: field });
                this.elements.delete(name);
                stop.abort();
            };
        }, [opening]);

        return [value, set, resumed];
    }

    // Of what is drawn now. While an edit waits for the end of a word, `props` already has the next frame. When the window
    // takes the frame out, the ref to the body around it is empty before this component hears of it.
    root() {
        return this.drawn?.body.current ?? this.drawn?.root;
    }

    // Removing the module's stylesheet can already collapse its scrollers, before the next render.
    captureScroll = () => {
        const { opening } = this.props;

        if (opening.current()) {
            const root = this.root();

            opening.top = root?.scrollTop;

            for (const [name, field] of this.elements) {
                if (root?.contains(field)) {
                    opening.scroll.set(name, { top: field.scrollTop, left: field.scrollLeft });
                }
            }
        }
    };

    // Before the old tree comes out, not at import time: the person may have moved on by then.
    getSnapshotBeforeUpdate() {
        const { record, opening, moves } = this.props;

        if (this.shown && (moves || this.shown !== record) && opening.current()) {
            this.captureFocus(this.root());
        }
    }

    captureFocus(root) {
        const { opening } = this.props;

        for (const [name, field] of this.elements) {
            if (document.activeElement === field && root?.contains(field) && editor(field)) {
                const stop = new AbortController();

                opening.forgetFocus();
                opening.focus = {
                    name,
                    stop,
                    range: [field.selectionStart, field.selectionEnd, field.selectionDirection],
                };

                for (const event of ["pointerdown", "keydown", "focusin"]) {
                    addEventListener(event, opening.forgetFocus, {
                        capture: true,
                        signal: stop.signal,
                    });
                }
            }
        }
    }

    restore(name, field) {
        const { opening, body, kind } = this.props;

        if (
            !opening.current() ||
            this.elements.get(name) !== field ||
            !body.current?.contains(field)
        ) {
            return;
        }

        if (opening.focus?.name === name) {
            const { range } = opening.focus;
            const { launcher, auth, sheet } = store.state;

            opening.forgetFocus();

            if (
                editor(field) &&
                !(kind !== "launcher" && launcher) &&
                !auth &&
                !(kind !== "sheet" && sheet) &&
                document.hasFocus() &&
                document.activeElement === document.body
            ) {
                field.focus({ preventScroll: true });
                field.setSelectionRange(...range);
            }
        }

        const at = opening.scroll.get(name);

        if (at) {
            opening.scroll.delete(name);
            field.scrollTop = at.top;
            field.scrollLeft = at.left;
        }
    }

    listen(record) {
        if (this.shown === record) {
            return;
        }

        this.shown?.beforeDispose?.delete(this.captureScroll);
        this.shown = record;

        if (record) {
            (record.beforeDispose ??= new Set()).add(this.captureScroll);
        }
    }

    componentDidMount() {
        this.settle();
    }

    componentDidUpdate() {
        this.settle();
    }

    settle() {
        const { schema, body, record, opening, moves } = this.props;

        // A component that kept its own drawing has not heard of another opening.
        if (this.drawn && this.drawn.opening !== opening) {
            for (const again of this.uses) {
                again();
            }
        }

        this.drawn = { body, root: body.current, opening };
        settle(opening.inside, record?.status === "loading");

        // The place of a row in its list can change. The browser takes the focus from an element that moves.
        if (moves && opening.focus) {
            const { name } = opening.focus;

            if (this.elements.has(name)) {
                this.restore(name, this.elements.get(name));
            }
        }

        this.listen(schema && record);

        if (this.shown && opening.current() && opening.top !== undefined) {
            if (body.current) {
                body.current.scrollTop = opening.top;
            }

            opening.top = undefined;
        }
    }

    // The window can take this frame out and draw the open page elsewhere. Its elements are still in the page here.
    // What a retired module left to restore is older, and right: its styles were there then. This ends the word that an
    // input method was in: the browser does not carry it to another field. The words shown stay, with the caret there.
    componentWillUnmount() {
        const { opening } = this.props;

        // The places inside go with it, and come back with it.
        opening.inside.turning = opening.current();

        if (this.shown && opening.current()) {
            const root = this.root();

            opening.top ??= root?.scrollTop;

            for (const [name, field] of this.elements) {
                if (root?.contains(field) && !opening.scroll.has(name)) {
                    opening.scroll.set(name, { top: field.scrollTop, left: field.scrollLeft });
                }
            }

            this.captureFocus(root);
        }

        this.listen(null);
        this.composing = null;
        this.hook = null;
    }

    render({ record, schema, draw, opening }) {
        if (record?.status === "ready" && opening.schema !== schema) {
            opening.schema = schema;
            opening.clear();

            // Not for a new opening of what is there: a component can have this hook since its first draw.
            if (!this.drawn || this.drawn.opening === opening) {
                this.hook = null;
                this.listen(null);
            }
        }

        turn(opening.inside, record);

        return h(Inside.Provider, { value: opening.inside }, this.frame(record, schema, draw));
    }

    frame(record, schema, draw) {
        if (!schema) {
            this.owner = null;
            this.hook = null;

            return draw();
        }

        if (!this.hook || this.owner !== record) {
            this.owner = record;

            const hook = (...args) => {
                if (this.hook !== hook) {
                    throw new Error("This draft is no longer open");
                }

                return this.useDraft(...args);
            };

            this.hook = hook;
        }

        return draw(this.hook);
    }
}
