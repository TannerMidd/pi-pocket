/**
 * Next up: a panel for Workbench that lists the sessions that want you, with how far each brief is.
 * An example of a drop-in that builds on another one: copy it and the `workbench-next` folder into
 * `~/.pi-pocket/extensions/` beside Workbench. Without Workbench it shows nothing. It keeps nothing, and runs nothing.
 */
// A type import is gone when the module runs. In the drop-in folder the types are beside this file: ./_pocket.d.ts
import type { Host, Web, WebRequest } from "../../types/pocket.d.ts";

type Progress = { id: number; done: number; total: number };
/** What Workbench offers on the server. It can be off, or another version: check it, and ask for it each time. */
type Workbench = { progress(request: WebRequest, ids: readonly number[]): Promise<Progress[]> };

export const pocketApi = 2;

export default function createNext(_host: Host, web: Web) {
    web.route("GET", "progress", async (request) => {
        const workbench = web.use?.("workbench") as Partial<Workbench> | undefined;
        const ids = (request.query.get("ids") ?? "").split(",").map(Number).slice(0, 20);

        return typeof workbench?.progress === "function" ? workbench.progress(request, ids) : [];
    });
    web.client("workbench-next", { access: "owner" });
}
