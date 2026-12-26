/**
 * Claude models on your own Claude plan, through the Claude Code that you installed and signed in to on this computer.
 * Menu → Providers says whether it is ready. The provider itself is in core (`claude-code/provider.ts`).
 */
import { RESTING } from "../claude-code/provider.ts";
import type { ExtensionWeb, PocketHost } from "../host.ts";

export default function createClaudeCode(_host: PocketHost, web: ExtensionWeb): void {
    web.settings([
        {
            name: "resting",
            label: "Sessions that stay open",
            description:
                "How many idle sessions keep their Claude Code process, about 150 MB each. The next message of another one costs more of your plan.",
            type: "number",
            default: RESTING,
            min: 1,
            max: 50,
        },
    ]);
}
