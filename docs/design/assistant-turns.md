# Assistant turns (design for 0.32.0)

Status: built on `feat/assistant-turns` (revision 3 of the design), after Neon's review (`tools/assistant-mode/DESIGN-REVIEW.md` in the live checkout). Facts
were checked in this checkout (Pi Pocket 0.32.0-beta.5, `@earendil-works/pi-durable` 1.7.0, `marked` 18.1.1). Section 13
maps each review finding to its change.

## 1. The problem

Assistant mode sends the person's words to PiP, and then shows and speaks PiP's answer. Today the browser does not know
which part of PiP's conversation is the answer. It watches PiP's whole conversation (`watchPip`, `store.state.pipView`)
and guesses: first by the words, then by the sender and the time, then by a submission id and an anchor entry
(`web/assistant-state.js`, `Commands.placedEntry`). Each guess has a hole: a masked secret, a slash command, an earlier
queued message, a report or a webhook mid-turn, a lost HTTP answer and Retry, the unread dot, speech stuck when sound is
blocked. The spoken parts sit on the guess, so they have the same holes.

The cause is the design: the browser infers a fact that only the server has. Pi Durable already records, for each
message, the entry it became and the answer that settled it. This design makes the server the owner of the turn. The
browser only shows what the server says.

## 2. Facts from Pi Durable

These facts come from `pi-durable/dist/types.d.ts`, `harness/live.d.ts`, `harness/inbox.js`, `harness/submissions.js`,
`harness/generation.js`, and `session/session.js`.

- **A submission record says where the message is.** `SubmissionRecord` (type `input`) is `queued` (in `pi.inbox`, no
  entry), `placed` (`entry`: its transcript entry; it is an input of the live run), `done` (`entry` and `answer`: the
  entry of the answer that settled it), or `unanswered` (`reason`, `detail`, and `entry` only if it was placed).
- **One run at a time.** `pi.live.run` exists exactly while the conversation is busy. `run.inputs` lists the placed
  submissions that this run settles. A steer placed at a `postTools` boundary joins `run.inputs` of the same run. With
  `steeringMode` and `followUpMode` `"all"` (Pi Pocket's default, `app.ts`), one boundary can place several queued
  inputs together, also an earlier message of the same person. A run that answers settles every input `done` with the
  same `answer` (`endRun`, `concludeAnswer`).
- **Only the live run writes assistant entries.** While a submission is `placed`, every `pi.assistant` entry after its
  `entry` comes from the run that settles it. `live.generation.message` is that run's partial answer. Pending approvals
  of the conversation are that run's tool calls.
- **A run that ends without an answer records why.** `endRun` sets `live.runFailure` (`taskId`, `inputs`, `reason`,
  `detail`) in the commit that ends the run. A later commit that starts a run removes it; a run started in the same
  commit keeps it (`keepFailure`).
- **Runs start with input entries.** A run starts only when a boundary or an admission places input entries
  (`startRun` after `applyBoundary`), or by a `continue` submission. Pi Pocket never submits `continue` (no
  `type: "continue"` in `src/server`). Pi Pocket's input entries are `pi.user` and `pocket.upload-input`
  (`UPLOAD_INPUT`). A reset is `pi.reset`.
- **Other entries appear inside a run.** `pi.system` entries come after the input and between tool rounds
  (`GenerationTask.prepare`), `pi.compaction` with a blocking compaction, `pocket.note` with a held follow report, and
  display-only writes at any time.
- **A failed run leaves the queue alone.** Pi Pocket uses the default `afterFailedRun: "keep"` (`harness/agent.js`). A
  failed run ends with no boundary, so an input queued behind it stays `queued` while the conversation is idle, until the
  next admission places it. `pip.ts` (the follow wait, near line 1694) works around this already.
- **A request id is admitted once.** `admitSubmission` returns the existing submission for a `requestId` that the
  conversation has already. `Commands.submit` builds the id as `u:<user id>:<key>` (`ownRequest`) for a person's own
  message, and `p:<user id>:<key>` (`requestFor`) for one sent for them (PiP's follow reports, schedules).
  `Commands.note` uses `u:<user id>:note-<uuid>` for a `write`.
- **Reports and webhooks.** PiP's follow reports are `followUp` (`pip.ts` `#report`): they wait for the run to end and
  start a run of their own. A webhook can be set to `steer` (`hooks.ts`): then it can join the live run.
- **Partials are deferred commits.** `streamResponse` commits partials into `pi.live` with `PROGRESS_COMMIT` (deferred,
  every `partialIntervalMs`, 100 ms by default). The Session adopts them in memory and tells `observeDoc` and
  `observeConversation` at once, but tells `observeCommits` only when it stores them (`persistWithinMs`, 1 s by
  default). A commit with no writes reads the memory state, held partials too, and stores nothing (`session.js`, the
  `writes.length === 0` branch).

## 3. The turn model

A **turn** is one submission of the person's own words to their PiP, made through assistant mode. Its id is the
submission id. The server derives everything about a turn from durable state, read in one read-only commit (5.2). It
keeps no turn record and no new document.

### 3.1 State

| Submission                                     | Turn state | `error`                                         |
| ---------------------------------------------- | ---------- | ----------------------------------------------- |
| `queued`, and `pi.live.run` exists             | `queued`   | none                                            |
| `queued`, and no `pi.live.run` (stranded, 3.3) | `failed`   | "PiP's earlier work failed before it took this" |
| `placed`                                       | `working`  | none                                            |
| `done`                                         | `done`     | none                                            |
| `unanswered`, reason `aborted` or `reset`      | `stopped`  | none (`reset`: "PiP started a new context.")    |
| `unanswered`, any other reason                 | `failed`   | `turnFailureText(reason, detail)`               |

`turnFailureText` is new, in `src/server/assistant-turns.ts`. It always gives a non-empty sentence for the person:
`model_error`, `faulted`, `interrupted`, and `restart_limit` use `detail` when it has text (one line, at most 300
characters); `no_model` says "PiP has no model it can use."; `turn_limit` says "PiP reached its limit of tool rounds.";
`orphaned` says "PiP's work could not go on after an update."; `nothing_to_answer` says "PiP had nothing to answer.";
`run_failed` says "PiP's earlier work failed before it took this."; `stale` says "PiP did not take this message.";
any other reason says "PiP did not answer." and the
reason. It does not reuse `failureText` (cut to 120 characters for the session list, `undefined` outside `FAILED_RUN`)
or `whyUnanswered` (written for subagent reports).

### 3.2 Rows

Rows are projected `pi.assistant` entries (`projectEntry`). Only they are sent: the overlay's `itemsOf`
(`web/turns.js`) reads only rows, and tool results are not rows. User entries, notes, system entries, compaction
summaries, and resets are never sent, so the words of a report, a webhook, or another message never reach the overlay.

| Turn                                                                          | Rows                                                                                                  |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| no `entry` (queued, or settled while queued)                                  | none; the scan never starts                                                                           |
| `working`                                                                     | every `pi.assistant` entry after `entry`                                                              |
| `done`                                                                        | `pi.assistant` entries in (`entry`, `answer`]                                                         |
| ended without an answer, no `live.run`, `live.runFailure.inputs` has the turn | every `pi.assistant` entry after `entry`                                                              |
| ended without an answer, otherwise (a later reader)                           | `pi.assistant` entries after `entry`, up to the first `pi.user`, `pocket.upload-input`, or `pi.reset` |

The fourth row is exact: `runFailure` names this turn and no run has started since, so every entry after `entry` is this
run's or an idle write. The fifth row is for a reader that comes after a later run started. A later run starts with an
input entry, and a reset ends the context, so the scan never takes another run's words. It skips `pi.system`,
`pi.compaction`, `pocket.note`, and display-only writes. It can stop early only when an input was steered into the
failed run; a browser that followed the turn live has those rows already and keeps them (rows only grow, 4.2).

`partial` is `live.generation.message`, only when `live.run.inputs` has the turn. `approvals` likewise.

### 3.3 A turn stranded in the queue

A `queued` turn with no live run can only be an input that a failed run left queued (section 2). Nothing places it
until the next message to PiP. The read that sees it withdraws it in one commit of its own, as `RunQueue` does
(`commands/queue.ts`, the inbox part of its withdraw): it reads the submission and `pi.live` again, and only when the
submission is still `queued` and `live.run` is still absent, it removes the item from `pi.inbox` and settles the
submission `unanswered` with reason `run_failed`. Then the read runs again; it and every later read give `failed` with
`turnFailureText("run_failed")`. When a run started meanwhile, the commit changes nothing and the read runs again.
`harness.abortSubmission` is not used: it settles `aborted` (which reads as `stopped`) and does not check `live.run`.
Words that were withdrawn stay in the overlay; the person holds to ask again, with a new request id.

This is the only write a read makes. Without an open poll, a stranded turn waits for the next message to PiP and is
answered then, as a message from PiP's box is today.

### 3.4 The answer is Pi Durable's answer

When a steered webhook, or an earlier queued message of the same person, joins the run, that run settles both inputs
with one answer. That answer is the answer to the person's request too, so the turn shows it and speaks it. The other
input's own words do not show. This is a fact of the run, not a guess.

## 4. API

Both routes are under `/api/pip/`, next to `POST /api/pip`. They use the session cookie and the `X-Pocket` header like
every API route.

```ts
type TurnSnapshot = {
    turn: number;
    pip: number; // PiP's conversation id, for links and images in the answer
    state: "queued" | "working" | "done" | "stopped" | "failed";
    rows: ClientEntry[]; // projected pi.assistant entries, from index `have`
    count: number; // the number of rows the server has
    partial?: ClientBlock[]; // only while this turn's run streams
    approvals: { id: string; tool: string }[]; // only while this turn's run waits
    error?: string; // stopped after a reset, and failed
    speech: { ack?: string; rest?: string }; // Markdown, section 6
    seenAt?: number; // section 5.4
    v: string; // fingerprint of the whole turn, section 4.2
};
```

### 4.1 `POST /api/pip/ask`

Body: `{ text: string, requestId: string }`. `text` must be a non-empty string. `requestId` must match
`^[A-Za-z0-9_-]{8,60}$`. The server stores it as `ownRequest(user.id, "a-" + requestId)`: still the person's own
message (`requestPerson` gives `wrote: true`), and never the same as `Commands.note`'s `note-` ids or the box's ids.

1. `app.pip.ensure(user)`: 403 for a person who is not the owner, 409 when PiP is off.
2. Coalesce: `AssistantTurns` keeps a `Map` of asks on their way, keyed by `<pip id>:<request id>` (as `Pip.#creating`).
   A second ask with the same key waits for the first and gets its answer.
3. Look up `submissionByRequest(pipId, key)`. If it exists and its type is not `input`, answer 409. If it is an
   `input`, skip to step 5: no second message, no second title change, no second unanswered notice.
4. Else `app.commands.submit(pipId, user, { text, requestId: "a-" + requestId, mode: "steer" })`. This is the path of
   PiP's box: hidden values are masked, `/skill:` and prompt templates expand, spend limits and PiP-off checks apply.
5. Answer with the turn's first snapshot (`read`, with `have` 0), so the browser needs no second round trip.

`steer` always: while PiP works, the words go in at the next boundary, as PiP's box does now (`sendToPip` chose
`steer` when busy); while PiP is idle, `steer` starts a run like `followUp`. The server decides, so the browser's old
check of `busy` (a race) goes.

An error answers with the status and message of `Commands.submit` (400, 409, 429 for a spend limit, and so on).

### 4.2 `GET /api/pip/turns/:turn?have=<n>&v=<v>&visible=<0|1>`

The stream of one turn, as a long poll.

- **Input.** `:turn` must match `^\d+$` and be a safe integer, else 404. `have` is a non-negative integer, 0 when it is
  missing or not valid. `v` is at most 32 characters. `visible` is `1` or anything else.
- **Access.** 403 when `user.role` is not `owner`. 404 when `app.pip.idOf(user.id)` is undefined, or the submission does
  not exist, is not of type `input`, is not in that conversation, or its request id is not `u:<this user>:a-…`. A
  report (`p:`), a note, a message from PiP's box, or another person's message is never a turn. `ensure()` is not
  called: it makes PiP, and it refuses when PiP is off, but a turn of a PiP turned off must still read as `stopped`.
- **Fingerprint.** `v` is `fingerprint` (`web/text-hash.js`) of the whole turn: state, count, all rows, partial,
  approvals, error, speech, and `seenAt`. It does not depend on `have`, so a browser that just took new rows does not
  get an empty answer at once.
- **Long poll.** The server reads the turn. If `v` equals the query's `v`, it waits until `AssistantTurns.notify(pipId)`
  (5.3), then reads again. It answers when `v` differs, or after 25 s with the same `v`. When the browser goes away, the
  wait ends (`response.on("close")`).
- **Rows only grow.** The answer has `rows` from index `have`, and `count`. When `count` is less than `have` (a late
  reader of a failed turn, 3.2), `rows` is empty and the browser keeps what it has.

### 4.3 Why a long poll

The app's live channel (`/api/events`) is an event stream with a long-poll fallback, because some tunnels hold event
streams back (`http/events.ts`). Its subscriptions are tied to a connection id, and a reconnect must subscribe again
(`tellServer`, `failedConnection`, `waitForPipView` in `web/pip.js`). Many of today's holes live there. A long poll of
whole snapshots has no subscription state:

- a lost answer, a dropped connection, a phone that slept, or a server restart is the next poll, which gets the whole
  turn from durable state;
- it goes through every proxy and tunnel that plain requests go through;
- the browser has one code path.

The cost is one round trip for each update. Partials change about every 100 ms (section 2), and the wake-up comes from
`observeDoc` (5.3), so a phone gets an update each round trip. A partial is sent whole each time (one message, a few
KB); `json()` compresses answers above `MIN_COMPRESS_BYTES`. A delta of `partial` like `liveMessageDelta` can come later
without a change to the model.

## 5. Server side

### 5.1 Files

- New `src/server/assistant-turns.ts`: class `AssistantTurns` (`ask`, `read`, `wait`, `notify`, `following`, `close`),
  and the pure functions `turnState`, `turnRows`, `turnSpeech`, and `turnFailureText`. The pure functions take records
  and give the snapshot, so unit tests need no server.
- `src/server/http/api.ts`: the two routes.
- `src/server/app.ts`: makes `AssistantTurns`; `watching()` asks `assistantTurns.following()` (5.5); `#committed()`
  records `#endedBy` and then calls `assistantTurns.notify(id)` for PiP conversations (5.3, 5.4); `close()` calls
  `assistantTurns.close()`.
- Removed: `Commands.placedEntry`, `GET /api/c/:id/submission/:submissionId`, and their test (section 12).

### 5.2 One atomic read

`read(user, turn, have)` reads the submission (`tx.submission`), `pi.live` (`tx.doc(LiveDoc, pipId)`), and the entries
(`tx.scanEntries`, ascending, from `entry + 1`, up to `answer` for a `done` turn) in one `harness.commit` that writes
nothing. A commit can settle the turn and start the next run, but never between these reads, so the snapshot cannot mix
this turn's `placed` with the next run's partial or entries. Entries are only appended while the server runs (a
compaction or a reset adds an entry; a purge deletes only removed sessions, at startup), so each turn keeps a scan in
memory (`TurnScan`, the last 50 turns): its projected `pi.assistant` rows, the last entry read, and the first entry that
can start a run. A read scans only the entries after the last one read, in the same commit, so a wake-up during a long
tool-using turn reads only what is new (Greptile, PR #470). After a restart, the first read scans the turn again. Pending
approvals come from `app.approvals` and are kept only when `live.run.inputs` has the turn.

The withdraw of a stranded turn (3.3) is a separate commit after the read, which checks again; the read then runs again.

### 5.3 Wake-ups, in order

Polls wait on `AssistantTurns.notify(pipId)`. Two sources call it:

1. **Stored commits, from `app.ts` `#committed()`.** It already handles every stored commit. At its end, for each PiP
   conversation that the commit touched (an entry, a submission, `pi.live`, or `pi.inbox`), it calls `notify`. It runs
   after `#endedAt` and `#endedBy` are set in the same call, so a poll that wakes for a turn's end reads `seenAt`
   (5.4). `AssistantTurns` has no `observeCommits` of its own.
2. **Partials, from one `observeDoc(LiveDoc, pipId)` per PiP conversation.** `AssistantTurns` attaches it when the
   first poll of that conversation waits, and detaches it when the last one leaves. It calls `notify` only while
   `live.run` exists. The end of a run removes `live.run`, so that wake-up comes from `#committed()` only.

Approval changes call `notify` too (`app.approvals.subscribe`, which `app.ts` already has).

### 5.4 The unread dot

The dot shows when `pip.endedAt` (the time PiP last became idle, `app.ts` `#endedAt`) is newer than what this browser
saw. The old code marked "seen" when a later `pip` event came, inside a 5 s window (`pendingPipSeen`), and missed when
the event came late.

New: in `#committed()`, the step that sees PiP's `pi.live.run` go away also records `#endedBy`: the conversation, the
time it gives `#endedAt`, and the submissions that the same commit settled. The snapshot of a terminal turn has `seenAt`
only when the newest record has this turn's submission. The browser then calls `markPipSeen(seenAt)`, which stores the
larger of the two times.

- PiP became idle when this turn ended: the dot does not show for this answer.
- The next run started in the same commit (a queued report): PiP did not become idle, there is no `seenAt`, and the dot
  shows when that run ends. That is a new answer the person did not see.
- A later run ended before the browser read the turn: the newest record is not this turn's, there is no `seenAt`, and
  the dot shows for the later answer.

This needs the inputs to settle in the commit that removes `live.run`. That is true while PiP has no `afterRun` hook
(`PIP_EXTENSIONS`, `pip.ts`); with one, `holdRun` settles them a commit earlier. A comment at `PIP_EXTENSIONS` says so.
`#endedAt` is memory only today, and so is `#endedBy`. After a restart, neither has a value until PiP ends a run.

### 5.5 PiP's notification while the person listens

Today the overlay subscribes to `pipview`, so `app.watching()` is true and PiP's answer sends no push. Without
`pipview`, `AssistantTurns` keeps for each person and PiP conversation `{ openVisible, lastVisibleAt }`. A poll with
`visible=1` adds 1 to `openVisible` when it starts, and when it ends takes 1 away and sets `lastVisibleAt` to now.
`following(userId, id)` is `openVisible > 0` or less than 5 s since `lastVisibleAt`. No timers, and a hidden tab cannot
undo a visible one. The browser starts a new poll when its visibility changes.

### 5.6 Shutdown

`AssistantTurns.close()` answers every waiting poll at once with its current snapshot, detaches every `observeDoc`, and
refuses new waits. `app.close()` calls it before it closes the harness.

## 6. Speech

### 6.1 What the server says

`turnSpeech(rows, partial, state)` gives Markdown, not sound. It skips rows whose `stopReason` is `aborted` or `error`
(a cut or failed attempt that Pi Durable retried); the display keeps them.

- `ack`: the first message of the turn (the kept rows, then the partial) that has words. If a `toolCall` block comes
  after the words in that message, `ack` is the text blocks before the first `toolCall`. A later block exists only when
  the earlier block is complete, so `ack` never grows. Without such a call, there is no `ack`.
- `rest`: only in state `done`. All text blocks of the kept rows after the `ack` blocks, joined by a blank line (all of
  them when there is no `ack`). It can be empty.

Speech stays on the server, as the brief asks: the browser does not decide which words are the acknowledgement. The
`rest` text repeats words that are in `rows`; that costs bytes only once, in the terminal snapshot.

### 6.2 Markdown to speech text

`markdownToSpeechText` (regexes, one of which backtracked) is replaced by `speechText(markdown, maxChars)` in
`web/speech.js`. It uses its own `new Lexer({ gfm: true })` from `marked`, the parser `web/ui.js` uses to draw the
answer, not the global `marked` that `ui.js` configures, so Node and the browser give the same tokens. `marked` is in the
import map in the browser and a dependency in Node.

- Before lexing: `<session-output>` and `</session-output>` become line breaks (as today), and line endings become
  `\n`.
- Tokens, walked through `tokens` (and `items`, `header`, `rows` for lists and tables): `code` becomes "a code block";
  `link`, `image` (its `text`), `strong`, `em`, `del`, `heading`, `paragraph`, `blockquote`, and table cells give the
  text of their children, so a formatted or wrapped link label reads as words; `codespan` gives its text; `escape` its
  character; `br` and `hr` a pause; `space` and `def` nothing; list items one line each; table cells joined by ", ".
- `html` tokens: `<br>` becomes a line break; `<script>` and `<style>` blocks go with their content; other tags go and
  the text inside stays.
- After the walk: named and numeric entities are decoded (`&amp;`, `&lt;`, `&gt;`, `&quot;`, `&#39;`, `&apos;`,
  `&nbsp;`, `&#NN;`, `&#xNN;`), because the lexer decodes only some; spaces fold; paragraphs stay as pauses.
- The cap of 2,000 characters stays.

### 6.3 What the browser speaks

One queue of utterances for each turn, in order:

1. **Instant acknowledgement** ("One moment.", ...), when `POST /api/pip/ask` answers with a turn that is not terminal
   and has no `ack` yet. A send that fails says nothing, and a Retry that finds a finished turn says only the answer.
2. **`ack`**, the first time a snapshot has it and the turn is not terminal. If the instant acknowledgement still
   plays, it is cut first (its `signal` aborts), and `ack` starts when that `speak` has settled.
3. **The end**, the first time a snapshot is `done`: `rest` when `ackHandled`, else `[ack, rest]` without empty
   parts, joined by a blank line. It waits for PiP's utterance before it; the instant acknowledgement, if it still
   plays, is cut as in step 2. While a PiP utterance (not the instant one) plays, the end is prepared with
   `prepare(text, { prefetch: true })`.

`stopped` and `failed` add nothing. The first snapshot with answer words calls `prepare` once, as now. Stop, Escape,
close, and a new hold empty the queue and abort the current `speak`. The queue tells a cut of the instant
acknowledgement (it goes on) from a stop (it ends), because Pippen voice resolves, not rejects, an aborted `speak`.

**Phase from state, not from steps.** The phase is computed after each change: `speaking` while an utterance plays;
otherwise `thinking` while the turn is `queued` or `working`; otherwise `done`. Today's code sets the phase in each
callback, and a missed callback left "Speaking" stuck. Now no state can stay `speaking` once the queue is empty.

**Sound blocked.** Each turn's queue has a `soundBlocked` flag. When any `speak` of the turn, the instant one too,
rejects with the provider's "allow sound" error, the flag is set. From then on, the queue calls neither `speak` nor
`prepare` for that turn. The text of the utterance that failed (unless it was the instant one) and every later PiP
utterance go to a replay buffer. `ackHandled` is set when `ack` is queued or put in the buffer, so step 3 never adds
`ack` twice. When the turn is terminal and nothing plays, **Play reply** shows; a tap (which unlocks
sound) speaks the buffer and clears the flag. The provider's own watchdogs (Pippen voice: no audio, a suspended context,
a stalled stream) stay as they are: they end `speak`, and the phase follows.

## 7. Browser side

### 7.1 Files

- New `web/assistant-turn.js`: `askTurn(text, requestId)` (the POST; it answers the first snapshot) and
  `followTurn(snapshot, onSnapshot)`, the poll loop. It keeps `have`, `v`, and the rows (it appends `rows` at `have`).
    - It aborts the poll it has before it starts another, so at most one poll is open.
    - Each poll has a 35 s timeout (an `AbortController`), longer than the server's 25 s, for half-open sockets after
      sleep or a network change.
    - On `visibilitychange` to visible, and on `online`, it aborts the poll and polls again at once, with the backoff
      reset. On any change of visibility it polls again, so the server knows (5.5).
    - It retries a failed poll after 0.5, 1, 2, then 5 s. It stops on 401, 403, and 404, on a terminal snapshot, and when
      its handle is closed.
    - No Preact, no store; Node tests can drive it with a fake `fetch`.
- `web/assistant-state.js`: dictation, hold and release, keyboard, wake lock, and the `pocket.speech` calls stay. The
  turn part is rewritten on `assistant-turn.js`, with the speech queue of 6.3. The answer and the activity line come
  from `itemsOf(rows, partial)` as now, but on the turn's rows only.
- `web/speech.js`: `speechText` replaces `markdownToSpeechText`.
- `web/pip.js`: the watcher and send parts for the old overlay go (section 12). `markPipSeen(at)` stores `at` when it is
  a number, else the current `pip.endedAt` (the panel's `useEffect` calls it with no argument).
- `web/assistant-mode.js`: renders the snapshot fields. A `queued` turn says "Waiting for PiP". The htm fixes of PR #469
  come over (section 9).

### 7.2 Kept

Hold and release (`assistant-hold.js`), the keyboard rules, Hush dictation, the Line visual (`assistant-line.js`), the
phone entry points, the wake lock, focus handling, the dictation-error Retry, `formatActivityDone`, and the
`pocket.speech` seam (`speak`, `prepare`, `unlock`).

### 7.3 Request ids and Retry

The browser makes one `requestId` when it keeps words to send: when dictation settles, and on the dictation-error path
that keeps the words for Retry. Retry sends the same words with the same id. When the first answer was lost after the
server took the message, Retry gets the same turn. When the first request failed before the server took it, Retry sends
it now. A new hold makes a new id. A failed send keeps the words in the overlay and in PiP's box (`savePipDraft`), as
now; a Retry that works takes them out of the box (`clearSavedPipDraft`).

## 8. Edge cases

| Case                                                       | How the design handles it                                                                                                                               |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Masked secret (`host.hide`)                                | The turn is found by its submission id. Stored words are never compared.                                                                                |
| Slash command, prompt template, `/skill:`                  | Same: the server expands; the id finds the entry.                                                                                                       |
| An earlier message of the person still queued              | It is another submission. The turn's rows start after its own `entry`. If one boundary places both, that run's answer settles both (3.4).               |
| The run before the turn fails, and the turn stays queued   | The read sees `queued` with no run, withdraws it, and shows `failed` (3.3).                                                                             |
| A report mid-turn                                          | Reports are `followUp`: they start their own run after this turn's `answer`, so they are never in the turn. The read is atomic (5.2), so it cannot mix. |
| A steered webhook mid-turn                                 | It joins the live run. Its words are a user entry, never sent. The run's answer settles this turn too (3.4).                                            |
| Another person's message                                   | PiP is its person's alone (403 for others); a read is checked against `u:<user>:a-`.                                                                    |
| A lost HTTP answer, then Retry                             | `requestId` is admitted once; the route returns the existing turn before any work.                                                                      |
| Two sends at once with one id                              | `ask` coalesces them in memory; Pi Durable admits one submission in any case.                                                                           |
| A request id of a `write` (a note)                         | The `a-` prefix keeps them apart; a non-`input` match answers 409.                                                                                      |
| A dropped connection, a phone that slept, a server restart | The next poll reads the turn from durable state; a 35 s timeout and the `visible` and `online` events start it. A cut run resumes in Pi Durable.        |
| A failed or stopped turn                                   | Exact rows while `runFailure` names it (3.2); a later reader gets a safe prefix; rows only grow.                                                        |
| A turn withdrawn while queued                              | No `entry`: no rows, state `stopped`.                                                                                                                   |
| Start fresh, a turn limit, an update that orphans the run  | `stopped` with "PiP started a new context.", or `failed` with `turnFailureText`, never a blank error.                                                   |
| The unread dot                                             | `seenAt` only for the run end that settled this turn, and the wake-up comes after it is recorded (5.3, 5.4).                                            |
| Streaming updates                                          | `observeDoc(LiveDoc)` wakes polls for each partial, not only for stored commits (5.3).                                                                  |
| "Speaking" stuck when sound is blocked                     | The phase is computed from the queue; the provider's watchdogs end `speak`; `soundBlocked` stops further tries; Play reply keeps the words (6.3).       |
| A cut or failed attempt that Pi Durable retried            | Its row shows, but speech skips it (6.1).                                                                                                               |
| PiP's push while the person listens                        | `following()` counts the open visible polls (5.5).                                                                                                      |
| PiP turned off mid-turn                                    | Its run stops: the turn reads `stopped` (no `ensure()` on the read). The overlay closes, as now, when `pipAvailable()` is false.                        |
| PiP's run waits for an approval                            | `approvals` shows only while this turn's run is live. **Open in PiP** reviews it, as now.                                                               |
| The person signs out while a phone sleeps                  | The poll gets 401 and stops.                                                                                                                            |
| Server shutdown with polls open                            | `close()` answers them and detaches the observers (5.6).                                                                                                |
| Markdown in speech                                         | A real lexer: entities, HTML, formatted and wrapped link labels, unfinished links in linear time (6.2). The cap stays.                                  |

## 9. From PR #469 (`dbe8288d`)

Kept: the htm line-break fixes in `web/assistant-mode.js` ("Esc closes", the approval line) and the one-string setup
paragraphs in `src/server/extensions/hush/index.js` and `src/server/extensions/pippen-voice/index.js`, with their UI
test assertions. Dropped: the link regex in `web/speech.js` (`speechText` replaces it) and the Retry request id in
`web/pip.js` (section 7.3 replaces it).

## 10. Test plan

**Server, `test/assistant-turns.test.ts`** (scripted model, no browser):

1. Ask and read: the first snapshot comes from the POST; `working`, then `done`; rows are only the assistant entries
   after the turn's entry; `rest` is the answer.
2. Idempotency: the same `requestId` twice in a row, and twice at once, gives one turn, one user entry, and one
   `Commands.submit` call.
3. Access: another person (403); a report's submission (`p:`); a message from PiP's box; a note (`write`, 409 on ask, 404
   on read); a submission of another conversation; `:turn` not a number; a negative `have`; a bad `requestId`; PiP
   turned off (the read still works and gives `stopped`).
4. A report mid-turn: a follow report queued while the turn runs is not in the turn's rows, and starts after `answer`.
5. A queued earlier message of the same person: the turn shows only rows after its own entry.
6. A stranded turn: the run before it fails; the read withdraws it and gives `failed`.
7. A masked secret, and a slash command (prompt template): the turn is found and complete.
8. A lost answer and Retry: a second ask with the same id after `done` returns the `done` snapshot, and no second entry
   exists.
9. Reconnect: a read with the last `v` waits and answers on the next commit; a partial wakes it through `observeDoc`
   before the partial is stored; `have` returns only new rows and the same `v`; a new `AssistantTurns` gives the same
   snapshot.
10. Speech: a tool-using turn gives `ack` (the first sentence) and a `rest` without it; a plain turn gives no `ack`; an
    aborted attempt row is skipped.
11. Stopped and failed turns: state and error for each reason; exact rows with `pi.system` after the entry while
    `runFailure` names the turn; a safe prefix after a later run; no rows without `entry`.
12. `seenAt`: present when PiP became idle at the turn's end, also when the poll woke for that end; absent when a queued
    report started the next run.
13. `following()`: true during a poll with `visible=1`; a hidden poll beside it does not change that; false 5 s after
    the last visible poll.
14. `close()`: a waiting poll answers at once.

**Browser module, `test/assistant-turn.test.ts`** (Node, fake `fetch`): one poll at a time, rows appended at `have`,
backoff, stop on 401, 403, 404, and terminal, the 35 s timeout, and a new poll on `visible` and `online`.

**Speech, `test/speech.test.ts`:** links (also wrapped and formatted labels), images, reference links, fenced and
unclosed code, inline code, escapes, tables, lists, headings, quotes, emphasis, named and numeric entities,
`<session-output>`, `<br>`, other HTML, the cap, and a long unfinished link in linear time.

**UI, `test/assistant-mode-ui.test.ts`** (real Chromium, fake dictation and fake speech), rewritten on the new flow.
Every behaviour assertion that still applies is kept: the shortcuts, focus, Hush setup, hold on phone entry points,
Android back, the home-screen shortcut, the canvas, the screen-reader regions, the activity line, `prepare` and `speak`
order, Stop, the instant acknowledgement, the tool-turn acknowledgement and the rest, Play reply, the wake lock, a
dictation error and Retry, and a failed send with Retry. Assertions about anchors and the `pipview` stream go. New: the
overlay makes no `pipview` subscription; a report and a queued message do not show; Retry after a lost answer shows the
first turn and says no "One moment."; the dot does not show after a turn; with sound blocked, only one `speak` fails and
Play reply has the whole answer.

**Before done:** the full `npm test` (one known local failure: "colors someone chose are kept…"), `npm run check`,
`npm run lint`, Prettier, and a run in a real browser on a throwaway server (`node test/serve.ts 8894`).

## 11. Going live

The change touches `src/server/app.ts`, `src/server/http/api.ts`, and a new server module, so the live server needs a
restart. Browsers reload by themselves. An old tab that still runs the old overlay calls the removed submission route
and gets a 404; its overlay then shows the reply only after a reload.

## 12. What is removed

Every item here goes; the implementation report lists each one as removed, kept, or not sure.

**`web/assistant-state.js`:** `VIEW_WAIT_MS`; `unwatchPip`; `lastPipView`; `turnAnchorId`; `turnSubmission`;
`turnEntryId`; `turnLookupBusy`; `turnLookupTimer`; `turnPipId`; `turnPrepared`, `turnAckSpoken`,
`turnAckReplyCount`, `turnSpeechStopped`, `pendingFinalSpeech`, `turnComplete`, `turnDoneCaptured`,
`turnPrevEndedAt` (replaced by the snapshot and the speech queue); `pendingPipSeen` and its `store.subscribe` branch;
the module-level `sending` (a copy of `state.sending`); `ensureWatchingPip`; `stopWatchingPip`; `clearTurnMessage`;
`LOOKUP_RETRY_MS`; `lookUpTurnEntry`; `syncFromPipView` (its row filter, the cut at the next user entry, the queued
check, the `stopReason` error and abort reading, the ack and final rules); the imperative phase steps in `startSpeech`;
`state.viewUnavailable` (in `state`, `sameSnapshot`, `resetTurnDisplay`, `setFinishedAnswerAnnouncement`, and
`sendTurn`); the imports `api` and `isRow` (`store.js`), `sendToPip`, `waitForPipView`, and `watchPip` (`pip.js`), and
`markdownToSpeechText` (`speech.js`).

**`web/assistant-mode.js`:** the `viewUnavailable` destructure, its part of `isReading`, the `!viewUnavailable` guard
on **Open in PiP**, and the "Live view isn't ready yet" notice.

**`web/pip.js`:** `watchers`; `watchPip`; `waitForPipView`; `sendToPip`; `subscribedConnection` (only for
`waitForPipView`); `failedConnection` (only to stop the retry loops of `watchPip`, `waitForPipView`, and `sendToPip`;
a failed open of the panel already closes it) and every branch that reads it; `pipWanted` (it becomes
`state.pipOpen`) and the watcher-only branches in `tellServer` and in the `store.subscribe` listener; the
`submit`/`send` split (`submit` exists only so `sendToPip` can read `submissionId`). Each of these is checked against
the panel and the board before it goes; one that the panel still needs stays, and the report says so.

**`web/speech.js` and `web/speech.d.ts`:** `markdownToSpeechText`, its `ENTITIES` table, its declaration, and the
header line "Pure module with no imports".

**`src/server/` and `test/`:** `Commands.placedEntry` (`commands.ts`); the `submission` route in
`http/conversation-routes.ts`; the `placedEntry` assertions in `test/prompts.test.ts`; the `sendToPip`, `watchPip`,
anchor, and `pipview` scaffolding in `test/assistant-mode-ui.test.ts`.

## 13. Review changes

| Finding                                            | Change                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Queued turn stranded after a failed run         | Adopted, the preferred option: the read withdraws it and gives `failed` (3.1, 3.3).                                                  |
| 2. Deferred partials do not reach `observeCommits` | Adopted: one shared `observeDoc(LiveDoc)` per PiP conversation while polls wait (5.3).                                               |
| 3. Rows rule breaks on `pi.system`                 | Adopted: exact rows while `runFailure` names the turn; a later reader stops only at `pi.user`, upload input, `pi.reset` (3.2).       |
| 4. No `entry`; reasons outside `FAILED_RUN`        | Adopted: no scan without `entry`; `reset` is `stopped`; `turnFailureText` for every reason (3.1, 3.2).                               |
| 5. Order of `#endedBy` and the wake-up             | Adopted: `#committed()` records, then calls `notify`; `observeDoc` wakes only while `live.run` exists (5.3).                         |
| 6. Torn reads                                      | Adopted: one read-only commit (5.2); `partial` and `approvals` only when `live.run.inputs` has the turn.                             |
| 7. `marked` entities, HTML, link labels            | Adopted: own `Lexer`, children walked, HTML and entities handled (6.2).                                                              |
| 8. Repeated stalls when sound is blocked           | Adopted: per-turn `soundBlocked`; preemption and stop told apart; no prefetch while the instant one plays (6.3).                     |
| 9. Retried attempts in speech                      | Adopted: speech skips `aborted` and `error` rows; the end joins `[ack, rest]` without empty parts (6.1, 6.3).                        |
| 10. `v`, input checks, `ensure()`, client poll     | Adopted: `v` of the whole turn; checks of `:turn`, `have`, `v`; no `ensure()` on GET; 401 stops; 35 s timeout; repoll (4.2, 7.1).    |
| 11. Concurrent asks, `write` ids                   | Adopted both: coalescing `Map`, the `a-` prefix, and 409 for a non-`input` match (4.1).                                              |
| 12. Many tabs, shutdown                            | Adopted: `{ openVisible, lastVisibleAt }`; `close()` (5.5, 5.6).                                                                     |
| 13. Dictation-error id; first snapshot             | Adopted: an id on that path too; the POST answers the first snapshot, and the instant acknowledgement depends on it (4.1, 6.3, 7.3). |
| Note: speech text on the client                    | Not adopted: the brief puts the choice of the acknowledgement on the server; `rest` costs bytes only once (6.1).                     |
| Note: an earlier queued message in one run         | Stated in 2 and 3.4.                                                                                                                 |
| Note: `afterRun` hooks and `seenAt`                | Stated in 5.4, with a comment at `PIP_EXTENSIONS`.                                                                                   |
| Note: scans of tool results                        | Adopted: the scan projects only `pi.assistant` entries, and each read scans only new entries (5.2).                                  |
| Slop list                                          | Folded into section 12.                                                                                                              |
| R2-1. The withdraw reads as stopped, and races     | Adopted: one commit that checks again, removes the inbox item, and settles `run_failed` (3.1, 3.3).                                  |
| R2-2. Play reply repeats `ack`                     | Adopted: `ackHandled` (6.3).                                                                                                         |
| R2-3. Guardrails                                   | Applied in the code: paged scans, a bounded cache, one `observeDoc` attach at a time, tight list items, linear HTML stripping.       |
