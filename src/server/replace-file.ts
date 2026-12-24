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
    "copyFile" | "lstat" | "realpath" | "rename" | "rm" | "stat" | "writeFile"
>;

/**
 * Replace a file in one step. `aside` hears of the file that is written beside it, and when that one is gone. An error
 * leaves the file as it was, but for one with a second name, or that cannot be replaced: that is written in place.
 */
export async function replaceFile(
    path: string,
    content: string | Uint8Array,
    aside: (path: string, on: boolean) => void,
    fs: FileCalls = files,
): Promise<void> {
    const target = await fs.realpath(path).catch(() => path);
    const there = await fs.lstat(target).catch(() => undefined);

    // A file with a second name, or what is no file, keeps its place on disk.
    if (there !== undefined && (!there.isFile() || there.nlink > 1)) {
        return fs.writeFile(target, content);
    }

    const beside = join(dirname(target), `.${basename(target).slice(0, 100)}.${randomUUID()}.tmp`);

    aside(beside, true);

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

        await fs.writeFile(target, content);
    } finally {
        aside(beside, false);
    }
}
