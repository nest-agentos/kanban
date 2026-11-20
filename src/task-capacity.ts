import type {KanbanPrincipal,KanbanDispatch,KanbanItem,KanbanTaskSlotObservation} from './contracts';
import type {KanbanState} from './ports';
import {assigneeKey,principalKey} from './identity';
import {limits} from './planning';
import {requireValue} from './rules';

function waitingTask(item:KanbanItem,dispatch:KanbanDispatch):boolean {
    return item.owner?.token===dispatch.fence&&!!item.issues?.some(issue=>issue.attemptId===dispatch.id&&!issue.resolvedBy);
}
export function taskSlotAvailable(item:KanbanItem,dispatch:KanbanDispatch):boolean {
    return dispatch.outcome==='running'&&dispatch.taskSlot?.waiting===true&&!dispatch.taskSlot.reserved&&waitingTask(item,dispatch);
}
export function requireTaskCapacity(state:KanbanState,item:KanbanItem,principal:KanbanPrincipal,transfer=false):void {
    const {board}=state,key=principalKey(principal),worker=board.automation?.worker,max=board.executionControl?.maxConcurrentTasks;
    const byId=new Map(board.items.map(row=>[row.id,row]));
    const parked=new Set(Object.values(state.workflow?.dispatches??{}).filter(dispatch=>{
        const owner=byId.get(dispatch.itemId);
        return owner&&taskSlotAvailable(owner,dispatch);
    }).map(dispatch=>dispatch.itemId));
    const active=board.items.filter(row=>row.status==='claimed'&&!parked.has(row.id));
    const review=()=>board.items.filter(row=>row.status==='review');
    const global=max===undefined&&board.policy.maxInProgress!==undefined?[...active,...review()]:active;
    const isWorker=!!worker&&key===principalKey(worker);
    const assigned=(max!==undefined&&isWorker)||board.policy.maxInProgressPerAssignee===undefined&&board.policy.maxInProgressPerAgent===undefined
        ?active:[...active,...review()];
    if(!transfer)requireValue(global.length<(max??limits(state).inProgress),'WIP_LIMIT');
    const personal=(isWorker?max:undefined)??limits(state).perAssignee;
    requireValue(assigned.filter(row=>row.id!==item.id&&row.owner&&assigneeKey(row.owner)===key).length<personal,
        principal.kind==='agent'?'AGENT_WIP_LIMIT':'ASSIGNEE_WIP_LIMIT');
}
export function selectTaskSlot(item:KanbanItem,dispatch:KanbanDispatch,next:KanbanTaskSlotObservation|undefined):KanbanDispatch['taskSlot'] {
    const current=dispatch.taskSlot;
    if(!next)return current;
    requireValue(Number.isSafeInteger(next.revision)&&next.revision>0&&typeof next.waiting==='boolean','INVALID_TASK_SLOT');
    if(!current&&!next.waiting)return;
    if(current&&(next.revision<current.revision||next.revision===current.revision&&current.reserved))return current;
    return {revision:next.revision,waiting:next.waiting&&waitingTask(item,dispatch)};
}
