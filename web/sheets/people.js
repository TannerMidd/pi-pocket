// People with access to this server, and invites for more.
import { useEffect, useRef, useState } from "preact/hooks";
import { Avatar, avatarBlob } from "../avatar.js";
import { ago } from "../chat.js";
import { reviewIndex } from "../review.js";
import {
    actions,
    api,
    attempt,
    canSteer,
    closeSheet,
    collab,
    notify,
    openSheet,
    scoped,
    store,
} from "../store.js";
import { Collapse, copyText, html, Icon, Loader, Sheet } from "../ui.js";

const ROLE_TEXT = {
    guest: "Can steer Pi, which can run commands on this machine",
    viewer: "Can read along, react, and chat, but not steer Pi",
};

/** How long an invite may last: minutes, its button, and how the help text says it. */
const LASTS = [
    [15, "15 min", "in 15 minutes"],
    [60, "1 hour", "in an hour"],
    [24 * 60, "1 day", "in a day"],
    [7 * 24 * 60, "1 week", "in a week"],
];

const OWNER_WARNING =
    "This link signs a device in as you: it can do everything the owner can, in every session and on this " +
    "machine. Open it only on your own device. Single-use, expires in 15 min.";

/** End an invite nobody will see: one the sheet stopped showing, or one that answered too late to show. */
const cancelInvite = (invite) => {
    // A server that says how long its invites last also ends them on request; an older one has no such route.
    if (invite?.minutes !== undefined) {
        // Sent even when the page goes (a reload, a web file edited), so it is never left live and unseen.
        fetch("/api/invite/cancel", {
            method: "POST",
            keepalive: true,
            headers: { "X-Pocket": "1", "content-type": "application/json" },
            body: JSON.stringify({ code: invite.code }),
        }).catch(() => {});
    }
};

export function InviteSheet({ session = null }) {
    const { view, me, sessions } = store.state;
    const here =
        session !== null
            ? (sessions.find((each) => each.id === session) ?? null)
            : view.conversation?.kind === "session"
              ? view.conversation
              : null;
    const [role, setRole] = useState("guest");
    const [only, setOnly] = useState(session !== null);
    // The owner's own other device: it signs in as the owner, not as someone new.
    const [asOwner, setAsOwner] = useState(false);
    const [minutes, setMinutes] = useState(15);
    const [made, setMade] = useState(null);
    // The newest invite could not be made: the sheet offers to try again rather than wait for ever.
    const [failed, setFailed] = useState(false);
    // What the sheet says now: an invite shows only while it was made for exactly this.
    const asked = JSON.stringify([asOwner, role, only, minutes]);
    // Only the newest invite shows: one asked for before a change, answering late, must not stand for what the sheet says.
    const latest = useRef(0);
    // The invite the sheet last showed: a change to what it grants, or how long it lasts, ends it.
    const shown = useRef(null);
    // Closed (gone, or still sliding away): nothing more is made, and what was being made ends when it answers.
    const mounted = useRef(true);
    const codeBlock = useRef(null);
    const open = () => mounted.current && store.state.sheet?.type === "invite";
    const create = ({ replacing = false } = {}) =>
        attempt(async () => {
            if (!open()) {
                return;
            }

            const ticket = ++latest.current;

            if (replacing) {
                cancelInvite(shown.current);
                shown.current = null;
            }

            setMade(null);
            setFailed(false);
            let answer;

            try {
                answer = await api(
                    "invite",
                    asOwner
                        ? { role: "owner" }
                        : collab()
                          ? { role, ...(only && here ? { session: here.id } : {}), minutes }
                          : { minutes },
                );
            } catch (error) {
                if (ticket === latest.current) {
                    setFailed(true);
                }

                throw error;
            }

            if (ticket !== latest.current || !open()) {
                cancelInvite(answer);

                return;
            }

            // A server from before owner invites makes a guest's: never shown as the owner's.
            if (asOwner && answer.grant?.role !== "owner") {
                setFailed(true);

                throw new Error("Restart Pi Pocket to sign in another device as the owner.");
            }

            shown.current = answer;
            setMade({ ...answer, asked });
        });

    useEffect(() => {
        create({ replacing: true });
    }, [role, only, asOwner, minutes]);
    useEffect(
        () => () => {
            mounted.current = false;
        },
        [],
    );
    // Shown only while it is what the sheet says, not for a frame after a change: above all, never an owner's invite
    // under a cleared box (which the server's answer says too).
    const invite =
        made && made.asked === asked && (made.grant?.role === "owner") === asOwner ? made : null;
    const where = only && here ? `only “${here.title}”` : "every session";

    useEffect(() => {
        if (invite?.code) {
            codeBlock.current?.scrollIntoView({
                block: "nearest",
                behavior: document.documentElement.dataset.motion === "reduced" ? "auto" : "smooth",
            });
        }
    }, [invite?.code]);
    // As long as the invite shown lasts (a server that does not say: 15 minutes), or, while one is made, as chosen.
    const lasting = LASTS.find(
        ([each]) => each === (invite ? (invite.minutes ?? 15) : minutes),
    )?.[2];

    return html`<${Sheet}
        title=${asOwner ? "Sign in your other device" : collab() ? "Invite someone" : "Sign in another device"}
        onClose=${closeSheet}
        size="form"
    >
        ${
            me?.role === "owner" &&
            html`<label class="check invite-as-owner">
                <input
                    type="checkbox"
                    checked=${asOwner}
                    onChange=${(event) => setAsOwner(event.currentTarget.checked)}
                />
                <span>
                    Sign in as me (owner)
                    <span class="muted small">For your own other device, not for someone else</span>
                </span>
            </label>`
        }
        <${Collapse} open=${collab() && !asOwner} animateOnMount=${false} className="invite-fields">
            ${() => html`<div class="invite-fields-stack">
                <div class="field">
                    <div class="label">They can</div>
                    <div class="segmented">
                        <button
                            class=${role === "guest" ? "on" : ""}
                            aria-pressed=${role === "guest"}
                            onClick=${() => setRole("guest")}
                        >
                            Steer
                        </button>
                        <button
                            class=${role === "viewer" ? "on" : ""}
                            aria-pressed=${role === "viewer"}
                            onClick=${() => setRole("viewer")}
                        >
                            View only
                        </button>
                    </div>
                    <div class="muted small">
                        ${ROLE_TEXT[role]}.${role === "guest" && only ? " Seeing one session in the app does not limit what Pi can reach on the machine." : ""}
                    </div>
                </div>
                ${
                    here &&
                    html`<div class="field">
                        <div class="label">In</div>
                        <div class="segmented">
                            <button
                                class=${!only ? "on" : ""}
                                aria-pressed=${!only}
                                onClick=${() => setOnly(false)}
                            >
                                Every session
                            </button>
                            <button
                                class=${only ? "on" : ""}
                                aria-pressed=${only}
                                onClick=${() => setOnly(true)}
                            >
                                Only this session
                            </button>
                        </div>
                    </div>`
                }
            </div>`}
        <//>
        <${Collapse} open=${!asOwner} animateOnMount=${false}>
            ${() => html`<div class="field">
                <div class="label">Expires after</div>
                <div class="segmented">
                    ${LASTS.map(
                        ([each, label]) => html`<button
                            class=${minutes === each ? "on" : ""}
                            aria-pressed=${minutes === each}
                            onClick=${() => setMinutes(each)}
                        >
                            ${label}
                        </button>`,
                    )}
                </div>
            </div>`}
        <//>
        ${
            asOwner
                ? html`<div class="error-box invite-owner-note" role="note">
                      <b>Full owner control.</b> ${OWNER_WARNING}
                  </div>`
                : html`<p class="muted small">Single-use · expires ${lasting} · sees ${where}.</p>`
        }
        ${
            invite?.access?.url &&
            html`<p class="muted small">Other devices connect through ${invite.access.label}.</p>`
        }
        ${
            invite
                ? html`<div class="invite invite-appear" key=${invite.code}>
                    ${
                        invite.local &&
                        html`<div class="error-box">
                            This link only works on this device. To let other devices in, press <span class="mono">a</span> in the Pi Pocket terminal (or start it with <span class="mono">--access</span>) and pick Local network, Cloudflare Tunnel, or Tailscale. Then make a new invite.
                        </div>`
                    }
                    <div class="invite-details invite-appear">
                    <div class="qr" dangerouslySetInnerHTML=${{ __html: invite.svg }}></div>
                    <p class="invite-ready" role="status">
                        ${`Invite ready, code ${invite.code.split("").join(" ")}. Copy is below.`}
                    </p>
                    <div class="invite-code" ref=${codeBlock}>
                        <div class="invite-code-head">
                            <span>Invite code</span>
                            <button
                                class="link small invite-code-copy"
                                aria-label="Copy the invite code"
                                onClick=${() =>
                                    copyText(invite.code).then(
                                        () => notify("info", "Code copied."),
                                        () => notify("error", "Could not copy."),
                                    )}
                            >
                                Copy
                            </button>
                        </div>
                        <div
                            class="invite-code-value"
                            aria-label=${`Invite code ${invite.code.split("").join(" ")}`}
                        >
                            <span>${invite.code.slice(0, 5)}</span>
                            <span>${invite.code.slice(5)}</span>
                        </div>
                        <div class="muted small">Enter on the sign-in screen.</div>
                    </div>
                    </div>
                    <div class="row">
                        <input
                            class="mono"
                            readonly
                            aria-label="Invite link"
                            value=${invite.url}
                            onFocus=${(event) => event.currentTarget.select()}
                        />
                        <button
                            class="button"
                            onClick=${() =>
                                copyText(invite.url).then(
                                    () => notify("info", "Link copied."),
                                    () => notify("error", "Could not copy."),
                                )}
                        >
                            Copy
                        </button>
                    </div>
                    ${
                        invite.alternatives?.length > 0 &&
                        html`<div class="muted small">
                            Also reachable at:
                            ${invite.alternatives.map(
                                (url) => html`<span class="invite-alternative">
                                    <span class="mono">${url}</span>
                                    <button
                                        class="link small"
                                        aria-label=${`Copy ${url}`}
                                        onClick=${() =>
                                            copyText(url).then(
                                                () => notify("info", "Link copied."),
                                                () => notify("error", "Could not copy."),
                                            )}
                                    >
                                        Copy
                                    </button>
                                </span>`,
                            )}
                        </div>`
                    }
                </div>`
                : failed
                  ? html`<p class="muted small">No invite was made. Try again with New invite.</p>`
                  : html`<${Loader} label="Making an invite" />`
        }
        <div class="row dialog-bar">
            <button
                class="button wide"
                aria-disabled=${!invite && !failed ? "true" : null}
                onClick=${() => (invite || failed) && create()}
            >
                New invite
            </button>
        </div>
        ${!collab() && html`<${PeopleList} />`}
    <//>`;
}

function lastSeen(person) {
    if (person.online) {
        return "here now";
    }

    if (!person.lastSeen) {
        return "not seen yet";
    }

    return `seen ${ago(person.lastSeen)}`;
}

/** Your own picture: choose one (cropped and shrunk here before it is sent), or take it away. */
export function MyPhoto() {
    const { me, users } = store.state;
    const person = users.find((each) => each.id === me?.id) ?? me;
    const input = useRef(null);

    const choose = (event) => {
        const file = event.currentTarget.files?.[0];

        event.currentTarget.value = "";

        if (file) {
            attempt(async () => api("me/avatar", await avatarBlob(file)));
        }
    };

    return html`<div class="my-photo">
        <${Avatar} person=${person} size=${48} />
        <input ref=${input} type="file" accept="image/*" hidden onChange=${choose} />
        <button class="button" onClick=${() => input.current.click()}>
            ${person.avatar ? "Change photo" : "Add photo"}
        </button>
        ${
            person.avatar &&
            html`<button
                class="button ghost"
                onClick=${() => attempt(() => api("me/avatar", undefined, { method: "DELETE" }))}
            >
                Remove photo
            </button>`
        }
    </div>`;
}

/** Everyone with access: who is online, when the others were last here, and (for the owner) what each may do. */
function PeopleList() {
    const { me, users, sessions } = store.state;
    const owner = me?.role === "owner";
    const sessionTitle = (id) => sessions.find((each) => each.id === id)?.title ?? `session ${id}`;
    const ordered = [...users].sort(
        (a, b) =>
            Number(Boolean(b.online)) - Number(Boolean(a.online)) ||
            (b.lastSeen ?? 0) - (a.lastSeen ?? 0) ||
            a.name.localeCompare(b.name) ||
            a.id.localeCompare(b.id),
    );
    const change = (person, patch, question) =>
        (!question || confirm(question)) &&
        attempt(async () => store.set({ users: await actions.setAccess(person.id, patch) }));
    const roleOf = (person) =>
        person.role === "owner" ? "Owner" : person.role === "viewer" ? "View only" : "Can steer";

    return html`<div class="group" data-review-section="accounts">
        <div class="group-title people-group-head">
            <span>Who has access</span>
            <span class="people-list-count">${users.length}</span>
        </div>
        <div class="sheet-list">
        ${ordered.map((person) => {
            const hasActions = owner && person.role !== "owner";
            const multiActions = hasActions && collab() && Boolean(person.sessions);

            return html`<div
                class=${`person-row dialog-row ${hasActions ? "with-actions" : ""} ${multiActions ? "multi-actions" : ""}`}
                key=${person.id}
            >
                <span class="people-here">
                    <${Avatar} person=${person} size=${32} />
                    <span
                        class=${`online-mark ${person.online ? "" : "away"}`}
                        aria-hidden="true"
                    ></span>
                </span>
                <div class="person-main">
                    <div class="person-name">
                        <span>${person.name}</span>
                        ${person.id === me?.id ? html`<span class="muted small">(you)</span>` : ""}
                    </div>
                    <div class="muted small person-status">
                        <span class=${`person-role role-${person.role}`}>${roleOf(person)}</span>
                        ${
                            person.sessions &&
                            html`<span class="person-scope">
                                only ${person.sessions.map(sessionTitle).join(", ")}
                            </span>
                            <span class="person-sep" aria-hidden="true">·</span>`
                        }
                        <span class="person-seen">${lastSeen(person)}</span>
                    </div>
                </div>
                ${
                    hasActions &&
                    html`<div class=${`person-actions ${multiActions ? "multi" : ""}`}>
                        ${
                            collab() &&
                            html`<button
                                class="button small"
                                aria-label=${person.role === "viewer" ? `Let ${person.name} steer Pi` : `Make ${person.name} view only`}
                                onClick=${() =>
                                    person.role === "viewer"
                                        ? change(
                                              person,
                                              { role: "guest" },
                                              `Let ${person.name} steer Pi? Pi can run commands on this machine for them.`,
                                          )
                                        : change(person, { role: "viewer" })}
                            >
                                ${person.role === "viewer" ? "Allow steering" : "Make view only"}
                            </button>`
                        }
                        ${
                            collab() &&
                            person.sessions &&
                            html`<button
                                class="button small"
                                aria-label=${`Let ${person.name} see every session`}
                                onClick=${() =>
                                    change(
                                        person,
                                        { sessions: null },
                                        `Let ${person.name} see every session, not only ${person.sessions.map(sessionTitle).join(", ")}?`,
                                    )}
                            >
                                Allow all sessions
                            </button>`
                        }
                        <button
                            class="button small ghost person-remove"
                            onClick=${() =>
                                confirm(`Remove ${person.name}? Their devices are signed out.`) &&
                                attempt(async () => {
                                    await api(`users/${person.id}/remove`, {});
                                    store.set({
                                        users: store.state.users.filter(
                                            (each) => each.id !== person.id,
                                        ),
                                    });
                                })}
                        >
                            Remove
                        </button>
                    </div>`
                }
            </div>`;
        })}
        </div>
    </div>`;
}

export function PeopleSheet() {
    const canInvite = canSteer() && !scoped();

    const root = useRef(null);
    const sections = [
        canInvite && ["invite", "Invitations"],
        ["accounts", "People"],
        ["device", "Notifications"],
    ].filter(Boolean);

    return html`<${Sheet} title="People" onClose=${closeSheet} size="list" bodyRef=${root}>
        ${reviewIndex("account", sections, root, closeSheet)}
        ${
            canInvite &&
            html`<button
                class="button primary wide"
                data-review-section="invite"
                onClick=${() => openSheet({ type: "invite" })}
            >
                <${Icon} name="plus" size=${16} /> Invite someone
            </button>`
        }
        ${
            !scoped() &&
            html`<button
                class="button wide"
                onClick=${() => openSheet({ type: "record-share", id: "spaces", module: "@pocket" })}
            >
                Workspaces & groups…
            </button>`
        }
        <${PeopleList} />
        <button
            class="button ghost wide sheet-footer"
            data-review-section="device"
            onClick=${() => openSheet({ type: "notifications" })}
        >
            Notifications on this device…
        </button>
    <//>`;
}
