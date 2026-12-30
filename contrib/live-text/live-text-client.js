// Web only. One explicitly shared textarea, one held request and one contiguous tail.
// A position counts UTF-16 units. No search, undo log or inferred diff.
const natural = (n) => Number.isSafeInteger(n) && n >= 0;
const valid = (s, limit) =>
    typeof s === "string" && s.length <= limit && !s.includes("\r") && s.isWellFormed();
const point = (s, n) => natural(n) && n <= s.length && !/[\uDC00-\uDFFF]/.test(s.charAt(n));
const range = (s, p) => point(s, p.start) && point(s, p.end) && p.start <= p.end;
const size = (p) => p.insertLen ?? p.insert.length;
const delta = (p) => size(p) - (p.end - p.start);
const apply = (s, p) => (p ? s.slice(0, p.start) + p.insert + s.slice(p.end) : s);
const selection = (el) => ({ start: el.selectionStart, end: el.selectionEnd });
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

function freshId() {
    // getRandomValues also works on a non-loopback HTTP origin.
    const bytes = crypto.getRandomValues(new Uint8Array(16));

    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;

    return Array.from(
        bytes,
        (b, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + b.toString(16).padStart(2, "0"),
    ).join("");
}

// Map a strictly separate span (including a real DOM selection) through a known change.
function through(p, change) {
    if (!change || p.end < change.start) {
        return p;
    }

    if (p.start > change.end) {
        const shift = delta(change);

        return { ...p, start: p.start + shift, end: p.end + shift };
    }

    return null;
}

function verified(old, next, span) {
    const end = span.start + span.insertLen;

    return (
        natural(span.insertLen) &&
        range(old, span) &&
        old.length + delta(span) === next.length &&
        point(next, span.start) &&
        point(next, end) &&
        next.startsWith(old.slice(0, span.start)) &&
        next.endsWith(old.slice(span.end))
    );
}

// Only the beforeinput selection and input type can identify the affected range.
function captured(el, before, data) {
    const { text, type } = before;
    let { start, end } = before;
    const loss = text.length - el.value.length;

    if (
        type === "deleteContentBackward" ||
        type === "deleteContentForward" ||
        type === "deleteByCut"
    ) {
        if (loss <= 0 || (type === "deleteByCut" && start === end)) {
            return null;
        }

        if (start === end) {
            if (type === "deleteContentBackward") {
                start -= loss;
            } else {
                end += loss;
            }
        }

        if (end - start !== loss) {
            return null;
        }
    } else if (
        !["insertText", "insertLineBreak", "insertFromPaste", "composition"].includes(type)
    ) {
        return null;
    }

    const insertLen = end - start - loss;
    const caret = start + insertLen;
    const insert = el.value.slice(start, caret);
    const agrees = (value) => value == null || value.replace(/\r\n?/g, "\n") === insert;

    if (
        !verified(text, el.value, { start, end, insertLen }) ||
        el.selectionStart !== caret ||
        el.selectionEnd !== caret ||
        !agrees(data) ||
        !agrees(before.data) ||
        (type === "insertLineBreak" && insert !== "\n") ||
        (type.startsWith("insert") && !insert)
    ) {
        return null;
    }

    return { start, end, insert };
}

// q is in the coordinates after p. Adjacent edits are a single replacement in p's base.
function join(p, q, next) {
    const tail = p.start + p.insert.length;

    if (q.start > tail || q.end < p.start) {
        return null;
    }

    const start = Math.min(p.start, q.start);
    const end = p.end + Math.max(0, q.end - tail);

    return { start, end, insert: next.slice(start, Math.max(tail, q.end) + delta(q)) };
}

// Identify the only intervening span, in coordinates *after* our own request.
function acknowledge(base, op, r, limit) {
    const own = apply(base, op);
    const a = r.applied;
    const repeat = r.result === "repeat";
    const direct = r.result === "direct" || (repeat && r.directRepeat === true);

    if (
        !natural(r.rev) ||
        r.rev !== op.baseRev + (direct ? 1 : 2) ||
        !a ||
        a.insertLen !== op.insert.length ||
        !natural(a.start) ||
        !natural(a.end) ||
        a.end - a.start !== op.end - op.start
    ) {
        return null;
    }

    if (direct) {
        return a.start === op.start && (!repeat || r.text === own) ? { text: own } : null;
    }

    if (
        op.mode !== "edit" ||
        !valid(r.text, limit) ||
        !point(r.text, a.start) ||
        !point(r.text, a.start + a.insertLen) ||
        !r.text.startsWith(op.insert, a.start)
    ) {
        return null;
    }

    if (repeat && r.directRepeat === false) {
        return { text: r.text, unknown: true };
    }

    const other = r.intervening;

    if (
        r.result !== "disjoint" ||
        !other ||
        !range(base, other) ||
        !natural(other.insertLen) ||
        through(op, other)?.start !== a.start
    ) {
        return null;
    }

    const remote = through(other, op);

    return remote && verified(own, r.text, remote) ? { text: r.text, remote } : null;
}

const off = Object.freeze({
    enabled: false,
    phase: "off",
    dirty: false,
    readOnly: true,
    latest: null,
    canResolve: false,
    noteId: null,
    rev: null,
    needsPosition: false,
    message: "Live editing is off.",
});

export function useLiveText(options) {
    const { pocket, useDraft, fieldRef, actorId, conversationId, field, routePrefix } = options;
    const role = pocket.me()?.role;
    const name = JSON.stringify(["live:1", routePrefix, field, conversationId, actorId, role]);
    const bound = pocket.useRef(name);
    const [draft, save] = useDraft(name, null, fieldRef);
    const [state, show] = pocket.useState(off);

    // The parent keys the editor by scope. A render is not a new opening or a new request.
    pocket.useLayoutEffect(() => {
        const el = fieldRef.current;

        if (
            bound.current !== name ||
            el?.tagName !== "TEXTAREA" ||
            !actorId ||
            !natural(conversationId) ||
            !conversationId ||
            !Number.isSafeInteger(options.limit) ||
            options.limit < 1
        ) {
            if (el?.tagName === "TEXTAREA") {
                el.value = "";
                save(null);
            }

            show({ ...off, phase: "denied", message: "Cannot bind this shared field." });

            return;
        }

        return bind(options, role, draft, save, show);
    }, [name, fieldRef, options.noteId, options.limit]);

    return state;
}

function bind(options, role, draft, save, show) {
    const {
        pocket,
        fieldRef,
        conversationId: source,
        actorId: actor,
        field,
        routePrefix,
        limit,
    } = options;
    const el = fieldRef.current;
    const path = `${routePrefix}/${source}`;
    const events = new AbortController();
    const retained =
        draft &&
        (!options.noteId || draft.noteId === options.noteId) &&
        uuid.test(draft.noteId) &&
        typeof draft.localText === "string";
    let noteId = options.noteId ?? (retained ? draft.noteId : null);
    let rev = retained ? draft.ackedRev : null;
    let local = retained ? draft.localText : "";
    let dirty = !!(retained && draft.dirty);
    let base = "";
    let guards, flight, pending, read, write, pollTimer, flushTimer, retryTimer, deadline;
    let pair, pairTimer, composing, endTimer, deferred;
    let enabled = false,
        needsPosition = false,
        phase = "off",
        latest = null;
    let wantsRead = false,
        earliest = 0,
        failures = 0,
        uncertain = dirty;
    let tooLarge = false,
        hardDue = 0,
        version = 0,
        retired = false;

    function status() {
        if (needsPosition) {
            return "Shared text updated. Click, tap or use an arrow key to place the caret.";
        }

        if (phase !== "conflict") {
            return dirty ? "Sharing changes…" : "Live editing is on.";
        }

        const warning = uncertain ? "An earlier submission may have committed. " : "";

        if (tooLarge || !valid(local, limit)) {
            return (
                warning +
                "Text too large or invalid. Shorten or correct your local text before publishing."
            );
        }

        return warning + "Compare the two versions. Edits here stay local.";
    }

    function publish(message) {
        const readOnly = !enabled || needsPosition || !(phase === "live" || phase === "conflict");
        const reviewed = latest;
        const canResolve =
            !!reviewed &&
            !tooLarge &&
            !readOnly &&
            !composing &&
            valid(local, limit) &&
            local !== base;
        const turn = ++version;

        const action = (run) => (event) => {
            if (
                !retired &&
                turn === version &&
                event?.isTrusted &&
                event.type === "click" &&
                current()
            ) {
                run();
            }
        };

        el.readOnly = readOnly;
        save(
            noteId
                ? { noteId, ackedRev: rev, localText: local, dirty, conflict: phase === "conflict" }
                : null,
        );
        show({
            phase,
            enabled,
            readOnly,
            dirty,
            noteId,
            rev,
            latest,
            canResolve,
            needsPosition,
            message: message ?? status(),
            start: action(start),
            stop: action(stop),
            resolve: action(() => review(reviewed, true)),
            useLatest: action(() => review(reviewed, false)),
        });
    }

    function cancel() {
        clearTimeout(pollTimer);
        clearTimeout(flushTimer);
        clearTimeout(retryTimer);
        clearTimeout(endTimer);
        clearTimeout(pairTimer);
        read?.abort();
        write?.abort();
        uncertain ||= !!flight;
        flight = pending = read = write = pair = composing = deferred = latest = endTimer = null;
        deadline = earliest = failures = 0;
        wantsRead = needsPosition = false;
    }

    function current() {
        if (events.signal.aborted || fieldRef.current !== el || !el.isConnected) {
            return false;
        }

        const me = pocket.me();

        if (me?.id !== actor || me.role !== role || pocket.conversationId() !== source) {
            deny(true);
            events.abort();

            return false;
        }

        return true;
    }

    function deny(clear) {
        cancel();
        enabled = false;
        phase = "denied";
        base = "";

        if (clear) {
            local = el.value = "";
            noteId = rev = null;
            dirty = false;
        }

        publish(
            clear
                ? "This opening no longer matches. Close it and check access."
                : "Access stopped. Copy any local text now. A submitted change may still have reached the server.",
        );
    }

    function stop() {
        cancel();
        enabled = false;
        phase = "off";
        publish(
            uncertain
                ? "Stopped. A submitted change may still reach the server. Review before continuing."
                : dirty
                  ? "Stopped. Unsent text stays here until close."
                  : off.message,
        );
    }

    function start() {
        if (!enabled && phase !== "denied") {
            cancel();
            guards = { v: 1, source, field, actor, mount: freshId() };
            enabled = true;
            phase = "loading";
            publish("Reading the current shared text…");
            refresh();
        }
    }

    function conflict() {
        cancel();
        local = el.value;
        dirty = true;
        phase = "conflict";
        publish(
            uncertain
                ? "A submission may have reached the server. Checking the shared text…"
                : "Changes paused. Checking the shared text…",
        );
        refresh();
    }

    function review(reviewed, replace) {
        if (
            !enabled ||
            phase !== "conflict" ||
            composing ||
            !reviewed ||
            reviewed !== latest ||
            reviewed.rev !== rev ||
            local !== el.value
        ) {
            return;
        }

        if (replace) {
            if (!tooLarge && valid(local, limit) && local !== base) {
                latest = null;
                phase = "resolving";
                send({ start: 0, end: base.length, insert: local }, "resolve");
                publish("Checking this exact revision…");
            }
        } else {
            latest = null;
            local = el.value = base;
            dirty = uncertain = tooLarge = false;
            phase = "live";
            publish();
            refresh();
        }
    }

    function advance(nextRev, { text, remote, unknown }) {
        const tail = pending;
        const moved = tail && (unknown ? null : through(tail, remote));
        const visible = remote && (tail ? through(remote, tail) : remote);
        const next = apply(text, moved);
        const pos = selection(el);
        const target = !unknown && range(local, pos) && through(pos, visible);

        rev = nextRev;
        base = text;

        if (
            el.value !== local ||
            !valid(next, limit) ||
            (tail && (!moved || !range(text, moved) || !target || !range(next, target)))
        ) {
            conflict();

            return;
        }

        if (remote || unknown) {
            // Measure the *current* DOM selection, including a move made after the last input.
            const { selectionDirection, scrollTop, scrollLeft } = el;

            local = el.value = next;

            if (target && range(next, target)) {
                el.setSelectionRange(target.start, target.end, selectionDirection);
            } else {
                needsPosition = true;
            }

            el.scrollTop = scrollTop;
            el.scrollLeft = scrollLeft;
        }

        pending = moved;
        dirty = !!pending;
        phase = "live";
        publish();

        if (pending && Date.now() >= deadline) {
            flush();
        }
    }

    function snapshot(r) {
        if (!natural(r.rev) || !valid(r.text, limit) || (noteId && noteId !== r.noteId)) {
            deny(true);

            return;
        }

        if (r.noteId === null && !r.rev && r.text === "" && r.last === null) {
            enabled = false;
            phase = "missing";
            publish("No note yet. Create it, then choose Edit live again.");

            return;
        }

        if (!uuid.test(r.noteId)) {
            deny(true);

            return;
        }

        if (phase !== "live") {
            if (rev !== null && r.rev < rev) {
                deny(true);

                return;
            }

            noteId = r.noteId;
            rev = r.rev;
            base = r.text;

            if (dirty) {
                phase = "conflict";
                latest = Object.freeze({ rev, text: base });
            } else {
                phase = "live";

                if (local !== base) {
                    local = el.value = base;
                }
            }

            publish(
                !enabled
                    ? "Local copy restored. Choose Edit live to review. A submitted change may have committed."
                    : undefined,
            );
        } else if (r.rev > rev) {
            const last = r.last;

            if (r.rev > rev + 1) {
                advance(r.rev, { text: r.text, unknown: true });
            } else if (
                last?.fromRev === rev &&
                last.toRev === r.rev &&
                verified(base, r.text, last)
            ) {
                advance(r.rev, { text: r.text, remote: last });
            } else {
                conflict();
            }
        }
    }

    function refresh() {
        if (
            retired ||
            !current() ||
            !(phase === "live" || phase === "loading" || (phase === "conflict" && !latest))
        ) {
            return;
        }

        clearTimeout(pollTimer);
        wantsRead = true;

        if (flight || read || composing || pair || deferred) {
            return;
        }

        if (document.hidden || !el.getClientRects().length || el.checkVisibility?.() === false) {
            pollTimer = setTimeout(refresh, 3000);

            return;
        }

        if (earliest > Date.now()) {
            pollTimer = setTimeout(refresh, earliest - Date.now());

            return;
        }

        earliest = Date.now() + 500;
        wantsRead = false;
        request();
    }

    function send(change, mode = "edit") {
        clearTimeout(flushTimer);
        pending = null;

        // A GET started before the POST cannot explain it. Ignore even a late answer and re-read.
        if (read || deferred) {
            read?.abort();
            read = deferred = null;
            wantsRead = true;
        }

        flight = Object.freeze({
            ...guards,
            noteId,
            baseRev: rev,
            opId: freshId(),
            ...change,
            mode,
        });
        request(flight);
    }

    async function request(body, attempt = 1) {
        if (retired || !current()) {
            return;
        }

        if (body && (composing || pair)) {
            deferred = () => request(body, attempt);

            return;
        }

        const job = new AbortController();
        const query = new URLSearchParams(noteId ? { ...guards, noteId } : guards);
        const timeout = setTimeout(() => job.abort(), 10000);
        let result, status;

        if (body) {
            write = job;
        } else {
            read = job;
        }

        try {
            result = await pocket.api(body ? path : `${path}?${query}`, body, {
                signal: job.signal,
            });
        } catch (error) {
            status = error?.status || 0;
        } finally {
            clearTimeout(timeout);
        }

        if (job !== (body ? write : read) || !current()) {
            return;
        }

        if (status >= 400 && status < 500 && !(body && (status === 409 || status === 413))) {
            deny(status === 409);

            return;
        }

        const finish = () => {
            if (body) {
                write = null;

                if (status !== undefined) {
                    if (!(status >= 400 && status < 500) && attempt < 3) {
                        uncertain = true;
                        retryTimer = setTimeout(() => request(body, attempt + 1), 500 * attempt);

                        return;
                    }

                    tooLarge = status === 413;

                    if (status === 409 || tooLarge) {
                        flight = null;
                    }

                    conflict();

                    return;
                }

                const ack =
                    result?.mount === guards.mount && acknowledge(base, body, result, limit);

                if (!ack) {
                    conflict();

                    return;
                }

                flight = null;
                uncertain = false;
                wantsRead = true;
                advance(result.rev, ack);
            } else {
                read = null;

                if (status !== undefined) {
                    if (!enabled) {
                        phase = "off";
                        publish("Local copy restored. Choose Edit live to check the shared text.");

                        return;
                    }

                    earliest = Date.now() + Math.min(30000, 1500 * 2 ** failures++);
                    publish("Cannot refresh shared text. Waiting to reconnect…");
                    refresh();

                    return;
                }

                if (!result || result.mount !== guards.mount) {
                    deny(true);

                    return;
                }

                if (failures && phase === "live" && result.rev === rev) {
                    publish();
                }

                failures = 0;
                snapshot(result);
            }

            if (wantsRead) {
                refresh();
            } else if (!read && phase === "live") {
                clearTimeout(pollTimer);
                pollTimer = setTimeout(refresh, 3000);
            }
        };

        if (composing || pair) {
            deferred = finish;
        } else {
            finish();
        }
    }

    function flush() {
        if (current() && enabled && phase === "live" && pending && !flight && !composing && !pair) {
            if (el.value !== local || apply(base, pending) !== local) {
                conflict();
            } else {
                send(pending);
            }
        }
    }

    function resume() {
        if (!current() || composing || pair) {
            return;
        }

        const finish = deferred;

        deferred = null;
        finish?.();

        if (pending && Date.now() >= deadline) {
            flush();
        }

        if (wantsRead) {
            refresh();
        }
    }

    function edit(change) {
        if (!change || !valid(el.value, limit)) {
            conflict();

            return;
        }

        let merged = pending && join(pending, change, el.value);

        if (pending && !merged) {
            if (flight) {
                conflict();

                return;
            }

            send(pending);
        }

        merged ??= change;
        local = el.value;
        const origin = apply(base, flight);

        if (!range(origin, merged) || apply(origin, merged) !== local) {
            conflict();

            return;
        }

        if (!pending) {
            hardDue = Date.now() + 1000;
        }

        pending = origin === local ? null : merged;
        dirty = !!(pending || flight);
        clearTimeout(flushTimer);

        if (pending) {
            deadline = Math.min(hardDue, Date.now() + 300);
            flushTimer = setTimeout(flush, Math.max(0, deadline - Date.now()));
        }

        publish();
        resume();
    }

    function before(event) {
        if (!current() || el.readOnly) {
            return;
        }

        pair = event.isTrusted &&
            local === el.value && {
                ...selection(el),
                text: local,
                type: event.inputType,
                data: event.data,
            };
        // A prevented beforeinput (e.g. maxlength) can have no corresponding input.
        clearTimeout(pairTimer);
        pairTimer = setTimeout(() => {
            pair = null;

            if (current() && el.value !== local && !composing && phase === "live") {
                conflict();
            } else {
                resume();
            }
        }, 0);
    }

    function input(event) {
        const evidence = pair;

        clearTimeout(pairTimer);
        pair = null;

        if (!current() || !enabled || (phase !== "live" && phase !== "conflict")) {
            return;
        }

        if (retired || phase === "conflict") {
            local = el.value;
            dirty = true;
            tooLarge = false;
            publish();
            resume();

            return;
        }

        const paired = event.isTrusted && evidence && event.inputType === evidence.type;

        if (composing) {
            composing.invalid ||=
                !paired ||
                !["insertCompositionText", "insertFromComposition", "insertText"].includes(
                    event.inputType,
                );
            composing.invalid ||=
                event.data != null && evidence?.data != null && event.data !== evidence.data;
            composing.data = event.data ?? evidence?.data;
            composing.sawInput = true;
            local = el.value;
            dirty = true;
            publish("Composing. Sharing paused.");
        } else {
            edit(paired && !event.isComposing && captured(el, evidence, event.data));
        }
    }

    function compose(event) {
        if (!current() || el.readOnly) {
            return;
        }

        if (composing || !event.isTrusted || el.value !== local) {
            conflict();

            return;
        }

        composing = { ...selection(el), type: "composition", text: local };
        publish("Composing. Sharing paused.");
    }

    function finishWord(event) {
        if (!current() || !composing || (event.type === "blur" && endTimer)) {
            return;
        }

        // Chromium can send its last input before compositionend; other engines can send it after.
        clearTimeout(endTimer);
        endTimer = setTimeout(() => {
            endTimer = null;

            if (!current() || !composing) {
                return;
            }

            const word = composing;

            composing = null;

            if (phase === "conflict") {
                local = el.value;
                publish();
                resume();
            } else if (word.text === el.value) {
                local = word.text;
                dirty = !!(flight || pending);
                publish();
                resume();
            } else {
                edit(
                    event.isTrusted &&
                        event.type === "compositionend" &&
                        !word.invalid &&
                        word.sawInput &&
                        captured(el, word, event.data),
                );
            }
        }, 0);
    }

    function position(event) {
        if (
            needsPosition &&
            event.isTrusted &&
            current() &&
            range(el.value, selection(el)) &&
            (event.type === "click" ||
                /^(Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown)$/.test(event.key))
        ) {
            needsPosition = false;
            publish();
        }
    }

    const listen = (type, run, target = el) =>
        target.addEventListener(type, run, { signal: events.signal });

    el.value = local;
    listen("beforeinput", before);
    listen("input", input);
    listen("compositionstart", compose);
    listen("compositionend", finishWord);
    listen("blur", finishWord);
    listen("click", position);
    listen("keydown", position);
    listen("online", refresh, window);
    listen("visibilitychange", refresh, document);
    // A replacing module can retire before the host finishes an IME word. Keep capturing
    // that word for useDraft, but stop the old version's requests immediately.
    const release = watch(pocket, current, () => {
        retired = true;
        cancel();
    });

    if (current()) {
        if (dirty) {
            guards = { v: 1, source, field, actor, mount: freshId() };
            conflict();
        } else {
            publish(off.message);
        }
    }

    return () => {
        release();
        events.abort();
        cancel();
    };
}

// These registrations can last for the module version. Do not retain a closed field or its text.
function watch(pocket, changed, retired) {
    const unsubscribe = pocket.onConversation(() => changed?.());

    pocket.onDispose(() => retired?.());

    return () => {
        changed = retired = null;
        unsubscribe();
    };
}
