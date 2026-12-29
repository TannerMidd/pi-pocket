/** Common keys and tokens that must not enter a delegated task. */
export function secretKinds(text: string): string[] {
    const patterns: [string, RegExp][] = [
        ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
        ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/],
        ["a Hugging Face token", /\bhf_[A-Za-z0-9]{30,}\b/],
        ["an API key", /\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})\b/],
        ["an AWS access key", /\bAKIA[0-9A-Z]{16}\b/],
        ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/],
        ["a bearer token", /\bBearer\s+[A-Za-z0-9._~+/-]{24,}=*/],
    ];

    return patterns.filter(([, pattern]) => pattern.test(text)).map(([kind]) => kind);
}

/** `.env`, `.env.local`, `.plane.env`, `prod.env`: a file of variables. Templates (`.env.example`) are not. */
export function isEnvFile(name: string): boolean {
    const lower = name.toLowerCase();

    if (lower === ".env") {
        return true;
    }

    if (lower.startsWith(".env.")) {
        return !/^\.env\.(example|sample|template|dist|defaults)$/.test(lower);
    }

    return lower.length > 4 && lower.endsWith(".env");
}
