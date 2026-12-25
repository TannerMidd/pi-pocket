/** Writes a whole file so that a full disk, or a process that ends in the middle, never leaves half of one. */
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import * as files from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Where a file cannot be replaced, though it can be written: its folder takes no new file or name, it is mounted on its
 * own, or (on Windows) another program has it open. A full disk or a bad one is none of these.
 */
const IN_PLACE: ReadonlySet<string | undefined> = new Set([
    "EACCES",
    "EBUSY",
    "ENAMETOOLONG",
    "ENOSYS",
    "ENOTSUP",
    "EOPNOTSUPP",
    "EPERM",
    "EROFS",
    "EXDEV",
]);

class OtherOwner extends Error {}

export type FileCalls = Pick<
    typeof files,
    | "copyFile"
    | "lstat"
    | "mkdir"
    | "readFile"
    | "realpath"
    | "rename"
    | "rm"
    | "stat"
    | "writeFile"
>;

/** What hears of the files that a write makes, so that somebody can clean up when this process is ended. */
export type Tracks = {
    /** A file that is of no use when this process ends. */
    aside: (path: string, on: boolean) => void;
    /** A whole copy of `target`, which is written now: the copy has to be put back when this process ends. */
    copy: (path: string, target: string, on: boolean) => void;
};

/** What `look` finds; undefined only when nothing is there. An error says nothing of the file, so it goes on. */
const found = <T>(look: Promise<T>): Promise<T | undefined> =>
    look.catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
        }

        throw error;
    });

/** Put a file back from its copy, in place, and delete the copy. */
export async function restoreFile(copy: string, target: string, fs: FileCalls = files) {
    await fs.writeFile(target, await fs.readFile(copy));
    await fs.rm(copy, { force: true });
}

/** A whole copy of a file beside it, or in `folder` where its own takes no new file. */
async function copyOf(target: string, folder: string, tracks: Tracks, fs: FileCalls) {
    const name = `.${basename(target).slice(0, 100)}.${randomUUID()}.before`;
    let first: unknown;

    for (const place of [dirname(target), folder]) {
        const copy = join(place, name);

        tracks.aside(copy, true);

        try {
            if (place === folder) {
                await fs.mkdir(folder, { recursive: true, mode: 0o700 });
            }

            await fs.copyFile(target, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            tracks.copy(copy, target, true);

            return copy;
        } catch (error) {
            first ??= error;
            await fs.rm(copy, { force: true }).catch(() => {});
        } finally {
            tracks.aside(copy, false);
        }
    }

    throw first;
}

/** Write a file in place. A copy of it from before is put back when that fails. */
async function writeInPlace(
    target: string,
    content: string | Uint8Array,
    folder: string,
    tracks: Tracks,
    fs: FileCalls,
): Promise<void> {
    const there = await found(fs.stat(target));

    if (there !== undefined && !there.isFile()) {
        return fs.writeFile(target, content);
    }

    if (there === undefined) {
        // A link to nowhere stays.
        if ((await found(fs.lstat(target))) !== undefined) {
            return fs.writeFile(target, content);
        }

        try {
            return await fs.writeFile(target, content, { flag: "wx" });
        } catch (error) {
            // Somebody else's, made meanwhile.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
                await fs.rm(target, { force: true }).catch(() => {});
            }

            throw error;
        }
    }

    const copy = await copyOf(target, folder, tracks, fs);

    try {
        await fs.writeFile(target, content);
    } catch (error) {
        try {
            await restoreFile(copy, target, fs);
        } catch (again) {
            // The copy is all there is of it.
            tracks.copy(copy, target, false);

            throw Object.assign(
                new Error(
                    `${(error as Error).message}. ${target} may be cut off now, and could not be put back (${(again as Error).message}). A whole copy from before is in ${copy}.`,
                ),
                { code: (error as NodeJS.ErrnoException).code },
            );
        }

        tracks.copy(copy, target, false);

        throw error;
    }

    await fs.rm(copy, { force: true }).catch(() => {});
    tracks.copy(copy, target, false);
}

/**
 * Replace a file in one step. One with a second name, or that cannot be replaced, is written in place, with a copy to put
 * back: so an error leaves each file as it was. `folder` is for copies that cannot be beside their file.
 */
export async function replaceFile(
    path: string,
    content: string | Uint8Array,
    folder: string,
    tracks: Tracks,
    fs: FileCalls = files,
): Promise<void> {
    const target = (await found(fs.realpath(path))) ?? path;
    const there = await found(fs.lstat(target));

    // A file with a second name, or what is no file, keeps its place on disk.
    if (there !== undefined && (!there.isFile() || there.nlink > 1)) {
        return writeInPlace(target, content, folder, tracks, fs);
    }

    const beside = join(dirname(target), `.${basename(target).slice(0, 100)}.${randomUUID()}.tmp`);

    tracks.aside(beside, true);

    try {
        if (there !== undefined) {
            // A copy has the mode, and what else the system keeps with the file.
            await fs.copyFile(target, beside, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
            const copy = await fs.stat(beside);

            if (copy.uid !== there.uid || copy.gid !== there.gid) {
                throw new OtherOwner();
            }
        }

        await fs.writeFile(beside, content, there === undefined ? { flag: "wx" } : {});
        await fs.rename(beside, target);
    } catch (error) {
        await fs.rm(beside, { force: true }).catch(() => {});

        if (
            !(error instanceof OtherOwner) &&
            !IN_PLACE.has((error as NodeJS.ErrnoException).code)
        ) {
            throw error;
        }

        await writeInPlace(target, content, folder, tracks, fs);
    } finally {
        tracks.aside(beside, false);
    }
}
