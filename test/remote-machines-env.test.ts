import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { FileError } from "@earendil-works/pi-durable/env";
import {
    createEnvConformance,
    type EnvConformanceAssertions,
} from "@earendil-works/pi-durable/testing";
import { quietMessage, withQuietLimit } from "../src/server/deadline.ts";
import { MachineConnections } from "../src/server/extensions/remote-machines/connections.ts";
import { findProcessesByMarker, posixShellSkipReason, stubSsh } from "./ssh-fixture.ts";

delete process.env.SSH_AUTH_SOCK;

const skip = posixShellSkipReason();

let tempRoot: string | undefined;
let stubHome: string | undefined;
let connections: MachineConnections | undefined;
let caseCounter = 0;

function assertPartialDeepEqual(actual: unknown, expected: unknown): void {
    if (expected === null || typeof expected !== "object") {
        assert.strictEqual(actual, expected);

        return;
    }

    assert.ok(actual !== null && typeof actual === "object", "expected an object");

    if (Array.isArray(expected)) {
        assert.ok(Array.isArray(actual), "expected an array");
        assert.strictEqual(actual.length, expected.length);

        for (let i = 0; i < expected.length; i++) {
            assertPartialDeepEqual(actual[i], expected[i]);
        }

        return;
    }

    for (const [key, value] of Object.entries(expected)) {
        assertPartialDeepEqual((actual as Record<string, unknown>)[key], value);
    }
}

const assertions: EnvConformanceAssertions = {
    ok(value, message) {
        if (message === undefined) {
            assert.ok(value);
        } else {
            assert.ok(value, message);
        }
    },
    strictEqual(actual, expected) {
        assert.strictEqual(actual, expected);
    },
    deepEqual(actual, expected) {
        assert.deepEqual(actual, expected);
    },
    partialDeepEqual(actual, expected) {
        assertPartialDeepEqual(actual, expected);
    },
    greaterThan(actual, expected) {
        assert.ok(actual > expected, `Expected ${actual} > ${expected}`);
    },
    async rejects(operation, messageIncludes) {
        await assert.rejects(operation, (error: unknown) => {
            assert.ok(error instanceof Error);
            assert.ok(
                error.message.includes(messageIncludes),
                `Expected ${JSON.stringify(error.message)} to include ${JSON.stringify(messageIncludes)}`,
            );

            return true;
        });
    },
};

before(async () => {
    if (skip !== undefined) {
        return;
    }

    tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-pocket-remote-env-")));
    stubHome = join(tempRoot, "stub-home");

    const stubProgram = stubSsh(tempRoot, stubHome);

    connections = new MachineConnections({
        configFile: join(tempRoot, "config", "ssh_config"),
        knownHostsFile: join(tempRoot, "config", "known_hosts"),
        ssh: stubProgram,
        machines: [{ id: "stub-box", host: "127.0.0.1" }],
    });

    // Assert HOME is isolated before any daemon deployment happens.
    assert.strictEqual(connections.remote("stub-box"), undefined);

    const earlyEnv = connections.env("stub-box", tempRoot);

    assert.strictEqual(earlyEnv.id, "pocket-remote:stub-box");
    assert.strictEqual(connections.remote("stub-box"), undefined);

    const detected = await connections.detectPlatform("stub-box");

    assert.strictEqual(detected.home, stubHome);
});

after(() => {
    connections?.close();

    if (tempRoot !== undefined) {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
});

test("MachineConnections validates machine ids and formats target fields", { skip }, () => {
    const configDir = join(tempRoot!, "target-check");
    const configFile = join(configDir, "ssh_config");
    const knownHostsFile = join(configDir, "known_hosts");
    const valid = new MachineConnections({
        configFile,
        knownHostsFile,
        ssh: "/tmp/ssh",
        machines: [{ id: "dev-box-01", host: "127.0.0.1" }],
    });

    assert.deepEqual(valid.target("dev-box-01"), {
        host: "dev-box-01",
        hostKeyAlias: "pocket-dev-box-01",
        configFile,
        knownHostsFile,
        ssh: "/tmp/ssh",
    });

    for (const bad of ["", "-leading", "Upper", "with space", "a_b", "a".repeat(33)]) {
        assert.throws(
            () =>
                new MachineConnections({
                    configFile,
                    knownHostsFile,
                    machines: [{ id: bad, host: "127.0.0.1" }],
                }),
            /Invalid id/,
            bad,
        );
    }
});

// T2: every case of pi-durable's env conformance suite against RemoteExecutionEnv via stub ssh.
const conformanceCases = createEnvConformance({
    assertions,
    listFiles: true,
    withEnv: async (use) => {
        const workDir = join(tempRoot!, `case-${++caseCounter}`);

        mkdirSync(workDir, { recursive: true });

        const env = connections!.env("stub-box", workDir);

        try {
            await use(env);
        } finally {
            await env.cleanup(BACKGROUND_CONTEXT);
        }
    },
});

describe("T2: env conformance", { skip }, () => {
    for (const item of conformanceCases) {
        test(
            item.name,
            item.timeoutMs === undefined ? {} : { timeout: item.timeoutMs },
            async () => {
                await item.run();
            },
        );
    }
});

test(
    "T3: remote FileError shares pi-durable identity and exact package versions match",
    { skip },
    async () => {
        const workDir = join(tempRoot!, "t3-work");

        mkdirSync(workDir, { recursive: true });

        const env = connections!.env("stub-box", workDir);
        const missing = await env.readTextFile("does-not-exist.txt", BACKGROUND_CONTEXT);

        assert.strictEqual(missing.ok, false);
        assert.ok(missing.error instanceof FileError);
        assert.strictEqual(missing.error.code, "not_found");

        const pkg = JSON.parse(
            readFileSync(new URL("../package.json", import.meta.url), "utf8"),
        ) as {
            dependencies: Record<string, string>;
        };

        assert.ok(pkg.dependencies["@earendil-works/pi-env"]);
        assert.strictEqual(
            pkg.dependencies["@earendil-works/pi-env"],
            pkg.dependencies["@earendil-works/pi-durable"],
        );
        assert.strictEqual(
            existsSync(
                new URL(
                    "../node_modules/@earendil-works/pi-env/node_modules/@earendil-works/pi-durable",
                    import.meta.url,
                ),
            ),
            false,
        );
    },
);

test(
    "T4: withQuietLimit stops a silent remote command and reaps its remote process",
    { skip },
    async () => {
        const workDir = join(tempRoot!, "t4-work");

        mkdirSync(workDir, { recursive: true });

        const wrapped = withQuietLimit(connections!.env("stub-box", workDir), () => 1500);
        const markerDuration = `31.${randomInt(100_000, 999_999)}`;
        const started = performance.now();
        const result = await wrapped.exec(`sleep ${markerDuration}`, undefined, BACKGROUND_CONTEXT);
        const elapsedMs = performance.now() - started;

        assert.strictEqual(result.ok, false);
        assert.strictEqual(result.error.message, quietMessage(1500));
        assert.ok(elapsedMs >= 1300 && elapsedMs < 5000, `Expected ~1.5-2s, got ${elapsedMs}ms`);

        const deadline = Date.now() + 5000;

        while (Date.now() < deadline && findProcessesByMarker(markerDuration).length > 0) {
            await new Promise((resolve) => setTimeout(resolve, 50));
        }

        assert.deepEqual(findProcessesByMarker(markerDuration), []);
    },
);
