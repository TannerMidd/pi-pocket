// App parts: one app made of named views, each of which any other module can replace.
// Copy this file into your drop-in's folder and import it. It has no state of its own and adds no registry: a named view
// is an ordinary `slot` point of your module, so choosing one, Undo, its failure and its removal are the app's.
import { createContext } from "preact";
import { useContext, useLayoutEffect, useMemo } from "preact/hooks";

export const APP_PARTS = "1.2.0";

/**
 * Declares the views of an app. Call it once, in your module's setup.
 *
 *     const { App, views } = defineApp(pocket, {
 *         title: "Sign-off",
 *         views: {
 *             queue: { title: "Queue", component: Queue },
 *             verdict: { title: "Verdict", component: Verdict, each: true },
 *         },
 *     });
 *
 * Draw `<App target model actions>` where the app stands (a workspace view, a page, a panel), and `<views.queue />`
 * anywhere inside it, also inside another view. Every view, yours or a replacement, gets the same props: `model`,
 * `actions`, `parts` (all of `views`), and `BuiltIn` (yours). With `each`, a view starts anew for each target, so what
 * a person typed in it for one never shows for the next.
 *
 * Another module replaces one with `pocket.contribute("<your module>.<name>", { id, title, component })`.
 */
export function defineApp(pocket, { title, views }) {
    const { h } = pocket;
    const Around = createContext(null);
    const parts = Object.create(null);

    for (const [name, { title: words, component, each = false }] of Object.entries(views)) {
        const { id } = pocket.definePoint(name, {
            mode: "slot",
            title: `${title}: ${words}`,
            default: component,
        });

        parts[name] = function AppPart() {
            const app = useContext(Around);
            const View = pocket.usePoint(id);

            return (
                app &&
                View &&
                h(View, {
                    key: each ? JSON.stringify(app.target) : name,
                    model: app.model,
                    actions: app.actions,
                    parts,
                })
            );
        };
    }

    Object.freeze(parts);

    /**
     * The app in one place. `target` says what it shows now, such as the id of a session. An action works while its
     * target shows: one that a view kept, and calls after an answer came late, does nothing to the next target.
     */
    function App({ target = null, model, actions, children }) {
        const turn = useMemo(() => ({}), [target]);

        // Never point a closing view's action at the new target, not even during layout cleanup.
        turn.current = actions;
        useLayoutEffect(
            () => () => {
                turn.current = null;
            },
            [turn],
        );

        const names = JSON.stringify(Object.keys(actions));
        const bound = useMemo(
            () =>
                Object.freeze(
                    Object.fromEntries(
                        Object.keys(actions).map((name) => [
                            name,
                            (...args) => turn.current?.[name]?.(...args),
                        ]),
                    ),
                ),
            [turn, names],
        );

        return h(
            Around.Provider,
            { value: { target, model: Object.freeze(model), actions: bound } },
            children,
        );
    }

    return Object.freeze({ App, views: parts });
}

/** A codec for a finite set of public sections. The first is the start, encoded as the empty piece. */
export function sections(first, ...rest) {
    const known = [first, ...rest];

    if (known.some((name) => typeof name !== "string" || !name)) {
        throw new Error("Give non-empty section names");
    }

    return {
        parse: (piece) => (piece === "" ? first : known.find((name) => name === piece)),
        format(value) {
            if (!known.includes(value)) {
                throw new Error("Unknown section");
            }

            return value === first ? "" : value;
        },
    };
}

/** Register a page. The module owns the meaning of its piece; Pocket owns the address and history. */
export function definePage(pocket, { codec, component, ...spec }) {
    const { id } = spec;
    const start = codec.parse("");

    if (start === undefined || typeof pocket.pageHref !== "function") {
        throw new Error("An app page needs a start and a host with pageHref");
    }

    const links = Object.freeze({
        href: (value) => pocket.pageHref(id, codec.format(value)),
        go: (value) => pocket.openPage(id, { piece: codec.format(value) }),
        replace: (value) => pocket.openPage(id, { piece: codec.format(value), replace: true }),
    });

    pocket.page({
        ...spec,
        address: true,
        component({ piece, close, useDraft }) {
            let value;

            try {
                value = codec.parse(piece);
            } catch {
                // A malformed address is not a component failure.
            }

            return pocket.h(component, {
                close,
                // Only a page with a `draftVersion` gets it, as from Pocket itself.
                ...(useDraft && { useDraft }),
                route: { ...links, value: value === undefined ? start : value },
            });
        },
    });

    return links;
}
