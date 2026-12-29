// Whether subagents and linked sessions have a place here: while their module runs, and after it is turned off for as long
// as sessions have some left.
import { featureOn, store } from "./store-state.js";

/** Sessions have subagents that the board shows, also from before the feature was turned off. */
export const subagentsLeft = () =>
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

/** Pi can start subagents, or sessions have some. */
export const subagentsAvailable = () => featureOn("subagents") || subagentsLeft();

/** Pi can hand work to an agent of its own: a subagent, or a linked session. */
export const delegationOn = () => featureOn("subagents") || featureOn("agent-teams");

/** Agent Teams has workers, or sessions are left from it, whose worktrees the release settings are about. */
export const workersAvailable = () =>
    featureOn("agent-teams") ||
    store.state.sessions.some((session) => session.linkedFrom || session.linkedOrigin);
