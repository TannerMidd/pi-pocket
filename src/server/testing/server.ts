/**
 * `startTestServer()` and `mapSource()` of `pi-pocket/testing` (beta 5 design §2.10): a whole throwaway Pi Pocket on a
 * temporary data folder, with a scripted model, served on a loopback port; and local folders in place of the git
 * sources of machine builds. Nothing reaches a model provider or the owner's data.
 */
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** What the scripted model answers to each request: its last message's role and text give the answer's text. */
export type TestModel = (last: { role: string; text: string }) => string;

export interface TestServerOptions {
    /** Drop-in files to write before the start, by path in the drop-in folder. */
    readonly files?: Readonly<Record<string, string>>;
    /** A folder whose drop-in files are copied in before the start. */
    readonly extensions?: string;
    /** Drop-ins to turn on, by file, once the server runs. */
    readonly enable?: readonly string[];
    /** The scripted model. Default: it answers "echo: <the last message>". */
    readonly model?: TestModel;
}

export interface TestServer {
    /** `http://127.0.0.1:<port>`. */
    readonly url: string;
    readonly dataDir: string;
    readonly ownerToken: string;
    /** A person who can sign in. */
    person(name: string, role?: "guest" | "viewer"): { id: string; token: string };
    /** `path` is after `/api/`; `as` is a token (default: the owner's). */
    call<T = any>(
        path: string,
        options?: { method?: string; body?: unknown; as?: string },
    ): Promise<{ status: number; body: T }>;
    /** Turns a drop-in on or off, as the owner. */
    enable(file: string, on?: boolean): Promise<void>;
    /** The load error of a module, if it has one. */
    error(file: string): string | undefined;
    close(): Promise<void>;
}

const sources = new Map<string, string>();

/** The repository of a git URL, without `git+` and the ref. */
const repository = (url: string) => url.replace(/^git\+/, "").replace(/#.*$/, "");

/**
 * Lets a machine build of a test server fetch `url` (`git+https://…`) from `folder` instead: the folder's files
 * become 1 commit of a local repository. Returns the URL pinned to that commit, for the build's source.
 */
export function mapSource(url: string, folder: string): { url: string; commit: string } {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "pocket-source-")));
    const git = (...args: string[]) =>
        execFileSync("git", args, {
            cwd: repo,
            encoding: "utf8",
            env: {
                ...process.env,
                GIT_AUTHOR_NAME: "test",
                GIT_AUTHOR_EMAIL: "test@example.invalid",
                GIT_COMMITTER_NAME: "test",
                GIT_COMMITTER_EMAIL: "test@example.invalid",
            },
        }).trim();

    cpSync(folder, repo, {
        recursive: true,
        filter: (path) => !/[/\\](?:\.git|node_modules)$/.test(path),
    });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "test source");

    const commit = git("rev-parse", "HEAD");

    sources.set(repository(url), repo);

    return { url: `${url.replace(/#.*$/, "")}#${commit}`, commit };
}

/** A throwaway Pi Pocket with a scripted model, on a temporary data folder. */
export async function startTestServer(options: TestServerOptions = {}): Promise<TestServer> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "pocket-test-server-")));
    const dataDir = join(root, "data");
    const folder = join(dataDir, "extensions");
    const work = join(root, "work");
    const home = join(root, "home");

    // Keep Pi's own config, Lancet Guard and Claude Code out, as Pi Pocket's own tests do.
    process.env.PI_CODING_AGENT_DIR ??= join(root, "agent");
    process.env.PI_POCKET_GUARD ??= "off";
    process.env.PI_POCKET_CLAUDE ??= join(root, "no-claude");

    for (const path of [folder, work, home, process.env.PI_CODING_AGENT_DIR]) {
        mkdirSync(path, { recursive: true });
    }

    if (options.extensions !== undefined) {
        cpSync(options.extensions, folder, { recursive: true });
    }

    for (const [path, text] of Object.entries(options.files ?? {})) {
        mkdirSync(dirname(join(folder, path)), { recursive: true });
        writeFileSync(join(folder, path), text);
    }

    const { fauxAssistantMessage, fauxProvider, fauxText } =
        await import("@earendil-works/pi-ai/providers/faux");
    const answer = options.model ?? ((last) => `echo: ${last.text}`);
    const faux = fauxProvider({ tokensPerSecond: 2000, models: [{ id: "faux-1" }] });

    faux.setResponses(
        Array.from({ length: 1000 }, () => (context: { messages: readonly any[] }) => {
            const last = context.messages.at(-1) ?? { role: "user", content: "" };
            const text =
                typeof last.content === "string"
                    ? last.content
                    : (last.content as { type: string; text?: string }[])
                          .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
                          .join("");

            return fauxAssistantMessage([fauxText(answer({ role: last.role, text }))]);
        }),
    );

    const { PocketApp } = await import("../app.ts");
    const { createHandler } = await import("../http.ts");
    const app = await PocketApp.open({
        dataDir,
        defaultCwd: work,
        supervised: false,
        log: () => {},
        configureModels: (models) => models.registerNativeProvider(faux.provider),
        home,
    });
    const depBuilder = (app as { depth?: { depBuilder?: { gitRemote: unknown } } }).depth
        ?.depBuilder;

    if (depBuilder) {
        depBuilder.gitRemote = (url: string) => sources.get(repository(url));
    }

    const server = createServer(createHandler({ app, listen: {}, restart: () => {} } as never));

    server.keepAliveTimeout = 0;
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const owner = () => app.config.users.find((user) => user.role === "owner")!;

    const enable = async (file: string, on = true) => {
        await app.setExtensionEnabled(owner(), file, on);
    };

    for (const file of options.enable ?? []) {
        await enable(file);
    }

    return {
        url,
        dataDir,
        ownerToken: app.config.ownerToken,
        person(name, role = "guest") {
            const { user, token } = app.config.addUser(name, role);

            return { id: user.id, token };
        },
        async call(path, { method, body, as = app.config.ownerToken } = {}) {
            const response = await fetch(`${url}/api/${path}`, {
                method: method ?? (body === undefined ? "GET" : "POST"),
                headers: {
                    authorization: `Bearer ${as}`,
                    "x-pocket": "1",
                    "content-type": "application/json",
                },
                ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            });
            const text = await response.text();
            let parsed: unknown = text;

            try {
                parsed = JSON.parse(text);
            } catch {
                // Not JSON: keep the text.
            }

            return { status: response.status, body: parsed as never };
        },
        enable,
        error: (file) => app.loader.list().find((each) => each.file === file)?.error,
        async close() {
            server.closeAllConnections();
            server.close();
            await app.close();
            rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
        },
    };
}
