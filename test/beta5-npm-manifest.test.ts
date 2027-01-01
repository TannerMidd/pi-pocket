// The manifest's version and the extension API's version are separate (design §2.3, §6). A beta 5 npm release whose
// `package.json#piPocket` is a manifest with `api: 3` installs, with code for extension API 2 or with no `pocketApi`.
// The beta 4 form keeps its check against the extension API.
import assert from "node:assert/strict";
import test from "node:test";
import { POCKET_API } from "../src/server/extension-web.ts";
import { checkNpmArchive } from "../src/server/npm-package.ts";
import { tar } from "./npm-tar.ts";

const release = (piPocket: object, code = "export default () => {};\n") =>
    tar({
        "scope.ts": code,
        "package.json": JSON.stringify({ name: "scope", version: "1.0.0", piPocket }),
    });

test("a beta 5 manifest with api 3 installs; the beta 4 form keeps its check", async () => {
    const manifest = { name: "scope", api: 3, server: "scope.ts" };

    for (const code of [
        "export default () => {};\n",
        "export const pocketApi = 2;\nexport default () => {};\n",
    ]) {
        const { entry, files } = await checkNpmArchive(release(manifest, code));

        assert.equal(entry.module, "scope");
        // The receipt keeps the extension API, not the manifest's version.
        assert.equal(entry.api, POCKET_API);
        assert.equal(JSON.parse(files.get("scope/pocket.json")!.toString("utf8")).api, 3);
    }

    // Beta 4: `module` and the extension API.
    assert.equal((await checkNpmArchive(release({ module: "scope", api: 2 }))).entry.api, 2);
    await assert.rejects(
        checkNpmArchive(release({ module: "scope", api: 3 })),
        /supports extension API 1 to 2/,
    );
    await assert.rejects(
        checkNpmArchive(release({ ...manifest, api: 4 })),
        /package\.json#piPocket.*api/,
    );
});
