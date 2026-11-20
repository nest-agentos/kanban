import type {KanbanService} from '../contracts';
import type {KanbanAutomationJournal} from './automation-journal';
import {journalCommand} from './journal-command';
import {safeCode} from './diagnostics';

export function isTaskCapacityError(error:unknown):boolean {
    return ['WIP_LIMIT','ASSIGNEE_WIP_LIMIT','AGENT_WIP_LIMIT'].includes(safeCode(error,''));
}

/** A waiting task must claim capacity before its retained Session receives managed input. */
export async function reserveWaitingTaskSlot(service:Pick<KanbanService,'read'|'execute'|'workflow'>,
    journal:KanbanAutomationJournal,boardId:string,dispatchId:string,operationId:string):Promise<void> {
    const dispatch=(await service.workflow(boardId)).dispatches[dispatchId];
    if(!dispatch?.taskSlot?.waiting||dispatch.taskSlot.reserved)return;
    await journalCommand(journal,service,boardId,'task-slot:'+dispatchId+':'+operationId,
        {type:'reserve-task-slot',dispatchId,fence:dispatch.fence});
}
