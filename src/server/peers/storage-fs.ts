/**
 * Internal verified private directory and no-follow file storage helpers shared across
 * `identity.ts`, `links.ts`, `replay-store.ts`, and `audit.ts` under `<dataDir>/x.pocket-peers/`.
 */
import { randomBytes } from "node:crypto";
import {
    closeSync,
    constants as fsConstants,
    fchmodSync,
    fstatSync,
    fsyncSync,
    lstatSync,
    mkdirSync,
    openSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    type Stats,
    writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { openNoFollowSync } from "../no-follow.ts";
import { PEER_STORAGE_DIR, PeerProtocolError, type PeerProtocolErrorCode } from "./limits.ts";

export const POSIX = process.platform !== "win32";

export function errnoCode(error: unknown): string | undefined {
    return (error as NodeJS.ErrnoException | undefined)?.code;
}

function failStorage(code: PeerProtocolErrorCode, message: string): never {
    throw new PeerProtocolError(code, 503, message);
}

/** Open a real directory with `O_NOFOLLOW | O_DIRECTORY` on POSIX and run `fn(fd)`. */
function withVerifiedPosixDirFd(
    dir: string,
    errorCode: PeerProtocolErrorCode,
    fn: (fd: number) => void,
): void {
    let dirFd: number;

    try {
        dirFd = openNoFollowSync(dir, fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY ?? 0));
    } catch {
        failStorage(errorCode, "Peer storage directory could not be opened safely.");
    }

    try {
        const stat = fstatSync(dirFd);

        if (!stat.isDirectory()) {
            failStorage(errorCode, "Peer storage path is not a directory.");
        }

        fn(dirFd);
    } finally {
        closeSync(dirFd);
    }
}

/** Verify an existing `<dataDir>/x.pocket-peers` directory is real, confined, and private. */
export function verifyExistingPeerDir(
    dataDir: string,
    errorCode: PeerProtocolErrorCode = "STORAGE_DAMAGED",
): "ok" | "missing" {
    const peerDir = join(dataDir, PEER_STORAGE_DIR);

    for (const target of [dataDir, peerDir]) {
        let stat;

        try {
            stat = lstatSync(target);
        } catch (error) {
            if (errnoCode(error) === "ENOENT") {
                return "missing";
            }

            failStorage(errorCode, "Peer storage directory is unreadable.");
        }

        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            failStorage(errorCode, "Peer storage directory must be a real directory.");
        }
    }

    if (realpathSync(peerDir) !== join(realpathSync(dataDir), PEER_STORAGE_DIR)) {
        failStorage(errorCode, "Peer storage directory is not confined to dataDir.");
    }

    if (POSIX) {
        withVerifiedPosixDirFd(peerDir, errorCode, (dirFd) => {
            if ((fstatSync(dirFd).mode & 0o077) !== 0) {
                failStorage(errorCode, "Peer storage directory has insecure permissions.");
            }
        });
    }

    return "ok";
}

/**
 * Ensure `<dataDir>/x.pocket-peers` exists as a confined, non-symlink 0700 directory without
 * altering permissions on any pre-existing directory or following symlinks.
 */
export function ensureVerifiedPeerDir(
    dataDir: string,
    errorCode: PeerProtocolErrorCode = "STORAGE_DAMAGED",
): string {
    const peerDir = join(dataDir, PEER_STORAGE_DIR);

    try {
        const stat = lstatSync(dataDir);

        if (stat.isSymbolicLink() || !stat.isDirectory()) {
            failStorage(errorCode, "Peer data directory must be a real directory.");
        }
    } catch (error) {
        if (error instanceof PeerProtocolError) {
            throw error;
        }

        if (errnoCode(error) !== "ENOENT") {
            failStorage(errorCode, "Peer data directory is inaccessible.");
        }

        mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    }

    if (verifyExistingPeerDir(dataDir, errorCode) === "ok") {
        return peerDir;
    }

    try {
        mkdirSync(peerDir, { mode: 0o700 });
    } catch (error) {
        if (errnoCode(error) !== "EEXIST") {
            failStorage(errorCode, "Could not create peer storage directory.");
        }
    }

    if (verifyExistingPeerDir(dataDir, errorCode) !== "ok") {
        failStorage(errorCode, "Peer storage directory failed verification.");
    }

    return peerDir;
}

/** Assert an already-opened fd is a regular file with private POSIX permissions (0600-compatible). */
export function assertPrivateRegularFd(
    fd: number,
    errorCode: PeerProtocolErrorCode,
    label: string,
): Stats {
    const stat = fstatSync(fd);

    if (!stat.isFile()) {
        failStorage(errorCode, `${label} must be a regular file.`);
    }

    if (POSIX && ((stat.mode & 0o077) !== 0 || (stat.mode & 0o400) === 0)) {
        failStorage(errorCode, `${label} has insecure permissions.`);
    }

    return stat;
}

/** Read at most `maxBytes` from a single already-opened file descriptor; fail closed if larger. */
export function readBoundedFd(
    fd: number,
    maxBytes: number,
    errorCode: PeerProtocolErrorCode,
    label: string,
): Buffer {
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
            failStorage(errorCode, `${label} exceeds maximum size.`);
        }

        chunks.push(Buffer.from(scratch.subarray(0, read)));
    }

    return Buffer.concat(chunks, total);
}

/**
 * Open and read a single bounded private file via `openNoFollowSync`.
 * Returns `undefined` when the file (or parent peer directory) does not exist.
 */
export function readBoundedPrivateFile(
    dataDir: string,
    fileName: string,
    maxBytes: number,
    errorCode: PeerProtocolErrorCode,
    label: string,
): Buffer | undefined {
    if (verifyExistingPeerDir(dataDir, errorCode) === "missing") {
        return undefined;
    }

    const filePath = join(dataDir, PEER_STORAGE_DIR, fileName);
    let fd: number;

    try {
        fd = openNoFollowSync(filePath);
    } catch (error) {
        if (errnoCode(error) === "ENOENT") {
            return undefined;
        }

        failStorage(errorCode, `${label} cannot be opened.`);
    }

    try {
        const stat = assertPrivateRegularFd(fd, errorCode, label);

        if (stat.size > maxBytes) {
            failStorage(errorCode, `${label} exceeds maximum size.`);
        }

        return readBoundedFd(fd, maxBytes, errorCode, label);
    } finally {
        closeSync(fd);
    }
}

/** Create a file exclusively with mode 0600 on one fd, write all bytes, and fsync. */
export function writeExclusivePrivateFd(
    filePath: string,
    payload: Buffer,
    errorCode: PeerProtocolErrorCode = "STORAGE_DAMAGED",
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
            failStorage(errorCode, "Target path is not a regular file.");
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

/**
 * Atomically replace a mutable private file inside `<dataDir>/x.pocket-peers/` using an
 * exclusively created, fsynced 0600 temp file and directory fsync. Refuses symlinked or insecure targets.
 */
export function atomicWritePrivateFile(
    dataDir: string,
    fileName: string,
    payload: Buffer,
    errorCode: PeerProtocolErrorCode = "STORAGE_DAMAGED",
): void {
    const peerDir = ensureVerifiedPeerDir(dataDir, errorCode);
    const filePath = join(peerDir, fileName);

    // Refuse if target already exists as a symlink or non-regular file, or has insecure mode.
    try {
        const stat = lstatSync(filePath);

        if (stat.isSymbolicLink() || !stat.isFile()) {
            failStorage(errorCode, `${fileName} must be a regular file.`);
        }

        if (POSIX && (stat.mode & 0o077) !== 0) {
            failStorage(errorCode, `${fileName} has insecure permissions.`);
        }
    } catch (error) {
        if (error instanceof PeerProtocolError) {
            throw error;
        }

        if (errnoCode(error) !== "ENOENT") {
            failStorage(errorCode, `${fileName} is inaccessible.`);
        }
    }

    const tmpPath = join(dirname(filePath), `.${fileName}.${randomBytes(8).toString("hex")}.tmp`);

    try {
        writeExclusivePrivateFd(tmpPath, payload, errorCode);
        renameSync(tmpPath, filePath);
        fsyncDirBestEffort(peerDir);
    } catch (error) {
        rmSync(tmpPath, { force: true });

        if (error instanceof PeerProtocolError) {
            throw error;
        }

        failStorage(errorCode, `Could not persist ${fileName}.`);
    }
}
