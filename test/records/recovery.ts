/** Owner routes for recovery tests. Change the sharing tree independently of the stored rows. */
import type { RecordSharingView, RecordSnapshot } from "../../types/pocket.d.ts";

export const placedList = (version: number) => `export const pocketApi = 2;
export default (_, web) => {
    const list = web.records("departure", {grants:true, versions:[
        {version:1, fields:{title:"string"}},
        {version:2, fields:{title:"string", packed:"boolean"}, migrate:{packed:false}, earlier:"refuse"}
    ].slice(0,${version})});
    const bound = {conversation:"id"};
    web.conversationRoute("GET","list/:id",async r => ({
        list:await list.read(r), tree:await list.sharing.read(r)
    }),bound);
    web.conversationRoute("POST","list/:id",r => r.body.change
        ? list.sharing.change(r,r.body.revision,r.body.change)
        : list.save(r,r.body.revision,r.body.changes),bound);
}`;

export function placedRecords(call: <T>(body?: object) => Promise<T>) {
    const read = () => call<{ list: RecordSnapshot; tree: RecordSharingView }>();
    const save = async (...changes: object[]) =>
        call<RecordSnapshot>({ revision: (await read()).list.revision, changes });
    const edit = async (change: object) =>
        call<RecordSharingView>({ revision: (await read()).tree.revision, change });

    return { read, save, edit };
}
