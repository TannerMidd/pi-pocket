// Saved work belongs to the person, not to a browser module. The same destinations serve the app's
// controls, a replacement layout and recovery. Never infer creation rights from a loaded view.
import { shownArtifacts } from "./artifact-service.js";
import { openSheet } from "./panel-state.js";
import { featureOn, store } from "./store-state.js";
import { favorites, openThisWidget } from "./widget-open.js";
import { symbolOf, wants } from "./widget-said.js";
import { widgetOf } from "./widget-target.js";
import { TOUCH_WIDE } from "./wide.js";

// The server reports an explicit off to everyone who can still have saved work from that tool.
const library = (tool) =>
    featureOn(tool) || store.state.server?.choices?.off.includes(`${tool}.ts`) === true;

export const artifactsAvailable = () =>
    featureOn("artifacts") || (shownArtifacts(store.state)?.length ?? 0) > 0;
export const allArtifactsAvailable = () => library("artifacts") || artifactsAvailable();

/** This person's widgets, once they are here. */
const loadedWidgets = () => {
    const { widgetIndex, me } = store.state;

    return widgetIndex && widgetIndex.person === me?.id ? widgetIndex.items : undefined;
};

export const widgetsAvailable = () =>
    library("things") || store.state.me?.role === "owner" || loadedWidgets()?.length > 0;

/**
 * Whether a list has saved work, for the app's plain way in while no module gives one (`work-recovery.js`). A list that
 * is not here yet can have some when its tool is on, or was turned off.
 */
export const savedMedia = {
    artifacts: () => (shownArtifacts(store.state)?.length ?? 0) > 0,
    "all-artifacts": () => library("artifacts") || savedMedia.artifacts(),
    widgets: () => (loadedWidgets() ? loadedWidgets().length > 0 : library("things")),
};

/** A prompt can go only to this session's driver, or to a new session this person can start. */
export function canAskForWidget() {
    const { me, conversationId, view, missing } = store.state;

    return (
        !!me &&
        me.role !== "viewer" &&
        featureOn("things") &&
        (conversationId === null
            ? !me.sessions
            : !missing &&
              view.conversation?.id === conversationId &&
              (!view.turns?.on || view.turns.driver === me.id))
    );
}

const lists = {
    artifacts: artifactsAvailable,
    "all-artifacts": allArtifactsAvailable,
    widgets: widgetsAvailable,
};

/** Whether this person has the list at all, also while no session is open: Layout names its buttons then too. */
const offered = (name) =>
    !!store.state.me && typeof name === "string" && Object.hasOwn(lists, name) && lists[name]();

const available = (name) =>
    offered(name) && (name !== "artifacts" || shownArtifacts(store.state) !== null);

export function openMedia(name) {
    if (available(name)) {
        openSheet({ type: name });
    }
}

/** Facts of a widget for a button that opens it. Never its page, its data or its address. */
function widgetFacts({ id, name }, now) {
    return Object.freeze({
        id,
        name,
        // A large touch screen's rail holds one word.
        short: TOUCH_WIDE.matches ? name.split(" ")[0] : name,
        icon: symbolOf(name),
        open: now ? now.shown : widgetOf(id) !== undefined,
        folds: now !== undefined,
        alert: wants(id),
    });
}

/**
 * `core:media`. `nextWidget` and `railWidgets` are the widget layer's: the second gives the open widgets of a large touch
 * screen, which has no pills for them.
 */
export function mediaService({ nextWidget, railWidgets }) {
    const none = Object.freeze([]);

    return Object.freeze({
        offered,
        available,
        /** The list that shows now, or null. */
        shown() {
            const { sheet } = store.state;

            return sheet && Object.hasOwn(lists, sheet.type) ? sheet.type : null;
        },
        open: openMedia,
        nextWidget: () => widgetsAvailable() && nextWidget(),
        /** The widgets one tap away: the first favorites, then the open ones that have no pill. */
        widgets() {
            if (!store.state.me || !widgetsAvailable()) {
                return none;
            }

            const opened = railWidgets();
            const starred = favorites().slice(0, 6);
            const others = opened.filter(({ id }) => !starred.some((each) => each.id === id));

            return Object.freeze(
                [...starred, ...others].map((widget) =>
                    widgetFacts(
                        widget,
                        opened.find(({ id }) => id === widget.id),
                    ),
                ),
            );
        },
        /** Open one of them. One that shows on a large touch screen folds. */
        openWidget(id) {
            const now = railWidgets().find((each) => each.id === id);

            if (now) {
                now.open();
            } else if (favorites().some((each) => each.id === id)) {
                openThisWidget(id);
            }
        },
    });
}
