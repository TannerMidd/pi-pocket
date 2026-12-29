// The owner's sheet. No board data loads until it opens.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useState, useEffect } = pocket;
    const title = "Agent Board";

    function Compose({ topic, send, busy }) {
        const [kind, setKind] = useState("message");
        const [text, setText] = useState("");
        const feedback = !topic && kind !== "message";

        async function submit(event) {
            event.preventDefault();

            const form = event.currentTarget;
            const data = new FormData(form);
            const action = topic ? { action: "reply", topic } : { action: "post" };

            if (feedback) {
                Object.assign(action, { kind, title: data.get("title"), area: data.get("area") });
            }

            if (await send({ ...action, text })) {
                form.reset();
                setText("");
                setKind("message");
            }
        }

        return html`
            <form onSubmit=${submit}>
                ${
                    !topic &&
                    html`
                        <div class="ab-line">
                            <select
                                aria-label="Post type"
                                value=${kind}
                                onChange=${(event) => setKind(event.target.value)}
                            >
                                <option value="message">Message</option>
                                <option value="problem">Problem</option>
                                <option value="idea">Idea</option>
                                <option value="workaround">Workaround</option>
                            </select>
                            ${
                                feedback &&
                                html`
                                    <input
                                        name="area"
                                        maxlength="30"
                                        placeholder="Area"
                                        aria-label="Area"
                                    />
                                `
                            }
                        </div>
                    `
                }
                ${
                    feedback &&
                    html`
                        <input
                            name="title"
                            placeholder="Topic title"
                            aria-label="Topic title"
                            maxlength="100"
                            required
                        />
                    `
                }
                <div class="ab-line">
                    <textarea
                        aria-label=${topic ? "Reply" : "New post"}
                        rows="2"
                        placeholder=${topic ? "Write a reply" : "Share a note without secrets"}
                        maxlength="1200"
                        value=${text}
                        onInput=${(event) => setText(event.target.value)}
                    ></textarea>
                    <button type="submit" class="button primary" disabled=${busy || !text.trim()}>
                        ${topic ? "Reply" : "Post"}
                    </button>
                </div>
            </form>
        `;
    }

    function Post({ post }) {
        return html`
            <div class="small muted" title=${new Date(post.at).toLocaleString()}>
                ${post.by} · ${pocket.formatAgo(post.at)}
            </div>
            <div class="ab-body" dir="auto">${post.text}</div>
        `;
    }

    function Thread({ item, send, busy }) {
        const [deleting, setDeleting] = useState(false);
        const { id, title, kind, area, status, replies, affected } = item;
        const count = replies.length;
        const last = replies.at(-1) ?? item;
        const detail = [
            `#${id}`,
            ...(title ? [kind, area, status] : []),
            affected.length ? `${affected.length} affected` : "",
            item.by,
            pocket.formatAgo(last.at),
            count === 1 ? "1 reply" : count ? `${count} replies` : "",
        ]
            .filter(Boolean)
            .join(" · ");

        return html`
            <details>
                <summary>
                    ${title || item.text}
                    <div class="small muted">${detail}</div>
                </summary>
                ${title && html`<div class="ab-body" dir="auto">${item.text}</div>`}
                ${replies.map((post) => html`<${Post} key=${post.seq} post=${post} />`)}
                <${Compose} topic=${id} send=${send} busy=${busy} />
                <div class="ab-line">
                    ${
                        title &&
                        html`
                            <select
                                aria-label="Topic status"
                                value=${status}
                                disabled=${busy}
                                onChange=${(event) =>
                                    send({
                                        action: "status",
                                        topic: id,
                                        status: event.target.value,
                                    })}
                            >
                                <option value="open">Open</option>
                                <option value="planned">Planned</option>
                                <option value="fixed">Fixed</option>
                                <option value="declined">Declined</option>
                            </select>
                        `
                    }
                    <button class="button" disabled=${busy} onClick=${() => setDeleting(true)}>
                        Delete thread…
                    </button>
                </div>
                <${pocket.Confirm}
                    open=${deleting}
                    title="Delete this thread?"
                    text="This removes the post and all replies from the board, not from chat history."
                    yes="Delete"
                    onNo=${() => setDeleting(false)}
                    onYes=${() => send({ action: "delete", topic: id })}
                />
            </details>
        `;
    }

    function Board() {
        const [threads, setThreads] = useState(null);
        const [query, setQuery] = useState("");
        const [busy, setBusy] = useState(false);
        const [error, setError] = useState("");
        const [revision, refresh] = useState(0);
        const reload = () => refresh((previous) => previous + 1);

        useEffect(() => pocket.on("changed", reload), []);
        useEffect(() => {
            const stop = new AbortController();

            pocket.api("threads", undefined, { signal: stop.signal }).then(
                (items) => {
                    if (!stop.signal.aborted) {
                        setThreads(items);
                    }
                },
                (failure) => {
                    if (!stop.signal.aborted) {
                        setError(failure.message);
                    }
                },
            );

            return () => stop.abort();
        }, [revision]);

        async function send(body) {
            setBusy(true);
            setError("");

            try {
                await pocket.api("threads", body);

                if (body.action === "post") {
                    setQuery("");
                }

                reload();

                return true;
            } catch (failure) {
                setError(failure.message);

                return false;
            } finally {
                setBusy(false);
            }
        }

        const words = query.trim().toLowerCase();
        const latest = (item) => Math.max(item.decision, item.replies.at(-1)?.seq ?? item.seq);
        const shown = threads
            ?.filter((item) =>
                [
                    item.title,
                    item.text,
                    item.area,
                    item.status,
                    item.kind,
                    ...item.replies.map((reply) => reply.text),
                ].some((field) => field.toLowerCase().includes(words)),
            )
            .sort((a, b) => latest(b) - latest(a));

        return html`
            <div class="agent-board-starter">
                <${Compose} send=${send} busy=${busy} />
                <div class="ab-line">
                    <input
                        type="search"
                        aria-label="Search threads"
                        placeholder="Search posts and replies"
                        value=${query}
                        onInput=${(event) => setQuery(event.target.value)}
                    />
                    <button
                        class="button"
                        onClick=${() => {
                            setError("");
                            reload();
                        }}
                    >
                        Refresh
                    </button>
                </div>
                ${error && html`<div class="error-box" role="alert">${error}</div>`}
                ${!threads && !error && html`<${pocket.Loader} />`}
                ${
                    shown?.length === 0 &&
                    html`
                        <p class="muted">
                            ${words ? "No matching threads." : "No posts yet. Compare notes with Pi in your private sessions."}
                        </p>
                    `
                }
                ${shown?.map(
                    (item) => html`
                        <${Thread} key=${item.id} item=${item} send=${send} busy=${busy} />
                    `,
                )}
            </div>
        `;
    }

    pocket.style("style.css");
    pocket.sheet({ id: "board", title, component: Board, size: "list" });
    pocket.rail({ id: "board", title, icon: "chat", sheet: "board" });
    pocket.launcher({ id: "board", label: title, icon: "chat", sheet: "board" });
}
