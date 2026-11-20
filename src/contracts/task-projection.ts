import {taskCleanupAllowed} from './task-cleanup';
import {FORMAL_VERIFICATION_REQUIRED,SOURCE_HANDOFF_PENDING} from './verification';
import type {KanbanDispatch,KanbanItem,KanbanItemSummary,KanbanWorkflowState,KanbanTaskProjection,KanbanTaskPhase} from './index';

type Item=Pick<KanbanItem,'acceptanceResult'|'repairPending'|'executionEpoch'|'restartPending'|'deletedAt'|'id'|'status'|'createdAt'|'launch'|'analysis'|'control'|'issues'|'blocked'|'externalRefs'|'planning'>&Pick<KanbanItemSummary,'executionCheckWaivers'>;
type Related=Pick<KanbanItemSummary,'id'|'status'>&Partial<KanbanItemSummary>;
type Fact={phase:KanbanTaskPhase;reason?:string;reasonDetail?:string;waitRevision?:number;actions?:KanbanTaskProjection['actions']};
export const TASK_START_DELAY_MS=300000;
export function taskStartAt(item:Pick<Item,'createdAt'|'launch'>):number {return item.launch?.startAt??item.createdAt+TASK_START_DELAY_MS;}
export function taskEditing(item:Pick<Item,'launch'>,now:number):boolean {return item.launch?.editing?.persistent===true||(item.launch?.editing?.expiresAt??0)>now;}
export function taskDue(item:Item,now:number):boolean {
    return !item.restartPending&&!taskEditing(item,now)&&!item.blocked&&(!item.control || item.control.action === 'resume' && item.control.state === 'resumed')
        &&(item.launch?.requestedAt!==undefined||item.launch?.mode!=='manual'&&taskStartAt(item)<=now);
}
/** Ordered evidence projection shared by storage queries, CLI and UI. Session idle never proves acceptance. */
export function projectKanbanTask(item:Item,workflow?:KanbanWorkflowState,now=Date.now(),all:Related[]=[]):KanbanTaskProjection {
    const dispatch=Object.values(workflow?.dispatches??{}).filter(d=>d.itemId===item.id&&d.executionEpoch===item.executionEpoch).sort((a,b)=>b.attempt-a.attempt)[0];
    const fact=(item.restartPending?{phase:'cancelling' as const,reason:'DEPENDENCY_RESTART_PENDING',actions:[]}:undefined)??terminalFact(item)??controlFact(item)??repairFact(item,all)??issueFact(item,dispatch)??failureFact(item,dispatch)??executionFact(item,dispatch)??analysisFact(item)??groupFact(item,workflow,now,all)??waitingFact(item,now,all,workflow);
    const extra: KanbanTaskProjection['actions'] = [];
    if (!['completed','cancelled'].includes(item.status) && item.control?.action !== 'cancel') {
        if (!fact.actions?.includes('cancel')) extra.push('cancel');
        if (item.status !== 'review' && !fact.actions?.includes('pause') && !fact.actions?.includes('resume') && (dispatch?.controlCapabilities?.pause === 'boundary' || !dispatch)) extra.push('pause');
    }
    return {...fact,...(fact.phase==='completed'?{completion:completionOutcome(item,all)}:{}),cleanupAllowed:taskCleanupAllowed(item,workflow,all as KanbanItemSummary[]),startAt:taskStartAt(item),dispatchId:dispatch?.id,sessionId:dispatch?.executionSessionId,
        actions:item.deletedAt === undefined ? [...fact.actions??[],...extra,...(item.planning?.execution==='children'||dispatch||item.launch?.admittedAt!==undefined||['claimed','review','completed'].includes(item.status)?['fix' as const]:[]),...(dispatch?.executionSessionId?['open-session' as const]:[])].filter(action=>item.planning?.execution!=='children'||['cancel','delete','fix',...(item.planning?.coordination?['pause','resume']:[])].includes(action)) : []};
}
function terminalFact(item:Item):Fact|undefined {
    if(item.status==='completed'||item.status==='cancelled')return {phase:item.status,actions:['delete']};
    if(item.control?.action==='cancel')return {phase:item.control.state==='failed'?'error':item.control.state==='unknown'?'unknown':'cancelling',reason:item.control.code,actions:item.control.state==='failed'?['cancel']:[]};
    if(item.status==='review')return {phase:'review',actions:['review']};
}
function issueFact(item:Item,dispatch?:KanbanDispatch):Fact|undefined {
    const pending=item.issues?.filter(i=>(!item.executionEpoch||!!dispatch)&&!i.resolvedBy&&(!dispatch||i.attemptId===dispatch.id))??[];
    const issue=pending.find(row=>row.type==='error'&&!row.deferredChecks)??pending.find(row=>!row.deferredChecks)??pending[0];
    if(issue?.deferredChecks&&issue.handler==='parent'&&item.planning?.parentId){
        if(dispatch?.taskSlot?.waiting===false)return {phase:'running'};
        return {phase:'waiting-input',reason:SOURCE_HANDOFF_PENDING,...(dispatch?.taskSlot?.waiting?{waitRevision:dispatch.taskSlot.revision}:{})};
    }
    if(issue?.deferredChecks)return {phase:'waiting-input',reason:FORMAL_VERIFICATION_REQUIRED,reasonDetail:issue.summary,actions:['resolve']};
    if(issue)return {phase:issue.type==='clarification'?'waiting-input':'error',reason:issue.id,...(issue.summary?{reasonDetail:issue.summary}:{}),actions:['resolve']};
}
function controlFact(item:Item):Fact|undefined {
    const control=item.control;if(!control)return;
    const reason=control.code;
    if(control.state==='unknown')return {phase:'unknown',reason};
    if(control.state==='failed')return {phase:'error',reason,actions:['resume']};
    if(control.action==='pause')return {phase:control.state==='paused'?'paused':'pausing',reason,actions:['resume']};
    if(['requested','accepted'].includes(control.state))return {phase:'resuming',reason};
}
function failureFact(item:Item,dispatch?:KanbanDispatch):Fact|undefined {
    if(dispatch?.outcome==='unknown'||item.analysis?.state==='unknown')return {phase:'unknown',reason:dispatch?.code??item.analysis?.code};
    if(dispatch&&['failed','cancelled','rejected'].includes(dispatch.outcome))return {phase:'error',reason:dispatch.code??dispatch.outcome};
    if(item.analysis?.state==='failed')return {phase:'error',reason:item.analysis.code};
}
function executionFact(item:Item,dispatch?:KanbanDispatch):Fact|undefined {
    if(item.blocked)return {phase:['WORKSPACE_INPUT_REQUIRED',FORMAL_VERIFICATION_REQUIRED].includes(item.blocked.reason)?'waiting-input':'error',reason:item.blocked.reason};
    if(dispatch?.outcome==='prepared')return {phase:'preparing'};
    if(dispatch?.outcome==='running'||item.status==='claimed')return {phase:'running',actions:dispatch?.controlCapabilities?.pause==='boundary'?['pause']:[]};
}
function waitingFact(item:Item,now:number,all:Related[],workflow?:KanbanWorkflowState):Fact {
    const analysis=analysisFact(item);if(analysis)return analysis;
    const dependency=item.planning?.dependencies.find(id=>all.find(i=>i.id===id)?.status!=='completed');
    if(dependency)return {phase:'waiting-dependency',reason:dependencyReason(dependency,all,workflow)+':'+dependency,actions:item.launch?.admittedAt===undefined?['edit','cancel']:[]};
    if(item.planning?.execution==='children')return {phase:'waiting-dependency',reason:'CHILDREN_UNFINISHED',actions:[]};
    if(taskEditing(item,now))return {phase:'waiting-start',reason:'EDIT_LEASE_ACTIVE'};
    if(item.launch?.admittedAt!==undefined)return {phase:'queued'};
    return {phase:taskDue(item,now)?'queued':'waiting-start',reason:item.launch?.mode==='manual'?'MANUAL_START_REQUIRED':taskDue(item,now)?'ADMISSION_PENDING':'START_AT_PENDING',actions:['run','edit','pause','cancel']};
}
function analysisFact(item:Item):Fact|undefined {
    if(item.analysis?.state==='blocked')return {phase:'error',reason:item.analysis.code,actions:['resolve']};
    if(item.analysis?.state==='clarification')return {phase:'waiting-input',reason:item.analysis.reason};
    if(item.analysis?.state==='analyzing')return {phase:'analyzing'};
}

function groupFact(item:Item,workflow:KanbanWorkflowState|undefined,now:number,all:Related[]):Fact|undefined {
    if(item.planning?.execution!=='children')return;
    const children=all.filter(row=>row.planning?.parentId===item.id&&row.deletedAt===undefined&&row.createdAt!==undefined);
    if(!children.length)return {phase:'waiting-dependency',reason:'CHILDREN_UNFINISHED'};
    const tasks=children.map(child=>projectKanbanTask(child as Item,workflow,now,all));
    const phases=tasks.map(task=>task.phase);
    if(phases.includes('error'))return {phase:'error',reason:'GROUP_CHILD_ERROR',reasonDetail:tasks.find(task=>task.phase==='error')?.reasonDetail};
    if(phases.includes('unknown'))return {phase:'unknown',reason:'GROUP_CHILD_UNCONFIRMED'};
    const input=tasks.find(task=>task.phase==='waiting-input'&&task.reason!==SOURCE_HANDOFF_PENDING);
    if(input)return {phase:'waiting-input',reason:input.reason===FORMAL_VERIFICATION_REQUIRED?input.reason:'GROUP_INPUT_REQUIRED',reasonDetail:input.reasonDetail};
    if(phases.includes('review'))return {phase:'review',reason:'GROUP_CHILD_REVIEW'};
    if(phases.some(phase=>['running','preparing','analyzing','queued','resuming'].includes(phase)))return {phase:'running',reason:'GROUP_CHILD_RUNNING'};
    if(phases.some(phase=>phase==='paused')&&phases.every(phase=>phase==='paused'||phase==='completed'))return {phase:'paused',reason:'GROUP_CHILD_PAUSED'};
    if(phases.some(phase=>phase==='cancelled'))return {phase:'error',reason:'GROUP_CHILD_CANCELLED'};
    if(tasks.some(task=>task.reason===SOURCE_HANDOFF_PENDING))return {phase:'waiting-dependency',reason:SOURCE_HANDOFF_PENDING};
    return {phase:'waiting-dependency',reason:phases.every(phase=>phase==='completed')?'GROUP_SETTLEMENT_PENDING':'CHILDREN_UNFINISHED'};
}

function repairFact(item:Item,all:Related[]):Fact|undefined {
    if(item.repairPending&&all.find(row=>row.id===item.repairPending!.itemId)?.status!=='completed')return {phase:'waiting-dependency',reason:'DEPENDENCY_UNFINISHED:'+item.repairPending.itemId};
}

function dependencyReason(id:string,all:Related[],workflow?:KanbanWorkflowState):string {
    const item=all.find(row=>row.id===id);if(!item||item.deletedAt!==undefined)return 'DEPENDENCY_MISSING';
    if(item.status==='cancelled')return 'DEPENDENCY_CANCELLED';
    const dispatch=Object.values(workflow?.dispatches??{}).filter(row=>row.itemId===id).sort((a,b)=>b.attempt-a.attempt)[0];
    return dispatch&&['failed','rejected'].includes(dispatch.outcome)?'DEPENDENCY_FAILED':'DEPENDENCY_UNFINISHED';
}

/** Completion is task settlement; waived requirements never become passed checks. */
function completionOutcome(item: Item, all: Related[], seen = new Set<string>()): KanbanTaskProjection['completion'] {
    if (seen.has(item.id)) return;
    seen = new Set(seen).add(item.id);
    if(item.executionCheckWaivers?.length)return 'mixed';
    if (item.acceptanceResult?.outcome === 'waived') return 'waived';
    if (item.planning?.execution === 'children') {
        const children = all.filter(row => row.planning?.parentId === item.id && row.deletedAt === undefined);
        const outcomes = children.map(row => completionOutcome(row as Item, all, seen));
        if (outcomes.includes('mixed')) return 'mixed';
        const waived = outcomes.filter(outcome => outcome === 'waived').length;
        if (waived) return waived === children.length ? 'waived' : 'mixed';
        return 'children';
    }
    return item.acceptanceResult?.outcome === 'passed' ? 'accepted' : undefined;
}
