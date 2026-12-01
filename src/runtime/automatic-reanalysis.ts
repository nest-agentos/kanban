import {deliveryKey,reportDelivery} from './automatic-delivery-state';
import {safeCode} from './diagnostics';
import type {AutomaticDeliveryOptions as Options,AutomaticDeliveryState as State} from './automatic-delivery-types';
import {jobKey} from './delivery-policy';
const key=(state:State)=>deliveryKey(state.boardId,state.itemId,state.scopeId);
export const reanalysisLimitCode='AUTOMATIC_REANALYSIS_LIMIT';

/** Archive stale requests; their receipts remain immutable and unknown effects never restart. */
export async function refreshAutomaticAnalysis(options:Options,state:State,steps:string[]):Promise<State|undefined> {
    const action=steps[state.step],index=steps.indexOf(options.policy.refreshAction);
    if(state.manualAfter||index<0||!options.policy.refreshableActions.includes(action)||state.code&&!options.policy.refreshCodes.includes(state.code)||!options.active())return;
    const started=Date.now(),previous=state.requests[action]?.operationId;
    const observeApproval=!!options.scopeId&&action!==options.policy.refreshAction&&state.reportedBoundary===action&&!state.code&&!previous;
    const proof=await readReanalysisProof(options,state,previous,observeApproval,started);if(!proof)return;
    if(state.revisionEpoch===proof.revision)return state;
    const failed=previous?await settledReanalysisFailure(options,state,action,previous):undefined;
    await options.journal.update('automatic-reanalysis-history:'+state.id+':'+proof.revision,old=>old??state);
    const next=await options.journal.update<State>(key(state),old=>{
        if(!old||old.revisionEpoch===proof.revision||old.step!==state.step||old.requests[action]?.operationId!==state.requests[action]?.operationId)return old!;
        const failures=failed?[...new Set([...old.reanalysisFailures??[],failed])]:old.reanalysisFailures;
        if(failures&&options.policy.reanalysisFailureLimit&&failures.length>=options.policy.reanalysisFailureLimit)
            return {...old,reanalysisFailures:failures,code:reanalysisLimitCode};
        const requests=Object.fromEntries(Object.entries(old.requests).filter(([name])=>steps.indexOf(name)>=0&&steps.indexOf(name)<index));
        return {...old,step:index,revisionEpoch:proof.revision,requests,code:undefined,reportedBoundary:undefined,cleanupPrecondition:undefined,reanalysisFailures:failures};
    });
    const stopped=next.code===reanalysisLimitCode;
    options.journal.diagnostic({operationId:state.id,boardId:state.boardId,itemId:state.itemId,stage:'automatic.analysis.refresh',
        result:stopped?'failure':'success',code:stopped?reanalysisLimitCode:undefined,count:next.reanalysisFailures?.length,durationMs:Date.now()-started});
    return next;
}

async function settledReanalysisFailure(options:Options,state:State,action:string,id:string):Promise<string|undefined> {
    if(!options.policy.reanalysisFailureLimit)return;
    const job=await options.journal.get<import('./item-operation-analysis').AnalysisReviewJob>(jobKey(id));
    if(job?.id===id&&job.phase==='settled'&&job.state==='failed'&&job.action===action&&job.code&&options.policy.refreshCodes.includes(job.code)
        &&job.boardId===state.boardId&&job.itemId===state.itemId&&job.scopeId===state.scopeId)return id;
}

export async function reportReanalysisStop(options:Options,state:State):Promise<void> {
    if(state.reanalysisNoticeSent)return;
    await reportDelivery(options,state);
    await options.journal.update<State>(key(state),old=>old?.id===state.id&&old.code===reanalysisLimitCode?{...old,reanalysisNoticeSent:true}:old!);
}

async function readReanalysisProof(options:Options,state:State,previous:string|undefined,observeApproval:boolean,started:number) {
    try{return observeApproval?await options.reanalysis?.(state.boardId,state.itemId,previous,true):await options.reanalysis?.(state.boardId,state.itemId,previous);}
    catch(error){
        if(!observeApproval)throw error;
        options.journal.diagnostic({operationId:state.id,boardId:state.boardId,itemId:state.itemId,stage:'automatic.analysis.observe',result:'failure',
            code:safeCode(error,'AUTOMATIC_ANALYSIS_OBSERVATION_FAILED'),durationMs:Date.now()-started});
    }
}

export async function recordAutomaticFailure(options:Options,state:State,error:unknown,steps:string[]):Promise<void> {
    if(!options.active())return;
    state=await options.journal.get<State>(key(state))??state;
    let code=safeCode(error,'AUTOMATIC_DELIVERY_FAILED');if(code==='AUTOMATIC_DELIVERY_PAUSED'||state.code===reanalysisLimitCode)return;
    const action=steps[state.step],request=state.requests[action];
    if(action===options.policy.refreshAction&&request&&options.policy.unstartedCodes.includes(code)&&!await options.journal.get(jobKey(request.operationId))){
        const view=await options.view(state.boardId,state.itemId);
        await options.journal.update<State>(key(state),old=>({...old!,code:undefined,requests:{...old!.requests,[action]:{...request,expectedRevision:view.revision}}}));return;
    }
    const cleanupPrecondition=action===options.policy.finalizeAction&&(error as {cleanupPrecondition?:boolean})?.cleanupPrecondition===true;
    if(state.code===code&&state.cleanupPrecondition===cleanupPrecondition)return;
    state=await options.journal.update<State>(key(state),old=>({...old!,code,cleanupPrecondition}));
    if(options.policy.refreshCodes.includes(code)){
        try{if(await refreshAutomaticAnalysis(options,state,steps))return;}
        catch(cause){code=safeCode(cause,'AUTOMATIC_REANALYSIS_FAILED');state=await options.journal.update<State>(key(state),old=>({...old!,code}));}
    }
    await reportDelivery(options,state);
}
