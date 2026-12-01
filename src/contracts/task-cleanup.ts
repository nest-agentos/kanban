import type {KanbanDispatch,KanbanItem,KanbanItemSummary,KanbanWorkflowState} from './index';
type Item=Pick<KanbanItem,'id'|'status'>&Partial<Pick<KanbanItem,'restartPending'|'repairPending'|'deletedAt'|'analysis'|'control'|'launch'|'planning'>>;
type Related=Pick<KanbanItemSummary,'id'|'status'>&Partial<KanbanItemSummary>;
export interface TaskRelations {
    items: ReadonlyMap<string, Related>;
    children: ReadonlyMap<string, Related[]>;
    dispatches: ReadonlyMap<string, KanbanDispatch[]>;
}

export function taskRelations(workflow:KanbanWorkflowState|undefined,related:Related[]):TaskRelations {
    const items=new Map<string,Related>(),children=new Map<string,Related[]>(),dispatches=new Map<string,KanbanDispatch[]>();
    for(const row of related){
        if(!items.has(row.id))items.set(row.id,row);
        const parent=row.planning?.parentId;
        if(parent!==undefined)append(children,parent,row);
    }
    for(const row of Object.values(workflow?.dispatches??{}))append(dispatches,row.itemId,row);
    return {items,children,dispatches};
}

function append<T>(groups:Map<string,T[]>,key:string,value:T):void {
    const group=groups.get(key);
    if(group)group.push(value);
    else groups.set(key,[value]);
}

/** Only durable terminal evidence permits cleanup; idle or missing sessions are insufficient. */
export function taskCleanupAllowed(item:Item,workflow?:KanbanWorkflowState,related:Related[]=[],seen=new Set<string>()):boolean {
    return taskCleanupWithRelations(item,taskRelations(workflow,related),seen);
}

export function taskCleanupWithRelations(item:Item,relation:TaskRelations,seen=new Set<string>()):boolean {
    if(seen.has(item.id))return false;seen=new Set(seen).add(item.id);
    if(item.deletedAt!==undefined||item.restartPending||item.repairPending)return false;
    if(['completed','cancelled'].includes(item.status))return true;
    if(item.control&&!(item.control.action==='cancel'&&item.control.state==='cancelled'))return false;
    if(item.analysis&&['analyzing','unknown'].includes(item.analysis.state))return false;
    const children=(relation.children.get(item.id)??[]).filter(row=>!row.deletedAt);
    if(children.some(child=>!taskCleanupWithRelations(child,relation,seen)))return false;
    const dispatches=relation.dispatches.get(item.id)??[];
    if(dispatches.some(row=>['prepared','running','unknown','succeeded'].includes(row.outcome)))return false;
    if(item.planning?.execution==='children')return true;
    if(['claimed','review'].includes(item.status)||item.launch?.admittedAt!==undefined)
        return dispatches.length>0&&dispatches.every(row=>['failed','cancelled','rejected','accepted'].includes(row.outcome));
    return true;
}
