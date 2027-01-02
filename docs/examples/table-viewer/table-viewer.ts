/** Read the owner's CSV and TSV file previews as tables, without downloading the rest of the file. */
// A type import is gone when the module runs. This one works in the drop-in folder as it is.
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function tableViewer(_host: unknown, web: Web) {
    // Only the owner loads it. There are no routes or tools.
    web.client("table-viewer.js");
}
