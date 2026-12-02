import type {KanbanClient,KanbanDecisionQuery,KanbanDecisionSnapshot,KanbanDecisionRow,KanbanRecordConversation,KanbanRecordResource,KanbanRecordPage} from '../contracts';
import {DEFAULT_DECISION_SORT,DEFAULT_DECISION_PAGE_SIZE,MAX_DECISION_PAGE_SIZE,compareDecisionRows,decisionRowState,decisionSorts,decisionFilterStates,DECISION_SEARCH_LIMIT,decisionRows as composeRows,readDecisionRecords,decisionPageFilter} from '../contracts';
import {sha256HexSync,randomUUID} from '../utils';
import {KanbanError} from '../ports';
import type {KanbanRuntimeOptions} from './runtime-ports';
type Log=(event:Parameters<NonNullable<KanbanRuntimeOptions['log']>>[0]&{count?:number})=>void;
import {safeCode} from './diagnostics';

/** Compose authorized domain reads for one page; no cross-request results are retained. */
export async function decisionSnapshot(service:KanbanClient,board:string,query:KanbanDecisionQuery={},log:Log=()=>{}):Promise<KanbanDecisionSnapshot> {
    const operationId=randomUUID(),started=Date.now();
    try {
        validateQuery(query);
        const sections=new Set(query.sections??['page']);
        const [records,conversations,boards,resources]=await readSources(service,board,query,sections);
        if(records.status==='rejected')throw records.reason;
        if(boards.status==='rejected')throw boards.reason;
        const conversationCode=conversations.status==='rejected'?safeCode(conversations.reason,'DECISION_CONVERSATIONS_READ_FAILED'):undefined;
        const resourceCode=resources.status==='rejected'?safeCode(resources.reason,'RESOURCE_CATALOG_FAILED'):undefined;
        for(const [stage,code] of [['conversations',conversationCode],['resources',resourceCode]])if(code)log({operationId,boardId:board,stage:'decision.snapshot.'+stage,result:'failure',code,durationMs:Date.now()-started});
        if(query.sort?.startsWith('project-')&&resources.status==='rejected')throw resources.reason;
        const rows=conversations.status==='fulfilled'?conversations.value:[],catalog=resources.status==='fulfilled'?resources.value:undefined;
        const page=records.value?.indexed?composeIndexedPage(records.value.page,rows,query,conversationCode)
            :records.value?composePage(records.value.page,rows,board,query,catalog,conversationCode):undefined;
        log({operationId,boardId:board,stage:'decision.snapshot',result:'success',count:page?.decisionRows.length??0,durationMs:Date.now()-started});
        return {page:page&&{...page,dismissAvailable:!!service.controlRecord,dismissConversationAvailable:!!service.controlRecordConversation},boards:boards.value,resources:sections.has('projects')?catalog:undefined,resourceCode,observedAt:Date.now()};
    }catch(error){log({operationId,boardId:board,stage:'decision.snapshot',result:'failure',code:safeCode(error,'DECISION_SNAPSHOT_FAILED'),durationMs:Date.now()-started});throw error;}
}
function validateQuery(query:KanbanDecisionQuery):void {
    if(!query||typeof query!=='object'||Array.isArray(query))throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.sort!==undefined&&!decisionSorts.includes(query.sort)||query.cursor!==undefined&&(typeof query.cursor!=='string'||query.cursor.length>1024))throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.sections!==undefined&&(!Array.isArray(query.sections)||query.sections.some(section=>!['page','catalog','projects'].includes(section))))throw new KanbanError('INVALID_DECISION_SECTIONS');
    if([query.archived,query.includeArchived,query.attentionOnly,query.recurring].some(value=>value!==undefined&&typeof value!=='boolean'))throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.resource&&(!query.resource.system||!query.resource.id||typeof query.resource.system!=='string'||typeof query.resource.id!=='string'))throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.limit!==undefined&&(!Number.isSafeInteger(query.limit)||query.limit<1||query.limit>MAX_DECISION_PAGE_SIZE))throw new KanbanError('INVALID_DECISION_LIMIT');
    validateFilters(query);
    try{if(query.locale!==undefined)new Intl.Collator(query.locale,{numeric:true,sensitivity:'base'});}catch{throw new KanbanError('INVALID_DECISION_LOCALE');}
}
function validateFilters(query:KanbanDecisionQuery):void {
    if(query.search!==undefined&&(typeof query.search!=='string'||query.search.length>DECISION_SEARCH_LIMIT))
        throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.states!==undefined&&(!Array.isArray(query.states)||query.states.length>decisionFilterStates.length||query.states.some(state=>!decisionFilterStates.includes(state))))
        throw new KanbanError('INVALID_DECISION_QUERY');
    if(query.resources!==undefined&&(!Array.isArray(query.resources)||query.resources.length>100||
        query.resources.some(ref=>!ref||typeof ref.system!=='string'||!ref.system||typeof ref.id!=='string'||!ref.id)))
        throw new KanbanError('INVALID_DECISION_QUERY');
}
function readSources(service:KanbanClient,board:string,query:KanbanDecisionQuery,sections:Set<string>) {
    const pageNeeded=sections.has('page');
    const resourcesNeeded=sections.has('projects')||pageNeeded&&query.sort?.startsWith('project-');
    return Promise.allSettled([
        pageNeeded?readDecisionPage(service,board,query):Promise.resolve(undefined),
        pageNeeded?service.recordConversations?.(board)??Promise.resolve([]):Promise.resolve([]),
        sections.has('catalog')?service.catalog():Promise.resolve(undefined),
        resourcesNeeded?service.recordResources?.()??Promise.resolve([]):Promise.resolve(undefined),
    ] as const);
}
async function readDecisionPage(service:KanbanClient,board:string,query:KanbanDecisionQuery) {
    if(service.archiveDecisionPage&&query.archived&&query.includeArchived!==false&&!query.search&&!query.states?.length
        &&!query.resource&&!query.resources?.length&&!query.attentionOnly&&(query.sort==='created-asc'||query.sort==='created-desc')){
        const page=await service.archiveDecisionPage(board,{limit:query.limit??DEFAULT_DECISION_PAGE_SIZE,
            ascending:query.sort==='created-asc',recurring:query.recurring??false,cursor:query.cursor});
        if(page)return {page,indexed:true};
    }
    return {page:await readDecisionRecords(service,board,query),indexed:false};
}

function composeIndexedPage(page:KanbanRecordPage,conversations:KanbanRecordConversation[],query:KanbanDecisionQuery,conversationCode?:string) {
    return {...page,decisionRows:composeRows(page.items,conversations,query),attentionTotal:0,conversationCode,
        conversationSignature:conversationCode?undefined:sha256HexSync(JSON.stringify(conversations))};
}

function composePage(records:Awaited<ReturnType<KanbanClient['records']>>,conversations:KanbanRecordConversation[],boardId:string,query:KanbanDecisionQuery,resources?:KanbanRecordResource[],conversationCode?:string) {
    const {attentionTotal,visible}=decisionPageFilter(composeRows(records.items,conversations,query),query);
    const sort=query.sort??DEFAULT_DECISION_SORT;
    let collator: Intl.Collator|undefined;
    try{collator=query.locale?new Intl.Collator(query.locale,{numeric:true,sensitivity:'base'}):undefined;}catch{throw new KanbanError('INVALID_DECISION_LOCALE');}
    const labels=sort.startsWith('project-')?projectLabels(visible,resources):undefined;
    visible.sort((a,b)=>compareDecisionRows(a,b,sort,labels,collator));
    const limit=query.limit??DEFAULT_DECISION_PAGE_SIZE;
    const fingerprint=query.cursor||visible.length>limit?decisionFingerprint(boardId,query,records.revision,visible,labels):undefined;
    const offset=cursorOffset(query.cursor,fingerprint);
    const decisionRows=visible.slice(offset,offset+limit),items=decisionRows.flatMap(row=>row.kind==='record'?[row.value]:[]);
    return {revision:records.revision,total:visible.length,items,decisionRows,attentionTotal,conversationCode,
        conversationSignature:conversationCode?undefined:sha256HexSync(JSON.stringify(conversations)),
        ...(offset+limit<visible.length?{nextCursor:JSON.stringify({fingerprint,offset:offset+limit})}:{})};
}
function decisionFingerprint(boardId:string,query:KanbanDecisionQuery,revision:number,rows:KanbanDecisionRow[],label?:(row:KanbanDecisionRow)=>string) {
    const order=rows.map(row=>{
        const {state,lastActivityAt}=decisionRowState(row);
        return [row.kind,row.value.id,state,row.value.createdAt,lastActivityAt,row.kind==='record'?row.value.archivedAt:null,label?.(row)];
    });
    const {limit,locale,resource,search,resources,states,sort,includeArchived,attentionOnly,archived,recurring}=query;
    const scope=[boardId,limit??DEFAULT_DECISION_PAGE_SIZE,locale??null,resource??null,search??'',resources??[],states??[],
        sort??DEFAULT_DECISION_SORT,!!includeArchived,!!attentionOnly,!!archived,!!recurring,revision,order];
    return sha256HexSync(JSON.stringify(scope));
}
function cursorOffset(cursor:string|undefined,fingerprint:string|undefined):number {
    if(!cursor)return 0;
    let saved;try{saved=JSON.parse(cursor);}catch{throw new KanbanError('CURSOR_STALE');}
    if(!saved||saved.fingerprint!==fingerprint||!Number.isSafeInteger(saved.offset)||saved.offset<0)throw new KanbanError('CURSOR_STALE');
    return saved.offset;
}
const referenceKey=({system,id}:{system:string;id:string})=>JSON.stringify([system,id]);
function projectLabels(rows:KanbanDecisionRow[],resources:KanbanRecordResource[]=[]):(row:KanbanDecisionRow)=>string {
    const catalog=new Map<string,string>();
    for(const {reference,label} of resources){
        const key=referenceKey(reference);
        if(!catalog.has(key))catalog.set(key,label);
    }
    const labels=new Map(rows.map(row=>[row,projectLabel(row,catalog)]));
    return row=>labels.get(row)??'';
}
function projectLabel(row:KanbanDecisionRow,catalog:Map<string,string>):string {
    const references=row.kind==='record'?row.value.externalRefs??[]:row.value.resources??[];
    const keys=references.map(referenceKey),primary=row.kind==='conversation'&&row.value.primaryResource?referenceKey(row.value.primaryResource):undefined;
    if(primary&&keys.includes(primary))keys.unshift(primary);
    return [...new Set(keys.map(key=>catalog.get(key)).filter((label):label is string=>!!label))].join('、');
}
