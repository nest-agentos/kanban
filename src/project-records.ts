import {currentRecurrenceSlot} from './runtime/recurrence-time';
import {applyRecordRevision} from './record-revision';
import {validateRecurrence} from './recurrence-validation';
import {validateDecisionOptions,validateDecisionPriority} from './decision-options';
import {sha256HexSync} from './utils';
import type {KanbanActor, KanbanCommand, KanbanDecisionRecordQuery, KanbanProjectRecord, KanbanRecordPage, KanbanRecordQuery, KanbanRecordSummary} from './contracts';
import {DECISION_SEARCH_LIMIT} from './contracts/decision-page';
import {normalizedTitle} from './contracts/decision-filters';
import type {KanbanState} from './ports';
import {identity, requireValue, text} from './rules';
import {principal, principalKey} from './identity';
import {requireReviewer, validateSources} from './amendments';
export type RecordCommand = Extract<KanbanCommand, {type: 'append-record' | 'review-record' | 'link-record' | 'request-record-cancellation' | 'cancel-record' | 'delete-record' | 'archive-record' | 'restart-record' | 'revise-record' | 'begin-record-edit' | 'save-record-edit' | 'end-record-edit' | 'set-record-priority'|'configure-record-delivery'|'configure-record-recurrence'|'reserve-record-recurrence'|'rebuild-record-recurrence'|'settle-record-recurrence'}>;
export function isRecordCommand(command: KanbanCommand): command is RecordCommand {
    return ['append-record', 'review-record', 'link-record', 'request-record-cancellation', 'cancel-record', 'delete-record', 'archive-record', 'restart-record', 'revise-record', 'begin-record-edit', 'save-record-edit', 'end-record-edit', 'set-record-priority','configure-record-delivery','configure-record-recurrence','reserve-record-recurrence','rebuild-record-recurrence','settle-record-recurrence'].includes(command.type);
}
export function applyRecord(state: KanbanState, command: RecordCommand, actor: KanbanActor, now: number, forceDraft = false): void {
    if (['begin-record-edit','save-record-edit','end-record-edit'].includes(command.type)) {applyRecordRevision(state,command as import('./contracts/record-revision').KanbanRecordRevisionCommand,actor,now);return;}
    if (command.type === 'append-record') {append(state, command, actor, now, forceDraft); return;}
    const record = state.records?.find(record => record.id === command.recordId); requireValue(record, 'RECORD_NOT_FOUND');
    requireValue(record.deletedAt === undefined, 'RECORD_DELETED');
    if(command.type==='review-record'||command.type==='link-record')requireValue(record.archivedAt===undefined,'RECORD_ARCHIVED');
    if(command.type==='begin-record-edit'||command.type==='save-record-edit'||command.type==='end-record-edit')return;
    if(command.type==='rebuild-record-recurrence'){
        requireValue(principal(actor).kind==='human','FORBIDDEN');
        requireValue(record.recurrence?.manualChecklist,'MANUAL_CHECKLIST_REQUIRED');
        const scheduledAt=currentRecurrenceSlot(record.recurrence,now);
        requireValue(scheduledAt!==undefined,'RECURRENCE_SLOT_NOT_DUE');
        reserveRecurrence(state,record,{...command,type:'reserve-record-recurrence',scheduledAt},actor,now,true);
        return;
    }
    if(command.type==='reserve-record-recurrence') {reserveRecurrence(state,record,command,actor,now);return;}
    if(command.type==='settle-record-recurrence') {
        requireReviewer(state.board,actor);const fence=record.recurrenceFence;
        requireValue(fence&&fence.pending.some(row=>row.id===command.roundId),'RECURRENCE_RESERVATION_MISSING');
        fence!.pending=fence!.pending.filter(row=>row.id!==command.roundId);record.updatedAt=now;record.revision++;return;
    }
    if(command.type==='configure-record-recurrence') {
        requireReviewer(state.board,actor);requireValue(principal(actor).kind==='human','FORBIDDEN');
        requireValue(record.kind==='decision'&&record.archivedAt===undefined&&!['cancelled','cancelling'].includes(record.status),'DECISION_NOT_EDITABLE');
        requireValue(record.revision===command.expectedRecordRevision,'RECURRENCE_REVISION_CONFLICT');
        if(command.recurrence?.state==='paused'||record.recurrence?.state==='paused')record.recurrencePauseRevision=record.revision+1;
        if(command.recurrence){validateRecurrence(command.recurrence);record.recurrence=structuredClone(command.recurrence);record.recurrenceRevision=record.revision+1;record.hadRecurrence=true;}
        else {delete record.recurrence;delete record.recurrenceRevision;}
        record.updatedAt=now;record.revision++;return;
    }
    if(command.type==='configure-record-delivery') {
        requireReviewer(state.board,actor);requireValue(principal(actor).kind==='human','FORBIDDEN');
        requireValue(record.kind==='decision'&&record.archivedAt===undefined&&record.status!=='cancelling','DECISION_NOT_EDITABLE');
        requireValue(record.revision===command.expectedRecordRevision,'RECORD_DELIVERY_CHANGED');
        validateDecisionOptions(command,record.kind);
        requireValue(command.verificationLevel!=='full'||record.verificationLevel==='full'||!record.itemIds.length,'DELIVERY_VERIFICATION_REPLAN_REQUIRED');
        // Keep the execution identity and original plan immutable; only future delivery uses the override.
        record.deliveryOptions={verificationLevel:command.verificationLevel,deliveryMode:command.deliveryMode,revision:record.revision+1};
        record.updatedAt=now;record.revision++;return;
    }
    if(command.type==='set-record-priority') {
        requireReviewer(state.board,actor);requireValue(record.kind==='decision'&&record.archivedAt===undefined,'DECISION_NOT_EDITABLE');
        validateDecisionPriority(command.priority===null?undefined:command.priority);
        if(command.priority===null)delete record.priority;else record.priority=command.priority;
        record.updatedAt=now;record.revision++;return;
    }
    if(command.type==='revise-record') {
        requireReviewer(state.board,actor);requireValue(principal(actor).kind==='human','FORBIDDEN');
        requireValue(record.kind==='decision'&&['draft','cancelled'].includes(record.status),'RECORD_CANCEL_REQUIRED');
        requireValue(record.itemIds.every(id=>{const item=state.board.items.find(row=>row.id===id)??state.archiveIndex?.find(row=>row.id===id);return item&&['completed','cancelled'].includes(item.status);}),'RECORD_EXECUTION_UNSETTLED');
        text(command.title);text(command.content);text(command.rationale);
        requireValue(command.completion===undefined||['manual','automatic'].includes(command.completion),'INVALID_COMPLETION_POLICY');
        validateDecisionOptions(command, record.kind);
        validateRecordReferences(command.externalRefs);
        if(command.externalRefs!==undefined)record.externalRefs=structuredClone(command.externalRefs);
        if(command.verificationLevel!==undefined)record.verificationLevel=command.verificationLevel;
        if(command.deliveryMode!==undefined)record.deliveryMode=command.deliveryMode;
        if(command.completion!==undefined)record.completion=command.completion;
        record.title=command.title;record.content=command.content;record.rationale=command.rationale;record.updatedAt=now;record.revision++;return;
    }
    if (command.type === 'request-record-cancellation'  || command.type === 'cancel-record' || command.type === 'delete-record' || command.type==='archive-record' || command.type==='restart-record') {
        requireReviewer(state.board, actor);
        requireValue(principal(actor).kind === 'human', 'FORBIDDEN');
        requireValue(record.kind === 'decision', 'DECISION_REQUIRED');
        if (command.type !== 'request-record-cancellation') requireValue(record.itemIds.every(id => {const item = state.board.items.find(i => i.id === id) ?? state.archiveIndex?.find(i => i.id === id); return item && ['completed', 'cancelled'].includes(item.status);}), 'RECORD_EXECUTION_UNSETTLED');
        if(command.type==='delete-record')cleanupLinkedTasks(state,record,now);
        if(command.type==='archive-record'){
            requireValue(command.recordRevision===undefined||record.revision===command.recordRevision,'REVISION_CONFLICT');
            requireValue(record.status!=='cancelling'&&(record.status!=='draft'||!record.itemIds.length),'RECORD_EXECUTION_UNSETTLED');
            requireValue(linkedRecordTasks(state,record).every(item=>['completed','cancelled'].includes(item.status)),'RECORD_EXECUTION_UNSETTLED');
        }
        if (command.type === 'request-record-cancellation') record.status = record.status === 'cancelled' ? 'cancelled' : 'cancelling';
        else if (command.type === 'cancel-record') record.status = 'cancelled';
        else if(command.type==='archive-record')record.archivedAt=now;
        else if(command.type==='restart-record'){requireValue(record.status==='cancelled','RECORD_CANCEL_REQUIRED');identity(command.epoch);record.executionEpoch=command.epoch;record.status='confirmed';delete record.archivedAt;}
        else {requireValue(['cancelled', 'rejected', 'superseded'].includes(record.status)||!record.itemIds.length&&['draft','confirmed'].includes(record.status), 'RECORD_CANCEL_REQUIRED'); record.deletedAt = now;}
    } else if (command.type === 'link-record') {
        requireValue(!['cancelling','cancelled'].includes(record.status), 'RECORD_CANCELLING');
        validateItems(state, [command.itemId]);
        if (!record.itemIds.includes(command.itemId)) {requireValue(record.itemIds.length < 100, 'RECORD_LINK_LIMIT'); record.itemIds.push(command.itemId);}
    } else {
        requireReviewer(state.board, actor); requireValue(record.status === 'draft', 'RECORD_NOT_DRAFT');
        if (command.accept) {
            requireValue(principal(actor).kind === 'human' || principalKey(record.author) !== principalKey(principal(actor)), 'INDEPENDENT_REVIEW_REQUIRED');
            supersede(state, record, now); record.status = 'confirmed';
        } else record.status = 'rejected';
        record.reviewedBy = principal(actor);
    }
    record.updatedAt = now; record.revision++;
}
function append(state: KanbanState, command: Extract<RecordCommand, {type: 'append-record'}>, actor: KanbanActor, now: number, forceDraft: boolean): void {
    validateSources(command.record.sources);
    const {id, kind, title, content, rationale, itemIds, sources, supersedes, coordination, externalRefs,dependsOn,discussionSessionId,completion = command.record.completion ?? (command.record.kind === 'decision' ? 'automatic' : undefined),verificationLevel,deliveryMode,priority,recurrence,manualStart} = command.record;
    if(recurrence){requireValue(kind==='decision','DECISION_REQUIRED');validateRecurrence(recurrence);}
    validateDecisionPriority(priority);requireValue(priority===undefined||kind==='decision','INVALID_RECORD_PRIORITY');
    requireValue(manualStart===undefined||manualStart===true&&kind==='decision'&&!recurrence,'DECISION_RUN_MODE_INVALID');
    const input = structuredClone({...(manualStart?{manualStart}:{}),id, kind, title, content, rationale, itemIds, sources: sources.map(source => ({sessionId: source.sessionId, messageId: source.messageId, revision: source.revision, role: source.role})), supersedes, ...(recurrence?{recurrence}:{}), ...(dependsOn?{dependsOn}:{}), ...(discussionSessionId ? {discussionSessionId} : {}), ...(coordination ? {coordination}: {}), ...(externalRefs ? {externalRefs} : {}),...(completion?{completion}:{}), ...(verificationLevel?{verificationLevel}:{}), ...(deliveryMode?{deliveryMode}:{}),...(priority!==undefined?{priority}:{})}); identity(input.id); text(input.title); text(input.content);
    requireValue(completion===undefined||kind==='decision'&&['manual','automatic'].includes(completion),'INVALID_COMPLETION_POLICY');
    if(completion)input.completion=completion;
    if(discussionSessionId!==undefined)identity(discussionSessionId);
    validateDecisionOptions(command.record, kind);
    validateDependencies(state,command.record);
    validateRecordReferences(externalRefs);
    requireValue(input.kind === 'log' || input.kind === 'decision', 'INVALID_RECORD_KIND');
    requireValue(!state.records?.some(record => record.id === input.id), 'RECORD_EXISTS');
    requireValue((state.records?.length ?? 0) < 200, 'RECORD_LIMIT'); validateItems(state, input.itemIds); validateSources(input.sources);
    if (input.rationale !== undefined) text(input.rationale);
    if (input.kind === 'decision') text(input.rationale ?? '');
    if (coordination) validateCoordination(state, input);
    if (input.supersedes) {identity(input.supersedes); requireValue(input.kind === 'decision' && input.supersedes !== input.id
        && state.records?.some(record => record.id === input.supersedes && record.kind === 'decision' && record.status === 'confirmed'), 'INVALID_SUPERSEDED_RECORD');}
    const author = principal(actor), manual = author.kind === 'human' && !forceDraft;
    (state.records ??= []).push({...input,...(recurrence?{recurrenceRevision:1,hadRecurrence:true as const}:{}), author, origin: manual ? 'manual' : 'flow',
        status: manual && input.kind === 'log' ? 'confirmed' : 'draft', revision: 1, createdAt: now, updatedAt: now});
}
function validateCoordination(state: KanbanState, input: import('./contracts').KanbanRecordInput): void {
    requireValue(input.kind === 'decision', 'DECISION_COORDINATION_ONLY');
    for (const owner of [input.coordination!.manager, input.coordination!.executor].filter(Boolean)) {
        requireValue(owner && ['agent','human','service'].includes(owner.kind), 'INVALID_PRINCIPAL');identity(owner.id);
        const member=state.board.members?.find(member=>principalKey(member)===principalKey(owner));
        requireValue(member, 'ASSIGNEE_NOT_REGISTERED');
        if(owner===input.coordination!.manager) requireValue(member.roles?.includes('coordinator'), 'COORDINATOR_REQUIRED');
    }
}
function validateItems(state: KanbanState, ids: string[]): void {
    requireValue(Array.isArray(ids) && ids.length <= 100 && new Set(ids).size === ids.length, 'RECORD_LINK_LIMIT');
    for (const id of ids) {identity(id); requireValue(state.board.items.some(item => item.id === id) || state.archiveIndex?.some(item => item.id === id), 'ITEM_NOT_FOUND');}
}
function supersede(state: KanbanState, record: KanbanProjectRecord, now: number): void {
    if (!record.supersedes) return;
    const previous = state.records?.find(entry => entry.id === record.supersedes);
    requireValue(previous?.kind === 'decision' && previous.status === 'confirmed', 'SUPERSEDED_RECORD_CHANGED');
    previous.status = 'superseded'; previous.supersededBy = record.id; previous.revision++; previous.updatedAt = now;
}
export function validateRecordQuery(query:KanbanRecordQuery):number {
    const limit=query.limit??50;
    requireValue(Number.isSafeInteger(limit) && limit > 0 && limit <= 200, 'INVALID_LIMIT');
    if (query.kind) requireValue(['log', 'decision'].includes(query.kind), 'INVALID_RECORD_KIND');
    requireValue(query.recurring === undefined || typeof query.recurring === 'boolean', 'INVALID_RECORD_QUERY');
    requireValue(query.search === undefined || typeof query.search === 'string' && query.search.length <= 256, 'INVALID_RECORD_QUERY');
    if (query.itemId !== undefined) identity(query.itemId);
    if (query.resource !== undefined) validateRecordReferences([query.resource]);
    validateRecordReferences(query.resources);
    if (query.status) requireValue(['draft', 'confirmed', 'rejected', 'superseded', 'cancelling', 'cancelled'].includes(query.status), 'INVALID_RECORD_STATUS');
    return limit;
}

export function decisionCandidates(summaries:KanbanRecordSummary[],query:KanbanDecisionRecordQuery):KanbanRecordSummary[] {
    validateRecordQuery(query);
    requireValue(query.titleSearch===undefined||typeof query.titleSearch==='string'&&query.titleSearch.length<=DECISION_SEARCH_LIMIT,'INVALID_DECISION_QUERY');
    requireValue(query.archivedOnly===undefined||typeof query.archivedOnly==='boolean','INVALID_DECISION_QUERY');
    const title=normalizedTitle(query.titleSearch??'');
    const candidates=matchingRecordSummaries(summaries,{...query,kind:'decision'});
    if(!title&&!query.archivedOnly)return candidates;
    return candidates.filter(row=>(!query.archivedOnly||row.archivedAt!==undefined)&&(!title||normalizedTitle(row.title).includes(title)));
}

function matchingRecordSummaries(summaries:KanbanRecordSummary[],query:KanbanRecordQuery):KanbanRecordSummary[] {
    const search=query.search?.trim().toLowerCase();
    const resource=query.resource;
    const resourceKey=(ref:{system:string;id:string})=>JSON.stringify([ref.system,ref.id]);
    const resources=query.resources?.length?new Set(query.resources.map(resourceKey)):undefined;
    return summaries.filter(record=>(query.includeDeleted||record.deletedAt===undefined)&&(query.includeArchived||record.archivedAt===undefined)
        &&(!query.kind||query.kind===record.kind)&&(query.recurring===undefined||!!record.recurrence===query.recurring)
        &&(!resource||record.externalRefs?.some(ref=>ref.system===resource.system&&ref.id===resource.id))
        &&(!resources||record.externalRefs?.some(ref=>resources.has(resourceKey(ref))))
        &&(!query.itemId||record.itemIds.includes(query.itemId))&&(!query.status||query.status===record.status)
        &&(!search||`${record.title} ${record.id}`.toLowerCase().includes(search)));
}

export function queryRecords(state: KanbanState, query: KanbanRecordQuery = {}, summaries = (state.records ?? []).map(recordSummary)): KanbanRecordPage {
    const {cursor,...filter}=query,limit=validateRecordQuery(query);
    const digest = sha256HexSync(JSON.stringify(filter)); let offset = 0;
    if (cursor) {
        let decoded; try {decoded = JSON.parse(decodeURIComponent(cursor));} catch {requireValue(false, 'INVALID_CURSOR');}
        requireValue(decoded && typeof decoded === 'object' && !Array.isArray(decoded) && typeof decoded.filter === 'string'
            && typeof decoded.revision === 'number', 'INVALID_CURSOR');
        requireValue(decoded.revision === state.board.revision && decoded.filter === digest, 'CURSOR_STALE');
        offset = decoded.offset; requireValue(Number.isSafeInteger(offset) && offset >= 0, 'INVALID_CURSOR');
    }
    const matched=matchingRecordSummaries(summaries,query).sort((a,b)=>b.createdAt-a.createdAt||a.id.localeCompare(b.id));
    const items=matched.slice(offset,offset+limit);
    return {revision: state.board.revision, total: matched.length, items, ...(offset+limit<matched.length
        ? {nextCursor: encodeURIComponent(JSON.stringify({revision: state.board.revision, filter: digest, offset: offset + limit}))} : {})};
}

export function recordFingerprint(record: import('./contracts').KanbanRecordInput): string {
    return sha256HexSync(JSON.stringify({...(record.manualStart?{manualStart:true}:{}),...(record.recurrence?{recurrence:record.recurrence}:{}),...(record.dependsOn?{dependsOn:record.dependsOn}:{}),...(record.priority!==undefined?{priority:record.priority}:{}),kind: record.kind, title: record.title, content: record.content, rationale: record.rationale ?? null, verificationLevel: record.verificationLevel ?? null, deliveryMode: record.deliveryMode ?? null,
        itemIds: [...record.itemIds].sort(), sources: record.sources.map(source => JSON.stringify([source.sessionId, source.messageId, source.role])).sort(), ...(record.coordination?{coordination:record.coordination}: {}), ...(record.externalRefs ? {externalRefs: record.externalRefs} : {})}));
}

function validateRecordReferences(refs: import('./contracts').KanbanExternalReference[] | undefined): void {
    if (refs === undefined) return;
    requireValue(Array.isArray(refs) && refs.length <= 100, 'REFERENCE_LIMIT');
    const keys = new Set<string>();
    for (const ref of refs) {
        requireValue(ref && typeof ref === 'object', 'INVALID_REFERENCE');
        identity(ref.system); identity(ref.id); if (ref.revision !== undefined) text(ref.revision);
        const key = JSON.stringify([ref.system, ref.id]);
        requireValue(!keys.has(key), 'DUPLICATE_REFERENCE'); keys.add(key);
    }
}

export function recordSummary(record: KanbanProjectRecord): import('./contracts').KanbanRecordSummary {
    const {content: _content, rationale: _rationale, sources, recurrenceFence:_fence, recurrence, ...metadata} = record;
    const schedule=recurrence?(({manualChecklist:_checklist,...schedule})=>schedule)(recurrence):undefined;
    return {...metadata,...(schedule?{recurrence:schedule}:{}),...(_fence?.pending.length?{recurrencePending:_fence.pending.length}:{}), sessionIds: [...new Set(sources.map(source => source.sessionId))]};
}

function reserveRecurrence(state:KanbanState,record:KanbanProjectRecord,command:Extract<RecordCommand,{type:'reserve-record-recurrence'}>,actor:KanbanActor,now:number,requireSlot=false):void {
    requireReviewer(state.board,actor);
    const fence=record.recurrenceFence??{pending:[]},last=fence.last;
    if(last?.configRevision===command.configRevision&&last.scheduledAt>=command.scheduledAt)return;
    requireValue(record.kind==='decision'&&record.status==='confirmed'&&record.archivedAt===undefined,'DECISION_NOT_CONFIRMED');
    requireValue(record.recurrence?.state==='active','RECURRENCE_NOT_ACTIVE');
    requireValue(record.recurrenceRevision===command.configRevision,'RECURRENCE_REVISION_CONFLICT');
    requireValue(Number.isSafeInteger(command.scheduledAt)&&command.scheduledAt>=record.recurrence.firstAt&&command.scheduledAt<=now,'RECURRENCE_TIME_INVALID');
    const id='round-'+sha256HexSync(JSON.stringify([state.board.id,record.id,command.configRevision,command.scheduledAt]));
    const {recurrenceFence:_fence,...snapshot}=record;
    const occupied=record.recurrence.manualChecklist
        ?fence.pending.filter(row=>row.record.recurrence?.manualChecklist).length:fence.pending.length;
    if(requireSlot)requireValue(occupied<record.recurrence.maxConcurrency,'RECURRENCE_CONCURRENCY_LIMIT');
    const pending=occupied<record.recurrence.maxConcurrency
        ?[...fence.pending,{id,configRevision:command.configRevision,scheduledAt:command.scheduledAt,record:structuredClone(snapshot)}]:fence.pending;
    record.recurrenceFence={last:{configRevision:command.configRevision,scheduledAt:command.scheduledAt},pending};
    record.updatedAt=now;record.revision++;
}

function linkedRecordTasks(state:KanbanState,record:KanbanProjectRecord){
    const ids=new Set(record.itemIds),all=[...state.board.items,...state.archiveIndex??[]];
    for(let index=0;index<all.length;index++)for(const item of all)if(item.planning?.parentId&&ids.has(item.planning.parentId))ids.add(item.id);
    return all.filter(item=>ids.has(item.id));
}
function cleanupLinkedTasks(state:KanbanState,record:KanbanProjectRecord,now:number):void {
    const selected=linkedRecordTasks(state,record),ids=new Set(selected.map(item=>item.id));
    requireValue(selected.every(item=>['completed','cancelled'].includes(item.status)),'RECORD_EXECUTION_UNSETTLED');
    requireValue(!state.archiveIndex?.some(item=>ids.has(item.id)&&item.deletedAt===undefined),'RECORD_TASK_CLEANUP_REQUIRED');
    for(const item of state.board.items.filter(item=>ids.has(item.id)&&item.deletedAt===undefined)){item.deletedAt=now;item.updatedAt=now;item.revision++;}
}

function validateDependencies(state:KanbanState,record:import('./contracts').KanbanRecordInput):void {
    if(record.dependsOn===undefined)return;
    requireValue(record.kind==='decision'&&Array.isArray(record.dependsOn)&&record.dependsOn.length<=16,'DECISION_DEPENDENCIES_INVALID');
    const keys=new Set<string>();
    for(const ref of record.dependsOn){
        requireValue(ref&&typeof ref==='object','DECISION_DEPENDENCIES_INVALID');identity(ref.boardId);identity(ref.recordId);
        requireValue(ref.title===undefined||typeof ref.title==='string'&&ref.title.length<=320,'DECISION_DEPENDENCIES_INVALID');
        const key=JSON.stringify([ref.boardId,ref.recordId]);requireValue(!keys.has(key),'DECISION_DEPENDENCIES_INVALID');keys.add(key);
        requireValue(ref.boardId!==state.board.id||ref.recordId!==record.id,'DECISION_DEPENDENCY_CYCLE');
        if(ref.boardId===state.board.id)requireValue(state.records?.some(row=>row.id===ref.recordId&&row.kind==='decision'&&row.status==='confirmed'&&!row.deletedAt),'DECISION_DEPENDENCY_UNAVAILABLE');
    }
}
