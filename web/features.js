// Whether the features that the owner turns on in Extensions are on, for the controls that need one. The server's
// `hello` names the extensions it runs, and sends it again when one comes or goes: a control that asks as it draws
// comes and goes with its feature. What a feature made before it was turned off stays in reach.
import { store } from "./store-state.js";

/** The feature's extension runs: `featureOn("plan")` for `pocket-plan`. */
export const featureOn = (name) =>
    store.state.server?.extensions?.includes(`pocket-${name}`) === true;

/** Pi can publish artifacts, or this session has some from before. */
export const artifactsAvailable = () =>
    featureOn("artifacts") || (store.state.view.artifacts?.length ?? 0) > 0;

/** The owner turned the module off, so it can have saved work. One that nobody chose, as in a new profile, has none. */
const turnedOff = (file) => store.state.server?.choices?.off.includes(file) === true;

/** Artifacts across sessions: Pi can publish them, or could before. */
export const allArtifactsAvailable = () => featureOn("artifacts") || turnedOff("artifacts.ts");

/** Pi can make widgets, or could before, or this person can turn that on: the Widgets sheet has the button for it. */
export const widgetsAvailable = () =>
    featureOn("things") || turnedOff("things.ts") || store.state.me?.role === "owner";

/** Pi can start subagents, or sessions have some that the board shows. */
export const subagentsAvailable = () =>
    featureOn("subagents") ||
    store.state.sessions.some(
        ({ archived, subagents }) =>
            subagents &&
            (subagents.working > 0 ||
                subagents.waiting > 0 ||
                (!archived &&
                    [subagents.failed, subagents.stopped, subagents.done].some(
                        (count) => count > 0,
                    ))),
    );

/** Pi can hand work to an agent of its own: a subagent, or a linked session. */
export const delegationOn = () => featureOn("subagents") || featureOn("agent-teams");

/** Agent Teams has workers, or sessions are left from it, whose worktrees the release settings are about. */
export const workersAvailable = () =>
    featureOn("agent-teams") ||
    store.state.sessions.some((session) => session.linkedFrom || session.linkedOrigin);

/** Pi can run background commands, or this session still has some. */
export const backgroundAvailable = () => {
    const { sessions, conversationId } = store.state;

    return (
        featureOn("background") ||
        sessions.some((session) => session.id === conversationId && session.background > 0)
    );
};

/** Lancet Guard has something to say: it is on, or it is ready to be turned on. */
export const guardShown = () => Boolean(store.state.guard?.enabled || store.state.guard?.available);
