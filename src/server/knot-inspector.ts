/**
 * The host's knot inspector (design §2.2, contract 1): the fallback of `pocket.knot.view`, which the host draws for any
 * knot. To each caller who can read the knot: its envelope, summary and links. Roles and grant details only to a caller
 * with the manage role (admin). Only the actions that their type marks `inspector: true`, whose input is a form of
 * scalar fields (text, number, true or false, a choice from an `enum`), and that the caller's role allows. An action
 * with `danger` runs only after the host's confirmation with that text: the route refuses it until the request carries
 * the same text back.
 */
import type { KnotActionSpec, KnotEnvelope, KnotLinkView } from "./api/knots.ts";
import { HttpError } from "./errors.ts";
import type { KnotService, Principal } from "./knot-mesh.ts";
import { atLeast } from "./knot-roles.ts";
import { grantedCapabilities } from "./knot-types.ts";

/** 1 field of an action's form. */
export type InspectorField = {
    readonly name: string;
    readonly label: string;
    readonly type: "text" | "number" | "boolean" | "choice";
    readonly required: boolean;
    readonly integer?: true;
    readonly choices?: readonly (string | number | boolean)[];
};

export type InspectorAction = {
    readonly name: string;
    readonly label: string;
    readonly fields: readonly InspectorField[];
    /** The confirmation text the host shows before it runs. */
    readonly danger?: string;
};

export type KnotInspection = {
    readonly knot: KnotEnvelope;
    readonly links: readonly KnotLinkView[];
    readonly actions: readonly InspectorAction[];
    /** Only for a caller with the manage role. */
    readonly sharing?: {
        readonly ownerId: string;
        readonly grants: readonly { userId: string; name: string; role: string }[];
        readonly groupGrants: readonly { groupId: string; name: string; role: string }[];
    };
};

const MAX_FIELDS = 16;

const plain = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);

const scalar = (value: unknown): value is string | number | boolean =>
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value));

/**
 * The form of an action's `inputSchema`, when every field is a scalar: an object schema of `string`, `number`,
 * `integer` or `boolean` properties, or of an `enum` of scalars. Undefined when it needs more: the action is not in the
 * inspector then. No schema is a form with no field.
 */
export function scalarForm(schema: unknown): InspectorField[] | undefined {
    if (schema === undefined) {
        return [];
    }

    if (!plain(schema) || (schema.type !== undefined && schema.type !== "object")) {
        return undefined;
    }

    const properties = schema.properties ?? {};
    const required = Array.isArray(schema.required) ? schema.required : [];

    if (!plain(properties) || Object.keys(properties).length > MAX_FIELDS) {
        return undefined;
    }

    const fields: InspectorField[] = [];

    for (const [name, property] of Object.entries(properties)) {
        if (!plain(property)) {
            return undefined;
        }

        const label =
            typeof property.title === "string" && property.title.trim() !== ""
                ? property.title.slice(0, 80)
                : name;
        const base = { name, label, required: required.includes(name) };

        if (property.enum !== undefined) {
            if (
                !Array.isArray(property.enum) ||
                property.enum.length === 0 ||
                property.enum.length > 64 ||
                !property.enum.every(scalar)
            ) {
                return undefined;
            }

            fields.push({ ...base, type: "choice", choices: [...property.enum] });
        } else if (property.type === "string") {
            fields.push({ ...base, type: "text" });
        } else if (property.type === "number" || property.type === "integer") {
            fields.push({
                ...base,
                type: "number",
                ...(property.type === "integer" ? { integer: true as const } : {}),
            });
        } else if (property.type === "boolean") {
            fields.push({ ...base, type: "boolean" });
        } else {
            return undefined;
        }
    }

    return fields;
}

/** The input of a form, checked field by field: only its fields, each of its type. */
export function formInput(
    fields: readonly InspectorField[],
    input: unknown,
): Record<string, string | number | boolean> {
    const given = input === undefined || input === null ? {} : input;

    if (!plain(given)) {
        throw new HttpError(400, "The input is an object of the form's fields.");
    }

    const out: Record<string, string | number | boolean> = {};

    for (const key of Object.keys(given)) {
        if (!fields.some((field) => field.name === key)) {
            throw new HttpError(400, `The form has no field ${key}.`);
        }
    }

    for (const field of fields) {
        const value = given[field.name];

        if (value === undefined || value === "") {
            if (field.required) {
                throw new HttpError(400, `Fill in ${field.label}.`);
            }

            continue;
        }

        const fits =
            field.type === "text"
                ? typeof value === "string" && value.length <= 10_000
                : field.type === "number"
                  ? typeof value === "number" &&
                    Number.isFinite(value) &&
                    (field.integer !== true || Number.isSafeInteger(value))
                  : field.type === "boolean"
                    ? typeof value === "boolean"
                    : field.choices!.includes(value as string);

        if (!fits) {
            throw new HttpError(400, `Check ${field.label}.`);
        }

        out[field.name] = value as string | number | boolean;
    }

    return out;
}

/** The inspector's actions of a knot for a caller: marked for it, with a scalar form, and allowed by the role. */
function inspectorActions(
    service: KnotService,
    principal: Principal,
    knot: KnotEnvelope,
): { action: InspectorAction; spec: KnotActionSpec }[] {
    const entry = service.types.live(knot.type);

    if (entry === undefined) {
        return [];
    }

    const granted = grantedCapabilities(
        entry.spec,
        knot.access.role,
        principal.kind === "person" ? "people" : "agents",
    );

    return Object.entries(entry.spec.actions).flatMap(([name, spec]) => {
        const fields = spec.inspector === true ? scalarForm(spec.inputSchema) : undefined;

        if (fields === undefined || !granted.has(spec.capability)) {
            return [];
        }

        return [
            {
                spec,
                action: {
                    name,
                    label: entry.spec.capabilities[spec.capability]?.label ?? name,
                    fields,
                    ...(spec.danger === undefined ? {} : { danger: spec.danger }),
                },
            },
        ];
    });
}

/** What the inspector shows the caller. A knot the caller cannot read answers 404. */
export async function inspectKnot(
    service: KnotService,
    principal: Principal,
    id: string,
    names: { person(id: string): string | undefined },
    through?: unknown,
): Promise<KnotInspection> {
    const { row, envelope } = await service.open(principal, id, through);
    const links = await service.links(principal, id);
    const actions = inspectorActions(service, principal, envelope).map(({ action }) => action);

    if (!atLeast(envelope.access.role, "admin") || service.widgets.owns(id)) {
        return { knot: envelope, links, actions };
    }

    const { tree } = await service.graph();

    return {
        knot: envelope,
        links,
        actions,
        sharing: {
            ownerId: row.ownerId,
            grants: Object.entries(row.grants).map(([userId, role]) => ({
                userId,
                name: names.person(userId) ?? userId,
                role,
            })),
            groupGrants: Object.entries(row.groupGrants).map(([groupId, role]) => ({
                groupId,
                name: tree.groups[groupId]?.name ?? groupId,
                role,
            })),
        },
    };
}

/**
 * Runs an action from the inspector: only an inspector action of the caller's role, with its form's input. An action
 * with `danger` answers 409 with the text to confirm until `confirm` is that text.
 */
export async function inspectorInvoke(
    service: KnotService,
    principal: Principal,
    id: string,
    action: string,
    body: {
        readonly input?: unknown;
        readonly confirm?: unknown;
        readonly throughPlaceId?: unknown;
    },
): Promise<unknown> {
    const { envelope } = await service.open(principal, id, body.throughPlaceId);
    const found = inspectorActions(service, principal, envelope).find(
        (each) => each.action.name === action,
    );

    if (found === undefined) {
        throw new HttpError(404, "No such action in the inspector.");
    }

    const input = formInput(found.action.fields, body.input);

    if (found.action.danger !== undefined && body.confirm !== found.action.danger) {
        throw Object.assign(new HttpError(409, found.action.danger), {
            code: "confirm",
            danger: found.action.danger,
        });
    }

    return service.invoke(principal, id, action, input, body.throughPlaceId);
}
