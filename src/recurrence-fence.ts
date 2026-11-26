import type {KanbanProjectRecord} from './contracts';

export function recurrenceReservationPaused(record:Pick<KanbanProjectRecord,'recurrence'|'recurrencePauseRevision'>,revision:number):boolean {
    return record.recurrence?.state==='paused'||(record.recurrencePauseRevision??0)>revision;
}
