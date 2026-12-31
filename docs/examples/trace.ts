/** A chronological debugger and an independent command card. Reads session history and live calls. */
import type { Web } from "pi-pocket";

export default function trace(_: unknown, web: Web) {
    web.client("trace.js", { transcript: true });
}
