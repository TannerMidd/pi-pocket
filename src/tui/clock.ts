/**
 * Injectable clock abstraction for pocket-tui: defaults to Node's wall clock and timers in production, while letting
 * end-to-end tests drive timeouts, intervals, and timestamps deterministically without real sleeps.
 */

export interface TimerHandle {
    unref?(): void;
}

export interface Clock {
    now(): number;
    setTimeout(fn: () => void, ms: number): TimerHandle;
    clearTimeout(handle: TimerHandle): void;
    setInterval(fn: () => void, ms: number): TimerHandle;
    clearInterval(handle: TimerHandle): void;
}

export const systemClock: Clock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};
