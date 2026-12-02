import type {KanbanClient} from './activity';
import type {KanbanExternalReference} from './configuration';
import type {KanbanRecordQuery,KanbanRecordSummary} from './context';
import type {KanbanRecordConversation} from './record-conversation';
import type {KanbanDecisionQuery,KanbanDecisionRow} from './decision-page';
import {decisionRowPriority,decisionRowState} from './decision-row-state';

function includesProject(references:KanbanExternalReference[]|undefined,projects:KanbanExternalReference[]):boolean {
    return projects.some(project=>references?.some(ref=>ref.system===project.system&&ref.id===project.id));
}

export function decisionRecordsQuery(query:KanbanDecisionQuery):KanbanRecordQuery {
    return {kind:'decision',limit:200,recurring:query.recurring??false,includeArchived:query.includeArchived??query.archived??false,
        ...(query.resource?{resource:query.resource}:{}),...(query.resources?.length?{resources:query.resources}:{})};
}

export async function readDecisionRecords(service: Pick<KanbanClient,'records'|'decisionRecords'>,boardId:string,query:KanbanDecisionQuery) {
    const filter=decisionRecordsQuery(query);
    if(service.decisionRecords)return service.decisionRecords(boardId,{...filter,titleSearch:query.search,archivedOnly:query.archived});
    const first=await service.records(boardId,filter);
    if(!first.nextCursor)return first;
    const items=[...first.items],ids=new Set(items.map(row=>row.id)),cursors=new Set<string>();
    let cursor=first.nextCursor;
    while(cursor){
        if(cursors.has(cursor))throw Object.assign(new Error('Repeated decision records cursor'),{code:'CURSOR_STALE'});
        cursors.add(cursor);
        const page=await service.records(boardId,{...filter,cursor});
        if(page.revision!==first.revision)
            throw Object.assign(new Error('Decision records changed during pagination'),{code:'CURSOR_STALE'});
        for(const row of page.items){
            if(ids.has(row.id))throw Object.assign(new Error('Repeated decision record'),{code:'CURSOR_STALE'});
            ids.add(row.id);items.push(row);
        }
        cursor=page.nextCursor ?? '';
    }
    return {revision:first.revision,total:items.length,items};
}

export function decisionRows(records:KanbanRecordSummary[],conversations:KanbanRecordConversation[],query:KanbanDecisionQuery):KanbanDecisionRow[] {
    const matches=(refs:KanbanExternalReference[]|undefined)=>
        (!query.resource||includesProject(refs,[query.resource]))&&(!query.resources?.length||includesProject(refs,query.resources));
    const drafts=query.archived?[]:conversations.filter(row=>(row.sessionId||row.resourceId)&&!row.recordId&&!!row.recurrence===(query.recurring??false)&&matches(row.resources));
    const rows=records.filter(row=>!!row.recurrence===(query.recurring??false)&&matches(row.externalRefs)&&(query.archived?row.archivedAt!==undefined:query.includeArchived||row.archivedAt===undefined));
    const conversationsByRecord=new Map<string,KanbanRecordConversation[]>();
    for(const conversation of conversations){
        if(!conversation.recordId)continue;
        const sessions=conversationsByRecord.get(conversation.recordId);
        if(sessions)sessions.push(conversation);
        else conversationsByRecord.set(conversation.recordId,[conversation]);
    }
    return [...rows.map(value=>{
        const sessions=conversationsByRecord.get(value.id)??[];
        return {kind:'record' as const,value,conversations:sessions,conversation:sessions.find(row=>row.purpose==='coordination')??sessions[0]};
    }),...drafts.map(value=>({kind:'conversation' as const,value}))];
}

export function normalizedTitle(value:string):string {return value.normalize('NFKC').trim().toLowerCase();}

export function decisionPageFilter(rows:KanbanDecisionRow[],query:KanbanDecisionQuery) {
    const search=normalizedTitle(query.search??'');
    const states=new Set(query.states);
    const visible:KanbanDecisionRow[]=[];
    let attentionTotal=0;
    for(const row of rows){
        if(search&&!normalizedTitle(row.value.title??'').includes(search))continue;
        const state=states.size?decisionRowState(row):undefined;
        const attention=decisionRowPriority(row,state)===0;
        if(state&&!states.has(state.state)&&!(states.has('attention')&&attention))continue;
        if(attention)attentionTotal++;
        if(!query.attentionOnly||attention)visible.push(row);
    }
    return {attentionTotal,visible};
}
