# Showcase patterns

Small public drop-ins that use the same beta 4 APIs as the 2 private showcases (Wickshade Studio and Data Lab), so CI
on 3 platforms covers their patterns. `test/beta5-patterns.test.ts` loads them unchanged.

| Drop-in                         | Pattern                                                                                                                                    | From                     |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| `kiln.ts` + `kiln/`             | The core of an app of 2 drop-ins: an owned store with intents, a records mirror, knots with roles, a runner job, an agent facet with tools | Wickshade Studio's core  |
| `kiln-shell.ts` + `kiln-shell/` | The shell: browser only, a whole-window view and a layout preset                                                                           | Wickshade Studio's shell |
| `ledger.ts` + `ledger/`         | Records with a reference, a join and an aggregate; knots with `participate`; a store; an agent facet with a read through RPC               | Data Lab                 |
