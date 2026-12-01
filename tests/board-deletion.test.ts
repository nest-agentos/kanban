import {verifyRuntimeLifecycle} from '../src/runtime/runtime-lifecycle';
import {KanbanAutomationJournal} from '../src/runtime/automation-journal';
import {withBoardDeletion} from '../src/runtime/board-deletion';
import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {createKanbanModule, SeqKanbanStore, type KanbanCommand} from '../src';
const closes: Array<() => Promise<void>> = [];
afterEach(async () => {for (const close of closes.splice(0)) await close();});
async function fixture() {
    const {manager} = await createVFS({rootBackend: new MemoryBackend()}); closes.push(() => manager.dispose());
    const fs=await manager.openFileSystem('/'),store = await SeqKanbanStore.open(fs);
    const verifyDeletion = vi.fn(async () => {}), options = {store, actor: {kind: 'human' as const, id: 'admin'}, authorize: async () => {}, log: vi.fn(), verifyDeletion};
    const service = createKanbanModule(options);
    await service.create({id: 'board', title: 'Board', scope: {kind: 'system'}, members: [{kind: 'human', id: 'admin', responsibility: 'Manage', roles: ['coordinator', 'worker']}], policy: {requireEstimate: false}});
    let index = 0;
    const run = async (command: KanbanCommand) => service.execute('board', {operationId: 'operation-' + ++index, expectedRevision: (await service.read('board')).revision, command});
    return {service, store, options, verifyDeletion, run,fs};
}
it('deletes the logical resource, persists audit and associations, and prevents resurrection after reopening', async () => {
    const f = await fixture();
    await f.run({type: 'create-item', item: {id: 'task', title: 'Task', responsibility: 'Work', acceptance: 'Done', externalRefs: [{system: 'fixture', id: 'resource'}]}});
    const previous = await f.service.read('board'); await f.run({type: 'delete-board'});
    expect(await f.service.catalog()).toEqual([]); expect(await f.service.list()).toEqual([]);
    const reopened = createKanbanModule(f.options), board = await reopened.read('board');
    expect(board.deletedAt).toBeTypeOf('number'); expect(board.items).toEqual(previous.items);
    expect((await reopened.events('board')).at(-1)?.kind).toBe('delete-board');
    await expect(f.run({type: 'scan'})).rejects.toMatchObject({code: 'BOARD_DELETED'});
    await expect(reopened.create({id: 'board', title: 'New', scope: {kind: 'system'}, members: (await reopened.read('board')).members})).rejects.toMatchObject({code: 'IDEMPOTENCY_CONFLICT'});
    await reopened.scan(); expect((await reopened.read('board')).revision).toBe(board.revision);
});
it('blocks active responsibility and host uncertainty without changing state', async () => {
    const f = await fixture();
    await f.run({type:'create-item',item:{id:'management-root',taskType:'coordination',title:'Manage work',responsibility:'Coordinate',acceptance:'All children accepted'}});
    await f.run({type: 'create-item', item: {id: 'task', title: 'Task', responsibility: 'Work', acceptance: 'Done'},planning:{kind:'task',parentId:'management-root',priority:2,dependencies:[],references:[]}, stage: 'open'});
    await f.run({type: 'claim', itemId: 'task'});
    await expect(f.run({type: 'delete-board'})).rejects.toMatchObject({code: 'BOARD_EXECUTION_ACTIVE'});
    expect(await f.service.catalog()).toHaveLength(1);
    f.verifyDeletion.mockRejectedValueOnce(Object.assign(new Error('Unknown'), {code: 'BOARD_SESSION_UNSETTLED'}));
    await expect(f.run({type: 'delete-board'})).rejects.toMatchObject({code: 'BOARD_SESSION_UNSETTLED'});
});
it('rechecks revision after host verification and requires a human coordinator', async () => {
    const f = await fixture();
    f.verifyDeletion.mockImplementationOnce(async () => {await f.run({type: 'register-session', sessionId: 'session', role: 'observer', subscribed: false});});
    await expect(f.run({type: 'delete-board'})).rejects.toMatchObject({code: 'REVISION_CONFLICT'});
    const other = createKanbanModule({...f.options, actor: {kind: 'human', id: 'other'}});
    await expect(other.execute('board', {operationId: 'other-delete', expectedRevision: (await other.read('board')).revision, command: {type: 'delete-board'}})).rejects.toMatchObject({code: 'COORDINATOR_REQUIRED'});
});

it('allows exact operation cancellation through the public wrapper while its original submission is suspended',async()=>{
 const f=await fixture();await f.run({type:'create-item',item:{id:'task',title:'Task',responsibility:'Work',acceptance:'Done'}});
 let release!:()=>void;const held=new Promise<void>(resolve=>{release=resolve;});
 const runItemOperation=vi.fn(async(_board:string,request:import('../src/contracts').KanbanItemOperationRequest)=>{if(request.action!=='cancel')await held;return {revision:'r',operations:[]};});
 const wrapped=withBoardDeletion({...f.service,runItemOperation},{} as never);
 const original=wrapped.runItemOperation('board',{itemId:'task',operationId:'start',action:'build',expectedRevision:'r'});
 try {await vi.waitFor(()=>expect(runItemOperation).toHaveBeenCalledOnce());
  const cancel=wrapped.runItemOperation('board',{itemId:'task',operationId:'stop',action:'cancel',expectedRevision:'r',cancel:{runId:'start'}});
  await vi.waitFor(()=>expect(runItemOperation).toHaveBeenCalledTimes(2));await cancel;
 } finally {release();await original;}
});

it('verifies only the target session on a single-item delete',async()=>{
    const f=await fixture(),journal=new KanbanAutomationJournal(f.fs);
    await journal.open();
    const active={sessionId:'native',state:'running' as const,stale:false,executions:[]};
    const executionSession=vi.fn(async(_board:string,_item:string)=>({history:[],sessions:[active]}));
    const checks={...f.service,executionSession},query=vi.spyOn(checks,'query'),read=vi.spyOn(checks,'read'),workflow=vi.spyOn(checks,'workflow');
    const service=createKanbanModule({...f.options,verifyLifecycle:(board,command,dispatches)=>verifyRuntimeLifecycle(checks,journal,board,command,dispatches)});
    for(let i=0;i<24;i++)await f.run({type:'create-item',item:{id:'task-'+i,title:'Task',responsibility:'Work',acceptance:'Done'}});
    const board=await service.read('board'),command={type:'delete-item',itemId:'task-23'} as const;
    await expect(service.execute('board',{operationId:'remove-task',expectedRevision:board.revision,command})).rejects.toMatchObject({code:'BOARD_SESSION_UNSETTLED'});
    expect(executionSession.mock.calls).toEqual([['board','task-23',{includeRelated:true}]]);
    expect(query).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(workflow).not.toHaveBeenCalled();
});
