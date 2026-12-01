import {taskBasisChanges,taskBasisRows} from './task-basis';
import type {KanbanBodyStore} from './storage-codec';
import {boardKey,boardViewKey,encodeBoard,encodeBoardHead,repackLegacyView,splitBoard,validateState} from './storage-codec';
import type {KanbanSeqChange} from './storage-ports';
import {requireValue} from './rules';

export const formatKey='board-format';
export const formatVersion='3';

export function migrationIds(format:string|null,index:string|null):string[]|undefined {
    if(format===formatVersion)return;
    requireValue(format===null,'UNSUPPORTED_BOARD_FORMAT');
    const ids=JSON.parse(index??'[]') as string[];
    requireValue(Array.isArray(ids)&&ids.every(id=>typeof id==='string'),'INVALID_STORAGE');
    return ids;
}

export async function prepareBoardMigration(id:string,raw:string,bodies?:KanbanBodyStore) {
    if(splitBoard(raw))return;
    const legacy=repackLegacyView(raw);
    const state=legacy?.state??validateState(JSON.parse(raw));
    requireValue(state.board.id===id,'INVALID_STORAGE');
    const encoded=legacy?.entries??await encodeBoard(state,bodies);
    const rows=Object.entries(encoded.rows).map(([key,value]):KanbanSeqChange=>({action:'set',key,value}));
    rows.push(...taskBasisChanges({},taskBasisRows(state,legacy?.items)));
    const publication:KanbanSeqChange[]=[
        {action:'set',key:boardViewKey(id),value:encoded.raw!},
        {action:'set',key:boardKey(id),value:encodeBoardHead(state,encoded.generation!)},
    ];
    return {rows,publication};
}
