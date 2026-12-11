# Compacting a session's context

An extension can compact a session's context, as a person does with Compact. Use `host.compaction.start`. Its shape is in [the host reference](reference/host.md#compaction).

**Experimental, since 0.33.0.** It can change in a minor release, but never in a patch release ([API stability](policies/api-stability.md#experimental)). A module for an older server checks that `host.compaction` is there, and a gallery entry that needs it sets `minPocket` to `0.33.0`.

Core keeps the mechanism: who may compact, the spend limit, one compaction at a time, the task, and what the tabs show. The extension keeps its policy: when to compact, and what the summary must keep.

## What the call does

`start(source, { instructions?, reason? }, key)` starts a compaction of the context of `source`, and returns `{ status, taskId }`.

- The compaction is the same one that Compact starts. Pi writes a summary of the older part of the context, and the session goes on with the summary and the recent part. The tabs show "Compacting…", and a notice tells how it ended.
- `instructions` tell the summary what to keep, as the text that a person types after `/compact`.
- `reason` (since 0.34.0) is what the compaction records: `"manual"`, the default, as for a person's Compact, or `"threshold"` for a compaction that a policy of the extension starts, such as a context limit of its own. The session's `pi.compaction` entry and the "Compacting…" status keep it. Any other value is refused with 400, and nothing starts. `"overflow"` stays Pi's own. The reason changes no check, and not when the summary is used.
- Only one compaction runs in a session at a time. When one runs already, the call starts nothing: `status` is `"running"`, and `taskId` is the task of the one that runs. Else `status` is `"started"`, and `taskId` is the new task.
- The call returns when the compaction starts, not when it ends. To know how it ended, wait for the task: `api.waitForTask(taskId, context)` in a tool or a task. When the context fits in the recent part, the task ends with no summary.
- The session's chat gets an activity line: the person Pi works for "started compacting the context for an extension".
- PiP writes its own summary, with outside text left out, as it does when its person compacts.

Call it from a tool's `execute`, or from the run of a task of your own. Do not call it inside a commit (`api.commit`, `runtime.commit`): it makes a commit of its own. A hook that wants a compaction (for example after Pi's answer) starts a task of its own, and that task calls `start`.

## Who it acts for

The call acts for the person Pi works for in `source`, with the checks of that person's own compaction.

Pi Pocket refuses the call, and starts nothing, when:

- nobody is the person Pi works for in the source, or that person cannot see the source;
- take turns is on in the session, and that person is not the driver;
- the source is a PiP conversation, and PiP is off;
- the source is past its spend limit, or the person who pays there is past theirs.

The error has a `status`: 403 when Pi works for nobody in the source, or that person cannot see it or steer, and 409 for the turn, PiP, and the spend limit. Pi Pocket checks them in the commit that starts the compaction, so a change just before the call counts. The model that writes the summary is the session's own: an extension cannot choose it.

## Once

Give the call a `key` that stays the same when it runs again, such as `${api.taskId}:${api.callId}` in a tool, or the task's id in a task. A second call with the same `key` from the same source returns what the first call returned, and starts nothing, also when its `reason` is another. It does not check the person, the turn, or the spend limit again. A blank or missing `key` is refused.

The keys of this call are apart from those of `sessions.start` and `linkedSessions`. Pi Pocket keeps the record of a key as long as those of linked sessions ([limits](reference/limits.md#linked-sessions)).

## Example

A tool that compacts the session it runs in:

```typescript
const compactNow = defineTool({
    name: "my_compact",
    description: "Compact this session's context now, and say what the summary must keep.",
    parameters: obj({ keep: opt(str({ description: "What the summary must keep" })) }),
    execute: async (args, api) => {
        if (host.compaction === undefined) {
            throw new Error("This server cannot compact for an extension. Update Pi Pocket.");
        }

        const { status } = await host.compaction.start(
            api.conversationId,
            { instructions: args.keep },
            `${api.taskId}:${api.callId}`,
        );

        const text = status === "started" ? "Compacting." : "A compaction runs already.";

        return { output: [{ type: "text" as const, text }] };
    },
});
```

The tool is not safe to replay, the default: after a restart that cuts it off, the model gets "interrupted". The key still keeps a call that runs again from starting a second compaction.
