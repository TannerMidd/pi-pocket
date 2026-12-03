#!/usr/bin/env node
// pocket-tui's entry: a terminal client for a Pi Pocket server (docs/tui.md). It checks the Node version, then runs
// src/tui/main.ts, as bin/pi-pocket.js runs the launcher: Node strips the types, with help from strip-types.js in an
// npm install.
const [major, minor] = process.versions.node.split(".").map(Number);

if (major < 22 || (major === 22 && minor < 19)) {
    console.error(`pocket-tui needs Node.js 22.19 or newer (found ${process.versions.node}).`);
    process.exit(1);
}

await import("./strip-types.js");
await import("../src/tui/main.ts");
