/** Declarative queries over authorized records. Neither callbacks nor SQL cross the data boundary. */
import type { RecordQuery, RecordVersion } from "../../types/pocket.d.ts";
import type { RecordQueryResultV2, RecordQueryV2 } from "./api/records-v2.ts";
import { HttpError } from "./errors.ts";
import {
    exact,
    plain,
    recordLimits,
    reference,
    rowId,
    scalar,
    validName,
} from "./record-fields.ts";
import {
    bound,
    compare,
    order,
    type Plan,
    type QueryIndex,
    type Row,
    type Value,
} from "./record-index.ts";
import { plainArray } from "./record-ops.ts";
import { digest } from "./record-rows.ts";
import type { RecordBinding } from "./record-stores.ts";

type Schema = RecordVersion["fields"];
type Filter = {
    eq?: Value;
    lower?: { value: Value; inclusive: boolean };
    upper?: { value: Value; inclusive: boolean };
    matches: (value?: Value) => boolean;
};
type Match = Row & { linked?: Row; joined?: Record<string, Row | null> };
/** The most joins of one query (`RecordQueryV2.joins`), and the longest chain of them. */
export const MAX_JOINS = 4;
export const MAX_JOIN_DEPTH = 3;
type Join = {
    alias: string;
    via: string;
    from?: string;
    left: boolean;
    binding: RecordBinding;
    conditions: Map<string, Filter>;
    order: string[];
    depth: number;
};

function check(condition: unknown): asserts condition {
    if (!condition) {
        throw new HttpError(400, "Check the record query, its fields and their types.");
    }
}

function options(input: unknown, keys: string[]) {
    check(plain(input) && Object.keys(input).every((key) => keys.includes(key)));
}

function filters(schema: Schema, where: unknown) {
    const result = new Map<string, Filter>();

    if (where === undefined) {
        return result;
    }

    check(plain(where));

    for (const [key, test] of Object.entries(where)) {
        check(Object.hasOwn(schema, key));
        const type = schema[key]!;

        if (scalar(test, type)) {
            result.set(key, { eq: test, matches: (value) => value === test });
        } else if (exact(test, ["in"])) {
            check(plainArray(test.in) && test.in.every((item) => scalar(item, type)));
            const values = new Set(test.in);

            result.set(key, { matches: (value) => value !== undefined && values.has(value) });
        } else if (exact(test, ["ne"])) {
            check(scalar(test.ne, type));
            const { ne } = test;

            result.set(key, { matches: (value) => value !== undefined && value !== ne });
        } else if (exact(test, ["exists"])) {
            check(typeof test.exists === "boolean");
            const { exists } = test;

            result.set(key, { matches: (value) => (value !== undefined) === exists });
        } else {
            check(plain(test) && Object.keys(test).length);
            options(test, ["gt", "gte", "lt", "lte"]);
            check(!("gt" in test && "gte" in test) && !("lt" in test && "lte" in test));
            check(Object.values(test).every((value) => scalar(value, type)));
            const lower =
                "gt" in test || "gte" in test
                    ? { value: (test.gt ?? test.gte) as Value, inclusive: "gte" in test }
                    : undefined;
            const upper =
                "lt" in test || "lte" in test
                    ? { value: (test.lt ?? test.lte) as Value, inclusive: "lte" in test }
                    : undefined;

            result.set(key, {
                lower,
                upper,
                matches: (value) =>
                    value !== undefined &&
                    (!lower || compare(value, lower.value) >= (lower.inclusive ? 0 : 1)) &&
                    (!upper || compare(value, upper.value) <= (upper.inclusive ? 0 : -1)),
            });
        }
    }

    return result;
}

function matches(row: Row, conditions: Map<string, Filter>) {
    for (const [key, condition] of conditions) {
        if (!condition.matches(row.fields[key])) {
            return false;
        }
    }

    return true;
}

function columns(schema: Schema, names: unknown) {
    if (names === undefined) {
        return [];
    }

    check(
        plainArray(names) &&
            new Set(names).size === names.length &&
            names.every((key): key is string => validName(key) && Object.hasOwn(schema, key)),
    );

    return [...names];
}

/** The index a query reads: an equality prefix and the following range. A covering order needs no result sort. */
function chooseIndex(schema: RecordVersion, conditions: Map<string, Filter>, orderBy: string[]) {
    const sortKeys = orderBy.filter((key) => conditions.get(key)?.eq === undefined);
    let best = {
        name: "$id",
        keys: [] as readonly string[],
        prefix: [] as Value[],
        sort: !!sortKeys.length,
        score: 0,
    };

    for (const [name, keys] of Object.entries(schema.indexes ?? {})) {
        const prefix: Value[] = [];

        for (const key of keys) {
            const value = conditions.get(key)?.eq;

            if (value === undefined) {
                break;
            }

            prefix.push(value);
        }

        const next = keys[prefix.length];
        const range = next && conditions.get(next);
        const rest = keys.filter((key) => conditions.get(key)?.eq === undefined);
        const sort =
            !!orderBy.length &&
            (rest.length !== sortKeys.length || sortKeys.some((key, i) => rest[i] !== key));
        const score =
            prefix.length * 4 +
            (range && (range.lower || range.upper) ? 2 : 0) +
            (sortKeys.length && !sort ? 1 : 0);

        if (score > best.score) {
            best = { name, keys, prefix, sort, score };
        }
    }

    return best;
}

function windowFor(
    index: QueryIndex,
    chosen: ReturnType<typeof chooseIndex>,
    conditions: Map<string, Filter>,
    id: string | undefined,
    plan: Plan,
) {
    if (id) {
        const row = index.get(id, plan);

        return { rows: row ? [row] : [], start: 0, end: row ? 1 : 0, sort: false };
    }

    const { name, keys, prefix, sort } = chosen;
    const rows = index.ordered(name, keys);
    const range = keys.length > prefix.length ? conditions.get(keys[prefix.length]!) : undefined;
    const { lower, upper } = range ?? {};

    plan.index = name;
    const start = lower
        ? bound(rows, keys, [...prefix, lower.value], !lower.inclusive, plan)
        : prefix.length
          ? bound(rows, keys, prefix, false, plan)
          : 0;
    const end = upper
        ? bound(rows, keys, [...prefix, upper.value], upper.inclusive, plan)
        : prefix.length
          ? bound(rows, keys, prefix, true, plan)
          : rows.length;

    return { rows, start, end, sort };
}

/** Absence (a left join's `null`) sorts first, as an absent field does. */
function orderJoined(a: Row | null | undefined, b: Row | null | undefined, by: readonly string[]) {
    return a === b ? 0 : !a ? -1 : !b ? 1 : order(a, b, by);
}

/** Check the joins of a v2 query against the root and each other, in an order where each comes after its `from`. */
function planJoins(binding: RecordBinding, input: RecordQueryV2): Map<string, Join> {
    const plans = new Map<string, Join>();
    const joins = input.joins;

    check(plain(joins) && input.join === undefined);
    const aliases = Object.keys(joins);

    check(aliases.length >= 1 && aliases.length <= MAX_JOINS);

    const resolve = (alias: string, trail: ReadonlySet<string>) => {
        if (plans.has(alias)) {
            return;
        }

        check(validName(alias) && alias.length <= 64 && !trail.has(alias));
        const spec: unknown = joins[alias];

        options(spec, ["via", "from", "kind", "where", "orderBy"]);
        const { via, from, kind } = spec as Record<string, unknown>;

        check(kind === undefined || kind === "inner" || kind === "left");
        let source = binding;
        let depth = 1;

        if (from !== undefined) {
            check(typeof from === "string" && Object.hasOwn(joins, from));
            resolve(from, new Set([...trail, alias]));
            const parent = plans.get(from)!;

            source = parent.binding;
            depth = parent.depth + 1;
        }

        check(depth <= MAX_JOIN_DEPTH);
        const fields = source.reader.versions.at(-1)!.fields;

        check(validName(via) && Object.hasOwn(fields, via));
        const name = reference(fields[via]!);
        const target = source.targets?.find((item) => item.reader.name === name);

        check(target);
        const linked = target.reader.versions.at(-1)!.fields;
        const { where, orderBy } = spec as Record<string, unknown>;

        plans.set(alias, {
            alias,
            via,
            ...(from === undefined ? {} : { from: from as string }),
            left: kind === "left",
            binding: target,
            conditions: filters(linked, where),
            order: columns(linked, orderBy),
            depth,
        });
    };

    for (const alias of aliases) {
        resolve(alias, new Set());
    }

    return plans;
}

function measures(schema: Schema, aggregate: RecordQuery["aggregate"]) {
    check(aggregate === undefined || (plain(aggregate) && Object.keys(aggregate).length <= 16));
    const definitions = Object.entries(aggregate ?? {}).map(([alias, measure]) => {
        check(
            validName(alias) &&
                alias.length <= 64 &&
                exact(measure, ["op", "field"]) &&
                ["sum", "avg", "min", "max"].includes(measure.op) &&
                validName(measure.field),
        );
        const field = schema[measure.field];

        check(
            field === "number" ||
                (typeof field === "object" && "type" in field && field.type === "number"),
        );

        return { alias, ...measure };
    });

    return (rows: Row[]) =>
        Object.fromEntries(
            definitions.map(({ alias, op, field }) => {
                let result = 0;
                let count = 0;

                for (const row of rows) {
                    const value = row.fields[field];

                    if (typeof value === "number") {
                        result =
                            op === "max"
                                ? count
                                    ? Math.max(result, value)
                                    : value
                                : op === "min"
                                  ? count
                                      ? Math.min(result, value)
                                      : value
                                  : result + value;
                        count++;
                    }
                }

                if (!Number.isFinite(result)) {
                    throw new HttpError(409, "The record aggregate exceeds the numeric range.");
                }

                return [
                    alias,
                    !count && op !== "sum" ? null : op === "avg" ? result / count : result,
                ];
            }),
        );
}

/**
 * Validate and detach before any asynchronous authorization or I/O. With `recordsV2`, a query can also name up to 4
 * joins (`joins`), chained up to 3 deep; `bindings` then lists each distinct collection they read, to open once.
 */
export function prepareQuery(binding: RecordBinding, input: RecordQueryV2 = {}) {
    options(input, [
        "id",
        "where",
        "orderBy",
        "direction",
        "join",
        "count",
        "groupBy",
        "aggregate",
        "limit",
        "after",
        ...(recordLimits().v2 ? ["joins"] : []),
    ]);
    const schema = binding.reader.versions.at(-1)!;
    const { id, direction = "asc", count, groupBy, limit = 100, after } = input;

    check((id === undefined || rowId(id)) && (direction === "asc" || direction === "desc"));
    check(count === undefined || typeof count === "boolean");
    check(groupBy === undefined || (validName(groupBy) && Object.hasOwn(schema.fields, groupBy)));
    check(Number.isInteger(limit) && limit >= 1 && limit <= 1000);
    check(
        after === undefined || (typeof after === "string" && /^\d{1,6}:[a-f0-9]{64}$/.test(after)),
    );
    let target: RecordBinding | undefined;
    let linked: Schema = {};

    if (input.join !== undefined) {
        options(input.join, ["via", "where", "orderBy"]);
        const via = input.join.via;

        check(validName(via) && Object.hasOwn(schema.fields, via));
        const name = reference(schema.fields[via]!);

        target = binding.targets?.find((item) => item.reader.name === name);
        check(target);
        linked = target.reader.versions.at(-1)!.fields;
    }

    const joins = input.joins === undefined ? new Map<string, Join>() : planJoins(binding, input);
    const ownOrder = columns(schema.fields, input.orderBy);
    const partnerOrder = columns(linked, input.join?.orderBy);
    const conditions = filters(schema.fields, input.where);
    const partnerConditions = filters(linked, input.join?.where);
    const summarize = measures(schema.fields, input.aggregate);
    const via = input.join?.via;
    const aggregate = input.aggregate !== undefined;
    const fingerprint = digest({ ...input, after: undefined });
    const sign = direction === "desc" ? -1 : 1;
    const chosen = chooseIndex(schema, conditions, ownOrder);
    const joinOrder = [...joins.values()].filter((join) => join.order.length);

    /**
     * Run on opened indexes. `others` holds the index of each collection a join reads (`bindings`). A v2 index can
     * present a row with what its audience may see of it; a legacy index's rows already are.
     */
    function execute(
        index: QueryIndex,
        partner?: QueryIndex,
        others?: ReadonlyMap<RecordBinding, QueryIndex>,
    ): RecordQueryResultV2 {
        const revision = index.page.revision;
        const linkedRevision = partner?.page.revision;
        const linkedRevisions = joins.size
            ? Object.fromEntries(
                  [...joins.values()].map(({ alias, binding: set }) => [
                      alias,
                      others!.get(set)!.page.revision,
                  ]),
              )
            : undefined;
        const cursor = (position: number) =>
            `${position}:${digest([revision, linkedRevision ?? linkedRevisions, fingerprint, position])}`;
        const own = (row: Row) => index.present?.(row) ?? row;
        const offset = after ? Number.parseInt(after, 10) : 0;

        if (after && cursor(offset) !== after) {
            throw new HttpError(409, "The query or visible records changed. Start a new page.");
        }

        const plan: Plan = { index: "$id", probes: 0, examined: 0, sorted: 0 };
        const result: RecordQueryResultV2 = {
            revision,
            ...(partner ? { linkedRevision } : {}),
            ...(linkedRevisions ? { linkedRevisions } : {}),
            rows: [],
            plan,
        };
        const window = windowFor(index, chosen, conditions, id, plan);
        const sort = window.sort || !!partnerOrder.length || joinOrder.length > 0;
        const stream = !sort && !groupBy && !aggregate && !count;
        const selected: Match[] = [];

        // A streaming cursor is a position in the index window, not an offset into filtered rows.
        for (let at = stream ? offset : 0; at < window.end - window.start; at++) {
            const row = window.rows[sign === 1 ? window.start + at : window.end - at - 1]!;

            plan.examined++;

            if (!matches(row, conditions)) {
                continue;
            }

            let match: Match = row;

            if (partner && via) {
                const key = row.fields[via];
                const linked = typeof key === "string" && partner.get(key, plan);

                if (!linked || !matches(linked, partnerConditions)) {
                    continue;
                }

                match = { ...own(row), linked: partner.present?.(linked) ?? linked };
            } else if (joins.size) {
                const joined: Record<string, Row | null> = {};
                let kept = true;

                for (const join of joins.values()) {
                    const from = join.from === undefined ? row : joined[join.from];
                    const key = from?.fields[join.via];
                    const target = others!.get(join.binding)!;
                    const found = typeof key === "string" ? target.get(key, plan) : undefined;

                    if (found && matches(found, join.conditions)) {
                        joined[join.alias] = found;
                    } else if (join.left) {
                        // A hidden target and a missing one look the same: no existence oracle.
                        joined[join.alias] = null;
                    } else {
                        kept = false;
                        break;
                    }
                }

                if (!kept) {
                    continue;
                }

                for (const join of joins.values()) {
                    const found = joined[join.alias];
                    const target = others!.get(join.binding)!;

                    joined[join.alias] = found ? (target.present?.(found) ?? found) : null;
                }

                match = { ...own(row), joined };
            } else if (index.present) {
                match = own(row);
            }

            if (stream && selected.length === limit) {
                result.next = cursor(at);
                break;
            }

            selected.push(match);
        }

        if (sort) {
            plan.sorted = selected.length;
            selected.sort((a, b) => {
                let difference = partnerOrder.length
                    ? order(a.linked!, b.linked!, partnerOrder)
                    : 0;

                for (const join of joinOrder) {
                    difference ||= orderJoined(
                        a.joined?.[join.alias],
                        b.joined?.[join.alias],
                        join.order,
                    );
                }

                return sign * (difference || order(a, b, ownOrder) || compare(a.id, b.id));
            });
        }

        if (count || aggregate || groupBy) {
            result.count = selected.length;
        }

        if (aggregate) {
            result.aggregate = summarize(selected);
        }

        if (groupBy) {
            const groups = new Map<Value | null, Match[]>();

            for (const row of selected) {
                const key = row.fields[groupBy] ?? null;
                const group = groups.get(key) ?? [];

                group.push(row);
                groups.set(key, group);
            }

            result.groups = [...groups].slice(offset, offset + limit).map(([key, rows]) => ({
                key,
                count: rows.length,
                aggregate: summarize(rows),
                ...(groupBy === via ? { linked: rows[0]!.linked } : {}),
            }));

            if (groups.size > offset + limit) {
                result.next = cursor(offset + limit);
            }
        } else if (stream) {
            result.rows = selected;
        } else {
            result.rows = selected.slice(offset, offset + limit);

            if (selected.length > offset + limit) {
                result.next = cursor(offset + limit);
            }
        }

        return structuredClone(result);
    }

    return {
        target,
        /** Each distinct collection the joins read, to open once. */
        bindings: [...new Set([...joins.values()].map((join) => join.binding))],
        /** The index the root reads: a v2 index sorts it ahead (`ensure`), in slices. */
        index: id === undefined ? { name: chosen.name, keys: chosen.keys } : undefined,
        execute,
    };
}
