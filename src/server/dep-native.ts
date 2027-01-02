/**
 * Prebuilt N-API native addons of machine builds: the binary check before a build keeps one (`checkNativeBinary`), and
 * `host.loadNativeAddon(web, addonName)`, which loads one only after its SHA-256 matches the module's approved
 * `BuildReceipt`. An addon's sidecar libraries (`libraries`) stay beside it and are checked by their SHA-256 too, before
 * the addon loads. Node cannot unload a loaded library: when a module's server addon changes its bytes (an update or an
 * Undo), the old one stays loaded, and Pi Pocket says "Restart required" until the server restarts. A change with the
 * same addon bytes needs no restart. An agent facet runs in its own process, which ends on reload: it loads with
 * `loadVerifiedAddon` and needs no restart.
 */
import { constants } from "node:os";
import { join, resolve } from "node:path";
import type { BuildReceipt, SupportedPlatformArch } from "./api/dep-builder.ts";
import type { PocketApp } from "./app.ts";
import { HttpError } from "./errors.ts";
import type { ExtensionWeb } from "./host.ts";
import { digestOf, sha256 } from "./dep-lockfile.ts";
import {
    artifactFolder,
    checkReceipt,
    isApproved,
    liveReceipt,
    readNoFollow,
    receiptBytes,
    receiptIn,
} from "./dep-receipt.ts";

const bad = (message: string) => new HttpError(400, message);

/** All native addons of one build together. */
export const NATIVE_LIMIT = 128 * 1024 * 1024;

const CPU = { arm64: 0x0100000c, x64: 0x01000007 } as const;
const ELF_MACHINE = { x64: 62, arm64: 183 } as const;

/**
 * Check that `bytes` is a native addon for `platform`: the binary format and CPU of that platform (Mach-O, ELF, or PE),
 * a shared library, and an N-API module (it registers with `napi_register_module_v1` or `napi_module_register`). A
 * sidecar library (`napi` false) needs only the format, the CPU and the shared library. Throws in words for the owner.
 * This reads headers; it does not prove what the code does.
 */
export function checkNativeBinary(
    bytes: Buffer,
    platform: SupportedPlatformArch,
    what: string,
    napi = true,
): void {
    const [os, arch] = platform.split("-") as ["darwin" | "linux" | "win32", "arm64" | "x64"];
    const refuse = (why: string) =>
        bad(`${what} is not a native ${napi ? "addon" : "library"} for ${platform}: ${why}.`);

    if (bytes.length < 64) {
        throw refuse("too small");
    }

    if (os === "darwin") {
        const magic = bytes.readUInt32LE(0);

        if (magic === 0xfeedfacf) {
            if (bytes.readUInt32LE(4) !== CPU[arch]) {
                throw refuse("built for another CPU");
            }

            const type = bytes.readUInt32LE(12);

            if (type !== 6 && type !== 8) {
                throw refuse("not a Mach-O library or bundle");
            }
        } else if (bytes.readUInt32BE(0) === 0xcafebabe || bytes.readUInt32BE(0) === 0xcafebabf) {
            const count = bytes.readUInt32BE(4);
            const wide = bytes.readUInt32BE(0) === 0xcafebabf;
            const size = wide ? 32 : 20;

            if (count === 0 || count > 16 || 8 + count * size > bytes.length) {
                throw refuse("a damaged universal binary");
            }

            const cpus = Array.from({ length: count }, (_, i) => bytes.readUInt32BE(8 + i * size));

            if (!cpus.includes(CPU[arch])) {
                throw refuse("a universal binary without this CPU");
            }
        } else {
            throw refuse("not a Mach-O file");
        }
    } else if (os === "linux") {
        if (bytes.readUInt32BE(0) !== 0x7f454c46 || bytes[4] !== 2 || bytes[5] !== 1) {
            throw refuse("not a 64-bit little-endian ELF file");
        }

        if (bytes.readUInt16LE(16) !== 3) {
            throw refuse("not an ELF shared object");
        }

        if (bytes.readUInt16LE(18) !== ELF_MACHINE[arch]) {
            throw refuse("built for another CPU");
        }
    } else {
        const pe = bytes.readUInt16LE(0) === 0x5a4d ? bytes.readUInt32LE(0x3c) : -1;

        if (pe < 0 || pe + 24 > bytes.length || bytes.readUInt32BE(pe) !== 0x50450000) {
            throw refuse("not a PE file");
        }

        if (bytes.readUInt16LE(pe + 4) !== 0x8664) {
            throw refuse("built for another CPU");
        }

        if ((bytes.readUInt16LE(pe + 22) & 0x2000) === 0) {
            throw refuse("not a DLL");
        }
    }

    if (
        napi &&
        !bytes.includes("napi_register_module_v1") &&
        !bytes.includes("napi_module_register")
    ) {
        throw refuse("not an N-API module (it does not register with napi_register_module_v1)");
    }
}

type NativeItem = BuildReceipt["nativeAddons"][string];

/**
 * What a loaded addon is: its SHA-256, or, with sidecar libraries, the digest of its own and theirs. A change of any of
 * them loads new code, which Node cannot unload: it needs a restart.
 */
export const nativeIdentity = (item: NativeItem): string =>
    item.libraries === undefined
        ? item.sha256
        : digestOf({
              addon: item.sha256,
              libraries: Object.fromEntries(
                  Object.entries(item.libraries).map(([path, each]) => [path, each.sha256]),
              ),
          });

/**
 * The path of an approved, unchanged native addon of `module`, checked against its live receipt, with each of its
 * sidecar libraries.
 */
export function verifiedAddon(
    directory: string,
    module: string,
    addonName: string,
    receipt: BuildReceipt | undefined = liveReceipt(directory, module),
): { path: string; sha256: string; identity: string; buildDigest: string } {
    const missing = () =>
        new HttpError(404, `${module} has no approved native addon ${JSON.stringify(addonName)}.`);

    if (receipt === undefined) {
        throw missing();
    }

    checkReceipt(receipt, module);

    const item = Object.hasOwn(receipt.nativeAddons, addonName)
        ? receipt.nativeAddons[addonName]
        : undefined;

    if (item === undefined) {
        throw missing();
    }

    if (!isApproved(directory, receipt)) {
        throw new HttpError(409, `The build of ${module} was not approved by the owner.`);
    }

    const folder = artifactFolder(directory, module, receipt.buildDigest);
    const kept = readNoFollow(join(folder, "receipt.json"), 1024 * 1024);

    if (!kept.equals(receiptBytes(receipt))) {
        throw new HttpError(409, `The kept build of ${module} has another receipt.`);
    }

    const changed = (what: string) =>
        new HttpError(
            409,
            `${what} of ${module} changed on disk. It does not load. Build it again.`,
        );
    const path = resolve(folder, ...item.relativePath.split("/"));
    const bytes = readNoFollow(path, NATIVE_LIMIT);

    if (bytes.length !== item.bytes || sha256(bytes) !== item.sha256) {
        throw changed(`The native addon ${addonName}`);
    }

    // The libraries load with the addon, by the OS: each must be the approved bytes first.
    for (const [name, library] of Object.entries(item.libraries ?? {})) {
        const found = readNoFollow(
            resolve(folder, ...library.relativePath.split("/")),
            NATIVE_LIMIT,
        );

        if (found.length !== library.bytes || sha256(found) !== library.sha256) {
            throw changed(`The library ${name} of the native addon ${addonName}`);
        }
    }

    return {
        path,
        sha256: item.sha256,
        identity: nativeIdentity(item),
        buildDigest: receipt.buildDigest,
    };
}

/** Load a verified addon in this process (an agent facet's worker uses this too). */
export function loadVerifiedAddon<T = unknown>(
    directory: string,
    module: string,
    addonName: string,
): T {
    const { path } = verifiedAddon(directory, module, addonName);
    const holder = { exports: {} as T };

    process.dlopen(holder, path, constants.dlopen.RTLD_NOW);

    return holder.exports;
}

/** The server process's loaded addons, and the modules that need a restart. */
export class NativeAddons {
    /** By `module\0addon\0identity`; `sha256` holds the identity (`nativeIdentity`). */
    readonly #loaded = new Map<string, { sha256: string; exports: unknown }>();
    readonly #restart = new Set<string>();
    /** Receipts of versions that go live now, before their files do (the builder's own activation). */
    readonly #staging = new Map<string, BuildReceipt>();
    readonly #directory: string;
    readonly #notice: (message: string) => void;

    constructor(directory: string, notice: (message: string) => void) {
        this.#directory = directory;
        this.#notice = notice;
    }

    /** While `module`'s new version sets up, its addons come from `receipt`. Returns how to stop. */
    staging(module: string, receipt: BuildReceipt): () => void {
        this.#staging.set(module, receipt);

        return () => {
            if (this.#staging.get(module) === receipt) {
                this.#staging.delete(module);
            }
        };
    }

    /**
     * Load `module`'s addon after its check. Each exact build loads once: an update loads the new library beside the
     * old one, which Node cannot unload, so a second build of one addon in this process flags "Restart required".
     */
    load<T>(module: string, addonName: string, staged?: ReadonlyMap<string, Uint8Array>): T {
        const { path, identity: digest } = verifiedAddon(
            this.#directory,
            module,
            addonName,
            this.#staging.get(module) ??
                (staged === undefined ? undefined : receiptIn(staged, module)) ??
                liveReceipt(this.#directory, module),
        );
        const key = `${module}\0${addonName}\0${digest}`;
        const loaded = this.#loaded.get(key);

        if (loaded !== undefined) {
            return loaded.exports as T;
        }

        const holder = { exports: {} as T };

        process.dlopen(holder, path, constants.dlopen.RTLD_NOW);

        if ([...this.#loaded.keys()].some((each) => each.startsWith(`${module}\0${addonName}\0`))) {
            this.#flag(module);
        }

        this.#loaded.set(key, { sha256: digest, exports: holder.exports });

        return holder.exports;
    }

    /**
     * A version of `module` went live with `receipt`: when it changed the bytes of a loaded addon or of its libraries,
     * the server needs a restart. The same bytes need none.
     */
    published(module: string, receipt: BuildReceipt | undefined): void {
        for (const [key, loaded] of this.#loaded) {
            const [owner, addon] = key.split("\0") as [string, string];

            const item = receipt?.nativeAddons[addon];

            if (
                owner === module &&
                (item === undefined || nativeIdentity(item) !== loaded.sha256)
            ) {
                this.#flag(module);

                return;
            }
        }
    }

    /** Whether a server-loaded addon of `module` is in this process (its update or Undo needs a restart). */
    holds(module: string): boolean {
        return [...this.#loaded.keys()].some((key) => key.startsWith(`${module}\0`));
    }

    /** Whether `module` changed a loaded addon's bytes, and the server must restart to run the new ones. */
    needsRestart(module: string): boolean {
        return this.#restart.has(module);
    }

    get restartRequired(): string[] {
        return [...this.#restart].sort();
    }

    #flag(module: string): void {
        if (!this.#restart.has(module)) {
            this.#restart.add(module);
            this.#notice(
                `Restart required: ${module} changed its native addon, and Node cannot unload the old one. Restart the server.`,
            );
        }
    }
}

/** `host.loadNativeAddon(web, addonName)`: `web` names the calling module, as `app.webs.identity` reads it. */
export function nativeAddonLoader(
    app: PocketApp,
): <T = unknown>(web: ExtensionWeb, addonName: string) => T {
    return <T>(web: ExtensionWeb, addonName: string): T => {
        const builder = app.depth.depBuilder;

        if (builder === undefined) {
            throw new HttpError(501, "Machine builds are off.");
        }

        if (typeof addonName !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(addonName)) {
            throw bad("Give the name of a native addon from piPocket.build.nativeAddons.");
        }

        const module = app.webs.identity(web);

        return builder.native.load<T>(
            module,
            addonName,
            // A version that sets up before its files are live (an Undo) loads the addon of the receipt it brings.
            app.webs.stagedFiles(web),
        );
    };
}
