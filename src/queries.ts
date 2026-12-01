import {managementRoots,managementGroups,managementGrouping,planningPoolOrder,compareItemNumbers} from './query-groups';
import {kanbanColumnStatus,kanbanTaskType,kanbanAttentionRank,kanbanTaskListState,kanbanTaskListViews} from './contracts';
import {createTaskProjector} from './contracts/task-projection';
import {kanbanReference} from './contracts';
import type {KanbanItemPage, KanbanItemQuery, KanbanItemSummary, KanbanOverview,KanbanProgress,KanbanTaskProjection} from './contracts';
import type {KanbanState} from './ports';
import {requireValue} from './rules';
import {executable} from './configuration';
import {catalog, limits, summary, terminal} from './planning';
import {emptyTaskProgress,addTaskProgress,taskProgress} from './task-progress';
import {sha256HexSync} from './utils';

export function applyDeliveryPhase(task:KanbanTaskProjection,delivery?:Pick<KanbanTaskProjection,'phase'|'reason'>):KanbanTaskProjection {
    if(!delivery||task.phase!=='completed')return task;
    const {completion:_,...current}=task;
    return {...current,...delivery,cleanupAllowed:false,actions:task.actions.filter(action=>action!=='delete')};
}
export function queryItems(state: KanbanState, query: KanbanItemQuery = {}, all = catalog(state), now = Date.now(), delivery?:ReadonlyMap<string,Pick<KanbanTaskProjection,'phase'|'reason'>>): KanbanItemPage {
    const {cursor, limit = 50, ...filters} = query;
    validateQuery(query,limit,filters);
    const fingerprint = JSON.stringify(Object.fromEntries(Object.entries({...filters, view: filters.view ?? 'ready'}).sort(([a], [b]) => a.localeCompare(b)))), revision = state.board.revision;
    const project=createTaskProjector(state.workflow,now,all);
    const projected=new Map<KanbanItemSummary,KanbanItemSummary>();
    const task=(item:KanbanItemSummary)=>{
        const existing=projected.get(item);
        if(existing)return existing;
        const value={...item,task:applyDeliveryPhase(project(item),delivery?.get(item.id))};
        projected.set(item,value);projected.set(value,value);
        return value;
    };
    const grouped=managementGrouping(query),view=filters.view??'ready',base=all.filter(item=>matchesQuery(item,filters,state.board));
    const needsPhase=grouped||filters.phase!==undefined||view!=='all'&&view!=='archive';
    const selected=(needsPhase?base.map(task):base).filter(item=>(!filters.phase||item.task?.phase===filters.phase)&&matchesView(item,view));
    const withTasks=grouped?all.map(task):all;
    const ordered=(grouped?managementRoots(selected,withTasks):selected).sort(itemOrder(query));
    const matches=grouped?planningPoolOrder(ordered):ordered;
    const deliveryRevision=delivery?.size?sha256HexSync(JSON.stringify([...delivery].sort(([a],[b])=>a.localeCompare(b)))):undefined;
    const start=queryPageStart(cursor,matches,fingerprint,revision,deliveryRevision);
    const page=matches.slice(start,start+limit);
    const pageItems=needsPhase?page:page.map(task);
    const progress=progressByParent(state,all,task,grouped?undefined:new Set(page.map(item=>item.id)));
    const enrich=(item:KanbanItemSummary)=>({...item,taskType:kanbanTaskType(item),...(progress.has(item.id)?{progress:progress.get(item.id)}:{})});
    const items=pageItems.map(enrich),filteredGroup=kanbanTaskListViews.some(view=>view===query.view);
    return {revision,boardNumber:state.board.number,total:matches.length,items,...(grouped?{groups:managementGroups(items,withTasks.map(enrich),new Set(selected.map(row=>row.id)),filteredGroup)}:{}),...parentProjection(query.parentId,all,matches,task),...(start+items.length<matches.length?
        {nextCursor:JSON.stringify({revision,after:items.at(-1)!.id,filter:fingerprint,deliveryRevision})}:{})};
}

function parentProjection(parentId:string|undefined,all:KanbanItemSummary[],matches:KanbanItemSummary[],project:(item:KanbanItemSummary)=>KanbanItemSummary) {
    if(!parentId)return;
    const parent=all.find(item=>item.id===parentId);
    const tasks=matches.map(project);
    return {progress:childProgress(tasks),attentionItems:tasks.filter(item=>['waiting-input','error','unknown','review'].includes(item.task?.phase??'')),
        parentTask:parent?project(parent).task:undefined};
}
function validateQuery(query:KanbanItemQuery,limit:number,filters:KanbanItemQuery):void {
    requireValue(query.groupBy===undefined||query.groupBy==='management','INVALID_GROUPING');
    requireValue(!query.groupBy||!query.parentId,'INVALID_GROUPING');
    requireValue(query.sort===undefined||!!query.parentId&&['number-desc','unfinished-number-asc'].includes(query.sort),'INVALID_SORT');
    requireValue(Number.isSafeInteger(limit) && limit >= 1 && limit <= 200, 'INVALID_PAGE_SIZE');
    requireValue(['ready', 'backlog', 'in-progress', 'review', 'closed', 'proposed', 'archive', 'all', ...kanbanTaskListViews].includes(query.view ?? 'ready'), 'INVALID_VIEW');
    for (const field of ['area', 'milestone', 'parentId', 'kind', 'sessionId', 'search', 'restartedFrom'] as const) if (filters[field] !== undefined) requireValue(typeof filters[field] === 'string' && filters[field]!.length <= 256, 'INVALID_FILTER');
    if(filters.ids!==undefined)requireValue(Array.isArray(filters.ids)&&filters.ids.length<=200&&filters.ids.every(id=>typeof id==='string'&&id.length>0&&id.length<=256),'INVALID_FILTER');
    if (filters.reference) requireValue(typeof filters.reference.system === 'string' && typeof filters.reference.id === 'string' && filters.reference.system.length <= 256 && filters.reference.id.length <= 256, 'INVALID_REFERENCE_FILTER');
}
function queryPageStart(cursor:string|undefined,matches:KanbanItemSummary[],fingerprint:string,revision:number,deliveryRevision?:string):number {
    let start = 0;
    if (cursor) {
        requireValue(typeof cursor === 'string' && cursor.length <= 4000, 'INVALID_CURSOR');
        let decoded: {revision: number; after: string; filter: string;deliveryRevision?:string};
        try {decoded = JSON.parse(cursor);} catch {requireValue(false, 'INVALID_CURSOR');}
        requireValue(decoded && decoded.filter === fingerprint, 'CURSOR_SCOPE_MISMATCH');
        requireValue(decoded.revision === revision&&decoded.deliveryRevision===deliveryRevision, 'CURSOR_STALE');
        start = matches.findIndex(i => i.id === decoded.after) + 1; requireValue(start > 0, 'INVALID_CURSOR');
    }
    return start;
}
function order(a: KanbanItemSummary, b: KanbanItemSummary): number {
    return a.planning.priority - b.planning.priority || a.createdAt - b.createdAt || a.id.localeCompare(b.id);
}
function itemOrder(query: KanbanItemQuery): (a: KanbanItemSummary, b: KanbanItemSummary) => number {
    if(query.sort==='number-desc')return (a,b)=>(b.number??0)-(a.number??0)||order(a,b);
    if(query.sort==='unfinished-number-asc')return (a,b)=>Number(terminal(a))-Number(terminal(b))||compareItemNumbers(a,b)||order(a,b);
    if(query.view==='archive')return (a,b)=>(b.archivedAt??0)-(a.archivedAt??0)||a.id.localeCompare(b.id);
    if(query.view==='ended')return endedOrder;
    return query.groupBy==='management'?boardOrder:order;
}
function endedOrder(a:KanbanItemSummary,b:KanbanItemSummary):number {
    return (b.number??0)-(a.number??0)||order(a,b);
}
function boardOrder(a:KanbanItemSummary,b:KanbanItemSummary):number {
    const left=kanbanTaskListState(a)==='ended',right=kanbanTaskListState(b)==='ended';
    return Number(left)-Number(right)||(left?endedOrder(a,b):attentionOrder(a,b));
}
function attentionOrder(a:KanbanItemSummary,b:KanbanItemSummary):number {
    return kanbanAttentionRank(a)-kanbanAttentionRank(b)||order(a,b);
}
function matchesQuery(item: KanbanItemSummary, query: Omit<KanbanItemQuery, 'cursor' | 'limit'>, board: KanbanState['board']): boolean {
    if(query.ids&&!query.ids.includes(item.id))return false;
    if(query.excludePlanning&&item.purpose==='planning')return false;
    if(query.excludeArchived&&item.archivedAt!==undefined)return false;
    if (item.deletedAt !== undefined && !query.includeDeleted) return false;
    if (query.restartedFrom !== undefined && item.restartedFrom !== query.restartedFrom) return false;
    for (const field of ['area', 'milestone', 'parentId', 'kind'] as const) if (query[field] !== undefined && item.planning[field] !== query[field]) return false;
    if (query.reference && !item.externalRefs?.some(r => r.system === query.reference!.system && r.id === query.reference!.id)) return false;
    if (query.sessionId && !item.sessionIds.includes(query.sessionId)) return false;
    if (query.search && !`${kanbanReference(board, item)} ${item.id} ${item.title} ${item.planning.area ?? ''}`.toLowerCase().includes(query.search.toLowerCase())) return false;
    return true;
}
function matchesView(item: KanbanItemSummary, view: KanbanItemQuery['view']): boolean {
    if (view === 'archive') return item.archivedAt !== undefined;
    if (view === 'all') return true;
    if (item.archivedAt !== undefined) return false;
    if(view==='attention')return ['waiting-input','error','unknown','review'].includes(item.task?.phase??'');
    if(view==='active'||view==='not-started'||view==='ended')return kanbanTaskListState(item)===view;
    const status=kanbanColumnStatus(item);
    if (view === 'in-progress') return status === 'claimed' || status === 'review';
    if (view === 'closed') return terminal({status});
    return status === ({ready: 'open', backlog: 'backlog', review: 'review', proposed: 'proposed'} as Record<string, string>)[view!];
}
export function overview(state: KanbanState, now: number, items = state.board.items.map(summary)): KanbanOverview {
    items=items.filter(item=>item.deletedAt===undefined&&item.purpose!=='planning');
    const count = (status: string) => items.filter(i => i.status === status).length;
    const age = state.board.policy.backlogReviewMs;
    return {revision: state.board.revision, visible: items.length, active: items.filter(i => !terminal(i)).length, archived: state.archiveIndex?.length ?? 0, ready: count('open'),
        inProgress: count('claimed') + count('review'), backlog: count('backlog'), proposed: count('proposed'),
        closed: count('completed') + count('cancelled'), dueForReview: age ? items.filter(i => i.status === 'backlog' && now - i.updatedAt >= age).length : 0,
        limits: limits(state)};
}

function progressByParent(state:KanbanState,all:KanbanItemSummary[],project:(item:KanbanItemSummary)=>KanbanItemSummary,
    targets?:ReadonlySet<string>):Map<string,KanbanProgress> {
    const byId = new Map(all.map(i => [i.id, i]));
    const result = new Map<string,KanbanProgress>();
    for (const item of all.filter(i => executable(state.board, i))) {
        let parent=item.planning.parentId;const seen=new Set<string>();
        while (parent && !seen.has(parent)) {
            seen.add(parent);
            if(!targets||targets.has(parent)){
                const progress=result.get(parent)??emptyTaskProgress();
                addTaskProgress(progress,project(item).task?.phase);
                result.set(parent,progress);
            }
            parent=byId.get(parent)?.planning.parentId;
        }
    }
    return result;
}

function childProgress(items:KanbanItemSummary[]):import('./contracts/planning').KanbanProgress {
    return taskProgress(items.map(item=>item.task?.phase));
}

export {order as compareKanbanItems};
