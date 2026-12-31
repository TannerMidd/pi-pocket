import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigStore, Role, StoredInvite, User } from "./config.ts";
import { HttpError } from "./errors.ts";
import type { PushStore } from "./push.ts";

export const PUSH_COOKIE = "pocket_push";
export const COOKIE = "pocket_auth";

/** How long an invite may last, in minutes: 15 minutes (the default, and always for an owner invite), an hour, a day, or a week. */
export const INVITE_MINUTES = [15, 60, 24 * 60, 7 * 24 * 60] as const;
export type InviteMinutes = (typeof INVITE_MINUTES)[number];

/** How long a one-time sign-in link lasts: the desktop app opens its window with it at once. */
export const SIGN_IN_LINK_MS = 60_000;
/** One-time sign-in links that may wait at once; a new one ends the oldest. */
const SIGN_IN_LINKS = 8;

export function parseCookies(header: string | undefined): Record<string, string> {
    const out: Record<string, string> = {};

    for (const part of (header ?? "").split(";")) {
        const index = part.indexOf("=");

        if (index <= 0) {
            continue;
        }

        const key = part.slice(0, index).trim();
        const value = part.slice(index + 1).trim();

        try {
            out[key] = decodeURIComponent(value);
        } catch {
            out[key] = value;
        }
    }

    return out;
}

/** https when the request came through TLS or a TLS-terminating tunnel such as ngrok or Tailscale Funnel. */
function isHttps(request: IncomingMessage): boolean {
    const forwarded = String(request.headers["x-forwarded-proto"] ?? "")
        .split(",")[0]
        ?.trim();

    return forwarded === "https" || (request.socket as { encrypted?: boolean }).encrypted === true;
}

export function origin(request: IncomingMessage): string {
    const host = String(request.headers["x-forwarded-host"] ?? request.headers.host ?? "localhost");

    return `${isHttps(request) ? "https" : "http"}://${host}`;
}

/** The Cloudflare quick tunnel host a request came through, such as `abc-def.trycloudflare.com`, if it did. */
export function quickTunnelHost(request: IncomingMessage): string | undefined {
    const host = String(request.headers["x-forwarded-host"] ?? request.headers.host ?? "")
        .toLowerCase()
        .replace(/:\d+$/, "");

    return /^[a-z0-9-]+\.trycloudflare\.com$/.test(host) ? host : undefined;
}

export function pushDevice(request: IncomingMessage): string | undefined {
    return parseCookies(request.headers.cookie)[PUSH_COOKIE];
}

export function setPushCookie(
    request: IncomingMessage,
    response: ServerResponse,
    device: string,
): void {
    response.setHeader("set-cookie", cookie(request, PUSH_COOKIE, device));
}

export function setAuthCookie(
    request: IncomingMessage,
    response: ServerResponse,
    token: string,
    { clearPush = false }: { clearPush?: boolean } = {},
): void {
    const cookies = [cookie(request, COOKIE, token)];

    if (clearPush) {
        cookies.push(`${PUSH_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    }

    response.setHeader("set-cookie", cookies.length === 1 ? cookies[0]! : cookies);
}

function cookie(request: IncomingMessage, name: string, value: string): string {
    const parts = [
        `${name}=${encodeURIComponent(value)}`,
        "Path=/",
        "HttpOnly",
        "SameSite=Lax",
        `Max-Age=${60 * 60 * 24 * 365}`,
        ...(isHttps(request) ? ["Secure"] : []),
    ];

    return parts.join("; ");
}

export function clearAuthCookie(response: ServerResponse): void {
    response.setHeader(
        "set-cookie",
        [COOKIE, PUSH_COOKIE].map((name) => `${name}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`),
    );
}

/**
 * What an invite grants: a role, and optionally a single session instead of all of them. An owner invite signs a device
 * in as the owner, with the owner's token: it is never for one session.
 */
export type InviteGrant =
    { role: Exclude<Role, "owner">; session?: string } | { role: "owner"; session?: never };

/** Invites live in `config.json` (by their codes' hashes), so one that lasts a day or a week outlives a restart. */
export class Auth {
    readonly #config: ConfigStore;
    /** One-time sign-in links for the owner: the code, and when it ends. Only in memory, so a restart ends them. */
    readonly #links = new Map<string, number>();

    readonly #push?: PushStore;

    readonly #mayInvite?: (creator: User, session: string) => boolean;

    constructor(
        config: ConfigStore,
        push?: PushStore,
        mayInvite?: (creator: User, session: string) => boolean,
    ) {
        this.#mayInvite = mayInvite;
        this.#config = config;
        this.#push = push;
    }

    endBrowserPush(user: User, request: IncomingMessage): void {
        this.#endDevice(user.id, pushDevice(request));
    }

    #endDevice(userId: string, device: string | undefined): void {
        if (this.#push !== undefined) {
            try {
                this.#push.revokeDevice(userId, device);

                return;
            } catch {
                // A failed push.json write needs the same durable fallback as a failed read.
            }
        }

        try {
            this.#config.revokeUserPush(userId);
        } catch {
            throw new HttpError(
                503,
                "Could not end this browser's notifications. Try again later.",
            );
        }
    }

    switchBrowser(request: IncomingMessage, next?: { id: string }): boolean {
        const current = this.user(request);

        if (current !== undefined && current.id !== next?.id) {
            this.endBrowserPush(current, request);

            return true;
        }

        if (current === undefined) {
            // The sign-in cookie may already have expired while the push cookie remains.
            const device = pushDevice(request);

            if (!device) {
                return false;
            }

            const previous = this.#deviceUser(device);

            if (previous !== undefined && previous !== next?.id) {
                this.#endDevice(previous, device);

                return true;
            }
        }

        return false;
    }

    /** End a previous account's browser push binding before redeeming a one-time invite. */
    switchBrowserForInvite(request: IncomingMessage, code: string): boolean {
        const invite = this.#usable(code);

        if (invite === undefined) {
            return false;
        }

        const next = invite.role === "owner" ? this.#config.userById(invite.createdBy) : undefined;

        return this.switchBrowser(request, next);
    }

    #deviceUser(device: string): string | undefined {
        if (this.#push !== undefined) {
            try {
                return this.#push.deviceUser(device);
            } catch {
                // An unavailable store is not evidence that the browser has no active subscription.
            }
        }

        throw new HttpError(503, "Cannot verify this browser's notifications. Try again later.");
    }

    requirePushDevice(user: User, request: IncomingMessage, expected: unknown): void {
        const device = pushDevice(request);

        if (!device || device !== expected || this.#deviceUser(device) !== user.id) {
            throw new HttpError(409, "This notification is no longer current. Open Pi Pocket.");
        }
    }

    user(request: IncomingMessage): User | undefined {
        const token = parseCookies(request.headers.cookie)[COOKIE];

        if (token === undefined || token === "") {
            const bearer = String(request.headers.authorization ?? "");

            if (bearer.startsWith("Bearer ")) {
                return this.#config.userByToken(bearer.slice(7).trim());
            }

            return undefined;
        }

        return this.#config.userByToken(token);
    }

    tokenUser(token: string): User | undefined {
        return this.#config.userByToken(token);
    }

    /** A new invite that lasts `minutes`; an owner invite always lasts 15, the least. */
    createInvite(
        by: User,
        grant: InviteGrant = { role: "guest" },
        minutes: InviteMinutes = 15,
    ): { code: string; expiresAt: number; minutes: InviteMinutes } {
        // Unambiguous characters, easy to type on a phone.
        const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
        const bytes = randomBytes(10);
        let code = "";

        for (const byte of bytes) {
            code += alphabet[byte % alphabet.length];
        }

        const lasts = grant.role === "owner" ? INVITE_MINUTES[0] : minutes;
        const expiresAt = Date.now() + lasts * 60_000;

        this.#config.addInvite(code, { ...grant, expiresAt, createdBy: by.id });

        return { code, expiresAt, minutes: lasts };
    }

    /** End an invite before its time, if `by` made it: when the sheet that showed it moves on to another. */
    cancelInvite(code: string, by: User): void {
        if (this.#config.invite(code)?.createdBy === by.id) {
            this.#config.removeInvite(code);
        }
    }

    /** The grant of a live invite, or undefined when it expired or was used. */
    invite(code: string): InviteGrant | undefined {
        const invite = this.#usable(code);

        if (invite === undefined) {
            return undefined;
        }

        return invite.role === "owner" || invite.session === undefined
            ? { role: invite.role }
            : { role: invite.role, session: invite.session };
    }

    /**
     * The person who made an invite, while they may still make it: not removed, not view only, not limited to one
     * session, and the owner for an owner invite. Otherwise the invite grants nothing.
     */
    #maker(invite: StoredInvite): User | undefined {
        const creator = this.#config.userById(invite.createdBy);

        if (creator === undefined || creator.role === "viewer" || creator.sessions !== undefined) {
            return undefined;
        }

        if (invite.session && this.#mayInvite?.(creator, invite.session) === false) {
            return undefined;
        }

        return invite.role === "owner" && creator.role !== "owner" ? undefined : creator;
    }

    /** A live invite whose maker may still make it: what the join page offers is what joining gives. */
    #usable(code: string): StoredInvite | undefined {
        const invite = this.#config.invite(code);

        return invite !== undefined && this.#maker(invite) !== undefined ? invite : undefined;
    }

    inviteValid(code: string): boolean {
        return this.invite(code) !== undefined;
    }

    /**
     * Spend an invite on a new device: a user with the invite's role and scope, and its own token. An owner invite makes
     * no one new: the device gets the owner and the owner's token. Either way the invite is gone, used or not.
     */
    redeem(code: string, name: string): { user: User; token: string } | undefined {
        const invite = this.#config.invite(code);

        if (invite === undefined || !this.#config.removeInvite(code)) {
            return undefined;
        }

        const creator = this.#maker(invite);

        if (creator === undefined) {
            return undefined;
        }

        if (invite.role === "owner") {
            return { user: creator, token: this.#config.ownerToken };
        }

        const clean = name.replace(/\s+/g, " ").trim().slice(0, 40) || "Guest";

        return this.#config.addUser(
            clean,
            invite.role,
            invite.session === undefined ? undefined : [invite.session],
        );
    }

    /**
     * A one-time sign-in link for the owner, for a window of the desktop app on this machine (docs/desktop-app.md): it
     * signs a browser in once, within `SIGN_IN_LINK_MS`, so the owner's token never goes on a command line.
     */
    createSignInLink(): string {
        const now = Date.now();

        for (const [code, expiresAt] of this.#links) {
            if (expiresAt <= now || this.#links.size >= SIGN_IN_LINKS) {
                this.#links.delete(code);
            }
        }

        const code = randomBytes(32).toString("base64url");

        this.#links.set(code, now + SIGN_IN_LINK_MS);

        return code;
    }

    /** The owner's token for a one-time sign-in link that is still live. The link is gone after this, used or not. */
    redeemSignInLink(code: string): string | undefined {
        const expiresAt = this.#links.get(code);

        if (expiresAt === undefined) {
            return undefined;
        }

        this.#links.delete(code);

        return expiresAt > Date.now() ? this.#config.ownerToken : undefined;
    }
}
