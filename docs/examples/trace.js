// Copy with trace.ts. Choose Trace in Appearance → Layout → Conversation, or the independent
// command card under the bash tool. Nothing is mounted from the original timeline or result body.
export const pocketApi = 2;

export default function setup(pocket) {
    const { html, useState, useEffect, useRef } = pocket;
    const wrap = {
        whiteSpace: "pre-wrap",
        overflowWrap: "anywhere",
        maxHeight: "35vh",
        overflow: "auto",
    };
    const code = (text) => html`<pre style=${wrap}>${text}</pre>`;

    function Image({ load }) {
        const [blob, set] = useState(null);
        const [url, show] = useState(null);

        useEffect(() => {
            if (blob) {
                const local = URL.createObjectURL(blob);

                show(local);

                return () => URL.revokeObjectURL(local);
            }
        }, [blob]);
        const open = () => load().then(set, () => show(""));

        return url
            ? html`<img src=${url} alt="Attachment" style="max-width:100%" />`
            : html`<button class="link" onClick=${open}>
                  ${url === "" ? "Image unavailable · Retry" : "Show image"}
              </button>`;
    }

    function Call({ input, result, live, image }) {
        const output = result ?? live;
        const state = result
            ? result.isError
                ? "Error"
                : "Done"
            : (live?.status ?? "No result here");
        const diff = output?.details?.diff;

        return html`<div class="trace-call">
            <strong>${input.name} · ${state}</strong>
            ${code(input.withheld ? "Input withheld" : (input.args.command ?? JSON.stringify(input.args, null, 2)))}
            ${output?.nested?.map(
                (child) =>
                    html`<div>
                        ↳ ${child.name} · ${child.status} ${child.path}
                        ${child.durationMs != null && ` · ${child.durationMs} ms`} ${child.error}
                    </div>`,
            )}
            ${
                typeof diff === "string" &&
                diff.split("\n").map(
                    (line) =>
                        html`<div
                            style=${{
                                fontFamily: "monospace",
                                fontWeight: line.startsWith("+") ? 700 : 400,
                                textDecoration: line.startsWith("-") ? "line-through" : "none",
                            }}
                        >
                            ${line}
                        </div>`,
                )
            }
            ${code(result?.text ?? live?.output ?? "")}
            ${Array.from(
                { length: result?.images ?? 0 },
                (_, index) => html`<${Image} key=${index} load=${() => image(index)} />`,
            )}
        </div>`;
    }

    function Timeline({ reader }) {
        const [past, setPast] = useState([]);
        const [loaded, setLoaded] = useState(new Map());
        const [callsOnly, filter] = useState(false);
        const [status, note] = useState("");
        const body = useRef(null);
        const next = useRef(0);

        const jump = () => {
            const calls = body.current.querySelectorAll(".trace-call");

            if (calls.length) {
                calls[next.current++ % calls.length].scrollIntoView({ block: "center" });
            }
        };

        const byId = new Map();

        for (const item of [...past, ...reader.entries]) {
            byId.set(item.id, loaded.get(item.id) ?? item);
        }

        const entries = [...byId.values()].sort((a, b) => a.id - b.id);
        const results = new Map(
            entries.filter((item) => item.kind === "toolResult").map((item) => [item.callId, item]),
        );
        const tools = new Map(reader.live.tools.map((tool) => [tool.callId, tool]));

        const earlier = async () => {
            note("Loading…");

            try {
                const page = await reader.page({ before: entries[0]?.id });

                setPast([...page, ...past]);
                note(page.length ? "" : "Start of session");
            } catch {
                note("Cannot read earlier messages");
            }
        };

        const expand = async (...ids) => {
            try {
                const items = await Promise.all(ids.filter(Boolean).map((id) => reader.entry(id)));

                setLoaded(
                    (previous) => new Map([...previous, ...items.map((item) => [item.id, item])]),
                );
            } catch {
                note("Cannot read this call");
            }
        };

        function blocks(items, owner) {
            return items.map((block) => {
                if (block.type !== "toolCall") {
                    return !callsOnly && html`<div>${block.text ?? "Thought not shared"}</div>`;
                }

                const result = results.get(block.id);
                const short =
                    owner &&
                    (block.partial ||
                        block.clipped ||
                        result?.partial ||
                        result?.clipped ||
                        result?.detailsClipped);

                return html`<section key=${block.id}>
                    <${Call}
                        input=${block}
                        result=${result}
                        live=${tools.get(block.id)}
                        image=${(index) => reader.image(result.id, index)}
                    />
                    ${short && html`<button class="link" onClick=${() => expand(owner, result?.id)}>Read full call</button>`}
                </section>`;
            });
        }

        return html`<section class="trace" ref=${body} style="overflow-wrap:anywhere">
            <nav style="position:sticky;top:0;background:var(--bg);z-index:1">
                <button class="link" disabled=${status === "Loading…"} onClick=${earlier}>
                    Read older events
                </button>
                <button
                    class="button"
                    aria-pressed=${callsOnly}
                    onClick=${() => filter(!callsOnly)}
                >
                    ${callsOnly ? "All events" : "Calls only"}
                </button>
                <button class="link" onClick=${jump}>Next call</button>
            </nav>
            <div role="status">${status}</div>
            ${entries.map((item) => {
                if (
                    item.kind === "toolResult" ||
                    (callsOnly && !item.blocks?.some((block) => block.type === "toolCall"))
                ) {
                    return null;
                }

                return html`<article
                    id=${`entry-${item.id}`}
                    key=${item.id}
                    style="margin-block:1rem"
                >
                    <div class="muted small">
                        #${item.id} · ${item.author?.name ?? item.from ?? item.kind}
                        ${item.at && new Date(item.at).toLocaleTimeString()}
                    </div>
                    ${item.text ?? item.summary ?? item.command ?? item.title ?? item.name}
                    ${item.output && code(item.output)} ${item.error && code(item.error)}
                    ${item.files?.map((name) => html`<div>${name}</div>`)}
                    ${Array.from(
                        { length: item.images ?? 0 },
                        (_, index) =>
                            html`<${Image}
                                key=${index}
                                load=${() => reader.image(item.id, index)}
                            />`,
                    )}
                    ${item.blocks && blocks(item.blocks, item.id)}
                </article>`;
            })}
            ${reader.live.busy && html`<section aria-label="Live">${blocks(reader.live.blocks)}</section>`}
        </section>`;
    }

    pocket.contribute("conversation", {
        id: "events",
        title: "Trace",
        component: ({ model, BuiltIn }) =>
            model.transcript
                ? html`<${Timeline} key=${model.conversationId} reader=${model.transcript} />`
                : html`<${BuiltIn} />`,
    });
    pocket.contribute("pocket-transcript.tool", {
        id: "command",
        title: "Command inspector",
        key: "bash",
        component: ({ model, parts, BuiltIn }) =>
            model.transcript
                ? html`<${Call} ...${model.transcript} />
                      ${parts.Beside && html`<${parts.Beside} />`}
                      ${parts.Extras && html`<${parts.Extras} />`}`
                : html`<${BuiltIn} />`,
    });
}
