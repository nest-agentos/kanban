import {afterEach, expect, it, vi} from 'vitest';
import {createVFS, MemoryBackend} from '@nestos/vfs-core';
import {createKanbanModule, SeqKanbanStore, projectKanbanTask, taskStartAt} from '../src';
import {createKanbanExecutionBridge} from '../src/execution';
import type {KanbanCommand, KanbanService, KanbanItem, KanbanBoard} from '../src/contracts';

const closes:Array<()=>Promise<void>>=[];
afterEach(async()=>{for(const close of closes.splice(0).reverse())await close();vi.restoreAllMocks();});
async function fixture(policy: Partial<KanbanBoard['policy']> = {}) {
    let now=1000000,seq=0;vi.spyOn(Date,'now').mockImplementation(()=>now);
    const {manager}=await createVFS({rootBackend:new MemoryBackend()});closes.push(()=>manager.dispose());
    const fs=await manager.openFileSystem('/'),store=await SeqKanbanStore.open(fs);
    const api=(id:string)=>createKanbanModule({store,actor:{kind:'service',id},authorize:async()=>{},now:()=>now,log(){}});
    const service=api('manager'),worker=api('worker');
    await service.create({id:'board',title:'Work',scope:{kind:'system'},policy:{requireEstimate:false,review:'independent',...policy},members:[{kind:'service',id:'manager',roles:['coordinator','reviewer'],responsibility:'Manage'},{kind:'service',id:'worker',roles:['worker'],responsibility:'Build'}]});
    const run=async(command:KanbanCommand,client:KanbanService=service)=>client.execute('board',{operationId:'op-'+ ++seq,expectedRevision:(await client.read('board')).revision,command});
    await run({type:'create-item',item:{id:'management-root',taskType:'coordination',title:'Manage work',responsibility:'Coordinate',acceptance:'All children accepted'}});
    await run({type:'publish-plan',plan:{schema:'kanban.plan/1',rootItemId:'management-root',id:'plan',revision:1,sealed:true,items:[{id:'task',title:'Task',responsibility:'Build',acceptance:'Verify',assignee:{kind:'service',id:'worker'},dependsOn:[]}]}});
    const executor={prepare:vi.fn(async()=>({id:'original'})),start:vi.fn(async()=>({outcome:'running' as const,executionSessionId:'original-session'})),inspect:vi.fn(async()=>({outcome:'running' as const,executionSessionId:'original-session'}))};
    const bridge=async()=>{const b=await createKanbanExecutionBridge({fs,directory:'/executions',boardId:'board',service,worker:async()=>worker,autoDispatch:true,executor,authorize:async()=>{},log(){}});closes.push(()=>b.quiesce());return b;};
    const human=createKanbanModule({store,actor:{kind:"human",id:"admin"},restartReferences:refs=>refs.filter(ref=>ref.system==='project'),authorize:async()=>{},now:()=>now,log(){}});
    return {fs,store,service,api,human,run,bridge,executor,clock:(elapsed:number)=>{now=1000000+elapsed;},item:async()=>(await service.item('board','task')).item};
}
it('persists the five-minute deadline and admits exactly once at 300000ms across competing/restarted bridges',async()=>{
    const f=await fixture(),first=await f.bridge(),second=await f.bridge();
    const original=await f.item();expect(original.launch?.startAt).toBe(original.createdAt+300000);
    await first.scan();f.clock(299999);await second.scan();expect(f.executor.start).not.toHaveBeenCalled();
    f.clock(300000);await Promise.all([first.scan(),second.scan()]);expect(f.executor.start).toHaveBeenCalledTimes(1);
    await first.quiesce();await second.quiesce();const recovered=await f.bridge();await recovered.scan();
    expect(f.executor.start).toHaveBeenCalledTimes(1);expect(Object.values((await f.service.workflow('board')).dispatches)).toHaveLength(1);
    expect((await f.item()).launch?.startAt).toBe(original.launch?.startAt);
    expect((await f.service.query('board',{view:'all'})).items.find(row=>row.id==='task')!.task).toMatchObject({phase:'running',sessionId:'original-session'});
});
it('serializes immediate run and timer admission without another primary Session',async()=>{
    const f=await fixture(),a=await f.bridge(),b=await f.bridge();f.clock(300000);
    await f.run({type:'request-run',itemId:'task'});await Promise.all([a.scan(),b.scan()]);
    expect(f.executor.start).toHaveBeenCalledTimes(1);expect(Object.values((await f.service.workflow('board')).dispatches)).toHaveLength(1);
});
it('arbitrates editing on the server, preserves deadlines and waits until save/cancel or lease expiry',async()=>{
    const f=await fixture(),b=await f.bridge(),original=await f.item();
    f.clock(299999);await f.run({type:'begin-edit',itemId:'task',editId:'edit',leaseMs:300000});
    await expect(f.run({type:'request-run',itemId:'task'})).rejects.toMatchObject({code:'EDIT_LEASE_ACTIVE'});
    await expect(f.run({type:'begin-edit',itemId:'task',editId:'other-client',leaseMs:300000},f.api('other'))).rejects.toMatchObject({code:'EDIT_LEASE_ACTIVE'});
    f.clock(300000);await b.scan();expect(f.executor.start).not.toHaveBeenCalled();
    await f.run({type:'save-edit',itemId:'task',editId:'edit',title:'Reviewed',responsibility:'Reviewed build',acceptance:'Reviewed evidence',planning:original.planning!});
    expect((await f.item()).createdAt).toBe(original.createdAt);expect((await f.item()).launch?.startAt).toBe(original.launch?.startAt);
    await b.scan();expect(f.executor.start).toHaveBeenCalledTimes(1);
    await expect(f.run({type:'begin-edit',itemId:'task',editId:'late',leaseMs:1000})).rejects.toMatchObject({code:'TASK_DEFINITION_FROZEN'});
    await expect(f.run({type:'edit-item',itemId:'task',title:'Late',responsibility:'Late',acceptance:'Late'})).rejects.toBeDefined();
});
it('rechecks a disconnected editor lease after restart without moving startAt',async()=>{
    const f=await fixture();await f.run({type:'begin-edit',itemId:'task',editId:'gone',leaseMs:300000});f.clock(300000);
    const b=await f.bridge();await b.scan();expect(f.executor.start).toHaveBeenCalledTimes(1);
});
it('does not let automatic triggers bypass a task pause and resumes the same waiting task',async()=>{
    const f=await fixture(),b=await f.bridge();await f.run({type:'request-control',itemId:'task',controlId:'pause',action:'pause'});
    await f.run({type:'control-receipt',itemId:'task',controlId:'pause',state:'paused'});f.clock(300000);await b.scan();expect(f.executor.start).not.toHaveBeenCalled();
    await f.run({type:'request-control',itemId:'task',controlId:'resume',action:'resume'});await f.run({type:'control-receipt',itemId:'task',controlId:'resume',state:'resumed'});
    await b.scan();expect(f.executor.start).toHaveBeenCalledTimes(1);
});
it('requires independent acceptance and never offers or permits run after completion',async()=>{
    const f=await fixture();await f.run({type:'request-run',itemId:'task'});const b=await f.bridge();await b.scan();
    const dispatch=Object.values((await f.service.workflow('board')).dispatches)[0];
    await f.run({type:'observe-execution',dispatchId:dispatch.id,fence:dispatch.fence,outcome:'succeeded'});
    expect((await f.item()).status).toBe('review');expect((await f.service.query('board',{view:'all',phase:'review'})).items.filter(row=>row.taskType==='execution')).toHaveLength(1);
    await f.run({type:'accept-execution',dispatchId:dispatch.id,accept:true});
    await expect(f.run({type:'request-run',itemId:'task'})).rejects.toMatchObject({code:'TASK_DEFINITION_FROZEN'});
    expect(projectKanbanTask(await f.item(),await f.service.workflow('board')).actions).not.toContain('run');
});
it('projects unresolved issues, concrete analysis errors and observation unknown without treating Session idle as completion',async()=>{
    const f=await fixture(),item=await f.item();
    expect(taskStartAt({...item,launch:undefined})).toBe(item.createdAt+300000);
    const phase=(patch:Partial<KanbanItem>)=>projectKanbanTask({...item,...patch},undefined,1000000).phase;
    expect(phase({analysis:{itemId:'task',state:'failed',code:'EFFECT_TIMEOUT'}})).toBe('error');
    expect(phase({analysis:{itemId:'task',state:'analyzing'}})).toBe('analyzing');
    expect(phase({analysis:{itemId:'task',state:'unknown'}})).toBe('unknown');
    expect(phase({issues:[{id:'q',attemptId:'a',type:'clarification'}]})).toBe('waiting-input');
    expect(phase({issues:[{id:'q',attemptId:'a',type:'clarification',resolvedBy:'resolved'}]})).toBe('waiting-start');
    expect(projectKanbanTask({...item,planning:{...item.planning!,dependencies:['cancelled']}},undefined,1000000,[{id:'cancelled',status:'cancelled'}])).toMatchObject({phase:'waiting-dependency',reason:'DEPENDENCY_CANCELLED:cancelled'});
});

it('projects the latest self-handled issue while prioritizing issues requiring a response',async()=>{
    const f=await fixture(),item=await f.item();
    const issues: NonNullable<KanbanItem['issues']>=[
        {id:'old',attemptId:'a',type:'error',handler:'self',summary:'Earlier unfinished work'},
        {id:'new',attemptId:'a',type:'error',handler:'self',summary:'Current implementation gap'},
    ];
    const project=()=>projectKanbanTask({...item,issues},undefined,1000000);
    expect(project()).toMatchObject({reason:'new',reasonDetail:'Current implementation gap'});
    issues.unshift({id:'question',attemptId:'a',type:'clarification',handler:'parent'});
    expect(project()).toMatchObject({reason:'question',phase:'waiting-input'});
    issues[0].resolvedBy='answer';
    expect(project()).toMatchObject({reason:'new',phase:'error'});
    expect(issues.map(issue=>issue.id)).toEqual(['question','old','new']);
});

it('persists legacy deadlines from the original creation time during the shared startup scan',async()=>{
    const f=await fixture(),before=await f.item();
    await f.store.update('board','legacy-test','legacy-test',state=>{delete state!.board.items.find(row=>row.id==='task')!.launch;return state!;});
    await f.service.scan();const restored=await f.item();
    expect(restored.createdAt).toBe(before.createdAt);expect(restored.launch?.startAt).toBe(before.createdAt+300000);
    expect((await f.service.events('board')).filter(e=>e.kind==='task-launch-initialized')).toHaveLength(1);
    await f.service.scan();expect((await f.service.events('board')).filter(e=>e.kind==='task-launch-initialized')).toHaveLength(1);
});
it('keeps manual tasks idle beyond the deadline and starts only after explicit run', async () => {
    const f = await fixture(), bridge = await f.bridge(); await f.run({type: 'set-launch-mode', itemId: 'task', mode: 'manual'});
    f.clock(900000); await bridge.scan(); expect(f.executor.start).not.toHaveBeenCalled();
    expect((await f.service.item('board', 'task')).task).toMatchObject({phase: 'waiting-start', reason: 'MANUAL_START_REQUIRED'});
    await f.run({type: 'request-run', itemId: 'task'}); await bridge.scan(); await bridge.scan();
    expect(f.executor.start).toHaveBeenCalledTimes(1);
    await expect(f.run({type: 'set-launch-mode', itemId: 'task', mode: 'automatic'})).rejects.toMatchObject({code: 'TASK_DEFINITION_FROZEN'});
});
it('creates a manual task already paused, without a gap for automatic admission', async () => {
    const f = await fixture();
    await f.run({type: 'create-item', item: {id: 'held', title: 'Deferred analysis', responsibility: 'Wait', acceptance: 'Explicit user resume'},planning:{kind:'task',parentId:'management-root',priority:2,dependencies:[],references:[]}, launch: {mode: 'manual', paused: true}});
    let item = await f.service.item('board', 'held'); expect(item.item.launch?.mode).toBe('manual'); expect(item.task?.phase).toBe('paused');
    await f.run({type: 'request-control', itemId: 'held', controlId: 'resume-held', action: 'resume'});
    await f.run({type: 'control-receipt', itemId: 'held', controlId: 'resume-held', state: 'resumed'});
    f.clock(900000); item = await f.service.item('board', 'held'); expect(item.task).toMatchObject({phase: 'waiting-start', reason: 'MANUAL_START_REQUIRED'});
    expect(f.executor.start).not.toHaveBeenCalled();
});

it('persists manual board admission across bridge restart and honors only explicit run requests', async () => {
    const f = await fixture();
    await expect(f.run({type:'set-board-control',mode:'manual'})).rejects.toMatchObject({code:'FORBIDDEN'});
    await f.run({type:'set-board-control',mode:'manual'}, f.human);
    f.clock(900000); const first=await f.bridge(); await first.scan(); expect(f.executor.start).not.toHaveBeenCalled();
    await first.quiesce(); const recovered=await f.bridge(); await recovered.scan(); expect(f.executor.start).not.toHaveBeenCalled();
    await f.run({type:'request-run',itemId:'task'}); await recovered.scan(); expect(f.executor.start).toHaveBeenCalledTimes(1);
});
it('commits a scheduling barrier, waits for original control receipts and resumes only board-owned pauses', async () => {
    const f=await fixture(), bridge=await f.bridge(); f.clock(300000); await bridge.scan();
    await f.run({type:'set-board-control',paused:true},f.human);
    expect((await f.service.catalog())[0].executionPhase).toBe('pausing');
    const control=(await f.item()).control!;
    await expect(f.run({type:'set-board-control',paused:false},f.human)).rejects.toMatchObject({code:'CONTROL_UNSETTLED'});
    await f.run({type:'control-receipt',itemId:'task',controlId:control.id,state:'paused'});
    expect((await f.service.catalog())[0].executionPhase).toBe('paused');
    await f.run({type:'set-board-control',paused:false},f.human);
    expect((await f.service.catalog())[0].executionPhase).toBe('resuming');
    const resumed=(await f.item()).control!;
    await f.run({type:'control-receipt',itemId:'task',controlId:resumed.id,state:'resumed'});
    expect((await f.service.catalog())[0].executionPhase).toBe('automatic');
    expect(f.executor.start).toHaveBeenCalledTimes(1);
});
it('preserves individual holds and prevents fresh work from starting while the board is paused', async () => {
    const f=await fixture();
    await f.run({type:'request-control',itemId:'task',controlId:'individual',action:'pause'});
    await f.run({type:'control-receipt',itemId:'task',controlId:'individual',state:'paused'});
    await f.run({type:'set-board-control',paused:true},f.human); f.clock(900000);
    const bridge=await f.bridge(); await bridge.scan(); expect(f.executor.start).not.toHaveBeenCalled();
    await f.run({type:'set-board-control',paused:false},f.human);
    expect((await f.item()).control).toMatchObject({id:'individual',action:'pause',state:'paused'});
    await bridge.scan(); expect(f.executor.start).not.toHaveBeenCalled();
});
it('reports unsupported execution controls as errors instead of claiming the execution paused', async () => {
    const f=await fixture(),bridge=await f.bridge();f.clock(300000);await bridge.scan();
    await f.run({type:'set-board-control',paused:true},f.human);
    const control=(await f.item()).control!;
    await f.run({type:'control-receipt',itemId:'task',controlId:control.id,state:'failed',code:'TASK_CONTROL_UNSUPPORTED'});
    expect((await f.service.catalog())[0].executionPhase).toBe('error');
});

it('explicitly reopens a cancelled unstarted task into manual backlog and preserves its cancellation audit', async () => {
    const f = await fixture();
    await f.run({type: 'create-item', item: {id: 'unstarted', title: 'Retry', responsibility: 'Inspect', acceptance: 'Evidence'},planning:{kind:'task',parentId:'management-root',priority:2,dependencies:[],references:[]}});
    await f.run({type: 'request-control', itemId: 'unstarted', controlId: 'cancel-before-start', action: 'cancel'});
    await f.run({type: 'control-receipt', itemId: 'unstarted', controlId: 'cancel-before-start', state: 'cancelled'});
    await expect(f.run({type: 'reopen-item', itemId: 'unstarted', reopenId: 'retry'}, f.service)).rejects.toMatchObject({code: 'FORBIDDEN'});
    const request = {operationId: 'recover-original', expectedRevision: (await f.human.read('board')).revision,
        command: {type: 'reopen-item' as const, itemId: 'unstarted', reopenId: 'retry'}};
    await f.human.execute('board', request); await f.human.execute('board', request);
    const result = await f.human.item('board', 'unstarted');
    expect(result.item).toMatchObject({id: 'unstarted', status: 'backlog', launch: {mode: 'manual', analysisEpoch: 'retry'}});
    expect(result.item.control).toBeUndefined(); expect(result.item.closedAt).toBeUndefined();
    expect(result.task).toMatchObject({phase: 'waiting-start'});
    const events = await f.human.events('board');
    expect(events.filter(event => event.kind === 'reopen-item')).toHaveLength(1);
    expect(events.some(event => event.kind === 'control-receipt' && event.itemId === 'unstarted')).toBe(true);
});
it('refuses reopening a cancelled task which already belongs to an execution plan', async () => {
    const f = await fixture();
    await f.run({type: 'request-control', itemId: 'task', controlId: 'cancel-planned', action: 'cancel'});
    await f.run({type: 'control-receipt', itemId: 'task', controlId: 'cancel-planned', state: 'cancelled'});
    await expect(f.run({type: 'reopen-item', itemId: 'task', reopenId: 'unsafe'}, f.human)).rejects.toThrow();
    expect((await f.item()).status).toBe('cancelled'); expect(f.executor.start).not.toHaveBeenCalled();
});

it('restarts cancelled planned work as a fresh linked task without reusing its sealed plan', async () => {
    const f = await fixture();
    await expect(f.run({type:'restart-item',itemId:'task',replacementId:'fresh'},f.human)).rejects.toMatchObject({code:'TASK_NOT_CANCELLED'});
    await f.run({type:'link-reference',itemId:'task',reference:{system:'project',id:'remote'}});
    await f.run({type:'link-reference',itemId:'task',reference:{system:'worktree',id:'old-tree'}});
    await f.run({type:'request-control',itemId:'task',controlId:'stop',action:'cancel'});
    await f.run({type:'control-receipt',itemId:'task',controlId:'stop',state:'cancelled'});
    await expect(f.run({type:'restart-item',itemId:'task',replacementId:'fresh'},f.service)).rejects.toMatchObject({code:'FORBIDDEN'});
    await f.run({type:'restart-item',itemId:'task',replacementId:'fresh'},f.human);
    const original = (await f.human.item('board','task')).item, next = (await f.human.item('board','fresh')).item;
    expect(original.status).toBe('cancelled');
    expect(original.externalRefs).toHaveLength(2);
    expect(next.externalRefs).toEqual([{system:'project',id:'remote'}]);
    expect(next).toMatchObject({id:'fresh',title:original.title,responsibility:original.responsibility,acceptance:original.acceptance,restartedFrom:'task',status:'backlog',launch:{mode:'manual'}});
    expect(next.owner).toBeUndefined(); expect(next.analysis).toBeUndefined(); expect(next.control).toBeUndefined(); expect(next.participants).toEqual([]);
    expect(Object.values((await f.human.workflow('board')).plans).every(plan=>!plan.itemIds.includes('fresh'))).toBe(true);
    await expect(f.run({type:'restart-item',itemId:'task',replacementId:'fresh'},f.human)).rejects.toMatchObject({code:'ITEM_EXISTS'});
});

it('allocates readable task IDs transactionally while numbering custom IDs independently', async () => {
    const f = await fixture();
    const request = {operationId:'auto-create',expectedRevision:(await f.human.read('board')).revision,
        command:{type:'create-item' as const,item:{title:'Auto task',responsibility:'Build',acceptance:'Verify'}}};
    const first = await f.human.execute('board',request), item = first.items.find(item=>item.title==='Auto task')!;
    expect(item.id).toBe('task-002'); expect(item.number).toBe(2);
    expect(await f.human.execute('board',request)).toEqual(first);
    await f.run({type:'create-item',item:{id:'meaningful-name',title:'Named task',responsibility:'Build',acceptance:'Verify'}},f.human);
    expect((await f.human.item('board','meaningful-name')).item.number).toBe(3);
    await expect(f.run({type:'create-item',item:{id:'meaningful-name',title:'Duplicate',responsibility:'Build',acceptance:'Verify'}},f.human)).rejects.toMatchObject({code:'ITEM_EXISTS'});
});

it.each([
    {},
    {maxInProgressPerAssignee: 1},
    {maxInProgressPerAgent: 1},
    {maxInProgress: 1},
] as const)('releases the execution slot while waiting for review: %j', async policy => {
    const f = await fixture(policy);
    await f.run({type: 'request-run', itemId: 'task'});
    const bridge = await f.bridge(); await bridge.scan();
    const dispatch = Object.values((await f.service.workflow('board')).dispatches)[0];
    await f.run({type: 'observe-execution', dispatchId: dispatch.id, fence: dispatch.fence, outcome: 'succeeded'});
    await f.run({type: 'publish-plan', plan: {schema: 'kanban.plan/1', rootItemId: 'management-root', id: 'next-plan', revision: 1, sealed: true,
        items: [{id: 'next', title: 'Next', responsibility: 'Build', acceptance: 'Verify', assignee: {kind: 'service', id: 'worker'}, dependsOn: []}]}});
    await f.run({type: 'request-run', itemId: 'next'}); await bridge.scan();
    expect(f.executor.start).toHaveBeenCalledTimes(2);
    expect((await f.item()).status).toBe('review');
});
it('runs eight tasks by default and admits the ninth when one enters review', async () => {
    const f = await fixture();
    const items = Array.from({length: 8}, (_, index) => ({
        id: 'next-'+index, title: 'Next', responsibility: 'Build', acceptance: 'Verify',
        assignee: {kind: 'service' as const, id: 'worker'}, dependsOn: [],
    }));
    await f.run({type: 'publish-plan', plan: {schema: 'kanban.plan/1', rootItemId: 'management-root',
        id: 'next-plan', revision: 1, sealed: true, items}});
    for (const id of ['task', ...items.map(item => item.id)]) await f.run({type: 'request-run', itemId: id});
    const bridge = await f.bridge(); await bridge.scan();
    expect(f.executor.start).toHaveBeenCalledTimes(8);
    const workflow = await f.service.workflow('board');
    expect(workflow.ready).toHaveLength(1);
    const dispatch = Object.values(workflow.dispatches)[0];
    await f.run({type: 'observe-execution', dispatchId: dispatch.id, fence: dispatch.fence, outcome: 'succeeded'});
    await bridge.scan();
    expect(f.executor.start).toHaveBeenCalledTimes(9);
    expect((await f.service.item('board',dispatch.itemId)).item.status).toBe('review');
});
it('projects task groups from child states and never offers an independent execution',()=>{
    const group={id:'group',status:'backlog',createdAt:1,launch:{startAt:10000,admittedAt:1},planning:{kind:'task',execution:'children',priority:2,dependencies:[],references:[]}} as KanbanItem;
    const child={id:'child',status:'backlog',createdAt:1,launch:{startAt:10000},planning:{kind:'subtask',parentId:'group',priority:2,dependencies:[],references:[]}} as KanbanItem;
    const project=(item:KanbanItem)=>projectKanbanTask(group,undefined,100,[group,item]);
    expect(project({...child,issues:[{id:'q',attemptId:'a',type:'clarification'}]})).toMatchObject({phase:'waiting-input',reason:'GROUP_INPUT_REQUIRED'});
    expect(project({...child,status:'review'})).toMatchObject({phase:'review',reason:'GROUP_CHILD_REVIEW'});
    expect(project({...child,status:'claimed'})).toMatchObject({phase:'running',reason:'GROUP_CHILD_RUNNING'});
    expect(project({...child,status:'completed'})).toMatchObject({phase:'waiting-dependency',reason:'GROUP_SETTLEMENT_PENDING'});
    expect(project({...child,status:'cancelled'})).toMatchObject({phase:'error',reason:'GROUP_CHILD_CANCELLED'});
    expect(project(child).actions).toEqual(['cancel','fix']);
    expect(project(child).sessionId).toBeUndefined();
});
it('returns current parent state and complete child totals with a child page',async()=>{
    const f=await fixture();await f.run({type:'create-item',item:{id:'group',title:'Group',responsibility:'Scope',acceptance:'All accepted'}});
    await f.run({type:'create-item',item:{id:'child',title:'Child',responsibility:'Work',acceptance:'Verified'},planning:{kind:'subtask',parentId:'group',priority:2,dependencies:[],references:[]}});
    await f.run({type:'report-analysis',itemId:'child',operationId:'planning',status:{itemId:'child',state:'clarification',reason:'Clarify'}});
    const waiting=await f.service.query('board',{view:'all',parentId:'group',limit:1});
    expect(waiting.progress).toMatchObject({total:1,waitingInput:1,completed:0});expect(waiting.parentTask?.phase).toBe('waiting-input');
    await f.run({type:'report-analysis',itemId:'child',operationId:'planning-error',status:{itemId:'child',state:'failed',code:'EIO'}});
    const failed=await f.service.query('board',{view:'all',parentId:'group',limit:1});
    expect(failed.progress?.errors).toBe(1);expect(failed.parentTask).toMatchObject({phase:'error',reason:'GROUP_CHILD_ERROR'});
});
it('keeps group attention outside the visible child page',async()=>{
    const f=await fixture();await f.run({type:'create-item',item:{id:'group',title:'Group',responsibility:'Scope',acceptance:'Accepted'}});
    for(const id of ['a-waiting','z-error'])await f.run({type:'create-item',item:{id,title:id,responsibility:'Work',acceptance:'Verify'},planning:{kind:'subtask',parentId:'group',priority:2,dependencies:[],references:[]}});
    await f.run({type:'report-analysis',itemId:'z-error',operationId:'failed',status:{itemId:'z-error',state:'failed',code:'EIO'}});
    const page=await f.service.query('board',{view:'all',parentId:'group',limit:1});
    expect(page.items[0].id).toBe('a-waiting');expect(page.progress?.errors).toBe(1);
    expect(page.attentionItems?.map(item=>item.id)).toEqual(['z-error']);
});
it('starts internal decision planning immediately while retaining the delay for development tasks',async()=>{
    const f=await fixture();
    await f.run({type:'create-item',item:{id:'planning-carrier',title:'Plan',responsibility:'Plan scope',acceptance:'Confirmed plan',purpose:'planning'}});
    await f.run({type:'create-item',item:{id:'development-task',title:'Build',responsibility:'Build code',acceptance:'Verified'},planning:{kind:'task',parentId:'management-root',priority:2,dependencies:[],references:[]}});
    const planning=(await f.service.item('board','planning-carrier')).item,development=(await f.service.item('board','development-task')).item;
    expect(planning.launch?.startAt).toBe(planning.createdAt);
    expect(development.launch!.startAt-development.createdAt).toBe(300000);
});
it('resumes a board containing unstarted items without a control record',async()=>{
    const f=await fixture();await f.run({type:'set-board-control',paused:true},f.human);
    expect((await f.item()).control).toBeUndefined();
    await f.run({type:'set-board-control',paused:false},f.human);
    expect((await f.service.read('board')).executionControl?.paused).toBe(false);
    expect((await f.item()).control).toBeUndefined();
});

it('archives a stopped failed task without completing dependents and blocks deletion of a live prerequisite',async()=>{
    const f=await fixture(),bridge=await f.bridge();f.clock(300000);await bridge.scan();
    const dispatch=Object.values((await f.service.workflow('board')).dispatches)[0];
    await expect(f.run({type:'delete-item',itemId:'management-root'},f.human)).rejects.toMatchObject({code:'TASK_CLEANUP_EXECUTION_UNSETTLED'});
    await f.run({type:'observe-execution',dispatchId:dispatch.id,fence:dispatch.fence,outcome:'failed',code:'BUILD_FAILED'});
    await f.run({type:'create-item',item:{id:'followup-manager',title:'Follow up manager',responsibility:'Coordinate',acceptance:'Done'}});
    await f.run({type:'create-item',item:{id:'followup',title:'Follow up',responsibility:'Integrate',acceptance:'Works'},planning:{kind:'task',parentId:'followup-manager',priority:2,dependencies:['task'],references:[]}});
    const failed=await f.service.item('board','task');expect(failed.task?.cleanupAllowed).toBe(true);
    const waiting=(await f.service.query('board',{view:'all'})).items.find(row=>row.id==='followup')!;
    expect(waiting.task).toMatchObject({phase:'waiting-dependency',reason:'DEPENDENCY_FAILED:task'});
    await expect(f.run({type:'delete-item',itemId:'management-root'},f.human)).rejects.toMatchObject({code:'TASK_HAS_DEPENDENTS'});
    await f.run({type:'archive-items',itemIds:['management-root'],reason:'Stopped failed work'},f.human);
    expect((await f.service.item('board','task')).item.status).toBe('cancelled');
    expect((await f.service.item('board','followup')).item.status).not.toBe('cancelled');
    expect((await f.service.query('board',{view:'all'})).items.find(row=>row.id==='followup')?.task).toMatchObject({phase:'waiting-dependency',reason:'DEPENDENCY_CANCELLED:task'});
});
it('reads a bounded latest event page without walking the complete board history',async()=>{
    const f=await fixture();for(let n=0;n<12;n++)await f.run({type:'message',itemId:'task',message:'Comment '+n,recipientSessionIds:[]});
    const latest=await f.service.events('board','latest',3);expect(latest).toHaveLength(3);
    expect(latest.map(row=>row.data.message)).toEqual(['Comment 9','Comment 10','Comment 11']);
    const older=await f.service.events('board',latest[0].sequence-4,3);expect(older.at(-1)?.sequence).toBe(latest[0].sequence-1);
});

it.each(['archive','delete'])('restricts child %s to atomic group cleanup and preserves unrelated tasks',async action=>{
 const f=await fixture();
 await f.run({type:'create-item',item:{id:'group',title:'Coordinate',responsibility:'Coordinate work',acceptance:'All children done'},planning:{kind:'feature',execution:'children',priority:2,dependencies:[],references:[]}});
 await f.run({type:'create-item',item:{id:'child',title:'Execute',responsibility:'Implement',acceptance:'Works'},planning:{kind:'task',parentId:'group',priority:2,dependencies:[],references:[]}});
 const command=action==='archive'?{type:'archive-items' as const,itemIds:['child'],reason:'manual'}:{type:'delete-item' as const,itemId:'child'};
 await expect(f.run(command,f.human)).rejects.toMatchObject({code:'SUBTASK_CLEANUP_VIA_GROUP'});
 await f.run(action==='archive'?{type:'archive-items',itemIds:['group'],reason:'manual'}:{type:'delete-item',itemId:'group'},f.human);
 for(const id of ['group','child']){
  const value=await f.service.item('board',id);expect(value.item.status).toBe('cancelled');
  if(action==='archive')expect(value.archive).toBeDefined();else expect(value.item.deletedAt).toBeTypeOf('number');
 }
 expect((await f.item()).deletedAt).toBeUndefined();
});
it('distinguishes stable coordination and execution references without changing underlying IDs',async()=>{
 const f=await fixture();await f.run({type:'create-item',item:{id:'coordinate',title:'Coordinate',responsibility:'Coordinate',acceptance:'Accepted'},planning:{kind:'feature',execution:'children',priority:2,dependencies:[],references:[]}});
 const task=await f.item(),group=(await f.service.item('board','coordinate')).item;
 expect(task.taskType).toBe('execution');expect(group.taskType).toBe('coordination');
 expect(await f.service.resolve(`KBT-1-${task.number}${task.subNumber?`#${task.subNumber}`:''}`)).toMatchObject({itemId:task.id,reference:`KBT-1-${task.number}${task.subNumber?`#${task.subNumber}`:''}`});
 expect(await f.service.resolve(`KBC-1-${group.number}`)).toMatchObject({itemId:group.id,reference:`KBC-1-${group.number}`});
 expect(await f.service.resolve(`KBC-1-${task.number}#${task.subNumber}`)).toMatchObject({itemId:task.id,reference:`KBT-1-${task.number}#${task.subNumber}`});
});

it('reuses decision numbers for linked coordination tasks and suffixes child tasks with #1, #2',async()=>{
 const f=await fixture();
 await f.service.create({id:'clean',title:'Clean',scope:{kind:'system'},members:[{kind:'human',id:'human',responsibility:'Manage',roles:['coordinator','worker']}]});
 const dec={id:'dec-1',kind:'decision' as const,title:'Decision',content:'Scope',rationale:'Goal',itemIds:[],externalRefs:[{system:'nestos-decision-run',id:'run-1'}],sources:[]};
 await f.service.execute('clean',{operationId:'dec',expectedRevision:1,command:{type:'append-record',record:dec}});
 const record=await f.service.record('clean','dec-1');
 expect(record.number).toBe(1);
 await f.service.execute('clean',{operationId:'coord',expectedRevision:2,command:{type:'create-item',item:{id:'coord-1',taskType:'coordination',title:'Coord',responsibility:'Manage',acceptance:'Done',externalRefs:[{system:'nestos-decision-run',id:'run-1'}]}}});
 const coord=(await f.service.item('clean','coord-1')).item;
 expect(coord.number).toBe(record.number);
 expect(await f.service.resolve(`KBC-2-${record.number}`)).toMatchObject({itemId:'coord-1',reference:`KBC-2-${record.number}`});
 await f.service.execute('clean',{operationId:'sub1',expectedRevision:3,command:{type:'create-item',item:{id:'sub-1',taskType:'execution',title:'Sub 1',responsibility:'Work',acceptance:'Done'},planning:{kind:'task',parentId:'coord-1',priority:2,dependencies:[],references:[]}}});
 await f.service.execute('clean',{operationId:'sub2',expectedRevision:4,command:{type:'create-item',item:{id:'sub-2',taskType:'execution',title:'Sub 2',responsibility:'Work',acceptance:'Done'},planning:{kind:'task',parentId:'coord-1',priority:2,dependencies:[],references:[]}}});
 const sub1=(await f.service.item('clean','sub-1')).item,sub2=(await f.service.item('clean','sub-2')).item;
 expect(sub1).toMatchObject({number:record.number,subNumber:1});
 expect(sub2).toMatchObject({number:record.number,subNumber:2});
 expect(await f.service.resolve(`KBT-2-${record.number}#1`)).toMatchObject({itemId:'sub-1',reference:`KBT-2-${record.number}#1`});
 expect(await f.service.resolve(`KBT-2-${record.number}#2`)).toMatchObject({itemId:'sub-2',reference:`KBT-2-${record.number}#2`});
});

it('turns a confirmed coordination plan into execution children without dispatching its parent',async()=>{
 const f=await fixture();await f.run({type:'configure-automation',settings:{enabled:true,autoAccept:false,planner:{system:'test',id:'planner',revision:'1'},executor:{system:'test',id:'executor',revision:'1'},coordinator:{kind:'service',id:'manager'},worker:{kind:'service',id:'worker'}}});
 await f.run({type:'create-item',item:{id:'coordinate',purpose:'planning',title:'Coordinate',responsibility:'Build one outcome',acceptance:'Verified'},planning:{kind:'coordination',priority:2,dependencies:[],references:[]}});
 const {KanbanAutomationJournal}=await import('../src/runtime/automation-journal'),{analyzeItem}=await import('../src/runtime/analysis');
 const journal=new KanbanAutomationJournal(f.fs);await journal.open();const board=await f.service.read('board'),item=board.items.find(row=>row.id==='coordinate')!;
 await analyzeItem({journal,active:()=>true,log(){},port:{prepare:async()=>({}),prepareExecution:async()=>{},submit:async()=>{},inspect:async()=>({state:'succeeded',output:{ready:true,dependencies:[],reason:'One independent implementation'}})}},board,item,{},f.service);
 const parent=(await f.service.item('board','coordinate')).item,children=await f.service.query('board',{view:'all',parentId:'coordinate'}),workflow=await f.service.workflow('board');
 expect(parent).toMatchObject({taskType:'coordination',planning:{execution:'children'}});expect(children.items).toHaveLength(1);expect(children.items[0].taskType).toBe('execution');
 expect(Object.values(workflow.plans).filter(plan=>plan.rootItemId===parent.id).flatMap(plan=>plan.itemIds)).toEqual([children.items[0].id]);
 expect(Object.values(workflow.dispatches).some(dispatch=>dispatch.itemId===parent.id)).toBe(false);
});

it('keeps accepted completion distinct from waived completion and never derives acceptance from Session state', () => {
    const base = {id: 'done', status: 'completed', createdAt: 1, planning: {kind: 'task', priority: 1, dependencies: [], references: []}} as KanbanItem;
    expect(projectKanbanTask(base)).toMatchObject({phase: 'completed'});
    expect(projectKanbanTask({...base, acceptanceResult: {dispatchId: 'd', outcome: 'passed', at: 1, actor: {kind: 'human', id: 'admin'}}})).toMatchObject({phase: 'completed', completion: 'accepted'});
    const waived = {...base, acceptanceResult: {dispatchId: 'd', outcome: 'waived' as const, at: 1, actor: {kind: 'human' as const, id: 'admin'}}};
    expect(projectKanbanTask(waived)).toMatchObject({phase: 'completed', completion: 'waived'});
    const group = {...base, id: 'group', planning: {...base.planning!, execution: 'children' as const}};
    expect(projectKanbanTask(group, undefined, 1, [{...waived, planning: {...waived.planning!, parentId: 'group'}}] as never)).toMatchObject({phase: 'completed', completion: 'waived'});
    expect(projectKanbanTask(group, undefined, 1, [{...waived, planning: {...waived.planning!, parentId: 'group'}}, {...base, id: 'passed', planning: {...base.planning!, parentId: 'group'}}] as never)).toMatchObject({phase: 'completed', completion: 'mixed'});
});

it.each(['failed', 'cancelled', 'unknown'] as const)('never projects a nonaccepted %s execution as completed', outcome => {
    const item = {id: 'task', status: 'claimed', createdAt: 1} as KanbanItem;
    const workflow = {dispatches: {d: {id: 'd', itemId: 'task', attempt: 1, outcome, code: 'ORIGINAL_FAILURE'}}} as never;
    expect(projectKanbanTask(item, workflow).phase).toBe(outcome === 'unknown' ? 'unknown' : 'error');
});

it('rejects contradictory explicit task responsibility at creation',async()=>{
 const f=await fixture();
 await expect(f.run({type:'create-item',item:{id:'conflict',title:'Conflict',responsibility:'Execute',acceptance:'Done',taskType:'execution'},planning:{kind:'task',execution:'children',priority:2,dependencies:[],references:[]}})).rejects.toMatchObject({code:'INVALID_TASK_TYPE'});
});
it('promotes a task to management responsibility when editing it into a task group',async()=>{
 const f=await fixture();await f.run({type:'create-item',item:{id:'editable',title:'Task',responsibility:'Execute',acceptance:'Done'}});
 await f.run({type:'begin-edit',itemId:'editable',editId:'edit',leaseMs:60000});
 await f.run({type:'save-edit',itemId:'editable',editId:'edit',title:'Group',responsibility:'Coordinate',acceptance:'Done',planning:{kind:'task',execution:'children',priority:2,dependencies:[],references:[]}});
 expect((await f.service.item('board','editable')).item.taskType).toBe('coordination');
});
