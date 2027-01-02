/** Direct tool and renderer tests supply their own durable harness and request, not a running Web module. */
import { artifactsFor } from "../src/server/app/artifacts-api.ts";
import type { CreationAccess } from "../src/server/app/creation-access.ts";
import { designFor } from "../src/server/app/design-api.ts";
import type { PocketHost } from "../src/server/host.ts";
import { createPublicFetch } from "../src/server/public-fetch.ts";

export function creationHost(
    overrides: {
        fetchPublic?: PocketHost["fetchPublic"];
        canDriveDesign?: Parameters<typeof designFor>[2];
    } = {},
) {
    const access: CreationAccess = {
        tool: (_api, context) => () => context?.abortSignal?.throwIfAborted(),
        route: (request) => ({
            conversation: request.conversation.id,
            person: () => request.user as ReturnType<ReturnType<CreationAccess["route"]>["person"]>,
            drive: async () => {},
            folder: async () => request.conversation.cwd,
        }),
    };
    const transport = { fetchPublic: overrides.fetchPublic ?? createPublicFetch() };

    return {
        ...transport,
        artifacts: artifactsFor(access),
        design: designFor(access, transport, overrides.canDriveDesign ?? (async () => true), () => {
            throw new Error("No prompt in this fixture");
        }),
    } as PocketHost;
}
