/**
 * Shared no-follow, bounded-read, and exclusive 0600 write primitives for private server storage.
 */
import {
    closeSync,
    constants as fsConstants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    openSync,
    readSync,
    rmSync,
    writeSync,
} from "node:fs";
import { openNoFollowSync } from "./no-follow.ts";

export const POSIX = process.platform !== "win32";

export function errnoCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Read at most `maxBytes` from an already-opened fd; invoke `onOversize` if larger. */
export function readBoundedFd(fd: number, maxBytes: number, onOversize: () => never): Buffer {
    const chunks: Buffer[] = [];
    const scratch = Buffer.allocUnsafe(Math.min(4096, maxBytes + 1));
    let total = 0;

    for (;;) {
        const read = readSync(fd, scratch, 0, scratch.length, null);

        if (read === 0) {
            break;
        }

        total += read;

        if (total > maxBytes) {
            onOversize();
        }

        chunks.push(Buffer.from(scratch.subarray(0, read)));
    }

    return Buffer.concat(chunks, total);
}

/** Create a file exclusively with mode 0600 on one fd, write all bytes, and fsync. */
export function writeExclusivePrivateFd(
    filePath: string,
    payload: Buffer,
    onNotRegularFile: () => never,
): void {
    const flags =
        fsConstants.O_WRONLY |
        fsConstants.O_CREAT |
        fsConstants.O_EXCL |
        (fsConstants.O_NOFOLLOW ?? 0);
    const fd = openSync(filePath, flags, 0o600);

    try {
        const stat = fstatSync(fd);

        if (!stat.isFile()) {
            onNotRegularFile();
        }

        if (POSIX) {
            fchmodSync(fd, 0o600);
        }

        let offset = 0;

        while (offset < payload.length) {
            offset += writeSync(fd, payload, offset, payload.length - offset);
        }

        fsyncSync(fd);
    } catch (error) {
        try {
            closeSync(fd);
        } catch {
            // Ignore close failure while unwinding.
        }

        rmSync(filePath, { force: true });

        throw error;
    }

    closeSync(fd);
}

/** Sync a verified private directory on POSIX where supported so renames/links are durable. */
export function fsyncDirBestEffort(dir: string): void {
    if (!POSIX) {
        return;
    }

    const dirFd = openNoFollowSync(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));

    try {
        fsyncSync(dirFd);
    } catch (error) {
        const code = errnoCode(error);

        if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "ENOSYS") {
            throw error;
        }
    } finally {
        closeSync(dirFd);
    }
}
