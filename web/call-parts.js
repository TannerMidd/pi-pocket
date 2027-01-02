// A call that waits, on a peek tile and in the work bar: the call itself, and its answer. Both are the app's own mounts.
// A view places them, and gets no way to answer: Allow is there only while the whole call shows beside it.
import { useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { controlSlot } from "./control-tree.js";
import { viewKey } from "./views.js";
import { control, decisionProps } from "./control-view.js";
import { actions, attempt, store } from "./store.js";
import { openApproval } from "./transcript-approvals.js";
import { html, Icon } from "./ui.js";

/** A call may be allowed from a tile only when its whole command shows there: this long at most, on one line. */
const ALLOW_LENGTH = 80;

/**
 * Whether a call's command is short enough to show whole on its tile: only then may it be allowed from there. Shown
 * whole, it is never clamped; its answer also measures that it fits, as wide characters take more room.
 */
export const wholeOnTile = (approval) =>
    approval.subject.length <= ALLOW_LENGTH && !/[\r\n]/.test(approval.subject);

/** Where each call's words are now, by its id, and who hears when that changes. */
const shown = new Map();
const listeners = new Set();
const changed = () => [...listeners].forEach((run) => run());

function useShown(id, customized) {
    const ref = useRef(null);

    useLayoutEffect(() => {
        const places = shown.get(id) ?? new Set();
        const sizes = new ResizeObserver(changed);

        const node = ref.current;

        shown.set(id, places.add(node));
        sizes.observe(node);
        changed();

        return () => {
            sizes.disconnect();
            places.delete(node);

            if (places.size === 0) {
                shown.delete(id);
            }

            changed();
        };
    }, [id, customized]);

    return ref;
}

/** Whether the words are not cut anywhere, by a clamp or by the edge of the tile that they and the answer are in. */
function fits(words, answer) {
    const tile = words.closest("[data-peek]");
    const box = words.getBoundingClientRect();
    const edge = tile?.getBoundingClientRect();

    return (
        words.isConnected &&
        tile !== null &&
        tile.contains(answer) &&
        box.width > 0 &&
        box.height > 0 &&
        words.scrollHeight <= words.clientHeight + 1 &&
        words.scrollWidth <= words.clientWidth + 1 &&
        box.bottom <= edge.bottom + 1 &&
        box.right <= edge.right + 1
    );
}

const showsWhole = (id, answer) =>
    answer !== null && [...(shown.get(id) ?? [])].some((words) => fits(words, answer));

/** Also at the tap: a look can hide the words without a change of size. */
const readable = (id) =>
    [...(shown.get(id) ?? [])].every(
        (words) =>
            words.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true }) ?? true,
    );

/** The call a session waits on, in full when it is short, and why the guard asks. */
export function TileCall({ approval, compact, who }) {
    const words = useShown(approval.id, viewKey(controlSlot("peek")));

    const custom = control(
        "peek",
        {
            Tool: html`<strong>${approval.tool}${who !== undefined && ` · ${who} asks`}</strong>`,
            Subject: html`<code ref=${words}>${approval.subject}</code>`,
            Reason: approval.reason,
        },
        { compact, optional: { Shield: html`<${Icon} name="shield" size=${12} />` } },
    );

    if (custom) {
        return html`<div class="peek-ask" ...${custom.props}>${custom.body}</div>`;
    }

    return html`<div class="peek-ask" title=${`${approval.subject}\n\n${approval.reason}`}>
        <span class="peek-ask-tool mono">
            <${Icon} name="shield" size=${12} />${approval.tool}
            ${who !== undefined && html`<span class="peek-ask-who">${who} asks</span>`}
        </span>
        <div class=${`peek-ask-what mono ${wholeOnTile(approval) ? "whole" : ""}`} ref=${words}>
            ${approval.subject}
        </div>
        ${
            // A question (a form) is in its reason, its title alone says little: a compact tile shows it too.
            (!compact || approval.form) &&
            approval.reason &&
            html`<div class="peek-ask-why">${approval.reason}</div>`
        }
    </div>`;
}

/** The same in a row of the work bar. */
export function RowCall({ approval }) {
    const words = useShown(approval.id, viewKey(controlSlot("call")));

    const custom = control(
        "call",
        {
            Tool: html`<strong>${approval.tool}</strong>`,
            Subject: html`<code ref=${words}>${approval.subject}</code>`,
            Reason: approval.reason,
        },
        { optional: { Shield: html`<${Icon} name="shield" size=${11} />` } },
    );

    if (custom) {
        return html`<span class="team-ask" ...${custom.props}>${custom.body}</span>`;
    }

    return html`<span class="team-ask">
        <code class=${wholeOnTile(approval) ? "whole" : ""} ref=${words}>
            <${Icon} name="shield" size=${11} />${`${approval.tool} ${approval.subject}`.trim()}
        </code>
        ${approval.reason && html`<span class="team-ask-why">${approval.reason}</span>`}
    </span>`;
}

/**
 * Allow or deny a call from its tile or row, as from its card: the same rules, the same request. One that does not show
 * whole is not allowed from here: Open shows it on its card, in the conversation that asks (a subagent's, maybe).
 */
export function CallAnswer({ approval, name, tag = "span" }) {
    const [busy, setBusy] = useState(false);
    const [whole, setWhole] = useState(false);
    const box = useRef(null);
    const { me, server } = store.state;
    const ownCall =
        server?.approvalRule === "others" &&
        me?.role !== "owner" &&
        approval.requestedBy === me?.id;
    const look = () => setWhole(showsWhole(approval.id, box.current));

    useLayoutEffect(look);
    useEffect(() => {
        listeners.add(look);

        return () => listeners.delete(look);
    }, [approval.id]);

    const answer = (allow) => {
        setBusy(true);
        attempt(() => actions.approve(approval.id, allow)).finally(() => setBusy(false));
    };

    const open = (event) => openApproval(approval, event);

    const allow = (event) => {
        if (showsWhole(approval.id, box.current) && readable(approval.id)) {
            answer(true);
        } else {
            open(event);
        }
    };

    // An extension's question (`host.ask`) is answered on its card, where its fields are: from here, open it or decline.
    const form = approval.form || approval.customization;
    const approvedHere = !form && wholeOnTile(approval) && whole;
    const Cancel = html`<button class="button small" disabled=${busy} onClick=${() => answer(false)}>
        ${form ? "Decline" : "Deny"}
    </button>`;
    const Confirm = approvedHere
        ? !ownCall &&
          html`<button class="button small primary" disabled=${busy} onClick=${allow}>
            Allow
        </button>`
        : html`<button
            class="button small primary"
            title=${form ? "Answer it where it waits" : "See the whole command where it waits"}
            onClick=${open}
        >Open</button>`;
    const custom = control(
        "answer",
        { Cancel, Confirm },
        {
            busy,
            active: Boolean(approvedHere && !ownCall),
            optional: { Shield: html`<${Icon} name="shield" size=${12} />` },
        },
    );

    return html`<${tag} class=${name} ref=${box} ...${decisionProps(custom, "answer", name === "peek-actions" ? "peek" : "call")}>
        ${custom?.body ?? [Cancel, Confirm]}
    <//>`;
}
