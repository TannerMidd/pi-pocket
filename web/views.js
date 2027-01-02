// A view replaces one drawing. Unlike the ordered items of slots.js, only the person's choice can replace it.
// The app's own places are below; a module's point (`points.js`) draws the same way, by its full name. When the person
// chose nothing, the place's named default draws, and without it what the place itself gives.
// extension-ui.js owns registrations and their lifetimes. It supplies the lookup so that core views need not import it.
import { createContext, h } from "preact";
import { useContext, useLayoutEffect, useMemo, useReducer, useRef, useState } from "preact/hooks";
import { acceptedData, CORE_POINTS } from "./points.js";
import { Meanwhile, ownedPlace, resume, ScreenDraft, useDraftMounts } from "./screen-draft.js";
import { behaviorSlot, drawingSlot, layerSlot } from "./screens.js";
import { store } from "./store-state.js";
import { viewChoice } from "./view-choices.js";
import { reviewOf } from "./view-access.js";

export { VIEW_SLOTS, LAYOUT_VIEWS } from "./points.js";

let source;
let nextReader = 0;
const failed = new WeakSet();
/** What each `RowName` on the page says now: its element, and the row that it names. */
const named = new WeakMap();
/** Its words, in a closed shadow root: the element that an author can reach has no text. */
const words = new WeakMap();
/** The views being drawn around a component, innermost first: `{ scope, spec, up }`. */
const Drawing = createContext(null);
/** The part where a whole-window view asks the host to draw its Decisions surface (`decisions.js`). */
const DECISIONS_ANCHOR = "DecisionsAnchor";
/** How deep a view may draw its own place: a tree's rows do, and one that never ends must. */
const NESTED = 32;

export function setViewSource(next) {
    source = next;
}

/**
 * Available choices, including a view that failed. A new registration gets another try. The place's default is none of
 * them: no choice at all gives it.
 */
export function viewOptions(slot) {
    const keyed = source?.keyed?.(slot, failed);
    const usual = (keyed ? keyed.standard : source?.standard(slot))?.spec;

    return (keyed?.options ?? source?.list(slot) ?? [])
        .filter(({ spec }) => spec !== usual)
        .map(({ id, spec, pocket, record }) => ({
            id,
            review: reviewOf(slot, { id, record, spec }, true),
            title: spec.title,
            module: pocket.module,
            moduleTitle: pocket.title,
            failed: failed.has(spec),
        }))
        .filter(
            ({ review }) => !review?.unavailable && (slot !== "core:composer-editor" || review),
        );
}

function active(slot) {
    const view = selected(slot);
    const review = reviewOf(slot, view);

    // Unlike the transcript's older display-only contract, the editor always needs draft access.
    if (slot === "core:composer-editor" && !review) {
        return null;
    }

    return review?.granted === false ? null : view;
}

/** Only the person's local, informed choice can use the current server declaration. */
export function viewAccess(slot, kind) {
    const review = reviewOf(slot, selected(slot));

    return review?.kind === kind && review.granted;
}

function selected(slot) {
    const keyed = source?.keyed?.(slot, failed);

    if (keyed) {
        return keyed.chosen ?? null;
    }

    const id = viewChoice(drawingSlot(slot));
    const view = id && source?.find(id);

    if (view && view.point === slot && !failed.has(view.spec)) {
        return view;
    }

    // A companion such as the session index follows the chosen list when it can.
    const follows = CORE_POINTS[slot]?.follows;
    const lead = follows ? active(follows) : null;
    const own = ({ pocket, spec }) => pocket.module === lead.pocket.module && !failed.has(spec);

    return (lead && source.list(slot).find(own)) || null;
}

/** A place's default from a module, unless it failed: the source knows which one that is. */
function standard(slot) {
    const keyed = source?.keyed?.(slot, failed);
    const view = keyed ? keyed.standard : source?.standard(slot);

    return view && !failed.has(view.spec) ? view : null;
}

export const hasView = (slot) => {
    const choice = active(slot);

    return choice !== null && choice.spec !== standard(slot)?.spec;
};

export const viewKey = (slot) => (active(slot) ?? standard(slot))?.key ?? "";

/** The layers that this person has on a screen now, in the modules' order. One that failed there is not among them. */
export const activeLayers = (target) =>
    (source?.layers?.(target) ?? []).filter(
        ({ id, spec }) => viewChoice(layerSlot(target, id)) === id && !failed.has(spec),
    );

export const hasLayers = (target) => activeLayers(target).length > 0;

/** The version of the screen's contract that the view there asks for (`contract`): undefined when it asks for none. */
export const viewContract = (slot) => active(slot)?.spec.contract;

/** A keyed point can give the same drawing to `usePoint`, never the model or parts of a core mount. */
export const viewId = (slot) => (active(slot) ?? standard(slot))?.id;

/**
 * One requested contribution, in this tab, from the instant before the choice. Nothing is remembered between
 * requests. Only a NEW mount which passed the parts check and still stands can count. Never retain a model or DOM.
 */
let checking;

export function checkView(id) {
    // A view stands in 1 place, and a layer on each screen that it names.
    const find = () => [source?.find(id) ?? source?.layer?.(id) ?? []].flat();
    const chosen = ({ layer, point }) =>
        layer ? viewChoice(layerSlot(point, id)) === id : viewId(point) === id;
    const views = find();
    const specs = new Set(views.map(({ spec }) => spec));
    const unavailable = !views.some(({ component, spec }) => component && !failed.has(spec));
    const check = { specs, newMounts: new WeakSet(), valid: new WeakSet(), count: 0 };

    checking = check;

    return {
        // Only count mounts that passed the guard before the first frame and survived until the next.
        seal() {
            check.sealed = true;
        },
        finish(afterFrame) {
            if (checking !== check) {
                return "not_applied";
            }

            checking = undefined;

            const now = find();

            if (
                unavailable ||
                now.length !== specs.size ||
                !now.every(({ spec }) => specs.has(spec))
            ) {
                return "not_applied";
            }

            if (now.some(({ spec }) => failed.has(spec))) {
                return "fallback";
            }

            if (!now.some(chosen)) {
                return "not_applied";
            }

            return afterFrame && check.count > 0 ? "rendered" : "not_shown";
        },
    };
}

/** Read the effective contribution's metadata, for places with an opt-in layout contract. */
export const viewData = (slot) => (active(slot) ?? standard(slot))?.spec.data;

/** A rule's identity and its accepted copy. Never use the drawer's id, or read the author's data during a search. */
export function viewRules(target) {
    const view = active(behaviorSlot(target));
    const data = acceptedData(view?.spec);

    return data && { id: view.id, data };
}

/**
 * What decides in a screen that takes a `behavior`: `read` gets the function of the person's choice for `slot`
 * (`behaviorSlot`), or of the default while they have none. Gives `{ key, value }`, the key naming that version. Null
 * when there is none, and when it fails: then the app decides, never another module.
 */
export function readBehavior(slot, read) {
    const view = viewChoice(slot) ? active(slot) : standard(slot);

    if (!view?.spec.behavior) {
        return null;
    }

    try {
        return { key: view.key, value: read(view.spec.behavior) };
    } catch (error) {
        failed.add(view.spec);
        source.failed(view, error);

        return null;
    }
}

/** A selected control presenter gets no VNodes or actions. Quarantine a broken tree just like
 * a broken view, without waiting a frame or mounting any of its output. */
export function readControl(slot, read) {
    const view = active(slot);

    if (!view?.spec.run || !slot.startsWith("core:controls/")) {
        return null;
    }

    try {
        return read(view.spec.run, view.key);
    } catch (error) {
        failed.add(view.spec);
        source.failed(view, error);

        return null;
    }
}

/** The version that decides now, as `readBehavior` names it: null for the app's own. */
export const behaviorKey = (slot) => {
    const view = viewChoice(slot) ? active(slot) : standard(slot);

    return view?.spec.behavior ? view.key : null;
};

/**
 * Each mount gets stable, zero-prop components. They draw with the latest core callbacks, without exposing those
 * callbacks or private props. Count mounted parts, not calls: a view can move a part, or draw it in a child that
 * updates independently. Check after the commit, when both the old and new positions have settled.
 */
function composition() {
    const instances = new Map();
    const names = new Set();
    const scope = { mounted: false, pending: false, parts: {} };

    function conflict(names, name) {
        if (names.has(name)) {
            return `Render ${name} only once`;
        }

        // The host's Decisions surface goes where a view asks for it, also beside BuiltIn (beta 5 design §2.8).
        if (name === DECISIONS_ANCHOR) {
            return null;
        }

        const drawn = names.size - (names.has(DECISIONS_ANCHOR) ? 1 : 0);

        if (names.has("BuiltIn") || (name === "BuiltIn" && drawn)) {
            return "Render BuiltIn or individual parts, not both";
        }

        const { required = [], exclusive = [] } = scope.data;

        for (const group of [...required, ...exclusive]) {
            if (Array.isArray(group) && group.includes(name) && group.some((n) => names.has(n))) {
                return `Render only one of: ${group.join(", ")}`;
            }
        }

        return null;
    }

    function check() {
        if (scope.pending) {
            return;
        }

        scope.pending = true;
        queueMicrotask(() => {
            scope.pending = false;

            if (!scope.mounted) {
                return;
            }

            const names = new Set();

            for (const { name } of instances.values()) {
                const error = conflict(names, name);

                if (error) {
                    scope.fail(new Error(error));

                    return;
                }

                names.add(name);
            }

            for (const group of scope.data.required ?? []) {
                const options = [group].flat();

                if (!names.has("BuiltIn") && !options.some((name) => names.has(name))) {
                    scope.fail(new Error(`Render parts.${options.join(" or parts.")} or BuiltIn`));

                    return;
                }
            }

            if (checking && !checking.sealed && checking.newMounts.delete(scope)) {
                checking.valid.add(scope);
                checking.count++;
            }

            // A move where the old position disappeared after the new one began to draw.
            for (const [retry, part] of instances) {
                if (part.waiting) {
                    part.waiting = false;
                    retry();
                }
            }
        });
    }

    const drawing = (name) => (name === "BuiltIn" ? scope.original : scope.data.parts?.[name]);

    /**
     * After each draw, every part draws again, also one that the view kept in a memo: it can read what changed. Only
     * those in `steady` wait for a new function, so a long list stays cheap (`describe` in `renderView`).
     */
    function refresh() {
        for (const [retry, each] of instances) {
            const draw = drawing(each.name);
            const same = draw === each.draw && scope.data.steady?.[each.name] === draw;

            if (!each.waiting && !same && each.at !== scope.at) {
                retry();
            }
        }

        // Also a name in a drawing that the author kept: it never says a row that changed or went.
        for (const name of names) {
            say(name);
        }
    }

    function say(name) {
        const id = name.row === undefined ? scope.data.row?.id : name.row;
        const text = (typeof id === "string" && scope.data.name?.(id)) || "";

        if (!words.has(name.node)) {
            // `bdi`: a name can run the other way.
            const line = document.createElement("bdi");

            name.node.attachShadow({ mode: "closed" }).append(line);
            words.set(name.node, line);
        }

        const line = words.get(name.node);

        if (line.textContent !== text) {
            line.textContent = text;
        }

        named.set(name.node, text === "" ? null : id);
    }

    /**
     * The name of a row, as the row itself shows it. The author gives a public id, or nothing beside a row, and gets no
     * text: not in a prop, a node to draw, or the element. It is for the person who looks.
     */
    function RowName({ row }) {
        let around = useContext(Drawing);
        const node = useRef(null);
        const name = useMemo(() => ({}), []);

        while (around && around.scope !== scope) {
            around = around.up;
        }

        useLayoutEffect(() => {
            if (node.current) {
                Object.assign(name, { row, node: node.current });
                names.add(name);
                say(name);
            }
        });
        useLayoutEffect(() => () => names.delete(name), []);

        return around && h("span", { class: "row-name", ref: node });
    }

    function part(name) {
        return function Part() {
            const current = useContext(Drawing);
            const [, retry] = useReducer((n) => n + 1, 0);

            // A retained part cannot restart a core screen in another view or after this mount goes.
            // It can be inside another place that its own view draws.
            let around = current;

            while (around && around.scope !== scope) {
                around = around.up;
            }

            if (!around) {
                return null;
            }

            // Reserve a place before drawing a real part. Never mount two editors, even for one commit.
            if (!instances.has(retry)) {
                const names = new Set(Array.from(instances.values(), (item) => item.name));

                instances.set(retry, { name, waiting: conflict(names, name) !== null });
            }

            useLayoutEffect(() => {
                check();

                return () => {
                    instances.delete(retry);
                    check();
                };
            }, []);

            if (instances.get(retry).waiting) {
                return null;
            }

            const draw = drawing(name);

            Object.assign(instances.get(retry), { draw, at: scope.at });

            return draw?.();
        };
    }

    return Object.assign(scope, { check, part, refresh, RowName, BuiltIn: part("BuiltIn") });
}

/** The rows that the names in `node` say now: null for one whose row is gone. */
export const rowsNamed = (node) =>
    [node, ...node.querySelectorAll(".row-name")]
        .filter((each) => named.has(each))
        .map((each) => named.get(each));

/** Whether this draws inside a view of `point`: what the view goes around must not go through the point again. */
export function useInside(point) {
    let around = useContext(Drawing);

    while (around && around.point !== point) {
        around = around.up;
    }

    return around !== null;
}

/** Between the extension error boundary and the provider, including the optional custom-only frame. */
function Provided({ view, original, describe, wrap, stands, broken, useDraft }) {
    const { spec, pocket } = view;
    const up = useContext(Drawing);
    const scope = useMemo(composition, []);
    const [problem, fail] = useState(null);
    const data = describe();
    const model = data.model ?? {};
    // A retained action follows new handlers for this target only. A switch away and back also retires it.
    const target = useMemo(
        () => (data.reader ? { reader: ++nextReader } : {}),
        [
            model.conversationId,
            model.activeId,
            model.id,
            model.key,
            data.instance,
            data.reader?.visit,
            data.reader?.accessStamp,
            data.reader?.key,
        ],
    );
    // Only the exact chosen drawing, never its BuiltIn, fallback or a separately drawn part. An
    // unmount cancels reads even when an extension kept the previous model or an action from it.
    const [connection, refreshReader] = useReducer((n) => n + 1, 0);
    const reader = useMemo(
        () =>
            data.reader && data.reader.key === view.key
                ? data.reader.open(
                      () => scope.mounted && scope.target === target && stands(),
                      view.record.lifetime.signal,
                  )
                : undefined,
        [target, connection],
    );
    const parts = {};
    const actions = {};
    // The same object for this mount's life: a new one would draw every place inside this one again, at each draw.
    const here = useMemo(() => ({ scope, spec, up, point: view.point }), [scope, spec, up]);

    // `at`: this draw, so a part that drew with it does not draw twice.
    Object.assign(scope, { original, data, fail, target, at: {} });
    useLayoutEffect(() => {
        scope.mounted = true;

        if (checking && !checking.sealed && checking.specs.has(spec)) {
            checking.newMounts.add(scope);
        }

        return () => {
            scope.mounted = false;

            if (checking?.valid.delete(scope)) {
                checking.count--;
            }
        };
    }, []);
    useLayoutEffect(() => reader?.mount(refreshReader), [reader]);

    if (reader?.active()) {
        model.transcript = reader.show(data.reader.source);

        if (data.reader.source.call) {
            data.required = data.required.filter(
                ([first]) => first !== "Label" && first !== "Body",
            );
        }
    }

    useLayoutEffect(scope.check);
    useLayoutEffect(scope.refresh);

    if (problem) {
        throw problem;
    }

    let nested = 0;

    for (let around = up; around; around = around.up) {
        nested += around.spec === spec ? 1 : 0;
    }

    if (nested >= NESTED) {
        const error = new Error("It draws itself without end. Render BuiltIn for the default");

        // Before the throw: what still waits to draw in this pass then draws the default.
        broken(error);

        throw error;
    }

    for (const name of Object.keys(data.parts ?? {})) {
        parts[name] = scope.parts[name] ??= scope.part(name);
    }

    for (const [name, run] of Object.entries(data.actions ?? {})) {
        if (typeof run !== "function") {
            continue;
        }

        actions[name] = (...args) => {
            if (
                scope.mounted &&
                scope.target === target &&
                stands() &&
                (!reader || reader.active())
            ) {
                scope.data.actions?.[name]?.(...args);
            }
        };
    }

    // Only opt-in readers and editors return data. A normal action can return a private value accidentally.
    // The adapter checks permissions again before it resolves. Also retire a result if the mount or view changed.
    for (const name of Object.keys(data.results ?? {})) {
        const current = () => scope.mounted && scope.target === target && stands();

        actions[name] = async (...args) => {
            if (!current()) {
                return;
            }

            try {
                const value = await scope.data.results?.[name]?.(...args);

                return current() ? value : undefined;
            } catch (error) {
                if (current()) {
                    throw new Error(error.message);
                }
            }
        };
    }

    // A module's point gives its props as they are; the app's places give a model, actions, and parts. A layer is beside
    // the body: it gets neither the body nor a part of it.
    const given = data.props ?? {
        model: Object.freeze(model),
        actions: Object.freeze(actions),
        ...(!view.layer && { parts: Object.freeze(parts) }),
        ...(data.row && { row: data.row }),
        ...(data.name && { RowName: scope.RowName }),
    };
    const node = h(view.component, {
        ...given,
        // Forget local history, including after leaving and returning to the same session in one draw.
        ...(reader && { key: target.reader }),
        pocket,
        slot: view.point,
        ...(!view.layer && { BuiltIn: scope.BuiltIn }),
        ...(useDraft && { useDraft }),
    });

    return h(Drawing.Provider, { value: here }, wrap ? wrap(node) : node);
}

/** One view in its place, `original` when it fails. `find` says which view stands there now. `draft` is its own alone. */
function place(Boundary, view, find, original, describe, wrap, draft) {
    const stands = () => find()?.spec === view.spec;

    const broken = (error) => {
        if (stands()) {
            draft?.end();
            failed.add(view.spec);
            source.failed(view, error);
        }
    };

    return h(
        Boundary,
        {
            key: view.key,
            name: `pocket.contribute ${view.id} (${view.point})`,
            recover: original,
            onError: broken,
        },
        h(Provided, {
            view,
            original,
            describe,
            wrap,
            stands,
            broken,
            useDraft: draft?.useDraft,
        }),
    );
}

/**
 * List drawings used inside a core view. Keep the component and its module private, and the parts local to each
 * actual mount. A retained entry cannot draw or run after a change of provider, version, or tool ownership.
 */
const contributions = new WeakMap();

export function listViews(point, tool) {
    return (source?.drawings?.(point, tool) ?? [])
        .filter(({ spec }) => !failed.has(spec))
        .map(({ id, key, data, ownsTool }) => {
            const entry = Object.freeze({ id, key, data, ownsTool });

            contributions.set(entry, () =>
                source
                    .drawings(point, tool)
                    .find(
                        (view) =>
                            view.key === key &&
                            view.ownsTool === ownsTool &&
                            !failed.has(view.spec),
                    ),
            );

            return entry;
        });
}

/** For a component that draws `listViews`: what `renderContribution` needs to keep the drafts of this mount. */
export const useContributionDrafts = (conversationId, target) =>
    useDraftMounts(conversationId, target, source?.waits ?? (() => false));

/**
 * With `drafts`, a contribution that opted in (`draftVersion`) gets `useDraft`. Its frame is outside the guard, which is
 * new for each version. Without, it draws as ever.
 */
export function renderContribution(entry, original, describe, drafts) {
    const find = contributions.get(entry);
    const view = find?.();

    if (!view) {
        return original();
    }

    const draw = (draft) => place(source.Guard, view, find, original, describe, undefined, draft);

    if (!drafts || !view.draftVersion) {
        return draw();
    }

    const { key, body, opening } = drafts(entry.id, view.point, describe().instance);

    return h(ScreenDraft, {
        key,
        kind: "contribution",
        body,
        opening,
        record: view.record,
        schema: view.draftVersion,
        draw: (useDraft) =>
            h(
                "div",
                { ref: body, style: "display: contents" },
                draw({ useDraft, end: opening.end }),
            ),
    });
}

/** Which part of the app has what keeps a draft: a sheet and the launcher take the keyboard from what is under them. */
const kindOf = (opening) =>
    opening === "launcher"
        ? "launcher"
        : opening && opening === store.state.sheet
          ? "sheet"
          : "contribution";

/**
 * For the component that draws layers in one place of a screen: what `renderLayer` needs to keep their drafts. `at` is
 * that place, with the id of the row beside it.
 */
export const useLayerDrafts = (target, at) =>
    useDraftMounts(
        store.state.conversationId,
        `${target} ${at}`,
        (id, point) => viewChoice(layerSlot(target, id)) === id && source.waits(id, point),
    );

/**
 * One of `activeLayers(target)`, for the host to draw beside the body or a row. Each has a guard of its own, so one that
 * fails, changes or goes takes nothing else with it. `wrap` puts the app's own element around it: with `drafts`, that is
 * also what a layer that opted in owns.
 */
export function renderLayer(target, view, describe, wrap, drafts) {
    const now = () => activeLayers(target).find(({ id }) => id === view.id);
    const draw = (around, draft) =>
        place(source.Guard, view, now, () => null, describe, around, draft);

    if (!drafts || !view.draftVersion) {
        return draw(wrap);
    }

    const { opening: screen, row } = describe();
    const { key, body, opening } = drafts(view.id, target, screen);

    return h(ScreenDraft, {
        key,
        kind: kindOf(screen),
        moves: row !== undefined,
        body,
        opening,
        record: view.record,
        schema: view.draftVersion,
        draw: (useDraft) => draw((node) => wrap(node, body), { useDraft, end: opening.end }),
    });
}

/** The layers that last kept a draft beside the rows of a screen, by its name: ids only. */
const rowKeepers = new Map();

/**
 * Whether what stands beside each row of a screen stays in its place: with one of `list` to draw, or while one that kept
 * a draft there has a new version on its way. The rows are the same ones. One that failed, is off or has no choice now
 * is on no way.
 */
export function keepsBeside(target, list) {
    const coming = (rowKeepers.get(target) ?? []).filter(
        (id) =>
            !list.some((each) => each.id === id) &&
            viewChoice(layerSlot(target, id)) === id &&
            source.waits(id, target),
    );
    const here = list.filter(({ draftVersion }) => draftVersion).map(({ id }) => id);

    rowKeepers.set(target, [...here, ...coming]);

    return list.length > 0 || coming.length > 0;
}

/**
 * The view that kept a draft where this person's choice draws now, and that choice: names only. So the place knows what
 * it waits for while the view has no version, and stays the same one until then.
 */
const keepers = new Map();

function keeps(slot, view) {
    const choice = viewChoice(drawingSlot(slot));

    if (view?.draftVersion) {
        keepers.set(slot, { id: view.id, choice });
    } else if (view || keepers.get(slot)?.choice !== choice) {
        keepers.delete(slot);
    }

    return keepers.has(slot);
}

const NOTHING_WAITS = () => false;

/** A place whose view opted in: it holds the draft, above the view's guard, for as long as the app draws the place. */
function KeptPlace({ slot, view, usual, describe, wrap }) {
    const { model, props, opening: screen } = describe();
    const about = model ?? props?.model ?? {};
    const drafts = useDraftMounts(
        about.conversationId ?? store.state.conversationId,
        `${slot} ${about.id} ${about.key}`,
        NOTHING_WAITS,
        ownedPlace,
    );
    const { id } = keepers.get(slot);

    if (!view) {
        const mount = source.waits(id, slot) ? drafts(id, slot, screen) : undefined;

        return h(Meanwhile, { key: "usual", mount }, usual());
    }

    const mount = drafts(id, slot, screen);
    const { body, opening } = mount;

    resume(mount);

    return h(ScreenDraft, {
        key: "view",
        kind: kindOf(screen),
        body,
        opening,
        record: view.record,
        schema: view.draftVersion,
        draw: (useDraft) =>
            body.mark(
                place(source.Guard, view, () => active(slot), usual, describe, wrap, {
                    useDraft,
                    end: opening.end,
                }),
            ),
    });
}

/** The same guarded default as BuiltIn for an individual part, never the surrounding override. */
export function renderDefault(slot, original, describe) {
    const base = standard(slot);

    if (!base) {
        return original();
    }

    // A keyed card draws inside a step, not around a whole screen. Guard the default too.
    const boundary = slot.includes("/") ? source.Guard : source.Boundary;

    return place(boundary, base, () => standard(slot), original, describe);
}

/**
 * What shows in a place: the view this person chose, else the place's default from a module, else `original()`. A
 * failure goes one step down. With neither, there is no wrapper and no cost for the public model.
 *
 * `describe` gives `model`, `actions` and `parts`. A long list also gives its rows' parts as `steady`: each one keeps
 * its function for as long as the row shows the same, so the others do not draw as one grows.
 *
 * A screen can separately read its rule (`viewRules`). No component of the rule's module gets that drawing.
 *
 * A view that opted in (`draftVersion`) keeps its draft in the place. Not with `own: false`, where a module draws it.
 */
export function renderView(slot, original, describe, wrap, { own = true } = {}) {
    const chosen = active(slot);
    const usual = () => renderDefault(slot, original, describe);
    const view = chosen?.component && chosen.spec !== standard(slot)?.spec ? chosen : null;

    if (own && keeps(slot, view)) {
        return h(KeptPlace, { key: `place:${slot}`, slot, view, usual, describe, wrap });
    }

    return view ? place(source.Guard, view, () => active(slot), usual, describe, wrap) : usual();
}
