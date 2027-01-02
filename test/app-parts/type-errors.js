// This file is compiled, never loaded. Every expected error must occur under strict type checking.
import { defineApp, definePage, sections } from "./app-parts.js";

/** @typedef {import("./saved.d.ts").Saved} Saved */

/** @param {import("pi-pocket").Pocket} pocket */
export function check(pocket) {
    /** @type {import("./app-parts.d.ts").ContributeTo<Saved>} */
    const contribute = pocket.contribute;
    const spec = { id: "bad", title: "Bad", component: () => null };

    // @ts-expect-error the module name is part of the contract
    contribute("other.tabs", spec);
    // @ts-expect-error a typo is not an invisible contribution
    contribute("saved.tab", spec);
    contribute("saved.list", {
        ...spec,
        component({ model, actions, parts, BuiltIn }) {
            // @ts-expect-error no private session data
            model.title;
            // @ts-expect-error the model is read only
            model.count = 42;
            // @ts-expect-error wrong action parameter
            actions.go(2);
            // @ts-expect-error no action to run arbitrary code
            actions.run();
            // @ts-expect-error actions stop working when their target leaves
            actions.href("all").toUpperCase();
            // @ts-expect-error no such inner view
            parts.row;

            return pocket.h(parts.tabs, {}, pocket.h(BuiltIn, {}));
        },
    });

    /** @type {typeof defineApp<Saved>} */
    const define = defineApp;

    define(pocket, {
        title: "Incomplete",
        // @ts-expect-error the app must supply all declared parts
        views: { list: spec },
    });

    const links = definePage(pocket, {
        id: "sessions",
        title: "Sessions",
        codec: sections("all", "pinned"),
        component({ route }) {
            // @ts-expect-error public state is a finite union
            route.replace("private");

            return route.value;
        },
    });

    definePage(pocket, {
        id: "words",
        title: "Words",
        draftVersion: "1",
        codec: sections("all", "pinned"),
        component({ route, useDraft }) {
            // @ts-expect-error a page without a draft, or an older client, has no such hook
            useDraft("words", "");

            const [words, change, resumed] = useDraft?.("words", "") ?? ["", () => {}, false];

            // @ts-expect-error the draft keeps the type of its first value
            useDraft?.("words", "")[1](42);
            change((before) => before.trim());

            return resumed ? words : route.value;
        },
    });

    links.go("all");
    // @ts-expect-error not a registered state
    links.href("saved");
    // @ts-expect-error raw pieces are strings only
    pocket.openPage("sessions", { piece: { extra: 1 } });
}
