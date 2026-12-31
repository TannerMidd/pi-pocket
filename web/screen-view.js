// One body, inside the same route and frame. Nothing is copied from a sheet's private props.
import { createContext, h } from "preact";
import { useContext, useLayoutEffect, useRef, useState } from "preact/hooks";
import { takePress } from "./press.js";
import { Nest } from "./screen-draft.js";
import { rowNames, screenInfo } from "./screens.js";
import { store, uid } from "./store-state.js";
import {
    activeLayers,
    hasLayers,
    hasView,
    keepsBeside,
    renderLayer,
    renderView,
    rowsNamed,
    useLayerDrafts,
    viewContract,
    viewKey,
} from "./views.js";

const CONTROL =
    "button, a, label, summary, [role=button], [role=link], [role=menuitem], [role=option]";
const TYPING = "input, textarea, select, [contenteditable]";
const MOVES = new Set(["ArrowUp", "ArrowDown", "Home", "End", "Enter"]);

/** What a person's layers draw beside each row of the screen around: `(id) => node`, or null when there are none. */
const Beside = createContext(null);
/** Inside a row part that a person's own view drew: that view decides what is around it, not the app's list. */
const Alone = createContext(false);

/**
 * Mounts what stands beside a row once the person can see that row, and then keeps it for as long as the row is there. A
 * long list mounts only the part that somebody looked at.
 */
function Seen({ target, id, draw }) {
    const node = useRef(null);
    const drafts = useLayerDrafts(target, `row ${id}`);
    // One that comes back with a new version around it, and has a draft here, was seen.
    const [seen, setSeen] = useState(drafts.any);

    useLayoutEffect(() => {
        if (seen) {
            return;
        }

        const watch = new IntersectionObserver(
            (entries) => entries.some((each) => each.isIntersecting) && setSeen(true),
            { scrollMargin: "120px" },
        );

        watch.observe(node.current);

        return () => watch.disconnect();
    }, [seen]);

    // A press on a button here leaves the keyboard where it is, as one on the row's own does.
    const hold = (event) => {
        if (event.target.closest(CONTROL) && !event.target.closest(TYPING)) {
            event.preventDefault();
        }
    };

    return h("div", { class: "row-extra", ref: node, onMouseDown: hold }, seen && draw(drafts));
}

/** What stands above or below the body: it keeps the drafts there, also while a layer of it has no version to draw. */
function Layers({ target, place, list, draw }) {
    const drafts = useLayerDrafts(target, place);

    return list.map((each) => draw(each, drafts));
}

/**
 * An ordinary row of a screen with `rows`, by its public id. Nothing is around it, so the list stays as it is, and a row
 * does not mount again when a layer beside it comes or goes. Without layers beside rows it is only `children`.
 */
export function ScreenRow({ id, children }) {
    const extra = useContext(Beside)?.(id);
    const both = [children, extra];

    return useContext(Alone) && extra ? h("div", { class: "row-box" }, both) : both;
}

export const listRow = (id, node) => h(ScreenRow, { key: node.key ?? id, id }, node);

/**
 * The ids among `args` that are for a row a name can say. An action of the app's own screens has it first. A module's
 * contract says which of its values is one (`takes`): its text or a row of another list is not.
 */
const rowArgs = ({ rows, takes }, name, args) =>
    takes
        ? args.filter((_, index) => rows !== undefined && takes[name]?.[index]?.row === rows)
        : args.slice(0, 1).filter((id) => typeof id === "string");

/** Whether the control that `click` is on says another row than one of `ids`: then the press is not for that one. */
function saysAnother({ target, within }, ids) {
    const control = target.closest(CONTROL);
    const rows = rowsNamed(control && within.contains(control) ? control : target);

    return rows.length > 0 && ids.some((id) => !rows.includes(id));
}

/**
 * The body, and the layers beside it (`pocket.layer`). The existing view guard owns BuiltIn, parts, fallback and the
 * lifetime of a retained action. The body keeps 1 fixed place here, so a layer that comes, fails or goes mounts nothing
 * else again. `waiting`: the screen has only a part of its rows yet. Then the app draws them itself, for the view too, and
 * the layers stay, so `describe` must tell nothing of those rows.
 *
 * A module can publish more of a screen of its own (`info.contract`). Only a view or a layer that asks for that gets it:
 * `published()` gives what the module offers now, or null, and then the module's own drawing shows without them.
 *
 * `version` names the one of the module that draws the body. `opening` is what ends with the screen, for the drafts there:
 * `instance`, unless that is another one within 1 opening.
 */
export function screenBody(
    info,
    original,
    {
        module,
        kind,
        id,
        title,
        close,
        current,
        instance,
        describe,
        published = () => null,
        waiting = false,
        version = "",
        opening = instance,
    },
) {
    const { conversationId, me } = store.state;
    const replacement = info.replacement && viewContract(info.target) === info.replacement.version;

    /** What one drawing gets. Each has a press of its own: no layer can act on a press in the view or in another layer. */
    const hand = (pressed, read, shown) => {
        let click;
        let input;
        let within;

        return {
            onInputCapture: (event) => {
                input = { event, value: event.target.value };
            },
            onClickCapture: (event) => {
                click = event;
                within = event.currentTarget;
            },
            describe: () => {
                const data = read();
                const actions = {};

                for (const [name, run] of Object.entries({ close, ...data.actions })) {
                    actions[name] = (...args) => {
                        const state = store.state;

                        // The one exception to a click is a body's input action: only the text
                        // actually entered here. Typing never grants a press for another action.
                        const typing = shown === info.replacement && name === "input";

                        if (typing) {
                            if (
                                typeof args[0] !== "string" ||
                                args[0] !== input?.value ||
                                !takePress(input.event)
                            ) {
                                return;
                            }
                        } else if (pressed && !takePress(click)) {
                            return;
                        }

                        const other =
                            pressed &&
                            !typing &&
                            saysAnother(
                                { target: click.target, within },
                                rowArgs(shown, name, args),
                            );

                        click = undefined;

                        if (other) {
                            console.warn(
                                `${info.target}: ${name} got another row than its button names`,
                            );

                            return;
                        }

                        if (
                            state.me?.id === me?.id &&
                            state.me?.role === me?.role &&
                            state.conversationId === conversationId &&
                            current()
                        ) {
                            run(...args);
                        }
                    };
                }

                return {
                    ...data,
                    // The host may retire actions within one opening, e.g. when a new search has the same first result.
                    instance: data.instance ?? instance,
                    opening,
                    model: { module, kind, id, title, conversationId, ...data.model },
                    actions,
                };
            },
        };
    };

    const plain = () => describe?.() ?? {};
    const open = info.contract ? published() : null;

    const publicly = () => {
        const { model, ...data } = published() ?? open;

        return { ...data, model: { ...plain().model, ...model } };
    };

    const asks = Boolean(info.contract) && viewContract(info.target) !== undefined;
    const shown = asks ? info.contract : replacement ? info.replacement : info;

    const controller = () => {
        const data = plain();
        const extra = data.replace?.() ?? {};
        const model = { ...data.model, ...extra.model };

        if (info.rows) {
            model[info.rows] = Object.freeze(
                data.model[info.rows].map((row, index) =>
                    Object.freeze({
                        ...row,
                        label: row.label ?? data.name(row.id),
                        ...extra.row?.(row, index),
                    }),
                ),
            );
        }

        return {
            ...data,
            model,
            actions: { ...data.actions, ...extra.actions },
            parts: { ...data.parts, ...extra.parts },
            required: extra.required ?? shown.required,
        };
    };

    const wants = ({ spec }) => Boolean(info.contract) && spec.contract !== undefined;
    // Limit delegated actions to 1 trusted click on this drawing. Typing in the host's search field
    // grants nothing.
    const pressed = asks || replacement || info.actions.length > 1;
    const view = hand(pressed, asks ? publicly : replacement ? controller : plain, shown);
    const wrap = pressed
        ? (node) =>
              h(
                  "div",
                  {
                      // A section takes its gap from what it is in.
                      style: { display: "contents", gap: "inherit" },
                      onClickCapture: view.onClickCapture,
                      onInputCapture: replacement ? view.onInputCapture : undefined,
                      "data-screen-body": replacement ? info.target : undefined,
                  },
                  node,
              )
        : undefined;

    const drawn = { above: [], below: [], row: [] };

    for (const each of activeLayers(info.target)) {
        // Made for the module's contract, which offers nothing now.
        if (!wants(each) || open) {
            drawn[each.spec.place].push(each);
        }
    }

    const extras = keepsBeside(info.target, drawn.row);
    // Only a contract has rows on a module's screen, and only a layer that asks for it is beside them.
    const listed = info.contract ?? info;
    let rows;

    // Once for all rows of this drawing. Only what is in the public model has anything beside it.
    const read = () => {
        if (!rows) {
            const data = (info.contract ? publicly : plain)();

            rows = { data, byId: new Map(data.model?.[listed.rows]?.map((row) => [row.id, row])) };
        }

        return rows;
    };

    const describeView = () => {
        const { instance, model, actions, steady, required, name, ...data } = view.describe();
        const parts = { ...data.parts };

        // With layers beside rows, a row and its own go together in 1 place of the view.
        if (extras) {
            for (const [part, draw] of Object.entries(parts)) {
                if (read().byId.has(part.slice(part.indexOf(":") + 1))) {
                    parts[part] = () => h(Alone.Provider, { value: true }, draw());
                }
            }
        }

        if (replacement && extras) {
            for (const { id } of model[info.rows]) {
                parts[`beside:${id}`] = () => h(ScreenRow, { id });
            }
        }

        return {
            instance,
            opening,
            model,
            actions,
            parts,
            steady,
            required: required ?? shown.required,
            name,
        };
    };

    const body =
        (waiting && !replacement) || (asks && !open)
            ? original()
            : renderView(info.target, original, describeView, wrap);

    if (info.layers.length === 0) {
        return body;
    }

    /** A layer in its place, with a press of its own. Beside a row, it also hears which one (`row`). */
    const layer = (each, drafts, row) => {
        const own = row
            ? hand(true, () => read().data, listed)
            : wants(each)
              ? hand(true, publicly, info.contract)
              : hand(true, plain, info);

        return renderLayer(
            info.target,
            each,
            () => {
                const { instance, model, actions, name } = own.describe();

                return { instance, opening, model, actions, name, row };
            },
            (node, ref) =>
                h(
                    "div",
                    {
                        ref,
                        class: "screen-layer",
                        role: "group",
                        "aria-label": each.spec.title,
                        "data-layer": each.id,
                        onClickCapture: own.onClickCapture,
                        onKeyDown: keepTyping,
                    },
                    node,
                ),
            drafts,
        );
    };

    // What a person typed in a layer is theirs, and of this session: neither the next person nor session finds it.
    const whose = `${me?.id}:${conversationId}`;

    const beside = (id) => {
        const row = read().byId.get(id);

        return (
            row &&
            h(Seen, {
                key: `beside:${whose}`,
                target: info.target,
                id,
                draw: (drafts) => drawn.row.map((each) => layer(each, drafts, row)),
            })
        );
    };

    const around = (place) =>
        h(Layers, {
            key: `${place}:${whose}`,
            target: info.target,
            place,
            list: drawn[place],
            draw: layer,
        });

    return [
        around("above"),
        // Another view, or another version of either drawing, mounts each row again.
        h(
            Nest,
            { key: "body", version: `${viewKey(info.target)} ${version}` },
            h(Beside.Provider, { value: extras && !waiting ? beside : null }, body),
        ),
        around("below"),
    ];
}

/** Keys that a person types with in a field of a layer are not for the list around it. */
function keepTyping(event) {
    if (MOVES.has(event.key) && event.target.closest(TYPING)) {
        event.stopPropagation();
    }
}

/**
 * What a host sheet hands over as a list: `rows` (`{ id, ... }`, public fields only), and `draw(row, index)` for the
 * app's own drawing of each, as the part `<name>:<id>`. An action gives an id back to `find`, which knows the rows that
 * show now and no others. `says(row)` is the name that the row shows and what else it does (`rowNames`): it stays here.
 */
export function screenRows(name, rows, publish, draw, says) {
    const parts = {};
    const byId = new Map();
    const list = rows.map((row, index) => {
        const { id, ...fields } = publish(row, index);

        byId.set(id, row);

        if (draw) {
            parts[`${name}:${id}`] = () => draw(row, index);
        }

        return Object.freeze({ id, position: index + 1, ...fields });
    });

    return {
        list: Object.freeze(list),
        parts,
        required: Object.keys(parts),
        find: (id) => byId.get(id),
        name: says && rowNames(Array.from(byId, ([id, row]) => [id, ...says(row)])),
    };
}

/** A replacement can omit or reorder any result. Never infer a press from the host's index.
 * Follow the mounted buttons in document order and leave activation to a focused button. */
export function moveInBody(event, list, input, dialog = null) {
    if (
        !list ||
        event.defaultPrevented ||
        event.altKey ||
        event.isComposing ||
        event.keyCode === 229
    ) {
        return;
    }

    const field = event.target === input || event.target === list || event.target === dialog;
    const down = event.key === "ArrowDown" || (field && event.key === "Enter");

    if (!down && event.key !== "ArrowUp") {
        return;
    }

    const buttons = [...list.querySelectorAll("button:enabled")].filter(
        (button) =>
            !button.closest(
                '[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"], .screen-layer, [data-search-tools]',
            ) &&
            button.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
            button.offsetWidth > 0 &&
            button.offsetHeight > 0,
    );
    const at = buttons.indexOf(event.target);

    if (field || at >= 0) {
        event.preventDefault();
        const next = at < 0 ? (down ? 0 : buttons.length - 1) : at + (down ? 1 : -1);

        (buttons[next] ?? input)?.focus();
    }
}

/** Only a selected replacement may take over controls outside the first contract's rows. */
export function replaces(type, kind = "sheet") {
    const info = screenInfo("core", kind, type);

    return Boolean(info?.replacement) && viewContract(info.target) === info.replacement.version;
}

/** Whether a person's own view draws the body of this host sheet now. */
export const ownBody = (type) => {
    const info = screenInfo("core", "sheet", type);

    return Boolean(info) && hasView(info.target);
};

/** Whether anything of a person's own shows there: a viewer then gives the body a place of its own, with Reset view. */
export const changedBody = (type) => {
    const info = screenInfo("core", "sheet", type);

    return ownBody(type) || (Boolean(info) && hasLayers(info.target));
};

/** The same for a sheet's named sections, `[name, node]`: those there are now, each of which a view draws once. */
export function describeSections(sections) {
    const there = sections.filter(
        ([name, node]) => name && (Array.isArray(node) ? node.length : node),
    );

    return {
        model: {
            sections: Object.freeze(
                there.map(([id], index) => Object.freeze({ id, position: index + 1 })),
            ),
        },
        parts: Object.fromEntries(there.map(([id, node]) => [id, () => node])),
        required: there.map(([id]) => id),
    };
}

/** Ids for rows whose names stay in the app: the same for as long as the sheet is open, then gone. */
export function useScreenIds() {
    const ids = useRef(null);

    ids.current ??= { prefix: uid(), seen: new Map() };

    return (key) => {
        const { prefix, seen } = ids.current;

        if (!seen.has(key)) {
            seen.set(key, `${prefix}:${seen.size + 1}`);
        }

        return seen.get(key);
    };
}

/**
 * The open sheet, for the one of this `type` that draws. It stays the same while the sheet animates out, so the body
 * does not change on its way; its actions end at once (`current` in `sheetBody`).
 */
export function useOpenSheet(type) {
    const last = useRef(null);
    const { sheet } = store.state;

    if (sheet && sheet.type === type) {
        last.current = sheet;
    }

    return last.current;
}

/**
 * A body made of named sections. One without a name is the app's alone: a last question before something is lost, or who
 * may do what. A person's own view neither gets it nor hides it: it shows after the view.
 */
export function sectionsBody(sheet, title, close, sections, replace) {
    const nodes = (list) => list.map(([, node]) => node);
    const draw = (list) =>
        sheetBody(sheet, title, close, nodes(list), () => ({
            ...describeSections(sections),
            replace,
        }));

    return sheet && ownBody(sheet.type)
        ? [draw(sections.filter(([name]) => name)), nodes(sections.filter(([name]) => !name))]
        : draw(sections);
}

/** Do not let a nested sheet or an extension claim a host screen by using the same title. */
export function sheetBody(sheet, title, close, children, describe, waiting) {
    const info = sheet && screenInfo("core", "sheet", sheet.type);

    if (!info || (info.parts.length > 1 && !describe)) {
        return children;
    }

    return screenBody(info, () => children, {
        module: "core",
        kind: "sheet",
        id: info.schema.properties.id.const,
        title: info.title ?? title,
        close,
        instance: sheet,
        current: () => store.state.sheet === sheet && !store.state.auth && !store.state.launcher,
        describe,
        waiting,
    });
}
