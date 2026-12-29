// The file viewer's download and the example's parser need neither an app nor a browser.
import assert from "node:assert/strict";
import { test } from "node:test";

const { fileBytes } = await import(new URL("../web/file-bytes.js", import.meta.url).href);
const { tableRows } = await import(
    new URL("../docs/examples/table-viewer/table-viewer.js", import.meta.url).href
);
const parse = (text: string, truncated = false, name = "notes.csv") =>
    tableRows({ text, name, truncated });

test("CSV and TSV keep empty cells, quotes, embedded delimiters and line breaks as data", () => {
    assert.deepEqual(parse('\uFEFFa,b,c\r\n"Hello, ""World""",,"line 1\r\nline 2"\r\nx,y,'), {
        rows: [
            ["a", "b", "c"],
            ['Hello, "World"', "", "line 1\r\nline 2"],
            ["x", "y", ""],
        ],
        clipped: false,
    });
    assert.deepEqual(parse('"a\tb"\tc,d\r1\t2\n', false, "notes.TSV").rows, [
        ["a\tb", "c,d"],
        ["1", "2"],
    ]);
    assert.deepEqual(parse("").rows, []);
    assert.equal(parse('a,"broken'), null);
    assert.equal(parse('"bad"field'), null);
});

test("the table only draws complete rows from a cut preview and bounds very wide or long files", () => {
    for (const tail of ['a,"broken\n', "a,", "abc", ""]) {
        assert.deepEqual(parse(`head\n${tail}`, true), { rows: [["head"]], clipped: true });
    }

    assert.deepEqual(parse(`head\n${",".repeat(524_280)}`), { rows: [["head"]], clipped: true });
    const long = parse("a,b,c\n".repeat(100_000));

    assert.ok(long.clipped && long.rows.length * 3 <= 2000);
    assert.deepEqual(long.rows.at(-1), ["a", "b", "c"]);
});

const MB = 1024 * 1024;
const url = "/api/c/123/download?path=notes.bin";

test("bytes refuses a closed or oversized file before a request, and propagates cancellation", async (t) => {
    const stop = new AbortController();
    const request = t.mock.method(globalThis, "fetch", (address: string, init: RequestInit) => {
        assert.equal(address, url);
        assert.equal(init.signal, stop.signal);

        return new Promise((_resolve, reject) => {
            stop.signal.addEventListener("abort", () => reject(stop.signal.reason));
        });
    });

    await assert.rejects(fileBytes(url, 25 * MB + 1, stop.signal), /25 MB/);
    assert.equal(request.mock.callCount(), 0);
    const pending = fileBytes(url, 25 * MB, stop.signal);

    stop.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await assert.rejects(fileBytes(url, 1, stop.signal), { name: "AbortError" });
    assert.equal(request.mock.callCount(), 1);
});

test("bytes returns the exact buffer or rejects a refusal or a file that grew since preview", async (t) => {
    const { signal } = new AbortController();
    let response = new Response(Uint8Array.of(0, 1, 255));

    t.mock.method(globalThis, "fetch", async () => response);
    assert.deepEqual(new Uint8Array(await fileBytes(url, 3, signal)), Uint8Array.of(0, 1, 255));
    response = new Response("not allowed", { status: 403 });
    await assert.rejects(fileBytes(url, 3, signal), /403/);
    response = new Response("", { headers: { "content-length": String(25 * MB + 1) } });
    await assert.rejects(fileBytes(url, 3, signal), /25 MB/);

    // Even without a length, stop the stream instead of waiting for the rest of the file.
    const chunk = new Uint8Array(MB);
    let cancelled = false;

    response = new Response(
        new ReadableStream({
            pull: (controller) => controller.enqueue(chunk),
            cancel: () => {
                cancelled = true;
            },
        }),
    );
    await assert.rejects(fileBytes(url, 3, signal), /25 MB/);
    assert.ok(cancelled);
});
