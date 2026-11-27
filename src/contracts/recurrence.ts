export interface KanbanManualChild {title:string;acceptance:string}

/** A schedule is frozen into each execution; controls affect future executions only. */
export interface KanbanRecurrence {
    state:'active'|'paused'|'stopped';
    firstAt:number;
    timeZone:string;
    cadence:{kind:'interval';milliseconds:number}|{kind:'calendar';hour:number;minute:number;weekdays:number[]}|{kind:'monthly';hour:number;minute:number;dayOfMonth:number};
    trigger:'after-settlement'|'fixed';
    maxConcurrency:number;
    manualChecklist?:KanbanManualChild[];
}
export interface KanbanRecurrenceReservation {
    id:string;configRevision:number;scheduledAt:number;record:import('./context').KanbanProjectRecord;
}
export interface KanbanRecurrenceFence {
    last?:{configRevision:number;scheduledAt:number};
    pending:KanbanRecurrenceReservation[];
}
