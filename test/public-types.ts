// The public types (`types/pocket.d.ts`) and the code agree: compiled by `npm run check`, never run. Each check goes both
// ways: the real type fits the public one, and the public one promises nothing the real one lacks. An error names the
// member that differs. `pocket` has no types in the code: `extension-ui.test.ts` compares its members.
import type {
    CommandContext as RealCommandContext,
    CommandResult as RealCommandResult,
    ConversationWebRequest as RealConversationWebRequest,
    HumanLinkedSession as RealHumanLinkedSession,
    HumanLinkedSessions as RealHumanLinkedSessions,
    ExtensionCommand,
    ExtensionModule,
    ExtensionWeb,
    LinkedSession as RealLinkedSession,
    LinkedSessionsApi as RealLinkedSessions,
    SessionsApi as RealSessions,
    CompactionApi as RealCompaction,
    PocketHost,
    AppEvents as RealAppEvents,
    SettingField as RealSettingField,
    AskRequest as RealAskRequest,
    AskAnswer as RealAskAnswer,
    AskField as RealAskField,
    HiddenValue as RealHiddenValue,
    CommandRun as RealCommandRun,
    BrowserPageHandle as RealBrowserPageHandle,
    BrowserControl as RealBrowserControl,
    BrowserTarget as RealBrowserTarget,
    PublicLinkInfo as RealPublicLinkInfo,
    PublicLinkRequest as RealPublicLinkRequest,
    PublicLinks as RealPublicLinks,
    PublicPageRequest as RealPublicPageRequest,
    WebRequest as RealWebRequest,
} from "../src/server/host.ts";
import type { ToolOptions as RealToolOptions } from "../src/server/extensions/subagents.ts";
import type { ConversationId } from "@earendil-works/pi-durable";
import type {
    FindRule,
    SessionMenuRow,
    ToolOptions,
    Command,
    CommandContext,
    CommandResult,
    ConversationWebRequest,
    HumanLinkedSession,
    HumanLinkedSessions,
    Host,
    LinkedSession,
    LinkedSessions,
    Sessions,
    Compaction,
    Module,
    Pocket,
    ViewProps,
    AppEvents,
    SettingField,
    AskRequest,
    AskAnswer,
    AskField,
    HiddenValue,
    CommandRun,
    BrowserPageHandle,
    BrowserControl,
    BrowserTarget,
    PublicLinkInfo,
    PublicLinkRequest,
    PublicLinks,
    PublicPageRequest,
    RecordRecipient,
    ToolCallRef,
    Web,
    WebRequest,
    ModelScreen,
} from "../types/pocket.d.ts";

// There is exactly one plugin-facing host. No exception list and no Pick that hides extra members.
export const host = (real: PocketHost): Host => real;
export const hostBack = (types: Host): PocketHost => types;

// Approval observations are deliberately not an approval capability, even for code with the public host type.
export function approvalsAreReadOnly(types: Host, source: ConversationId): void {
    // @ts-expect-error No decision methods are exposed.
    types.pendingApprovals.answer("id", { allow: true });
    // @ts-expect-error No decision methods are exposed.
    types.pendingApprovals.approve("id");
    // @ts-expect-error No decision methods are exposed.
    types.pendingApprovals.deny("id");
    // @ts-expect-error A tool can ask, not decide.
    types.approvals.answer("id", { allow: true });
    // @ts-expect-error The global approval gate never goes to a module.
    types.approvals.gate(() => undefined);
    // @ts-expect-error Snapshot items cannot be mutated.
    types.pendingApprovals.list(source)[0]!.state = "resolved";
}

/** A member on the actual host that a plugin author cannot see in its contract. */
export const hostMembers = (member: Exclude<keyof PocketHost, keyof Host>): never => member;

export const toolOptions = (real: RealToolOptions): ToolOptions => real;
export const toolOptionsBack = (types: ToolOptions): RealToolOptions => types;

export const web = (real: ExtensionWeb): Web => real;
export const webBack = (types: Web): ExtensionWeb => types;
export const webMembers = (member: Exclude<keyof ExtensionWeb, keyof Web>): never => member;

export const context = (real: RealCommandContext): CommandContext => real;
export const contextBack = (types: CommandContext): RealCommandContext => types;
export const contextMembers = (
    member: Exclude<keyof RealCommandContext, keyof CommandContext>,
): never => member;

// Methods compare their parameters both ways, so the shapes they take are checked here on their own.
export const request = (real: RealWebRequest): WebRequest => real;
export const requestBack = (types: WebRequest): RealWebRequest => types;
export const conversationRequest = (real: RealConversationWebRequest): ConversationWebRequest =>
    real;
export const conversationRequestBack = (
    types: ConversationWebRequest,
): RealConversationWebRequest => types;
export const humanLinked = (real: RealHumanLinkedSession): HumanLinkedSession => real;
export const humanLinkedBack = (types: HumanLinkedSession): RealHumanLinkedSession => types;
export const humanLinks = (real: RealHumanLinkedSessions): HumanLinkedSessions => real;
export const humanLinksBack = (types: HumanLinkedSessions): RealHumanLinkedSessions => types;
export const command = (real: ExtensionCommand): Command => real;
export const commandBack = (types: Command): ExtensionCommand => types;
export const result = (real: RealCommandResult): CommandResult => real;
export const resultBack = (types: CommandResult): RealCommandResult => types;
export const publicLinks = (real: RealPublicLinks): PublicLinks => real;
export const publicLinksBack = (types: PublicLinks): RealPublicLinks => types;
export const publicLinkInfo = (real: RealPublicLinkInfo): PublicLinkInfo => real;
export const publicLinkInfoBack = (types: PublicLinkInfo): RealPublicLinkInfo => types;
export const publicLinkRequest = (real: RealPublicLinkRequest): PublicLinkRequest => real;
export const publicLinkRequestBack = (types: PublicLinkRequest): RealPublicLinkRequest => types;
export const publicPageRequest = (real: RealPublicPageRequest): PublicPageRequest => real;
export const publicPageRequestBack = (types: PublicPageRequest): RealPublicPageRequest => types;
export const askRequest = (real: RealAskRequest): AskRequest => real;
export const askRequestBack = (types: AskRequest): RealAskRequest => types;
export const askAnswer = (real: RealAskAnswer): AskAnswer => real;
export const askAnswerBack = (types: AskAnswer): RealAskAnswer => types;
export const askField = (real: RealAskField): AskField => real;
export const askFieldBack = (types: AskField): RealAskField => types;
export const hiddenValue = (real: RealHiddenValue): HiddenValue => real;
export const hiddenValueBack = (types: HiddenValue): RealHiddenValue => types;
export const commandRun = (real: RealCommandRun): CommandRun => real;
export const commandRunBack = (types: CommandRun): RealCommandRun => types;
export const browserPageHandle = (real: RealBrowserPageHandle): BrowserPageHandle => real;
export const browserPageHandleBack = (types: BrowserPageHandle): RealBrowserPageHandle => types;
export const browserControl = (real: RealBrowserControl): BrowserControl => real;
export const browserControlBack = (types: BrowserControl): RealBrowserControl => types;
export const browserTarget = (real: RealBrowserTarget): BrowserTarget => real;
export const browserTargetBack = (types: BrowserTarget): RealBrowserTarget => types;
export const appEvents = (real: RealAppEvents): AppEvents => real;
export const appEventsBack = (types: AppEvents): RealAppEvents => types;
export const settingField = (real: RealSettingField): SettingField => real;
export const settingFieldBack = (types: SettingField): RealSettingField => types;
export const linked = (real: RealLinkedSession): LinkedSession => real;
export const linkedBack = (types: LinkedSession): RealLinkedSession => types;
export const links = (real: RealLinkedSessions): LinkedSessions => real;
export const linksBack = (types: LinkedSessions): RealLinkedSessions => types;
export const sessions = (real: RealSessions): Sessions => real;
export const sessionsBack = (types: Sessions): RealSessions => types;
export const compaction = (real: RealCompaction): Compaction => real;
export const compactionBack = (types: Compaction): RealCompaction => types;

// A literal name supplies the props for a whole view, a child point and a screen. Old generic
// arguments and an unknown name still work. The same is true of untyped service lookups.
export function mesh(pocket: Pocket, web: Web) {
    const spec = { id: "mine", title: "Mine" };

    pocket.contribute("home", { ...spec, component: ({ model }) => model.user });
    pocket.contribute("pocket-sessions.row", {
        ...spec,
        component: ({ session }) => {
            // @ts-expect-error No private session messages.
            session.messages;

            return session.title;
        },
    });
    pocket.contribute("core:controls", {
        ...spec,
        key: "question",
        run(model) {
            // @ts-expect-error a tree gets neither secret input values nor an answer callback
            model.approve(model.values);
            // @ts-expect-error a question does not have a branch-specific decision or subject
            model.required.includes("Subject");

            return { layout: "row", children: [...model.optional, ...model.required] };
        },
    });
    pocket.contribute("pocket-files.action", { ...spec, run: ({ file }) => file.display });
    pocket.contribute("screen:core:sheet:find", {
        ...spec,
        component: ({ actions }) => {
            // @ts-expect-error The view has no authority to set the query.
            actions.search("missing");

            return null;
        },
    });
    web.client("picker.js", { access: "owner", screens: true });
    pocket.contribute("screen:core:sheet:find", {
        ...spec,
        contract: 2,
        component({ actions, model }) {
            const row = model.results[0];

            return row && pocket.h("button", { onClick: () => actions.jump(row.id) }, row.snippet);
        },
    });
    pocket.contribute("screen:core:panel:review", {
        ...spec,
        component({ actions, model }) {
            // @ts-expect-error No approval decision in the navigator.
            actions.approve();
            // @ts-expect-error Never expose a secret prompt.
            model.prompt;

            return model.flow;
        },
    });
    pocket.contribute("pocket-files.picker", {
        ...spec,
        component({ actions, model }) {
            const row = model.items[0];

            return row && pocket.h("button", { onClick: () => actions.choose(row.id) }, row.name);
        },
    });
    const { Component } = pocket.definePoint<{ label: string }>("row", {
        mode: "list",
        title: "Row",
    });

    pocket.h(Component, { label: "green" });
    // @ts-expect-error A point accepts only the props its owner declared.
    pocket.h(Component, { label: 1 });
    const service = web.use<{ read(): number }>("reader");

    service?.read();
    // @ts-expect-error The peer can be absent.
    service.read();
    // @ts-expect-error A service without an explicit type is unknown, even with context.
    const unsafe: { read(): number } | undefined = web.use("reader");

    return unsafe;
}

export function recordsPolicy(web: Web, req: WebRequest, api: ToolCallRef) {
    const open = web.records("open", {
        versions: [{ version: 1, fields: { name: "string" } }],
        grants: true,
        services: "read",
    });
    const list: Promise<RecordRecipient[]> = open.recipients(req);

    const tasks = web.records("tasks", {
        typed: true,
        grants: true,
        versions: [
            {
                version: 1,
                fields: {
                    name: "string",
                    done: { type: "boolean", optional: true },
                    status: { enum: ["ready", "waiting"] },
                    link: { ref: "open" },
                },
            },
        ],
    });

    void web.saveRecords(req, {
        open: { revision: "r", changes: [{ add: { name: "Request" }, as: "new" }] },
        tasks: {
            revision: "s",
            changes: [{ add: { name: "Task", status: "ready", link: "@new" } }],
        },
    });
    void tasks.query(req, { where: { status: "ready", done: false }, orderBy: ["name"] });
    void tasks.rewritePage(req, { key: "status" }, ({ rows }) =>
        rows.map(({ id, fields }) => ({
            id,
            fields: {
                name: String(fields.name),
                link: String(fields.link),
                status: "ready" as const,
            },
        })),
    );
    const missing = [{ id: "id", fields: { name: "Missing" } }];

    // @ts-expect-error Each computed row needs the final schema, including the link.
    void tasks.rewritePage(req, { key: "status" }, () => missing);
    // @ts-expect-error Tools cannot discard private staging generations.
    void tasks.discardRewrite(api, "token");
    void tasks.save(req, "r", [{ add: { name: "Check", status: "waiting", link: "id" } }]);
    // @ts-expect-error The last schema has no such field.
    void tasks.query(req, { orderBy: ["missing"] });
    // @ts-expect-error Enum choices stay narrow on a query.
    void tasks.query(req, { where: { status: "missing" } });
    // @ts-expect-error A numeric measure cannot sum a boolean.
    void tasks.query(req, { aggregate: { count: { op: "sum", field: "done" } } });
    // @ts-expect-error A typed write needs the required reference, but not the optional boolean.
    void tasks.save(req, "r", [{ add: { name: "Check", status: "waiting" } }]);
    // @ts-expect-error Only a batch can name a new row.
    void open.save(req, "r", [{ add: { name: "Task" }, as: "new" }]);
    // @ts-expect-error Every batch member must include its own revision.
    void web.saveRecords(api, { open: { changes: [{ remove: "id" }] } });

    // @ts-expect-error Open service access is read-only.
    web.records("bad-service", { versions: [], services: "edit" });
    // @ts-expect-error Tools must be named explicitly.
    web.records("bad-tool", { versions: [], tools: "read" });
    // @ts-expect-error Tools cannot list grant recipients.
    open.recipients(api);

    return list;
}

// `pocket` has no types in the code, so what an author writes against them is checked here to compile as it should.
export const across = ({ model }: ViewProps<"navigation">): boolean => model.across;
// @ts-expect-error nothing can follow a rename
export const renameThen: SessionMenuRow = { intent: "rename", after: { open: "home" } };
export const sessionMenu = (pocket: Pocket) =>
    pocket.contribute("screen:core:sheet:session", {
        id: "next",
        title: "Next",
        behavior: ({ stock, attentionCandidates: [next] }) => [
            {
                items: [
                    next && { intent: "archive", after: { open: { sessionId: next.id } } },
                    { intent: "fork", id: "fork:pin", after: { pin: "top", open: "stay" } },
                    { intent: "rename", label: "Name it" },
                    { id: "share" },
                ],
            },
            ...stock,
        ],
    });
export const findWords = (pocket: Pocket) =>
    pocket.contribute<object, FindRule>("screen:core:sheet:find", {
        id: "words",
        title: "Every word",
        data: {
            match: {
                every: { prefix: "-", then: { not: { text: "part" } }, else: { text: "word" } },
            },
        },
    });
export const findCase = (pocket: Pocket) =>
    pocket.contribute<object, FindRule>("screen:core:sheet:find", {
        id: "case",
        title: "Match case",
        data: {
            match: {
                toggles: [{ id: "case", label: "Match case" }],
                rule: {
                    when: "case",
                    then: { text: "part", case: "exact" },
                    else: { text: "part" },
                },
            },
        },
    });
/** A layer beside a row gets that row with the fields of its own screen, and only a component for its name. */
export const beside = (pocket: Pocket): object =>
    pocket.layer<ModelScreen>({
        id: "deep",
        title: "Think hard",
        screens: ["screen:core:sheet:model"],
        place: "row",
        component: ({ row, actions, RowName }) => {
            const level: string | undefined = row?.levels.at(-1);

            if (row && level) {
                actions.choose(row.id, level);
            }

            // @ts-expect-error No name comes to a module.
            return RowName && row?.name ? pocket.h(RowName, { row: row.id }) : null;
        },
    });
export const goHome = (pocket: Pocket): void => pocket.openHome();

/** A module written against the public types is one the loader takes. */
export const module = (types: Module): ExtensionModule => types;
