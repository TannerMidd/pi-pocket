/** Bound the disclosure to the package, not prose from its publisher. This is not a sandbox. */
import type { AnyNode } from "acorn";
import { literal } from "./dropin-code.ts";
import type { WebPart } from "./extension-web.ts";
import type { WebAccess } from "./host.ts";

type Audience = WebAccess | "unknown" | null;
const order: Audience[] = [null, "owner", "steer", "view", "unknown"];

export const widerAudience = (a: Audience, b: Audience) =>
    order.indexOf(a) > order.indexOf(b) ? a : b;

/** An expression or spread can give access to viewers. Never describe it as owner-only. */
export function audience(options?: AnyNode): Audience {
    if (!options) {
        return "owner";
    }

    if (options.type !== "ObjectExpression") {
        return "unknown";
    }

    let access: Audience = "owner";

    for (const member of options.properties) {
        if (member.type === "SpreadElement" || member.computed) {
            return "unknown";
        }

        const key = member.key.type === "Identifier" ? member.key.name : literal(member.key);

        if (key === "__proto__") {
            return "unknown";
        }

        if (key === "access") {
            const value = literal(member.value);

            access = value === "owner" || value === "steer" || value === "view" ? value : "unknown";
        }
    }

    return access;
}

/** Parameter names are not part of the route's identity. A computed path can name any route. */
export function routeKey(method: unknown, path: unknown) {
    return typeof method === "string" && typeof path === "string"
        ? `${method.toUpperCase()} ${path
              .split("/")
              .filter(Boolean)
              .join("/")
              .replace(/:[^/]+/g, ":id")}`
        : "*";
}

export interface BrowserReview {
    bytes: number;
    large?: boolean;
    application?: boolean;
    serverBytes?: number;
    workers: boolean;
    wasm: boolean;
    client: Audience;
    transcript?: boolean;
    editor?: boolean;
    screens?: boolean;
    entries: Set<string>;
    routes: Map<string, Audience>;
    page: boolean;
}

const who = (access: Audience) =>
    access === "unknown"
        ? "not fixed; may include guests and viewers"
        : access === "view"
          ? "owner, guests and viewers with access to all sessions"
          : access === "steer"
            ? "owner and guests with access to all sessions"
            : access === "owner"
              ? "owner only"
              : "none";

/** One bounded summary for the chat card and the terminal. Do not print strings from the source. */
export function browserSummary(next: BrowserReview, old: WebPart | undefined, update: boolean) {
    const lines = [];
    const before = old?.client?.access ?? null;

    if (next.serverBytes !== undefined) {
        lines.push(`Server ESM bundle: ${next.serverBytes} bytes. Runs with the server's rights.`);
    }

    if (next.bytes) {
        const features = [
            next.large && "large tier (8 MiB limit)",
            next.application && "application tier (24 MiB limit)",
            next.wasm && "WebAssembly",
            next.workers && "web workers",
        ].filter(Boolean);

        lines.push([`Browser: ${next.bytes} bytes`, ...features].join(" · ") + ".");
    }

    if (next.client || before) {
        const expands = update && order.indexOf(next.client) > order.indexOf(before);

        lines.push(
            `Browser access${expands ? ` expands from ${who(before)} to` : ":"} ${who(next.client)}.`,
        );
    }

    if (next.transcript) {
        lines.push("Chosen views can read transcript history, live tool inputs and results.");
    }

    if (next.screens) {
        lines.push(
            "Chosen screen replacements can read search terms, results, filenames, settings and form text, and navigate reviews.",
        );
    }

    if (next.editor) {
        lines.push("A chosen editor can read unsent drafts.");
    }

    const existing = new Map(
        old?.routes.map((route) => [routeKey(route.method, route.path), route.access]),
    );
    let widest: Audience = null;
    let expands = false;

    for (const [route, access] of next.routes) {
        widest = widerAudience(widest, access);
        expands ||= order.indexOf(access) > order.indexOf(existing.get(route) ?? "owner");
    }

    if (widest) {
        lines.push(`Route access${update && expands ? " expands" : ""}: ${who(widest)}.`);
    }

    if (next.page) {
        lines.push("Public pages: anyone with a link.");
    }

    return lines;
}

/** Check actual registrations before the first browser trial, including a terminal install without a trial. */
export function withinReview(plan: BrowserReview, part: WebPart) {
    const client = part.client;

    if (
        client &&
        ((client.transcript && !plan.transcript) ||
            (client.editor && !plan.editor) ||
            (client.screens && !plan.screens) ||
            order.indexOf(client.access) > order.indexOf(plan.client) ||
            (plan.entries.size && !plan.entries.has(client.name)))
    ) {
        return false;
    }

    if (part.page && !plan.page) {
        return false;
    }

    return part.routes.every(({ method, path, access }) => {
        const limit =
            plan.routes.get(routeKey(method, path)) ??
            plan.routes.get("*") ??
            (plan.serverBytes === undefined ? "owner" : null);

        return order.indexOf(access) <= order.indexOf(limit);
    });
}
