/**
 * Cancellation and lifetime scope for async work in pocket-tui.
 * Each scope owns an `AbortController` and optionally inherits from a parent scope (e.g. auth scope -> session
 * scope -> overlay/copy scope). Closing a scope aborts its signal, closes its children, runs cleanup callbacks once,
 * and turns every `call()` continuation into a no-op.
 */
export type ScopeResult<T> = { ok: true; value: T } | { ok: false; error: unknown };

export class Scope {
    readonly #abort = new AbortController();
    readonly #children = new Set<Scope>();
    readonly #cleanups = new Set<() => void>();
    readonly #parent: Scope | undefined;
    readonly #onError: ((error: unknown) => void) | undefined;
    #closed = false;

    constructor(parent?: Scope, onError?: (error: unknown) => void) {
        this.#parent = parent;
        this.#onError = onError ?? (parent === undefined ? undefined : parent.#onError);

        if (parent !== undefined) {
            if (!parent.alive) {
                this.#closed = true;
                this.#abort.abort();
            } else {
                parent.#children.add(this);
            }
        }
    }

    get alive(): boolean {
        return !this.#closed;
    }

    get signal(): AbortSignal {
        return this.#abort.signal;
    }

    /** Create a child scope that automatically closes whenever this scope closes. */
    child(): Scope {
        return new Scope(this);
    }

    /** Register a cleanup callback run once when this scope closes (or immediately if already closed). */
    onClose(fn: () => void): () => void {
        if (this.#closed) {
            fn();

            return () => {};
        }

        this.#cleanups.add(fn);

        return () => {
            this.#cleanups.delete(fn);
        };
    }

    /** Close this scope and all descendants, aborting in-flight requests and running cleanups. */
    close(): void {
        if (this.#closed) {
            return;
        }

        this.#closed = true;

        if (this.#parent !== undefined) {
            this.#parent.#children.delete(this);
        }

        for (const child of [...this.#children]) {
            child.close();
        }

        this.#children.clear();
        this.#abort.abort();

        for (const fn of [...this.#cleanups]) {
            try {
                fn();
            } catch {
                // Best-effort cleanup.
            }
        }

        this.#cleanups.clear();
    }

    /**
     * Single entry point for gated async work: invokes `work` with this scope's `AbortSignal` and returns its outcome
     * ONLY while this scope stays alive. Returns `undefined` if already closed or closed before `work` settles.
     */
    async call<T>(work: (signal: AbortSignal) => Promise<T>): Promise<ScopeResult<T> | undefined> {
        if (this.#closed) {
            return undefined;
        }

        try {
            const value = await work(this.#abort.signal);

            return this.#closed ? undefined : { ok: true, value };
        } catch (error) {
            if (this.#closed) {
                return undefined;
            }

            this.#onError?.(error);

            return this.#closed ? undefined : { ok: false, error };
        }
    }
}
