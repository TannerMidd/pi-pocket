export const TOUCH_HOLD_MS: number;
export const CANCEL_DRAG_PX: number;

export interface MicGestureOptions {
    isListening: () => boolean;
    isDisabled: () => boolean;
    start: () => boolean | void;
    latch: () => boolean | void;
    stopAndSend: (source?: string) => void;
    cancel: () => void;
    now?: () => number;
    holdMs?: number;
    cancelDragPx?: number;
}

export interface MicGesture {
    pointerDown(event: { pointerId: number; x: number; y: number; button?: number }): {
        captured: boolean;
    };
    pointerMove(event: { pointerId: number; x: number; y: number }): { cancelled: boolean };
    pointerUp(event: { pointerId: number }): void;
    pointerCancel(event: { pointerId: number }): void;
    lostPointerCapture(): void;
    keyDown(event: { key: string; repeat?: boolean }): void;
    keyUp(event: { key: string }): void;
    keyBlur(): void;
    reset(): void;
}

export function createMicGesture(options: MicGestureOptions): MicGesture;
