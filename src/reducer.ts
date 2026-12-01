import {manualChildKey,validateManualChecklist} from './recurrence-validation';
import {requireCoordinator} from './workflow-plans';
import {sha256HexSync} from './utils';
import {kanbanTaskType} from './contracts/task-type';
import {isGeneratedChecklistId,isKanbanRecurringRunBoard,isKanbanHumanChecklistTask} from './contracts/contracts';
import {updateDeferredVerification} from './deferred-verification';
import {configureBoardSettings} from './board-settings';
import {prepareItemCleanup} from './item-cleanup';
import {insertRepairDependency} from './repair-dependency';
import {applyDependencyRestart} from './dependency-restart';
import {restartItemInput} from './task-restart';
import {stopBoard, protectStoppedBoard} from './board-stop';
import {setBoardControl} from './board-control';
import {taskCommand, applyTaskCommand, assertDefinitionEditable, initializeTaskLaunch} from './task-commands';
import {TASK_START_DELAY_MS} from './contracts/task-projection';
import {applyDiscovery} from './scan-commit';
import {configureAutomation} from './automation';
import {applyWorkflow, isWorkflowCommand, refreshReady, protectWorkflowItem} from './workflow';
import {allocateTaskId,numberEntities} from './numbering';
import {isRecordCommand, applyRecord} from './project-records';
import {reviewAmendment} from './amendments';
import {eligible,principal} from './identity';
import type { KanbanActor, KanbanBoard, KanbanCommand, KanbanEvent, KanbanItem } from './contracts';
import type { KanbanState } from './ports';
import { identity, participant, requireValue, text } from './rules';
import { transition } from './transitions';
import {planningCommand, applyPlanningCommand, attachReference} from './planning-commands';
import {plan, setStage, validatePlan, terminal} from './planning';
import {executable,workType} from './configuration';
import {validateCandidates} from './identity';
import {archiveDueAt,archiveExpired} from './archives';
import {settleManualTask} from './manual-task-settlement';

export function reduce(state: KanbanState, command: KanbanCommand, actor: KanbanActor,
    operationId: string, now: number, token: string, workflowInternal = false, restartReferences?: import('./ports').KanbanModuleOptions['restartReferences']): KanbanState {
    requireValue(state.board.deletedAt === undefined, 'BOARD_DELETED');
    numberEntities(state);
    protectStoppedBoard(state,command);
    const targetId='itemId' in command?command.itemId:undefined;
    if(targetId)requireValue(state.board.items.find(i=>i.id===targetId)?.deletedAt===undefined,'ITEM_DELETED');
    const cleanupIds=command.type==='delete-item'?prepareItemCleanup(state,[command.itemId],actor,now,true):undefined;
    if(command.type==='archive-items')command={...command,itemIds:prepareItemCleanup(state,command.itemIds,actor,now)};
    for(const itemId of cleanupIds??[])if(!workflowInternal)protectWorkflowItem(state,{type:'delete-item',itemId});
    if (!workflowInternal) protectWorkflowItem(state, command);
    const board = state.board;
    if (command.type === 'delete-board') return deleteBoard(state, actor, operationId, now);
    if (command.type === 'scan') { scan(state, actor, operationId, now); refreshReady(state); return state; }
    let recordEvent = command.type !== 'renew';
    let manualIds:string[]|undefined;
    if (command.type === 'request-board-stop' || command.type === 'observe-board-stop') stopBoard(state,command,actor,now);
    else if (command.type === 'set-board-control') setBoardControl(state, command, actor, now, token);
    else if (command.type === 'delete-item') {
        requireValue(principal(actor).kind === 'human', 'FORBIDDEN');
        for(const id of cleanupIds??[command.itemId]){
            const item=itemFor(board,id);requireValue(!item.restartPending,'DEPENDENCY_RESTART_PENDING');requireValue(terminal(item),'ITEM_DELETE_REQUIRES_CLOSED');
            delete item.owner;delete item.transfer;item.deletedAt=now;item.updatedAt=now;item.revision++;
        }
    }
    else if(command.type==='insert-repair-dependency')insertRepairDependency(state,command,actor,now,inner=>{reduce(state,inner,actor,operationId,now,token,true,restartReferences);});
    else if(command.type==='prepare-task-restart'||command.type==='commit-task-restart')applyDependencyRestart(state,command,actor,now);
    else if (command.type === 'restart-item') {
        createItem(state, restartItemInput(state, command, actor, restartReferences), actor, now, token);
        state.board.items.find(item => item.id === command.replacementId)!.restartedFrom = command.itemId;
    }
    else if (taskCommand(command)) applyTaskCommand(state, command, actor, now);
    else if (isWorkflowCommand(command)) recordEvent = applyWorkflow(state, command, actor, now, (inner, owner = actor) => {reduce(state,inner,owner,operationId,now,token,true,restartReferences);});
    else if (command.type === 'apply-discovery') applyDiscovery(state, command.batch, actor, now);
    else if (isRecordCommand(command)) applyRecord(state, command, actor, now);
    else if (command.type === 'review-amendment') {if(command.accept)assertDefinitionEditable(itemFor(board,command.itemId),now);reviewAmendment(board, command, actor, now);}
    else if (planningCommand(command)) applyPlanningCommand(state, command, now, actor, workflowInternal);
    else if (command.type === 'create-item') createItem(state, command, actor, now, token);
    else if(command.type==='create-manual-children')manualIds=createManualChildren(state,command,actor,now,token);
    else if(command.type==='settle-manual-task')settleManualTask(state,itemFor(board,command.itemId),command,actor,now);
    else if(command.type==='defer-verification'||command.type==='record-verification-result')updateDeferredVerification(board,command,actor,now);
    else if(command.type==='configure-board-settings')configureBoardSettings(board,command,actor);
    else if (command.type === 'configure-automation') configureAutomation(board, command.settings, actor);
    else if (command.type === 'register-session') {
        const item = command.itemId ? itemFor(board, command.itemId) : undefined;
        if(command.role==='discussion'){
            requireValue(item&&isKanbanHumanChecklistTask(board,item),'HUMAN_CHECKLIST_REQUIRED');
            requireValue(principal(actor).kind==='human','FORBIDDEN'); eligible(board,item,actor);
            requireValue(!terminal(item),'ITEM_COMPLETED');
            requireValue(!item.participants.some(p=>p.roles.includes('discussion')&&p.sessionId!==command.sessionId),'TASK_DISCUSSION_ALREADY_LINKED');
        }
        const list = item ? item.participants : board.participants;
        participant(list, command.sessionId, command.agentId, command.role, command.subscribed, now);
        if (item) item.revision++;
    } else if (command.type === 'message') {
        validateMessage(board,command);
    } else transition(state, itemFor(board, command.itemId), command, actor, now, token);
    numberEntities(state); refreshReady(state);
    board.revision++;
    if (recordEvent) append(state, actor, operationId, now, command.type, command.type === 'restart-item' ? command.replacementId : 'itemId' in command ? command.itemId : command.type === 'create-item' ? command.item.id ?? state.board.items.at(-1)?.id : 'dispatchId' in command ? state.workflow?.dispatches[command.dispatchId]?.itemId : undefined,
        {...eventData(command,state),...(manualIds?{itemIds:manualIds}:{}),...(cleanupIds?{itemIds:cleanupIds,reason:'manual-cleanup'}:{})},
        command.type === 'message' ? command.recipientSessionIds : undefined);
    if(recordEvent&&command.type==='save-record-edit')appendRequirementChangeNotes(state,command,actor,operationId,now);
    scan(state, actor, operationId, now);
    return state;
}
function appendRequirementChangeNotes(state:KanbanState,command:Extract<KanbanCommand,{type:'save-record-edit'}>,actor:KanbanActor,operationId:string,now:number):void {
    const note=command.changeNote,recordRevision=command.recordRevision+1;
    for(const item of command.items)
        append(state,actor,operationId,now,'message',item.id,{message:note?.summary??'',recordId:command.recordId,requirementChange:{revision:recordRevision,...(note?.source?{source:note.source}:{})}},[]);
}
function createItem(state: KanbanState, command: Extract<KanbanCommand, { type: 'create-item' }>, actor: KanbanActor, now: number, token: string, checklist = false): void {
    const {id: requestedId, title, responsibility, acceptance, eligibleAgentIds, eligiblePrincipals, externalRefs,purpose,taskType} = command.item;
    const id = requestedId ?? allocateTaskId(state);
    requireValue(checklist||!isKanbanRecurringRunBoard(state.board)||!isGeneratedChecklistId(id),'RESERVED_TASK_ID');
    const input = {id, title, responsibility, acceptance, eligibleAgentIds, eligiblePrincipals, externalRefs,purpose:purpose??(!command.planning?.parentId&&taskType!=='execution'?'planning' as const:undefined),taskType:taskType??(command.planning?.parentId?'execution' as const:'coordination' as const)}, board = state.board;
    requireValue(taskType===undefined||['coordination','execution'].includes(taskType),'INVALID_TASK_TYPE');
    requireValue(purpose===undefined||purpose==='planning','INVALID_ITEM_PURPOSE');
    requireValue(input.taskType!=='execution'||purpose!=='planning'&&command.planning?.execution!=='children','INVALID_TASK_TYPE');
    identity(input.id); text(input.title); text(input.responsibility); text(input.acceptance);
    requireValue(!board.items.some(i => i.id === input.id) && !state.archiveIndex?.some(i => i.id === input.id), 'ITEM_EXISTS');
    const item: KanbanItem = { ...input, origin: {kind: 'direct', principal: principal(actor)}, status: 'backlog', revision: 1, createdAt: now, readyAt: now, updatedAt: now, workUnits: 0, participants: [] };
    item.launch = {startAt: now + (input.purpose==='planning'?0:TASK_START_DELAY_MS)};
    requireValue(command.launch?.mode === undefined || ['automatic', 'manual'].includes(command.launch.mode), 'INVALID_LAUNCH_MODE');
    requireValue(command.launch?.paused === undefined || typeof command.launch.paused === 'boolean', 'INVALID_TASK_PAUSE');
    if (command.launch?.mode) item.launch!.mode = command.launch.mode;
    if (command.launch?.paused) item.control = {id: 'initial-' + token, action: 'pause', state: 'paused'};
    item.planning = command.planning ?? {...plan(item), kind: board.defaultWorkType ?? 'task'};
    item.planning={...item.planning,execution:input.taskType==='coordination'?'children':'direct'};
    const references = item.externalRefs ?? []; item.externalRefs = [];
    for (const reference of references) attachReference(item, reference);
    validateCandidates(board, item, executable(board, item)); validatePlan(state, item, item.planning);
    if (actor.sessionId) participant(item.participants, actor.sessionId, actor.agentId, 'creator', true, now); board.items.push(item);
    if (command.stage === 'open') setStage(state, item, 'open', now);
}
function createManualChildren(state:KanbanState,command:Extract<KanbanCommand,{type:'create-manual-children'}>,actor:KanbanActor,now:number,token:string):string[] {
    requireCoordinator(state,actor);
    requireValue(principal(actor).kind==='human','FORBIDDEN');
    validateManualChecklist(command.children);
    const parent=itemFor(state.board,command.itemId);
    const kind=workType(state.board,command.workType);
    requireValue(parent.planning?.execution==='children'&&kind.executable&&!terminal(parent),'PARENT_UNAVAILABLE');
    const siblings=[...state.board.items,...state.archiveIndex??[]].filter(row=>row.planning?.parentId===parent.id&&!row.deletedAt&&row.status!=='cancelled');
    const ids:string[]=[];
    for(const child of command.children){
        const key=manualChildKey(child.title),existing=siblings.find(row=>manualChildKey(row.title)===key);
        if(existing){
            const detail=state.board.items.find(row=>row.id===existing.id);
            requireValue(detail?.acceptance.trim()===child.acceptance.trim(),'MANUAL_CHECKLIST_EXISTING_CONFLICT');
            continue;
        }
        const id='manual-'+sha256HexSync(JSON.stringify([parent.id,token,key])).slice(0,40);
        createItem(state,{type:'create-item',item:{id,title:child.title.trim(),responsibility:child.title.trim(),acceptance:child.acceptance.trim(),externalRefs:command.externalRefs},
            launch:{mode:'manual'},planning:{kind:kind.id,parentId:parent.id,priority:parent.planning.priority,dependencies:[],references:[]}},actor,now,token,true);
        ids.push(id);
    }
    return ids;
}
function itemFor(board: KanbanBoard, id: string): KanbanItem {
    const item = board.items.find(value => value.id === id); requireValue(item, 'ITEM_NOT_FOUND'); return item;
}
export function related(board: KanbanBoard): string[] {
    return [...new Set([...board.participants, ...board.items.flatMap(i => i.participants)].map(p => p.sessionId))];
}
type MessageCommand=Extract<KanbanCommand,{type:'message'}>;

function validateMessage(board:KanbanBoard,command:MessageCommand):void {
    text(command.message);
    command.recipientSessionIds.forEach(identity);
    if(command.itemId)itemFor(board,command.itemId);
    if(command.recipientSessionIds.length){
        const recipients=new Set(related(board));
        requireValue(command.recipientSessionIds.every(id=>recipients.has(id)),'UNKNOWN_RECIPIENT');
    }
}

export function scopedMessage(state:KanbanState,command:MessageCommand,actor:KanbanActor,operationId:string,now:number):KanbanEvent {
    requireValue(state.board.deletedAt===undefined,'BOARD_DELETED');
    const target=state.board.items[0];
    requireValue(target?.deletedAt===undefined,'ITEM_DELETED');
    validateMessage(state.board,command);
    return append(state,actor,operationId,now,'message',command.itemId,{message:command.message},command.recipientSessionIds);
}

function append(state: KanbanState, actor: KanbanActor, operationId: string, at: number, kind: string,
    itemId?: string, data: KanbanEvent['data'] = {}, recipients?: string[]): KanbanEvent {
    const archived = state.archiveWrites?.flatMap(write => write.value?.item.participants ?? []) ?? [];
    const members = [...archived, ...state.board.participants, ...state.board.items.filter(i => i.id === itemId).flatMap(i => i.participants)];
    const item=state.board.items.find(row=>row.id===itemId)??state.archiveIndex?.find(row=>row.id===itemId);
    const event:KanbanEvent={...(item?{taskType:kanbanTaskType(item)}:{}), sequence: ++state.sequence, boardId: state.board.id, itemId, operationId, at, kind, actor,
        recipients:[...new Set(recipients??members.filter(p=>p.subscribed).map(p=>p.sessionId))],data};
    state.events.push(event);
    return event;
}
function scan(state: KanbanState, actor: KanbanActor, operationId: string, now: number): void {
    const prior=new Set(state.escalations);
    for (const item of state.board.items) {
        if(initializeTaskLaunch(state,item)) {state.board.revision++;append(state,actor,operationId,now,'task-launch-initialized',item.id,{code:'LEGACY_LAUNCH_INITIALIZED'});}
        if (terminal(item)) continue;
        for (const reason of escalationReasons(state.board, item, now)) {
            const key=escalationKey(item,reason);
            if(prior.has(key))continue;
            prior.add(key);state.escalations.push(key);state.board.revision++;
            append(state, actor, operationId, now, 'escalated', item.id, { reason }, state.board.policy.escalationSessionIds);
        }
        if (item.transfer && item.transfer.expiresAt <= now) { delete item.transfer; item.revision++; item.updatedAt = now; state.board.revision++; }
    }
    const archived = archiveExpired(state, now);
    if (archived.length) {state.board.revision++; append(state, actor, operationId, now, 'items.archived', undefined, {reason: 'retention-policy'});}
}
type Escalation=[reason:string,dueAt:number];

function escalationKey(item:KanbanItem,reason:string):string {
    const epoch=reason==='transfer-timeout'?item.transfer?.id:reason==='backlog-review'?item.updatedAt:item.owner?.token??item.readyAt;
    return JSON.stringify([item.id,epoch,reason]);
}

export function escalationReasons(board:KanbanBoard,item:KanbanItem,now:number):string[] {
    return escalationTimes(board,item).filter(([,dueAt])=>dueAt<=now).map(([reason])=>reason);
}

export function scheduledScanAt(state:KanbanState):number {
    let dueAt=Infinity;
    const prior=new Set(state.escalations),age=state.board.policy.archiveAfterMs;
    for(const item of state.board.items){
        if(!item.launch)return 0;
        if(age!==undefined)dueAt=Math.min(dueAt,archiveDueAt(item,age));
        if(terminal(item))continue;
        if(item.transfer)dueAt=Math.min(dueAt,item.transfer.expiresAt);
        for(const [reason,at] of escalationTimes(state.board,item))
            if(!prior.has(escalationKey(item,reason)))dueAt=Math.min(dueAt,at);
    }
    return dueAt;
}

function escalationTimes(board:KanbanBoard,item:KanbanItem):Escalation[] {
    const p=board.policy,result:Escalation[]=[];
    if(item.status==='backlog'&&p.backlogReviewMs)result.push(['backlog-review',item.updatedAt+p.backlogReviewMs]);
    if(item.planning?.dueAt!==undefined)result.push(['due-date',item.planning.dueAt]);
    if(item.blocked)result.push(['blocked-age',item.blocked.at+p.progressTimeoutMs]);
    if(!item.blocked&&item.status==='open')result.push(['unclaimed',item.readyAt+p.claimTimeoutMs]);
    if(item.status==='review')result.push(['review-timeout',item.updatedAt+p.progressTimeoutMs]);
    if(item.transfer)result.push(['transfer-timeout',item.transfer.expiresAt]);
    if(item.status==='claimed'&&item.owner)result.push(...claimEscalations(item,item.owner,p));
    return result;
}

function claimEscalations(item:KanbanItem,owner:NonNullable<KanbanItem['owner']>,policy:KanbanBoard['policy']):Escalation[] {
    const result:Escalation[]=[
        ['lease-expired',owner.leaseUntil],
        ['no-progress',(item.progressAt??owner.claimedAt)+policy.progressTimeoutMs],
        ['execution-timeout',owner.claimedAt+Math.min(item.estimate?.durationMs??policy.maxDurationMs,policy.maxDurationMs)],
    ];
    if((item.estimate?.complexity??0)>=policy.maxComplexity)result.push(['complexity-threshold',0]);
    if(Math.max(item.workUnits,item.estimate?.workUnits??0)>=policy.maxWorkUnits)result.push(['work-threshold',0]);
    if((item.estimate?.durationMs??0)>=policy.maxDurationMs)result.push(['duration-threshold',0]);
    return result;
}

function eventData(command: KanbanCommand, state: KanbanState): KanbanEvent['data'] {
    if (command.type === 'request-board-stop' || command.type === 'observe-board-stop') return {code:state.board.lifecycle?.code,reason:state.board.lifecycle?.intent,itemIds:state.board.items.filter(item=>item.control?.action==='cancel').map(item=>item.id)};
    else if (command.type === 'set-board-control') return {code: 'BOARD_' + (state.board.executionControl?.paused ? 'PAUSE_REQUESTED' : state.board.executionControl?.mode?.toUpperCase())};
    if(command.type==='defer-verification')return {verificationId:command.verification.id,reason:'verification-deferred'};
    if(command.type==='record-verification-result')return {verificationId:command.verificationId,reason:command.outcome};
    if (command.type === 'apply-discovery') return discoveryEvent(state, command.batch);
    if (command.type === 'report-analysis') return {code:command.status.code, reason:'analysis-'+command.status.state};
    if (command.type === 'control-receipt') return {code:command.code, reason:'control-'+command.state};
    if (isWorkflowCommand(command)) return {readyItemIds:state.workflow?.ready, ...('dispatchId' in command ? {dispatchId:command.dispatchId} : {planId:command.plan.id}), ...('outcome' in command ? {reason:`execution-${command.outcome}`, code: command.code, status: state.board.items.find(item => item.id === state.workflow?.dispatches[command.dispatchId]?.itemId)?.status} : command.type === 'accept-execution' ? {reason: command.accept ? command.waiverId?'accepted-with-waiver':'accepted' : 'rejected'} : command.type==='waive-operations'?{reason:'operations-waived'}:{})};
    if (command.type === 'restart-item') return {itemIds:[command.itemId,command.replacementId],itemTitle:state.board.items.find(item=>item.id===command.replacementId)?.title};
    if (command.type === 'create-item') return {itemTitle: command.item.title};
    if (command.type === 'link-reference') return {reference: command.reference};
    if (command.type === 'block-item') return {reason: command.reason};
    if (command.type === 'release-item') return {reason: command.next === 'cancelled' ? 'cancelled' : 'released'};
    if (command.type === 'review') return {reason: command.accept ? 'accepted' : 'rejected',
        dispatchId: Object.values(state.workflow?.dispatches ?? {}).find(dispatch => dispatch.itemId === command.itemId && dispatch.outcome === 'succeeded')?.id};
    if (command.type === 'append-record') return {recordId: command.record.id, reason: command.record.kind === 'decision' ? 'decision-draft' : 'log'};
    if (command.type === 'review-record' || command.type === 'link-record') return {recordId: command.recordId};
    if (command.type === 'archive-items') return {itemIds: command.itemIds, reason: command.reason};
    if (command.type === 'cancel-item') return {reason: command.reason};
    if (command.type === 'plan-item') return {planning: command.planning};
    if (command.type === 'message') return { message: command.message };
    if (command.type === 'submit') return { resultRef: command.resultRef };
    if (command.type === 'claim' || command.type === 'accept-transfer') return { estimate: command.estimate };
    if (command.type === 'progress') return { estimate: command.estimate, workUnits: command.workUnits };
    return {};
}

function discoveryEvent(state: KanbanState, batch: import('./contracts').KanbanDiscoveryBatch): KanbanEvent['data'] {
    return {itemIds: batch.changes.map(change => change.itemId), recordIds: batch.records?.filter(record => state.records?.some(entry => entry.id === record.id && entry.originRunId === batch.runId)).map(record => record.id),
        ...(state.board.items.some(item => item.amendments?.some(proposal => proposal.runId === batch.runId && proposal.status === 'pending')) ? {reason: 'amendment-proposed'} : state.board.items.some(item => item.status === 'proposed' && item.origin?.runId === batch.runId) ? {reason: 'proposal-created'} : {})};
}

function deleteBoard(state: KanbanState, actor: KanbanActor, operationId: string, now: number): KanbanState {
    const owner = principal(actor), board = state.board;
    requireValue(owner.kind === 'human' && board.members?.some(member => member.kind === owner.kind && member.id === owner.id && member.roles?.includes('coordinator')), 'COORDINATOR_REQUIRED');
    requireValue(!board.items.some(item => !terminal(item) && (item.owner || item.transfer || item.status === 'claimed')), 'BOARD_EXECUTION_ACTIVE');
    requireValue(!Object.values(state.workflow?.dispatches ?? {}).some(dispatch => ['prepared', 'running', 'unknown', 'succeeded'].includes(dispatch.outcome)), 'BOARD_EXECUTION_UNSETTLED');
    requireValue(!board.items.some(item => item.control?.action === 'cancel' && item.control.state !== 'cancelled' && !terminal(item)), 'BOARD_CONTROL_UNSETTLED');
    board.deletedAt = now; board.revision++;
    if (board.automation) board.automation.enabled = false;
    if (state.workflow) state.workflow.ready = [];
    append(state, actor, operationId, now, 'delete-board');
    return state;
}
