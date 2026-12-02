import {recordProgress} from './record-progress';
import {kanbanColumnStatus,kanbanTaskType} from './contracts';
import {attentionCounts,recordAttention} from './attention';
import {boardControlPhase} from './contracts/board-control';
import {projectKanbanTask} from './contracts/task-projection';
import {resolveReference} from './references';
import {suggestFromState, suggestionPage, validateSuggestionQuery} from './suggestions';
import {decisionCandidates,queryRecords,validateRecordQuery} from './project-records';
import { randomUUID } from './utils';
import type { KanbanBoard, KanbanItem, KanbanItemContext, KanbanRequest, KanbanService, KanbanItemQuery, KanbanBoardInput } from './contracts';
import { KanbanError, type KanbanModuleOptions, type KanbanReadView, type KanbanState } from './ports';
import { identity, requireValue } from './rules';
import {createBoardState} from './board';
import {normalizeActor, principal, principalKey, sameOwner} from './identity';
import {queryItems, overview, applyDeliveryPhase, compareKanbanItems} from './queries';
import {summary} from './planning';
import {viewFromState} from './storage-codec';
import { reduce, related, scheduledScanAt } from './reducer';

/** Optional host-owned service; no timer or model calls are started implicitly. */
export function createKanbanModule(options: KanbanModuleOptions): KanbanModuleHandle { return new KanbanModule(options); }
export interface KanbanModuleHandle extends KanbanService {quiesce(): Promise<void>; dispose(): Promise<void>}
class KanbanModule implements KanbanService {
    private stopping = false;
    private readonly pending = new Set<Promise<unknown>>();
    private readonly scanSchedule=new Map<string,{generation:string;dueAt:number}>();
    async quiesce(): Promise<void> {this.stopping = true; await Promise.allSettled([...this.pending]);}
    async dispose(): Promise<void> {await this.quiesce();}
    private readonly now;
    private readonly id;
    private readonly actor;
    constructor(private readonly options: KanbanModuleOptions) {
        this.now = options.now ?? Date.now; this.id = options.id ?? randomUUID;
        this.actor = normalizeActor(options.actor);
    }
    workflow = (boardId: string) => this.guard(this.id(), boardId, 'workflow', async () => structuredClone((await this.readView(boardId)).state.workflow ?? {plans:{},dispatches:{},ready:[],completedPlans:[]}));
    resolve = (reference: string) => this.guard(this.id(), undefined, 'resolve', () => resolveReference(reference, this.options.store, id => this.readView(id)));
    suggest = (boardId: string, query: import('./contracts').KanbanSuggestionQuery) => this.guard(this.id(), boardId, 'suggest', async () => {
        const snapshot = structuredClone(query), limit = validateSuggestionQuery(snapshot), view = await this.readView(boardId), state = view.state;
        const suggestions = () => suggestFromState(state, snapshot, [...view.items, ...(state.archiveIndex ?? [])], view.records);
        if (!this.options.suggestions) return suggestions();
        const rows = await this.options.suggestions(structuredClone(state.board), snapshot.kind, snapshot.search?.trim() ?? '', limit + 1);
        if (rows === undefined) return suggestions();
        const known = suggestions().items.filter(row => !rows.some(entry => entry.id === row.id));
        return suggestionPage(state.board.revision, [...rows, ...known], snapshot);
    });
    records=(boardId:string,query?:import('./contracts').KanbanRecordQuery)=>this.guard(this.id(),boardId,'records',
        ()=>this.readRecords(boardId,query));
    decisionRecords=(boardId:string,query:import('./contracts').KanbanDecisionRecordQuery)=>this.guard(this.id(),boardId,'decision.records',async()=>{
        const view=await this.readView(boardId),candidates=decisionCandidates(view.records,query);
        const items=recordAttention(view.state,view.items,candidates);
        return structuredClone({revision:view.state.board.revision,total:items.length,items});
    });
    archiveDecisionPage=(boardId:string,query:Parameters<NonNullable<KanbanService['archiveDecisionPage']>>[1])=>
        this.guard(this.id(),boardId,'decision.archive.index',()=>this.readDecisionIndex(boardId,{...query,archived:true}));
    private async readDecisionIndex(boardId:string,query:import('./decision-index').DecisionIndexQuery){
        identity(boardId);
        const indexed=await this.options.store.indexedDecisionPage?.(boardId,query);
        if(!indexed)return;
        await this.authorize(indexed.board,'read');
        const page=indexed.page;
        if(!page.items.some(item=>item.itemIds.length)){
            return {...page,items:page.items.map(item=>({...item,progress:recordProgress(item,[]),attentionTasks:[]}))};
        }
        const view=await this.readView(boardId);
        requireValue(view.generation===indexed.generation&&view.state.board.revision===page.revision,'CURSOR_STALE');
        return {...page,items:recordAttention(view.state,view.items,page.items)};
    }
    private async readRecords(boardId:string,query?:import('./contracts').KanbanRecordQuery) {
        if(query?.kind==='decision'&&this.options.store.indexedDecisionPage&&!query.includeArchived&&!query.includeDeleted&&!query.itemId
            &&!query.search&&!query.resource&&!query.resources?.length){
            const limit=validateRecordQuery(query);
            const indexed=await this.readDecisionIndex(boardId,{archived:false,ascending:false,limit,
                recurring:query.recurring,status:query.status,cursor:query.cursor});
            if(indexed)return indexed;
        }
        const view=await this.readView(boardId);
        const page=queryRecords(view.state,query,view.records);
        return structuredClone({...page,items:recordAttention(view.state,view.items,page.items)});
    }
    record = (boardId: string, recordId: string) => this.guard(this.id(), boardId, 'record', async () => {
        identity(boardId);identity(recordId);
        const point=this.options.store.pointRecord;
        if(point)return structuredClone(await point.call(this.options.store,boardId,recordId,board=>this.authorize(board,'read')));
        const record = (await this.readEntity(boardId, 'record', recordId)).value as import('./contracts').KanbanProjectRecord | undefined;
        requireValue(record, 'RECORD_NOT_FOUND'); return structuredClone(record);
    });
    currentPrincipal = async () => structuredClone(principal(this.actor));
    create = (input: KanbanBoardInput): Promise<KanbanBoard> => {
        const snapshot = structuredClone(input);
        return this.guard(this.id(), snapshot.id, 'create', async () => {
            const initial = createBoardState(snapshot, this.actor, this.now()), board = initial.board;
            await this.authorize(board, 'create');
            const state = await this.options.store.update(board.id, `create:${board.id}`, JSON.stringify({ snapshot, actor: this.actor }), previous => {
                requireValue(!previous, 'BOARD_EXISTS'); return initial;
            });
            return structuredClone(state.board);
        });
    };
    read = (boardId: string): Promise<KanbanBoard> => this.guard(this.id(), boardId, 'read',
        async () => structuredClone((await this.readState(boardId)).board));
    boardGeneration=(boardId:string)=>this.guard(this.id(),boardId,'board.generation',async()=>{
        const head=await this.readHead(boardId);
        return head.generation?head.generation+':'+head.board.revision:undefined;
    });
    boardHeader = (boardId:string) => this.guard(this.id(),boardId,'board.header',async()=>{
        const {items:_,...board}=(await this.readHead(boardId)).board;
        return structuredClone(board);
    });
    boardHeaders = () => this.guard(this.id(),undefined,'board.headers',async()=>{
        const ids=await this.options.store.ids();
        const boards=this.options.store.heads?await this.options.store.heads(ids)
            :(await Promise.all(ids.map(id=>this.options.store.view?.(id)??this.options.store.read(id)))).flatMap(value=>value?['state' in value?value.state.board:value.board]:[]);
        const visible=[];
        for(const board of boards){
            if(board.deletedAt!==undefined)continue;
            try{await this.authorize(board,'read');}
            catch(error){if(error instanceof KanbanError&&error.code==='FORBIDDEN')continue;throw error;}
            const {items:_,...header}=board;
            visible.push(structuredClone(header));
        }
        return visible;
    });
    itemSummaries=(boardId:string)=>this.guard(this.id(),boardId,'item.summaries',async()=>{
        const view=await this.readView(boardId);
        return structuredClone([...view.items,...view.state.archiveIndex??[]].sort(compareKanbanItems));
    });
    itemContext = (boardId:string,itemId:string) => this.guard(this.id(),boardId,'item.context',async()=>{
        identity(boardId);identity(itemId);
        const point=await this.options.store.pointItem?.(boardId,itemId,board=>this.authorize(board,'read'));
        if(point)return structuredClone(point.context);
        const {view:_,...context}=await this.readItemContext(boardId,itemId);
        return structuredClone(context);
    });
    catalog = (boardId?:string) => this.guard(this.id(), boardId, 'catalog', async () => {
        const boards: import('./contracts').KanbanBoardSummary[] = [];
        if(boardId!==undefined)identity(boardId);
        for (const id of boardId===undefined?await this.options.store.ids():[boardId]) {
            try {const view = await this.readView(id); if (view.state.board.deletedAt !== undefined) continue; const {deferredVerifications:_,...board}=view.state.board; boards.push({...board,attention:attentionCounts(view.state,view.items,view.records), executionPhase: boardControlPhase({...view.state.board, items: view.items}), items: view.items.filter(item => item.deletedAt === undefined).map(item => ({id:item.id,title:item.title,number:item.number,taskType:kanbanTaskType(item)}))});}
            catch (error) {if (!(error instanceof KanbanError) || error.code !== 'FORBIDDEN') throw error;}
        }
        return structuredClone(boards);
    });
    list = (): Promise<KanbanBoard[]> => this.guard(this.id(), undefined, 'list', async () => {
        const boards: KanbanBoard[] = [];
        for (const boardId of await this.options.store.ids()) {
            try { const board = (await this.readState(boardId)).board; if (board.deletedAt === undefined) boards.push(structuredClone(board)); }
            catch (error) { if (!(error instanceof KanbanError) || error.code !== 'FORBIDDEN') throw error; }
        }
        return boards;
    });
    executeReceipt=async(boardId:string,input:KanbanRequest):Promise<void>=>{
        const command=input.command,append=this.options.store.appendMessage;
        if(!this.options.scopedMessages||!append||command.type!=='message'||!Array.isArray(command.recipientSessionIds)||command.recipientSessionIds.length){
            await this.execute(boardId,input);
            return;
        }
        const request={...structuredClone(input),command:structuredClone(command)};
        const revision=await this.guard(request.operationId,boardId,'execute:message.receipt',async()=>{
            identity(boardId);identity(request.operationId);
            const operation=this.commandUpdate(boardId,request);
            const committed=await append.call(this.options.store,{boardId,request,fingerprint:operation.fingerprint,actor:this.actor,now:this.now(),
                prepare:async state=>{
                    await this.authorize(state.board,'read');
                    await operation.prepare(state);
                }});
            if(committed!==undefined)await this.publishNotifications(boardId,request.operationId);
            return committed;
        });
        if(revision===undefined)await this.execute(boardId,request);
    };
    execute = (boardId: string, input: KanbanRequest): Promise<KanbanBoard> => this.guard(input.operationId, boardId, `execute:${input.command.type}`, async () => {
        const request = structuredClone(input); identity(request.operationId);
        if(this.options.store.updatePrepared){
            identity(boardId);
            const operation=this.commandUpdate(boardId,request);
            const result=await this.options.store.updatePrepared(boardId,request.operationId,operation.fingerprint,async state=>{
                requireValue(state,'BOARD_NOT_FOUND');
                await this.authorize(state.board,'read');
                await operation.prepare(state);
            },operation.change);
            await this.publishNotifications(boardId,request.operationId);
            return structuredClone(result.board);
        }
        return structuredClone((await this.executeState(boardId,request,await this.readState(boardId))).board);
    });
    private async executeState(boardId:string,request:KanbanRequest,state:KanbanState):Promise<KanbanState>{
        const operation=this.commandUpdate(boardId,request);
        await operation.prepare(state);
        const result=await this.options.store.update(boardId,request.operationId,operation.fingerprint,current=>{
            requireValue(current&&current.board.revision===state.board.revision,'REVISION_CONFLICT');
            return operation.change(current);
        });
        await this.publishNotifications(boardId,request.operationId);
        return result;
    }
    private commandUpdate(boardId:string,request:KanbanRequest) {
        let restore:Awaited<ReturnType<typeof this.options.store.archived>>|undefined;
        return {fingerprint:JSON.stringify({actor:this.actor,request}),prepare:async(state:KanbanState)=>{
            await this.prepareCommand(state,request);
            if(request.command.type==='restore-item')restore=await this.options.store.archived(boardId,request.command.itemId);
        },change:(current:KanbanState|null)=>{
            requireValue(current&&current.board.revision===request.expectedRevision,'REVISION_CONFLICT');
            if(restore)current.restore=restore;
            return reduce(current,request.command,this.actor,request.operationId,this.now(),this.id(),false,this.options.restartReferences);
        }};
    }
    private async prepareCommand(state:KanbanState,request:KanbanRequest):Promise<void>{
        await this.authorize(state.board, request.command.type, request.command);
        requireValue(state.board.deletedAt === undefined, 'BOARD_DELETED');
        if (request.command.type === 'delete-board') await this.options.verifyDeletion?.(structuredClone(state.board));
        if (request.command.type === 'settle-record-recurrence') requireValue(this.options.verifyLifecycle,'RECURRENCE_SETTLEMENT_UNCONFIRMED');
        if(this.options.verifyLifecycle){
            const command=request.command;
            const itemDispatches=command.type==='delete-item'
                ?Object.values(state.workflow?.dispatches??{}).filter(row=>row.itemId===command.itemId):undefined;
            await this.options.verifyLifecycle(structuredClone(state.board),command,structuredClone(itemDispatches));
        }
        await this.verifyRelease(state.board, request.command);
        const verifyStage = request.command.type === 'observe-execution' && request.command.outcome === 'succeeded' ? 'observe'
            : request.command.type === 'accept-execution' && request.command.accept ? 'accept' : undefined;
        if (verifyStage && 'dispatchId' in request.command) {
            const dispatch = state.workflow?.dispatches[request.command.dispatchId]; requireValue(dispatch, 'DISPATCH_NOT_FOUND');
            const outputs = request.command.type === 'observe-execution' ? request.command.outputs : dispatch.outputs;
            if (outputs?.length) requireValue(await this.options.verifyOutputs?.({stage: verifyStage, board: structuredClone(state.board), itemId: dispatch.itemId,
                dispatchId: dispatch.id, outputs: structuredClone(outputs)}), 'OUTPUT_VERIFICATION_REQUIRED');
        }
    }
    events = (boardId: string, after: number | 'latest' = 0, limit = 100) => this.guard(this.id(), boardId, 'events', async () => {
        requireValue((after === 'latest' || typeof after === 'number' && Number.isSafeInteger(after) && after >= 0) && Number.isSafeInteger(limit) && limit > 0 && limit <= 500, 'INVALID_CURSOR');
        const {sequence}=await this.readHead(boardId);
        return this.options.store.events(boardId,after==='latest'?Math.max(0,sequence-limit):after,limit,sequence);
    });
    query = (boardId: string, query?: KanbanItemQuery) => this.guard(this.id(), boardId, 'query', async () => {
        const view = await this.readView(boardId);
        const delivery = await this.closedGroupDelivery(boardId, view.items);
        return structuredClone(queryItems(view.state, query, [...view.items, ...(view.state.archiveIndex ?? [])], this.now(), delivery));
    });
    overview = (boardId: string) => this.guard(this.id(), boardId, 'overview', async () => {
        const view=await this.readView(boardId),delivery=await this.closedGroupDelivery(boardId,view.items);
        const items=view.items.map(item=>{
            const task=delivery?.get(item.id);return task?{...item,status:kanbanColumnStatus({...item,task:{...task,actions:[]}})}:item;
        });
        return {...overview(view.state,this.now(),items),attention:attentionCounts(view.state,view.items,view.records)};
    });
    item = (boardId: string, itemId: string) => this.guard(this.id(), boardId, 'item', async () => {
        identity(boardId);identity(itemId);
        const point=await this.options.store.pointItem?.(boardId,itemId,board=>this.authorize(board,'read'),true);
        if(point?.workflow){
            const item=point.context.item;
            return {item:structuredClone(item),task:projectKanbanTask(item,point.workflow,this.now())};
        }
        const {view,item,archive}=await this.readItemContext(boardId,itemId),state=view.state;
        if(archive)return {item:structuredClone(item),task:projectKanbanTask(item,state.workflow,this.now(),state.archiveIndex),archive};
        const delivery=await this.closedGroupDelivery(boardId,[summary(item)]);
        const task=projectKanbanTask(item,state.workflow,this.now(),[...view.items,...state.archiveIndex??[]]);
        return {item:structuredClone(item),task:applyDeliveryPhase(task,delivery?.get(item.id))};
    });
    private async readItemContext(boardId:string,itemId:string):Promise<KanbanItemContext & {view:KanbanReadView}> {
        identity(itemId);
        const {view,value}=await this.readEntity(boardId,'item',itemId),{items:_,...board}=view.state.board;
        if(value)return {view,board,item:value as KanbanItem};
        const archived=view.state.archiveIndex?.find(item=>item.id===itemId);
        requireValue(archived,'ITEM_NOT_FOUND');
        const record=await this.options.store.archived(boardId,itemId);
        requireValue(record,'REVISION_CONFLICT');
        return {view,board,item:record.item,archive:{archivedAt:record.archivedAt,reason:record.reason}};
    }
    private closedGroupDelivery(boardId:string,items:readonly import('./contracts').KanbanItemSummary[]) {
        const closed=items.filter(item=>item.status==='completed'&&item.planning.execution==='children'&&item.deletedAt===undefined&&item.archivedAt===undefined);
        return closed.length?this.options.projectClosedGroups?.(boardId,closed):undefined;
    }
    related = (sessionId: string): Promise<KanbanBoard[]> => this.guard(this.id(), undefined, 'related', async () => {
        identity(sessionId); const result: KanbanBoard[] = [];
        for (const board of await this.list()) {
            const state = await this.readState(board.id);
            if (related(board).includes(sessionId) || state.records?.some(record => record.sources.some(source => source.sessionId === sessionId)) || state.archiveIndex?.some(i => i.sessionIds.includes(sessionId))) result.push(board);
        }
        return result;
    });
    scan = (): Promise<void> => this.guard(this.id(), undefined, 'scan', async () => {
        const errors: unknown[] = [];
        for (const id of await this.options.store.ids()) {
            try {
                await this.scanBoard(id);
            }
            catch (error) {
                if (!(error instanceof KanbanError) || !['REVISION_CONFLICT','FORBIDDEN'].includes(error.code)) errors.push(error);
            }
        }
        if (errors.length) throw new AggregateError(errors, 'KANBAN_SCAN_FAILED');
    });
    private async scanBoard(boardId:string):Promise<void>{
        const head=this.options.store.head?await this.readHead(boardId):undefined;
        const view=!head&&this.options.store.view?await this.readView(boardId):undefined;
        const operationId=this.id(),generation=head?.generation??view?.generation,cached=this.scanSchedule.get(boardId);
        if((head?.board??view?.state.board)?.deletedAt!==undefined){
            this.scanSchedule.delete(boardId);
            await this.publishNotifications(boardId,operationId);
            return;
        }
        if(generation&&cached?.generation===generation&&this.now()<cached.dueAt){
            await this.publishNotifications(boardId,operationId);
            return;
        }
        const state=await this.readState(boardId);
        if(state.board.deletedAt!==undefined){await this.publishNotifications(boardId,operationId);return;}
        const request:KanbanRequest={operationId,expectedRevision:state.board.revision,command:{type:'scan'}};
        const result=await this.guard(operationId,boardId,'execute:scan',()=>this.executeState(boardId,request,state));
        if(generation)this.scanSchedule.set(boardId,{generation,dueAt:scheduledScanAt(result)});
    }

    private async verifyRelease(board: KanbanBoard, command: KanbanRequest['command']): Promise<void> {
        if (command.type !== 'release-item') return;
        const item = board.items.find(i => i.id === command.itemId); requireValue(item?.owner && item.owner.token === command.token, 'OWNER_MISMATCH');
        const own = sameOwner(item.owner, this.actor), actor = principal(this.actor);
        const coordinator = board.members?.some(m => principalKey(m) === principalKey(actor) && m.roles?.includes('coordinator'));
        requireValue(own || coordinator, 'OWNER_MISMATCH');
        if (!(own && actor.kind === 'human')) requireValue(await this.options.verifyRelease?.({actor: this.actor, board: structuredClone(board), item: structuredClone(item)}), 'EXECUTION_NOT_SETTLED');
    }
    private async publishNotifications(boardId: string, operationId: string): Promise<void> {
        if (!this.options.onCommitted) return;
        const started = this.now();
        try {await this.options.onCommitted(boardId, this, this.now()); this.log(operationId, boardId, 'notify', started, 'success');}
        catch (error) {this.log(operationId, boardId, 'notify', started, 'failure', safeCode(error, 'NOTIFICATION_PROJECTION_FAILED'));}
    }
    private async readHead(boardId:string):Promise<{board:KanbanBoard;sequence:number;generation?:string}> {
        identity(boardId);
        if(!this.options.store.head)return (await this.readView(boardId)).state;
        const head=await this.options.store.head(boardId);
        requireValue(head,'BOARD_NOT_FOUND');
        await this.authorize(head.board,'read');
        return head;
    }
    private async readView(boardId: string) {
        identity(boardId);
        if (!this.options.store.view) return viewFromState(await this.readState(boardId));
        const view = await this.options.store.view(boardId); requireValue(view, 'BOARD_NOT_FOUND');
        await this.authorize(view.state.board, 'read'); return view;
    }
    private async readEntity(boardId: string, kind: 'item' | 'record', id: string): Promise<import('./ports').KanbanStoredEntity> {
        identity(boardId);
        if (!this.options.store.entity) {
            const state = await this.readState(boardId);
            return {view: viewFromState(state), value: (kind === 'item' ? state.board.items : state.records ?? []).find(value => value.id === id)};
        }
        const selected = await this.options.store.entity(boardId, kind, id); requireValue(selected, 'BOARD_NOT_FOUND');
        await this.authorize(selected.view.state.board, 'read'); return selected;
    }
    private async readState(boardId: string): Promise<KanbanState> {
        identity(boardId); const state = await this.options.store.read(boardId); requireValue(state, 'BOARD_NOT_FOUND');
        await this.authorize(state.board, 'read'); return state;
    }
    private authorize(board: KanbanBoard, action: Parameters<KanbanModuleOptions['authorize']>[0]['action'], command?: KanbanRequest['command']) {
        const authorizationBoard=action==='read'&&board.items.length?{...board,items:[]}:board;
        return this.options.authorize({actor:structuredClone(this.actor),board:structuredClone(authorizationBoard),action,command:structuredClone(command)});
    }
    private async guard<T>(operationId: string, boardId: string | undefined, stage: string, run: () => Promise<T>): Promise<T> {
        const start = this.now();
        if (this.stopping) {this.log(operationId,boardId,stage,start,'failure','SERVICE_STOPPING'); throw new KanbanError('SERVICE_STOPPING');}
        const operation = Promise.resolve().then(run); this.pending.add(operation);
        try { const result = await operation; this.log(operationId, boardId, stage, start, 'success'); return result; }
        catch (error) {
            this.log(operationId, boardId, stage, start, 'failure', safeCode(error, 'PORT_FAILURE')); throw error;
        } finally {this.pending.delete(operation);}
    }
    private log(operationId: string, boardId: string | undefined, stage: string, start: number, result: 'success' | 'failure', code?: string): void {
        try { this.options.log({ operationId, boardId, stage, result, code, durationMs: this.now() - start }); }
        catch { /* Diagnostics cannot undo a commit. */ }
    }
}

function safeCode(error: unknown, fallback: string): string {
    const code = (error as {code?: unknown})?.code;
    return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : fallback;
}
