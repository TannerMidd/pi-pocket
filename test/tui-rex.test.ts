// pocket-tui's terminal protocols (`src/tui/rex.ts`, `src/tui/terminal.ts`): the Program Status reports (OSC 7501) and
// the Program Resume reports (OSC 7577), byte for byte, with the examples of the specs as test vectors.
import {
    formatProgramResume as resumeReport,
    formatProgramResumeClear as resumeClear,
} from "@earendil-works/pi-tui";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
    canResume,
    oneLine,
    RESUME_TOKEN_ENV,
    resumeArgv,
    resumeMac,
    statusReport,
    statusSupport,
    takeResumeToken,
    terminalTitle,
} from "../src/tui/rex.ts";
import { ResumeOutput, StatusOutput, TitleOutput } from "../src/tui/terminal.ts";

const OSC = "\x1b]";
const ST = "\x1b\\";
/** The specs' example token. */
const TOKEN = "dummy-token-replace-me";

/** The pairs of a 7501 report, with `msg` decoded. */
function pairs(report: string): Record<string, string> {
    assert.ok(report.startsWith(`${OSC}7501;`) && report.endsWith(ST), "OSC 7501 … ST");

    const body = report.slice(`${OSC}7501;`.length, -ST.length);
    const out: Record<string, string> = {};

    for (const pair of body.split(":")) {
        const [key, value] = pair.split("=", 2) as [string, string];

        assert.match(key, /^[a-z]+$/);
        assert.match(value, /^[A-Za-z0-9_.,+/=-]*$/, `the value of ${key} is in the value set`);
        out[key] = key === "msg" ? Buffer.from(value, "base64").toString("utf8") : value;
    }

    return out;
}

test("a status report is the state, the app, and msg as base64 of one line", () => {
    // The spec's own example: "Installing updates".
    assert.equal(
        statusReport({ state: "working", msg: "Installing updates" }, "brew"),
        `${OSC}7501;state=working:app=brew:msg=SW5zdGFsbGluZyB1cGRhdGVz${ST}`,
    );
    assert.deepEqual(pairs(statusReport({ state: "idle", msg: "Fix the build" })), {
        state: "idle",
        app: "pocket-tui",
        msg: "Fix the build",
    });
    assert.deepEqual(
        pairs(
            statusReport({ state: "blocked", kind: "permission", msg: "Allow bash: rm -rf build" }),
        ),
        {
            state: "blocked",
            app: "pocket-tui",
            kind: "permission",
            msg: "Allow bash: rm -rf build",
        },
    );
    // `kind` goes with `blocked` only.
    assert.equal(
        pairs(statusReport({ state: "done", kind: "question", msg: "x" })).kind,
        undefined,
    );
    // No message: no `msg` key, rather than an empty one.
    assert.equal(
        statusReport({ state: "working" }),
        `${OSC}7501;state=working:app=pocket-tui${ST}`,
    );
    // `clear` removes the record: it needs nothing else.
    assert.equal(statusReport({ state: "clear", msg: "gone" }), `${OSC}7501;state=clear${ST}`);
    // An app name outside the spec's set is left out, not sent broken.
    assert.equal(statusReport({ state: "idle" }, "pocket tui"), `${OSC}7501;state=idle${ST}`);
});

test("a status message has no control characters and fits the spec's limits", () => {
    const shown = pairs(
        statusReport({ state: "error", msg: "line one\nline\ttwo\u0007\u009b end" }),
    ).msg!;

    assert.equal(shown, "line one line two end");
    assert.doesNotMatch(shown, /[\u0000-\u001f\u007f-\u009f]/);

    const long = statusReport({ state: "done", msg: "é".repeat(3000) });
    const msg = /msg=([^:\x1b]*)/.exec(long)![1]!;

    assert.ok(msg.length <= 2732, "encoded msg within 2732 bytes");
    assert.ok(Buffer.from(msg, "base64").length <= 2048, "decoded msg within 2048 bytes");
    assert.equal(
        Buffer.from(msg, "base64").toString("utf8"),
        "é".repeat(1024),
        "cut on a whole character",
    );
    assert.ok(Buffer.byteLength(long) <= 4096, "the whole sequence within 4096 bytes");
    // A lone surrogate has no UTF-8: it is replaced, never sent as broken bytes.
    assert.equal(oneLine("a\ud800b", 100), "a\ufffdb");
});

test("feature detection: a status reply before the device attributes means yes", () => {
    assert.equal(statusSupport(""), undefined);
    assert.equal(statusSupport("\x1b]7501;?\x1b\\\x1b[?62;22c"), true);
    assert.equal(
        statusSupport(
            "\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission\x07\x1b[?1;2c",
        ),
        true,
    );
    assert.equal(statusSupport("\x1b[?1;2c"), false, "the attributes alone: not supported");
    assert.equal(
        statusSupport("\x1b[?1;2c\x1b]7501;?\x1b\\"),
        false,
        "the attributes first decide",
    );
    assert.equal(statusSupport("\x1b]7501;?"), undefined, "a reply not yet whole");
});

test("a status output sends each change once, and nothing to a terminal without support", () => {
    const sent: string[] = [];
    const output = new StatusOutput((bytes) => sent.push(bytes), true);

    output.set({ state: "working", msg: "a" });
    output.set({ state: "working", msg: "a" });
    output.set({ state: "done", msg: "b" });
    output.again();
    output.clear();
    output.clear();
    assert.deepEqual(
        sent.map((bytes) => pairs(bytes).state),
        ["working", "done", "done", "clear"],
    );

    const none: string[] = [];
    const off = new StatusOutput((bytes) => none.push(bytes), false);

    off.set({ state: "working" });
    off.clear();
    assert.deepEqual(none, []);
});

test("the resume mac is SHA-256 of the body, ':', and the token, as the spec's examples show", () => {
    assert.equal(
        resumeMac("pid=74877:time=1795543200:clear=1", TOKEN),
        "c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93",
    );

    const sender = { token: TOKEN, pid: 74877, time: 1795543200 };

    assert.equal(
        resumeReport(
            { argv: ["nvim", "-S", "/home/user/.local/state/nvim/sessions/8f2c1d.vim"] },
            sender,
        ),
        `${OSC}7577;pid=74877:time=1795543200:argv=bnZpbQ==,LVM=,L2hvbWUvdXNlci8ubG9jYWwvc3RhdGUvbnZpbS9zZXNzaW9ucy84ZjJjMWQudmlt:mac=9dbb99bfb856749a87563839d7ce9062818d78cf25909db93f309e0cd3b1909b${ST}`,
    );
    assert.equal(
        resumeReport({ argv: ["lazygit"], cwd: "/home/user/src/project" }, sender),
        `${OSC}7577;pid=74877:time=1795543200:argv=bGF6eWdpdA==:cwd=L2hvbWUvdXNlci9zcmMvcHJvamVjdA==:mac=35cb909805c380336efd3689a125acc774a9dec8422a1d21492ebec06ca758e1${ST}`,
    );
    assert.equal(
        resumeReport(
            { argv: ["resume-wrap", "ssh", "devbox"] },
            { token: TOKEN, pid: 90412, time: 1795543200 },
        ),
        `${OSC}7577;pid=90412:time=1795543200:argv=cmVzdW1lLXdyYXA=,c3No,ZGV2Ym94:mac=e76149d0ba54a83570ffab0583867dacdfa23928ba9d18604f0badea88b62b65${ST}`,
    );
    assert.equal(
        resumeClear(sender),
        `${OSC}7577;pid=74877:time=1795543200:clear=1:mac=c30603369f98fef581a4098be889175b0c74f0641e49f8b25f4326cb38f97c93${ST}`,
    );
});

test("a command the resume protocol cannot carry is not reported", () => {
    const sender = { token: TOKEN, pid: 1, time: 1795543200 };

    assert.equal(canResume({ argv: [] }), false, "no program");
    assert.equal(canResume({ argv: ["./run.sh"] }), false, "a relative path");
    assert.equal(canResume({ argv: ["-x"] }), false, "a bare name that starts with -");
    assert.equal(canResume({ argv: ["pocket-tui", "a\nb"] }), false, "a newline");
    assert.equal(canResume({ argv: ["pocket-tui", "\ud800"] }), false, "a lone surrogate");
    assert.equal(canResume({ argv: ["pocket-tui"], cwd: "project" }), false, "a relative cwd");
    assert.equal(
        canResume({ argv: ["pocket-tui", ...Array(64).fill("x")] }),
        false,
        "65 arguments",
    );
    assert.equal(canResume({ argv: ["/usr/bin/node", "/opt/pocket-tui.js", ""] }), true);
    assert.equal(
        resumeReport({ argv: ["pocket-tui", "x".repeat(2000)] }, sender),
        undefined,
        "over 2048 bytes",
    );
});

test("the resume token is taken out of the environment, and only a well-formed one is used", () => {
    const env: NodeJS.ProcessEnv = { [RESUME_TOKEN_ENV]: "abcdefghijklmnopqrstuv", PATH: "/bin" };

    assert.equal(takeResumeToken(env), "abcdefghijklmnopqrstuv");
    assert.equal(env[RESUME_TOKEN_ENV], undefined, "children do not inherit it");
    assert.equal(takeResumeToken({ [RESUME_TOKEN_ENV]: "short" }), undefined);
    assert.equal(
        takeResumeToken({ [RESUME_TOKEN_ENV]: "has spaces in it, twenty-two" }),
        undefined,
    );
    assert.equal(takeResumeToken({}), undefined);
});

test("a resume output reports a new command once, again on request, and clears; nothing without a token", () => {
    const sent: string[] = [];
    let now = 1_795_543_200_000;
    const output = new ResumeOutput(
        (bytes) => sent.push(bytes),
        TOKEN,
        42,
        () => now,
    );
    const command = { argv: ["pocket-tui", "--url", "http://127.0.0.1:8080", "--session", "12"] };

    output.report(command);
    output.report(command);
    now += 5000;
    output.again();
    output.clear();
    assert.equal(sent.length, 3);
    assert.match(sent[0]!, /^\x1b\]7577;pid=42:time=1795543200:argv=/);
    assert.match(
        sent[1]!,
        /^\x1b\]7577;pid=42:time=1795543205:argv=/,
        "reported again with the time now",
    );
    assert.match(sent[2]!, /^\x1b\]7577;pid=42:time=1795543205:clear=1:mac=[0-9a-f]{64}\x1b\\$/);

    for (const report of sent) {
        const body = report.slice(`${OSC}7577;`.length, -ST.length);
        const [signed, mac] = body.split(":mac=") as [string, string];

        assert.equal(mac, resumeMac(signed, TOKEN));
        assert.ok(!report.includes(TOKEN), "the token itself is never sent");
    }

    // A command it cannot carry clears the record, so an older one is not resumed in its place.
    output.report({ argv: ["pocket-tui", "bad\nargument"] });
    assert.match(sent[3]!, /:clear=1:mac=/);

    const none: string[] = [];
    const off = new ResumeOutput((bytes) => none.push(bytes), undefined);

    off.report(command);
    off.clear();
    assert.equal(off.enabled, false);
    assert.deepEqual(none, []);
});

test("the resume command names the server and the session, and pocket-tui by name when PATH has it", () => {
    const options = {
        script: "/opt/pi-pocket/bin/pocket-tui.js",
        node: "/usr/bin/node",
        url: "http://127.0.0.1:8080",
    };

    assert.deepEqual(resumeArgv({ ...options, onPath: options.script, session: 12 }), [
        "pocket-tui",
        "--url",
        "http://127.0.0.1:8080",
        "--session",
        "12",
    ]);
    assert.deepEqual(resumeArgv({ ...options, onPath: undefined, session: undefined }), [
        "/usr/bin/node",
        "/opt/pi-pocket/bin/pocket-tui.js",
        "--url",
        "http://127.0.0.1:8080",
    ]);
});

test("OSC 2 terminal title sanitizes control chars, deduplicates, and clears on quit", () => {
    assert.equal(terminalTitle("π Fix\nbuild\x07"), `${OSC}2;π Fix build${ST}`);

    const sent: string[] = [];
    const output = new TitleOutput((bytes) => sent.push(bytes));

    output.set("π First");
    output.set("π First");
    output.set("π Second");
    output.clear();
    output.clear();
    assert.deepEqual(sent, [`${OSC}2;π First${ST}`, `${OSC}2;π Second${ST}`, `${OSC}2;${ST}`]);
});
