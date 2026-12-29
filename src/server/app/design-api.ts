/** A design project is always the session's current local project. Never take a root from a plugin. */
import { join } from "node:path";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Design, ToolDesign, RouteDesign } from "../api/design.ts";
import { localFolder, REMOTE_DESIGN } from "../api/design.ts";
import type { PocketApp } from "../app.ts";
import type { PocketHost } from "../host.ts";
import { folders } from "../folders.ts";
import { HttpError } from "../errors.ts";
import type { CreationAccess } from "./creation-access.ts";
import { isolated, sessionOpener } from "./design-render-api.ts";

function local(cwd: string | undefined) {
    if (!cwd) {
        throw new Error(
            "This session has no working directory, so the design system has no place.",
        );
    }

    if (localFolder(cwd) === undefined) {
        throw new Error(REMOTE_DESIGN);
    }

    return cwd;
}

async function legacySize(cwd: string): Promise<number | null> {
    try {
        const folder = await folders.read(cwd, "lstat", join(cwd, ".pi"));
        const file =
            folder?.kind === "folder"
                ? await folders.read(cwd, "lstat", join(cwd, ".pi", "design-system.md"))
                : undefined;

        return file?.kind === "file" ? file.size : null;
    } catch {
        return null;
    }
}

/** Keep the file worker, scanner and cache in core; never supply their unbounded entry points to a plugin. */
export function designFor(
    access: CreationAccess,
    transport: Pick<PocketHost, "fetchPublic">,
    canDrive: (id: ConversationId, user: string) => Promise<boolean>,
    guide: Design["guide"],
): Design {
    const open = sessionOpener(transport);

    return {
        guide,
        tool(api, context): ToolDesign {
            const check = access.tool(api, context);

            const run = async <T>(work: (root: string) => Promise<T>): Promise<T> => {
                check();
                const { cwd } = await api.agent(context);

                check();
                const result = await work(local(cwd));

                check();

                return result;
            };

            return {
                ...isolated(transport, check),
                read: () => run((cwd) => folders.read(cwd, "designSystem", cwd)),
                write: (value, asNew = false) =>
                    run((cwd) => folders.read(cwd, "writeDesignSystem", cwd, value, asNew)),
                file: (name) => run((cwd) => folders.read(cwd, "designFile", cwd, name)),
                text: () => run((cwd) => folders.read(cwd, "designText", cwd)),
                writeText: (content) =>
                    run((cwd) => folders.read(cwd, "writeDesignText", cwd, content)),
                export: (path, bytes) =>
                    run((cwd) => folders.read(cwd, "writeExport", cwd, path, bytes)),
                scan: (path) =>
                    run(async (cwd) => {
                        const { scanProject, scanReport } = await import("../design/scan.ts");
                        const { root, fig } = await folders.read(cwd, "designScanRoot", cwd, path);

                        check();
                        const scan = await scanProject(root, { fig });

                        return {
                            draft: scan.draft,
                            report: scanReport(scan, path),
                            files: scan.files.length,
                            partial: scan.partial,
                        };
                    }),
                resync: (draft) =>
                    run(async (cwd) => {
                        const loaded = await folders.read(cwd, "designSystemWithRaw", cwd);

                        if (!loaded || !loaded.system.tokens.length) {
                            throw new Error(
                                "The design system changed while the scan ran: .pi/design/ is gone or has no tokens now, so resync has nothing to keep. Run resync again.",
                            );
                        }

                        const { planResync } = await import("../design/tokens-resync.ts");

                        return {
                            system: loaded.system,
                            plan: planResync(loaded.system, draft, loaded.raw),
                        };
                    }),
            };
        },
        route(request): RouteDesign {
            const { conversation, person, drive, folder } = access.route(request);
            const by = person().id;

            const run = async <T>(write: boolean, work: (cwd: string) => Promise<T>) => {
                const result = await work(local(await folder(write)));

                person(write);

                return result;
            };

            return {
                ...isolated(transport, person),
                open: open(drive),
                canDrive: () => canDrive(conversation, by),
                legacySize: () => run(false, legacySize),
                read: () => run(false, (cwd) => folders.read(cwd, "designSystem", cwd)),
                write: (change) =>
                    run(true, (cwd) => {
                        if (
                            Object.keys(change).some(
                                (key) => !["set", "remove", "modes", "guidelines"].includes(key),
                            )
                        ) {
                            throw new HttpError(
                                400,
                                "A route can only edit tokens, modes and guidelines.",
                            );
                        }

                        return folders.read(cwd, "writeDesignSystem", cwd, change);
                    }),
                export: (path, bytes) =>
                    run(true, (cwd) => {
                        if (!/^exports\/[a-z0-9][a-z0-9-]*\.(png|pdf|pptx|zip)$/.test(path)) {
                            throw new HttpError(400, "Use an export name in exports/.");
                        }

                        return folders.read(cwd, "writeExport", cwd, path, bytes);
                    }),
            };
        },
    };
}

export function guideFor(app: PocketApp): Design["guide"] {
    return (conversation, signal) => {
        const folder = async () => {
            signal?.throwIfAborted();
            const agent = await app.agentState(conversation);

            if (!agent || !app.sessionMeta(conversation)) {
                throw new Error("The session has gone.");
            }

            return local(agent.cwd ?? app.cwdOf(conversation));
        };

        return {
            async summary(limit) {
                const cwd = await folder();
                const system = await app.folderWaits.run(
                    conversation,
                    cwd,
                    "designSystem",
                    () => folders.read(cwd, "designSystem", cwd),
                    signal,
                );
                const { systemSummary } = await import("../design/tokens.ts");

                return system && systemSummary(system, Math.min(limit, 12000));
            },
            async text() {
                const cwd = await folder();

                return app.folderWaits.run(
                    conversation,
                    cwd,
                    "designText",
                    () => folders.read(cwd, "designText", cwd),
                    signal,
                );
            },
        };
    };
}
