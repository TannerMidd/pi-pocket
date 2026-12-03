# Assistant turns (design for 0.32.0)

Status: design, for review. Facts were checked in this checkout (Pi Pocket 0.32.0-beta.5, `@earendil-works/pi-durable`
1.7.0).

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
and `harness/generation.js`.

- **A submission record says where the message is.** `SubmissionRecord` (type `input`) is `queued` (in `pi.inbox`, no
  entry), `placed` (`entry`: its transcript entry; it is an input of the live run), `done` (`entry` and `answer`: the
  entry of the answer that settled it), or `unanswered` (`reason`, `detail`, maybe `entry`).
- **One run at a time.** `pi.live.run` exists exactly while the conversation is busy. `run.inputs` lists the placed
  submissions that this run settles. A steer placed at a `postTools` boundary joins `run.inputs` of the same run. A
  run that answers settles every input `done` with the same `answer` (`endRun`, `concludeAnswer`).
- **Only the live run writes assistant entries.** While a submission is `placed`, every `pi.assistant` entry after its
  `entry` comes from the run that settles it. `live.generation.message` is that run's partial answer. Pending approvals
  of the conversation are that run's tool calls.
- **Runs start with input entries.** A run starts only when a boundary or an admission places input entries
  (`startRun` after `applyBoundary`), or by a `continue` submission. Pi Pocket never submits `continue` (no `type:
"continue"` in `src/server`). A failed or stopped run starts no run in its own commit: Pi Pocket uses the default
  `afterFailedRun: "keep"` (`harness/agent.js`), and the abort handler ends the run with no `startRun`.
- **A request id is admitted once.** `admitSubmission` returns the existing submission for a `requestId` that the
  conversation has already. `Commands.submit` builds the id as `u:<user id>:<key>` (`ownRequest`) for a person's own
  message, and `p:<user id>:<key>` (`requestFor`) for one sent for them (PiP's follow reports, schedules).
- **Reports and webhooks.** PiP's follow reports are `followUp` (`pip.ts` `#report`): they wait for the run to end and
  start a run of their own. A webhook can be set to `steer` (`hooks.ts`): then it can join the live run.

## 3. The turn model

A **turn** is one submission of the person's own words to their PiP, made through assistant mode. Its id is the
submission id. The server derives everything about a turn from durable state at the time of the read. It keeps no turn
record in memory and no new document.

| Submission                     | Turn state | Rows of the turn (projected `pi.assistant` entries)                                  |
| ------------------------------ | ---------- | ------------------------------------------------------------------------------------ |
| `queued`                       | `queued`   | none                                                                                 |
| `placed`                       | `working`  | every `pi.assistant` entry after `entry`, plus the live partial of `live.generation` |
| `done`                         | `done`     | `pi.assistant` entries in (`entry`, `answer`]                                        |
| `unanswered`, reason `aborted` | `stopped`  | see below                                                                            |
| `unanswered`, other reason     | `failed`   | see below, and `error` from `failureText` (`app.ts`)                                 |

**Rows of a turn that ended without an answer.** No durable field gives the last entry of a failed run. The rule is: the
`pi.assistant` entries after `entry`, up to the first entry after `entry` that is not `pi.assistant` or
`pi.tool-result`. A later run starts with an input entry (section 2), so this rule never takes another run's words. It
can stop early: a steer or a compaction in the middle of a failed run hides the rest of that run from a reader that
comes late. A browser that followed the turn live has those rows already, and rows only grow (section 4.3), so it keeps
them.

Only assistant entries are rows. The overlay's `itemsOf` (`web/turns.js`) reads only rows; tool results are not rows.
User entries, notes, compaction summaries, and resets are never sent. So the words of a report, a webhook, or another
message never reach the overlay.

**The answer is Pi Durable's answer.** When a steered webhook joins the run, that run settles both inputs with one
answer. That answer is the answer to the person's request too, so the turn shows it and speaks it. The webhook's own
words do not show. This is a fact of the run, not a guess.

## 4. API

Both routes are under `/api/pip/`, next to `POST /api/pip`. They use the session cookie and the `X-Pocket` header like
every API route.

### 4.1 `POST /api/pip/ask`

Body: `{ text: string, requestId: string }`. `requestId` must match `^[A-Za-z0-9_-]{8,64}$`, so `clientKey` keeps it
whole and a Retry finds the same request (an empty key would become a random one).

1. `app.pip.ensure(user)`: 403 for a person who is not the owner, 409 when PiP is off.
2. Look up `submissionByRequest(pipId, ownRequest(user.id, requestId))`. If it exists, answer with it, and do nothing
   else: no second message, no second title change, no second unanswered notice.
3. Else `app.commands.submit(pipId, user, { text, requestId, mode: "steer" })`. This is the path of PiP's box: hidden
   values are masked, `/skill:` and prompt templates expand, spend limits and PiP-off checks apply. Two requests with
   the same id at the same time both reach Pi Durable, which admits one submission and returns it to both.

`steer` always: while PiP works, the words go in at the next boundary, as PiP's box does now (`sendToPip` chose
`steer` when busy); while PiP is idle, `steer` starts a run like `followUp`. The server decides, so the browser's old
check of `busy` (a race) goes.

Answer: `{ turn: number, pip: number }`. An error answers with the status and message of `Commands.submit` (400, 409,
429 for a spend limit, and so on).

### 4.2 `GET /api/pip/turns/:turn?have=<n>&v=<v>&visible=<0|1>`

The stream of one turn, as a long poll. Each answer is a whole snapshot, except rows the browser has.

- **Access.** 404 unless the submission exists, is of type `input`, is in this person's PiP conversation
  (`app.pip.idOf(user.id)`), and its request id is this person's own (`requestPerson` gives this user and `wrote:
true`). A report (`p:`) or another person's message is never a turn. The owner check of `ensure` applies too.
- **Long poll.** The server builds the snapshot and its fingerprint `v` (`fingerprint` from `web/text-hash.js`, as the
  views use). If `v` equals the query's `v`, it waits until a commit touches PiP's conversation (an entry, a submission,
  `pi.live`, or `pi.inbox`; `Session.observeCommits`) or an approval changes (`app.approvals.subscribe`), then builds
  again. It answers when `v` differs, or after 25 s with the same `v`. When the browser goes away, the wait ends
  (`response.on("close")`).
- **Rows only grow.** `have` is how many rows the browser has. The answer has `rows` from index `have`, and `count`, the
  number of rows the server has. When `count` is less than `have` (a late reader of a failed turn, section 3), `rows`
  is empty and the browser keeps what it has.

Snapshot:

```ts
type TurnSnapshot = {
    turn: number;
    pip: number; // PiP's conversation id, for links and images in the answer
    state: "queued" | "working" | "done" | "stopped" | "failed";
    rows: ClientEntry[]; // projected pi.assistant entries, from index `have`
    count: number;
    partial?: ClientBlock[]; // the live run's partial answer, only while this turn's run streams
    approvals: { id: string; tool: string }[]; // only while this turn's run waits
    error?: string; // failed
    speech: { ack?: string; rest?: string }; // Markdown, section 6
    seenAt?: number; // section 5.3
    v: string;
};
```

### 4.3 Why a long poll

The app's live channel (`/api/events`) is an event stream with a long-poll fallback, because some tunnels hold event
streams back (`http/events.ts`). Its subscriptions are tied to a connection id, and a reconnect must subscribe again
(`tellServer`, `failedConnection`, `waitForPipView` in `web/pip.js`). Many of today's holes live there. A long poll of
whole snapshots has no subscription state:

- a lost answer, a dropped connection, a phone that slept, or a server restart is the next poll, which gets the whole
  turn from durable state;
- it goes through every proxy and tunnel that plain requests go through;
- the browser has one code path.

The cost is one round trip for each update. While PiP streams, `pi.live` commits about every 90 ms, so a phone gets an
update each round trip. A partial answer is sent whole each time (one message, a few KB). This is acceptable for one
turn; if it is not, a delta of `partial` like `liveMessageDelta` can come later without a change to the model.

## 5. Server side

### 5.1 Files

- New `src/server/assistant-turns.ts`: class `AssistantTurns` (`ask`, `read`, `wait`, `following`) and the pure
  functions `turnRows`, `turnSpeech`, and `turnState`. The pure functions take records and give the snapshot, so unit
  tests need no server.
- `src/server/http/api.ts`: the two routes.
- `src/server/app.ts`: makes `AssistantTurns`; `watching()` asks `assistantTurns.following()` (5.2); the `pi.live`
  busy-to-idle step records which submissions the ending run settled (5.3).
- Removed: `Commands.placedEntry` and `GET /api/c/:id/submission/:submissionId` (`conversation-routes.ts`), and their
  test in `test/prompts.test.ts`. Only the old overlay used them.

### 5.2 PiP's notification while the person listens

Today the overlay subscribes to `pipview`, so `app.watching()` is true and PiP's answer sends no push. Without
`pipview`, `AssistantTurns` counts the open polls of each person on each PiP conversation, with the last `visible`
flag. `following(userId, id)` is true while such a poll is open, or for 5 s after one ended, and the last flag was
`visible=1`. The browser sends `document.visibilityState`, and starts a new poll when it changes.

### 5.3 The unread dot

The dot shows when `pip.endedAt` (the time PiP last became idle, `app.ts` `#endedAt`) is newer than what this browser
saw. The old code marked "seen" when a later `pip` event came, inside a 5 s window (`pendingPipSeen`), and missed when
the event came late.

New: in the commit where PiP's `pi.live.run` goes away, `app.ts` records the time and the submissions that the same
commit settled (`#endedBy`: conversation, time, submission ids). The snapshot of a terminal turn has `seenAt` only when
the newest record has this turn's submission. The browser then calls `markPipSeen(seenAt)`, which stores the larger of
the two times.

- PiP became idle when this turn ended: the dot does not show for this answer.
- The next run started in the same commit (a queued report): PiP did not become idle, there is no `seenAt`, and the dot
  shows when that run ends. That is a new answer the person did not see.
- A later run ended before the browser read the turn: the newest record is not this turn's, there is no `seenAt`, and
  the dot shows for the later answer.

`#endedAt` is memory only today, and so is `#endedBy`. After a restart, neither has a value until PiP ends a run.

## 6. Speech

### 6.1 What the server says

`turnSpeech(rows, partial)` gives Markdown, not sound:

- `ack`: the first message of the turn (rows, then the partial) that has words. If a `toolCall` block comes after the
  words in that message, `ack` is the text blocks before the first `toolCall`. A later block exists only when the
  earlier block is complete, so `ack` never grows. Without such a call, there is no `ack`.
- `rest`: only in state `done`. All text blocks of the turn after the `ack` blocks, joined by a blank line (all of them
  when there is no `ack`).

### 6.2 Markdown to speech text

`markdownToSpeechText` (regexes, one of which backtracked) is replaced by `speechText(markdown, maxChars)` in
`web/speech.js`, built on `marked`'s `Lexer`, the parser that `web/ui.js` uses to draw the answer. It walks the tokens:
`code` becomes "(code)", `link` and `image` become their text (a wrapped label too), `codespan` its text, `html` and
`def` nothing, `table` cells joined by ", ", list items as lines, `br` and paragraphs as pauses, entities decoded by
the lexer. The cap of 2,000 characters stays. `marked` is an import map entry in the browser and a dependency in Node,
so the Node tests import the same module.

### 6.3 What the browser speaks

One queue of utterances for each turn, in order:

1. **Instant acknowledgement** ("One moment.", ...), when `POST /api/pip/ask` answers: the server accepted the turn.
   A send that fails says nothing.
2. **`ack`**, the first time a snapshot has it and the turn is not terminal. It cuts the instant acknowledgement if
   that still plays.
3. **The end**, the first time a snapshot is `done`: `rest` when `ack` was spoken, else `ack` and `rest` together. It
   waits for the utterance before it, and is prepared (`prepare(text, { prefetch: true })`) meanwhile.

`stopped` and `failed` add nothing. The first snapshot with answer words calls `prepare` once, as now. Stop, Escape,
close, and a new hold empty the queue and abort the current `speak` (`signal`).

**Phase from state, not from steps.** The phase is computed after each change: `speaking` while an utterance plays;
otherwise `thinking` while the turn is `queued` or `working`; otherwise `done`. Today's code sets the phase in each
callback, and a missed callback left "Speaking" stuck. Now no state can stay `speaking` once the queue is empty.

**Play reply.** When `speak` rejects with the provider's "allow sound" error, the queue keeps the text of that utterance
and the PiP utterances after it (never the instant acknowledgement). When the turn is terminal and the queue is idle,
**Play reply** shows; a tap speaks the kept text. The provider's own watchdogs (Pippen voice: no audio, a suspended
context, a stalled stream) stay as they are: they end `speak`, and the phase follows.

## 7. Browser side

### 7.1 Files

- New `web/assistant-turn.js`: `askPip(text, requestId)` and `followTurn(turn, onSnapshot)`, the poll loop. It keeps
  `have`, `v`, and the rows; it retries a failed poll after 0.5, 1, 2, then 5 s; it stops on 403 and 404, on a terminal
  snapshot, and when its handle is closed. No Preact, no store.
- `web/assistant-state.js`: dictation, hold and release, keyboard, wake lock, and the `pocket.speech` calls stay. The
  turn part is rewritten on `assistant-turn.js`. The answer and the activity line come from `itemsOf(rows, partial)` as
  now, but on the turn's rows only.
- `web/speech.js`: `speechText` replaces `markdownToSpeechText`.
- `web/pip.js`: `sendToPip`, `waitForPipView`, and `watchPip` (with its watcher count) go; nothing else uses them.
  `markPipSeen(at)` takes an optional time. `savePipDraft` and `clearSavedPipDraft` stay.
- `web/assistant-mode.js`: renders the snapshot fields. The "live view is not ready" notice goes. A `queued` turn says
  "Waiting for PiP". The htm fixes of PR #469 come over (section 9).

### 7.2 Removed from `assistant-state.js`

`VIEW_WAIT_MS`, `turnAnchorId`, `turnSubmission`, `turnEntryId`, `turnLookupBusy`, `turnLookupTimer`,
`LOOKUP_RETRY_MS`, `lookUpTurnEntry`, `clearTurnMessage`, `syncFromPipView` (its row filter, the cut at the next user
entry, the queued check, the ack and final rules), `turnPrevEndedAt`, `pendingPipSeen` and its store subscriber branch,
`viewUnavailable`, `ensureWatchingPip`, `stopWatchingPip`, `lastPipView`, and the imperative phase steps in
`startSpeech`. About 450 of its 1,467 lines.

### 7.3 Kept

Hold and release (`assistant-hold.js`), the keyboard rules, Hush dictation, the Line visual (`assistant-line.js`), the
phone entry points, the wake lock, focus handling, the dictation-error Retry, `formatActivityDone`, and the
`pocket.speech` seam (`speak`, `prepare`, `unlock`).

### 7.4 Request ids and Retry

The browser makes one `requestId` when dictation settles, and keeps it with the words. Retry sends the same words with
the same id. When the first answer was lost after the server took the message, Retry gets the same turn. When the first
request failed before the server took it, Retry sends it now. A new hold makes a new id. A failed send keeps the words in
the overlay and in PiP's box (`savePipDraft`), as now.

## 8. Edge cases

| Case                                                       | How the design handles it                                                                                                                                            |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Masked secret (`host.hide`)                                | The turn is found by its submission id. Stored words are never compared.                                                                                             |
| Slash command, prompt template, `/skill:`                  | Same: the server expands; the id finds the entry.                                                                                                                    |
| An earlier message of the person still queued              | It is another submission. The turn's rows start after this turn's own `entry`. If both are placed in one run, that run's answer settles both, and the turn shows it. |
| A report mid-turn                                          | Reports are `followUp`: they start their own run after this turn's `answer`. Its rows are after `answer`, so never in the turn.                                      |
| A steered webhook mid-turn                                 | It joins the live run. Its words are a user entry, never sent. The run's answer settles this turn too, so the turn shows it (section 3).                             |
| Another person's message                                   | PiP is its person's alone (`ensure` is owner only, 403 for others); a turn read is checked against `u:<user>`.                                                       |
| A lost HTTP answer, then Retry                             | `requestId` is admitted once; the route returns the existing turn before any work.                                                                                   |
| Two sends at once with one id                              | Pi Durable admits one submission; both get its id.                                                                                                                   |
| A dropped connection, a phone that slept, a server restart | The next poll reads the turn from durable state. A run cut off by a restart resumes in Pi Durable; its turn goes on.                                                 |
| A failed turn read late                                    | Conservative rows (section 3); rows only grow, so a follower keeps what it had.                                                                                      |
| The unread dot                                             | `seenAt` only for the run end that settled this turn (section 5.3).                                                                                                  |
| "Speaking" stuck when sound is blocked                     | The phase is computed from the speech queue; the provider's watchdogs end `speak`; Play reply keeps the words.                                                       |
| PiP's push while the person listens                        | `following()` counts the open polls (section 5.2).                                                                                                                   |
| PiP turned off mid-turn                                    | Its run stops: the turn ends `stopped`. The overlay closes, as now, when `pipAvailable()` is false.                                                                  |
| PiP's run waits for an approval                            | `approvals` shows only while this turn's run is live. **Open in PiP** reviews it, as now.                                                                            |
| The partial answer of an attempt that failed and retried   | It becomes an aborted entry (`convertPartial`) and stays a row. `ack` was spoken once; it is not spoken again.                                                       |
| A long answer                                              | `speechText` caps at 2,000 characters, as now.                                                                                                                       |

## 9. From PR #469 (`dbe8288d`)

Kept: the htm line-break fixes in `web/assistant-mode.js` ("Esc closes", the approval line) and the one-string setup
paragraphs in `src/server/extensions/hush/index.js` and `src/server/extensions/pippen-voice/index.js`, with their UI
test assertions. Dropped: the link regex in `web/speech.js` (`speechText` replaces it) and the Retry request id in
`web/pip.js` (section 7.4 replaces it).

## 10. Test plan

**Server, `test/assistant-turns.test.ts`** (scripted model, no browser):

1. Ask and read: `queued` or `working`, then `done`; rows are only the assistant entries after the turn's entry;
   `rest` is the answer.
2. Idempotency: the same `requestId` twice in a row, and twice at once, gives one turn and one user entry.
3. Access: another person (403 on ask, 404 on read); a report's submission (`p:`); a submission of another
   conversation; a non-numeric id; a bad `requestId`.
4. A report mid-turn: a follow report queued while the turn runs is not in the turn's rows, and starts after `answer`.
5. A queued earlier message of the same person: the turn shows only rows after its own entry.
6. A masked secret: the turn is found and complete.
7. A slash command (prompt template): the turn is found and complete.
8. A lost answer and Retry: a second ask with the same id after `done` returns the turn, and no second entry exists.
9. Reconnect: a read with the last `v` waits and answers on the next commit; `have` returns only new rows; a new
   `AssistantTurns` gives the same snapshot (no memory state).
10. Speech: a tool-using turn gives `ack` (the first sentence) and a `rest` without it; a plain turn gives no `ack`.
11. Stopped and failed turns: state, `error`, and the conservative rows.
12. `seenAt`: present when PiP became idle at the turn's end; absent when a queued report started the next run.
13. `following()`: true during a poll with `visible=1`, false with `visible=0`, false 5 s after the last poll.

**Speech, `test/speech.test.ts`:** links (also wrapped labels), images, reference links, fenced and unclosed code,
inline code, tables, lists, headings, quotes, emphasis, entities, HTML, the cap, and a long unfinished link in linear
time.

**UI, `test/assistant-mode-ui.test.ts`** (real Chromium, fake dictation and fake speech), rewritten on the new flow.
Every behaviour assertion that still applies is kept: the shortcuts, focus, Hush setup, hold on phone entry points,
Android back, the home-screen shortcut, the canvas, the screen-reader regions, the activity line, `prepare` and `speak`
order, Stop, the instant acknowledgement, the tool-turn acknowledgement and the rest, Play reply, the wake lock, a
dictation error and Retry, and a failed send with Retry. Assertions about anchors and the `pipview` stream go. New: the
overlay makes no `pipview` subscription; a report and a queued message do not show; Retry after a lost answer shows the
first turn; the dot does not show after a turn.

**Before done:** the full `npm test` (one known local failure: "colors someone chose are kept…"), `npm run check`,
`npm run lint`, Prettier, and a run in a real browser on a throwaway server (`node test/serve.ts 8894`).

## 11. Going live

The change touches `src/server/app.ts`, `src/server/http/api.ts`, and a new server module, so the live server needs a
restart. Browsers reload by themselves. An old tab that still runs the old overlay calls the removed submission route
and gets a 404; its overlay then shows the reply only after a reload.
