/** Remote machines: SSH workspaces and the Machines sheet. Experimental, off by default. */
import { join } from "node:path";
import {
    AgentDoc,
    defineExtension,
    hook,
    type ToolExecutionResult,
    ToolTask,
} from "@earendil-works/pi-durable";
import type { ExtensionWeb, PocketHost } from "../host.ts";
import { parseAddress } from "./remote-machines/address.ts";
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

const AUDITED_TOOLS = new Set(["bash", "write", "edit"]);

function extractResultError(result: ToolExecutionResult): string | undefined {
    const parts: string[] = [];

    if (Array.isArray(result.output)) {
        for (const item of result.output) {
            if (
                typeof item === "object" &&
                item !== null &&
                item.type === "text" &&
                typeof item.text === "string" &&
                item.text.trim() !== ""
            ) {
                parts.push(item.text.trim());
            }
        }
    }

    if (parts.length > 0) {
        return parts.join(" ");
    }

    if (Array.isArray(result.diagnostics)) {
        for (const diag of result.diagnostics) {
            if (typeof diag.message === "string" && diag.message.trim() !== "") {
                parts.push(diag.message.trim());
            }
        }
    }

    return parts.length > 0 ? parts.join(" ") : undefined;
}

function createRemoteAuditHook(host: PocketHost, runtime: RemoteMachinesRuntime) {
    return hook(ToolTask, {
        beforeTool: async (call, api, context) => {
            const knownCwd = host.cwdOf?.(api.conversationId);
            const knownSsh =
                (knownCwd !== undefined && knownCwd.startsWith("ssh://")) ||
                host.isOwnerOnlyGuardConversation?.(api.conversationId) === true;

            if (!knownSsh && call.name !== "bash") {
                return undefined;
            }

            const agent = await api.snapshot(AgentDoc, api.conversationId, context);
            const cwd = agent?.cwd ?? knownCwd;
            const isSsh = knownSsh || (cwd !== undefined && cwd.startsWith("ssh://"));

            if (!isSsh) {
                return undefined;
            }

            if (cwd !== undefined && cwd.startsWith("ssh://")) {
                runtime.trackSession(Number(api.conversationId), cwd, undefined, Date.now());
            }

            const requester = host.requesterOf?.(api.conversationId);

            if (
                requester !== undefined &&
                host.canSteer?.(api.conversationId, requester) !== true
            ) {
                return {
                    block: "The person who requested this tool call can no longer steer this remote machine.",
                };
            }

            if (call.name !== "bash" || cwd === undefined || !cwd.startsWith("ssh://")) {
                return undefined;
            }

            let parsed;

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            const command = (call.arguments as { command?: unknown } | undefined)?.command;

            if (typeof command === "string") {
                runtime.execTracker.beginBashTool(
                    `${String(api.taskId)}:${call.id}`,
                    parsed.id,
                    parsed.path,
                    command,
                );
            }

            return undefined;
        },
        afterTool: async (call, result, api, context) => {
            if (!AUDITED_TOOLS.has(call.name)) {
                return undefined;
            }

            const token = `${String(api.taskId)}:${call.id}`;
            const isBlocked = result.diagnostics?.some((diag) => diag.code === "blocked") === true;

            if (call.name === "bash") {
                runtime.execTracker.endBashTool(token, !isBlocked);
            }

            const agent = await api.snapshot(AgentDoc, api.conversationId, context);
            const cwd = agent?.cwd ?? host.cwdOf?.(api.conversationId);

            if (cwd === undefined || !cwd.startsWith("ssh://")) {
                return undefined;
            }

            let parsed;

            try {
                parsed = parseAddress(cwd);
            } catch {
                return undefined;
            }

            const args = call.arguments as { command?: unknown; path?: unknown } | undefined;
            let subject: string;

            if (call.name === "bash") {
                const command = typeof args?.command === "string" ? args.command : "";

                subject = command === "" ? "bash" : `bash ${command}`;
            } else {
                const path = typeof args?.path === "string" ? args.path : "";

                subject = path === "" ? call.name : `${call.name} ${path}`;
            }

            const by = runtime.resolveActor(host.requesterOf?.(api.conversationId));
            const conversation = Number(api.conversationId);

            if (isBlocked) {
                const error = extractResultError(result) ?? "Tool call blocked";

                await runtime.audit.record({
                    kind: "tool-blocked",
                    machine: parsed.id,
                    folder: parsed.path,
                    conversation,
                    ...(by === undefined ? {} : { by }),
                    subject,
                    error,
                });

                return undefined;
            }

            if (call.name === "bash") {
                const structured = result.structuredOutput as { exitCode?: unknown } | undefined;
                const exitCode =
                    typeof structured?.exitCode === "number" && Number.isFinite(structured.exitCode)
                        ? structured.exitCode
                        : undefined;

                if (exitCode !== undefined) {
                    await runtime.audit.record({
                        kind: "tool",
                        machine: parsed.id,
                        folder: parsed.path,
                        conversation,
                        ...(by === undefined ? {} : { by }),
                        subject,
                        exitCode,
                    });
                } else {
                    const error = extractResultError(result) ?? "Command failed";

                    await runtime.audit.record({
                        kind: "tool",
                        machine: parsed.id,
                        folder: parsed.path,
                        conversation,
                        ...(by === undefined ? {} : { by }),
                        subject,
                        error,
                    });
                }

                return undefined;
            }

            const error =
                result.isError === true
                    ? (extractResultError(result) ?? `${call.name} failed`)
                    : undefined;

            await runtime.audit.record({
                kind: "tool",
                machine: parsed.id,
                folder: parsed.path,
                conversation,
                ...(by === undefined ? {} : { by }),
                subject,
                ...(error === undefined ? {} : { error }),
            });

            return undefined;
        },
    });
}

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
        const auditHook = createRemoteAuditHook(host, runtime);

        const unsubscribeCreated =
            typeof host.on === "function"
                ? host.on("session.created", (event) => {
                      if (!event.cwd.startsWith("ssh://")) {
                          return;
                      }

                      let parsed;

                      try {
                          parsed = parseAddress(event.cwd);
                      } catch {
                          return;
                      }

                      runtime.trackSession(event.conversationId, event.cwd, false, Date.now());
                      void runtime.recordSessionStart(
                          event.conversationId,
                          parsed.id,
                          parsed.path,
                          runtime.resolveActor(event.createdBy),
                      );
                  })
                : () => {};

        const unsubscribeArchived =
            typeof host.on === "function"
                ? host.on("session.archived", (event) => {
                      runtime.setSessionArchived(event.conversationId, event.archived);
                  })
                : () => {};

        const unsubscribeRemoved =
            typeof host.on === "function"
                ? host.on("session.removed", (event) => {
                      runtime.untrackSession(event.conversationId);
                  })
                : () => {};

        extension = defineExtension({
            name: options?.extensionName ?? "pocket-remote-machines",
            sections: [prompt.section],
            hooks: [auditHook],
        });

        web.onDispose(() => {
            unsubscribeCreated();
            unsubscribeArchived();
            unsubscribeRemoved();
            prompt.clearCache();
            disposeRoutes();
            unregisterProvider();

            if (!host.closing()) {
                runtime.close(true);
            }
        });
    }

    if (options?.client !== false) {
        web.client("remote-machines", { access: "owner" });
    }

    registerPocketRoutes(web, pockets);

    return extension;
}
