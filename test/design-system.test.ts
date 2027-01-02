import { creationHost } from "./creation-host.ts";
// The design_system tool and its file core: bounded UTF-8 text, no symlink followed at the file, and an atomic write.
import assert from "node:assert/strict";
import {
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { MAX_BYTES, SYSTEM_FILE, readDesignSystemText } from "../src/server/design/system.ts";

const folders = new Set<string>();

after(async () => {
    for (const dir of folders) {
        rmSync(dir, { recursive: true, force: true });
    }
});

/** A fresh session folder for the test, with the design system's folder, gone when the file ends. */
function folder(): string {
    const dir = mkdtempSync(join(tmpdir(), "pi-pocket-design-system-"));

    folders.add(dir);
    mkdirSync(join(dir, SYSTEM_FILE, ".."), { recursive: true });

    return dir;
}

import { designSystemTool } from "../src/server/extensions/design/system.ts";
const tool = designSystemTool(creationHost());

/** A execute call with just what the tool asks for: `api.agent` gives the session's folder, `context` is unused. */
const run = (dir: string, args: { action: "read" | "write"; content?: string }) =>
    tool.execute(args, { agent: async () => ({ cwd: dir }) } as never, undefined as never);

test("the tool is registered as named, without a read-only mark, and without a replay-safe mark", () => {
    assert.equal(tool.name, "design_system");
    // Write changes the session's files, so plan mode's read-only mark must be absent.
    const marks = tool as { annotations?: { readOnlyHint?: boolean } };

    assert.ok(marks.annotations?.readOnlyHint !== true);
    // A write is not proven idempotent, so an interrupted call must not run again.
    assert.ok(tool.replay === undefined);
});

test("write needs content, and too much content is refused with the file left alone", async () => {
    const dir = folder();

    await assert.rejects(run(dir, { action: "write" }), /write needs/);
    await assert.rejects(
        run(dir, { action: "write", content: " ".repeat(MAX_BYTES + 1) }),
        /bounded text/,
    );

    assert.throws(() => lstatSync(join(dir, SYSTEM_FILE)), "the refusal left no file");
    assert.deepEqual(
        readdirSync(join(dir, ".pi"), { recursive: true }),
        [],
        "nor any temporary file",
    );
});

test("an empty write is fine, leaves no temporary file, and reads as an empty design system, not absent", async () => {
    const dir = folder();

    await run(dir, { action: "write", content: "" });

    assert.deepEqual(readDesignSystemText(dir), { text: "", truncated: false });
    assert.deepEqual(readdirSync(join(dir, ".pi")), ["design-system.md"], "only the file is there");
});

test("a read past the limit is cut before a character's middle, not after", async () => {
    const dir = folder();

    // One character whose bytes start one short of the limit: the cut lands inside its sequence.
    const across = `${"x".repeat(MAX_BYTES - 1)}😀`;

    writeFileSync(join(dir, SYSTEM_FILE), across, "utf8");

    const cut = readDesignSystemText(dir)!;

    assert.ok(cut.truncated);
    assert.ok(!cut.text.includes("�"));
    assert.ok(cut.text.endsWith("x".repeat(4)), "the cut stepped back to a whole sequence");

    // The exact limit is no truncation.
    const whole = "y".repeat(MAX_BYTES);

    writeFileSync(join(dir, SYSTEM_FILE), whole, "utf8");
    assert.deepEqual(readDesignSystemText(dir), { text: whole, truncated: false });
});

test("a read never follows a symlink at the file, and a write replaces the symlink itself", async () => {
    const dir = folder();
    const aside = join(dir, "elsewhere.md");

    writeFileSync(aside, "kept text\n", "utf8");
    symlinkSync(aside, join(dir, SYSTEM_FILE));

    await assert.rejects(run(dir, { action: "read" }), /symlink/);

    await run(dir, { action: "write", content: "# real\n" });

    assert.ok(
        !lstatSync(join(dir, SYSTEM_FILE)).isSymbolicLink(),
        "the write replaced the symlink",
    );
    assert.equal(readFileSync(aside, "utf8"), "kept text\n", "the write goes past the link");
    assert.equal(readDesignSystemText(dir)!.text, "# real\n");
});
