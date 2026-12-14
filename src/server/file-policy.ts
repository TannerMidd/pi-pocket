/** One non-owner file request. Resolve protected roots and the fork's grants once, before looking at candidates. */
import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import {
    matchesUpload,
    uploadContent,
    type ReadableFile,
    type UploadContent,
} from "./upload-content.ts";
import {
    externalWorktreeRootName,
    WORKTREE_ROOT_MARKER,
    WORKTREE_ROOT_PREFIX,
} from "./worktree-storage.ts";

function real(path: string): string | undefined {
    try {
        return realpathSync.native(path);
    } catch {
        return undefined;
    }
}

/** Resolve `path`, or its deepest existing ancestor plus trailing segments (catches symlinks above new paths). */
function realOrAncestor(path: string): string | undefined {
    const direct = real(path);

    if (direct !== undefined) {
        return direct;
    }

    const tail: string[] = [];
    let cursor = resolve(path);

    for (;;) {
        const parent = dirname(cursor);

        if (parent === cursor) {
            return undefined;
        }

        tail.unshift(cursor.slice(parent.length).replace(/^[/\\]+/, ""));
        cursor = parent;
        const resolved = real(cursor);

        if (resolved !== undefined) {
            return join(resolved, ...tail);
        }
    }
}

function inside(root: string, path: string): boolean {
    return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

// Use a conservative comparison only to identify protected names, never to grant access. Even a Linux host can mount
// a case-insensitive volume. An ambiguous spelling on a case-sensitive volume is denied, not treated as the store.
function protectedName(path: string): string {
    return path.normalize("NFC").toLowerCase();
}

function rootNames(...paths: (string | undefined)[]): string[] {
    return [...new Set(paths.flatMap((path) => (path === undefined ? [] : [protectedName(path)])))];
}

function ambiguousWindowsPath(path: string): boolean {
    return (
        process.platform === "win32" &&
        (path.startsWith("\\\\") || path.slice(2).includes(":") || /[. ](?:\\|$)/u.test(path))
    );
}

function regular(path: string): boolean {
    try {
        return statSync(path).isFile();
    } catch {
        return false;
    }
}

function hasPrivateWorktreeRootSegment(path: string, ownRootName: string): boolean {
    let cursor = resolve(path);

    for (;;) {
        const parent = dirname(cursor);
        const name = cursor.slice(parent.length).replace(/^[/\\]+/, "");

        if (name !== "") {
            const lowered = protectedName(name);

            if (lowered === ownRootName) {
                return true;
            }

            if (
                lowered.startsWith(WORKTREE_ROOT_PREFIX) &&
                lstatSync(join(cursor, WORKTREE_ROOT_MARKER), { throwIfNoEntry: false }) !==
                    undefined
            ) {
                return true;
            }
        }

        if (parent === cursor) {
            return false;
        }

        cursor = parent;
    }
}

/**
 * Whether `candidate` names or resolves inside a private Pocket-managed worktree root
 * (built-in, registered external, configured override root, or another marked `.pi-pocket-worktrees-*` root).
 * Used to keep non-owner folder listings and picker requests from discovering or traversing private roots
 * without hiding unrelated project folders.
 */
export function isPrivateManagedWorktreePath(
    candidate: string,
    options: {
        canonicalDataDir: string;
        managedStorage: { worktreeRootPaths?(): string[] };
        worktreesDir?: string;
    },
): boolean {
    const named = resolve(candidate);
    const resolved = realOrAncestor(named);
    const ownRootName = protectedName(externalWorktreeRootName(options.canonicalDataDir));
    const configuredRoot =
        options.worktreesDir === undefined
            ? undefined
            : join(
                  resolve(options.worktreesDir),
                  externalWorktreeRootName(options.canonicalDataDir),
              );
    const managedRoots = [
        ...(options.managedStorage.worktreeRootPaths?.() ?? []),
        ...(configuredRoot === undefined ? [] : [configuredRoot]),
    ];
    const protectedRoots = rootNames(
        ...managedRoots.flatMap((root) => {
            const abs = resolve(root);

            return [abs, real(abs)];
        }),
    );
    const pNamed = protectedName(named);
    const pResolved = resolved === undefined ? undefined : protectedName(resolved);

    if (
        protectedRoots.some(
            (root) => inside(root, pNamed) || (pResolved !== undefined && inside(root, pResolved)),
        )
    ) {
        return true;
    }

    if (hasPrivateWorktreeRootSegment(named, ownRootName)) {
        return true;
    }

    return resolved !== undefined && hasPrivateWorktreeRootSegment(resolved, ownRootName);
}

const reference = /^([1-9]\d*)\/([^/\\\x00-\x1f]+)$/u;

type Decision = { file?: ReadableFile; children?: readonly string[] };
const denied: Decision = { children: [] };

export function filePolicy(options: {
    dataDir: string;
    canonicalDataDir: string;
    managedStorage: {
        root(store: "uploads"): string;
        uploadFolder(id: number): string | undefined;
        worktreeRootPaths?(): string[];
    };
    agentDir: string;
    cwd: string;
    unrestrictedWorkspace: boolean;
    session: string;
    ancestors: ReadonlySet<string>;
    inherited: unknown;
    content?: Record<string, UploadContent>;
}) {
    const namedData = resolve(options.dataDir);
    const data = real(namedData);
    const uploads = data === undefined ? undefined : join(data, "uploads");
    const actualUploads = uploads === undefined ? undefined : real(uploads);
    const storeIntact =
        data === options.canonicalDataDir && uploads !== undefined && uploads === actualUploads;
    const dataNames = rootNames(namedData, data);
    const agentNames = rootNames(resolve(options.agentDir), real(options.agentDir));
    const namedUploads = join(namedData, "uploads");
    const uploadNames = rootNames(namedUploads, uploads, actualUploads);
    const project = real(options.cwd);
    const externalWorktreeRoots = (options.managedStorage.worktreeRootPaths?.() ?? [])
        .map((root) => ({ named: resolve(root), resolved: real(root) }))
        .filter(({ named, resolved }) => {
            const pNamed = protectedName(named);
            const pResolved = resolved === undefined ? undefined : protectedName(resolved);

            return !dataNames.some(
                (root) =>
                    inside(root, pNamed) || (pResolved !== undefined && inside(root, pResolved)),
            );
        });
    const externalRootNames = rootNames(
        ...externalWorktreeRoots.flatMap(({ named, resolved }) => [named, resolved]),
    );
    const externalMarkerNames = rootNames(
        ...externalWorktreeRoots.flatMap(({ named, resolved }) => [
            join(named, WORKTREE_ROOT_MARKER),
            resolved === undefined ? undefined : join(resolved, WORKTREE_ROOT_MARKER),
        ]),
    );
    const inherited = new Map<string, Map<string, UploadContent>>();

    for (const ref of Array.isArray(options.inherited) ? options.inherited : []) {
        const match = typeof ref === "string" && reference.exec(ref);

        if (!match || !options.ancestors.has(match[1]!) || [".", ".."].includes(match[2]!)) {
            continue;
        }

        const content = uploadContent(options.content?.[ref]);

        if (!content) {
            continue;
        }

        const names = inherited.get(match[1]!) ?? new Map<string, UploadContent>();

        names.set(match[2]!, content);
        inherited.set(match[1]!, names);
    }

    const uploadFolders = [options.session, ...inherited.keys()];

    function verifiedFolder(source?: string): boolean {
        try {
            if (uploads === undefined || options.managedStorage.root("uploads") !== uploads) {
                return false;
            }

            return (
                source === undefined ||
                options.managedStorage.uploadFolder(Number(source)) === join(uploads, source)
            );
        } catch {
            return false;
        }
    }

    const reachable = (path: string) =>
        options.unrestrictedWorkspace || (project !== undefined && inside(project, path));

    const decide = (path: string): Decision => {
        const target = real(path);

        if (
            data === undefined ||
            data !== options.canonicalDataDir ||
            target === undefined ||
            ambiguousWindowsPath(path) ||
            ambiguousWindowsPath(target)
        ) {
            return denied;
        }

        const named = protectedName(path);
        const resolved = protectedName(target);
        const under = (roots: string[]) =>
            roots.some((root) => inside(root, named) || inside(root, resolved));

        if (under(agentNames) || under(externalMarkerNames)) {
            return denied;
        }

        // Prevent non-owners inspecting a parent folder from seeing external managed worktree roots or adjacent checkouts.
        for (const ext of externalWorktreeRoots) {
            const extNames = rootNames(ext.named, ext.resolved);

            if (under(extNames)) {
                const projectInRoot =
                    project !== undefined &&
                    extNames.some((root) => inside(root, protectedName(project)));

                if (!projectInRoot) {
                    return denied;
                }
            }
        }

        if (under(uploadNames)) {
            if (!storeIntact || !inside(uploads, target) || !verifiedFolder()) {
                return denied;
            }

            // A path written in the store must still name its own entry. Do not follow a replacement link there.
            if (
                uploadNames.some((root) => inside(root, named)) &&
                ![namedUploads, uploads].some(
                    (root) => inside(root, path) && join(uploads, relative(root, path)) === target,
                )
            ) {
                return denied;
            }

            if (target === uploads) {
                return { children: uploadFolders.filter((source) => verifiedFolder(source)) };
            }

            const parts = relative(uploads, target).split(sep);
            const source = parts[0]!;

            if (!verifiedFolder(source)) {
                return denied;
            }

            if (source === options.session) {
                return { file: target };
            }

            const names = inherited.get(source);

            if (names !== undefined) {
                if (parts.length === 1) {
                    return { children: [...names.keys()] };
                }

                const content = names.get(parts[1]!);

                if (parts.length === 2 && content && regular(target)) {
                    return { file: { path: target, content } };
                }
            }

            return denied;
        }

        if (under(dataNames)) {
            if (target === data) {
                return { children: ["uploads", "worktrees", "repos"] };
            }

            if (!inside(join(data, "repos"), target) && !inside(join(data, "worktrees"), target)) {
                return denied;
            }
        }

        return reachable(target) ? { file: target } : denied;
    };

    const folder = project === undefined ? undefined : protectedName(project);
    const ordinaryTree =
        folder !== undefined &&
        project === resolve(options.cwd) &&
        ![...agentNames, ...dataNames, ...uploadNames, ...externalRootNames].some(
            (root) => inside(root, folder) || inside(folder, root),
        );

    return {
        ordinaryTree,
        grant: async (ref: string, issued?: UploadContent): Promise<UploadContent | undefined> => {
            const match = reference.exec(ref);

            if (!storeIntact || !match || [".", ".."].includes(match[2]!)) {
                return undefined;
            }

            const path = join(uploads, match[1]!, match[2]!);
            const file = decide(path).file;
            const content =
                typeof file === "object"
                    ? file.content
                    : file === path && match[1] === options.session
                      ? uploadContent(issued)
                      : undefined;

            return content && (await matchesUpload({ path, content })) ? content : undefined;
        },
        file: (path: string) => decide(path).file,
        allow: (path: string) => {
            const file = decide(path).file;

            return typeof file === "object" ? matchesUpload(file) : file !== undefined;
        },
        children: (path: string) => decide(path).children,
    };
}
