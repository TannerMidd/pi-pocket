/** The versions are copied once. Operations and projections never execute migration code. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { RecordVersion } from "../types/pocket.d.ts";
import { HttpError } from "../src/server/errors.ts";
import { SIZE } from "../src/server/record-fields.ts";
import { checkOps, migrationDefaults, replaceFields } from "../src/server/record-ops.ts";
import { advance, checkFields, compatible, history, project } from "../src/server/record-schema.ts";

function throwsHttp(fn: () => unknown, status = 409) {
    assert.throws(fn, (error) => error instanceof HttpError && error.status === status);
}

const alpha = { version: 1, fields: { a: "string" } } as const;
const rename = {
    version: 2,
    fields: { b: "string" },
    ops: [{ rename: "a", to: "b" }],
    earlier: "project",
} as const;

test("declarations are closed data; reject accessors without running them, including on an array", () => {
    const getter = { enumerable: true, get: () => assert.fail("executed a migration getter") };
    const exotic = Object.assign([...rename.ops], { extra: true });

    for (const ops of [
        [],
        [...Array(33)].fill(rename.ops[0]),
        [{ rename: "a", to: "b", extra: true }],
        [{ rename: "a", to: "constructor" }],
        [{ rename: "a", to: "__proto__" }],
        exotic,
        [Object.defineProperty({ to: "b" }, "rename", getter)],
        Object.defineProperty([], 0, getter),
        [
            { rename: "a", to: "b" },
            { rename: "b", to: "a" },
        ],
        [() => assert.fail()],
    ]) {
        throwsHttp(() => history("items", [alpha, { ...rename, ops }]));
    }

    throwsHttp(() => history("items", Object.defineProperty([alpha], 1, getter)));
    throwsHttp(() => history("items", [{ ...alpha, ops: [] }]));
    throwsHttp(() => history("items", [alpha, { ...rename, migrate: {} }]));
    assert.throws(
        () => history("items", [alpha, rename], { module: "old", kind: "x.old.items" }),
        /web.adoptRecords: use only additive/,
    );
});

test("canonical operations detach arrays and bind the exact plan to the ledger", () => {
    const fields = { left: "string", right: "string" };
    const split = { split: "a", to: ["left", "right"], separator: ":", fallback: "" };
    const load = (op: unknown) =>
        history("pairs", [alpha, { version: 2, fields, ops: [op], earlier: "refuse" }]);
    const stored = load(split);

    split.to.push("mutated");
    const op = { to: ["left", "right"], separator: ":", split: "a" };
    const same = load(op);

    assert.equal(compatible(same, stored), same);
    throwsHttp(() => compatible(load({ ...op, separator: "," }), stored));
});

test("optional additions omit defaults; required references and wrong or unbounded defaults are unsafe", () => {
    const first = { a: "string" } as const;
    const note = { type: "string", optional: true } as const;
    const status = { enum: ["open", "done"] };
    const additions = { ...first, note, status, parent: { ref: "projects", optional: true } };
    const full = history("items", [
        alpha,
        {
            version: 2,
            fields: additions,
            ops: [{ add: "status", default: "open" }, { add: "note" }, { add: "parent" }],
            earlier: "project",
        },
    ]);

    assert.deepEqual(advance({ a: "ship" }, 1, full), { a: "ship", status: "open" });

    for (const [field, value] of [
        [note, ""],
        [status, "other"],
        [{ ref: "projects" }, "00000000-0000-4000-8000-000000000000"],
        ["number", -0],
        ["number", Infinity],
        ["string", "x".repeat(SIZE + 1)],
    ] as const) {
        throwsHttp(() =>
            checkOps([{ add: "b", default: value }], first, { ...first, b: field }, "project"),
        );
    }

    throwsHttp(() => checkOps([{ add: "b" }], first, { ...first, b: "number" }, "project"));
});

test("project preserves renamed optional fields, omitted keys and newer fields even when names are reused", () => {
    const optional = { type: "string", optional: true } as const;
    const steps: RecordVersion[] = [
        { version: 1, fields: { title: "string", note: optional } },
        {
            version: 2,
            fields: { title: "string", note: optional, tag: "string" },
            migrate: { tag: "general" },
            earlier: "project",
        },
        {
            version: 3,
            fields: { heading: "string", memo: optional, category: "string" },
            ops: [
                { rename: "title", to: "heading" },
                { rename: "note", to: "memo" },
                { rename: "tag", to: "category" },
            ],
            earlier: "project",
        },
        {
            version: 4,
            fields: { label: "string", memo: optional, category: "string", title: "string" },
            ops: [
                { rename: "heading", to: "label" },
                { add: "title", default: "new" },
            ],
            earlier: "project",
        },
    ];
    const r1 = history("notes", steps.slice(0, 1));
    const r2 = history("notes", steps.slice(0, 2));
    const full = history("notes", steps);

    assert.equal(compatible(r1, full), full);
    const added = advance({ title: "A" }, 1, full);

    assert.deepEqual(added, { label: "A", category: "general", title: "new" });
    assert.deepEqual(project(added, r1, full), { title: "A" });
    const stored = { ...added, title: "unrelated", category: "work", memo: "old" };

    assert.deepEqual(project(stored, r2, full), { title: "A", note: "old", tag: "work" });
    assert.deepEqual(replaceFields(stored, { title: "B" }, r1, full), {
        label: "B",
        category: "work",
        title: "unrelated",
    });
    assert.deepEqual(replaceFields(added, { title: "C", tag: "home", note: "next" }, r2, full), {
        label: "C",
        title: "new",
        category: "home",
        memo: "next",
    });
    throwsHttp(() => replaceFields(stored, { note: "required omitted" }, r1, full), 400);
});

test("rename validates exact RecordField equality and supports lossless swaps under project", () => {
    // Rejects changing optionality, enum choices, or ref target on rename.
    throwsHttp(
        () =>
            checkOps(
                [{ rename: "a", to: "b" }],
                { a: { type: "string", optional: true } },
                { b: "string" },
                "project",
            ),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ rename: "a", to: "b" }],
                { a: { enum: ["x", "y"] } },
                { b: { enum: ["x", "y", "z"] } },
                "project",
            ),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ rename: "a", to: "b" }],
                { a: { ref: "one", optional: true } },
                { b: { ref: "two", optional: true } },
                "project",
            ),
        409,
    );

    // Swap two fields via transient name: lossless forward, project and replace.
    const v1 = history("pairs", [{ version: 1, fields: { left: "string", right: "string" } }]);
    const v2 = history("pairs", [
        { version: 1, fields: { left: "string", right: "string" } },
        {
            version: 2,
            fields: { left: "string", right: "string" },
            ops: [
                { rename: "left", to: "tmp" },
                { rename: "right", to: "left" },
                { rename: "tmp", to: "right" },
            ],
            earlier: "project",
        },
    ]);

    const swapped = advance({ left: "L", right: "R" }, 1, v2);

    assert.deepEqual(swapped, { left: "R", right: "L" });
    assert.deepEqual(project(swapped, v1, v2), { left: "L", right: "R" });
    assert.deepEqual(replaceFields(swapped, { left: "L2", right: "R" }, v1, v2), {
        left: "R",
        right: "L2",
    });
});

test("lossy ops refuse earlier: project and allow earlier: refuse", () => {
    throwsHttp(
        () => checkOps([{ drop: "b" }], { a: "string", b: "string" }, { a: "string" }, "project"),
        409,
    );
    throwsHttp(
        () => checkOps([{ convert: "n" }], { n: "number" }, { n: "string" }, "project"),
        409,
    );
    throwsHttp(
        () => checkOps([{ convert: "b" }], { b: "boolean" }, { b: "string" }, "project"),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ split: "full", to: ["first", "last"], separator: " " }],
                { full: "string" },
                { first: "string", last: "string" },
                "project",
            ),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ join: ["first", "last"], to: "full", separator: " " }],
                { first: "string", last: "string" },
                { full: "string" },
                "project",
            ),
        409,
    );

    const v1 = history("logs", [{ version: 1, fields: { a: "string", b: "string" } }]);
    const v2 = history("logs", [
        { version: 1, fields: { a: "string", b: "string" } },
        { version: 2, fields: { a: "string" }, ops: [{ drop: "b" }], earlier: "refuse" },
    ]);

    throwsHttp(() => compatible(v1, v2), 409);
    throwsHttp(() => project({ a: "hi" }, v1, v2), 409);
    throwsHttp(() => replaceFields({ a: "hi" }, { a: "x", b: "y" }, v1, v2), 409);
});

test("drop handles optional omissions and reset-by-drop-then-add", () => {
    const full = history("items", [
        {
            version: 1,
            fields: {
                title: "string",
                legacy: { type: "string", optional: true },
                code: "number",
            },
        },
        {
            version: 2,
            fields: { title: "string", code: "string" },
            ops: [{ drop: "legacy" }, { drop: "code" }, { add: "code", default: "RESET" }],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(advance({ title: "A", code: 42 }, 1, full), { code: "RESET", title: "A" });
    assert.deepEqual(advance({ title: "B", legacy: "old", code: 7 }, 1, full), {
        code: "RESET",
        title: "B",
    });

    // Cannot drop all fields.
    throwsHttp(() => checkOps([{ drop: "a" }], { a: "string" }, {}, "refuse"), 409);
});

test("convert infers target type, covers all 6 required scalar pairs and refuses non-scalars", () => {
    const full = history("metrics", [
        {
            version: 1,
            fields: {
                numToStr: "number",
                boolToStr: "boolean",
                boolToNum: "boolean",
                numToBool: "number",
                strToNum: "string",
                strToBool: "string",
                rawPort: "string",
            },
        },
        {
            version: 2,
            fields: {
                numToStr: "string",
                boolToStr: "string",
                boolToNum: "number",
                numToBool: "boolean",
                strToNum: "number",
                strToBool: "boolean",
                port: "number",
            },
            ops: [
                { convert: "numToStr" },
                { convert: "boolToStr" },
                { convert: "boolToNum" },
                { convert: "numToBool" },
                { convert: "strToNum", fallback: -1 },
                { convert: "strToBool", fallback: false },
                { rename: "rawPort", to: "port" },
                { convert: "port", fallback: 80 },
            ],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(
        advance(
            {
                numToStr: 42.5,
                boolToStr: true,
                boolToNum: true,
                numToBool: 3,
                strToNum: " -12.5 ",
                strToBool: " YES ",
                rawPort: "8080",
            },
            1,
            full,
        ),
        {
            boolToNum: 1,
            boolToStr: "true",
            numToBool: true,
            numToStr: "42.5",
            port: 8080,
            strToBool: true,
            strToNum: -12.5,
        },
    );

    // Fallbacks and edge numeric/boolean strings (-0, underflow to -0, overflow, hex, empty).
    const edgeCases: [string, number, string, boolean][] = [
        ["-0", 0, "false", false],
        ["-1e-400", 0, "0", false],
        ["1e400", -1, "No", false],
        ["", -1, "1", true],
        ["   ", -1, "TRUE", true],
        ["0x10", -1, "maybe", false],
        ["NaN", -1, "", false],
        ["Infinity", -1, "2", false],
        ["12px", -1, "yes", true],
    ];

    for (const [numStr, expectedNum, boolStr, expectedBool] of edgeCases) {
        const result = advance(
            {
                numToStr: 0,
                boolToStr: false,
                boolToNum: false,
                numToBool: 0,
                strToNum: numStr,
                strToBool: boolStr,
                rawPort: "bad",
            },
            1,
            full,
        );

        assert.equal(Object.is(result.strToNum, expectedNum), true, `strToNum(${numStr})`);
        assert.equal(result.strToBool, expectedBool, `strToBool(${boolStr})`);
        assert.equal(result.numToBool, false);
        assert.equal(result.boolToNum, 0);
        assert.equal(result.port, 80);
    }

    // Total conversions forbid fallback; fallible conversions require typed fallback.
    throwsHttp(
        () =>
            checkOps([{ convert: "n", fallback: "0" }], { n: "number" }, { n: "string" }, "refuse"),
        409,
    );
    throwsHttp(() => checkOps([{ convert: "s" }], { s: "string" }, { s: "number" }, "refuse"), 409);
    throwsHttp(
        () =>
            checkOps([{ convert: "s", fallback: "0" }], { s: "string" }, { s: "number" }, "refuse"),
        409,
    );
    throwsHttp(
        () =>
            checkOps([{ convert: "s", fallback: -0 }], { s: "string" }, { s: "number" }, "refuse"),
        409,
    );

    // Optional, enum and ref fields are refused by convert.
    throwsHttp(
        () =>
            checkOps(
                [{ convert: "s", fallback: 0 }],
                { s: { type: "string", optional: true } },
                { s: "number" },
                "refuse",
            ),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ convert: "s", fallback: 0 }],
                { s: { enum: ["1", "2"] } },
                { s: "number" },
                "refuse",
            ),
        409,
    );
    throwsHttp(
        () =>
            checkOps(
                [{ convert: "s", fallback: 0 }],
                { s: "string" },
                { s: { type: "number", optional: true } },
                "refuse",
            ),
        409,
    );
    // Convert before rename is refused (rename first so target type infers from final name).
    throwsHttp(
        () =>
            checkOps(
                [
                    { convert: "a", fallback: 0 },
                    { rename: "a", to: "b" },
                ],
                { a: "string" },
                { b: "number" },
                "refuse",
            ),
        409,
    );
});

test("split and join use required scalars, remainders, fallbacks and SIZE bounds", () => {
    const splitHistory = history("people", [
        { version: 1, fields: { fullName: "string", dims: "string" } },
        {
            version: 2,
            fields: { first: "string", last: "string", width: "number", height: "number" },
            ops: [
                { split: "fullName", to: ["first", "last"], separator: " ", fallback: "N/A" },
                { split: "dims", to: ["width", "height"], separator: "x" },
                { convert: "width", fallback: 0 },
                { convert: "height", fallback: 0 },
            ],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(
        advance({ fullName: "Ada Byron Lovelace", dims: "640x480" }, 1, splitHistory),
        {
            first: "Ada",
            height: 480,
            last: "Byron Lovelace",
            width: 640,
        },
    );
    assert.deepEqual(advance({ fullName: "Ada", dims: "100" }, 1, splitHistory), {
        first: "Ada",
        height: 0,
        last: "N/A",
        width: 100,
    });
    // Trailing separator produces empty string, not fallback.
    assert.deepEqual(advance({ fullName: "Ada ", dims: "10x20" }, 1, splitHistory), {
        first: "Ada",
        height: 20,
        last: "",
        width: 10,
    });

    const joinHistory = history("codes", [
        { version: 1, fields: { prefix: "string", idNum: "number", active: "boolean" } },
        {
            version: 2,
            fields: { prefix: "string" },
            ops: [{ join: ["prefix", "idNum", "active"], to: "prefix", separator: "-" }],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(advance({ prefix: "ORD", idNum: 42, active: true }, 1, joinHistory), {
        prefix: "ORD-42-true",
    });

    const join = (separator: string) =>
        history("strings", [
            { version: 1, fields: { a: "string", b: "string" } },
            {
                version: 2,
                fields: { ab: "string" },
                ops: [{ join: ["a", "b"], to: "ab", separator }],
                earlier: "refuse",
            },
        ]);
    const joined = join("");

    assert.deepEqual(advance({ a: "foo", b: "bar" }, 1, joined), { ab: "foobar" });
    throwsHttp(() => advance({ a: "x".repeat(3000), b: "y".repeat(3000) }, 1, joined));
    throwsHttp(() => join("-".repeat(65)));
    const split = (separator: string) =>
        checkOps(
            [{ split: "a", to: ["a", "b"], separator }],
            alpha.fields,
            { a: "string", b: "string" },
            "refuse",
        );

    throwsHttp(() => split(""));
    assert.deepEqual(split(","), [{ split: "a", to: ["a", "b"], separator: "," }]);
});

test("migrationDefaults tracks uncharged defaults across rename, convert, split, join and drop", () => {
    const bigDefault = "d".repeat(2000);
    const full = history("sized", [
        { version: 1, fields: { body: "string" } },
        {
            version: 2,
            fields: {
                body: "string",
                extra: "string",
                count: "string",
                pair: "string",
                gone: "string",
                opt: { type: "string", optional: true },
            },
            ops: [
                { add: "extra", default: bigDefault },
                { add: "count", default: "12" },
                { add: "pair", default: "left:right" },
                { add: "gone", default: "temp" },
                { add: "opt" },
            ],
            earlier: "project",
        },
        {
            version: 3,
            fields: {
                body: "string",
                renamedExtra: "string",
                count: "number",
                first: "string",
                second: "string",
            },
            ops: [
                { rename: "extra", to: "renamedExtra" },
                { convert: "count", fallback: 0 },
                { split: "pair", to: ["first", "second"], separator: ":" },
                { drop: "gone" },
                { drop: "opt" },
            ],
            earlier: "refuse",
        },
        {
            version: 4,
            fields: {
                body: "string",
                renamedExtra: "string",
                summary: "string",
            },
            ops: [{ join: ["first", "second", "count"], to: "summary", separator: "/" }],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(migrationDefaults(full.versions), {
        renamedExtra: bigDefault,
        summary: "left/right/12",
    });

    // Near-SIZE v1 row still passes checkFields at v4 because migrated defaults remain uncharged.
    const nearLimit = "b".repeat(SIZE - 20);
    const migrated = advance({ body: nearLimit }, 1, full);

    assert.deepEqual(checkFields(migrated, full.versions, true), migrated);

    // Editing a defaulted field to a non-default value charges it and rejects > SIZE.
    throwsHttp(
        () => checkFields({ ...migrated, renamedExtra: "e".repeat(2000) }, full.versions, false),
        400,
    );

    // Joining a user field with a defaulted field does not mark the output as an uncharged default.
    const mixedJoin = history("mixed", [
        { version: 1, fields: { user: "string" } },
        {
            version: 2,
            fields: { user: "string", suffix: "string" },
            ops: [{ add: "suffix", default: "!" }],
            earlier: "project",
        },
        {
            version: 3,
            fields: { combined: "string" },
            ops: [{ join: ["user", "suffix"], to: "combined", separator: "" }],
            earlier: "refuse",
        },
    ]);

    assert.deepEqual(migrationDefaults(mixedJoin.versions), {});
});
