/** The message of anything thrown. */
export function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}
