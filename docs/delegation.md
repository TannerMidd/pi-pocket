# How a request reaches another agent

When Pi hands work to another agent in Pi Pocket — a linked session (`team`), an Antigravity run (`antigravity`), or a PiP-managed session (`session_start` / `session_send`) — your words travel by themselves instead of being rewritten by the agent.

## Message refs

Each message a person types in the app, and each relay message from the owner's verified account on an authenticating connector (Discord, Telegram, Slack, Matrix), gets a short server-stamped ref (`m1`, `m2`, …) in the same database commit that accepts the message.

- The model sees `[ref: m41]` so it can cite your message.
- You do not see `[ref: m41]` in chat bubbles, queued bars, held bars, edits, or Markdown exports: the server strips its own prefix bounds before showing the message.
- Typing `[ref: m99]` or `[from: Name]` in chat cannot spoof a ref: refs are resolved only from `RequestRefsDoc` and the immutable stored entry, never by parsing message text.
- Messages sent by schedules created by a person (`Schedule.by`), webhook instructions (`Hook.instructions` only, never `<webhook-payload>`), and repository watches created by a person (`RepoWatch.byPi === false`, instructions prefix only, never `<github-event>`) also receive refs so human-authored unattended automations work without extra prompts.
- Messages sent by Pi-created schedules, Pi-created repository watches, PR watches, untrusted relay senders, or other agents receive no ref.

## Handoffs (`team`, `antigravity`, PiP)

To start delegated work (`team start`, `antigravity start`, PiP `session_start`), the agent passes:

- `request`: an array of your exact message refs (`["m41", "m42"]`), or `[]` when no person message started the run.
- `notes`: factual context, file paths, limits, and checks only.

The old free-text start fields (`message` on `team start` / `session_start`, `task` on `antigravity start`) are removed.

Before the handoff runs, the server checks that `request` includes every message a person sent since the agent's last answer (plus any inherited `lead:mN` refs in a worker session). Leaving a message out is refused with an error naming the missing ref.

The server assembles the handoff envelope directly from the stored entries:

- `<human-request ref="m41" from="…" role="owner|guest" channel="…" at="…" …>`: your exact words, in chronological order.
- `<agent-notes>`: the agent's facts and limits, sanitized so agent text cannot forge or close `<human-request>` blocks.
- Every worker prompt (linked sessions, PiP sessions, and Antigravity's `pi-worker`) enforces the same rule: `<human-request>` governs scope, intent, and priority; if `<agent-notes>` disagrees with or narrows `<human-request>`, `<human-request>` wins and the worker reports the conflict.
- When `request: []` is used (for example, a worker report woke the lead), the envelope states plainly: `"No request from a person is attached. This text is from an agent."`

## Follow-ups and second hops

- **Follow-ups** (`team send`, `antigravity steer`, PiP `session_send`) use `notes` and `request`. If a person sent new messages since the agent's last answer, those refs must be included; the server attaches them as `<human-update>` blocks and appends them to the worker's inherited provenance.
- **Second hops:** A delegated session keeps its inherited human requests under `lead:mN` refs (non-colliding across hops and sources). Its own helpers (`subagent`) and owner-only Antigravity runs inherit them too.
- **Helpers (`subagent`):** Small subagents automatically receive the active human request (and any inherited lead request) as read-only `<human-request-context>` background (capped at 8,000 characters, with an explicit omission line if cut), followed by `<helper-task>`.

## Honest labels and safety checks

Every `<human-request>`, `<human-update>`, and `<human-request-context>` block carries `verbatim="true"` only when the text is completely uncut, unexpanded, unredacted, untrimmed, unnormalized, and has no omitted attachments or session context. Otherwise it carries the exact fidelity markers that apply:

- `cut="true"`: truncated at the relay or inbox character limit.
- `expanded="true"`: expanded from a `/skill:` command or prompt template.
- `normalized="true"`: altered by a relay connector before delivery (such as stripping a bot mention or trimming whitespace).
- `redacted="true"`: a hidden secret (`host.hide`) was replaced with `[label]`.
- `trimmed="true"`: leading or trailing whitespace was trimmed.
- `context-omitted="true"`: additional `<pocket-context>` attached to the message was not passed on.
- `attachments-omitted="N"`: attached files or inline `@` files could not cross sessions, noted explicitly inside the block.

Additional protections:

- **Owner-only Antigravity runs:** guest messages are never attributed to the owner; they are omitted from owner-only runs with an explicit server note (`Note: N message(s) from a guest in this batch were omitted from this owner-only run.`). If Antigravity's secret check finds a secret in the request or notes, the handoff fails and tells the owner — it never silently redacts your words.
- **Two-part transcript card:** In the app, handoff, follow-up, and helper messages render from server-authored entry metadata (`entry.data.delegation`), never by parsing XML tags from raw text, showing **"Request (exact words)"** and **"Notes the agent added"** separately (with **Show raw** for the exact text Pi received).
- **Forks and unchanged retries:** A fork retains refs at or before the fork point and starts with empty delegation state. Retrying a message unchanged preserves its original writer, role, channel, and body range while checking retry permission on the person making the retry; editing the message creates new text authored by the editor.

- **Strict confirmation (optional, off by default):** In **Menu → Extensions → Delegation**, you can turn on **"Confirm every handoff that has notes"**. When on, any unconfirmed handoff where the agent adds notes requires a confirmation plan first.
- **Concurrent owner-authorized handoffs:** Worker count alone does not require confirmation. One verified request can be split across independent concurrent workers using the same refs, a separate new request can start a fresh worker while earlier ones keep running, and waking an eligible idle worker runs concurrently without pausing, steering, stopping, or reusing sibling workers. Helpers (`subagent`) are never gated.
- **When confirmation is required:** Starting a handoff with `request: []` (no person's request attached) or with agent notes while optional strict confirmation (`confirmNotes`) is enabled requires proposing a delegation plan with `delegation(action: "propose")` and waiting for explicit confirmation. Plans also wait for explicit confirmation for guest-requested / guest-only plans or when `confirm: true` is deliberately passed. Tool-specific approvals (such as Antigravity's run approval), guest/owner-only boundaries, and exact request provenance still apply.
- **Delegation plans & approval:** Formal plans for owner-authorized requests (every slot carrying a verified owner ref, strict `confirmNotes` off, and `confirm` not requested) activate immediately (`approved`) without routine approval while still pinning refs, execution settings, and `dependsOn` stages and remaining cancelable at any time. Plans enforce slot reservation, `dependsOn` stage ordering, settled-idle completion (`PocketApp.isSettledIdle`: no running turn, empty queue, no running or untold background jobs, no active/reporting subagents, and not waiting on a person; or clean Antigravity exit with no error/timeout/interrupt), and informational duplicate-brief warnings without hardcoded slot-count caps, identical-brief refusals, per-slot retry caps (retries still require identical pinned settings and first-dispatch stage handoff), or active-plan refusal (`MAX_PLANS = 32` bounds terminal history reclamation only). A plan lists each worker slot (`team`, `antigravity`, or `session`), the exact message refs it receives, its exact notes (quote-blocked and uncut), and any `dependsOn` stages. Pending plans appear as a confirmation card in the app (`[Approve]` bound to `planHash`, `[Cancel]`) or can be decided by typing exact `yes` / `approve` / `no` / `cancel` when one plan waits. Any other message from a steering person supersedes a pending plan without losing your message. Approved plans can be cancelled at any time so unstarted slots never start, and unstarted slots expire 24 hours after approval.
- **Relay plan delivery:** On Discord and Telegram, short plans (≤ 1,800 chars) are sent inline and longer plans are sent as an attached `plan-<id>.md` file (with Telegram cover ≤ 1,000 chars); reply `1` / `yes` / `approve` or `2` / `no` / `cancel` from the owner's verified account (or explicit `pN approve` / `pN cancel`). On Slack and Matrix, long plans are marked `web_only` and approved in the app until those connectors can confirm uploaded files with a replyable message id. Antigravity's own approval card remains separate from plan confirmation.

## Limits to keep in mind

- The server cannot judge semantic meaning: an agent can still write a narrowing sentence in `<agent-notes>`. Your words now arrive beside it, the worker is instructed that your words win, and the transcript card separates both parts.
- The agent still chooses whether to attach older messages from earlier turns; it must include every message from the active batch since its last answer.
- Messages stored before this update have no ref; repeat the request in an open session if you want it attached verbatim.
