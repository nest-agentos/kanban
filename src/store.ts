import {basisKey,scopedTaskWorkflow,taskBasisChanges,taskBasisRows} from './task-basis';
import {formatKey,formatVersion,migrationIds,prepareBoardMigration} from './storage-migration';
import {readSeqSnapshot} from './seq-read';
import {restoreTaskIdentity} from './task-identity';
import {numberEntities, boardCounterKey, boardNumberKey, counter, allocateBoardNumber} from './numbering';
import {recurrenceReservationPaused} from './recurrence-fence';
import {requireValue} from './rules';
import {boardSnapshot,boardViewKey,encodeBoardHead,hydrateEntity,pointItem,pointRecord,requireHead,rowKey,splitBoard} from './storage-codec';
import type { KanbanEvent, KanbanArchivedItem } from './contracts';
import { FSError, type IFileSystem } from '@nestos/vfs-core';
import { KanbanError, type KanbanState, type KanbanStore } from './ports';
import {indexedView, archiveKey, boardKey as key, rowKeys, hydrate, encodeBoard, rowChanges, encodeRow, decodeRow, receiptDigest, verifyReceipt, type StoredBoard, type KanbanBodyStore} from './storage-codec';

/** One user-scoped journal, with atomic board/index/receipt commits. */
type MigrationLog=(event:{operationId:string;stage:string;result:'success'|'failure';durationMs:number;count?:number;code?:string})=>void;
export class SeqKanbanStore implements KanbanStore {
    private readonly bodies: KanbanBodyStore;
    private constructor(private readonly fs: IFileSystem, private readonly path: string, bodies?: KanbanBodyStore) {
        this.bodies = bodies ?? {read: async hash => {
            const body = await fs.meta.assets.getAsset(path, `${hash}.json`);
            if (body === null || body instanceof ArrayBuffer) return body;
            throw new KanbanError('BODY_INTEGRITY');
        }, write: async (hash, bytes) => {await fs.meta.assets.putAsset(path, `${hash}.json`, bytes);}};
    }
    static async open(fs: IFileSystem, directory = '/kanban', bodies?: KanbanBodyStore, log?:MigrationLog): Promise<SeqKanbanStore> {
        if (!fs.meta.seq?.transaction) throw new KanbanError('TRANSACTION_REQUIRED');
        try { await fs.driver.createFile({ parentPath: directory, name: 'boards.seq', type: 'seqfile', recursive: true }); }
        catch (error) { if (!(error instanceof FSError) || error.code !== 'EEXIST') throw error; }
        const store=new SeqKanbanStore(fs,`${directory}/boards.seq`,bodies);
        await store.migrate(log);
        return store;
    }
    private async migrate(log?:MigrationLog):Promise<void> {
        const seq=this.fs.meta.seq!,keys=[formatKey,'index'];
        const rows=await seq.getEntries(this.path,keys);
        const ids=migrationIds(rows[formatKey]??null,rows.index??null);
        if(!ids)return;
        const started=Date.now(),operationId='kanban-board-format-'+formatVersion;
        try{
            for(const id of ids)await this.migrateBoard(id);
            await seq.setEntry(this.path,formatKey,formatVersion);
            log?.({operationId,stage:'storage.migrate',result:'success',count:ids.length,durationMs:Date.now()-started});
        }catch(error){
            const reason=(error as {code?:unknown})?.code;
            const code=typeof reason==='string'&&/^[A-Z][A-Z0-9_]{0,79}$/.test(reason)?reason:'BOARD_FORMAT_MIGRATION_FAILED';
            log?.({operationId,stage:'storage.migrate',result:'failure',code,durationMs:Date.now()-started});
            throw error;
        }
    }
    private async migrateBoard(id:string):Promise<void> {
        const seq=this.fs.meta.seq!,boardKey=key(id);
        const before=await seq.getEntry(this.path,boardKey);
        requireValue(before,'INVALID_STORAGE');
        const converted=await prepareBoardMigration(id,before,this.bodies);
        if(!converted)return;
        await seq.transaction!(async tx=>{
            const current=await tx.getEntry(this.path,boardKey);
            if(splitBoard(current))return;
            requireValue(current===before,'REVISION_CONFLICT');
            for(const change of [...converted.rows,...converted.publication])
                if(change.action==='set')await tx.setEntry(this.path,change.key,change.value);
        });
    }
    async boardId(number: number): Promise<string | null> {return this.fs.meta.seq!.getEntry(this.path, boardNumberKey(number));}
    async ids(): Promise<string[]> {
        return JSON.parse(await this.fs.meta.seq!.getEntry(this.path, 'index') ?? '[]');
    }
    async events(id: string, after: number, limit: number, through: number): Promise<KanbanEvent[]> {
        const end = Math.min(through, after + limit);
        const keys = Array.from({length: Math.max(0, end - after)}, (_, index) =>
            `event/${encodeURIComponent(id)}/${String(after + index + 1).padStart(16, '0')}`);
        if (!keys.length) return [];
        // The committed sequence freezes this immutable prefix; bulk key reads avoid history scans.
        const rows = await this.fs.meta.seq!.getEntries(this.path, keys);
        return keys.filter(key => rows[key] !== undefined).map(key => JSON.parse(rows[key]) as KanbanEvent);
    }

    async archived(boardId: string, itemId: string): Promise<KanbanArchivedItem | null> {
        const raw = await this.fs.meta.seq!.getEntry(this.path, archiveKey(boardId, itemId));
        if (!raw) return null; const record = await decodeRow<KanbanArchivedItem>(raw, this.bodies);
        restoreTaskIdentity(record.item);const archived=(await this.view(boardId))?.state.archiveIndex?.find(item => item.id === itemId);record.item.number ??= archived?.number;record.item.subNumber ??= archived?.subNumber; return record;
    }
    private async load(id: string, receiptKey?: string): Promise<StoredBoard & {receipt?: string | null}> {
        return readSeqSnapshot(this.fs.meta.seq!,this.path,async tx => {
            const keys=[key(id),boardViewKey(id),...(receiptKey?[receiptKey]:[])];
            const selected=await tx.getEntries(this.path,keys);
            const snapshot=boardSnapshot(selected[key(id)]??null,selected[boardViewKey(id)]??null);
            return {...snapshot,rows:await tx.getEntries(this.path,rowKeys(snapshot)),receipt:receiptKey?selected[receiptKey]:undefined};
        });
    }
    async view(id: string) {
        const rows=await this.fs.meta.seq!.getEntries(this.path,[key(id),boardViewKey(id)]);
        return indexedView(boardSnapshot(rows[key(id)]??null,rows[boardViewKey(id)]??null));
    }
    async heads(ids:string[]) {
        if(!ids.length)return [];
        const keys=ids.map(key),rows=await this.fs.meta.seq!.getEntries(this.path,keys);
        return keys.flatMap(field=>rows[field]?[requireHead(rows[field]).board]:[]);
    }
    async head(id:string) {
        const marker=await this.fs.meta.seq!.getEntry(this.path,key(id));
        return marker===null?null:requireHead(marker);
    }
    async pointRecord(boardId:string,id:string,authorize:(board:import('./contracts').KanbanBoard)=>Promise<void>) {
        const keys=[key(boardId),rowKey('record',boardId,id)],selected=await this.fs.meta.seq!.getEntries(this.path,keys);
        const [header,row]=keys.map(field=>selected[field]??null);
        requireValue(header!==null,'BOARD_NOT_FOUND');
        await authorize(requireHead(header).board);
        return pointRecord(row,id,this.bodies);
    }
    async pointItem(boardId:string,id:string,authorize:(board:import('./contracts').KanbanBoard)=>Promise<void>,project=false) {
        const headKey=key(boardId),itemKey=rowKey('item',boardId,id),archivedKey=archiveKey(boardId,id),basis=basisKey(boardId,id);
        const keys=[headKey,itemKey,archivedKey,...(project?[basis]:[])];
        const selected=await this.fs.meta.seq!.getEntries(this.path,keys);
        const head=splitBoard(selected[headKey]??null);
        requireValue(head,'BOARD_NOT_FOUND');
        await authorize(head.board);
        const context=await pointItem(head,selected[itemKey]??null,selected[archivedKey]??null,id,this.bodies);
        return {context,workflow:project&&!context.archive?scopedTaskWorkflow(context.item,selected[basis]??null):undefined};
    }
    async assertRecurrenceAdmission(tx:import('@nestos/vfs-core').ISeqFileTransaction,boardId:string,recordId:string,revision:number):Promise<void> {
        const selected=await tx.getEntries(this.path,[key(boardId),boardViewKey(boardId)]);
        const view=indexedView(boardSnapshot(selected[key(boardId)]??null,selected[boardViewKey(boardId)]??null));
        const record=view&&view.records.find(row=>row.id===recordId);
        requireValue(record&&record.status==='confirmed'&&record.archivedAt===undefined&&record.deletedAt===undefined,'DECISION_NOT_CONFIRMED');
        requireValue(!recurrenceReservationPaused(record,revision),'RECURRENCE_RESERVATION_SUPERSEDED');
    }
    async entity(boardId: string, kind: 'item' | 'record', id: string) {
        const selected = rowKey(kind, boardId, id), manifest = key(boardId);
        const view=boardViewKey(boardId),rows=await this.fs.meta.seq!.getEntries(this.path,[manifest,view,selected]);
        return hydrateEntity(boardSnapshot(rows[manifest]??null,rows[view]??null),rows[selected]??null,kind,id,this.bodies);
    }
    async read(id: string): Promise<KanbanState | null> {return hydrate(await this.load(id), this.bodies);}
    updatePrepared(id:string,operationId:string,fingerprint:string,prepare:(state:KanbanState|null)=>Promise<void>,
        change:(state:KanbanState|null)=>KanbanState):Promise<KanbanState> {
        return this.update(id,operationId,fingerprint,change,prepare);
    }
    async update(id: string, operationId: string, fingerprint: string,
        change: (state: KanbanState | null) => KanbanState,prepare?:(state:KanbanState|null)=>Promise<void>): Promise<KanbanState> {
        const receiptKey = `receipt/${encodeURIComponent(id)}/${encodeURIComponent(operationId)}`;
        const before = await this.load(id, receiptKey), current = await hydrate(before, this.bodies), receipt = before.receipt;
        if(prepare)await prepare(current);
        if (receipt) {verifyReceipt(receipt, fingerprint); if (!current) throw new KanbanError('CORRUPT_RECEIPT'); return current;}
        const original=JSON.stringify(current),basis=current?taskBasisRows(current):{},next=change(current);
        numberEntities(next);
        if(JSON.stringify(next)===original){
            if(prepare&&await this.fs.meta.seq!.getEntry(this.path,key(id))!==(before.marker??before.raw))throw new KanbanError('REVISION_CONFLICT');
            return next;
        }
        return this.persist(id, receiptKey, fingerprint, before, next,basis);
    }
    private async persist(id: string, receiptKey: string, fingerprint: string, before: StoredBoard, next: KanbanState,basis:Record<string,string>): Promise<KanbanState> {
        const events = [...next.events], archives = await Promise.all((next.archiveWrites ?? []).map(async write =>
            ({key: archiveKey(id, write.id), value: write.value ? await encodeRow(write.value, this.bodies) : null})));
        delete next.archiveWrites; next.events = [];
        // No asset I/O runs under the SeqFile transaction: it may use the same backend.
        const encoded = await encodeBoard(next, this.bodies, before.rows);
        const taskRows=taskBasisChanges(basis,taskBasisRows(next)).map(row=>({key:row.key,value:row.action==='set'?row.value:null}));
        const committed = await this.fs.meta.seq!.transaction!(async tx => {
            const latestReceipt = await tx.getEntry(this.path, receiptKey);
            if (latestReceipt) {verifyReceipt(latestReceipt, fingerprint); return null;}
            if (await tx.getEntry(this.path, key(id)) !== (before.marker??before.raw)) throw new KanbanError('REVISION_CONFLICT');
            await commitBoardNumber(tx,this.path,id,before,next);
            const eventRows = events.map(event => ({key: `event/${encodeURIComponent(id)}/${String(event.sequence).padStart(16, '0')}`, value: JSON.stringify(event)}));
            await writeRows(tx, this.path, [...eventRows, ...rowChanges(before, encoded),...taskRows,...archives,
                {key:key(id),value:encodeBoardHead(next,encoded.generation!)},{key:boardViewKey(id),value:encoded.raw!}, {key: receiptKey, value: receiptDigest(fingerprint)}]);
            const ids: string[] = JSON.parse(await tx.getEntry(this.path, 'index') ?? '[]');
            if (!ids.includes(id)) await tx.setEntry(this.path, 'index', JSON.stringify([...ids, id]));
            return next;
        });
        if (committed) return committed;
        const replay = await this.read(id); if (!replay) throw new KanbanError('CORRUPT_RECEIPT'); return replay;
    }
}
async function writeRows(tx: import('@nestos/vfs-core').ISeqFileTransaction, path: string, rows: Array<{key: string; value: string | null}>): Promise<void> {
    for (const row of rows) {
        if (row.value === null) await tx.deleteEntry(path, row.key);
        else await tx.setEntry(path, row.key, row.value);
    }
}

async function commitBoardNumber(tx: import('@nestos/vfs-core').ISeqFileTransaction, path: string, id: string, before: StoredBoard, next: KanbanState): Promise<void> {
    const known=before.head?.board.number;
    if(known!==undefined){
        requireValue(next.board.number===known,'INVALID_NUMBERING');
        return;
    }
    const previous=counter(await tx.getEntry(path,boardCounterKey));
    next.board.number=allocateBoardNumber(previous);
    const owner = await tx.getEntry(path, boardNumberKey(next.board.number));
    if (owner !== null && owner !== id) throw new KanbanError('INVALID_NUMBERING');
    await tx.setEntry(path, boardCounterKey, String(Math.max(previous, next.board.number)));
    await tx.setEntry(path, boardNumberKey(next.board.number), id);
}
