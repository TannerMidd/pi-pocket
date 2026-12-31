/** A checklist editor for the owner's conversation draft. Enter continues a task, Mod+Enter sends. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function outline(_: unknown, web: Web) {
    web.client("outline", { access: "owner", editor: true });
}
