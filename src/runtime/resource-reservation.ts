import type {KanbanAutomationJournal} from './automation-journal';
import {requireValue} from '../rules';
interface Owner {id:string}
/** Evidence comes from the host; ownership changes only through the journal transaction. */
export async function reserveJournalResource<T extends Owner>(journal:KanbanAutomationJournal,key:string,scope:T,releasable:(owner:T)=>Promise<boolean>,same:(left:T,right:T)=>boolean):Promise<boolean>{
    const desired=structuredClone(scope),owner=await journal.update<T|null>(key,old=>old??desired);
    if(owner!.id===desired.id){requireValue(same(owner!,desired),'RESOURCE_RESERVATION_ID_CONFLICT');return true;}
    if(!await releasable(owner!))return false;
    const claimed=await journal.update<T|null>(key,old=>!old||old.id===owner!.id&&same(old,owner!)?desired:old);
    if(claimed?.id!==desired.id)return false;
    requireValue(same(claimed,desired),'RESOURCE_RESERVATION_ID_CONFLICT');return true;
}
export async function releaseJournalResource<T extends Owner>(journal:KanbanAutomationJournal,key:string,scope:T,same:(left:T,right:T)=>boolean):Promise<void>{
    await journal.update<T|null>(key,old=>{
        if(old?.id!==scope.id)return old??null;
        requireValue(same(old,scope),'RESOURCE_RESERVATION_ID_CONFLICT');return null;
    });
}

interface QueuedOwner extends Owner {fingerprint:string}
type QueueJournal=Pick<KanbanAutomationJournal,'get'|'update'>;

/** The caller supplies terminal evidence for the resource's current owner. */
export async function claimQueuedJournalResource(journal:QueueJournal,key:string,entry:QueuedOwner,settled:(owner:Readonly<QueuedOwner>)=>Promise<boolean>):Promise<boolean> {
    const desired=structuredClone(entry);
    const saved=await journal.get<QueuedOwner[]>(key);
    const queue=saved?.some(owner=>owner.id===desired.id)?enqueue(saved,desired)
        :await journal.update<QueuedOwner[]>(key,old=>enqueue(old??[],desired));
    const head=queue[0];
    if(head.id===desired.id)return true;
    if(!await settled(structuredClone(head)))return false;
    const next=(await removeQueuedOwner(journal,key,head))[0];
    return next?.id===desired.id&&next.fingerprint===desired.fingerprint;
}

function enqueue(queue:QueuedOwner[],entry:QueuedOwner):QueuedOwner[] {
    const existing=queue.find(owner=>owner.id===entry.id);
    requireValue(!existing||existing.fingerprint===entry.fingerprint,'RESOURCE_RESERVATION_ID_CONFLICT');
    return existing?queue:[...queue,entry];
}

export async function releaseQueuedJournalResource(journal:QueueJournal,key:string,entry:QueuedOwner):Promise<void> {
    await removeQueuedOwner(journal,key,entry);
}

function removeQueuedOwner(journal:QueueJournal,key:string,{id,fingerprint}:QueuedOwner):Promise<QueuedOwner[]> {
    return journal.update<QueuedOwner[]>(key,old=>(old??[]).filter(owner=>owner.id!==id||owner.fingerprint!==fingerprint));
}
