export interface TurnSnapshot {
    turn: number;
    pip?: number;
    state: string;
    rows: unknown[];
    count: number;
    v: string;
    [field: string]: unknown;
}

export const TERMINAL: ReadonlySet<string>;
export function newRequestId(): string;
export function askTurn(text: string, requestId: string): Promise<TurnSnapshot>;
export function followTurn<T extends TurnSnapshot>(
    first: T,
    onSnapshot: (snapshot: T) => void,
    options?: {
        onStop?: (error: Error & { status?: number }) => void;
        visible?: () => boolean;
        timeoutMs?: number;
    },
): { poll(): void; close(): void };
