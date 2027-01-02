/** Quick pick: one large button for the highlighted row of a picker, beside whatever draws its list. */
import type { Web } from "pi-pocket";

export const pocketApi = 2;

export default function quickPick(_: unknown, web: Web) {
    web.client("quick-pick.js", { access: "owner" });
}
