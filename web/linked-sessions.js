// A session's lead, and the sessions it leads, over its transcript. The server list is the only source of relationship
// names and counts. The transcript stays in its own session. A view (`links` in `views.js`) draws them: Pi Pocket's own
// is `pocket-running` in `src/server/extensions/`.
import { useMemo } from "preact/hooks";
import { descendantCount, familyAttention, familyIndex } from "./session-tree.js";
import { needOf } from "./sessions.js";
import { finishedUnseen } from "./seen.js";
import { collab, isUnread, navigate, openFamily, sessionUnread, store } from "./store.js";
import { drawnFor, html } from "./ui.js";
import { renderView } from "./views.js";

function Relationships() {
    const { conversationId, sessions, sessionsLoaded, unread, peekSeen, server } = store.state;
    const tree = familyIndex(sessions);
    const counts = useMemo(() => familyAttention(tree, needOf), [tree, unread, peekSeen, server]);
    const node = tree.nodes.get(conversationId);
    const lead = node?.parent?.session;
    const kids = descendantCount(node);

    const family = node?.children.length > 0;

    if (!sessionsLoaded || (!lead && !family)) {
        return null;
    }

    const fresh =
        lead && (isUnread(lead.id) || finishedUnseen(lead) || (collab() && sessionUnread(lead)));
    const info = counts.get(node);

    const model = {
        conversationId,
        lead: lead
            ? Object.freeze({
                  id: lead.id,
                  title: lead.title ?? "New session",
                  unread: Boolean(fresh),
              })
            : null,
        // Null for a session that leads none; 0 for one whose linked sessions are all in the archive.
        linked: family ? kids : null,
        waiting: info?.waiting ?? 0,
        failed: info?.failed ?? 0,
    };

    const actions = {
        lead: () => lead && navigate(lead.id),
        /** Open the index of the linked sessions. `event` says where the focus returns to. */
        browse: (event) =>
            family &&
            openFamily(conversationId, "", event?.currentTarget, kids === 0 ? "archived" : "all"),
    };

    return html`<nav class="family-context" aria-label="Related sessions">
        ${renderView(
            "links",
            () => html`
                ${lead && html`<button onClick=${actions.lead}>Lead: ${model.lead.title}</button>`}
                ${family && html`<button onClick=${actions.browse}>Linked sessions</button>`}
            `,
            () => ({ model, actions, parts: {} }),
        )}
    </nav>`;
}

export const LinkedSessions = drawnFor(
    [
        "sessions",
        "sessionsLoaded",
        "conversationId",
        "server",
        "me",
        "unread",
        "peekSeen",
        "chatRead",
        "chatReads",
        "extensionsRev",
    ],
    Relationships,
);
