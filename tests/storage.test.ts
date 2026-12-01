import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {SeqKanbanStore, createKanbanModule, type KanbanState} from '../src';
import {ConditionalKanbanStore} from '../src/storage';

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {for (const dispose of cleanup.splice(0)) await dispose();});
const path = '/var/lib/kanban/boards.seq';
function initial(): KanbanState {
    return {schema:1, sequence:0,events:[],escalations:[],board:{id:'b',revision:1,items:[
        {id:'one',participants:[],status:'backlog',revision:1,createdAt:1,updatedAt:1,title:'One',responsibility:'x'.repeat(6000),acceptance:'y'.repeat(6000)},
        {id:'two',participants:[],status:'backlog',revision:1,createdAt:1,updatedAt:1,title:'Two',responsibility:'short',acceptance:'short'},
    ]} as KanbanState['board']};
}
async function fixture() {
    const {manager} = await createVFS({rootBackend:new MemoryBackend()}); cleanup.push(()=>manager.dispose());
    const fs = await manager.openFileSystem('/'), store = await SeqKanbanStore.open(fs, '/var/lib/kanban');
    return {fs,store};
}
it('splits rows, externalizes large bodies and only updates the changed row', async () => {
    const {fs,store} = await fixture(); const state = initial();
    await store.update('b','seed','private-request-body',()=>state);
    const root = JSON.parse((await fs.meta.seq!.getEntry(path,'board/b'))!);
    expect(root.layout).toBe(3);expect(root.board.items).toEqual([]);
    const view=JSON.parse((await fs.meta.seq!.getEntry(path,'board-view/b'))!);
    expect(view.generation).toBe(root.generation);
    expect(root).not.toHaveProperty('itemIndex');
    const first = (await fs.meta.seq!.getEntry(path,'item/b/one'))!;
    expect(JSON.parse(first)).toMatchObject({body:'kanban-body/v1',bytes:expect.any(Number)});
    expect(first).not.toContain('xxxx');
    expect(await fs.meta.seq!.getEntry(path,'receipt/b/seed')).toMatch(/^sha256:v1:[a-f0-9]{64}$/);
    expect((await store.read('b'))!.board.items).toEqual(state.board.items);
    await store.update('b','edit','edit',current=>{current!.board.items[1].title='Changed';current!.board.revision++;return current!;});
    expect(await fs.meta.seq!.getEntry(path,'item/b/one')).toBe(first);
    expect(JSON.parse((await fs.meta.seq!.getEntry(path,'item/b/two'))!).title).toBe('Changed');
    expect((await SeqKanbanStore.open(fs, '/var/lib/kanban').then(store=>store.read('b')))!.board.items[0].responsibility).toHaveLength(6000);
});
it('uses a read snapshot for board rows and opens a write transaction only for a committed change',async()=>{
    const {fs,store}=await fixture();
    await store.update('b','seed','seed',()=>initial());
    const seq=fs.meta.seq!,read=vi.fn(seq.readTransaction!.bind(seq)),write=vi.fn(seq.transaction!.bind(seq));
    const observedSeq=new Proxy(seq,{get:(target,key)=>key==='readTransaction'?read:key==='transaction'?write:Reflect.get(target,key)});
    const observedFs=new Proxy(fs,{get:(target,key)=>key==='meta'?{...fs.meta,seq:observedSeq}:Reflect.get(target,key)});
    const observed=await SeqKanbanStore.open(observedFs,'/var/lib/kanban');
    expect((await observed.read('b'))?.board.items).toHaveLength(2);
    expect(read).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    await observed.update('b','edit','edit',current=>({...current!,board:{...current!.board,revision:2}}));
    expect(read).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledOnce();
});

it('skips idle scan body reads and reevaluates on the next deadline or manifest change',async()=>{
    const {store}=await fixture();
    let now=1000;
    const service=createKanbanModule({store,actor:{kind:'human',id:'owner'},authorize:async()=>{},log(){},now:()=>now});
    await service.create({id:'b',title:'Board',scope:{kind:'system'},members:[{kind:'human',id:'owner',responsibility:'Coordinate',roles:['coordinator','worker']}],policy:{backlogReviewMs:5000,requireEstimate:false}});
    await service.execute('b',{operationId:'create',expectedRevision:1,command:{type:'create-item',
        item:{id:'t',title:'Task',responsibility:'Deliver',acceptance:'Review'}}});
    await service.scan();
    await service.scan();
    const read=vi.spyOn(store,'read'),update=vi.spyOn(store,'update'),view=vi.spyOn(store,'view');
    now=5999;await service.scan();
    expect(read).not.toHaveBeenCalled();
    expect(view).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    now=6000;await service.scan();
    expect(read).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect((await service.events('b')).filter(event=>event.kind==='escalated')).toHaveLength(1);
    await service.execute('b',{operationId:'other',expectedRevision:(await service.read('b')).revision,
        command:{type:'create-item',item:{id:'other',title:'Other',responsibility:'Deliver',acceptance:'Review'}}});
    read.mockClear();update.mockClear();
    await service.scan();
    expect(read).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledOnce();
    expect((await service.events('b')).filter(event=>event.kind==='escalated')).toHaveLength(1);
});

it('migrates all legacy boards before opening and preserves command receipts',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});cleanup.push(()=>manager.dispose());
    const fs=await manager.openFileSystem('/');
    await fs.driver.createFile({parentPath:'/var/lib/kanban',name:'boards.seq',type:'seqfile',recursive:true});
    const state=initial(),second={...initial(),board:{...initial().board,id:'second'}};
    await fs.meta.seq!.setEntries(path,{'board/b':JSON.stringify(state),'board/second':JSON.stringify(second),
        'index':'["b","second"]','receipt/b/legacy':'old-fingerprint'});
    const store=await SeqKanbanStore.open(fs,'/var/lib/kanban');
    expect(await fs.meta.seq!.getEntry(path,'board-format')).toBe('3');
    for(const id of ['b','second']){
        expect(JSON.parse((await fs.meta.seq!.getEntry(path,'board/'+id))!).layout).toBe(3);
        expect((await store.read(id))?.board.items).toEqual(state.board.items);
    }
    await store.update('b','legacy','old-fingerprint',()=>{throw new Error('must not replay');});
    await expect(store.update('b','legacy','changed',()=>state)).rejects.toMatchObject({code:'IDEMPOTENCY_CONFLICT'});
});

it('moves indexed legacy boards without reading unrelated body assets',async()=>{
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});cleanup.push(()=>manager.dispose());
    const fs=await manager.openFileSystem('/');
    await fs.driver.createFile({parentPath:'/var/lib/kanban',name:'boards.seq',type:'seqfile',recursive:true});
    const state=initial(),item=state.board.items[1];
    state.board.items=[];
    await fs.meta.seq!.setEntries(path,{'board/b':JSON.stringify({layout:2,generation:'old',state,
        itemIds:[item.id],recordIds:[],itemIndex:[item],recordIndex:[]}),'index':'["b"]','item/b/two':JSON.stringify(item)});
    const read=vi.fn(async()=>{throw Error('unexpected asset read');});
    const store=await SeqKanbanStore.open(fs,'/var/lib/kanban',{read,write:async()=>{}});
    expect(await fs.meta.seq!.getEntry(path,'board-format')).toBe('3');
    expect((await store.head('b'))?.generation).toBe('old');
    expect((await store.pointItem('b','two',async()=>{},true)).workflow?.dispatches).toEqual({});
    expect((await store.read('b'))?.board.items[0].id).toBe('two');
    expect(read).not.toHaveBeenCalled();
});

it('never commits a body reference when content publication cannot be confirmed', async () => {
    const {fs,store} = await fixture();
    const failedStore = await SeqKanbanStore.open(fs, '/var/lib/kanban', {read:async()=>null, write:async()=>{throw Object.assign(new Error('disk full'),{code:'ENOSPC'});}});
    await expect(failedStore.update('b','seed','seed',()=>initial())).rejects.toMatchObject({code:'ENOSPC'});
    expect(await fs.meta.seq!.getEntry(path,'board/b')).toBeNull();
    expect(await fs.meta.seq!.getEntry(path,'receipt/b/seed')).toBeNull();
    await store.update('b','seed','seed',()=>initial());
    expect((await store.read('b'))!.board.items).toHaveLength(2);
});
it('detects missing and corrupted external bodies instead of returning partial board state', async () => {
    const {fs,store} = await fixture(); await store.update('b','seed','seed',()=>initial());
    const ref = JSON.parse((await fs.meta.seq!.getEntry(path,'item/b/one'))!);
    await fs.meta.assets.putAsset(path,`${ref.sha256}.json`,new TextEncoder().encode('tampered').buffer);
    await expect(store.read('b')).rejects.toMatchObject({code:'BODY_INTEGRITY'});
    await fs.meta.assets.deleteAsset(path,`${ref.sha256}.json`);
    await expect(store.read('b')).rejects.toMatchObject({code:'BODY_MISSING'});
});
it('preserves a single commit when two instances prepare the same operation concurrently', async () => {
    const {fs,store} = await fixture(), second = await SeqKanbanStore.open(fs);
    const results = await Promise.all([store.update('b','same','same',()=>initial()),second.update('b','same','same',()=>initial())]);
    expect(results[0].board.revision).toBe(results[1].board.revision);
    expect((await store.read('b'))!.board.items).toHaveLength(2);
});
it('remote queries never request unrelated boards, events or receipts and send only changed rows', async () => {
    const entries = new Map<string, unknown>(), selections: string[][] = [], mutations: string[][] = []; let revision = 0;
    const client = {
        query: async (_path: string, selection: {keys: string[];expectedRevision?:string}) => {
            if (selection.expectedRevision) expect(selection.expectedRevision).toBe(String(revision));
            selections.push(selection.keys);
            return {revision:revision ? String(revision):null,next:null,entries:selection.keys.filter(key=>entries.has(key)).map(key=>({key,value:entries.get(key)}))};
        },
        transaction: async (_path: string, expected: string | null, changes: Array<{action:string;key:string;value?:unknown}>)=> {
            expect(expected).toBe(revision ? String(revision):null); mutations.push(changes.map(row=>row.key));
            for (const row of changes) if (row.action==='delete') entries.delete(row.key); else entries.set(row.key,row.value);
            return {revision:String(++revision)};
        },
    };
    const store = new ConditionalKanbanStore(client as never,async()=>{});
    await store.update('b','seed','seed',()=>initial());
    entries.set('event/other/0000000000000001','private-history'); entries.set('board/other','private-board');
    await store.update('b','edit','edit',state=>{state!.board.items[1].title='Changed';state!.board.revision++;return state!;});
    expect(mutations.at(-1)).toEqual(['item/b/two','board/b','board-view/b','receipt/b/edit']);
    expect(selections.flat().some(key=>key.includes('other'))).toBe(false);
    expect((await store.read('b'))!.board.items[1].title).toBe('Changed');
    selections.length = 0;
    expect((await store.entity('b', 'item', 'two'))!.value?.title).toBe('Changed');
    expect(selections).toEqual([['board/b','board-view/b','item/b/two']]);
    selections.length=0;
    expect((await store.pointItem('b','two',async()=>{},true)).context.item.title).toBe('Changed');
    expect(selections).toEqual([['board/b','item/b/two','archive/b/two','task-basis/b/two']]);
});

it('reads one item or decision without fetching unrelated large bodies and still checks the selected body', async () => {
    const {fs, store} = await fixture(), state = initial();
    state.records = [{id: 'decision', kind: 'decision', title: 'Decision', content: 'Scoped decision', status: 'confirmed', itemIds: [], sources: [],
        author: {kind: 'human', id: 'user'}, origin: 'manual', revision: 1, createdAt: 1, updatedAt: 1}];
    await store.update('b', 'seed', 'seed', () => state);
    const ref = JSON.parse((await fs.meta.seq!.getEntry(path, 'item/b/one'))!);
    await fs.meta.assets.deleteAsset(path, `${ref.sha256}.json`);
    const service = createKanbanModule({store, actor: {kind: 'human', id: 'user'}, authorize: async () => {}, log: () => {}});
    try {
        expect((await service.item('b', 'two')).item.title).toBe('Two');
        expect((await service.record('b', 'decision')).content).toBe('Scoped decision');
        await expect(service.item('b', 'one')).rejects.toMatchObject({code: 'BODY_MISSING'});
        await expect(service.item('b', 'missing')).rejects.toMatchObject({code: 'ITEM_NOT_FOUND'});
    } finally {await service.dispose();}
});

it('serves summary indexes without loading or depending on external bodies', async () => {
    const {fs,store} = await fixture(); await store.update('b','seed','seed',()=>initial());
    const ref = JSON.parse((await fs.meta.seq!.getEntry(path,'item/b/one'))!);
    await fs.meta.assets.deleteAsset(path,`${ref.sha256}.json`);
    const view = await store.view('b');
    expect(view!.items.map(item=>item.title)).toEqual(['One','Two']);
    expect(view!.state.board.items).toEqual([]); expect(JSON.stringify(view)).not.toContain('xxxx');
    const service = createKanbanModule({store, actor:{kind:'human',id:'user'},authorize:async()=>{},log:()=>{}});
    expect((await service.catalog())[0].items).toEqual([{id:'one',title:'One',number:1,taskType:'execution'},{id:'two',title:'Two',number:2,taskType:'execution'}]);
    expect(await service.events('b')).toEqual([]);
    await expect(store.read('b')).rejects.toMatchObject({code:'BODY_MISSING'});
});

it('rejects mixed remote revisions while hydrating rows, without publishing another transaction', async () => {
    const data = new Map<string,unknown>(); let revision = 0, stale = false, writes = 0;
    const client = {
        query: async (_path:string, selection:{keys:string[];expectedRevision?:string}) => {
            if (stale && selection.expectedRevision) throw Object.assign(new Error('stale'),{code:'ECONFLICT'});
            return {revision:revision ? String(revision):null,next:null,entries:selection.keys.filter(key=>data.has(key)).map(key=>({key,value:data.get(key)}))};
        },
        transaction: async (_path:string,_expected: string|null,changes:Array<{action:string;key:string;value:unknown}>)=> {
            writes++; for(const row of changes) data.set(row.key,row.value);return {revision:String(++revision)};
        },
    };
    const store = new ConditionalKanbanStore(client as never,async()=>{});
    await store.update('b','seed','seed',()=>initial()); stale=true;
    await expect(store.read('b')).rejects.toMatchObject({code:'REVISION_CONFLICT'});expect(writes).toBe(1);
});

it('retains the concrete remote body-integrity error category', async () => {
    const client = {
        query:async()=>({revision:'r1',next:null,entries:[{key:'archive/b/item',value:JSON.stringify({body:'kanban-body/v1',sha256:'a'.repeat(64),bytes:8193})}]}),
        readBody:async()=>{throw Object.assign(new Error('remote integrity'),{remoteCode:'SEQ_BODY_INTEGRITY'});},
        writeBody:async()=>{},transaction:async()=>({revision:'r2'}),
    };
    const store = new ConditionalKanbanStore(client as never,async()=>{});
    await expect(store.archived('b','item')).rejects.toMatchObject({code:'BODY_INTEGRITY'});
});

it('reads a 500-event page through bounded key batches', async () => {
    const batches: string[][] = [];
    const store = new ConditionalKanbanStore({query:async (_path:string, selection:{keys:string[]})=> {
        if(selection.keys.includes('board-format'))return {revision:'r',entries:[{key:'board-format',value:'3'}]};
        batches.push(selection.keys); return {revision:'r',next:null,entries:selection.keys.map(key=>({key,value:JSON.stringify({sequence:Number(key.split('/').at(-1))})}))};
    }} as never,async()=>{});
    const events = await store.events('b',0,500,490);
    expect(batches.map(batch=>batch.length)).toEqual([256,234]);expect(events).toHaveLength(490);
    expect(events[0].sequence).toBe(1);expect(events.at(-1)!.sequence).toBe(490);
});

it('normalizes conflicting legacy management identity consistently without writes on read',async()=>{
 const {fs,store}=await fixture(),state=initial();
 Object.assign(state.board.items[0],{taskType:'execution',planning:{kind:'task',execution:'children',priority:2,dependencies:[],references:[]}});
 await store.update('b','legacy-identity','legacy-identity',()=>state);
 const before=await fs.meta.seq!.getEntry(path,'board/b');
 expect((await store.read('b'))!.board.items[0].taskType).toBe('coordination');
 expect((await store.view('b'))!.items[0].taskType).toBe('coordination');
 expect((await store.entity('b','item','one'))!.value).toMatchObject({taskType:'coordination'});
 expect(await fs.meta.seq!.getEntry(path,'board/b')).toBe(before);
});

it('pages integer-indexed decisions by visibility and status without reading the board manifest',async()=>{
    const {store}=await fixture(),state=initial();
    state.records=Array.from({length:9},(_,n)=>({id:`decision-${n}`,kind:'decision',title:'Title',content:'Body',
        status:n%2?'draft':'confirmed',itemIds:[],sources:[],author:{kind:'human',id:'owner'},origin:'manual',
        revision:1,createdAt:Math.floor(n/2),updatedAt:n,...(n>=6?{archivedAt:10}:{}),...(n===8?{deletedAt:20}:{})}));
    await store.update('b','seed','seed',()=>state);
    const service=createKanbanModule({store,actor:{kind:'human',id:'owner'},authorize:async()=>{},log(){}});
    const view=vi.spyOn(store,'view'),query={kind:'decision',status:'confirmed',limit:2} as const;
    const first=await service.records('b',query);
    expect(first.total).toBe(3);
    expect(first.items.map(row=>row.id)).toEqual(['decision-4','decision-2']);
    const next=await service.records('b',{...query,cursor:first.nextCursor});
    expect(next.items.map(row=>row.id)).toEqual(['decision-0']);
    expect(next.nextCursor).toBeUndefined();
    const archived=await service.archiveDecisionPage!('b',{ascending:true,limit:1,recurring:false});
    expect(archived?.total).toBe(2);
    expect(archived?.items.map(row=>row.id)).toEqual(['decision-6']);
    expect(view).not.toHaveBeenCalled();
    await store.update('b','edit','edit',current=>{current!.board.revision++;return current!;});
    await expect(service.records('b',{...query,cursor:first.nextCursor})).rejects.toMatchObject({code:'CURSOR_STALE'});
});

it('commits a receipt-only message once without rewriting the board view',async()=>{
    const {store,fs}=await fixture();
    const service=createKanbanModule({store,actor:{kind:'human',id:'owner'},authorize:async()=>{},log(){},scopedMessages:true,now:()=>1000});
    await service.create({id:'b',title:'Board',scope:{kind:'system'},members:[{kind:'human',id:'owner',roles:['coordinator','worker'],responsibility:'Manage'}]});
    const board=await service.execute('b',{operationId:'create-task',expectedRevision:1,command:{type:'create-item',
        item:{id:'task',title:'Title',responsibility:'Work',acceptance:'Review'}}});
    const raw=await fs.meta.seq!.getEntry(path,'board-view/b'),read=vi.spyOn(store,'read'),update=vi.spyOn(store,'update');
    const request={operationId:'message',expectedRevision:board.revision,command:{type:'message',itemId:'task',message:'Update',recipientSessionIds:[]}} as const;
    const command={...request,command:{...request.command,recipientSessionIds:[]}};
    await service.executeReceipt!('b',command);
    await service.executeReceipt!('b',command);
    await expect(service.executeReceipt!('b',{...command,operationId:'stale'})).rejects.toMatchObject({code:'REVISION_CONFLICT'});
    expect(read).not.toHaveBeenCalled();expect(update).not.toHaveBeenCalled();
    expect(await fs.meta.seq!.getEntry(path,'board-view/b')).toBe(raw);
    expect((await service.events('b')).filter(event=>event.kind==='message')).toMatchObject([{itemId:'task',data:{message:'Update'},recipients:[]}]);
    expect((await service.read('b')).revision).toBe(board.revision+1);
});
