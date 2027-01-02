/** Checked crossings for one registered module's connections. No raw relay, request, cursor, or credential store. */
import { extname, join, relative } from "node:path";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import type { WebRequest } from "pi-pocket";
import type { RelayApi, RelayDraft, RelayOutFile, RelayRoute, RelaySession } from "../api/relay.ts";
import type { PocketApp } from "../app.ts";
import { HttpError } from "../errors.ts";
import { folders } from "../folders.ts";
import type { ExtensionWeb } from "../host.ts";
import {
    EXTENSIONS,
    folderOf,
    publishFetchedFile,
    readFiles,
    safeName,
    TYPES,
} from "../relay/files.ts";
import { type ConnectorConfig, Relay } from "../relay/runtime.ts";
import { parse, view } from "../relay/settings.ts";
import type { SurfacesRelayApi } from "../surfaces/relay.ts";
import { toolTransaction } from "./tool-transaction.ts";
import { ownerInputs } from "./owner-input.ts";

export function relayApi(app: PocketApp, surfaces: SurfacesRelayApi): RelayApi {
    const opened = new WeakSet<ExtensionWeb>();
    const inputs = ownerInputs(app);

    const open: RelayApi["open"] = (registration, policy, onStatus) => {
        const web = registration as ExtensionWeb;
        const module = app.webs.identity(web);
        const active = () => app.webs.identity(web);

        if (opened.has(web)) {
            throw new Error("This module already opened a relay.");
        }

        const relay = new Relay({
            folder: join(app.dataDir, `x.${module}`),
            policy,
            inbox: () => ({
                deliver: (target, delivery, current, proof) =>
                    app.inbox.deliver(
                        target,
                        delivery,
                        current,
                        proof &&
                            inputs.admit(target, delivery.by, {
                                signal: proof.signal,
                                kind: proof.kind,
                                text: app.hidden.replace(proof.text, target),
                                current: () => proof.current() && active() === module,
                            }),
                    ),
            }),
            surfaces: () => surfaces,
            log: (text) => app.log(text),
            onStatus,
            hide(values) {
                const stops: (() => void)[] = [];

                try {
                    for (const value of values) {
                        stops.push(app.hidden.add(value));
                    }
                } catch (error) {
                    stops.forEach((stop) => stop());

                    throw error;
                }

                return () => stops.forEach((stop) => stop());
            },
        });

        opened.add(web);
        web.onDispose(() => relay.stop().finally(inputs.forgetStopped));
        relay.start();

        const owner = (request: WebRequest) => app.webs.request(request, "owner", web);

        const editor = (request: WebRequest) => {
            const actor = owner(request);

            if (request.method === "GET") {
                throw new HttpError(403, "Changes require an owner write route.");
            }

            return actor;
        };

        const writable = (request: WebRequest, target: number, by: string) => {
            const id = target as ConversationId;

            if (
                editor(request).id !== by ||
                !app.steeringUser(id, by) ||
                !app.sessionMeta(id) ||
                !request.sessions().some((session) => session.id === target)
            ) {
                throw new HttpError(400, "Choose a session for its messages.");
            }
        };

        const save = async (request: WebRequest, draft: RelayDraft, id?: string) => {
            const by = editor(request).id;

            await relay.ready;
            writable(request, draft.target, by);
            const before = id === undefined ? undefined : relay.config(id);

            if (id !== undefined && before === undefined) {
                throw new HttpError(404, "No such connector.");
            }

            const config = parse(relay, structuredClone(draft), by, before);
            let saved: ConnectorConfig;

            try {
                saved = await relay.put(config, () => {
                    writable(request, config.target, by);

                    if (relay.config(config.id) !== before) {
                        throw new HttpError(409, "Another change replaced this connector.");
                    }
                });
            } catch (error) {
                if (error instanceof HttpError) {
                    throw error;
                }

                throw new HttpError(409, error instanceof Error ? error.message : String(error));
            }

            inputs.forgetStopped();
            owner(request);

            return view(relay, saved);
        };

        return Object.freeze({
            register(connector) {
                active();

                return relay.register(connector);
            },
            triage(hook) {
                active();

                return relay.setTriage(hook);
            },
            outbound(hook) {
                active();

                return relay.setOutbound(hook);
            },
            async list(request) {
                owner(request);
                await relay.ready;
                owner(request);

                return relay.configs().map((config) => view(relay, config));
            },
            create: (request, draft) => save(request, draft),
            update: (request, id, draft) => save(request, draft, id),
            async remove(request, id) {
                editor(request);

                try {
                    return await relay
                        .remove(id, () => editor(request))
                        .finally(inputs.forgetStopped);
                } catch (error) {
                    if (error instanceof HttpError) {
                        throw error;
                    }

                    throw new HttpError(
                        409,
                        error instanceof Error ? error.message : String(error),
                    );
                }
            },
            boundTo(target) {
                active();

                return relay
                    .boundTo(Number(target))
                    .map(({ name, kind }) => ({ name, label: relay.kind(kind)?.label ?? kind }));
            },
            async forTool(api, context, event) {
                const { conversationId, taskId, callId } = api;
                const call = { conversationId, taskId, callId };
                const by = app.attribution.requesterOf(conversationId);
                const signal = context.abortSignal ?? new AbortController().signal;

                const check = () => {
                    active();
                    signal.throwIfAborted();

                    if (
                        !by ||
                        by !== app.attribution.requesterOf(conversationId) ||
                        !app.steeringUser(conversationId, by)
                    ) {
                        throw new Error(
                            "You can no longer send or fetch messages in this session.",
                        );
                    }
                };

                const validate = () =>
                    toolTransaction(app.harness, call, context, async () => check());
                // No fallback to the server's default folder. Only use the actual session agent's own folder.
                const sessionCwd = () =>
                    toolTransaction(app.harness, call, context, async (tx) => {
                        const { cwd } = await tx.doc(AgentDoc, conversationId);

                        check();

                        return cwd;
                    });

                await relay.ready;
                await validate();

                return relay
                    .configs()
                    .filter((config) => config.target === Number(conversationId))
                    .map((config): RelayRoute => {
                        const current = () => {
                            check();

                            if (!relay.current(config)) {
                                throw new Error(
                                    "That relay connector is not enabled or is unavailable.",
                                );
                            }
                        };

                        const heard = event === undefined ? undefined : relay.heard(config, event);

                        return Object.freeze({
                            name: config.name,
                            current: relay.current(config),
                            heard: heard !== undefined,
                            async fetch(attachment) {
                                await validate();
                                current();

                                if (event === undefined) {
                                    throw new Error("An attachment needs an event.");
                                }

                                const root = await folderOf(await sessionCwd());

                                current();
                                const got = await relay.fetch(config, event, attachment, signal);

                                const verify = () => {
                                    current();
                                    got.checkCurrent();
                                };

                                verify();
                                const folder = await folders.read(
                                    root,
                                    "relayFolder",
                                    root,
                                    safeName(event, "event"),
                                );
                                let name = safeName(got.name);
                                const extension = EXTENSIONS[got.type];

                                if (
                                    extension !== undefined &&
                                    TYPES[extname(name).toLowerCase()] !== got.type
                                ) {
                                    name = `${name}${extension}`;
                                }

                                const path = join(folder, `${Math.trunc(attachment)}-${name}`);

                                await validate();
                                await publishFetchedFile(path, got.data, verify);

                                return {
                                    path: relative(root, path),
                                    type: got.type,
                                    bytes: got.data.byteLength,
                                };
                            },
                            async reply({ text, surface, files: paths = [] }) {
                                await validate();
                                current();
                                let onSent: Parameters<Relay["reply"]>[1]["onSent"];

                                if (surface !== undefined) {
                                    if (config.revision === undefined) {
                                        throw new Error("This route cannot send cards.");
                                    }

                                    const prepared = await surfaces.prepare(
                                        conversationId,
                                        surface,
                                        {
                                            connector: config.id,
                                            routeRevision: config.revision,
                                            ...(heard?.channel === undefined
                                                ? {}
                                                : { channel: heard.channel }),
                                            ...(heard?.thread === undefined
                                                ? {}
                                                : { thread: heard.thread }),
                                        },
                                    );

                                    onSent = (receipt, isCurrent) =>
                                        surfaces.confirm(
                                            conversationId,
                                            surface,
                                            prepared,
                                            receipt,
                                            isCurrent,
                                        );
                                    text = [text, prepared.text].filter(Boolean).join("\n\n");
                                }

                                if (text === "" && paths.length === 0) {
                                    throw new Error("There is nothing to send.");
                                }

                                let files: RelayOutFile[] = [];

                                if (paths.length > 0) {
                                    const connector = relay.kind(config.kind);

                                    if (connector?.files === undefined) {
                                        throw new Error(
                                            `The ${connector?.label ?? config.kind} connector cannot send files yet: send text only. Nothing was sent.`,
                                        );
                                    }

                                    current();
                                    files = await readFiles(
                                        await sessionCwd(),
                                        app.dataDir,
                                        paths,
                                        connector.files,
                                    );
                                }

                                await validate();
                                current();

                                return relay.reply(
                                    config,
                                    {
                                        text,
                                        key: `${String(taskId)}:${callId}`,
                                        ...(event === undefined ? {} : { replyTo: event }),
                                        ...(onSent === undefined ? {} : { onSent }),
                                        ...(files.length ? { files } : {}),
                                        checkCurrent: current,
                                    },
                                    signal,
                                );
                            },
                        } satisfies RelayRoute);
                    });
            },
        } satisfies RelaySession);
    };

    return Object.freeze({ open, ownerInput: inputs.ownerInput });
}
