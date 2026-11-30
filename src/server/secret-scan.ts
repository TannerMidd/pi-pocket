/**
 * High-precision deterministic secret scanner for outbound relay screening.
 *
 * Scans the full uncapped reply text (raw and NFKC/zero-width-stripped) for known live credential
 * formats before any truncation or model windowing, so secrets buried deep in long replies or
 * inside dense CJK/emoji/base64 text are always held while avoiding placeholders and public keys.
 */

const ZERO_WIDTH = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;

/** Common doc/example/redacted markers inside a matched token that mean it is not a live secret. */
const PLACEHOLDER_WORD =
    /(?:example|placeholder|dummy|redacted|your[_-]|changeme|replace[_-]?me|fake|sample)/i;
const REDACTED_MASK = /[*•·xX]{5,}|0{8,}|12345678/;
const KNOWN_EXAMPLE_KEYS = new Set([
    "AKIAIOSFODNN7EXAMPLE",
    "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
]);

interface SecretRule {
    kind: string;
    pattern: RegExp;
    /** Skip placeholder filtering for unambiguous structural headers like PEM private keys. */
    structural?: boolean;
}

const RULES: readonly SecretRule[] = [
    {
        kind: "pem-private-key",
        pattern: /-----BEGIN (?:(?:RSA|EC|DSA|OPENSSH|PGP|ENCRYPTED) )?PRIVATE KEY-----/,
        structural: true,
    },
    {
        kind: "github-token",
        pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/g,
    },
    {
        kind: "anthropic-key",
        pattern: /\bsk-ant-(?:api\d{2}|admin\d{2})-[A-Za-z0-9_-]{20,}\b/g,
    },
    {
        kind: "openai-key",
        pattern: /\bsk-(?:proj|svcacct|live)-[A-Za-z0-9_-]{20,}\b/g,
    },
    {
        kind: "stripe-live-key",
        pattern: /\b[sr]k_live_[A-Za-z0-9]{16,}\b/g,
    },
    {
        kind: "slack-token",
        pattern: /\bxox[baprs]-[0-9]{10,}-[0-9A-Za-z-]{10,}\b/g,
    },
    {
        kind: "slack-webhook",
        pattern:
            /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]{8,}\/B[A-Z0-9]{8,}\/[A-Za-z0-9]{20,}/g,
    },
    {
        kind: "aws-access-key",
        pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    },
    {
        kind: "google-api-key",
        pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    },
    {
        kind: "sendgrid-key",
        pattern: /\bSG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}\b/g,
    },
    {
        kind: "npm-token",
        pattern: /\bnpm_[A-Za-z0-9]{36}\b/g,
    },
    {
        kind: "pypi-token",
        pattern: /\bpypi-AgEI[A-Za-z0-9_-]{50,}\b/g,
    },
    {
        kind: "gitlab-token",
        pattern: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    },
    {
        kind: "huggingface-token",
        pattern: /\bhf_[A-Za-z0-9]{30,}\b/g,
    },
    {
        kind: "discord-webhook",
        pattern:
            /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d{17,20}\/[A-Za-z0-9_-]{50,}/g,
    },
    {
        kind: "digitalocean-token",
        pattern: /\bdop_v1_[a-f0-9]{64}\b/g,
    },
    {
        kind: "linear-key",
        pattern: /\blin_api_[A-Za-z0-9]{30,}\b/g,
    },
];

function isPlaceholder(token: string): boolean {
    if (KNOWN_EXAMPLE_KEYS.has(token)) {
        return true;
    }

    if (PLACEHOLDER_WORD.test(token) || REDACTED_MASK.test(token)) {
        return true;
    }

    // Reject single-character padding like "ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".
    const body = token.includes("_") ? token.slice(token.indexOf("_") + 1) : token;

    if (body.length >= 12 && new Set(body.toLowerCase()).size <= 3) {
        return true;
    }

    return false;
}

function scanOnce(text: string): string | undefined {
    for (const rule of RULES) {
        if (rule.structural) {
            if (rule.pattern.test(text)) {
                return rule.kind;
            }

            continue;
        }

        rule.pattern.lastIndex = 0;

        for (let match = rule.pattern.exec(text); match !== null; match = rule.pattern.exec(text)) {
            if (!isPlaceholder(match[0])) {
                return rule.kind;
            }
        }
    }

    return undefined;
}

/**
 * Return the matched secret kind if `text` contains a high-confidence live credential, or
 * `undefined` if none is found. Never returns the matched secret value itself.
 */
export function findLikelySecret(text: string): string | undefined {
    if (text === "") {
        return undefined;
    }

    const direct = scanOnce(text);

    if (direct !== undefined) {
        return direct;
    }

    // Also scan NFKC + zero-width-stripped text to catch fullwidth or zero-width-split tokens.
    const cleaned = text.normalize("NFKC").replace(ZERO_WIDTH, "");

    return cleaned === text ? undefined : scanOnce(cleaned);
}
