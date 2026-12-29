// The facts shared by the artifact viewer and a module that shows a session's artifacts. The app's view can still be
// the previous session's during navigation. Never name its artifacts for the new session, or give a module the view.
import { changingAccount } from "./api-client.js";

const known = new WeakMap();

/** Frozen copies. The same list while a reply streams, until the server sends a new list or the person's access changes. */
export function shownArtifacts({ conversationId, me, view, missing }) {
    if (
        changingAccount ||
        !me ||
        missing ||
        !Number.isSafeInteger(conversationId) ||
        view.conversation?.id !== conversationId ||
        (me.sessions && !me.sessions.includes(conversationId)) ||
        !Array.isArray(view.artifacts)
    ) {
        return null;
    }

    const shareable = (me.role === "owner" || me.role === "guest") && me.sessions === undefined;
    const last = known.get(view.artifacts);

    if (last?.conversationId === conversationId && last.shareable === shareable) {
        return last.items;
    }

    const items = Object.freeze(
        view.artifacts.map(({ id, title, type, versions }) =>
            Object.freeze({
                conversationId,
                id,
                title,
                type,
                shareable,
                versions: Object.freeze(
                    versions.map(({ version, createdAt, size }) =>
                        Object.freeze({ version, createdAt, size }),
                    ),
                ),
            }),
        ),
    );

    known.set(view.artifacts, { conversationId, shareable, items });

    return items;
}

/** Only a row of this session's current list, not an old row with the same id. */
export function artifactFacts(state, artifact) {
    const items = shownArtifacts(state);

    return items?.[state.view.artifacts.indexOf(artifact)] ?? null;
}
