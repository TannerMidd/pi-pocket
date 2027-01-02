import assert from "node:assert/strict";
import { test } from "node:test";

const { pageAt, pageHref } = await import(new URL("../web/page-address.js", import.meta.url).href);
const parse = (path: string) => pageAt(new URL(path, "https://example.invalid"));

test("public page addresses carry only one canonical bounded piece", () => {
    for (const base of ["/", "/s/28"]) {
        for (const piece of ["", "view/1 #?%", "🌱".repeat(128), "床".repeat(256)]) {
            const href = pageHref(base, "a-b", "v:2", piece);

            assert.deepEqual(parse(href), { module: "a-b", id: "v:2", piece, href });
        }
    }

    for (const bad of [42, null, {}, "foo\u0000", "\u0085", "\ud800", "a".repeat(257)]) {
        assert.throws(() => pageHref("/", "mine", "a", bad));
    }

    for (const path of [
        "/#other",
        "/#x/../page",
        "/#x/a/@/b",
        "/s/index/all#x/a/b",
        "/s/1/extra#x/a/b",
        "/#x/a/b/",
        "/#x/a/b/%00",
        "/#x/a/b/%zz",
        "/#x/a/b/%61",
        "/#x/a/b/c/d",
        `/#x/a/b/${"a".repeat(257)}`,
    ]) {
        assert.equal(parse(path), null, path);
    }
});
