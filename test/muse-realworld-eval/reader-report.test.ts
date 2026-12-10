import assert from "node:assert/strict";
import test from "node:test";
import { renderReaderReport, type ReaderReportInput } from "./reader-report.ts";

const empty: ReaderReportInput = {
    results: {},
    savedAnswers: 0,
    matchedPairs: 0,
    interruptedAnswers: 0,
    unknownAnswers: 0,
    scope: "This example uses made-up conversations.",
};

test("exact details and whole tasks keep their own counts, even when they point opposite ways", () => {
    const report = renderReaderReport({
        ...empty,
        savedAnswers: 7,
        matchedPairs: 2,
        results: { oldDetails: { pairs: 2, off: 1, on: 0 } },
        exactOldDetails: { pairs: 3, off: 0, on: 2 },
        unknownAnswers: 1,
        interruptedAnswers: 1,
        coverageNote: "The short conversations did not include this question.",
        example: "One question asked where the crash happened.",
    });

    assert.match(report, /both old details in 2 out of 3 answers with recall on/);
    assert.match(
        report,
        /Finding old details:\*\* 1 out of 2 with recall off; 0 out of 2 with it on/,
    );
    assert.match(report, /separate check.*better at finding old details with recall off/);
    assert.match(report, /7 answers\. For 2 questions, we could score the whole task/);
    assert.match(report, /3 saved answers fell outside that comparison/);
    assert.match(report, /1 attempt was interrupted, not scored as wrong/);
    assert.match(report, /1 other outcome was unknown/);
    assert.match(report, /One question asked where the crash happened/);
    assert.match(report, /The short conversations did not include this question/);
});

test("missing comparisons stay visible; interrupted and unknown outcomes never become failures", () => {
    const report = renderReaderReport({
        ...empty,
        savedAnswers: 1,
        interruptedAnswers: null,
        unknownAnswers: null,
        results: { currentPlan: { pairs: 0, off: 0, on: 0 } },
    });

    assert.equal(report.match(/No matched answers to compare/g)?.length, 4);
    assert.match(report, /No whole task had a scored answer in both settings/);
    assert.match(report, /1 saved answer fell outside that comparison/);
    assert.match(report, /number of interrupted attempts is unknown/);
    assert.match(report, /other unknown outcomes is unavailable/);
    assert.doesNotMatch(report, /0 out of 0|better at|scored as wrong/);
});

test("one paired question does not establish a pattern", () => {
    const report = renderReaderReport({
        ...empty,
        savedAnswers: 2,
        matchedPairs: 1,
        results: { oldDetails: { pairs: 1, off: 0, on: 1 } },
        exactOldDetails: { pairs: 1, off: 0, on: 1 },
    });

    assert.match(report, /1 out of 1 answer with recall on/);
    assert.match(report, /Only 1 whole task had two scored answers/);
    assert.match(report, /2 answers\. For 1 question, we could score the whole task/);
    assert.doesNotMatch(report, /1 pairs|1 answers|better at/);
});

test("a mixed or tied result reports the comparison and does not pick a winner", () => {
    const twoKinds: ReaderReportInput = {
        ...empty,
        matchedPairs: 4,
        savedAnswers: 8,
        results: {
            currentPlan: { pairs: 2, off: 1, on: 2 },
            openDecision: { pairs: 2, off: 2, on: 0 },
        },
    };
    const mixed = renderReaderReport(twoKinds);
    const tied = renderReaderReport({
        ...twoKinds,
        results: {
            oldDetails: { pairs: 2, off: 0, on: 0 },
            recentDetails: { pairs: 2, off: 2, on: 2 },
        },
    });

    assert.match(mixed, /more tasks right in some groups but fewer in others/);
    assert.match(tied, /same number of correct answers in each group tested/);
    assert.match(tied, /Using recent details:\*\* 2 out of 2 in each setting/);
    assert.doesNotMatch(mixed + tied, /gave both old details|better at/);
});

test("an exact-detail check alone does not suggest a whole task passed", () => {
    const report = renderReaderReport({
        ...empty,
        savedAnswers: 2,
        exactOldDetails: { pairs: 1, off: 1, on: 1 },
    });

    assert.match(report, /both old details in 1 out of 1 answer/);
    assert.match(report, /separate check. No whole task had a scored answer/);
});

test("the report rejects pass counts outside their denominator or totals that mix paired and unpaired answers", () => {
    const valid = {
        ...empty,
        results: { currentPlan: { pairs: 1, off: 0, on: 1 } },
        savedAnswers: 2,
        matchedPairs: 1,
    };

    for (const change of [
        { savedAnswers: 1 },
        { matchedPairs: 2 },
        { results: { currentPlan: { pairs: 1, off: 2, on: 1 } } },
        { exactOldDetails: { pairs: 2, off: 1, on: 2 } },
        { unknownAnswers: -1 },
        { interruptedAnswers: 0.5 },
    ]) {
        assert.throws(() => renderReaderReport({ ...valid, ...change }));
    }
});
