/** The server alone sees saved connector values. Reconcile a submitted form, never a caller-supplied prior record. */
import type { RelayDraft, RelayView } from "../api/relay.ts";
import { HttpError } from "../errors.ts";
import { type ConnectorConfig, LIMITS, MAX_SECRET, type Relay, tooShort } from "./runtime.ts";

const line = (value: unknown, max: number): string | undefined =>
    typeof value === "string" &&
    value.trim() !== "" &&
    value.trim().length <= max &&
    !/[\r\n]/.test(value)
        ? value.trim()
        : undefined;

function count(value: unknown, range: { min: number; max: number; default: number }): number {
    if (value === undefined || value === null || value === "") {
        return range.default;
    }

    const number = Number(value);

    if (!Number.isInteger(number) || number < range.min || number > range.max) {
        throw new Error(`a whole number from ${range.min} to ${range.max}`);
    }

    return number;
}

/** No secret values: only whether each is set. */
export function view(relay: Relay, config: ConnectorConfig): RelayView {
    const fields = relay.kind(config.kind)?.fields ?? [];
    const secret = new Set(
        fields.filter((field) => field.type === "secret").map((field) => field.name),
    );
    const values: Record<string, string | number | boolean> = {};
    const secrets: Record<string, boolean> = {};

    for (const [name, value] of Object.entries(config.values)) {
        if (secret.has(name) || !fields.some((field) => field.name === name)) {
            secrets[name] = value !== "";
        } else {
            values[name] = value;
        }
    }

    for (const name of secret) {
        secrets[name] ??= false;
    }

    const { values: _values, by: _by, revision: _revision, ...rest } = config;

    return structuredClone({ ...rest, values, secrets, status: relay.status(config.id) });
}

export function parse(
    relay: Relay,
    body: RelayDraft,
    by: string,
    before?: ConnectorConfig,
): ConnectorConfig {
    const fail = (text: string): never => {
        throw new HttpError(400, text);
    };

    const kind = before?.kind ?? (typeof body.kind === "string" ? body.kind : "");
    const connector = relay.kind(kind) ?? fail("Choose a kind of connector that is loaded.");
    const name =
        line(body.name, LIMITS.name) ?? fail(`Give it a name, up to ${LIMITS.name} characters.`);

    if (
        relay
            .configs()
            .some(
                (each) => each.name.toLowerCase() === name.toLowerCase() && each.id !== before?.id,
            )
    ) {
        fail("Another connector has this name.");
    }

    const target = Number(body.target);

    if (!Number.isSafeInteger(target)) {
        fail("Choose a session for its messages.");
    }

    const instructions = typeof body.instructions === "string" ? body.instructions.trim() : "";

    if (instructions.length > LIMITS.instructions) {
        fail(`Instructions are ${LIMITS.instructions} characters at most.`);
    }

    const ownerIds = (Array.isArray(body.ownerIds) ? body.ownerIds : [])
        .map((id) => (typeof id === "string" ? id.trim() : ""))
        .filter((id) => id !== "");

    if (
        ownerIds.length > LIMITS.ownerIds ||
        ownerIds.some((id) => id.length > LIMITS.ownerId || /\s/.test(id))
    ) {
        fail(
            `Give up to ${LIMITS.ownerIds} owner IDs, each one word of ${LIMITS.ownerId} characters at most.`,
        );
    }

    let perHour = 0;
    let perAuthor = 0;

    try {
        perHour = count(body.perHour, LIMITS.perHour);
        perAuthor = count(body.perAuthor, LIMITS.perAuthor);
    } catch (error) {
        fail(`The limits are ${error instanceof Error ? error.message : String(error)}.`);
    }

    const given = (body.values ?? {}) as Record<string, unknown>;
    const values: Record<string, string | number | boolean> = {};

    for (const field of connector.fields) {
        const value = Object.hasOwn(given, field.name) ? given[field.name] : undefined;
        const kept = before?.values[field.name];

        if (field.type === "secret") {
            // Absent keeps it; null clears it; text replaces it.
            if (value === null) {
                continue;
            }

            if (typeof value === "string" && value !== "") {
                if (value.length > MAX_SECRET) {
                    fail(`${field.label} is ${MAX_SECRET} characters at most.`);
                }

                // `secretsOf` does not hide a value that short: Pi would see it where the service echoes it.
                if (tooShort(value, field.multiline === true)) {
                    fail(
                        `${field.label} has a value under 4 characters: one that short cannot be hidden from Pi.`,
                    );
                }

                values[field.name] = value;
            } else if (kept !== undefined) {
                values[field.name] = kept;
            }
        } else if (value === undefined || value === null || value === "") {
            continue;
        } else if (field.type === "boolean") {
            values[field.name] = value === true;
        } else if (field.type === "number") {
            const number = Number(value);

            if (
                !Number.isFinite(number) ||
                (field.min !== undefined && number < field.min) ||
                (field.max !== undefined && number > field.max)
            ) {
                fail(
                    `${field.label} is a number${field.min === undefined ? "" : ` from ${field.min}`}${field.max === undefined ? "" : ` to ${field.max}`}.`,
                );
            }

            values[field.name] = number;
        } else if (field.type === "choice") {
            if (!(field.choices ?? []).some((choice) => choice.value === value)) {
                fail(`Choose a value for ${field.label}.`);
            }

            values[field.name] = String(value);
        } else {
            const text = String(value);

            if (text.length > 8192 || (field.type === "text" && /[\r\n]/.test(text))) {
                fail(`${field.label} is too long, or more than one line.`);
            }

            values[field.name] = field.type === "text" ? text.trim() : text;
        }
    }

    for (const field of connector.fields) {
        if (field.required === true && (values[field.name] ?? field.default) === undefined) {
            fail(`${field.label} is required.`);
        }
    }

    const problem = connector.check?.(Object.freeze({ ...values }));

    if (typeof problem === "string" && problem !== "") {
        const config = { values } as ConnectorConfig;

        fail(relay.scrub({ ...config, kind } as ConnectorConfig, problem));
    }

    const now = Date.now();

    return {
        id: before?.id ?? `c${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        name,
        kind,
        enabled: body.enabled !== false,
        target,
        by,
        instructions,
        ownerIds,
        mentionOnly: body.mentionOnly === true,
        perHour,
        perAuthor,
        values,
        createdAt: before?.createdAt ?? now,
        updatedAt: now,
    };
}
