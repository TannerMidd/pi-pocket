// Runs only in the throwaway tab. Use the same registration state as the Extensions and Layout sheets.
async function exercise(name, session, userId) {
    const { browserModuleState, moduleEntryPoints } = await import("/extension-ui.js");
    const { navigate, store } = await import("/store.js");
    const { setViewChoices } = await import("/view-choices.js");
    const { VIEW_SLOTS, viewOptions } = await import("/views.js");
    const { options } = await import("/vendor/preact.mjs");
    const state = () => browserModuleState(name);
    const frame = () => new Promise(requestAnimationFrame);

    const until = async (ready) => {
        const end = performance.now() + 8000;

        while (!ready() && state()?.status !== "failed" && performance.now() < end) {
            await frame();
        }

        return ready();
    };

    if (
        !(await until(() => store.state.me && store.state.server?.ui)) ||
        store.state.me.id !== userId
    ) {
        return { problem: "could not verify the signed-in account" };
    }

    // An owner-only module is legitimately absent from a guest's tab. Never import it on their behalf.
    const available = store.state.server.ui.some((entry) => entry.module === name);

    if (available && !(await until(() => state()?.status === "ready"))) {
        return {
            problem:
                state()?.status === "failed"
                    ? "module setup or registration failed"
                    : "module not ready",
        };
    }

    // A drop-in can be ready before Boot finishes, or absent. Wait for the app before testing its UI.
    if (!(await until(() => document.querySelector('[data-part="app"]')))) {
        return { problem: "app did not open or module stopped" };
    }

    // Only the default owner check changes view choices and visits the sample session.
    if (session === null) {
        return { available };
    }

    if (!available) {
        return { problem: "module not available" };
    }

    const views = () =>
        Object.keys(VIEW_SLOTS).flatMap((slot) =>
            viewOptions(slot)
                .filter((view) => view.module === name)
                .map(({ id, failed }) => ({ slot, id, failed })),
        );
    const registered = views();
    const whole = {};
    const checks = [];

    for (const { slot, id } of registered) {
        checks.push({ [slot]: id });
        whole[slot] ??= id;
    }

    if (Object.keys(whole).length > 1) {
        checks.push(whole);
    }

    // A choice can be active without ever drawing, for example when a workspace omits the session list.
    // Observe actual view components in this tab only. Do not count an error boundary's built-in fallback.
    const diffed = options.diffed;
    const drawn = new Set();
    const results = [];

    options.diffed = (node) => {
        diffed?.(node);

        if (node.props?.pocket?.module === name && node.props.BuiltIn) {
            drawn.add(node.props.slot);
        }
    };

    for (const choices of checks) {
        navigate(null);
        drawn.clear();
        setViewChoices(choices);

        // Wait for Home's outer frame, also present in recovery, not for a particular view to draw.
        if (!(await until(() => document.querySelector('[data-part="app"].home')))) {
            return { problem: "Home did not open or module stopped" };
        }

        await frame();
        await frame();
        navigate(session);

        if (!(await until(() => store.state.view.conversation?.id === session))) {
            return { problem: "sample session did not open or module stopped" };
        }

        await frame();
        await frame();

        if (state()?.status !== "ready") {
            return { problem: "module stopped" };
        }

        for (const [slot, id] of Object.entries(choices)) {
            const current = views().find((view) => view.id === id);

            if (!current || current.failed) {
                const hint = slot === "workspace" ? " (render parts.Main or BuiltIn)" : "";

                return { problem: `${slot} view ${id} failed${hint}` };
            }

            results.push({ slot, id, whole: choices === whole, drawn: drawn.has(slot) });
        }
    }

    const other = moduleEntryPoints(name)
        .map(({ kind }) => kind)
        .filter((kind) => kind !== "view");

    return { available, results, other: [...new Set(other)] };
}

// Never print browser exceptions, page text or console lines: they can contain private data.
export class BrowserCheckError extends Error {}

async function step(actor, action, run) {
    try {
        return await run();
    } catch {
        throw new BrowserCheckError(`Browser check failed for ${actor}: ${action}.`);
    }
}

function checkLogs(actor, page) {
    if (page.logs().some((entry) => entry.level === "error")) {
        throw new BrowserCheckError(`Browser check failed for ${actor}: console errors.`);
    }
}

/** One isolated Chromium context per trial account, created on first use and kept across actions. */
export async function checkBrowser({
    app,
    pages,
    port,
    name,
    sample,
    actions,
    tokens = new Map([["owner", app.config.ownerToken]]),
}) {
    const base = `http://127.0.0.1:${port}`;
    const tabs = new Map();

    async function open(actor, key) {
        const token = tokens.get(actor);
        const id = app.config.userByToken(token)?.id;
        const page = await step(actor, "could not start Chromium", () => pages.open(key));

        // Sign in by POST on a blank app origin, never through the address or its history.
        await step(actor, "could not sign in to the throwaway app", async () => {
            await page.navigate(`${base}/manifest.webmanifest`);
            const ok = await page.evaluate(
                `(await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(token)} }) })).ok`,
            );

            if (ok !== "true") {
                throw new Error();
            }

            await page.navigate(`${base}/`);
        });
        const args = [name, actor === "owner" ? Number(sample) : null, id];
        const report = await step(actor, "could not check the app", async () =>
            JSON.parse(
                await page.evaluate(
                    `JSON.stringify(await (${exercise})(...${JSON.stringify(args)}))`,
                ),
            ),
        );

        if (report.problem) {
            throw new BrowserCheckError(`Browser check failed for ${actor}: ${report.problem}.`);
        }

        checkLogs(actor, page);

        if (actor === "owner") {
            console.log("Browser module ready. Registration checked.");

            for (const { slot, id, whole, drawn } of report.results) {
                console.log(
                    `  ${whole ? "whole layout: " : ""}${slot} ${id}: ${drawn ? "drew" : "selected, drawing not observed"}`,
                );
            }

            if (!actions) {
                console.log(
                    `Other UI and actions not exercised${report.other.length ? `: ${report.other.join(", ")}` : ""}.`,
                );
            }
        } else {
            console.log(`${actor}: browser module ${report.available ? "ready" : "not offered"}.`);
        }

        return {
            page,
            controls: {
                available: report.available,
                press: (key) => step(actor, "key press failed", () => page.press(key)),
                click: (target) => step(actor, "click failed", () => page.click(target)),
                waitFor: (options) => step(actor, "wait failed", () => page.waitFor(options)),
            },
        };
    }

    async function as(actor) {
        if (!tokens.has(actor)) {
            throw new Error("Use owner, guest, guest2 or viewer from this trial.");
        }

        if (!tabs.has(actor)) {
            tabs.set(actor, open(actor, tabs.size + 1));
        }

        return (await tabs.get(actor)).controls;
    }

    const owner = await as("owner");

    if (actions) {
        await actions({ ...owner, as });

        for (const [actor, tab] of tabs) {
            checkLogs(actor, (await tab).page);
        }

        console.log("Browser actions passed.");
    }

    return true;
}
