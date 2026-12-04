// A small invented `agy --output-format stream-json` run for the run viewer's tests and screenshots: the agent adds a rate
// limiter to an invented project. No real paths, ids, or secrets. Its events have the shapes agy prints (init,
// step_update, result), in the order it prints them, and its plans the statuses agy's `update_steps` uses (`done`,
// `in_progress`, `pending`, `skipped`).

export const FIXTURE_CONVERSATION = "0f0e0d0c-0b0a-4908-8706-050403020100";

const REPORT = {
    status: "done",
    summary:
        "Added a per-user fixed-window limiter (20 uploads a minute) to POST /api/upload. Over the limit it returns 429 with Retry-After.",
    files_changed: [
        { path: "server/middleware/rate-limit.ts", change: "New fixed-window limiter." },
        { path: "server/routes/upload.ts", change: "Mounts the limiter after requireUser." },
    ],
    verification: [
        {
            claim: "The upload tests pass.",
            level: "integration_verified",
            command: "npm test -- upload",
            exit_code: 0,
            observed: "tests 6, pass 6, fail 0",
        },
    ],
    launch_requests: [],
    assumptions_challenged: [
        "Uploads behind the proxy share one IP: the limiter keys by user first.",
    ],
    decisions_needed: [],
    cost: { wall_minutes: 6.4 },
};

/**
 * The run's lines. `cwd` is the folder it says it works in. `until` cuts it short: `"running"` ends with a command that
 * still runs, `"failed"` with an early end, and `"done"` (the default) with the result and its agy-report.
 */
export function agyRunLines(
    cwd: string,
    until: "running" | "failed" | "done" = "done",
    agent = "pi-worker",
): string[] {
    const conversation_id = FIXTURE_CONVERSATION;
    const step = (fields: Record<string, unknown>) =>
        JSON.stringify({ event: "step_update", step_update: { conversation_id, ...fields } });

    const tool = (
        index: number,
        name: string,
        parameters: Record<string, unknown>,
        end: Record<string, unknown> | undefined,
    ) => {
        const active = step({
            step_index: index,
            state: "ACTIVE",
            step_type: "tool",
            tool_name: name,
            tool_info: { name, parameters },
        });

        if (end === undefined) {
            return [active];
        }

        const { state = "DONE", seconds = 0.5, ...info } = end;

        return [
            active,
            step({
                step_index: index,
                state,
                step_type: "tool",
                tool_name: name,
                duration_seconds: seconds,
                tool_info: { name, parameters, ...info },
            }),
        ];
    };

    const said = (index: number, words: string[], seconds: number, thinking: number) => [
        ...words.map((text_delta) =>
            step({ step_index: index, state: "ACTIVE", step_type: "agent_response", text_delta }),
        ),
        step({
            step_index: index,
            state: "DONE",
            step_type: "agent_response",
            duration_seconds: seconds,
            usage: {
                input_tokens: 4000,
                output_tokens: 300,
                thinking_tokens: thinking,
                cache_read_tokens: 12000,
                total_tokens: 4300,
            },
        }),
    ];
    const plan = (index: number, statuses: string[]) =>
        tool(
            index,
            "update_steps",
            {
                steps: [
                    "Read the upload route and middleware",
                    "Add the limiter",
                    "Write the tests",
                    "Run the tests and report",
                ].map((title, at) => ({ status: statuses[at], title })),
            },
            { output: "OK", seconds: 0.2 },
        );
    const lines = [
        JSON.stringify({
            event: "init",
            conversation_id,
            init: { cwd, model: "gemini-4-neon-high", agent, permission_mode: "always-proceed" },
        }),
        step({ step_index: 0, state: "DONE", step_type: "user_input" }),
        ...said(1, ["I will read the upload route ", "and the middleware first."], 4.1, 212),
        ...plan(2, ["done", "in_progress", "pending", "pending"]),
        ...tool(
            3,
            "read_file",
            { Path: `${cwd}/server/routes/upload.ts` },
            {
                output: "Created At: 2026-01-01T10:00:00Z\nCompleted At: 2026-01-01T10:00:00Z\n64 lines, 1820 bytes",
                seconds: 0.4,
            },
        ),
        ...tool(
            4,
            "run_command",
            { CommandLine: 'rg -n "rateLimit" server/' },
            {
                output: "Created At: 2026-01-01T10:00:01Z\nCompleted At: 2026-01-01T10:00:01Z\nCommand exited with code 1.\n\nCommand output:\n",
                seconds: 0.9,
            },
        ),
        ...said(5, ["There is no limiter yet. I will add a small one."], 6.8, 540),
        ...tool(
            6,
            "write_file",
            { Path: `${cwd}/server/middleware/rate-limit.ts` },
            { seconds: 1.2 },
        ),
        ...tool(
            7,
            "edit_file",
            { Path: `${cwd}/server/routes/upload.ts` },
            {
                state: "ERROR",
                seconds: 2.6,
                error: {
                    type: "TOOL_ERROR",
                    message: "target content not found in the file",
                },
            },
        ),
        ...tool(8, "edit_file", { Path: `${cwd}/server/routes/upload.ts` }, { seconds: 1.9 }),
    ];

    if (until === "running") {
        return [
            ...lines,
            ...tool(9, "run_command", { CommandLine: "npm test -- upload" }, undefined),
        ];
    }

    if (until === "failed") {
        return [
            ...lines,
            ...tool(9, "run_command", { CommandLine: "npm run e2e" }, undefined),
            JSON.stringify({
                event: "result",
                result: {
                    conversation_id,
                    status: "ERROR",
                    response: "",
                    error: "print timeout after 30m0s while the agent was waiting on 1 background task(s)",
                    duration_seconds: 1800,
                    num_turns: 1,
                    finished_reason: "print_timeout",
                    usage: {
                        input_tokens: 8000,
                        output_tokens: 600,
                        thinking_tokens: 752,
                        cache_read_tokens: 24000,
                        total_tokens: 8600,
                    },
                },
            }),
        ];
    }

    const final = `All tests pass. Here is my report.\n\n\`\`\`agy-report\n${JSON.stringify(REPORT, null, 2)}\n\`\`\`\n\nDone.`;

    return [
        ...lines,
        ...tool(
            9,
            "run_command",
            { CommandLine: "npm test -- upload" },
            {
                output: "Created At: 2026-01-01T10:01:00Z\nCompleted At: 2026-01-01T10:01:21Z\nCommand exited with code 0.\n\nCommand output:\nℹ tests 6\nℹ pass 6\nℹ fail 0\n",
                seconds: 21.4,
            },
        ),
        ...plan(10, ["done", "done", "skipped", "done"]),
        ...said(11, [final.slice(0, 60), final.slice(60)], 3.2, 188),
        JSON.stringify({
            event: "result",
            result: {
                conversation_id,
                status: "SUCCESS",
                response: final,
                duration_seconds: 384,
                num_turns: 1,
                usage: {
                    input_tokens: 12000,
                    output_tokens: 900,
                    thinking_tokens: 940,
                    cache_read_tokens: 36000,
                    total_tokens: 12900,
                },
            },
        }),
    ];
}
