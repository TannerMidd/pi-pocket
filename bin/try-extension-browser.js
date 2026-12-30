// Runs only in the throwaway tab. Use the same registration state as the Extensions and Layout sheets.
async function exercise(name, session) {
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

    const ready = await until(() => state()?.status === "ready" && store.state.me);

    if (!ready) {
        return {
            problem:
                state()?.status === "failed"
                    ? "module setup or registration failed"
                    : "module not ready",
        };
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

        // A drop-in can be ready while Boot still waits for shipped views. Wait for Home's
        // outer frame, also present in plain recovery, not for any particular view to draw.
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

    return { results, other: [...new Set(other)] };
}

/** The app owns and closes this headless browser. Sign in by POST, never through the address or its history. */
export async function checkBrowser(app, port, name, sample, actions) {
    const page = await app.browsers.open(sample);
    const base = `http://127.0.0.1:${port}`;

    await page.navigate(`${base}/manifest.webmanifest`);
    await page
        .evaluate(
            `await fetch("/login", { method: "POST", body: new URLSearchParams({ token: ${JSON.stringify(app.config.ownerToken)} }) }); return ""`,
        )
        .catch(() => {
            throw new Error("Could not sign in to the throwaway app.");
        });
    await page.navigate(`${base}/`);
    const { problem, results, other } = JSON.parse(
        await page.evaluate(
            `JSON.stringify(await (${exercise})(${JSON.stringify(name)}, ${Number(sample)}))`,
        ),
    );

    if (problem || page.logs().some((entry) => entry.level === "error")) {
        console.error(`Browser check failed: ${problem ?? "console errors"}.`);

        return false;
    }

    console.log("Browser module ready. Registration checked.");

    for (const { slot, id, whole, drawn } of results) {
        console.log(
            `  ${whole ? "whole layout: " : ""}${slot} ${id}: ${drawn ? "drew" : "selected, drawing not observed"}`,
        );
    }

    if (actions) {
        await actions({
            press: (key) => page.press(key),
            click: (target) => page.click(target),
            waitFor: (options) => page.waitFor(options),
        });

        if (page.logs().some((entry) => entry.level === "error")) {
            console.error("Browser check failed: console errors.");

            return false;
        }

        console.log("Browser actions passed.");
    } else {
        console.log(
            `Other UI and actions not exercised${other.length ? `: ${other.join(", ")}` : ""}.`,
        );
    }

    return true;
}
