/** Remote machines: SSH workspaces and the Machines sheet. Experimental, off by default. */
import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { PocketList } from "./remote-machines/pockets.ts";
import { createRemotePromptSection } from "./remote-machines/prompt.ts";
import { registerMachineRoutes, registerPocketRoutes } from "./remote-machines/routes.ts";
import {
    createRemoteMachinesRuntime,
    type RemoteMachinesOptions,
    type RemoteMachinesRuntime,
} from "./remote-machines/runtime.ts";

export const pocketApi = 2;

export { createRemoteMachinesRuntime, type RemoteMachinesOptions, type RemoteMachinesRuntime };

export default function createRemoteMachines(
    host: PocketHost,
    web?: ExtensionWeb,
    options?: RemoteMachinesOptions,
) {
    if (web === undefined) {
        return;
    }

    const pockets = new PocketList(join(host.dataDir, "x.pocket-remote"));
    let extension;

    if (
        typeof host.registerWorkspaceProvider !== "function" ||
        typeof host.closing !== "function"
    ) {
        host.notice(
            "warning",
            "Remote machines (SSH) needs a newer Pi Pocket server; restart the server to enable ssh:// workspaces.",
        );
    } else {
        const runtime = createRemoteMachinesRuntime(host, options);
        const unregisterProvider = host.registerWorkspaceProvider("ssh", runtime.provider);
        const disposeRoutes = registerMachineRoutes(web, runtime, {
            ...(options?.now === undefined ? {} : { now: options.now }),
        });
        const prompt = createRemotePromptSection(runtime, {
            ...(options?.now === undefined ? {} : { now: options.now }),
        });

        extension = defineExtension({
            name:
                options?.registerClient === false
                    ? "test-remote-machines"
                    : "pocket-remote-machines",
            sections: [prompt.section],
        });

        web.onDispose(() => {
            prompt.clearCache();
            disposeRoutes();
            unregisterProvider();

            if (!host.closing()) {
                runtime.close();
            }
        });
    }

    if (options?.registerClient !== false) {
        web.client("remote-machines", { access: "owner" });
    }

    registerPocketRoutes(web, pockets);

    return extension;
}
