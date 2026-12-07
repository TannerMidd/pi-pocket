/**
 * Request ids of messages to Pi say whose each message is, and they are stored durably with Pi Durable's record of
 * the message. `u:<user id>:<key>` is a person's own message. `p:<user id>:<key>` is a message Pi Pocket sends for a
 * person, such as a scheduled message Pi set up or a subagent's task. `peer:<link id>:<start|msg>.<key>` is a human
 * peer link's message on server B (`link id` is 32 lowercase hex chars, never colliding with `u:` / `p:` People ids).
 * A request id is unique in its conversation, so a message retried with the same one is not sent twice.
 */
import { randomUUID } from "node:crypto";

const PEER_LINK_ID_RE = /^[a-f0-9]{32}$/;
const PEER_REQUEST_KEY_RE = /^[A-Za-z0-9._~-]{1,128}$/;
const PEER_REQUEST_RE = /^peer:([a-f0-9]{32}):(start|msg)\.([A-Za-z0-9._~-]{1,160})$/;

export type PeerRequestOp = "start" | "message";

export type ParsedPeerRequest = {
    linkId: string;
    principalId: string;
    op: PeerRequestOp;
    key: string;
};

export type RequestAttribution =
    | { userId: string; wrote: boolean; peer?: false }
    | { userId: string; wrote: true; peer: true; linkId: string; peerOp: PeerRequestOp };

/** The key a browser gave a request it may retry, made safe for an id; a new one when it gave none. */
export const clientKey = (key: string) =>
    key.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64) || randomUUID();

/** A person's own message. */
export const ownRequest = (userId: string, key: string) => `u:${userId}:${key}`;

/** A message Pi Pocket sends for a person: they did not write it, but Pi works for them on it. */
export const requestFor = (userId: string, key: string) => `p:${userId}:${key}`;

/** A human peer link's own message on server B, in a separate unambiguous namespace from People ids. */
export function peerRequest(linkId: string, op: PeerRequestOp, key: string): string {
    if (!PEER_LINK_ID_RE.test(linkId)) {
        throw new Error("Peer request linkId must be 32 lowercase hex chars.");
    }

    if (!PEER_REQUEST_KEY_RE.test(key)) {
        throw new Error("Peer request key must be 1 to 128 safe ASCII characters.");
    }

    const prefix = op === "start" ? "start" : "msg";

    return `peer:${linkId}:${prefix}.${key}`;
}

/** Parse a server-B peer request id (`peer:<32-hex>:<start|msg>.<key>`), or undefined for any other id. */
export function requestPeer(requestId: string | undefined): ParsedPeerRequest | undefined {
    const match = PEER_REQUEST_RE.exec(requestId ?? "");

    if (match === null) {
        return undefined;
    }

    const linkId = match[1]!;

    return {
        linkId,
        principalId: `peer:${linkId}`,
        op: match[2] === "start" ? "start" : "message",
        key: match[3]!,
    };
}

/** Whose a message is, from its request id, and whether they wrote it. Undefined for messages that are nobody's. */
export function requestPerson(requestId: string | undefined): RequestAttribution | undefined {
    const peer = requestPeer(requestId);

    if (peer !== undefined) {
        return {
            userId: peer.principalId,
            wrote: true,
            peer: true,
            linkId: peer.linkId,
            peerOp: peer.op,
        };
    }

    const match = /^([up]):([^:]+):/.exec(requestId ?? "");

    return match === null ? undefined : { userId: match[2]!, wrote: match[1] === "u" };
}
