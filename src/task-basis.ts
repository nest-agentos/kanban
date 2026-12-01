import type {KanbanDispatch,KanbanItem} from './contracts';
import type {KanbanReadView,KanbanState} from './ports';
import type {KanbanSeqChange} from './storage-ports';

interface TaskBasis {children?:true;dispatches?:KanbanDispatch[]}

export const basisKey=(board:string,id:string):string=>`task-basis/${encodeURIComponent(board)}/${encodeURIComponent(id)}`;

export function taskBasisRows(state:KanbanState,items:KanbanReadView['items']|KanbanState['board']['items']=state.board.items):Record<string,string> {
    const groups=new Map<string,TaskBasis>();
    const group=(id:string)=>{
        let basis=groups.get(id);
        if(!basis){basis={};groups.set(id,basis);}
        return basis;
    };
    for(const item of [...items,...state.archiveIndex??[]]){
        const parent=item.planning?.parentId;
        if(parent)(group(parent)).children=true;
    }
    for(const dispatch of Object.values(state.workflow?.dispatches??{}))
        (group(dispatch.itemId).dispatches??=[]).push(dispatch);
    return Object.fromEntries([...groups].map(([id,basis])=>[basisKey(state.board.id,id),JSON.stringify(basis)]));
}

export function taskBasisChanges(before:Record<string,string>,after:Record<string,string>):KanbanSeqChange[] {
    const changes:KanbanSeqChange[]=[];
    for(const [key,value] of Object.entries(after))if(before[key]!==value)changes.push({action:'set',key,value});
    for(const key of Object.keys(before))if(!(key in after))changes.push({action:'delete',key});
    return changes;
}

export function scopedTaskWorkflow(item:KanbanItem,raw:string|null) {
    const basis:TaskBasis=raw===null?{}:JSON.parse(raw);
    if(basis.children||item.planning?.execution==='children'||item.planning?.dependencies.length||item.repairPending)return;
    const dispatches=Object.fromEntries((basis.dispatches??[]).map(row=>[row.id,row]));
    return {dispatches,plans:{},ready:[],completedPlans:[]};
}
