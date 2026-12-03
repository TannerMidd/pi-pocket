export interface RegisteredSpeech {
    label: string;
    speak: (text: string, options: { signal: AbortSignal }) => Promise<void>;
    prepare?: (text: string) => void;
}

export function setSpeeches(list: () => RegisteredSpeech[]): void;
export function speechProvider(): RegisteredSpeech | undefined;
export function speechAvailable(): boolean;
export function markdownToSpeechText(markdown: string, maxChars?: number): string;
