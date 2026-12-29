/**
 * The system prompt: who the agent is, how to behave on a phone-sized screen, where Pi Pocket's documentation is, the
 * project's AGENTS.md files, Pi's skills, and the working directory. Sections render before every request; only
 * changed sections are sent again, so everything here is stable between requests unless a file on disk changed.
 *
 * Edit freely: saving this file reloads it into the running server.
 */
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import { getDocsPath, type Skill } from "@earendil-works/pi-coding-agent";
import {
    defineExtension,
    GenerationTask,
    hook,
    type PromptInput,
    section,
    type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { APP_ROOT } from "../config.ts";
import { folders } from "../folders.ts";
import type { PocketHost } from "../host.ts";
import { workspaceScheme } from "../paths.ts";
import { compactSystemReplays, restoreSystemPrefix } from "../prompt-replay.ts";

const PREAMBLE = `You are Pi, a coding agent in Pi Pocket, a durable, multiplayer web app. People talk to you from a browser, often a phone, and several can share one conversation. When more than one person uses this server, each message starts with [from: Name].

You work in the conversation's working directory. Your work is durable: after a server restart, you continue where you left off. A tool call cut off by a restart that was not safe to repeat comes back as "interrupted": check what actually happened before you retry it.`;

const GUIDELINES = `- Keep replies short and easy to read on a small screen. Lead with the answer; use short paragraphs, lists, and small code blocks.
- Look at files with read, not cat or sed. Use edit for precise changes and write for new files or full rewrites.
- Give paths from the cwd.
- Before you say work is done, check it: run the tests, build, or app that cover what you changed, and read the result; run a check again only after a change it covers. Do not repeat a check that a worker ran and reported. Say plainly what you did not check; never claim a check you did not run.
- To show an image file from this machine, embed it: ![short description](/absolute/or/relative/path.png). Files the user attaches are saved on the server; the message lists their paths. Prefer one viewport-sized image over tall full-page stacks unless asked.
- Before something destructive or irreversible, say what it will do. A guard may ask a human to approve risky commands; if a call is blocked, do not try to get around the block.
- A message with the marker "[via PiP]" or "[via linked session …]" at its start (after any "[from: Name]" or "[scheduled]") comes from another agent. Write your answer to it, and what you send back to that agent, in the language that agent wrote in (for a linked session, the text between the <linked-session-message> tags), not the language of the marker or the notes around it. In English, use ASD-STE100 (Simplified Technical English) at about 80% adherence: short sentences (25 words or fewer), one idea each, main point first, active voice, simple tenses, articles kept, no contractions or idioms, "must" for a rule and "can" for an ability, numerals, one word for one thing, names of commands, files, and identifiers exact in backticks, every fact kept. In another language, keep the same short, plain style. Answer messages without the marker as usual, also later in the same session.`;

/** The playbook: how to turn "make the app …" into a change that works. An agent reads it only when a person asks. */
export const TRANSFORM_GUIDE = join(APP_ROOT, "src", "server", "guides", "transform.md");

/**
 * Where Pi Pocket's documentation for agents is, as Pi's prompt says where Pi's is: to read only when it is
 * needed.
 */
function docs(dataDir: string): string {
    const code = resolve(APP_ROOT);
    const folder = join(code, "docs");

    return `Pi Pocket's docs, only for questions about Pi Pocket itself (how it works, your behavior in it, extending or changing it): start at the index ${join(folder, "index.md")}, follow only the links your task needs, and read a doc completely before changing anything.
- People can ask you, in their own words, to change this app itself: its look, its layout, any part of a screen or the whole window, or a new page, button, or tool ("make it calmer", "put my sessions on a board"). Before you answer or build, read the playbook ${TRANSFORM_GUIDE}: how to choose the lightest change, design it, try it on a copy, hand it over, and undo it.
- Code: ${code}${code.split(sep).includes("node_modules") ? " (an npm install: read it, never edit it, since the next npm update replaces it; to change Pi Pocket, clone https://github.com/TannerMidd/pi-pocket and run that)" : ""}. Data: ${dataDir}; change it through the app, never by editing its files, except extensions/ (drop-ins) and themes/.
- Pi's own docs (skills, prompt templates, models, providers, settings): ${getDocsPath()}`;
}

/** Pi's own format (XML, a location per skill) costs about 150 characters more for each skill. */
export function formatSkills(skills: readonly Skill[]): string {
    const visible = skills.filter((skill) => !skill.disableModelInvocation);

    if (visible.length === 0) {
        return "";
    }

    // A description cannot close the block early.
    const oneLine = (text: string) =>
        text.replace(/\s+/g, " ").replaceAll("</skills", "&lt;/skills").trim();
    const groups = new Map<string, string[]>();
    const others: string[] = [];

    for (const skill of visible) {
        const folder = dirname(dirname(skill.filePath));
        const usual =
            basename(skill.filePath) === "SKILL.md" &&
            basename(dirname(skill.filePath)) === skill.name;

        if (usual) {
            groups.set(folder, [
                ...(groups.get(folder) ?? []),
                `- ${skill.name}: ${oneLine(skill.description)}`,
            ]);
        } else {
            others.push(`- ${skill.name} (${skill.filePath}): ${oneLine(skill.description)}`);
        }
    }

    const blocks = [...groups].map(
        ([folder, lines]) => `In ${join(folder, "<name>", "SKILL.md")}:\n${lines.join("\n")}`,
    );

    if (others.length > 0) {
        blocks.push(`At their own paths:\n${others.join("\n")}`);
    }

    return `<skills>\nWhen a task matches a skill's description, read its SKILL.md with the read tool and follow it. Resolve a relative path in it against the skill's folder.\n\n${blocks.join("\n\n")}\n</skills>`;
}

const STALE_MS = 30_000;

type Resources = {
    at: number;
    trust: number;
    context: string | undefined;
    skills: string | undefined;
};

export default function createPrompt(host: PocketHost) {
    // Context files and skills load once per directory, and again when the copy is older than STALE_MS, or Pi's trust
    // store changed since: a project trusted now has skills it did not have, from the next request on. Only answers to
    // "trust this project?" show at once; other changes (a new skill, Pi's defaultProjectTrust) wait for STALE_MS, or
    // a request more (the app reads Pi's settings again in the background as often).
    const resources = new Map<string, Resources>();
    const trustFile = join(host.agentDir, "trust.json");
    let lastTrust: number | undefined;

    const load = async (input: PromptInput, { abortSignal }: Context): Promise<Resources> => {
        const cwd = cwdOf(input);
        const cached = resources.get(cwd);
        // A folder of Pi's that does not answer: the copy counts until it is stale.
        const trust = await folders
            .read(host.agentDir, "trustChanged", trustFile)
            .catch(() => cached?.trust ?? 0);

        // Changed by Pi's own CLI, too: an answer from before it may have skills that are not trusted now.
        if (lastTrust !== undefined && trust !== lastTrust) {
            folders.changed();
        }

        lastTrust = trust;

        if (cached !== undefined && Date.now() - cached.at < STALE_MS && cached.trust === trust) {
            return cached;
        }

        const fresh: Resources = { at: Date.now(), trust, context: undefined, skills: undefined };

        try {
            // A folder that does not answer holds this request, not the server: a copy past its time is never used.
            const { files, skills } = await host.projectPrompt(
                input.conversationId,
                cwd,
                abortSignal,
            );

            if (!Array.isArray(files)) {
                host.notice("warning", `Could not load AGENTS.md files for ${cwd}: ${files.error}`);
            } else if (files.length > 0) {
                fresh.context = files
                    .map((file) => `<file path="${file.path}">\n${file.content.trim()}\n</file>`)
                    .join("\n\n");
            }

            if (Array.isArray(skills)) {
                fresh.skills = formatSkills(skills) || undefined;
            } else {
                host.notice("warning", `Could not load skills for ${cwd}: ${skills.error}`);
            }
        } catch (error) {
            if (abortSignal?.aborted) {
                throw error;
            }

            host.notice(
                "warning",
                `Could not load AGENTS.md files and skills for ${cwd}: ${String(error)}`,
            );
        }

        resources.set(cwd, fresh);

        return fresh;
    };

    const cwdOf = (input: PromptInput) => input.env?.cwd ?? input.agent.cwd ?? process.cwd();
    // A workspace URI (`ssh://…`): this machine's AGENTS.md files and skills are not the remote's.
    const local = (input: PromptInput) => workspaceScheme(input.agent.cwd ?? "") === undefined;

    return defineExtension({
        name: "pocket-prompt",
        sections: [
            section("preamble", () => PREAMBLE, { tag: false }),
            section("guidelines", () => GUIDELINES),
            section(
                "pocket_docs",
                (input) =>
                    docs(host.dataDir) +
                    (local(input)
                        ? ""
                        : "\n- These files are on Pi Pocket's own machine, not in this workspace. For a change to the app, tell the person to start a session in a local folder."),
            ),
            section("project_context", async (input, context) =>
                local(input) ? (await load(input, context)).context : undefined,
            ),
            section(
                "skills",
                async (input, context) =>
                    local(input) ? (await load(input, context)).skills : undefined,
                { tag: false },
            ),
            section("environment", (input) => {
                // Keep volatile runtime facts (boot time, build/HEAD state, host load, heavy jobs) out of the system
                // prompt so they never rewrite the leading prefix across turns or restarts; Pi can fetch them on
                // demand with the background tool's `runtime` action.
                const base = `Working directory: ${cwdOf(input)}\nPlatform: ${process.platform}`;

                // Off by default: a date in the system prompt changes once a day and rewrites the whole prompt cache.
                // PI_POCKET_PROMPT_DATE=1 adds the local date back.
                if (process.env.PI_POCKET_PROMPT_DATE !== "1") {
                    return base;
                }

                const now = new Date();
                const pad = (n: number) => String(n).padStart(2, "0");

                return `${base}\nToday: ${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
            }),
        ],
        hooks: [
            hook(GenerationTask, {
                beforeRequest: async (request, api, context) => {
                    const runtime = api as typeof api & Partial<Pick<ToolExecutionApi, "agent">>;
                    const ref = (await runtime.agent?.(context))?.model;
                    const model =
                        ref === undefined
                            ? undefined
                            : api.models.getModel(ref.provider, ref.modelId);
                    const compat = model?.compat as
                        { supportsMidConvoSystemMessages?: boolean } | undefined;

                    const restored = restoreSystemPrefix(request.messages);
                    const messages =
                        compat?.supportsMidConvoSystemMessages === true
                            ? (compactSystemReplays(restored ?? request.messages) ?? restored)
                            : restored;

                    return messages === undefined ? undefined : { messages };
                },
            }),
        ],
    });
}
