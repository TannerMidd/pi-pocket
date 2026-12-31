// Spend: what each session and person cost, and their limits.
import { useEffect, useRef, useState } from "preact/hooks";
import { reviewIndex } from "../review.js";
import { personStorage } from "../person-storage.js";
import { api, attempt, closeSheet, store } from "../store.js";
import { Collapse, html, Icon, Loader, Sheet } from "../ui.js";

const money = (amount) => `$${amount.toFixed(2)}`;
const largest = (rows) => rows.reduce((max, row) => Math.max(max, row.spent), 1);

/** A spend limit, and (for the owner) a way to change it. */
function SpendLimit({ budget, editable, save, label }) {
    const [draft, setDraft] = useState(null);
    const field = useRef(null);
    const change = useRef(null);
    const edited = useRef(false);
    const editing = draft !== null;

    // Into the field as it opens; back to Change as it closes, so the keyboard keeps its place.
    useEffect(() => {
        if (editing) {
            field.current?.focus({ preventScroll: true });
        } else if (edited.current) {
            change.current?.focus({ preventScroll: true });
        }

        edited.current = editing;
    }, [editing]);

    if (draft === null) {
        return html`<span class="muted small">
            ${budget === undefined ? "no limit" : `limit ${money(budget)}`}
        </span>
        ${
            editable
                ? html`<button
                    class="link small spend-change"
                    aria-label=${label}
                    ref=${change}
                    onClick=${() => setDraft(budget === undefined ? "" : String(budget))}
                >
                    Change
                </button>`
                : html`<span class="spend-change" aria-hidden="true"></span>`
        }`;
    }

    const done = (value) =>
        attempt(async () => {
            await save(value);
            setDraft(null);
        });

    return html`<span
        class="limit-edit"
        onKeyDown=${(event) => {
            // Esc lets go of the limit from any control inside it, not the whole sheet.
            if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                event.preventDefault();
                event.stopPropagation();
                setDraft(null);
            }
        }}
    >
        $<input
            type="number"
            inputmode="decimal"
            min="0.01"
            step="0.01"
            aria-label="Limit in dollars"
            ref=${field}
            value=${draft}
            onInput=${(event) => setDraft(event.currentTarget.value)}
            onKeyDown=${(event) => {
                if (event.key === "Enter" && !event.isComposing && Number(draft) > 0) {
                    event.preventDefault();
                    done(Number(draft));
                }
            }}
        />
        <button
            class="button small primary"
            disabled=${!(Number(draft) > 0)}
            onClick=${() => done(Number(draft))}
        >
            Set
        </button>
        ${
            budget !== undefined &&
            html`<button class="button small ghost" onClick=${() => done(null)}>No limit</button>`
        }
        <button class="icon-button" aria-label="Cancel" onClick=${() => setDraft(null)}>
            <${Icon} name="close" size=${16} />
        </button>
        ${
            draft.trim() !== "" &&
            !(Number(draft) > 0) &&
            html`<span class="warn small" role="status">More than $0</span>`
        }
    </span>`;
}

/** Usage against a limit, or the largest spend in the group when there is no limit. */
function Usage({ row, max }) {
    const percent = Math.min(100, Math.max(0, (row.spent / (row.budget ?? max)) * 100));

    return html`<span
        class=${`spend-usage ${row.budget !== undefined && percent >= 80 ? "warn" : ""}`}
        style=${`--usage:${percent}%`}
        aria-hidden="true"
    ><span></span></span>`;
}

function SessionRow({ session, max, budget, lead, owner, save }) {
    return html`<div class="spend-row">
        <span class="grow" title=${session.title}>${session.title}</span>
        <${Usage} row=${{ spent: session.spent, budget }} max=${max} />
        <span class="mono">${money(session.spent)}</span>
        ${
            lead
                ? html`<span class="muted small">Team lead</span>
                  <span class="spend-change" aria-hidden="true"></span>`
                : html`<${SpendLimit}
                    budget=${budget}
                    editable=${owner}
                    save=${save({ session: session.id })}
                    label=${`Change limit for ${session.title}`}
                />`
        }
    </div>`;
}

const teamKey = (lead) => `spend.team.${lead}`;

/** One team: its total row, and its members once opened (closed unless this person opened it before). */
function TeamSpend({ team, budget, budgets, max, owner, save }) {
    const [open, setOpen] = useState(() => personStorage.get(teamKey(team.lead)) === "open");
    const title = team.members[0].title;
    const id = `spend-team-${team.lead}`;
    const count = `${team.members.length} ${team.members.length === 1 ? "session" : "sessions"}`;

    const toggle = () => {
        personStorage.set(teamKey(team.lead), open ? null : "open");
        setOpen(!open);
    };

    return html`<section
        class="sheet-list spend-team"
        aria-label=${`Team led by ${title}`}
    >
        <div class="spend-row spend-team-total">
            <h3 class="grow">
                <button
                    type="button"
                    class="spend-team-toggle"
                    aria-expanded=${open ? "true" : "false"}
                    aria-controls=${id}
                    onClick=${toggle}
                >
                    <${Icon} name="chevron" size=${14} class=${`chev ${open ? "open" : ""}`} />
                    <span class="spend-team-name">Team total · ${title}</span>
                    ${" "}
                    <span class="muted small">${count}</span>
                </button>
            </h3>
            <${Usage} row=${{ spent: team.spent, budget }} max=${max} />
            <strong class="mono">${money(team.spent)}</strong>
            <${SpendLimit}
                budget=${budget}
                editable=${owner}
                save=${save({ session: team.lead })}
                label=${`Change team limit for ${title}`}
            />
        </div>
        <${Collapse} open=${open} ms=${160} animateOnMount=${false}>
            ${() => html`<div id=${id} class="spend-team-members">
                ${team.members.map(
                    (member) => html`<${SessionRow}
                        key=${member.id}
                        session=${member}
                        max=${max}
                        budget=${member.id === team.lead ? undefined : budgets.get(member.id)}
                        lead=${member.id === team.lead}
                        owner=${owner}
                        save=${save}
                    />`,
                )}
            </div>`}
        <//>
    </section>`;
}

function SessionSpend({ data, owner, save }) {
    const teams = data.teams ?? [];
    const members = new Set(teams.flatMap((team) => team.members.map((member) => member.id)));
    const budgets = new Map(data.sessions.map((session) => [session.id, session.budget]));
    const single = data.sessions.filter((session) => !members.has(session.id));
    const max = Math.max(largest(data.sessions), largest(teams));

    return html`${
        teams.length > 0 &&
        html`<div class="group spend-teams" data-review-section="sessions">
            <div class="group-title">Teams</div>
            <p class="muted small">
                Includes visible subagents. The lead's limit applies to the whole team.
            </p>
            ${teams.map(
                (team) => html`<${TeamSpend}
                    key=${team.lead}
                    team=${team}
                    budget=${budgets.get(team.lead)}
                    budgets=${budgets}
                    max=${max}
                    owner=${owner}
                    save=${save}
                />`,
            )}
        </div>`
    }
    ${
        (single.length > 0 || teams.length === 0) &&
        html`<div class="group" data-review-section="sessions">
            <div class="group-title">${teams.length ? "Other sessions" : "Sessions"}</div>
            ${
                single.length === 0
                    ? html`<p class="muted small">No sessions yet.</p>`
                    : html`<div class="sheet-list">
                          ${single.map(
                              (session) => html`<${SessionRow}
                                  key=${session.id}
                                  session=${session}
                                  max=${max}
                                  budget=${session.budget}
                                  owner=${owner}
                                  save=${save}
                              />`,
                          )}
                      </div>`
            }
        </div>`
    }`;
}

/** What Pi spent, by person and by session, with the owner's limits. */
export function SpendSheet() {
    const owner = store.state.me?.role === "owner";
    const [data, setData] = useState(null);
    const [error, setError] = useState(null);

    const load = async () => {
        setError(null);

        try {
            setData(await api("spend"));
        } catch (failure) {
            setError(failure.message ?? "Could not load spend.");
        }
    };

    useEffect(() => {
        load();
    }, []);
    const save = (target) => async (budget) => setData(await api("spend", { ...target, budget }));
    const peopleMax = largest(data?.people ?? []);

    const root = useRef(null);

    return html`<${Sheet} title="Spend" onClose=${closeSheet} wide=${true} size="list" bodyRef=${root}>
        ${
            error &&
            html`<div class="error-box small">
                ${error} <button type="button" class="link" onClick=${load}>Retry</button>
            </div>`
        }
        ${data === null && !error && html`<${Loader} label="Adding it up" />`}
        ${
            data?.total !== undefined &&
            html`<p class="spend-total">
                <span>Pi spent</span> <strong>${money(data.total)}</strong> <span>on this server so far.</span>
            </p>`
        }
        <p class="muted small">
            Billed to whoever requested the work. Past a limit, active runs stop, new messages are refused, and reports wait until the limit is raised.
        </p>
        ${
            data &&
            html`${reviewIndex(
                "spend",
                [
                    ["people", "People"],
                    ["sessions", "Sessions"],
                ],
                root,
                closeSheet,
            )}
            <div class="group" data-review-section="people">
                <div class="group-title">People</div>
                <div class="sheet-list">
                    ${data.people.map(
                        (person) => html`<div class="spend-row" key=${person.id}>
                            <span class="grow">${person.name}</span>
                            <${Usage} row=${person} max=${peopleMax} />
                            <span class="mono">${money(person.spent)}</span>
                            <${SpendLimit}
                                budget=${person.budget}
                                editable=${owner && person.id !== store.state.me?.id}
                                save=${save({ person: person.id })}
                                label=${`Change limit for ${person.name}`}
                            />
                        </div>`,
                    )}
                </div>
            </div>
            <${SessionSpend} data=${data} owner=${owner} save=${save} />`
        }
    <//>`;
}
