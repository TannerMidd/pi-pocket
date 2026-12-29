/**
 * The shapes of Pocket Surfaces: a surface Pi shows in the transcript (`docs/design/surfaces.md`), stored in
 * `SurfacesDoc` (`../docs.ts`). Stored data: a surface's `v` is its vocabulary's version, and the code never drops a
 * component type that stored surfaces use.
 */
import type { JsonValue } from "@earendil-works/chord/json";

import type { Acted, Component, JsonObject, SurfaceStatus, Who } from "../api/cards.ts";

export { LIMITS } from "../api/cards.ts";
export type { Acted, Component, JsonObject, SurfaceStatus, Who };

export const WHO: readonly Who[] = ["owner", "requester", "steer", "anyone"];

/** An expression (`web/surfaces-expr.js`) or a literal. */
export type Expr = JsonValue;

/** What one number of the relay's text form does (`relay`, slice 2). */
export type Target =
    | { kind: "toggle"; path: string }
    | { kind: "pick"; path: string; value: string; multiple?: boolean }
    | { kind: "press"; control: string }
    | { kind: "text"; path: string };

/** The numbering displayed by one relay message. */
export type RelayView = { pv: number; map: Record<string, Target> };

export type Surface = {
    /** The surface format version (the vocabulary of components). */
    v: 1;
    id: string;
    title: string;
    status: SurfaceStatus;
    /** The default permission for its controls. */
    who: Who;
    /** The user id Pi worked for when it was made. */
    by: string;
    taskId: string;
    /** The `ui` call that made it: the transcript card finds the surface by it. */
    callId: string;
    createdAt: number;
    updatedAt: number;
    /** Every change. */
    rev: number;
    /** Pi's changes (layout, patches) only: an action must name the one the person saw. */
    pv: number;
    root: string;
    components: Record<string, Component>;
    data: JsonObject;
    computed?: Record<string, Expr>;
    /** How many waits this surface has had: never reset, so a signal key (`<id>.<gen>`) serves one wait only. */
    gen?: number;
    /** The wait a `ui` call is parked in: a signal under `key` wakes it. `gen` is this wait's number. */
    wait?: { taskId: string; key: string; gen: number; until?: number; by?: string };
    /** The plain text of each extension component, kept while its module is on: it still shows when the module is off. */
    fallbacks?: Record<string, string>;
    /** Actions waiting to reach the session as a message: written with the action, cleared when delivered. */
    pending?: PendingDelivery[];
    /** The `ui` calls that changed this card (`<task>/<call>`, newest last) and the revision each made: a call that runs again after a restart returns its first result. */
    calls?: { key: string; rev: number }[];
    /** The chat messages (relay event ids, newest last) whose action this card took, with its result: a message tried again returns it. */
    seen?: { key: string; result: ActResult }[];
    /** The wait key that received a signal after relay sender authentication was introduced. */
    checkedSignal?: string;
    /** The latest action delivered. */
    last?: { name: string; by: string; at: number };
    /** Set when the status leaves `open`: the text the transcript, an export, and a fork show. */
    final?: { text: string; values?: JsonValue };
    /** The id A2UI messages call this surface by (`a2ui.ts`), when it came from them. */
    a2ui?: string;
    /** The A2UI components as sent, by id: an update that repeats only some of them is read with the others. */
    a2uiRaw?: Record<string, JsonObject>;
    /** Only this preparation can replace the last confirmed chat route. It does not itself authorize an action. */
    relayPreparation?: string;
    relay?: {
        connector: string;
        /** Absent on legacy records, whose delivery and connector identity cannot be verified. */
        routeRevision?: string;
        channel: string;
        thread?: string;
        msgId?: string;
        /** Each prepare gets a new token, even when the card's pv stays the same. */
        generation?: string;
        /** Newest last. String entries come from older stored cards and use the original map and pv. */
        echoes?: (string | ({ id: string; thread?: string } & RelayView))[];
        pv: number;
        map: Record<string, Target>;
    };
};

/** An action for the session that is recorded but not yet delivered (`pending.ts`). */
export type PendingDelivery = {
    rev: number;
    name: string;
    text: string;
    /** The user id Pi worked for when the card was made: who the message is from, when they can still reach the session. */
    by: string;
    /** Absent on older records, which carry no actor provenance for a card sent through a relay. */
    actorChecked?: true;
    sender: { name: string; id: string; trusted: boolean };
};

export type SurfacesState = { seq: number; items: Record<string, Surface> };

/** What the `act` route answers (`act.ts`). */
export type ActResult = {
    ok: true;
    status: SurfaceStatus;
    rev: number;
    /** `woke`: a waiting call took it; `message`: it went to the session; `none`: only values were set. */
    delivered: "woke" | "message" | "none";
};
