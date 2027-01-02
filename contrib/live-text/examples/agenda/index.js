import { useLiveText } from "./live-text-client.js";

export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useEffect, useRef, useState } = pocket;

    pocket.style("style.css");

    function Topics({ useDraft, conversationId, actorId, noteId, created }) {
        const fieldRef = useRef(null);
        const creating = useRef(null);
        const [status, setStatus] = useState("");
        const field = "x.agenda.topics";
        const live = useLiveText({
            pocket,
            useDraft,
            fieldRef,
            conversationId,
            actorId,
            noteId,
            routePrefix: "topics",
            field,
            limit: 2000,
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
                    "topics/create/" + conversationId,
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
            data-live-module="agenda"
            data-phase=${live.phase}
            data-rev=${live.rev}
            data-position=${live.needsPosition ? "ask" : ""}
        >
            <p>Agenda topics are for the owner and guests who can steer every session. Edit live saves each change. Unsent edits end on close.</p>
            <button
                class="button"
                disabled=${Boolean(creating.current) || live.phase === "denied"}
                onClick=${live.enabled ? live.stop : live.start}
            >
                ${live.enabled ? "Stop live" : "Edit live"}
            </button>
            ${
                live.phase === "missing" &&
                html`<button
                class="button"
                disabled=${Boolean(creating.current)}
                onClick=${create}
            >Create agenda</button>`
            }
            <p role="status">${live.phase === "missing" && status ? status : live.message}</p>
            <label>Agenda topics · one per line
                <textarea
                    ref=${fieldRef}
                    aria-label="Agenda topics"
                    rows="6"
                    readOnly=${live.readOnly}
                    maxLength="2000"
                    autocomplete="off"
                ></textarea>
            </label>
            ${
                live.latest &&
                html`<strong>Current agenda · revision ${live.latest.rev}</strong>
                <pre>${live.latest.text}</pre>
                <button class="button" disabled=${!live.enabled} onClick=${live.useLatest}>Discard my copy</button>
                <button class="button" disabled=${!live.canResolve} onClick=${live.resolve}>
                    Replace this agenda with my reviewed topics
                </button>`
            }
        </section>`;
    }

    function Opening(props) {
        const { useDraft, conversationId, actorId, role } = props;
        const [noteId, created] = useState(null);
        const questionRef = useRef(null);
        // Private: only in this opening's memory, so that an edit of this module keeps it. Nothing sends or stores it.
        const [question, setQuestion] = useDraft(
            JSON.stringify(["private question", conversationId, actorId, role]),
            "",
            questionRef,
        );

        return html`<div class="meeting-agenda">
            <${Topics} key=${noteId} ...${props} noteId=${noteId} created=${created} />
            <label>My question · not saved or shared
                <input
                    ref=${questionRef}
                    type="text"
                    value=${question}
                    onInput=${(event) => setQuestion(event.currentTarget.value)}
                    autocomplete="off"
                />
            </label>
        </div>`;
    }

    function Meeting({ useDraft }) {
        const [id, setId] = useState(pocket.conversationId());
        const me = pocket.me();

        useEffect(() => pocket.onConversation(setId), []);

        return id && id === pocket.conversationId() && me && useDraft
            ? html`<${Opening}
                  key=${JSON.stringify([id, me.id, me.role, "x.agenda.topics"])}
                  conversationId=${id}
                  actorId=${me.id}
                  role=${me.role}
                  useDraft=${useDraft}
              />`
            : html`<p>Open a session to edit its agenda.</p>`;
    }

    pocket.sheet({
        id: "meeting",
        title: "Meeting agenda",
        size: "form",
        draftVersion: "1",
        component: Meeting,
    });
    pocket.topbar({ id: "open", title: "Meeting agenda", icon: "grid", sheet: "meeting" });
}
