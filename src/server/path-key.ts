/**
 * The 1 key of a path or a name wherever it decides powers or the set of a module's files (Astra round 5 of beta 5):
 * case-folded where the volume folds case (macOS, by default, and Windows). Give a real path for a path.
 */
const FOLDS = process.platform === "darwin" || process.platform === "win32";

export function pathKey(path: string): string {
    return FOLDS ? path.toLowerCase() : path;
}
