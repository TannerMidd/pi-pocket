// Saved work belongs to the person, not to a browser module. The same destinations serve the app's
// controls, a replacement layout and recovery. Never infer creation rights from a loaded view.
import { shownArtifacts } from "./artifact-service.js";
import { featureOn } from "./features.js";
import { openSheet } from "./panel-state.js";
import { store } from "./store-state.js";

// The server reports an explicit off to everyone who can still have saved work from that tool.
const library = (tool) =>
    featureOn(tool) || store.state.server?.choices?.off.includes(`${tool}.ts`) === true;

export const artifactsAvailable = () =>
    featureOn("artifacts") || (shownArtifacts(store.state)?.length ?? 0) > 0;
export const allArtifactsAvailable = () => library("artifacts") || artifactsAvailable();
export const widgetsAvailable = () =>
    library("things") ||
    store.state.me?.role === "owner" ||
    (store.state.widgetIndex?.person === store.state.me?.id &&
        (store.state.widgetIndex?.items.length ?? 0) > 0);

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

const destinations = {
    artifacts: () => shownArtifacts(store.state) !== null && artifactsAvailable(),
    "all-artifacts": allArtifactsAvailable,
    widgets: widgetsAvailable,
};

const available = (name) =>
    !!store.state.me &&
    typeof name === "string" &&
    Object.hasOwn(destinations, name) &&
    destinations[name]();

export function openMedia(name) {
    if (available(name)) {
        openSheet({ type: name });
    }
}

export function mediaService(nextWidget) {
    return Object.freeze({
        available,
        open: openMedia,
        nextWidget: () => widgetsAvailable() && nextWidget(),
    });
}
