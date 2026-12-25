/**
 * The reads that `folders.ts` runs in a process of its own, by name. Each may hold its process for as long as the
 * folder does not answer. What they take and give is copied between the processes: plain data only.
 */
import {
    type Dirent,
    existsSync,
    lstatSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, HttpError } from "./errors.ts";
import type { DesignSystem, SystemChange } from "./design/system-types.ts";
import { FOLDER_EXISTS, SYSTEM_EXISTS } from "./design/tokens-base.ts";
import type { ReadName } from "./folders.ts";
import { FileUnread } from "./folders.ts";
import * as repo from "./repo-files.ts";
import type { SecretPlaces } from "./secrets.ts";
import type { SkillSources, TrustChoice } from "./skills.ts";
import type { SelectWorktreeRootInput } from "./worktree-storage.ts";

/** What a read of a path finds there; undefined for nothing. */
export type PathFacts = { kind: "file" | "folder" | "link" | "other"; size: number };

const factsOf = (stat: ReturnType<typeof statSync>): PathFacts | undefined =>
    stat === undefined
        ? undefined
        : {
              kind: stat.isFile()
                  ? "file"
                  : stat.isDirectory()
                    ? "folder"
                    : stat.isSymbolicLink()
                      ? "link"
                      : "other",
              size: Number(stat.size),
          };

/** A small file of git's, trimmed; undefined for none, a link, or one that cannot be read. */
function gitFile(path: string): string | undefined {
    try {
        const stat = lstatSync(path, { throwIfNoEntry: false });

        return stat?.isFile() === true && stat.size <= 4096
            ? readFileSync(path, "utf8").trim()
            : undefined;
    } catch {
        return undefined;
    }
}

const isFolder = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const present = (path: string) => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Why a worktree may not be removed now, by git's own files, or undefined. */
function gitBarrier(wtAdmin: string, commonDir: string, branch: string | undefined) {
    if (isFolder(wtAdmin) !== true || isFolder(commonDir) !== true) {
        return "Worktree Git metadata changed before removal.";
    }

    const lock =
        ["locked", "index.lock", "HEAD.lock"].find((name) => present(join(wtAdmin, name))) ??
        ["index.lock", "packed-refs.lock", "config.lock"].find((name) =>
            present(join(commonDir, name)),
        );

    if (lock !== undefined) {
        return `Git lock appeared (${lock}).`;
    }

    return branch !== undefined && gitFile(join(wtAdmin, "HEAD")) !== `ref: refs/heads/${branch}`
        ? "Worktree HEAD is no longer attached to its Pocket branch."
        : undefined;
}

/** The project's AGENTS.md files, as Pi finds them. One that is there and cannot be read fails with `FileUnread`. */
async function contextFiles(
    cwd: string,
    agentDir: string,
): Promise<{ path: string; content: string }[]> {
    const { loadProjectContextFiles } = await import("@earendil-works/pi-coding-agent");
    const warn = console.error;
    const warnings: string[] = [];

    // Pi's loader leaves out a file it cannot read, and says so only on the console.
    console.error = (...given: unknown[]) => void warnings.push(given.map(String).join(" "));

    let files;

    try {
        files = loadProjectContextFiles({ cwd, agentDir });
    } finally {
        console.error = warn;
    }

    for (const warning of warnings) {
        const path = /Could not read (.+?): /.exec(warning)?.[1];

        // One that went away between two calls is not missing: the next request reads the folder again.
        if (path !== undefined && existsSync(path)) {
            try {
                readFileSync(path);
            } catch (error) {
                throw new FileUnread(path, describe(error));
            }
        }
    }

    return files.map(({ path, content }) => ({ path, content }));
}

const skills = () => import("./skills.ts");
const design = () => import("./design/tokens.ts");
const policy = () => import("./file-policy.ts");
const files = () => import("./files.ts");
const relay = () => import("./extensions/pocket-relay/files.ts");
const antigravity = () => import("./extensions/antigravity/places.ts");

export const reads = {
    // ─── What a request's system prompt has of the project ───────────────────

    /** The project's instructions and Pi's skills there. */
    prompt: async (cwd: string, sources: SkillSources) => ({
        files: await contextFiles(cwd, sources.agentDir),
        skills: (await skills()).loadSessionSkills(cwd, sources),
    }),
    skills: async (cwd: string, sources: SkillSources) =>
        (await skills()).loadSessionSkills(cwd, sources),
    /** When Pi's trust store last changed; 0 without one. */
    trustChanged: async (file: string) => statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0,
    projectTrust: async (cwd: string, sources: SkillSources) =>
        (await skills()).readProjectTrust(cwd, sources),
    saveProjectTrust: async (cwd: string, agentDir: string, choice: TrustChoice) =>
        (await skills()).saveProjectTrust(cwd, agentDir, choice),
    /** Prompt templates; without `sources`, none of the project's own. */
    promptTemplates: async (
        cwd: string,
        agentDir: string,
        paths: string[],
        sources?: SkillSources,
    ) =>
        (await import("./prompts.ts")).loadPromptTemplates(cwd, agentDir, paths, {
            project: sources !== undefined && !(await skills()).projectDistrusted(cwd, sources),
        }),
    expandSkill: async (
        text: string,
        commands: Parameters<typeof import("./prompts.ts").expandSkillCommand>[1],
    ) => (await import("./prompts.ts")).expandSkillCommand(text, commands),
    projectSettings: async (cwd: string, trustedByDefault: boolean) =>
        (await import("./project-model.ts")).readProjectSettings(cwd, trustedByDefault),

    // ─── The design system ───────────────────────────────────────────────────

    designSystem: async (cwd: string) => (await design()).loadDesignSystem(cwd),
    designSystemWithRaw: async (cwd: string) => (await design()).loadDesignSystemWithRaw(cwd),
    /** `asNew`: refuse where there is one, looked at here, as the writes of a folder take turns. */
    writeDesignSystem: async (
        cwd: string,
        change: SystemChange,
        asNew = false,
    ): Promise<DesignSystem> => {
        if (asNew && (await import("./design/tokens-io.ts")).readDesignFile(cwd, "tokens.json")) {
            throw new Error(SYSTEM_EXISTS);
        }

        return (await design()).writeDesignSystem(cwd, change);
    },
    designText: async (cwd: string) =>
        (await import("./design/system.ts")).readDesignSystemText(cwd),
    writeDesignText: async (cwd: string, content: string) => {
        if ((await design()).loadDesignSystem(cwd) !== undefined) {
            throw new Error(FOLDER_EXISTS);
        }

        return (await import("./design/system.ts")).writeDesignSystemText(cwd, content);
    },
    designFile: async (cwd: string, name: string) =>
        (await import("./design/tokens-io.ts")).readDesignFile(cwd, name),
    designScanRoot: async (cwd: string, path: string | undefined) => {
        const { isOneFigFile, scanRoot } = await import("./design/scan.ts");
        const root = scanRoot(cwd, path);

        return { root, fig: isOneFigFile(root) };
    },
    designRenderPlan: async (root: string) =>
        (await import("./design/scan-render-pages.ts")).planRender(root),

    // ─── Git's files, and where paths lead ───────────────────────────────────

    headIn: async (cwd: string) => repo.headIn(cwd),
    placeOf: async (path: string) => repo.placeOf(path),
    placesOf: async (paths: string[]) => paths.map((path) => repo.placeOf(path)),
    projectFolder: async (cwd: string) => {
        const folder = repo.realOr(cwd);
        const shared = repo.sharedGitDir(folder);

        return { folder, ...(shared === undefined ? {} : { gitDir: repo.realOr(shared) }) };
    },
    real: async (path: string) => repo.real(path),
    reals: async (paths: string[]) => paths.map((path) => repo.real(path)),
    /** The same, or the path as it is when it cannot be read. */
    realOr: async (path: string) => repo.realOr(path),
    /** Where a path leads, or undefined when it is not there or cannot be read. */
    realStrict: async (path: string) => repo.realStrict(path),
    realTarget: async (path: string) => repo.realTarget(path),
    realNative: async (path: string) => realpathSync.native(path),
    gitCommonDir: async (cwd: string) => repo.gitCommonDir(cwd),
    worktreeHead: async (path: string, gitDir: string) => repo.worktreeHead(path, gitDir),
    repoHead: async (cwd: string, gitDir: string) => repo.repoHead(cwd, gitDir),
    isFastForward: async (gitDir: string, base: string, tip: string) =>
        repo.isFastForward(gitDir, base, tip),
    gitFile: async (path: string) => gitFile(path),
    gitBarrier: async (wtAdmin: string, commonDir: string, branch: string | undefined) =>
        gitBarrier(wtAdmin, commonDir, branch),
    /** HEAD, the index, and git's locks of a worktree, to see that nothing touched them since. */
    gitMarks: async (wtAdmin: string) =>
        JSON.stringify(
            ["HEAD", "index", "locked", "index.lock", "HEAD.lock"].map((name) => {
                const info = lstatSync(join(wtAdmin, name), { throwIfNoEntry: false });

                return [
                    info?.ino,
                    info?.size,
                    info?.mtimeMs,
                    name === "HEAD" ? gitFile(join(wtAdmin, name)) : "",
                ];
            }),
        ),
    volume: async (path: string) => (await import("./worktree-storage.ts")).readVolumeInfo(path),
    worktreeRoot: async (input: SelectWorktreeRootInput) =>
        (await import("./worktree-storage.ts")).selectWorktreeRoot(input),
    /** What is at a registered root for worktrees on another disk, and in it (`ManagedStorage.look`). */
    managedRoot: async (
        ...args: Parameters<typeof import("./worktree-storage.ts").seeManagedRoot>
    ) => (await import("./worktree-storage.ts")).seeManagedRoot(...args),
    makeManagedRoot: async (
        ...args: Parameters<typeof import("./worktree-storage.ts").makeManagedRoot>
    ) => (await import("./worktree-storage.ts")).makeManagedRoot(...args),
    dropManagedRoot: async (rootPath: string) =>
        (await import("./worktree-storage.ts")).dropManagedRoot(rootPath),
    copyToWorktree: async (
        ...args: Parameters<typeof import("./worktree-copy.ts").copyToWorktree>
    ) => (await import("./worktree-copy.ts")).copyToWorktree(...args),
    gitLocks: async (path: string, commonDir: string | undefined) =>
        (await import("./worktree-inventory.ts")).readGitLocks(path, commonDir),
    /** Tells a repository's git folder from another one at the same place, also after a restart. */
    repositoryId: async (gitDir: string) => {
        const { ino, birthtimeNs, ctimeNs } = lstatSync(gitDir, { bigint: true });

        // Some file systems give no time, or the time of the last change for it.
        return `${String(ino)}:${birthtimeNs === ctimeNs ? "0" : String(birthtimeNs)}`;
    },
    /** Tells a folder from another put at the same path; undefined for nothing there. */
    folderId: async (path: string) => {
        const stats = lstatSync(path, { bigint: true, throwIfNoEntry: false });

        return stats === undefined ? undefined : `${String(stats.dev)}:${String(stats.ino)}`;
    },
    worktreePointsAt: async (folder: string, expected: string) =>
        repo.wtAdminPointsAtPath(folder, expected),
    relinkWorktree: async (folder: string, gitDir: string | undefined) =>
        repo.relinkWorktree(folder, gitDir),
    unfinished: async (path: string, gitDir: string | undefined) => repo.unfinished(path, gitDir),

    // ─── Files and folders ───────────────────────────────────────────────────

    exists: async (path: string) => existsSync(path),
    stat: async (path: string) => factsOf(statSync(path, { throwIfNoEntry: false })),
    lstat: async (path: string) => factsOf(lstatSync(path, { throwIfNoEntry: false })),
    /** Which of these paths are there. */
    present: async (paths: string[]) =>
        paths.map((path) => lstatSync(path, { throwIfNoEntry: false }) !== undefined),
    /** What shows that a file changed, for a path in a worktree; without a folder's own times. */
    fileMarks: async (folder: string, paths: string[]) =>
        paths.map((path) => {
            const info = lstatSync(join(folder, path), { throwIfNoEntry: false });

            return [
                path,
                info?.mode,
                ...(info?.isDirectory() === true
                    ? []
                    : [info?.ino, info?.size, info?.mtimeMs, info?.ctimeMs]),
            ];
        }),
    /** The text of a file, or undefined when it is not there or cannot be read. */
    text: async (path: string) => {
        try {
            return readFileSync(path, "utf8");
        } catch {
            return undefined;
        }
    },
    /** Refuse a path that is no folder: a 404 when it is not there, so the folder picker can offer to make it. */
    checkFolder: async (path: string): Promise<void> => {
        let found;

        try {
            found = statSync(path);
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;

            if (code === "ENOTDIR") {
                throw new HttpError(400, `${path} is inside a file, not a folder.`);
            }

            if (code === "ELOOP") {
                throw new HttpError(400, `${path} is a link to nothing.`);
            }

            if (code !== "ENOENT") {
                throw new HttpError(400, `Could not open ${path}: ${describe(error)}`);
            }

            // Not there, unless it is a link to nowhere: that cannot be made a folder either.
            throw lstatSync(path, { throwIfNoEntry: false }) === undefined
                ? new HttpError(404, `${path} isn't there.`)
                : new HttpError(400, `${path} is a link to nothing.`);
        }

        if (!found.isDirectory()) {
            throw new HttpError(400, `${path} is a file, not a folder.`);
        }
    },
    makeFolder: async (path: string): Promise<void> => {
        try {
            mkdirSync(path, { recursive: true });
        } catch (error) {
            const { code } = error as NodeJS.ErrnoException;

            // A file in the way, or a link that leads nowhere (or in a loop): the path cannot be a folder.
            throw new HttpError(
                409,
                code === "EEXIST" || code === "ENOTDIR"
                    ? `${path} is a file, or inside one.`
                    : code === "ENOENT" || code === "ELOOP"
                      ? `${path} is a broken link, or inside one.`
                      : `Could not make ${path}: ${describe(error)}`,
            );
        }
    },
    /** A new file; an error when something is there already. */
    newFile: async (path: string, data: Uint8Array): Promise<void> =>
        writeFileSync(path, data, { flag: "wx", mode: 0o600 }),
    renameFile: async (from: string, to: string): Promise<void> => renameSync(from, to),
    restoreFile: async (copy: string, target: string): Promise<void> =>
        (await import("./replace-file.ts")).restoreFile(copy, target),
    removeFile: async (path: string): Promise<void> => rmSync(path, { force: true }),
    /** A folder's entries, for the folder picker. */
    entries: async (path: string) =>
        readdirSync(path, { withFileTypes: true }).map((entry: Dirent) => ({
            name: entry.name,
            folder: entry.isDirectory(),
            link: entry.isSymbolicLink(),
        })),
    /** What the viewer shows of a file, or up to `limit` entries of a folder. */
    view: async (path: string, limit: number) => (await files()).readView(path, limit),
    fileHead: async (path: string, follow: boolean) => (await files()).readHead(path, follow),
    filePart: async (...args: Parameters<typeof import("./files.ts").readPart>) =>
        (await files()).readPart(...args),
    walkFiles: async (cwd: string, max: number, ms: number) =>
        (await files()).walkFiles(cwd, max, ms),
    /** Up to `limit` entries of a folder, or those of `names` that are there. */
    listed: async (dir: string, limit: number, names?: string[]) =>
        (await files()).readListed(dir, limit, names),
    repositoryRoot: async (cwd: string) => (await import("./find-file.ts")).repositoryRoot(cwd),
    directPlaces: async (written: string, cwd: string) =>
        (await import("./find-file.ts")).directPlaces(written, cwd),
    usedPlaces: async (...args: Parameters<typeof import("./find-file.ts").usedPlaces>) =>
        (await import("./find-file.ts")).usedPlaces(...args),
    attachPiEdits: async (...args: Parameters<typeof import("./changes.ts").attachPiEdits>) =>
        (await import("./changes.ts")).attachPiEdits(...args),

    // ─── What tools of extensions do in a session's folder ───────────────────

    writeExport: async (...args: Parameters<typeof import("./design/files.ts").writeExport>) =>
        (await import("./design/files.ts")).writeExport(...args),
    relayFolder: async (root: string, name: string) => (await relay()).fetchFolder(root, name),
    relayFiles: async (
        ...args: Parameters<typeof import("./extensions/pocket-relay/files.ts").readFilesIn>
    ) => (await relay()).readFilesIn(...args),
    folderInside: async (cwd: string, folder: string | undefined) =>
        (await antigravity()).folderInside(cwd, folder),
    diffPlace: async (root: string, asked: string) => (await antigravity()).diffPlace(root, asked),

    // ─── Who may read what ───────────────────────────────────────────────────

    decideFiles: async (...args: Parameters<typeof import("./file-policy.ts").decideFiles>) =>
        (await policy()).decideFiles(...args),
    privateWorktreePaths: async (
        ...args: Parameters<typeof import("./file-policy.ts").privateWorktreePaths>
    ) => (await policy()).privateWorktreePaths(...args),
    secretInPaths: async (places: SecretPlaces, paths: string[], cwd: string) =>
        new (await import("./secrets.ts")).SecretLook(places).paths(paths, cwd),
    secretInCommand: async (places: SecretPlaces, command: string, cwd: string) =>
        new (await import("./secrets.ts")).SecretLook(places).command(command, cwd),
};

/** The modules that a read uses, loaded before its time starts: the limit is for the folder. */
const NEEDS: Partial<Record<ReadName, () => Promise<unknown>>> = {
    prompt: () => Promise.all([import("@earendil-works/pi-coding-agent"), skills()]),
    skills,
    projectTrust: skills,
    saveProjectTrust: skills,
    promptTemplates: () => Promise.all([import("./prompts.ts"), skills()]),
    expandSkill: () => import("./prompts.ts"),
    projectSettings: () => import("./project-model.ts"),
    designSystem: design,
    designSystemWithRaw: design,
    writeDesignSystem: design,
    designText: () => import("./design/system.ts"),
    writeDesignText: () => import("./design/system.ts"),
    designFile: () => import("./design/tokens-io.ts"),
    designScanRoot: () => import("./design/scan.ts"),
    designRenderPlan: () => import("./design/scan-render-pages.ts"),
    view: files,
    fileHead: files,
    filePart: files,
    walkFiles: files,
    listed: files,
    repositoryRoot: () => import("./find-file.ts"),
    directPlaces: () => import("./find-file.ts"),
    usedPlaces: () => import("./find-file.ts"),
    attachPiEdits: () => import("./changes.ts"),
    volume: () => import("./worktree-storage.ts"),
    worktreeRoot: () => import("./worktree-storage.ts"),
    managedRoot: () => import("./worktree-storage.ts"),
    makeManagedRoot: () => import("./worktree-storage.ts"),
    dropManagedRoot: () => import("./worktree-storage.ts"),
    copyToWorktree: () => import("./worktree-copy.ts"),
    gitLocks: () => import("./worktree-inventory.ts"),
    writeExport: () => import("./design/files.ts"),
    relayFolder: relay,
    relayFiles: relay,
    folderInside: antigravity,
    diffPlace: antigravity,
    decideFiles: policy,
    privateWorktreePaths: policy,
    secretInPaths: () => import("./secrets.ts"),
    secretInCommand: () => import("./secrets.ts"),
};

/** A read by name, with its code loaded. */
export async function loadRead(name: ReadName): Promise<(...args: unknown[]) => Promise<unknown>> {
    await NEEDS[name]?.();

    return reads[name] as (...args: unknown[]) => Promise<unknown>;
}
