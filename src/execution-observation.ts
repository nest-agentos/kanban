import type {KanbanDispatch} from './contracts';

type Observation = Pick<KanbanDispatch, 'outcome' | 'code' | 'outputs' | 'executionSessionId' | 'controlCapabilities' | 'taskSlot'>;
/** A lease renewal is operational state, separate from observable execution changes. */
export function executionObservationChanged(current: Observation, next: Observation): boolean {
    return current.outcome !== next.outcome || current.code !== next.code
        || JSON.stringify(current.outputs ?? []) !== JSON.stringify(next.outputs ?? [])
        || next.executionSessionId !== undefined && current.executionSessionId !== next.executionSessionId
        || taskSlotChanged(current.taskSlot,next.taskSlot)
        || next.controlCapabilities !== undefined && JSON.stringify(current.controlCapabilities) !== JSON.stringify(next.controlCapabilities);
}

function taskSlotChanged(current:Observation['taskSlot'],next:Observation['taskSlot']):boolean {
    if(!next)return false;
    if(!current)return next.waiting;
    if(next.revision!==current.revision)return next.revision>current.revision;
    return !current.reserved&&next.waiting!==current.waiting;
}
