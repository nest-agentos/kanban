import {randomUUID} from '../utils';
import {KanbanError} from '../ports';
import type {KanbanCommand, KanbanRequest, KanbanService} from '../contracts';
import type {KanbanAutomationJournal} from './automation-journal';

interface Entry {request: KanbanRequest; done?: boolean}

/** Unknown responses retain the frozen request; only a definite CAS rejection can rebase. */
export async function journalCommand(journal: KanbanAutomationJournal, service: Pick<KanbanService,'read'|'execute'|'boardHeader'|'executeReceipt'>,
    boardId: string, key: string, command: KanbanCommand): Promise<void> {
    const entry = await journal.get<Entry>(key) ?? await prepareCommand(journal,service,boardId,key,command);
    if (entry.done) return;
    try {
        if(entry.request.command.type==='message'&&service.executeReceipt)await service.executeReceipt(boardId,entry.request);
        else await service.execute(boardId,entry.request);
    }
    catch (error) {
        if (error instanceof KanbanError && error.code === 'REVISION_CONFLICT') {
            const latest = await (service.boardHeader?.(boardId)??service.read(boardId));
            await journal.update<Entry>(key, old => old?.request.operationId !== entry.request.operationId || old.done ? old! : {
                ...old, request: {...entry.request, operationId: randomUUID(), expectedRevision: latest.revision}});
        }
        throw error;
    }
    await journal.update<Entry>(key, old => ({...old!, done: true}));
}


async function prepareCommand(journal:KanbanAutomationJournal,service:Pick<KanbanService,'read'|'boardHeader'>,
    boardId:string,key:string,command:KanbanCommand):Promise<Entry>{
    const board=await (service.boardHeader?.(boardId)??service.read(boardId));
    return journal.update<Entry>(key,old=>old??{request:{operationId:randomUUID(),expectedRevision:board.revision,command}});
}
