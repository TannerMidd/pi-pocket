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
import { placedList, placedRecords } from "./records/recovery.ts";

after(cleanUp);

test("phone: review the session recovery point, go Back without saving, then explicitly discard later writes", async (t) => {
    if (!findBrowser()) {
        t.skip("no Chromium-based browser on this machine");

        return;
    }

    const file = "trip.ts";
    const folder = join(root, "data", "extensions");
    const code = placedList(2);

    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, file), placedList(1));
    const { app, id, page, base, see } = await screenBrowser(t, scriptedModel());
    const url = `${base}/api/x/trip/list/${id}`;
    const headers = {
        authorization: `Bearer ${app.config.ownerToken}`,
        "x-pocket": "1",
        "content-type": "application/json",
    };
    const point = () => app.harness.snapshot(checkpointDocuments("trip").records, id, context);

    const { edit, save } = placedRecords(async <T>(body?: object) => {
        const response = await fetch(url, {
            headers,
            ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
        });

        assert.equal(response.status, 200);

        return (await response.json()) as T;
    });

    await app.setExtensionEnabled(owner(app), file, true);
    const group = (await edit({ create: "group", name: "Crew" })).groups[0]!.id;
    const { rows } = await save(...Array.from({ length: 6 }, () => ({ add: { title: "Key" } })));
    const grants = (access: "edit" | null) =>
        rows.map(({ id: grant }) => ({ grant, group, access }));

    await save(...grants("edit"));
    writeFileSync(join(folder, file), code);
    await app.loader.reload(file);
    await save(...grants(null), { add: { title: "Later", packed: true } });
    await edit({ remove: group });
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
    const preview = await page.evaluate(text);

    assert.match(preview, /departure/);
    assert.match(preview, /Recovery will remove 6 invalid access grants/);
    assert.ok(preview.includes(`Missing group (edit): ${group}`));
    assert.ok(!preview.includes(rows[5]!.id));
    await click(`${scope} .small div button`);
    await see(`${text}?.includes('${rows[5]!.id}')`);
    await see(
        `document.querySelector('${scope}').scrollWidth <= document.querySelector('${scope}').clientWidth`,
    );
    await click(recover);
    await see(`document.querySelector('${dialog}')?.textContent.includes("invalid access grants")`);
    assert.equal(await page.evaluate(`document.activeElement.innerText`), "Cancel");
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
