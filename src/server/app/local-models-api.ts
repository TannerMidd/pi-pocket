/**
 * `host.installOnnxRuntime`: the ONNX runtime for a module's local model. Core keeps what is installed and where: the
 * version that Pi Pocket pins, with no install scripts, in the model's own folder, for the owner who asks now.
 */
import { join } from "node:path";
import { hasOnnxRuntime } from "../api/local-models.ts";
import type { PocketApp } from "../app.ts";
import type { OnnxRuntimeInstall, WebRequest } from "../host.ts";
import { installStagedNpmPackages, ONNX_RUNTIME_NODE_VERSION } from "../onnx-runtime.ts";

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** The folders of core's own models: their runtimes have more in them, and core installs those. */
const CORE = new Set(["lancet-guard", "pulse-nano", "pulse-nano-runtime"]);

export async function installOnnxRuntime(
    app: Pick<PocketApp, "dataDir"> & { readonly webs: Pick<PocketApp["webs"], "request"> },
    request: WebRequest,
    { name, feature, signal }: OnnxRuntimeInstall,
    npmCli?: string,
): Promise<string> {
    app.webs.request(request, "owner");

    if (typeof name !== "string" || !NAME.test(name) || CORE.has(name)) {
        throw new Error(
            "host.installOnnxRuntime: name is 1 to 40 lowercase letters, digits, and -, and not a model of Pi Pocket's own",
        );
    }

    const target = join(app.dataDir, "models", name, "runtime");

    await installStagedNpmPackages({
        target,
        packageName: `pocket-${name}-runtime`,
        packages: [`onnxruntime-node@${ONNX_RUNTIME_NODE_VERSION}`],
        signal,
        failure: `Installing ${feature} ONNX runtime`,
        parentIsLink: `the ${feature} models folder is a symbolic link`,
        targetIsLink: `the ${feature} runtime folder is a symbolic link`,
        verify: (folder) => {
            if (!hasOnnxRuntime(folder)) {
                throw new Error("onnxruntime-node could not be resolved after install");
            }
        },
        ...(npmCli === undefined ? {} : { npmCli }),
    });

    return target;
}
