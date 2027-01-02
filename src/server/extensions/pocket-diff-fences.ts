/** Render diff and patch code blocks in replies as interactive diffs. */
import type { Host, Web } from "pi-pocket";

export const pocketApi = 2;

export default function (_host: Host, web: Web): void {
    web.client("pocket-diff-fences", { access: "view" });
}
