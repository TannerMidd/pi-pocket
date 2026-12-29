/** Read the owner's CSV and TSV file previews as tables, without downloading the rest of the file. */
// For editor support after copying the example, use "./_pocket.d.ts" in the drop-in folder.
import type { Web } from "../../../types/pocket.d.ts";

export const pocketApi = 2;

export default function tableViewer(_host: unknown, web: Web) {
    // Only the owner loads it. There are no routes or tools.
    web.client("table-viewer.js");
}
