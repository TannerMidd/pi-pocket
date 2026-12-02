/**
 * Pi's skills, prompt templates, and project trust for `PocketApp`: what says where they are, read from Pi's settings
 * again when the copy is stale. `PocketApp` keeps each as a method that calls the one here.
 */
import { isAbsolute } from "node:path";
import { getAgentDir, type Skill } from "@earendil-works/pi-coding-agent";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";
import { expandHome } from "../paths.ts";
import { loadPromptTemplates, type PromptTemplate, type SkillCommand } from "../prompts.ts";
import {
    loadSessionSkills,
    projectDistrusted,
    type ProjectTrust,
    readProjectTrust,
    saveProjectTrust,
    type SkillSources,
    type TrustChoice,
} from "../skills.ts";

/** How long a read of Pi's settings serves skills and trust before it is read again. */
const SETTINGS_STALE_MS = 30_000;

export class SkillsContext {
    /** When Pi's settings were last read: Pi's CLI, or a person, can change them while Pi Pocket runs. */
    #settingsReadAt = Date.now();

    readonly #app: PocketApp;
    readonly #home: () => string;

    /** `home` is read on each use: the app sets its home folder after this is made. */
    constructor(app: PocketApp, home: () => string) {
        this.#app = app;
        this.#home = home;
    }

    /**
     * What says where Pi's skills are, besides a session's folder: Pi's folder and settings, and the home folder. Pi's
     * settings are read again when the copy is older than `SETTINGS_STALE_MS`, in the background: a change (such as
     * `defaultProjectTrust`) counts from the request after.
     */
    sources(): SkillSources {
        if (Date.now() - this.#settingsReadAt >= SETTINGS_STALE_MS) {
            this.#settingsReadAt = Date.now();
            this.#app.settings.reload().catch(() => {
                // Unreadable now: the last good settings stay.
            });
        }

        let settingsPaths: string[] = [];
        let defaultProjectTrust: SkillSources["defaultProjectTrust"] = "ask";

        try {
            settingsPaths = this.#app.settings.getSkillPaths();
            defaultProjectTrust = this.#app.settings.getDefaultProjectTrust();
        } catch {
            // Unreadable settings: the default folders still count, and no project is trusted unasked.
        }

        return { agentDir: getAgentDir(), home: this.#home(), settingsPaths, defaultProjectTrust };
    }

    /** Pi's skills for a session working in `cwd`, from the places Pi looks (`skills.ts`). */
    skills(cwd: string): Skill[] {
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            return [];
        }

        return loadSessionSkills(cwd, this.sources());
    }

    /**
     * Whether Pi trusts the project a conversation works in, and the project skills that wait for it. The owner's: the
     * skills may be in folders above the session's, which someone invited to it cannot see.
     */
    projectTrust(id: ConversationId, user: User): ProjectTrust {
        if (user.role !== "owner") {
            throw new HttpError(403, "Only the owner decides which projects Pi trusts.");
        }

        const cwd = this.#app.cwdOf(id);

        if (this.#app.workspaceScheme(cwd) !== undefined) {
            throw new HttpError(400, "Project trust is not available for remote workspaces.");
        }

        return readProjectTrust(cwd, this.sources());
    }

    /** The owner's answer to "trust this project?", saved where Pi's CLI keeps its own, as its `/trust` does. */
    setProjectTrust(id: ConversationId, user: User, choice: TrustChoice): ProjectTrust {
        // Before anything is saved: only the owner may read it, or answer.
        const now = this.#app.projectTrust(id, user);

        if (now.unreadable) {
            throw new HttpError(
                409,
                "Pi's trust store (~/.pi/agent/trust.json) cannot be read, so no answer can be saved. Mend or delete it first.",
            );
        }

        if (choice === "trust-parent" && now.parent === undefined) {
            throw new HttpError(400, "This folder has no folder above it.");
        }

        saveProjectTrust(this.#app.cwdOf(id), getAgentDir(), choice);

        return this.#app.projectTrust(id, user);
    }

    /** Pi's skills in a conversation's folder, to run as `/skill:name`. */
    skillCommands(id: ConversationId): SkillCommand[] {
        try {
            return this.#app.skills(this.#app.cwdOf(id)).map((skill) => ({
                name: skill.name,
                description: skill.description,
                path: skill.filePath,
                baseDir: skill.baseDir,
            }));
        } catch {
            return [];
        }
    }

    /** Pi's prompt templates, as a conversation in its folder offers them. */
    promptTemplates(id: ConversationId): PromptTemplate[] {
        let paths: string[] = [];

        try {
            paths = this.#app.settings.getPromptTemplatePaths();
        } catch {
            // Unreadable settings: the default folders still count.
        }

        const cwd = this.#app.cwdOf(id);

        // A remote workspace has no project folder here: only Pi's own templates and whole paths.
        if (this.#app.workspaceScheme(cwd) !== undefined) {
            return loadPromptTemplates(
                this.#home(),
                getAgentDir(),
                paths.filter((path) => isAbsolute(expandHome(path.trim()))),
                { project: false },
            );
        }

        // A project told "Don't trust" offers none of its own, as its .pi/skills.
        return loadPromptTemplates(cwd, getAgentDir(), paths, {
            project: !projectDistrusted(cwd, this.sources()),
        });
    }
}
