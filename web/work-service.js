// `core:plan` and `core:goals`: what the Plan mode and Done when modules' own controls use (`pocket.use("core:plan")`).
// They say what is so in the session this tab shows, and change it through the app's own routes. The server checks each
// change: who may steer, whose turn it is, and that the feature is on.
import { actions } from "./actions.js";
import { canSteer } from "./people-state.js";
import { provideCore } from "./points.js";
import { featureOn, store } from "./store-state.js";

/** The kind of the session this tab shows, or null while its view is not here yet. */
function shownKind() {
    const { conversationId, view } = store.state;

    return conversationId !== null && view.conversation?.id === conversationId
        ? view.conversation.kind
        : null;
}

const planAvailable = () => featureOn("plan") && canSteer() && shownKind() === "session";
const goalsAvailable = () => featureOn("goals") && canSteer() && shownKind() === "session";

provideCore(
    "plan",
    Object.freeze({
        get: () =>
            Object.freeze({
                on: store.state.view.plan?.on === true,
                /** This person can turn it on or off here. */
                available: planAvailable(),
            }),
        async set(on) {
            if (!planAvailable()) {
                throw new Error("You cannot change plan mode here.");
            }

            await actions.setPlan(on === true);
        },
    }),
);

provideCore(
    "goals",
    Object.freeze({
        /** This person can set a check for this session. */
        available: goalsAvailable,
        /** Pi keeps going until `command` passes. */
        async set(command) {
            if (!goalsAvailable()) {
                throw new Error("You cannot set a check here.");
            }

            await actions.setGoal(String(command));
        },
    }),
);
