// A local, informed choice, not a property of a layout. A synced profile, Undo, an older choice or a
// module that adds an opt-in must never obtain new data. This governs the API, not same-page code.
import { CONTROLS, CONTROL_FLOWS } from "./control-tree.js";
import { personStorage } from "./person-storage.js";
import { takePress } from "./press.js";
import { REVIEW } from "./protected-layout.js";
import { CORE_SCREENS, drawingSlot } from "./screens.js";
import { store } from "./store-state.js";
import { viewChoice } from "./view-choices.js";

const TOOL = "pocket-transcript.tool/";
const KEY = "view-access";

const grants = () => {
    try {
        const value = JSON.parse(personStorage.get(KEY) ?? "null");

        return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
        return {};
    }
};

// Cache only the lookup, not permission: a module can be held over while the next version loads.
const clients = new WeakMap();
const transcriptProviders = new WeakSet();

function clientOf(record) {
    const list = store.state.server?.ui;

    if (!list || !record || record.lifetime.signal.aborted) {
        return;
    }

    if (!clients.has(list)) {
        clients.set(list, new Map(list.map((entry) => [entry.module, entry])));
    }

    const client = clients.get(list).get(record.module);

    return client?.url === record.url ? client : undefined;
}

// The shared slot for a rule never grants the corresponding component. A module's own
// published version 2 is not a host replacement, either.
function screenDisclosure(spec) {
    if (spec?.point === CONTROLS) {
        return `Reads ${CONTROL_FLOWS[spec.key][0]} control state and arranges its host fields. No text, secrets or decisions`;
    }

    if (!spec?.component) {
        return;
    }

    if (spec.point === REVIEW) {
        return "Reads the extension list and navigates approval, sharing and spending reviews, without credentials or decisions";
    }

    if (spec.point === "pocket-files.picker") {
        return "Reads file and folder names and file searches, and opens listed entries";
    }

    const info = CORE_SCREENS[spec.point];

    if (info?.replacement && spec.contract === info.replacement.version) {
        return `Reads ${info.title} text, including searches, names, results and form entries, and handles its controls`;
    }
}

/** The exact choice and scope a trusted click must name. Nothing here is sent to a module. */
export function reviewOf(slot, view, exact = false) {
    const tool = slot.startsWith(TOOL);
    const editor = slot === "core:composer-editor";

    const screen = screenDisclosure(view?.spec);

    if (!view || (!screen && !tool && !editor && slot !== "conversation")) {
        return;
    }

    const client = clientOf(view.record);
    const kind = screen ? "screens" : editor ? "editor" : "transcript";
    const { me } = store.state;

    if (client?.transcript) {
        transcriptProviders.add(view.record);
    }

    if (!client?.[kind] || !me || me.sessions !== undefined) {
        // A previous version can stay installed while the new one loads, or after it fails.
        // Do not offer or draw a sensitive provider as if it were an ordinary legacy view.
        return screen || (kind === "transcript" && transcriptProviders.has(view.record))
            ? { unavailable: true, granted: false }
            : undefined;
    }

    const key =
        !exact && tool && viewChoice(slot) !== view.id && viewChoice(`${TOOL}*`) === view.id
            ? `${TOOL}*`
            : screen
              ? drawingSlot(slot)
              : slot;
    const stamp = JSON.stringify([me.id, me.role, view.id, kind, key, client[kind]]);

    return {
        slot: key,
        kind,
        stamp,
        client,
        granted: viewChoice(key) === view.id && grants()[key] === stamp,
        text:
            screen ??
            (editor
                ? "Reads and edits unsent drafts"
                : tool
                  ? "Reads tool inputs, live output and saved results"
                  : "Reads session history, attachments and live tool inputs and results"),
    };
}

/** Recheck the disclosure as drawn, not whatever replaced it between press and release. */
export function approveViews(event, reviews) {
    if (!reviews.length) {
        return true;
    }

    const { me, server, connection } = store.state;

    if (
        !takePress(event) ||
        !me ||
        me.sessions !== undefined ||
        connection !== "open" ||
        reviews.some(({ client, stamp }) => {
            const [person, role] = JSON.parse(stamp);

            return person !== me.id || role !== me.role || !server?.ui?.includes(client);
        })
    ) {
        return false;
    }

    const next = grants();

    for (const { slot, stamp } of reviews) {
        next[slot] = stamp;
    }

    personStorage.set(KEY, JSON.stringify(next));

    return true;
}

// Drop permission on deselection, including a remote change. A new version of the same provider may
// keep it only for the same person, role, slot, data and audience. The live version is checked above.
let revision;
let principal;
let providers;

store.subscribe(({ extensionsRev, me, server }) => {
    if (!me || (principal === me && revision === extensionsRev && providers === server?.ui)) {
        return;
    }

    principal = me;
    revision = extensionsRev;
    providers = server?.ui;
    const saved = grants();
    let changed = false;

    for (const [slot, stamp] of Object.entries(saved)) {
        try {
            const [person, role, id, kind, key, audience] = JSON.parse(stamp);
            const client = providers?.find((entry) => entry.module === id.split(":")[1]);

            if (
                person === me.id &&
                role === me.role &&
                me.sessions === undefined &&
                viewChoice(slot) === id &&
                key === slot &&
                (!providers || client?.[kind] === audience)
            ) {
                continue;
            }
        } catch {
            // A malformed record is not a grant.
        }

        delete saved[slot];
        changed = true;
    }

    if (changed) {
        personStorage.set(KEY, JSON.stringify(saved));
    }
});
