/**
 * Process-wide single loader for `onnxruntime-node`.
 *
 * On Linux (and macOS), `onnxruntime-node` dynamically links against `libonnxruntime.so.1` with
 * versioned symbols tied to its exact minor release (e.g., `VERS_1.30.0` vs `VERS_1.31.1`). If two
 * features (Pulse Nano and LANCET Guard) `dlopen` two different `onnxruntime-node` installs in the
 * same Node.js process, the dynamic linker reuses the first `libonnxruntime.so.1` by SONAME and
 * rejects the second addon with a symbol-version error. Sharing the first loaded `onnxruntime-node`
 * module process-wide prevents that collision completely and avoids loading ONNX Runtime twice.
 */
import { pathToFileURL } from "node:url";

let shared: Promise<unknown> | undefined;
let loadedFrom: string | undefined;

/**
 * Load `onnxruntime-node` from `resolvedPath` once per process and return that same module to
 * every subsequent caller (Pulse Nano, LANCET Guard, etc.). Resets cleanly if a load fails.
 */
export function loadSharedOnnxRuntime(resolvedPath: string): Promise<unknown> {
    if (shared !== undefined) {
        return shared;
    }

    const pending = import(pathToFileURL(resolvedPath).href);

    shared = pending;
    loadedFrom = resolvedPath;
    pending.catch(() => {
        if (shared === pending) {
            shared = undefined;
            loadedFrom = undefined;
        }
    });

    return pending;
}

/** Path the shared `onnxruntime-node` module was loaded from, if any (for diagnostics and tests). */
export function sharedOnnxRuntimePath(): string | undefined {
    return loadedFrom;
}

/** Test-only reset for isolated unit tests. */
export function resetSharedOnnxRuntimeForTest(): void {
    shared = undefined;
    loadedFrom = undefined;
}
