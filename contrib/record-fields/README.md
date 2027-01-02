# Record fields

Add typed fields to records that your drop-in already stores, and keep the way back open. The new fields go in a second document, joined by record id. The version before still runs on the old document, also after it built all its records again.

This is an optional helper for new independent drop-ins. Pi Durable already gives the join, the atomic commit and the refusal of a newer document version. The helper adds what it does not: a check of the shape before each use, and a second document with the same scope, history and fork.

## Use it

Copy `record-fields.ts` into your module's folder: `readings.ts` imports `./readings/record-fields.ts`. It needs no install.

```ts
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import { FieldsError, recordFields } from "./readings/record-fields.ts";

// Readings is your old document, unchanged: { rows: { id, name, value }[] }.
const fields = recordFields(
    obj({
        unit: opt(str({ maxLength: 20 })),
        corrected: opt(obj({ value: num(), of: num() })),
    }),
);
const Extra = fields.document("x.readings.extra.v1", Readings);
```

Pi Durable refuses a document that later code stored, before the helper gets it, and has no error class for this. Match its exact words for your own kind, in your module. All other errors are not about the shape: throw them again unchanged.

```ts
// Pi Durable 1.11. Test this against a stored version 2.
const LATER = /^Document [1-9]\d* \(x\.readings\.extra\.v1\) has newer version (\d+) than 1$/;
const unreadable = (error: unknown) =>
    error instanceof FieldsError
        ? error.reason === "stored"
        : error instanceof Error && Number(LATER.exec(error.message)?.[1]) > 1;
```

Read, in a route. Catch only around the second document:

```ts
const { rows } = (await request.snapshot(Readings, id, request.context)) ?? { rows: [] };
let extra: ReturnType<typeof fields.read>;

try {
    extra = fields.read(await request.snapshot(Extra, id, request.context));
} catch (error) {
    if (!unreadable(error)) {
        throw error;
    }

    return { rows, extras: "unavailable" }; // Say so on the page. Never show it as empty.
}

return { rows: rows.map((row) => ({ ...extra.get(row.id), ...row })) };
```

Change. Open the second document before the first change, and only when this change needs it. Throw inside the commit: that undoes both documents.

```ts
const openExtra = async (tx: Tx, id: ConversationId) => {
    try {
        return fields.edit(await tx.doc(Extra, id));
    } catch (error) {
        if (!unreadable(error)) {
            throw error;
        }

        throw web.error(409, "The extra fields cannot be read. Nothing was saved.");
    }
};

await request.commit(async (tx) => {
    const extra = await openExtra(tx, id);
    const row = (await tx.doc(Readings, id)).rows.find((each) => each.id === body.row);

    if (row === undefined) {
        throw web.error(404, "That reading is gone.");
    }

    extra.set(row.id, { ...extra.get(row.id), unit: body.unit });
});
```

`set` throws a `FieldsError` with `reason` `value` for a value that is not allowed, or `full` for a limit. Around `set`, answer 400 or 409.

`test/record-fields/` in the repository has a complete drop-in in 2 versions.

## Rules for your module

1. **The old document stays the truth.** Keep its kind, version and shape. Do not write a new field or a corrected value into it: older code drops what it does not know.
2. **Ids are yours, stable, and never used again.** Make each one once (`randomUUID()`). Older code must keep it. A position, a name or "highest + 1" joins old fields to the wrong record, and nothing can detect that.
3. **The old document says which records exist.** Leftover fields never bring a record back. Check who can see the session as you do for the old document.
4. **A stored shape never changes.** For more fields, add a third document (`.v2`). A field that this version does not know makes the document unreadable: it is not dropped.
5. **Store what a value depends on.** `corrected: { value, of }` names the measurement it is for. Compare `of` inside the commit, and show the correction as out of date when older code changed the measurement. 2 snapshots can be from different moments, so never base a write on them.
6. **Change single fields, inside the commit.** A page that sends whole records or a whole list overwrites other people's work.
7. **To delete a record, remove it from both documents in 1 commit.** Older code removes only its own part. The fields stay stored then, and count toward the limit. To erase them, compare `edit(…).ids()` with the records in an action that someone chose, not on a read or another change.

## What going back does

|                                                     |                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Back to the version before                          | It ignores the second document. It sees the old records and all changes made to them |
| It builds all records again, or a session is forked | The new fields stay, and come back with the new version                              |
| It removes a record                                 | The record stays removed                                                             |
| It changes a measurement                            | The new measurement counts. A correction of the old one stays, marked out of date    |
| Undo                                                | Code only. It does not undo data                                                     |

It cannot bring back a field that was stored in the old record itself and dropped there. It does not convert data, and it does not help a module whose records have no stable ids.

## Limits

- Session and conversation singletons, `latest` or `rewindable`. A document family, a task document and anything unknown throw `TypeError`.
- The schema must be a closed `obj(…)`, inside too. Values are plain JSON. `__proto__`, `constructor` and `prototype` are refused as names and as ids.
- 1,000 records and 4,096 characters of JSON for each, unless you give `{ most, size }`. Each read and change checks the whole document.
- `document` takes `{ checkpointWhen }`. The default stores changes only.
- `FieldsError` is the helper's only error: `stored`, `value` or `full`. Errors of Pi Durable go through unchanged.
