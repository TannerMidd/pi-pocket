// The sheet of lessons: which ones it lists, a field for a new one, and what a person may do with each. A lesson that
// waits for the owner is a part of the app's own (`parts["lesson:<id>"]`), with Approve and Discard.
const NOTES = {
    project: () => "Applies to every session in this project, including worktrees.",
    everywhere: () => "Applies to all sessions and PiP.",
    session: (project) =>
        project === null
            ? "Applies to PiP only."
            : "Applies to this session, its subagents, and its forks.",
};

function goesTo({ scope, project }) {
    if (scope === "project") {
        return `For ${project}`;
    }

    return scope === "session"
        ? `For ${project === null ? "PiP" : "this session"} only`
        : "For every session and PiP";
}

function titleOf({ scope, project, kept, room }) {
    const name =
        scope === "project"
            ? `This project: ${project}`
            : scope === "session"
              ? project === null
                  ? "PiP only"
                  : "This session"
              : "Everywhere";

    return `${name} · ${kept} of ${room}`;
}

export function createLessons({ html, Loader, useEffect, useRef, useState }) {
    /** Which lessons it lists, and where a new one goes. Each says how many it holds, and how many wait. */
    function Scopes({ model, choose }) {
        return html`<div class="segmented memory-scope" role="radiogroup" aria-label="Lessons for">
            ${model.scopes.map(({ id, label, short, count, waiting }) => {
                const said = `${label}: ${count} ${count === 1 ? "lesson" : "lessons"}${waiting > 0 ? `, ${waiting} to approve` : ""}`;

                return html`<button
                    key=${id}
                    role="radio"
                    aria-checked=${model.scope === id ? "true" : "false"}
                    aria-label=${said}
                    class=${model.scope === id ? "on" : ""}
                    onClick=${() => choose(id)}
                >
                    <span class="memory-scope-long">${label}</span>
                    <span class="memory-scope-short">${short}</span>
                    <span class="memory-scope-count">${count}</span>
                    ${
                        waiting > 0 &&
                        html`<span class="memory-scope-pending" aria-hidden="true">
                            <span class="memory-scope-long">${waiting} to approve</span>
                            <span class="memory-scope-short">+${waiting}</span>
                        </span>`
                    }
                </button>`;
            })}
        </div>`;
    }

    function Add({ model, add }) {
        const [text, setText] = useState(model.draft);
        const sent = useRef(false);
        const ready = !model.full && !model.saving && text.trim() !== "";

        // The words stay until they are saved: a refusal must not lose them.
        useEffect(() => {
            if (sent.current) {
                sent.current = false;
                setText("");
            }
        }, [model.saved]);
        useEffect(() => {
            if (!model.saving) {
                sent.current = false;
            }
        }, [model.saving]);

        const save = () => {
            if (ready) {
                sent.current = true;
                add(text);
            }
        };

        return html`<div class="lesson-add">
            <textarea
                rows="2"
                aria-label="Add a lesson"
                placeholder="e.g. Run the tests with npm test; the browser tests need Chromium."
                maxlength=${model.maxLength}
                value=${text}
                onInput=${(event) => setText(event.currentTarget.value)}
                onKeyDown=${(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
                        event.preventDefault();
                        save();
                    }
                }}
            ></textarea>
            <div class="row">
                <span
                    class=${`small lesson-add-for ${model.full ? "full" : "muted"}`}
                    id="memory-add-for"
                >
                    ${
                        model.full
                            ? `Full: ${model.kept} of ${model.room}. Forget one to add another.`
                            : goesTo(model)
                    }
                </span>
                <button
                    class="button primary"
                    aria-describedby="memory-add-for"
                    disabled=${!ready}
                    onClick=${save}
                >
                    Remember
                </button>
            </div>
        </div>`;
    }

    function Edit({ lesson, model, save, close }) {
        const [text, setText] = useState(lesson.text);
        const field = useRef(null);
        const before = useRef(model.saved);

        useEffect(() => field.current.focus({ preventScroll: true }), []);
        useEffect(() => {
            if (model.saved !== before.current) {
                close();
            }
        }, [model.saved]);

        return html`<div
            class="lesson"
            onKeyDown=${(event) => {
                if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                    event.preventDefault();
                    event.stopPropagation();
                    close();
                }
            }}
        >
            <textarea
                ref=${field}
                rows="3"
                aria-label="Edit lesson"
                maxlength=${model.maxLength}
                value=${text}
                onInput=${(event) => setText(event.currentTarget.value)}
            ></textarea>
            <div class="row lesson-actions">
                <button class="button small ghost" onClick=${close}>Cancel</button>
                <button
                    class="button small primary"
                    disabled=${model.saving || text.trim() === ""}
                    onClick=${() => save(text)}
                >
                    Save
                </button>
            </div>
        </div>`;
    }

    /** Who saved a lesson, and where it came from, in a line. */
    function Source({ lesson, open }) {
        const { by, forWhom, from, when, waiting, reach } = lesson;

        return html`<div class="muted small lesson-source">
            <span>${by}</span>
            ${forWhom && html`<span> for ${forWhom}</span>`}
            ${
                from &&
                html` ·
                    <a
                        href=${`/s/${from.id}`}
                        onClick=${(event) => {
                            event.preventDefault();
                            open();
                        }}
                    >
                        ${from.title}
                    </a>`
            }
            <span> · ${when}</span>
            ${waiting && html`<span> · for ${reach}</span>`}
        </div>`;
    }

    function Lesson({ lesson, model, actions }) {
        const [editing, setEditing] = useState(false);
        const [forgetting, setForgetting] = useState(false);
        const edit = useRef(null);
        const was = useRef(false);

        // Back on Edit after an edit, unless the person went elsewhere meanwhile.
        useEffect(() => {
            if (was.current && !editing && document.activeElement === document.body) {
                edit.current?.focus({ preventScroll: true });
            }

            was.current = editing;
        }, [editing]);

        if (editing) {
            return html`<${Edit}
                lesson=${lesson}
                model=${model}
                save=${(text) => actions.edit(lesson.id, text)}
                close=${() => setEditing(false)}
            />`;
        }

        return html`<div class=${`lesson ${lesson.waiting && !lesson.proposal ? "pending" : ""}`}>
            <div class="lesson-text">${lesson.text}</div>
            ${
                lesson.proposal &&
                html`<div class="lesson-proposal">
                    <span class="muted small">${lesson.proposal.says}</span>
                    ${lesson.proposal.text && html`<div class="lesson-text">${lesson.proposal.text}</div>`}
                </div>`
            }
            ${lesson.waiting && html`<div class="muted small">Waiting for owner approval.</div>`}
            <div class="lesson-foot">
                <${Source} lesson=${lesson} open=${() => actions.open(lesson.id)} />
                ${
                    (lesson.canWithdraw || lesson.canEdit || lesson.canForget) &&
                    html`<div class="row lesson-actions">
                        ${
                            lesson.canWithdraw &&
                            html`<button
                                class="button small ghost"
                                onClick=${() => actions.withdraw(lesson.id)}
                            >
                                Withdraw
                            </button>`
                        }
                        ${
                            lesson.canEdit &&
                            html`<button
                                ref=${edit}
                                class="button small ghost"
                                onClick=${() => setEditing(true)}
                            >
                                Edit
                            </button>`
                        }
                        ${
                            lesson.canForget &&
                            html`<button
                                class=${`button small ghost ${forgetting ? "danger" : ""}`}
                                onClick=${() =>
                                    forgetting ? actions.forget(lesson.id) : setForgetting(true)}
                                onBlur=${() => setForgetting(false)}
                            >
                                <span class="label-swap">
                                    <span class=${forgetting ? "off" : ""}>Forget</span>
                                    <span class=${forgetting ? "" : "off"}>Forget it</span>
                                </span>
                            </button>`
                        }
                    </div>`
                }
            </div>
        </div>`;
    }

    function Group({ title, empty, children }) {
        return html`<div class="group">
            <div class="group-title">${title}</div>
            ${
                children.length > 0
                    ? html`<div class="sheet-list">${children}</div>`
                    : empty && html`<p class="muted small">${empty}</p>`
            }
        </div>`;
    }

    return function Lessons({ model, actions, parts }) {
        const { pendingOnly, scope, project, waiting, lessons, error } = model;

        if (!model.loaded) {
            return error
                ? html`<div class="error-box small memory-error" role="alert">
                      <span>${error}</span>
                      <button type="button" class="button small" onClick=${actions.retry}>
                          Retry
                      </button>
                  </div>`
                : html`<${Loader} label="Loading memories" />`;
        }

        const toApprove =
            waiting.length > 0 &&
            html`<${Group} title=${`To approve · ${waiting.length}`}>
                ${waiting.map(({ id }) => html`<${parts[`lesson:${id}`]} key=${id} />`)}
            <//>`;

        return html`
            <p class="muted small">
                ${
                    pendingOnly
                        ? "Pending memories across all projects and sessions. Unapproved memories are not used."
                        : NOTES[scope](project)
                }
            </p>
            ${
                error &&
                html`<div class="error-box small memory-error" role="alert">
                    <span
                        >Memories did not refresh. ${error} The list below is the last one
                        loaded.</span
                    >
                    <button type="button" class="button small" onClick=${actions.retry}>
                        Retry
                    </button>
                </div>`
            }
            ${
                pendingOnly
                    ? toApprove || html`<p class="muted small">No memories wait for approval.</p>`
                    : html`
                          ${
                              model.scopes.length > 1 &&
                              html`<${Scopes} model=${model} choose=${actions.choose} />`
                          }
                          ${model.canAdd && html`<${Add} model=${model} add=${actions.add} />`}
                          ${toApprove}
                          <${Group}
                              title=${titleOf(model)}
                              empty=${
                                  scope === "session" && project !== null
                                      ? "Nothing yet. These last for the rest of this session."
                                      : "Nothing yet."
                              }
                          >
                              ${lessons.map(
                                  (lesson) =>
                                      html`<${Lesson}
                                          key=${lesson.id}
                                          lesson=${lesson}
                                          model=${model}
                                          actions=${actions}
                                      />`,
                              )}
                          <//>
                      `
            }
        `;
    };
}
