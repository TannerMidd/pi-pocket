# Testing

Test a module before you turn it on for everyone, and before you share it. Do not test on the data of the Pi Pocket that people use. This page gives 3 ways: a test, a throwaway copy, and your own server.

**From an installed package**, use [the standalone author commands](authoring.md): `pi-pocket plugin new my-title`, then `pi-pocket plugin test my-title --browser`. They do not need a checkout, a package install, or an owner profile.

## Test a module with `pi-pocket/testing`

`pi-pocket/testing` runs a module with no server and no checkout: `testWeb()` gives its `web` with in-memory tables, people, places and knots, and Pi's `ctx` for a tool call with the reads that the manifest declares. `startTestServer()` opens a whole throwaway Pi Pocket with a scripted model, and `mapSource(url, folder)` lets a machine build fetch a git source from a local folder. [Build an app](build-an-app.md#7-test-it) has an example.

## Write a test

In a checkout, a test runs Pi Pocket on a temporary data folder, with a scripted model. Nothing goes to a real model provider, and nothing touches your data. Pi Pocket's own test helpers (`test/helpers.ts`) do the work.

Put the test beside the module in the drop-in folder, with a name that ends in `.test.ts`. Pi Pocket does not load such a file as a module. This test is for the module of [Your first extension](first-extension.md):

```typescript
// Pi Pocket's test helpers first: they point Pi Pocket at a temporary folder before it loads.
import {
    cleanUp,
    lastText,
    modelTexts,
    newSession,
    openApp,
    owner,
    root,
    say,
    scriptedModel,
} from "/path/to/pi-pocket/test/helpers.ts";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

// A scripted model: it calls the tool, then says what the tool returned.
const model = scriptedModel((context) => {
    const { role, text } = lastText(context as never);

    if (role === "toolResult") {
        return fauxAssistantMessage([fauxText(`tool said: ${text}`)]);
    }

    return fauxAssistantMessage([fauxToolCall("my_word_count", { text: "one two three" })], {
        stopReason: "toolUse",
    });
});

after(cleanUp);

test("my_word_count counts the words", async () => {
    // The module, in the drop-in folder of a Pi Pocket that has its own data.
    const dropIns = join(root, "data", "extensions");

    mkdirSync(dropIns, { recursive: true });
    copyFileSync(join(import.meta.dirname, "my-words.ts"), join(dropIns, "my-words.ts"));

    const app = await openApp(model);

    try {
        await app.setExtensionEnabled(owner(app), "my-words.ts", true);
        const id = await newSession(app);

        await say(app, id, "How many words?");
        assert.match((await modelTexts(app, id)).at(-1) ?? "", /tool said: 3 words/);
    } finally {
        await app.close();
    }
});
```

1. Change `/path/to/pi-pocket` to the folder of your Pi Pocket.
2. Run the test: `node --test my-words.test.ts`.

The test copies the module into a temporary data folder, turns it on as the owner, and starts a session. The scripted model calls the tool, and the test checks what the tool returned.

Pi Pocket's own tests show more:

- `test/docs-examples.test.ts` loads the examples of these docs as drop-ins, and uses them.
- `test/extension-commands.test.ts` runs a module's commands as different people, across a restart and a reload.
- `test/extension-web.test.ts` calls routes over HTTP as different people.
- `test/extension-ui.test.ts` loads the app in a real Chromium, and uses a module's rail button and page.

## Try it on a throwaway copy

This is an optional check for authors. To change your own app, ask Pi: the change shows in the app itself ([Changing the app with Pi](customize.md)).

`bin/try-extension.js` is in Pi Pocket's own folder. It runs the extension in a Pi Pocket with its own data, a home folder of its own, and a scripted model. It touches no real session and spends nothing. The code itself still runs with your rights: read code from other people before you try it.

```sh
node <pi-pocket>/bin/try-extension.js <name>.ts --check            # server load and browser file syntax
node <pi-pocket>/bin/try-extension.js <name>.ts --check --browser  # also run the browser module and try views
node <pi-pocket>/bin/try-extension.js <name>.ts                    # sign-in links, sample sessions, live edits
```

For browser modules, use `--check --browser`. It needs a Chromium-based browser (`PI_POCKET_BROWSER` can give its path). It signs in as the owner on loopback, in a temporary headless profile. It checks registration, chooses each view alone, then tries the **Whole layout** (the first view of each part) on Home and in a sample session. It says which views drew: choosing one does not prove it showed. No browser, a failed registration, a view failure (such as a workspace without `Main`), or a console error gives a nonzero exit. It does not test buttons, pages, panels, or interactions.

For a visual check, run the third command in the background, open the owner's link with the browser tool, and look at it at the size of a phone and of a desktop. A view shows once it is chosen: Appearance → **Layout**. Read the console. Try what a view replaced: open a session, search, answer an approval. Then stop the copy with the `kill` that it printed.

## Check it on a copy of the repository

A copy of Pi Pocket runs your code on a temporary data folder, with a scripted model that answers "echo: …". Use it to check routes, browser modules, and commands. The scripted model does not call your tools: use a test for them.

1. In Pi Pocket's folder, start a copy: `node test/serve.ts`. It prints its data folder, and sign-in links for an owner and a guest.
2. Copy your module into `extensions/` in the copy's `data/` folder.
3. Open the owner's link, and turn on the module in Tools → Extensions → Installed.
4. Keep the browser's console open, and use what the module adds.
5. Stop the copy with the `kill` command that it printed. This also deletes its data.

[Check it on a copy](../self-editing.md#check-it-on-a-copy) tells more about the copy.

## Check it on your own server

For a drop-in, you can also check it by hand on your own Pi Pocket:

1. Turn it on in Tools → Extensions → Installed.
2. Ask Pi to use it, in a session that you make for this purpose.
3. Watch Tools → Extensions → Installed, and the app's notices, for errors.

Remember that a drop-in runs with your rights, in each session. Turn it off when it does something wrong.
