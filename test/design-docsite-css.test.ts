import assert from "node:assert/strict";
import { test } from "node:test";
import { DOC_CSS } from "../src/server/design/docsite-css.ts";

test("on a touch screen the docs site's menu links are 44 px tall, and on a mouse they stay small", () => {
    const coarse = DOC_CSS.match(/@media \(pointer: coarse\) \{\s*([^}]*\})\s*\}/);

    assert.ok(coarse, "a pointer: coarse block");
    assert.equal(coarse[1], ".nav a, .nav .sub-link { min-height: 44px; }");
    assert.match(DOC_CSS, /\.nav a \{[^}]*min-height: 34px;/);
});
