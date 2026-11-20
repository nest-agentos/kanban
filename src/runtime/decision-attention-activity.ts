import type {KanbanClient,KanbanDecisionAttention,KanbanSessionActivityQuery} from '../contracts';
import type {KanbanRuntimeOptions} from './runtime-ports';
import {randomUUID} from '../utils';
import {safeCode} from './diagnostics';

type Log=KanbanRuntimeOptions['log'];
export async function decisionAttentionActivity(client:KanbanClient,activity:NonNullable<KanbanClient['queryActivity']>,
    boardId:string,query:KanbanSessionActivityQuery={},log?:Log) {
    const {includeDecisionAttention,...filters}=query;
    if(includeDecisionAttention!==true)return activity(boardId,filters);
    const [page,decisionAttention]=await Promise.all([activity(boardId,filters),readAttention(client,boardId,log)]);
    return {...page,decisionAttention};
}

async function readAttention(client:KanbanClient,boardId:string,log?:Log):Promise<KanbanDecisionAttention> {
    const operationId=randomUUID(),started=Date.now();
    try {
        const snapshot=await client.decisionSnapshot!(boardId,{sections:['attention']});
        return snapshot.attention??{code:'DECISION_ATTENTION_UNAVAILABLE'};
    }catch(error){
        const code=safeCode(error,'DECISION_ATTENTION_UNAVAILABLE');
        log?.({operationId,boardId,stage:'decision.attention.activity',result:'failure',code,durationMs:Date.now()-started});
        return {code};
    }
}
