#!/usr/bin/env node
// Pi Pocket's launcher entry. It checks the Node version, then runs src/launcher/main.ts (Node strips its types, with
// help from strip-types.js in an npm install): pick how devices reach the server, then run it, restart it when the app
// asks (exit code 75, or SIGUSR2) or after a crash, and keep any tunnel up across restarts. Work in flight survives
// restarts: the durable harness resumes it.
const [major, minor] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 19)) {
    console.error(`Pi Pocket needs Node.js 22.19 or newer (found ${process.versions.node}).`);
    process.exit(1);
}

// December 9, 2026 security releases, plus the December 17 JSON.parse fix for Node 26 only.
const patched = { 22: [24, 0], 24: [24, 0], 26: [15, 1] };
const patch = Number(process.versions.node.split(".")[2]);
const fixed = patched[major];

if (fixed && (minor < fixed[0] || (minor === fixed[0] && patch < fixed[1]))) {
    console.warn(
        `Node.js ${process.versions.node} lacks security fixes: update to ${major}.${fixed.join(".")} or newer.`,
    );
}

// From an npm install, Node needs help to run TypeScript: strip-types.js gives it.
await import("./strip-types.js");

if (process.argv[2] === "backup") {
    // With the server stopped: copy the data folder, check the copy, and write the marker (`src/server/backup.ts`).
    const { backupCli } = await import("../src/server/backup.ts");

    process.exitCode = await backupCli(process.argv.slice(3));
} else if (process.argv[2] === "plugin") {
    if (["install", "update", "remove"].includes(process.argv[3])) {
        await import("./npm-extension.js");
    } else {
        await import("./try-extension.js");
    }
} else {
    await import("../src/launcher/main.ts");
}
