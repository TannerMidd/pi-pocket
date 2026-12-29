/** Absolute paths to the guides that creation tools and deferred prompts share. */
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const guides = fileURLToPath(new URL("../guides/", import.meta.url));

export const BRIDGE_GUIDE = join(guides, "artifact-bridge.md");
export const DESIGN_GUIDE = join(guides, "design.md");
export const WIDGET_GUIDE = join(guides, "widget.md");
