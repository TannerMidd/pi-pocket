/** The owner must review the scope and discarded changes in core Extensions, even without a running module. */
import { cleanUp, context, owner, root, scriptedModel } from "./helpers.ts";
import { clickNavigation } from "./navigation-click.ts";
import { screenBrowser } from "./screen-browser.ts";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { findBrowser } from "../src/server/browser/discovery.ts";
import { checkpointDocuments } from "../src/server/record-checkpoint.ts";
import type { RecordSnapshot } from "../types/pocket.d.ts";

after(cleanUp);

test("phone: review the session recovery point, go Back without saving, then explicitly discard later writes", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const file = "trip.ts";
    const folder = join(root, "data", "extensions");
    const code = readFileSync(
        new URL("./records/checklist-v2.ts", import.meta.url),
        "utf8",
    ).replace('earlier: "project"', 'earlier: "refuse"');

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file), code);
    const { app, id, page, base, see } = await screenBrowser(t, scriptedModel());
    const url = `${base}/api/x/trip/list/${id}`;
    const headers = {
        authorization: `Bearer ${app.config.ownerToken}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };
    const point = () => app.harness.snapshot(checkpointDocuments("trip").records, id, context);

    await app.setExtensionEnabled(owner(app), file, true);
    const { revision } = (await (await fetch(url, { headers })).json()) as RecordSnapshot;
    const written = await fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ revision, title: "Key", packed: true, carrier: "Alex" }),
    });

    assert.equal(written.status, 200);
    await app.setExtensionEnabled(owner(app), file, false);
    const saved = await point();

    assert.ok(saved);
    await page.navigate(
        `${base}/login?token=${encodeURIComponent(app.config.ownerToken)}&next=/s/${id}`,
    );
    await see("document.querySelector('.composer textarea')");
    await page.evaluate(
        `(await import('/store.js')).openSheet({type:'extensions',tab:'installed'})`,
    );

    const click = async (selector: string) => {
        await see(`document.querySelector('${selector}')`);
        await clickNavigation(page, { selector });
    };

    const scope = `[data-recovery="${id}"]`;
    const text = `document.querySelector('${scope}')?.innerText`;
    const recover = `${scope} .small > button`;
    const dialog = `${scope} [role="alertdialog"]`;

    await click('.library-row[data-file="trip.ts"]');
    await click(".record-recovery summary");
    await click('[data-recovery="app"] button');
    await see(
        `document.querySelector('[data-recovery="app"]').innerText.includes('No recovery point')`,
    );
    await click(`${scope} button`);
    await see(`${text}?.includes('Remove 1')`);
    assert.match(
        await page.evaluate(text),
        new RegExp(`Session ${id}.*Saved.*departure.*Install compatible code`, "s"),
    );
    await click(recover);
    await see(`${text}?.includes('Discard all writes since each list was added to this point?')`);
    assert.equal(await page.evaluate(`document.activeElement.innerText`), "Cancel");
    assert.equal(
        await page.evaluate(
            `document.querySelector('${dialog}').scrollWidth <= document.querySelector('${dialog}').clientWidth`,
        ),
        "true",
    );
    await page.evaluate("history.back()");
    await see(`document.querySelector('${recover}') && !document.querySelector('${dialog}')`);
    assert.deepEqual(await point(), saved);
    await click(recover);
    await click(`${dialog} .primary`);
    await see(`${text}?.includes('Recovered')`);
    assert.equal(await point(), undefined);
    assert.equal(app.loader.enabled(file), false);
    assert.equal(readFileSync(join(folder, file), "utf8"), code);
});
