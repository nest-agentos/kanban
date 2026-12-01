import {basisKey,scopedTaskWorkflow,taskBasisChanges,taskBasisRows} from './task-basis';
import {formatKey,formatVersion,migrationIds,prepareBoardMigration} from './storage-migration';
import {restoreTaskIdentity} from './task-identity';
import {numberEntities, boardCounterKey, boardNumberKey, counter, allocateBoardNumber} from './numbering';
import {boardSnapshot,boardViewKey,encodeBoardHead,hydrateEntity,pointItem,pointRecord,requireHead,rowKey,splitBoard} from './storage-codec';
import type {KanbanSeqClient, KanbanSeqChange, KanbanSeqSnapshot} from './storage-ports';
import type {KanbanEvent, KanbanArchivedItem} from './contracts';
import {KanbanError, type KanbanState, type KanbanStore} from './ports';
import {requireValue} from './rules';
import {indexedView, archiveKey, boardKey as key, rowKeys, hydrate, encodeBoard, rowChanges, encodeRow, decodeRow, receiptDigest, verifyReceipt, type StoredBoard, type KanbanBodyStore} from './storage-codec';

/** The project export and its authorization are frozen in the injected HTTP client. */
export class ConditionalKanbanStore implements KanbanStore {
    constructor(private readonly client: Pick<KanbanSeqClient, 'query' | 'transaction'> & Partial<Pick<KanbanSeqClient, 'readBody' | 'writeBody'>>,
        private readonly prepareDirectory: () => Promise<void>, private readonly path = 'kanban/boards.seq', private readonly bodies?: KanbanBodyStore) {
        if (!bodies && client.readBody && client.writeBody) this.bodies = {read: async hash => {
            try {return await client.readBody!(path, hash);}
            catch (error) {if ((error as {remoteCode?: string})?.remoteCode === 'SEQ_BODY_INTEGRITY') throw new KanbanError('BODY_INTEGRITY'); throw error;}
        }, write: (hash, bytes) => client.writeBody!(path, hash, bytes)};
    }
    private opening?:Promise<void>;
    private async select(keys:string[]):Promise<KanbanSeqSnapshot> {
        this.opening??=this.migrate().catch(error=>{this.opening=undefined;throw error;});
        await this.opening;
        return this.client.query(this.path,{keys});
    }
    private async migrate():Promise<void> {
        const snapshot=await this.client.query(this.path,{keys:[formatKey,'index']});
        const ids=migrationIds(entry(snapshot,formatKey),entry(snapshot,'index'));
        if(!ids?.length)return;
        await this.prepareDirectory();
        for(const id of ids)await this.migrateBoard(id);
        const before=await this.client.query(this.path,{keys:[formatKey]});
        if(entry(before,formatKey)===null)
            await this.client.transaction(this.path,before.revision,[{action:'set',key:formatKey,value:formatVersion}]);
    }
    private async migrateBoard(id:string):Promise<void> {
        const snapshot=await this.client.query(this.path,{keys:[key(id)]}),raw=entry(snapshot,key(id));
        requireValue(raw,'INVALID_STORAGE');
        const converted=await prepareBoardMigration(id,raw,this.bodies);
        if(!converted)return;
        let revision=snapshot.revision;
        for(let offset=0;offset<converted.rows.length;offset+=256){
            await this.client.transaction(this.path,revision,converted.rows.slice(offset,offset+256));
            const stage=await this.client.query(this.path,{keys:[key(id)]});
            requireValue(entry(stage,key(id))===raw,'REVISION_CONFLICT');
            revision=stage.revision;
        }
        await this.client.transaction(this.path,revision,converted.publication);
    }
    async boardId(number: number): Promise<string | null> {return entry(await this.select([boardNumberKey(number)]), boardNumberKey(number));}
    async ids(): Promise<string[]> {return JSON.parse(entry(await this.select(['index']), 'index') ?? '[]');}
    async view(id: string) {
        return indexedView(this.manifest(await this.select([key(id),boardViewKey(id)]),id));
    }
    async read(id: string): Promise<KanbanState | null> {
        const snapshot=await this.select([key(id),boardViewKey(id)]);
        return hydrate(await this.loadRows(this.manifest(snapshot,id),snapshot.revision),this.bodies);
    }
    private manifest(snapshot:KanbanSeqSnapshot,id:string) {
        return boardSnapshot(entry(snapshot,key(id)),entry(snapshot,boardViewKey(id)));
    }
    async heads(ids:string[]) {
        const boards:import('./contracts').KanbanBoard[]=[];
        for(let start=0;start<ids.length;start+=256){
            const keys=ids.slice(start,start+256).map(key),rows=await this.select(keys);
            for(const field of keys){const raw=entry(rows,field);if(raw)boards.push(requireHead(raw).board);}
        }
        return boards;
    }
    async head(id:string) {
        const raw=entry(await this.select([key(id)]),key(id));
        return raw===null?null:requireHead(raw);
    }
    async pointRecord(boardId:string,id:string,authorize:(board:import('./contracts').KanbanBoard)=>Promise<void>) {
        const keys=[key(boardId),rowKey('record',boardId,id)],selected=await this.select(keys);
        const [header,row]=keys.map(field=>entry(selected,field));
        requireValue(header!==null,'BOARD_NOT_FOUND');
        await authorize(requireHead(header).board);
        return pointRecord(row,id,this.bodies);
    }
    async pointItem(boardId:string,id:string,authorize:(board:import('./contracts').KanbanBoard)=>Promise<void>,project=false) {
        const headKey=key(boardId),itemKey=rowKey('item',boardId,id),archivedKey=archiveKey(boardId,id),basis=basisKey(boardId,id);
        const keys=[headKey,itemKey,archivedKey,...(project?[basis]:[])];
        const selected=await this.select(keys),head=splitBoard(entry(selected,headKey));
        requireValue(head,'BOARD_NOT_FOUND');
        await authorize(head.board);
        const context=await pointItem(head,entry(selected,itemKey),entry(selected,archivedKey),id,this.bodies);
        return {context,workflow:project&&!context.archive?scopedTaskWorkflow(context.item,entry(selected,basis)):undefined};
    }
    async entity(boardId:string,kind:'item'|'record',id:string) {
        const selected=rowKey(kind,boardId,id),snapshot=await this.select([key(boardId),boardViewKey(boardId),selected]);
        return hydrateEntity(this.manifest(snapshot,boardId),entry(snapshot,selected),kind,id,this.bodies);
    }
    private async loadRows(snapshot:Pick<StoredBoard,'raw'|'marker'|'head'|'manifest'>, revision: string | null): Promise<StoredBoard> {
        const keys=rowKeys(snapshot),rows: Record<string, string> = {};
        for (let start = 0; start < keys.length; start += 256) {
            requireValue(revision !== null, 'INVALID_STORAGE');
            const page = await this.queryRevision(keys.slice(start, start + 256), revision);
            for (const row of page.entries) {requireValue(typeof row.value === 'string', 'INVALID_STORAGE'); rows[row.key] = row.value;}
        }
        return {...snapshot,rows};
    }
    private async queryRevision(keys: string[], expectedRevision: string) {
        try {return await this.client.query(this.path, {keys, expectedRevision});}
        catch (error) {
            if ((error as {code?: string})?.code === 'ECONFLICT') throw new KanbanError('REVISION_CONFLICT');
            throw error;
        }
    }
    async events(id: string, after: number, limit: number, through: number): Promise<KanbanEvent[]> {
        const end = Math.min(through, after + limit);
        const keys = Array.from({length: Math.max(0, end - after)}, (_, index) =>
            `event/${encodeURIComponent(id)}/${String(after + index + 1).padStart(16, '0')}`);
        if (!keys.length) return [];
        const events: KanbanEvent[] = [];
        // Event keys below through are immutable; concurrent appends cannot change this prefix.
        for (let start = 0; start < keys.length; start += 256) {
            const rows = await this.select(keys.slice(start, start + 256));
            events.push(...rows.entries.map(e => JSON.parse(String(e.value)) as KanbanEvent));
        }
        return events.sort((a, b) => a.sequence - b.sequence);
    }
    async archived(board: string, item: string): Promise<KanbanArchivedItem | null> {
        const raw = entry(await this.select([archiveKey(board, item)]), archiveKey(board, item));
        if (!raw) return null; const record = await decodeRow<KanbanArchivedItem>(raw, this.bodies);
        restoreTaskIdentity(record.item);const archived=(await this.view(board))?.state.archiveIndex?.find(value => value.id === item);record.item.number ??= archived?.number;record.item.subNumber ??= archived?.subNumber; return record;
    }
    private async numberBoard(snapshot:KanbanSeqSnapshot,previous:number|undefined,id:string,state:KanbanState): Promise<KanbanSeqChange[]> {
        if(previous!==undefined){
            requireValue(state.board.number===previous,'INVALID_NUMBERING');
            return [];
        }
        const high=counter(entry(snapshot,boardCounterKey)),number=allocateBoardNumber(high);
        state.board.number=number;
        if (snapshot.revision !== null) {
            const lookup = await this.queryRevision([boardNumberKey(number)], snapshot.revision), owner = entry(lookup, boardNumberKey(number));
            requireValue(owner === null || owner === id, 'INVALID_NUMBERING');
        }
        return [{action:'set',key:boardCounterKey,value:String(Math.max(high,number))}, {action:'set',key:boardNumberKey(number),value:id}];
    }
    updatePrepared(id:string,operationId:string,fingerprint:string,prepare:(state:KanbanState|null)=>Promise<void>,
        change:(state:KanbanState|null)=>KanbanState):Promise<KanbanState> {
        return this.update(id,operationId,fingerprint,change,prepare);
    }
    async update(id: string, operationId: string, fingerprint: string,
        change: (state: KanbanState | null) => KanbanState,prepare?:(state:KanbanState|null)=>Promise<void>): Promise<KanbanState> {
        await this.prepareDirectory();
        const receiptKey = `receipt/${encodeURIComponent(id)}/${encodeURIComponent(operationId)}`;
        const snapshot = await this.select([key(id),boardViewKey(id),receiptKey,'index',boardCounterKey,formatKey]);
        const stored=this.manifest(snapshot,id),receipt=entry(snapshot,receiptKey);
        const before = await this.loadRows(stored,snapshot.revision), current = await hydrate(before, this.bodies);
        if(prepare)await prepare(current);
        if (receipt) {verifyReceipt(receipt, fingerprint); requireValue(current, 'CORRUPT_RECEIPT'); return current;}
        const original=JSON.stringify(current),basis=current?taskBasisRows(current):{},state=change(current); numberEntities(state);
        if(JSON.stringify(state)===original){
            if(prepare&&snapshot.revision!==null)await this.queryRevision([key(id)],snapshot.revision);
            return state;
        }
        const numbering = await this.numberBoard(snapshot,stored.head?.board.number,id,state);
        const {changes, encoded} = await prepareChanges(id, before, state, this.bodies);
        changes.push(...numbering,...taskBasisChanges(basis,taskBasisRows(state)));
        changes.push({action:'set',key:key(id),value:encodeBoardHead(state,encoded.generation!)},{action:'set',key:boardViewKey(id),value:encoded.raw!}, {action: 'set', key: receiptKey, value: receiptDigest(fingerprint)});
        const ids: string[] = JSON.parse(entry(snapshot, 'index') ?? '[]');
        if(entry(snapshot,formatKey)===null)changes.push({action:'set',key:formatKey,value:formatVersion});
        if (!ids.includes(id)) changes.push({action: 'set', key: 'index', value: JSON.stringify([...ids, id])});
        requireValue(changes.length <= 256, 'REMOTE_TRANSACTION_LIMIT');
        // The transport owns unknown-write reconciliation. Never retry a mutation here.
        try {await this.client.transaction(this.path, snapshot.revision, changes);}
        catch (error) {
            if ((error as {outcome?: string})?.outcome === 'not-committed' && (error as {code?: string})?.code === 'ECONFLICT') throw new KanbanError('REVISION_CONFLICT');
            throw error;
        }
        return state;
    }
}
function entry(snapshot: KanbanSeqSnapshot, key: string): string | null {
    const value = snapshot.entries.find(e => e.key === key)?.value;
    if (value === undefined) return null;
    if (typeof value !== 'string') throw new KanbanError('INVALID_STORAGE'); return value;
}

async function prepareChanges(id: string, before: StoredBoard, state: KanbanState, bodies?: KanbanBodyStore) {
    const changes: KanbanSeqChange[] = state.events.map(event => ({action: 'set',
        key: `event/${encodeURIComponent(id)}/${String(event.sequence).padStart(16, '0')}`, value: JSON.stringify(event)}));
    for (const write of state.archiveWrites ?? []) changes.push(write.value
        ? {action: 'set', key: archiveKey(id, write.id), value: await encodeRow(write.value, bodies)}
        : {action: 'delete', key: archiveKey(id, write.id)});
    delete state.archiveWrites; state.events = [];
    const encoded = await encodeBoard(state, bodies, before.rows);
    for (const row of rowChanges(before, encoded)) changes.push(row.value === null ? {action: 'delete', key: row.key} : {action: 'set', key: row.key, value: row.value});
    return {changes, encoded};
}
