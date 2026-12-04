export interface RegisteredSpeech {
    label: string;
    speak: (
        text: string,
        options: { signal: AbortSignal; onlevel?: (level: number) => void },
    ) => Promise<void>;
    prepare?: (text: string, options?: { prefetch?: boolean }) => void;
    unlock?: () => void;
}

export function setSpeeches(list: () => RegisteredSpeech[]): void;
export function speechProvider(): RegisteredSpeech | undefined;
export function speechAvailable(): boolean;
export function unlockSpeech(): void;
export function speechText(markdown: string, maxChars?: number): string;
export function plainText(markdown: string, maxChars?: number): string;
