import { useLiveText } from "./live-text-client.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;

    pocket.style("style.css");

    function Note({ useDraft, conversationId, actorId, noteId, created }) {
        const fieldRef = useRef(null);
        const creating = useRef(null);
        const [status, setStatus] = useState("");
        const field = "x.dispatch.live-note";
        const live = useLiveText({
            pocket,
            useDraft,
            fieldRef,
            conversationId,
            actorId,
            noteId,
            routePrefix: "note",
            field,
            limit: 4000,
        });

        useEffect(() => () => creating.current?.abort(), []);

        async function create(event) {
            if (
                !event.isTrusted ||
                live.phase !== "missing" ||
                creating.current ||
                actorId !== pocket.me()?.id ||
                conversationId !== pocket.conversationId()
            ) {
                return;
            }

            const stop = new AbortController();

            creating.current = stop;
            setStatus("Creating…");

            try {
                const result = await pocket.api(
                    "note/create/" + conversationId,
                    { v: 1, source: conversationId, field, actor: actorId },
                    { signal: stop.signal },
                );

                if (!stop.signal.aborted) {
                    created(result.noteId);
                }
            } catch {
                if (!stop.signal.aborted) {
                    setStatus("Creation not confirmed. Choose Edit live to check.");
                }
            } finally {
                creating.current = null;
            }
        }

        return html`<section
            data-live-module="dispatch"
            data-phase=${live.phase}
            data-rev=${live.rev}
            data-position=${live.needsPosition ? "ask" : ""}
        >
            <h3>Dispatch note</h3>
            <p>Shared with the owner and guests who can steer every session. Edit live saves as you type. Closing loses unsent changes.</p>
            <button
                class=${live.enabled ? "button" : "button primary"}
                disabled=${Boolean(creating.current) || live.phase === "denied"}
                onClick=${live.enabled ? live.stop : live.start}
            >${live.enabled ? "Stop live" : "Edit live"}</button>
            ${
                live.phase === "missing" &&
                html`<button
                class="button"
                disabled=${Boolean(creating.current)}
                onClick=${create}
            >Create note</button>`
            }
            <p role="status">${live.phase === "missing" && status ? status : live.message}</p>
            <textarea
                ref=${fieldRef}
                aria-label="Dispatch note"
                rows="4"
                maxLength="4000"
                readOnly=${live.readOnly}
                autocomplete="off"
            ></textarea>
            ${
                live.latest &&
                html`<h3>Shared revision ${live.latest.rev}</h3>
                <pre>${live.latest.text}</pre>
                <button class="button" disabled=${!live.canResolve} onClick=${live.resolve}>
                    Replace this revision with my reviewed note
                </button>
                <button class="button" disabled=${!live.enabled} onClick=${live.useLatest}>
                    Discard my copy and use shared note
                </button>`
            }
        </section>`;
    }

    function Opening(props) {
        const { useDraft, conversationId, actorId, role } = props;
        const [noteId, created] = useState(null);
        const proposalRef = useRef(null);
        // Private: only in this opening's memory, so that an edit of this module keeps it. Nothing sends or stores it.
        const [proposal, setProposal] = useDraft(
            JSON.stringify(["private proposal", conversationId, actorId, role]),
            "",
            proposalRef,
        );

        return html`<div class="dispatch-note">
            <${Note} key=${noteId} ...${props} noteId=${noteId} created=${created} />
            <label>Private proposal · not saved or shared
                <textarea
                    ref=${proposalRef}
                    rows="2"
                    value=${proposal}
                    onInput=${(event) => setProposal(event.currentTarget.value)}
                    autocomplete="off"
                ></textarea>
            </label>
        </div>`;
    }

    function Panel({ useDraft }) {
        const [id, setId] = useState(pocket.conversationId());
        const me = pocket.me();

        useEffect(() => pocket.onConversation(setId), []);

        return (
            id &&
            id === pocket.conversationId() &&
            me &&
            useDraft &&
            html`<${Opening}
            key=${JSON.stringify([id, me.id, me.role, "x.dispatch.live-note"])}
            conversationId=${id}
            actorId=${me.id}
            role=${me.role}
            useDraft=${useDraft}
        />`
        );
    }

    pocket.panel({
        id: "note",
        title: "Dispatch handoff",
        icon: "check",
        draftVersion: "1",
        component: Panel,
    });
}
