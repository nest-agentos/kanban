import type {KanbanRecordProgress,KanbanRecordSummary} from './context';

type ArchiveRecord=Pick<KanbanRecordSummary,'status'|'archivedAt'|'progress'>&{itemIds?:readonly string[]};

/** Archival changes visibility only; uncertainty or unfinished work must remain visible. */
export function recordArchiveBlocker(record:ArchiveRecord):string|undefined {
    if(record.archivedAt!==undefined)return 'RECORD_ARCHIVED';
    const progress=record.progress;
    if(progress?.followUps?.length)return 'RECORD_EXECUTION_UNSETTLED';
    if(progress?.tasks&&Object.values(progress.tasks).some(tasks=>tasks.completed+tasks.cancelled<tasks.total))return 'RECORD_EXECUTION_UNSETTLED';
    if(['cancelled','rejected','superseded'].includes(record.status)||isUnstarted(record))return;
    if(record.status==='confirmed'&&(progress?.state==='completed'||isSettledFailure(record,progress)))return;
    return 'RECORD_EXECUTION_UNSETTLED';
}

function isUnstarted({itemIds,progress,status}:ArchiveRecord):boolean {
    return itemIds?.length===0&&progress?.startedAt===undefined&&!progress?.phase&&!progress?.groupIds?.length
        &&!Object.values(progress?.tasks??{}).some(tasks=>tasks.total>0)
        &&['draft','confirmed'].includes(status)&&(!progress||['awaiting-execution','confirm-decision'].includes(progress.reason??''));
}

function isSettledFailure(record:ArchiveRecord,progress:KanbanRecordProgress|undefined):boolean {
    if(progress?.state!=='failed')return false;
    if(Object.values(progress.tasks??{}).some(tasks=>tasks.total>0))return true;
    return progress.finishedAt!==undefined&&progress.groupIds?.length===0&&record.itemIds?.length===0;
}

export interface KanbanRecordArchiveRequest {operationId:string;records:Array<{recordId:string;expectedRevision:number}>}
export interface KanbanRecordArchiveResult {operationId:string;items:Array<{recordId:string;outcome:'archived'|'failed'|'unknown';code?:string}>}
