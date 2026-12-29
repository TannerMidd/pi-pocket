// The design-system.md file is bounded UTF-8 text. A write never follows a symlink to the file itself and replaces it atomically:
// the new bytes go to a temporary file next to it, and a rename puts them in place. A read never follows a symlink either.
import { randomUUID } from "node:crypto";
import {
    closeSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    readSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { boundedText } from "./tokens-base.ts";
import { SYSTEM_FILE, MAX_BYTES } from "../api/design.ts";
import { openNoFollowSync } from "../no-follow.ts";
export { boundedText, utf8Cut } from "./tokens-base.ts";

export { SYSTEM_FILE, MAX_BYTES } from "../api/design.ts";
const file = (cwd: string) => join(cwd, SYSTEM_FILE);

function systemDirectory(cwd: string): boolean {
    try {
        const info = lstatSync(join(cwd, ".pi"));

        if (!info.isDirectory() || info.isSymbolicLink()) {
            throw new Error("The project's .pi folder must be a directory, not a symlink.");
        }

        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return false;
        }

        throw error;
    }
}

/** The file's text, bounded, or undefined when there is no file. It never follows a symlink to the file. */
export function readDesignSystemText(
    cwd: string,
): { text: string; truncated: boolean } | undefined {
    if (!systemDirectory(cwd)) {
        return undefined;
    }

    const path = file(cwd);
    let stats;

    try {
        stats = lstatSync(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return undefined;
        }

        throw error;
    }

    if (!stats.isFile()) {
        throw new Error(
            `${SYSTEM_FILE} must be a regular file, not a directory, device, or symlink.`,
        );
    }

    // `openNoFollowSync` closes the window between the lstat and this open, where a symlink could appear.
    const fd = openNoFollowSync(path);

    try {
        if (!fstatSync(fd).isFile()) {
            throw new Error(`${SYSTEM_FILE} must be a regular file.`);
        }

        // Read at most the limit, so a stray large file is no more work than a bounded one.
        const head = Buffer.alloc(MAX_BYTES + 4);
        let size = 0;

        while (size < head.length) {
            const read = readSync(fd, head, size, head.length - size, null);

            if (read <= 0) {
                break;
            }

            size += read;
        }

        if (size === 0) {
            return { text: "", truncated: false };
        }

        return boundedText(head.subarray(0, size), MAX_BYTES);
    } finally {
        closeSync(fd);
    }
}

/** Replaces the file with `content`, atomically, and returns its size in bytes. */
export function writeDesignSystemText(cwd: string, content: string): number {
    const bytes = Buffer.from(content, "utf8");

    if (bytes.length > MAX_BYTES) {
        throw new Error(
            `The design system is bounded text: ${MAX_BYTES} bytes at most (16 KB); the text is ${bytes.length}. Cut the design system down, or move components and rules into separate project files that the design system names.`,
        );
    }

    if (!systemDirectory(cwd)) {
        mkdirSync(join(cwd, ".pi"), { recursive: true });
    }

    systemDirectory(cwd);
    // A fresh name each time: only this write's temporary file, and none of an earlier one under the same name.
    const temp = join(cwd, ".pi", `.${randomUUID()}.tmp`);

    try {
        writeFileSync(temp, bytes, { flag: "wx" });
        // A rename replaces the final name whole on one file system: if the target was a symlink, the file takes its
        // place and no write ever follows the link.
        renameSync(temp, file(cwd));
    } finally {
        // The rename already removed it; a failed call may have left it there.
        rmSync(temp, { force: true });
    }

    return bytes.length;
}
