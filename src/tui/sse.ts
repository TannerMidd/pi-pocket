/**
 * Server-sent events (`text/event-stream`) parser and sign-in/invite link helpers used by `PocketClient`.
 */

/** One server-sent event. */
export interface ServerEvent {
    event: string;
    data: unknown;
}

/**
 * Reads an event stream (`text/event-stream`) as its chunks come: each `push` gives the events its text completed.
 * Comments, `retry`, and `id` lines are skipped; an event's `data` is JSON, and one that is not is skipped.
 */
export class EventParser {
    #rest = "";
    #event = "message";
    #data: string[] = [];

    push(text: string): ServerEvent[] {
        const out: ServerEvent[] = [];
        const combined = this.#rest + text;

        // Finding 30: retain a trailing CR until the next chunk arrives so a CRLF split across chunks
        // never manufactures an empty line and resets the event type mid-frame.
        let body = combined;
        let holdCr = false;

        if (body.endsWith("\r")) {
            body = body.slice(0, -1);
            holdCr = true;
        }

        const lines = body.split(/\r\n|\r|\n/);

        this.#rest = (lines.pop() ?? "") + (holdCr ? "\r" : "");

        for (const line of lines) {
            if (line === "") {
                if (this.#data.length > 0) {
                    try {
                        out.push({ event: this.#event, data: JSON.parse(this.#data.join("\n")) });
                    } catch {
                        // Not JSON: nothing pocket-tui reads.
                    }
                }

                this.#event = "message";
                this.#data = [];
                continue;
            }

            if (line.startsWith(":")) {
                continue;
            }

            const colon = line.indexOf(":");
            const field = colon === -1 ? line : line.slice(0, colon);
            let value = colon === -1 ? "" : line.slice(colon + 1);

            if (value.startsWith(" ")) {
                value = value.slice(1);
            }

            if (field === "event") {
                this.#event = value;
            } else if (field === "data") {
                this.#data.push(value);
            }
        }

        return out;
    }
}

/**
 * Redeem an invite link (`/join/<code>`) for a token, as the invite page's form does: the server answers with the
 * sign-in cookie, whose value is the token. `name` is the name the new person gets (an owner invite keeps the owner's).
 */
export async function redeemInvite(link: URL, name: string): Promise<string> {
    const match = /^\/join\/([A-Za-z0-9]+)\/?$/.exec(link.pathname);

    if (match === null) {
        throw new Error("That is not an invite link: it has no /join/<code>.");
    }

    const response = await fetch(new URL(`/join/${match[1]}`, link.origin), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ name }).toString(),
        redirect: "manual",
    });

    if (response.status === 410) {
        throw new Error("The invite expired, or was used already. Ask for a new one.");
    }

    for (const cookie of response.headers.getSetCookie()) {
        const found = /^pocket_auth=([^;]*)/.exec(cookie);

        if (found !== null && found[1] !== "") {
            return decodeURIComponent(found[1]!);
        }
    }

    throw new Error(`The server did not sign this device in (HTTP ${response.status}).`);
}

/** The token in a sign-in link (`/login?token=…`), as the server prints it at start. */
export function tokenOfLoginLink(link: URL): string | undefined {
    return link.pathname === "/login" ? (link.searchParams.get("token") ?? undefined) : undefined;
}
