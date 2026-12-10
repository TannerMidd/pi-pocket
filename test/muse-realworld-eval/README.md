# Does looking back help in a long chat?

**Yes, when the answer depends on an old detail.** Muse Ember found both details we asked for **15 out of 15 times with recall on**, compared with **2 out of 15 with it off**. We asked the same questions either way. We never told it to search.

For example, we asked which error a crash report showed and which file it named. With recall off, Muse could describe the failure. With recall on, it reopened the old log and gave the exact error, file, and line.

**When did it make no difference?** Both settings followed the latest plan **22 out of 22** times, used recent details correctly **16 out of 16** times, and left an undecided choice open **22 out of 22** times.

**When is it useful?** If a long chat has been shortened to a summary, turn on recall when you may need the original wording, a file name, or a number. In this test, it added nothing to the score when the needed information was still at hand.

We tested one model on 22 made-up coding conversations, not real chats. We fixed a scoring mistake that treated “don’t use this” as “use this,” then checked the same saved answers again. One interrupted question was left out of the comparison, not counted as wrong.

<details>
<summary>How to check saved answers</summary>

Run this from the repository root. Use the folder containing the original `results.jsonl`. The output folder must be new. If your run has an interruption ledger, pass its actual path with `--skip-ledger`.

```sh
node test/muse-realworld-eval/regrade.ts --in-dir "$INPUT" --out-dir "$NEW_OUTPUT" --skip-ledger "$INPUT/skip-ledger.json"
```

Open `REPORT.md` first. The other files keep the old and corrected scores for comparison. No model calls are needed. To test the grader and report, run `node --test test/muse-realworld-eval.test.ts`.

</details>
