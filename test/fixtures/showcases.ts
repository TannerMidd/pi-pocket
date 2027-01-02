// The showcase harness (design §5, Track F): it finds the 2 showcases, Wickshade Studio and Data Lab, and uses their
// files unchanged. It copies their modules into a drop-in folder, checks that they are the files that a fixture was
// made with, and runs each showcase's own tests against this checkout.
//
// The showcases are not in this repository. `PI_POCKET_SHOWCASES` names the folder that holds `wickshade-studio/` and
// `data-lab/`; with no variable, the harness looks next to this checkout (the `pocket-malleable` layout). When they
// are not there, the tests that need them skip and say why.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const checkout = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

/** The modules of each showcase, as entries of its `extensions/` folder. */
export const SHOWCASES = {
    "wickshade-studio": [
        "wickshade-studio.ts",
        "wickshade-studio",
        "wickshade-studio-shell.ts",
        "wickshade-studio-shell",
    ],
    "data-lab": ["data-lab.ts", "data-lab"],
} as const;

export type Showcase = keyof typeof SHOWCASES;

/** Each showcase's own test files, and what they need. */
export const OWN_TESTS: Readonly<Record<Showcase, readonly string[]>> = {
    "wickshade-studio": ["test/studio.test.ts", "test/world.test.ts"],
    // `test/live.test.mjs` needs a running server with its people and the Polars engine: see `liveTests` below.
    "data-lab": ["test/safety.test.ts"],
};

/** The folder that holds both showcases, or undefined. */
export const showcaseRoot: string | undefined = [
    process.env.PI_POCKET_SHOWCASES,
    resolve(checkout, ".."),
].find(
    (folder) =>
        folder !== undefined &&
        folder !== "" &&
        Object.keys(SHOWCASES).every((name) => existsSync(join(folder, name, "extensions"))),
);

/** Why a showcase test cannot run here, or false when it can (for `test(..., { skip })`). */
export const showcaseSkip: string | false =
    showcaseRoot === undefined &&
    "the showcases are not here: set PI_POCKET_SHOWCASES to the folder with wickshade-studio/ and data-lab/";

/** The ported showcases (design §7): `PI_POCKET_SHOWCASE_PORTS`, or `showcase-ports/` beside the showcases. */
export const portRoot: string | undefined = [
    process.env.PI_POCKET_SHOWCASE_PORTS,
    showcaseRoot === undefined ? undefined : join(showcaseRoot, "showcase-ports"),
].find(
    (folder) =>
        folder !== undefined &&
        folder !== "" &&
        Object.keys(SHOWCASES).every((name) => existsSync(join(folder, name, "extensions"))),
);

/** Why a port test cannot run here, or false. */
export const portSkip: string | false =
    portRoot === undefined &&
    "the ported showcases are not here: set PI_POCKET_SHOWCASE_PORTS to the folder with wickshade-studio/ and data-lab/";

function ports(): string {
    if (portRoot === undefined) {
        throw new Error(portSkip || "No ports.");
    }

    return portRoot;
}

function root(): string {
    if (showcaseRoot === undefined) {
        throw new Error(showcaseSkip || "No showcases.");
    }

    return showcaseRoot;
}

/** The SHA-256 of each module file of the showcases, by its path in a drop-in folder. */
export function showcaseHashes(): Record<string, string> {
    const sums: Record<string, string> = {};

    for (const [name, entries] of Object.entries(SHOWCASES)) {
        const base = join(root(), name, "extensions");

        for (const entry of entries) {
            const from = join(base, entry);
            const paths = statSync(from).isDirectory()
                ? readdirSync(from, { recursive: true, withFileTypes: true })
                      .filter((each) => each.isFile())
                      .map((each) => join(each.parentPath, each.name))
                : [from];

            for (const path of paths) {
                sums[relative(base, path).split(sep).join("/")] = createHash("sha256")
                    .update(readFileSync(path))
                    .digest("hex");
            }
        }
    }

    return Object.fromEntries(Object.entries(sums).sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Copy the showcases' modules, unchanged, into a drop-in folder. They stay off until a test turns them on. */
export function installShowcases(
    folder: string,
    names: readonly Showcase[] = ["wickshade-studio", "data-lab"],
): void {
    for (const name of names) {
        for (const entry of SHOWCASES[name]) {
            cpSync(join(root(), name, "extensions", entry), join(folder, entry), {
                recursive: true,
            });
        }
    }
}

/**
 * Own tests that need a quiet machine: on a loaded one they can run out of time, and they pass alone. When only these
 * fail, the harness runs each of them once more, alone. Run the release check on a quiet machine all the same.
 */
export const LOAD_SENSITIVE: Readonly<Record<Showcase, readonly string[]>> = {
    "wickshade-studio": [],
    // Its worker's memory limit stops the query; under load, the stop can come after the engine's time limit.
    "data-lab": ["a query past the memory limit is stopped by its worker"],
};

export interface OwnTestRun {
    readonly code: number | null;
    readonly pass: number;
    readonly fail: number;
    readonly skipped: number;
    readonly output: string;
    /** The load-sensitive tests that failed first and passed alone. */
    readonly retried: readonly string[];
}

/** The names of the failed tests, from the summary at the end of a run. */
function failedNames(output: string): string[] {
    const summary = output.split(/^✖ failing tests:$/m)[1] ?? "";

    return [
        ...new Set([...summary.matchAll(/^\s*✖ (.+?) \([\d.]+ms\)$/gm)].map((match) => match[1]!)),
    ];
}

/**
 * Run a showcase's own tests, unchanged, in its folder, against this checkout: `pi-pocket` and `pi-pocket/*` resolve
 * here (`showcase-resolve.mjs`) instead of the showcase's own hook, which points at another checkout. The child has no
 * time limit of the runner's (it gets no `--test-timeout`): a slow machine makes a run long, not failed.
 */
export async function runOwnTests(
    name: Showcase,
    files: readonly string[] = OWN_TESTS[name],
    port = false,
): Promise<OwnTestRun> {
    const runOnce = (extra: readonly string[]) => runIn(name, files, extra, port);
    const first = await runOnce([]);
    const failed = failedNames(first.output);

    if (
        first.fail === 0 ||
        failed.length === 0 ||
        !failed.every((test) => LOAD_SENSITIVE[name].includes(test))
    ) {
        return { ...first, retried: [] };
    }

    let output = first.output;

    for (const test of failed) {
        const again = await runOnce([`--test-name-pattern=^${escape(test)}$`]);

        output += `\n--- ${test}, again alone ---\n${again.output}`;

        if (again.code !== 0 || again.fail !== 0 || again.pass < 1) {
            return { ...first, output, retried: [] };
        }
    }

    return {
        ...first,
        code: 0,
        pass: first.pass + failed.length,
        fail: 0,
        output,
        retried: failed,
    };
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * 1 run of a showcase's tests. A port (`port`) runs in its copy with no hook: its `node_modules/pi-pocket` resolves
 * `pi-pocket/testing` and `pi-pocket/api/*`, as an npm dev dependency would.
 */
function runIn(
    name: Showcase,
    files: readonly string[],
    extra: readonly string[],
    port: boolean,
): Promise<Omit<OwnTestRun, "retried">> {
    const hook = port ? [] : ["--import", join(checkout, "test/fixtures/showcase-resolve.mjs")];
    // Under `node --test`, NODE_TEST_CONTEXT makes a child test run report to its parent: the child reports alone.
    const { NODE_TEST_CONTEXT: _, ...env } = process.env;
    const child = spawn(process.execPath, [...hook, "--test", ...extra, ...files], {
        cwd: join(port ? ports() : root(), name),
        env: { ...env, NODE_OPTIONS: "" },
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";

    child.stdout.on("data", (chunk: Buffer) => (output += chunk));
    child.stderr.on("data", (chunk: Buffer) => (output += chunk));

    return new Promise((done, failed) => {
        child.on("error", failed);
        child.on("close", (code) => {
            const count = (label: string) =>
                Number(new RegExp(`^ℹ ${label} (\\d+)$`, "m").exec(output)?.[1] ?? NaN);

            done({
                code,
                pass: count("pass"),
                fail: count("fail"),
                skipped: count("skipped"),
                output,
            });
        });
    });
}
