// Only the snapshot on stdin. Do not locate a profile, run its code, or echo its errors or other text.
import { readFileSync } from "node:fs";

const timestamp = (value) =>
    typeof value === "string" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value;

function evidence(row, builtIn) {
    if (!["off", "loaded", "kept", "failed"].includes(row?.state)) {
        return;
    }

    const result = { server: row.state, browser: "unknown" };

    if (timestamp(row.triedAt)) {
        result.triedAt = row.triedAt;
    }

    if (builtIn && ["selected", "running", "held", "failed", "original"].includes(row.edit)) {
        result.edit = row.edit;
    }

    if (row.state !== "loaded" && row.state !== "kept") {
        return result;
    }

    const { browser, revision } = row;

    if (builtIn) {
        // Installed originals do not report. Even a genuine report for another revision says nothing.
        if (
            !["running", "failed"].includes(result.edit) ||
            typeof revision !== "string" ||
            !/^[0-9a-f]{32}$/.test(revision)
        ) {
            return result;
        }

        result.revision = revision;

        if (row.trial === true) {
            result.trial = true;

            return result;
        }

        if (browser?.revision !== revision) {
            return result;
        }
    }

    if (
        ["loaded", "failed"].includes(browser?.state) &&
        timestamp(browser.reportedAt) &&
        (builtIn || (result.triedAt && browser.reportedAt >= result.triedAt))
    ) {
        result.browser = browser.state;
        result.reportedAt = browser.reportedAt;

        if (
            browser.state === "failed" &&
            (builtIn
                ? browser.viewFailed === true
                : Array.isArray(browser.failures) &&
                  browser.failures.some((f) => f?.problem === "view"))
        ) {
            result.viewFailed = true;
        }
    }

    return result;
}

export function readStatus(version, owners, query) {
    let status;

    try {
        status = !process.stdin.isTTY && JSON.parse(readFileSync(0, "utf8"));
    } catch {
        return "unknown";
    }

    if (status?.packageVersion !== version) {
        return "unknown";
    }

    const modules = {};

    for (const { owner } of owners) {
        const file = `${owner}.ts`;

        modules[file] = evidence(status.builtIns?.[file], true);
    }

    // No enumeration of private drop-ins. Only an exact file the caller already knows.
    if (/^[a-z0-9][a-z0-9_-]{0,63}\.ts$/i.test(query) && !Object.hasOwn(modules, query)) {
        modules[query] = evidence(status.extensions?.[query], false);
    }

    return Object.values(modules).some(Boolean)
        ? { modules, registered: "unknown", selected: "unknown", drawn: "unknown" }
        : "unknown";
}
