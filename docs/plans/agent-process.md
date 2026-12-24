# A process for each agent

Status: all 3 steps are built: `src/server/folders.ts`, `src/server/agent-process.ts`, and `src/server/watchdog.ts`. The section "The order now" replaces what the other sections say where they differ. The result to reach: no agent can lock up the server. If 1 agent works hard, hangs, or crashes, the browser, all other agents, and Stop continue to work.

## What blocks the server today

Measured on a throwaway server on the owner's Mac (8 GB), with a database of 1.3 GB, contexts of about 2 MB, and a fake Anthropic server in its own process (`test/load/`). Each number is from 1 run, or from 2 where the table gives a range. The Mac had other work (load average 8 to 22) and the test ran with `nice -n 19`, so the longest times are partly waits for the CPU.

| What runs in the main process                                                                                      | Longest block                                                                                      |
| ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| **Synchronous reads of the project folder**: 36 calls from 30 places for a first message, 3 more for a new session | **No end.** With a folder that does not answer, the probe got 0 answers                            |
| **Asynchronous file calls** (`read`, `edit`, Files): Node has 4 threads for all of them                            | **No end.** With 7 hung reads, `/`, `/app.js`, and `/api/me` got no answer in 4 s. With 3, all did |
| The diff of `edit`, for a 2 MB file with 1 change in each 7th line                                                 | 5,400 ms (a 0.3 MB file: 160 ms)                                                                   |
| SQLite, its JSON, model requests, and events, with 10 busy agents                                                  | 235 to 255 ms; 24 to 28 blocks over 25 ms in 10 s, 1.3 to 1.7 s in total                           |
| Compaction of 3 sessions of 2 MB                                                                                   | 107 to 219 ms                                                                                      |
| The cache keeper's hash of a 4 MB request                                                                          | 23 ms                                                                                              |
| Transcript search in a session of 300 MB                                                                           | 44 ms (it reads at most 2,000 entries for each call)                                               |
| Code of an extension with an endless loop (a tool, a hook, a prompt section)                                       | No end                                                                                             |

So SQLite is not the cause of a long lock. Files are, and the 4-minute block on the owner's server fits that. The database is the cause of the short ones.

**With the database in a thread** (a prototype, `test/load/storage-thread.ts`), the same 10 agents gave a longest block of 63 ms in place of 235 ms, and 0.3 s in total in place of 1.3 s. What stays is mostly the build of model requests, which step 3 moves.

## The order now

After 2 reviews, the lead changed the order and some answers:

1. **Folders.** Built. No synchronous read of a project folder in the server.
2. **1 process for each busy agent, before the database.** Never shared: above the limit, new work waits. The limit comes from the free memory (in a container, from its limit) and is high. In the process: file tools, diffs, commands, and all tools and hooks of Pi Pocket that can hang. Model requests stay in the server at first. Steering, receipts of linked sessions, background reservations, and the last check of an approval stay in the server.
    - Stop answers at once, but the locks of the files stay until the process has really ended.
    - Events have the number of the attempt and a sequence. The queue of live text is empty before a call ends. Late answers are dropped.
    - No sign of life for 120 s: end its commands, `SIGKILL`, then settle the call and unlock. The wait for the exit has a limit.
    - **Nothing runs 2 times.** A call with an uncertain result is not sent again: the agent gets "not known if it finished; check first". Only pure reads can repeat. A file write replaces the file in 1 step where that is possible. A background command is recorded before it starts.
3. **A watchdog thread.** After 1 s, the log names the extension and the hook. After 60 s of a complete stop: save the stack and restart the server; running work resumes. The same extension 2 times: it is off after the restart, and the owner sees 1 line. A wake from sleep is not a stop.

**Not now:** the database thread. It saves about 200 ms and does not prevent a stop.

**Systems:** on Windows, `windowsHide`, no `SIGTERM`, and `taskkill` for the commands. A job object would also stop a development server that an earlier command left running. A command is ended only while its process number is still its own. On Linux, `/proc` can be hidden in a container.

**The final proof:** 10 busy agents, 1 that hangs without an end, 1 killed, and 1 folder that does not answer. The server answers in less than 500 ms the complete time, Stop works in less than 1 s, all others finish, and no command runs 2 times. `node test/load/main.ts <data folder> proof` is this test.

The result, on the owner's Mac (macOS, load average 3 to 4, a database of 1.3 GB, contexts of about 2 MB, 12 tool calls for each agent, 1 run):

- The slowest of 881 answers took 303 ms, and 99% took less than 66 ms.
- Stop of the agent that hung took 408 ms.
- All 10 others finished. So did the agent whose process was killed: 1 call said that nobody knows if it finished.
- The session in the folder that did not answer said so, and went on when the folder answered.
- None of the 57 commands ran 2 times.

2 other runs, with smaller loads, had slowest answers of 194 and 464 ms. 1 more, at a load average of 85, had 1 answer after 1,093 ms.

## The design

**Rule 1: the server never touches a project folder, a home folder, or a repository.** Not with a synchronous call, and not with an asynchronous one: a few hung ones stop all file work of the process.

| Where                                               | What runs there                                                                                                                                                                                                                                     |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **The server**                                      | HTTP, browsers, Pi Durable (its scheduler and commits), approvals, extensions and their hooks, tools that act on the app (`ask`, `ui`, `team`, `subagent`, `schedule`, …)                                                                           |
| **The database thread** (1 worker thread)           | The only writer: `SqliteStorage` as it is, behind the same `Storage` interface. Rows come back as text in pages with a size limit, because the server still parses them                                                                             |
| **The process of an agent** (1 for each busy agent) | Model requests: build, send, and read the stream. `read`, `write`, `edit` whole, with their diffs and images. All commands (`ExecutionEnv`, so also `!` and tools of extensions that use `api.env`). Tools of extensions that a module marks for it |
| **The folder helper** (the same program)            | Reads for sessions that do not run: `AGENTS.md`, skills, trust, branches, worktrees, Files. Each job has a limit of 10 s. A folder that hangs holds only its own process; another folder gets another one after 200 ms (at most 4)                  |

**Why not a full agent loop in each process.** Pi Durable makes it impossible today. One process must own the storage: `cached-storage.js:7` and `:15` ("another process writes its Storage" is only for read-only sessions), `session.js:167` (the cache has no invalidation), and `sqlite/storage.js:175` (new ids come from a counter in memory). A commit is a JavaScript function that holds the 1 line of all sessions (`session.js:1315`), so an agent that hangs in a commit in another process would stop all others. So the loop stays in the server, where its steps are short, and the work that can be long or hang leaves. No change to Pi Durable is necessary.

**How each thing works between the processes**

- **Stop:** the server ends the call at once on its side (Pi Durable waits for the call, `scheduler.js:437`, so the call must not wait for the process). It then asks the process to stop. With no answer in 2 s it kills the process with `SIGKILL`; a process in an endless loop was gone after 2 ms. It also kills the commands of that process, by the ids and start times that the process told it (`processes.ts`).
- **Steering, Interrupt, linked sessions, `ui`, `ask`:** no change. They are commits in the server.
- **Lancet Guard:** no change. `beforeTool` runs in the server before a call goes to the process, also for calls from code mode. The process has no way to start a tool by itself.
- **Background jobs:** no change in who watches them. A job must survive the end of an agent's process, so it is not a child of it. Its shell starts in the data folder and does `cd` itself, so a folder that hangs stops the job and not the server. (Node waits in `spawn` until the new process is in its folder. I know this from libuv and did not measure it.)
- **Live text:** the process sends only what is new, at most each 25 ms. The server builds the message and commits it as today.
- **A model request:** the server chooses the model, the sign-in, and the wait for limits (`LimitGate`, `timing.ts`, spend). The process gets the finished options and only the messages that it does not have yet. A 4 MB message costs the server 1.1 ms. The payload comes back only when an extension asked for it. A provider that an extension wrote in code stays in the server.
- **Two agents, 1 file:** Pi Durable's queue for `edit` and `write` is in 1 process (`file-mutation-queue.js:4`). The server therefore takes the place in that queue before it sends the call.
- **The environment:** 1 place makes it, `agentEnvironment(id, cwd)`, from `agent-env.ts` and `commandEnvs`. `feat/worker-space` already adds `TMPDIR` and `PI_POCKET_SCRATCH` to `commandEnvs`, so the process and each command get them.

**After a crash**

| What stops                                      | What happens                                                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 agent's process                               | Its tool call ends with "The agent's process stopped. The call can be done in part." Nothing runs again by itself. A model request counts as a failed connection: Pi Durable tries again, 3 times at most. The next call starts a new process                                                                                 |
| 1 agent's process does not answer, without Stop | After 30 s its session says so. After 120 s the server kills it, as above. Time in which the Mac slept does not count                                                                                                                                                                                                         |
| The database thread                             | The same as a failed database today: the server stops, and the launcher starts it again                                                                                                                                                                                                                                       |
| The server; also a restart or an update         | The processes see the closed channel and stop with their commands. A list in the data folder names each one (id and start time), and the next start kills what is left. Then Pi Durable resumes as today: a call that is not safe to repeat comes back as interrupted. The process stores nothing, so nothing can run 2 times |

**Memory and lifetime.** A process starts with the first model request or tool call: ready in 104 ms, and the start blocks the server for 0.5 ms. It uses 51 MB (100 MB resident, of which Node shares a part). It ends after 60 s without work, so 25 idle sessions have 0 processes. It must not load Pi's model runtime: that alone makes it 122 MB and 480 ms. 10 busy agents cost about 0.5 GB. At most 1.5 processes for each GB of memory (12 on this Mac); above that, a session and its subagents share one. Each has a heap limit of 1 GB, so an agent that eats memory ends alone.

**Systems.** `fork`, its channel, and `SIGKILL` work on macOS, Linux, and Windows. On Windows, the commands of a killed process end through the job objects of `processes.ts`. Measured on macOS only; CI must show the other two.

**The setting.** `agentProcesses` in `config.json`, on by default, with a switch in App settings and `PI_POCKET_AGENT_PROCESS=off` for a server that does not start. Off is the code of today. `PI_POCKET_STORAGE_THREAD=off` does the same for the thread. An old version ignores the field, and the database does not change.

## Steps, each alone and with tests

1. **Folders (can go out first).** The folder helper, and all synchronous reads of the 30 places plus `worktrees.ts`, `linked-sessions.ts`, and `project-model.ts` through it. A session waits for its first read and then uses the last copy while a new one loads. Its person sees "This folder does not answer". `host.skills(cwd)` is synchronous and public, so it answers from the last copy. The launcher also sets `UV_THREADPOOL_SIZE=64`: with it, 7 hung reads did no harm. That is a stopgap until step 3.
   Test: `test/load/slow-fs.mjs` makes each call in 1 folder hang and records who made it. The test fails on any call from the main thread. A named pipe at `AGENTS.md` does not work as a test: `resource-loader.js:135` skips what is not a file.
2. **The database thread**, and a watch in it: when the main thread is silent for 1 s, it logs how long, and which module, tool, or hook had started. Today nobody could say what blocked.
3. **The process of an agent:** model requests, file tools, and commands. Then Stop, crashes, and the setting.
4. **Tools of extensions** in the process, for a module that says so (`export const agentProcess = true`), and the final proof: 10 busy agents, 1 that blocks its thread without an end, 1 that is killed. The server answers in less than 100 ms the complete time, and all others finish.

## What this does not solve

- **Extension code in the server.** Hooks, prompt sections, and tools of modules that are not marked still run in the main process. An endless loop there still stops the server. Pi Pocket's own ones are short after step 1. For a module of the owner, step 2 names it in the log. To move all of them needs a new extension API, because `host` and commits are direct calls.
- **Short blocks.** The server still parses JSON and derives contexts. I expect less than 60 ms with contexts of 2 MB; step 3 must show it. A context with many large images can take longer.

## For the reviewers to decide

1. Is the gap for extension code acceptable for this version?
2. Must an agent that does not answer be killed after 120 s, or only when a person presses Stop?
3. Above 12 processes, share one inside a family (this plan), or let new work wait?
