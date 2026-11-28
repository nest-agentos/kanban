import {kanbanTaskType,kanbanAttentionRank,kanbanColumnStatus} from './contracts';
import type {KanbanItemQuery,KanbanItemSummary,KanbanTaskGroup} from './contracts';

/** Resolve ownership before pagination so a child cannot orphan its manager. */
export function managementRoots(matches:KanbanItemSummary[],all:KanbanItemSummary[]):KanbanItemSummary[] {
    const byId=new Map(all.filter(row=>row.deletedAt===undefined&&row.archivedAt===undefined).map(row=>[row.id,row]));
    return [...new Map(matches.map(row=>{const root=managementOwner(row,byId);return [root.id,root] as const;})).values()];
}
function managementOwner(item:KanbanItemSummary,byId:Map<string,KanbanItemSummary>):KanbanItemSummary {
    let current=item,owner=item;const seen=new Set([item.id]);
    while(current.planning.parentId){
        const parent=byId.get(current.planning.parentId);if(!parent||seen.has(parent.id))break;
        seen.add(parent.id);if(kanbanTaskType(parent)==='coordination')owner=parent;current=parent;
    }
    return owner;
}
export function managementGroups(roots:KanbanItemSummary[],all:KanbanItemSummary[],preferred?:Set<string>,filtered=false):KanbanTaskGroup[] {
    const live=all.filter(row=>row.deletedAt===undefined&&row.archivedAt===undefined);
    const byId=new Map(live.map(row=>[row.id,row])),children=new Map<string,KanbanItemSummary[]>();
    for(const row of live){
        if(['completed','cancelled'].includes(row.task?.phase??row.status)||filtered&&!preferred?.has(row.id))continue;
        const owner=managementOwner(row,byId);if(owner.id===row.id)continue;
        const rows=children.get(owner.id)??[];rows.push(row);children.set(owner.id,rows);
    }
    return roots.filter(row=>kanbanTaskType(row)==='coordination').map(row=>{
        const items=children.get(row.id)??[];
        return {parentId:row.id,total:items.length,items:preview(items,isPlanningPool(row),preferred)};
    });
}

/** Preserve other columns' positions in the shared page while ordering planning cards by number. */
export function planningPoolOrder(rows:KanbanItemSummary[]):KanbanItemSummary[] {
    const planning=rows.filter(isPlanningPool).sort(compareItemNumbers);
    let index=0;
    return rows.map(row=>isPlanningPool(row)?planning[index++]:row);
}

function isPlanningPool(row:KanbanItemSummary):boolean {
    return kanbanColumnStatus(row)==='backlog';
}

export function compareItemNumbers(a:KanbanItemSummary,b:KanbanItemSummary):number {
    return (a.number??Infinity)-(b.number??Infinity)||0;
}

function preview(items:KanbanItemSummary[],planning:boolean,preferred?:Set<string>):KanbanItemSummary[] {
    const selected=items.sort((a,b)=>Number(preferred?.has(b.id)??false)-Number(preferred?.has(a.id)??false)
        ||(planning?compareItemNumbers(a,b):0)||kanbanAttentionRank(a)-kanbanAttentionRank(b)
        ||a.planning.priority-b.planning.priority||a.createdAt-b.createdAt||a.id.localeCompare(b.id)).slice(0,6);
    return planning?selected.sort(compareItemNumbers):selected;
}

export function managementGrouping(query:KanbanItemQuery):boolean {
    return query.groupBy==='management'&&!['archive','closed','ended'].includes(query.view??'all');
}
