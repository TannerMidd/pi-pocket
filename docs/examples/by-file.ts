// Copy this file and by-file.js into the extensions folder. Ask Pi to use by-file.ts here.
import type { Web } from "../../types/pocket.d.ts";

export default function byFile(_: unknown, web: Web) {
    web.client("by-file.js", { access: "owner" });
}
