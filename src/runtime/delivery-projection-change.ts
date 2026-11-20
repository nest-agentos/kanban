export interface DeliveryProjectionChange {boardId:string;itemId:string;operationId?:string}
type Checkpoint={operationId?:string;id?:string;state?:string;code?:string;reviewState?:string;step?:number;waitingForTarget?:boolean;
    steps?:string[];manualActions?:string[];manualAfter?:string;done?:boolean;handoff?:unknown};

export function deliveryProjectionChange(key:string,before:unknown,after:unknown):DeliveryProjectionChange|undefined {
    const separator=key.indexOf(':'),family=key.slice(0,separator);
    if(family!=='review-cleanup'&&family!=='automatic-delivery')return;
    const current=after as Checkpoint|undefined,previous=before as Checkpoint|undefined;
    if(JSON.stringify(facts(family,previous))===JSON.stringify(facts(family,current)))return;
    let identity:unknown;
    try{identity=JSON.parse(key.slice(separator+1));}catch{return;}
    if(!Array.isArray(identity)||typeof identity[0]!=='string'||typeof identity[1]!=='string')return;
    return {boardId:identity[0],itemId:identity[1],operationId:current?.operationId??current?.id};
}
function facts(family:string,checkpoint:Checkpoint|undefined):unknown {
    if(!checkpoint)return;
    const {state,code,reviewState,step,waitingForTarget,steps,manualActions,manualAfter,done,handoff}=checkpoint;
    if(family==='review-cleanup')return [state,code,reviewState];
    return [step,code,!!waitingForTarget,steps,manualActions,manualAfter,done,handoff];
}
