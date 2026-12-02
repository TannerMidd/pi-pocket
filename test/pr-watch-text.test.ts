// What a PR watch reads of GitHub (`watches.ts`): a failed check's log, cleaned for Pi, and which remarks are new.
import { cleanUp } from "./helpers.ts";
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { atOrAfter, cleanLog } from "../src/server/watches.ts";

after(cleanUp);

test("a check's log loses every ANSI code, not only colours, and gh's columns and timestamps", () => {
    const log = [
        "test\tRun npm test\t2026-10-10T10:00:00.1234567Z \u001b[31mnot ok 3 - adds\u001b[0m",
        "test\tRun npm test\t2026-10-10T10:00:01.0000000Z \u001b[2K\u001b[1Gbuilding \u001b[?25lfast\u001b[?25h",
    ].join("\n");

    assert.equal(cleanLog(log), "not ok 3 - adds\nbuilding fast");
});

test("a remark is new when GitHub's time is at or after the watch's start, as instants", () => {
    const since = "2026-10-10T10:00:00.500Z";

    assert.equal(atOrAfter("2026-10-10T10:00:01Z", since), true);
    // GitHub gives whole seconds: a remark in the second the watch began counts.
    assert.equal(atOrAfter("2026-10-10T10:00:00Z", since), true);
    assert.equal(atOrAfter("2026-10-10T09:59:59Z", since), false);
    // The same instant in another form: a string comparison got these wrong.
    assert.equal(atOrAfter("2026-10-10T09:30:00-01:00", since), true);
    assert.equal(atOrAfter("2026-10-10T10:30:00+01:00", since), false);
    assert.equal(atOrAfter(undefined, since), false);
    assert.equal(atOrAfter("not a time", since), false);
});
