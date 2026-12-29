// The page of the conversation: where it was forked from, earlier messages, the hint of an empty session, and the rows
// in order. A message and an answer stand in this page's frames; what is in the frame is the row's own mount.
export function createPage(pocket) {
    const { html, Icon, Spinner, useLayoutEffect, useMemo, useRef, useState } = pocket;

    function Source({ from, open }) {
        return from.id === null
            ? html`<p class="muted small">
                  <${Icon} name="fork" size=${14} /> Forked from another session
              </p>`
            : html`<button class="breadcrumb" onClick=${open}>
                  <${Icon} name="fork" size=${14} /> Forked from ${from.title ?? "New session"}
              </button>`;
    }

    function Earlier({ loading, load }) {
        return html`<div class="divider">
            <button class="link" disabled=${loading !== null} onClick=${load}>
                ${
                    loading === "rows"
                        ? html`<${Spinner} /> Loading earlier messages`
                        : loading === "history"
                          ? "Loading earlier messages…"
                          : "Show earlier messages"
                }
            </button>
        </div>`;
    }

    /** What was said before the context began again, over the rows of now. */
    function History({ history, loading, actions, children }) {
        return html`<div class="history">
            ${
                history.older &&
                html`<div class="divider history-controls">
                    <button class="link" disabled=${loading !== null} onClick=${actions.earlier}>
                        ${loading === null ? "Load earlier messages" : "Loading earlier messages…"}
                    </button>
                </div>`
            }
            ${children}
            ${
                history.gap &&
                html`<div class="divider history-gap">
                    <span class="history-gap-label">
                        ${
                            history.around === null
                                ? "Archived context — later archived turns omitted"
                                : `Archived context around e#${history.around} — later archived turns omitted`
                        }
                    </span>
                    <button class="link" onClick=${actions.current}>Back to current context</button>
                </div>`
            }
        </div>`;
    }

    function Empty({ empty, Where }) {
        return html`<div class="empty hint">
            <div class="pi" aria-hidden="true">π</div>
            ${
                empty.place === null
                    ? html`<p>No messages yet.</p>`
                    : html`<h2>
                              Session in${" "}
                              <bdi>${empty.place}</bdi>
                          </h2>
                          <${Where} />
                          ${
                              empty.mention &&
                              html`<p class="file-hint">
                                  Type <strong>@</strong> to mention a file or folder.
                              </p>`
                          }`
            }
        </div>`;
    }

    function Message({ item, Body, arriving }) {
        // Only what comes while the person watches moves in. The author can be known later: that is not a second arrival.
        const [arrival] = useState(() => (arriving ? (item.mine ? "sent" : "enter") : ""));

        return html`<div class=${`user-row ${arrival}`} data-part="prompt-row" id=${item.anchor}>
            <${Body} />
        </div>`;
    }

    function Answer({ item, Body, arriving }) {
        const root = useRef(null);
        const count = useRef(0);

        // The same Markdown root carries a growing block through completion. Its words arrive at full speed. Only a new
        // block or the actions below it can enter.
        useLayoutEffect(() => {
            const { children } = root.current;

            if (arriving) {
                for (let i = count.current; i < children.length; i++) {
                    if (children[i].matches(".md, .answer-actions")) {
                        children[i].toggleAttribute("data-reply-arrive", true);
                    }
                }
            }

            count.current = children.length;
        }, [item.blocks, item.end]);

        return html`<div ref=${root} class="reply" data-part="reply" id=${item.anchor ?? undefined}>
            <${Body} />
        </div>`;
    }

    const FRAMES = { message: Message, answer: Answer };

    /** A row draws again only when its item is a new one: a long thread stays cheap while Pi writes its newest answer. */
    function Row({ item, Body, arriving }) {
        return useMemo(() => {
            const Frame = FRAMES[item.kind];

            if (item.kind === "mark") {
                return html`<span class="entry-anchor entry-mark" id=${item.anchor}></span>`;
            }

            return Frame
                ? html`<${Frame} item=${item} Body=${Body} arriving=${arriving} />`
                : html`<${Body} />`;
        }, [item, Body]);
    }

    return function Page({ model, actions, parts }) {
        const { part, history, empty } = model;
        const shows = (...names) => part === null || names.includes(part);
        const rows = (items) =>
            items.map(
                (item) =>
                    html`<${Row}
                        key=${item.key}
                        item=${item}
                        Body=${parts[item.key]}
                        arriving=${model.arriving}
                    />`,
            );

        return html`
            ${
                shows("Start") &&
                model.forkedFrom &&
                html`<${Source} key="source" from=${model.forkedFrom} open=${actions.source} />`
            }
            ${
                shows("Start") &&
                (history
                    ? html`<${History}
                          key="history"
                          history=${history}
                          loading=${model.loading}
                          actions=${actions}
                      >
                          ${rows(history.items)}
                      <//>`
                    : model.hasEarlier &&
                      html`<${Earlier}
                          key="earlier"
                          loading=${model.loading}
                          load=${actions.earlier}
                      />`)
            }
            ${
                shows("Body", "Empty") &&
                empty &&
                html`<${Empty} key="empty" empty=${empty} Where=${parts.Where} />`
            }
            ${shows("Body", "Transcript") && rows(model.items)}
        `;
    };
}
