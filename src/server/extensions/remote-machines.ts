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
import { DetachedJobsManager } from "./remote-machines/detached-jobs.ts";
import { LoopbackPreviewManager } from "./remote-machines/loopback-preview.ts";
import { RemoteTerminalManager } from "./remote-machines/terminal.ts";
import {
    createRemoteMcpTool,
    RemoteMcpManager,
    SAFE_MCP_TOOL_NAME,
} from "./remote-machines/mcp.ts";
import { PocketList } from "./remote-machines/pockets.ts";
import { MCP_SERVER_ID } from "./remote-machines/registry.ts";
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

function safeRemoteMcpAuditSubject(args: unknown): string {
    if (args === null || typeof args !== "object" || Array.isArray(args)) {
        return "remote_mcp";
    }

    const record = args as Record<string, unknown>;
    const action =
        record.action === "list_servers" ||
        record.action === "list_tools" ||
        record.action === "call"
            ? record.action
            : undefined;
    const server =
        typeof record.server === "string" && MCP_SERVER_ID.test(record.server)
            ? record.server
            : undefined;
    const tool =
        typeof record.tool === "string" && SAFE_MCP_TOOL_NAME.test(record.tool)
            ? record.tool
            : undefined;

    if (action === "call" && server !== undefined && tool !== undefined) {
        return `remote_mcp call ${server}/${tool}`;
    }

    if (action === "list_tools" && server !== undefined) {
        return `remote_mcp list_tools ${server}`;
    }

    return action === undefined ? "remote_mcp" : `remote_mcp ${action}`;
}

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

            if (!knownSsh && call.name !== "bash" && call.name !== "remote_mcp") {
                return undefined;
            }

            const agent = await api.snapshot(AgentDoc, api.conversationId, context);
            const cwd = agent?.cwd ?? knownCwd;
            const isSsh = knownSsh || (cwd !== undefined && cwd.startsWith("ssh://"));

            if (!isSsh) {
                if (call.name === "remote_mcp") {
                    return {
                        block: 'Tool "remote_mcp" is only available in trusted owner-operated SSH sessions.',
                    };
                }

                return undefined;
            }

            if (cwd !== undefined && cwd.startsWith("ssh://")) {
                runtime.trackSession(Number(api.conversationId), cwd, undefined, Date.now());
            }

            if (typeof host.resolveSshToolAuthority === "function") {
                const authority = await host.resolveSshToolAuthority(api.conversationId, context);

                if (!authority.ok) {
                    return { block: authority.reason };
                }
            } else {
                const requester = host.requesterOf?.(api.conversationId);

                if (
                    requester === undefined ||
                    host.canSteer?.(api.conversationId, requester) !== true
                ) {
                    return {
                        block: "The person who requested this tool call can no longer steer this remote machine.",
                    };
                }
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
            if (!AUDITED_TOOLS.has(call.name) && call.name !== "remote_mcp") {
                return undefined;
            }

            const token = `${String(api.taskId)}:${call.id}`;
            const isBlocked = result.diagnostics?.some((diag) => diag.code === "blocked") === true;

            if (call.name === "remote_mcp") {
                if (!isBlocked) {
                    return undefined;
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

                const by = runtime.resolveActor(host.requesterOf?.(api.conversationId));
                const error = extractResultError(result) ?? "Tool call blocked";

                await runtime.audit.record({
                    kind: "tool-blocked",
                    machine: parsed.id,
                    folder: parsed.path,
                    conversation: Number(api.conversationId),
                    ...(by === undefined ? {} : { by }),
                    subject: safeRemoteMcpAuditSubject(call.arguments),
                    error,
                });

                return undefined;
            }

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
        const mcpManager = new RemoteMcpManager(runtime, options?.mcpLimits);
        const previewManager = new LoopbackPreviewManager(runtime, options?.previewLimits);
        const jobsManager = new DetachedJobsManager(runtime, options?.jobsLimits);
        const terminalManager = new RemoteTerminalManager(runtime, {
            ...options?.terminalLimits,
            onActiveChanged: (machineId) => {
                runtime.notifyTerminalStateChanged(machineId);
                options?.terminalLimits?.onActiveChanged?.(machineId);
            },
        });

        runtime.setTerminalActiveCheck((machineId) => terminalManager.hasActiveMachine(machineId));

        const unsubscribeMcp = runtime.onMcpInvalidate((machineId, serverId, reason) => {
            if (machineId === undefined) {
                mcpManager.terminateActive(reason);
                previewManager.terminateActive(reason);
                jobsManager.terminateActive(reason);
                terminalManager.terminateActive(reason);
            } else if (serverId === undefined) {
                mcpManager.terminateMachine(machineId, reason);
                previewManager.terminateMachine(machineId, reason);
                jobsManager.terminateMachine(machineId, reason);
                terminalManager.terminateMachine(machineId, reason);
            } else {
                mcpManager.terminateServer(machineId, serverId, reason);
            }
        });

        const unsubscribeOwner =
            typeof host.onOwnerAuthChanged === "function"
                ? host.onOwnerAuthChanged(() => {
                      mcpManager.terminateActive("Owner authorization changed.");
                      previewManager.terminateActive("Owner authorization changed.");
                      jobsManager.terminateActive("Owner authorization changed.");
                      terminalManager.terminateActive("Owner authorization changed.");
                  })
                : () => {};

        const remoteMcpTool = createRemoteMcpTool(host, runtime, mcpManager);
        const unregisterProvider = host.registerWorkspaceProvider("ssh", runtime.provider);
        const disposeRoutes = registerMachineRoutes(web, runtime, {
            ...(options?.now === undefined ? {} : { now: options.now }),
            previewManager,
            terminalManager,
            jobsManager,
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

        const unsubscribeRunStarted =
            typeof host.on === "function"
                ? host.on("run.started", (event) => {
                      runtime.setConversationBusy(event.conversationId, true);
                  })
                : () => {};

        const unsubscribeRunEnded =
            typeof host.on === "function"
                ? host.on("run.ended", (event) => {
                      runtime.setConversationBusy(event.conversationId, false);
                  })
                : () => {};

        extension = defineExtension({
            name: options?.extensionName ?? "pocket-remote-machines",
            tools: [remoteMcpTool],
            sections: [prompt.section],
            hooks: [auditHook],
        });

        web.onDispose(() => {
            unsubscribeCreated();
            unsubscribeArchived();
            unsubscribeRemoved();
            unsubscribeRunStarted();
            unsubscribeRunEnded();
            unsubscribeOwner();
            prompt.clearCache();
            disposeRoutes();
            unregisterProvider();
            terminalManager.terminateAll("Remote machines extension unloaded.");
            jobsManager.terminateAll("Remote machines extension unloaded.");

            if (!host.closing()) {
                unsubscribeMcp();
                mcpManager.terminateAll("Remote machines extension unloaded.");
                previewManager.terminateAll("Remote machines extension unloaded.");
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
