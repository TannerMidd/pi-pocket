export function skillText(text: string): string;
export function skillTokenAt(
    text: string,
    caret: number,
): { start: number; end: number; prefix: string } | null;
export function splitSkillBlocks(text: string): {
    skills: { name: string; path: string; body: string }[];
    request: string;
};
