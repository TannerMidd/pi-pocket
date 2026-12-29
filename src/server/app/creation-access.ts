/** Derive authority once from the original inputs. Re-check it for each operation, including after waits. */
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { ConversationWebRequest } from "pi-pocket";
import type { PocketApp } from "../app.ts";
import type { User } from "../config.ts";
import { HttpError } from "../errors.ts";

export interface CreationAccess {
    tool(api: ToolExecutionApi, context: Context): () => void;
    route(request: ConversationWebRequest): {
        conversation: ConversationId;
        person(write?: boolean): User;
        drive(): Promise<void>;
        folder(write: boolean): Promise<string | undefined>;
    };
}

export function creationAccess(app: PocketApp): CreationAccess {
    return {
        tool(api, context) {
            const { conversationId } = api;
            const by = app.attribution.requesterOf(conversationId);

            return () => {
                context.abortSignal?.throwIfAborted();

                if (
                    api.conversationId !== conversationId ||
                    app.attribution.requesterOf(conversationId) !== by ||
                    !app.steeringUser(conversationId, by)
                ) {
                    throw new Error("No current requester can steer this session.");
                }
            };
        },
        route(request) {
            const conversation = app.webs.source(request);

            const person = (write = false) => {
                const user = app.webs.request(request, write ? "steer" : "view");

                app.requireSee(user, conversation);

                if (write && request.method === "GET") {
                    throw new HttpError(403, "A read-only request cannot change an artifact.");
                }

                return user;
            };

            const drive = async () => {
                await app.requireDriver(conversation, person(true));
                person(true);
            };

            return {
                conversation,
                person,
                drive,
                async folder(write) {
                    person(write);
                    const agent = await app.agentState(conversation);
                    const cwd = agent?.cwd ?? app.cwdOf(conversation);

                    if (write) {
                        await drive();
                    } else {
                        person();
                    }

                    if (cwd !== request.conversation.cwd) {
                        throw new HttpError(409, "The session folder changed. Try again.");
                    }

                    return cwd;
                },
            };
        },
    };
}
