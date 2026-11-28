import type {KanbanItemSummary} from './planning';
import {kanbanTaskType} from './task-type';

/** Board placement reflects child evidence without rewriting lifecycle facts. */
export function kanbanColumnStatus(item:KanbanItemSummary):KanbanItemSummary['status'] {
    if(kanbanTaskType(item)!=='coordination'||item.status==='cancelled')return item.status;
    const phase=item.task?.phase;
    if(phase==='review')return 'review';
    if(phase&&['running','preparing','analyzing','waiting-input','error','unknown','pausing','paused','resuming','cancelling'].includes(phase)||item.status==='completed'&&phase==='waiting-dependency')return 'claimed';
    return item.status;
}
/** User participation precedes background execution and waiting. */
export function kanbanAttentionRank(item:Pick<KanbanItemSummary,'task'>):number {
    const phase=item.task?.phase;
    return phase==='waiting-input'?0:phase==='unknown'?1:phase==='error'?2:phase==='review'?3:phase==='running'?4:5;
}

export const kanbanTaskListViews=['not-started','active','ended','attention'] as const;
export type KanbanTaskListState=typeof kanbanTaskListViews[number];

/** Classify list entries using the projected phase, including delivery after domain completion. */
export function kanbanTaskListState(item:KanbanItemSummary):Exclude<KanbanTaskListState,'attention'> {
    const phase=item.task?.phase??item.status;
    if(phase==='completed'||phase==='cancelled')return 'ended';
    const started=item.launch?.admittedAt!==undefined||item.task?.dispatchId!==undefined
        ||item.status==='completed'||item.repairPending!==undefined||item.task?.reason==='GROUP_SETTLEMENT_PENDING';
    return !started&&['waiting-start','waiting-dependency','queued','proposed','backlog','open'].includes(phase)?'not-started':'active';
}
