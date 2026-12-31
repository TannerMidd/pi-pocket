// Recovery controls can appear before the installed view replaces them. A test that needs a module's
// own controls or service waits for that module, not for an unrelated part of the page to appear.
import { until } from "./helpers.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { BrowserPage } from "../src/server/browser/page.ts";

export async function waitForModules(page: BrowserPage, ...names: string[]): Promise<void> {
    let pending = names.join(", ");

    try {
        await until(async () => {
            const states: { name: string; status: string; error?: string }[] = JSON.parse(
                await page.evaluate(`
                    const { browserModuleState } = await import("/extension-ui.js");
                    return JSON.stringify(${JSON.stringify(names)}.map(name => ({
                        name, status: "absent", ...browserModuleState(name)
                    })));
                `),
            );
            const waiting = states.filter(({ status }) => status !== "ready");

            pending = waiting
                .map(({ name, status, error }) => `${name}: ${status}${error ? ` (${error})` : ""}`)
                .join(", ");

            if (waiting.some(({ status }) => status === "failed" || status === "off")) {
                throw new Error("A required browser module cannot start");
            }

            return waiting.length === 0;
        }, "browser modules");
    } catch (cause) {
        throw new Error(`${cause}: ${pending}`, { cause });
    }
}

/** The installed field of the live, authorized view, at rest. A pane that still scales in can move
 * the field away from the point that Chromium measured before the mouse press. */
export async function waitForComposer(page: BrowserPage, id: ConversationId, selector: string) {
    await waitForModules(page, "pocket-workspace", "pocket-composer");
    await until(
        async () =>
            (await page.evaluate(`
                const { viewSynced } = await import('/store.js');
                const box = document.querySelector(${JSON.stringify(selector)});
                const moving = (animation) =>
                    animation.playState === 'running' &&
                    animation.effect?.target?.contains?.(box) &&
                    animation.effect.getComputedTiming().endTime !== Infinity;
                return viewSynced(${id}) && !!box?.closest('.pane') && box.checkVisibility() &&
                    !box.disabled && !box.readOnly && !document.getAnimations().some(moving);
            `)) === "true",
        "the live message box at rest",
    );
}
