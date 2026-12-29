/**
 * Checks links for Pi: a link_check tool, whose result shows as a list with the broken links first.
 * An example drop-in: copy it and `link-check.js` into `~/.pi-pocket/extensions/`, then turn it on in Menu → Extensions.
 */
import { arr, obj, str } from "@earendil-works/pi-schema";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
// A type import is gone when the module runs. In the drop-in folder, import the types from "./_pocket.d.ts".
import type { Host, Web } from "../../types/pocket.d.ts";

const MAX = 100;
const AT_ONCE = 6;

// It returns `output`, so it needs version 2 of the extension API.
export const pocketApi = 2;

export default function createLinkCheck(host: Host, web: Web) {
    /** Only public addresses: `fetchPublic` refuses the owner's own network. */
    const check = async (url: string) => {
        try {
            const response = await host.fetchPublic(url, { timeoutMs: 10_000 });

            await response.body?.cancel();

            return { url, ok: response.ok, says: String(response.status) };
        } catch (error) {
            return { url, ok: false, says: (error as Error).message.slice(0, 200) };
        }
    };

    const linkCheck = defineTool({
        name: "link_check",
        description: `Check whether public web links work. Up to ${MAX} at once.`,
        parameters: obj({ urls: arr(str({ description: "An http or https address" })) }),
        replay: "safe",
        execute: async ({ urls }) => {
            if (urls.length === 0 || urls.length > MAX) {
                throw new Error(`Give 1 to ${MAX} links.`);
            }

            const links: Awaited<ReturnType<typeof check>>[] = [];

            for (let at = 0; at < urls.length; at += AT_ONCE) {
                links.push(...(await Promise.all(urls.slice(at, at + AT_ONCE).map(check))));
            }

            const broken = links.filter((link) => !link.ok);
            const lines = broken.map((link) => `${link.url}: ${link.says}`);

            // Pi reads the text. The browser module draws the details, which Pi does not read.
            return {
                output: [
                    {
                        type: "text" as const,
                        text: [`${broken.length} broken of ${links.length}`, ...lines].join("\n"),
                    },
                ],
                details: { links },
            };
        },
    });

    web.client("link-check.js");

    return defineExtension({ name: "example-link-check", tools: [linkCheck] });
}
