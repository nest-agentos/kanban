import {expect,it,vi} from 'vitest';
import {createBoardState} from '../src/board';
import {queryItems} from '../src/queries';
import {querySessionItems} from '../src/session-activity-query';
import {managementGroups} from '../src/query-groups';
import {summary} from '../src/planning';
import {reduce} from '../src/reducer';
import type {KanbanItem,KanbanService} from '../src/contracts';

function item(id:string,extra:Partial<KanbanItem>={}):KanbanItem {
    return {id,title:id,responsibility:'Work',acceptance:'Verified',status:'open',revision:1,createdAt:1,updatedAt:1,readyAt:1,workUnits:0,participants:[],
        planning:{kind:'task',priority:2,dependencies:[],references:[]},...extra};
}
function fixture(){
    const state=createBoardState({id:'board',title:'Board',scope:{kind:'system'},members:[{kind:'human',id:'owner',responsibility:'Manage',roles:['coordinator']}]},{kind:'human',id:'owner'},1);
    const manager=item('manager',{purpose:'planning',planning:{kind:'task',execution:'children',priority:2,dependencies:[],references:[]}});
    const children=Array.from({length:10},(_,index)=>item('child-'+index,{planning:{kind:'task',parentId:'manager',priority:2,dependencies:[],references:[]}}));
    children[8].blocked={reason:'WORKSPACE_INPUT_REQUIRED',at:1};children[9].status='completed';
    state.board.items=[manager,...children,item('standalone')];return {state,manager,children};
}
it('paginates management roots, includes planning tasks and bounds unfinished previews with attention first',()=>{
    const f=fixture(),page=queryItems(f.state,{view:'all',groupBy:'management',limit:1},undefined,2);
    expect(page.total).toBe(2);expect(page.items[0]).toMatchObject({id:'manager',taskType:'coordination',task:{phase:'waiting-input'}});
    expect(page.groups?.[0]).toMatchObject({parentId:'manager',total:9});expect(page.groups?.[0].items).toHaveLength(6);
    expect(page.groups?.[0].items[0].id).toBe('child-8');expect(page.groups?.[0].items.some(row=>row.id==='child-9')).toBe(false);
    const next=queryItems(f.state,{view:'all',groupBy:'management',limit:1,cursor:page.nextCursor},undefined,2);
    expect(next.items.map(row=>row.id)).toEqual(['standalone']);
});
it('retains the manager for child search and phase filters and places aggregate progress in the active view',()=>{
    const f=fixture();
    for(const filters of [{search:'child-8'},{phase:'waiting-input' as const},{view:'in-progress' as const}]){
        const page=queryItems(f.state,{view:'all',groupBy:'management',...filters},undefined,2);
        expect(page.items.map(row=>row.id)).toEqual(['manager']);expect(page.groups?.[0].items[0].id).toBe('child-8');
    }
    expect(queryItems(f.state,{view:'all',parentId:'manager',limit:1},undefined,2).attentionItems?.[0].id).toBe('child-8');
    expect(()=>queryItems(f.state,{groupBy:'invalid'} as never)).toThrow('INVALID_GROUPING');
});
it('preserves management identity after planning finishes and tags task event streams',()=>{
    const f=fixture();delete f.manager.purpose;delete f.manager.planning!.execution;
    let state=reduce(f.state,{type:'mark-planning',itemId:'manager'},{kind:'human',id:'owner'},'mark',2,'token');
    state=reduce(state,{type:'finish-planning',itemId:'manager'},{kind:'human',id:'owner'},'finish',3,'token');
    expect(state.board.items[0].taskType).toBe('coordination');expect(state.board.items[0].purpose).toBeUndefined();
    expect(state.events.find(event=>event.kind==='finish-planning')?.taskType).toBe('coordination');
});
it('projects preview activity in one batch and retains managers when a matching Session is outside the default preview',async()=>{
    const f=fixture(),query=vi.fn(async(_id:string,input:any)=>queryItems(f.state,input,undefined,2));
    const core={query} as unknown as KanbanService;
    const project=vi.fn(async(rows:any[])=>rows.map(row=>({...row,...(row.id==='child-7'?{execution:{sessionId:'original',resourceId:'/native/original',state:'running',stale:false,recent:true}}:{})})));
    await querySessionItems(core,'board',{view:'all',groupBy:'management'},project);
    expect(project).toHaveBeenCalledTimes(1);expect(project.mock.calls[0][0].length).toBe(8);
    const filtered=await querySessionItems(core,'board',{view:'all',groupBy:'management',execution:'running',search:'child-7'},project);
    expect(filtered.total).toBe(1);expect(filtered.items[0].id).toBe('manager');
    expect(filtered.groups?.[0].parentId).toBe('manager');expect(filtered.groups?.[0].items[0]).toMatchObject({id:'child-7',execution:{resourceId:'/native/original'}});
});

it('keeps closed and archive views flat instead of promoting a completed child into an active manager',()=>{
 const f=fixture(),closed=queryItems(f.state,{view:'closed',groupBy:'management'},undefined,2);
 expect(closed.items.map(row=>row.id)).toEqual(['child-9']);expect(closed.groups).toBeUndefined();
});

it('keeps a closed plan active while its delivery is pending and preserves the completed child',()=>{
 const f=fixture();
 f.manager.status='completed';
 const delivery=new Map([['manager',{phase:'waiting-dependency' as const,reason:'DELIVERY_WAITING_FOR_TARGET'}]]);
 const active=queryItems(f.state,{view:'in-progress',phase:'waiting-dependency'},undefined,2,delivery);
 expect(active.items).toMatchObject([{id:'manager',task:{phase:'waiting-dependency',cleanupAllowed:false,reason:'DELIVERY_WAITING_FOR_TARGET'}}]);
 expect(queryItems(f.state,{view:'closed'},undefined,2,delivery).items.map(row=>row.id)).toEqual(['child-9']);
 expect(queryItems(f.state,{view:'closed'},undefined,2).items.map(row=>row.id)).toContain('manager');
 expect(f.manager.status).toBe('completed');
});

it('sorts numbered children numerically before paging and keeps unnumbered children at the end',()=>{
    const f=fixture();
    f.state.board.items=[f.manager,{...f.children[0],number:2},{...f.children[1],number:12},f.children[2],
        {...f.children[3],number:19},{...f.children[4],number:5}];
    const options={view:'all',parentId:'manager',sort:'number-desc',limit:2} as const;
    const first=queryItems(f.state,options);
    const second=queryItems(f.state,{...options,cursor:first.nextCursor});
    const third=queryItems(f.state,{...options,cursor:second.nextCursor});
    expect(first.items.map(row=>row.number)).toEqual([19,12]);
    expect(second.items.map(row=>row.number)).toEqual([5,2]);
    expect(third.items.map(row=>row.id)).toEqual(['child-2']);
    expect(()=>queryItems(f.state,{view:'all',parentId:'manager',cursor:first.nextCursor})).toThrow('CURSOR_SCOPE_MISMATCH');
    expect(queryItems(f.state,{view:'all',parentId:'manager'}).items[0].number).toBe(2);
});

it('pages planning cards by ascending task number and previews only unfinished children',()=>{
    const f=fixture();
    for(const [index,number] of [19,2,12,8,7,14,5,17,6,4].entries())f.children[index].number=number;
    f.children[7].status='cancelled';
    delete f.children[8].blocked;
    const manager={...f.manager,status:'backlog' as const,taskType:'coordination' as const,number:12,sessionIds:[]};
    const root=summary(manager),active=f.children.map(summary);
    const page=managementGroups([root],[root,...active])[0];
    expect(page.total).toBe(8);
    expect(page.items.map(row=>row.number)).toEqual([2,5,6,7,8,12]);
    f.state.board.items=[manager,item('new',{number:19,status:'backlog'}),item('old',{number:2,status:'backlog'})];
    const query={view:'all',groupBy:'management',limit:2} as const;
    const first=queryItems(f.state,query);
    expect(first.items.map(row=>row.number)).toEqual([2,12]);
    expect(queryItems(f.state,{...query,cursor:first.nextCursor}).items.map(row=>row.number)).toEqual([19]);
});

it('keeps unfinished children above terminal children with numeric ordering across page boundaries',()=>{
    const f=fixture();
    f.state.board.items=[f.manager,{...f.children[0],number:12},{...f.children[1],number:2,status:'completed'},
        {...f.children[2],number:5},{...f.children[3],number:10,status:'cancelled'},{...f.children[4],number:19},f.children[5]];
    const query={view:'all',parentId:'manager',sort:'unfinished-number-asc',limit:3} as const;
    const first=queryItems(f.state,query);
    const second=queryItems(f.state,{...query,cursor:first.nextCursor});
    expect(first.items.map(row=>row.number)).toEqual([5,12,19]);
    expect(second.items.map(row=>row.number)).toEqual([undefined,2,10]);
    expect(second.items.map(row=>row.status)).toEqual(['open','completed','cancelled']);
});
