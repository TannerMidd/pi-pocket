import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** A file that cannot be replaced: its folder takes no new file, it is mounted by itself, or another program has it. */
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

/**
 * Replace a file in one step: Stop can end the process of an agent in the middle of a write, and the old file is whole
 * then. False when this file cannot be replaced, and has to be written in place: it is not there, has a second name or
 * another owner, or its folder takes no new file. Any other failure, such as a full disk, is thrown: a write in place
 * would leave half of the file.
 */
export async function replaceFile(
    path: string,
    content: string | Uint8Array,
    signal: AbortSignal | undefined,
): Promise<boolean> {
    const target = await realpath(path).catch(() => path);
    const there = await lstat(target).catch(() => undefined);

    if (there === undefined || !there.isFile() || there.nlink > 1) {
        return false;
    }

    const beside = join(dirname(target), `.${basename(target).slice(0, 100)}.${randomUUID()}.tmp`);

    try {
        // A copy has the mode, and what else the system keeps with the file.
        await copyFile(target, beside, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        const { uid, gid } = await stat(beside);

        if (uid === there.uid && gid === there.gid) {
            await writeFile(beside, content, { signal });
            await rename(beside, target);

            return true;
        }
    } catch (error) {
        if (!IN_PLACE.has((error as NodeJS.ErrnoException).code) && signal?.aborted !== true) {
            throw error;
        }
    } finally {
        await rm(beside, { force: true }).catch(() => {});
    }

    return false;
}
