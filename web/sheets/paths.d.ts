// Types for web/sheets/paths.js, whose rules the folder picker and its test share.
export declare function joined(folder: string, name: string): string;
export declare function whole(path: string): boolean;
export declare function typedPath(text: string, folder: string | null | undefined): string;
export declare function notThere(
    error: { status: number; message: string },
    target: string,
): boolean;
export declare function nameOf(path: string, home: string | undefined): string;
export declare function crumbsOf(
    path: string,
    home: string | undefined,
): { name: string; path: string }[];
