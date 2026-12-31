/**
 * Where an owned store lives (Tier B, depth Track 2): `<dataDir>/extension-stores/<module>/store.sqlite`, one folder per
 * module, so that a backup, an export, or a removal is one folder. The folders are the owner's only (`0o700`), and no
 * part of the path may be a link: a link could point the writer at another file.
 */
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { HttpError } from "./errors.ts";

/** The folder of every owned store, in the data folder. */
export const STORES_FOLDER = "extension-stores";
/** The store file in a module's folder. */
export const STORE_FILE = "store.sqlite";
/** A module's snapshots, in its folder. */
export const SNAPSHOTS_FOLDER = ".snapshots";

/** A module name as the loader makes it (`extension-web.ts`). */
const MODULE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
/** Device names that Windows reserves in every folder, with or without an extension. */
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/** Refuses a module name that cannot name a store folder on every system. */
export function checkStoreModule(module: string): void {
    if (!MODULE.test(module) || RESERVED.test(module) || /[. ]$/.test(module)) {
        throw new HttpError(
            400,
            `${module} cannot have an owned store: choose another module name.`,
        );
    }
}

export function storesFolder(dataDir: string): string {
    return join(dataDir, STORES_FOLDER);
}

export function storeFolder(dataDir: string, module: string): string {
    checkStoreModule(module);

    return join(storesFolder(dataDir), module);
}

export function storeFile(dataDir: string, module: string): string {
    return join(storeFolder(dataDir, module), STORE_FILE);
}

export function snapshotsFolder(dataDir: string, module: string): string {
    return join(storeFolder(dataDir, module), SNAPSHOTS_FOLDER);
}

/** A folder that is there, is no link, and is the owner's only. */
function ownFolder(path: string): void {
    mkdirSync(path, { recursive: true, mode: 0o700 });

    if (!lstatSync(path).isDirectory()) {
        throw new HttpError(409, `${path} is not a folder: an owned store does not follow links.`);
    }
}

/** Refuses a path whose last part is a link (the store file and its `-wal` and `-shm` files). */
export function noLink(path: string): void {
    try {
        if (lstatSync(path).isSymbolicLink()) {
            throw new HttpError(409, `${path} is a link: an owned store does not follow links.`);
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
}

/**
 * Makes the module's folder and its snapshots folder, and gives the store file's canonical path: the key of the
 * single-writer registry. Two module names that one disk takes for the same folder (`Notes`, `notes`) give one path.
 */
export function prepareStoreFolder(dataDir: string, module: string): string {
    const stores = storesFolder(dataDir);
    const folder = storeFolder(dataDir, module);

    ownFolder(stores);
    ownFolder(folder);
    ownFolder(join(folder, SNAPSHOTS_FOLDER));

    const file = join(folder, STORE_FILE);

    for (const path of [file, `${file}-wal`, `${file}-shm`]) {
        noLink(path);
    }

    return join(realpathSync.native(folder), STORE_FILE);
}
