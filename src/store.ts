import {scheduledScanAt,scopedMessage} from './reducer';
import {recordSummary} from './project-records';
import type {SeqRowPage,SeqRowSchema} from '@nestos/vfs-core/seq';
import {countKey,decisionIndexQuery,decisionIndexMetaKey,decisionIndexPrefix,decisionIndexRows,decisionIndexSchema,decodeDecisionIndexRow,type DecisionIndexQuery,type DecisionIndexMeta} from './decision-index';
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
import { KanbanError, type KanbanState, type KanbanStore, type KanbanMessageWrite } from './ports';
import {indexedView, archiveKey, boardKey as key, rowKeys, hydrate, encodeBoard, rowChanges, encodeRow, decodeRow, receiptDigest, verifyReceipt, type StoredBoard, type KanbanBodyStore} from './storage-codec';

/** One user-scoped journal, with atomic board/index/receipt commits. */
type MigrationLog=(event:{operationId:string;stage:string;result:'success'|'failure';durationMs:number;count?:number;code?:string})=>void;
export class SeqKanbanStore implements KanbanStore {
    private readonly bodies: KanbanBodyStore;
    private decisionIndex=false;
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
        await store.openDecisionIndex();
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
    private async openDecisionIndex():Promise<void>{
        const seq=this.fs.meta.seq!;
        if(!seq.ioctl)return;
        try{
            const schema=await seq.ioctl(this.path,'seq.rows.describe.v1') as SeqRowSchema|null;
            if(schema===null)await seq.ioctl(this.path,'seq.rows.define.v1',{schema:decisionIndexSchema,expectedVersion:null});
            else if(schema.keyPrefix!==decisionIndexSchema.keyPrefix||schema.version!==decisionIndexSchema.version)return;
        }catch(error){
            if(error instanceof FSError&&error.code==='ECAPABILITY')return;
            throw error;
        }
        this.decisionIndex=true;
        for(const id of await this.ids())await this.backfillDecisionIndex(id);
    }

    private async backfillDecisionIndex(id:string):Promise<void>{
        const seq=this.fs.meta.seq!,headKey=key(id),metaKey=decisionIndexMetaKey(id),viewKey=boardViewKey(id);
        const ready=await seq.getEntries(this.path,[headKey,metaKey]);
        if(!ready[headKey]||indexMeta(ready[metaKey])?.generation===requireHead(ready[headKey]).generation)return;
        const snapshot=await readSeqSnapshot(seq,this.path,async tx=>{
            const initial=await tx.getEntries(this.path,[headKey,metaKey]),marker=initial[headKey];
            if(!marker||indexMeta(initial[metaKey])?.generation===requireHead(marker).generation)return;
            const raw=await tx.getEntry(this.path,viewKey),stale:string[]=[];
            if(initial[metaKey])await tx.walkEntries(this.path,row=>{stale.push(row.key);return true;},
                {keyPrefix:decisionIndexPrefix(id)});
            return {marker,raw,stale};
        });
        if(!snapshot)return;
        const view=indexedView(boardSnapshot(snapshot.marker,snapshot.raw))!;
        const rows=indexWrites(id,view.generation!,[],view.records),keys=new Set(rows.map(row=>row.key));
        for(const field of snapshot.stale)if(!keys.has(field))rows.push({key:field,value:null});
        await seq.transaction!(async tx=>{
            const current=await tx.getEntries(this.path,[headKey,metaKey]),marker=current[headKey];
            requireValue(marker&&requireHead(marker).generation===view.generation,'REVISION_CONFLICT');
            if(indexMeta(current[metaKey])?.generation!==view.generation)await writeRows(tx,this.path,rows);
        });
    }

    async indexedDecisionPage(id:string,request:DecisionIndexQuery){
        if(!this.decisionIndex)return;
        return readSeqSnapshot(this.fs.meta.seq!,this.path,async tx=>{
            if(!tx.ioctl)return;
            const metaKey=decisionIndexMetaKey(id),rows=await tx.getEntries(this.path,[key(id),metaKey]);
            if(!rows[key(id)])return;
            const head=requireHead(rows[key(id)]),meta=indexMeta(rows[metaKey]);
            if(meta?.generation!==head.generation)return;
            const query=decisionIndexQuery(id,head.generation,head.board.revision,request);
            const page=await tx.ioctl(this.path,'seq.rows.query.v1',query.sql) as SeqRowPage;
            const keys=page.rows.map(row=>row.key),summaries=await tx.getEntries(this.path,keys);
            const items=keys.map(field=>{
                requireValue(summaries[field],'INVALID_STORAGE');
                return decodeDecisionIndexRow(summaries[field]);
            });
            const total=meta.counts[countKey(request)]??0;
            return {board:head.board,generation:head.generation,page:{revision:head.board.revision,items,total,
                ...(page.next?{nextCursor:query.next(page.next)}:{})}};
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
    async appendMessage(input:KanbanMessageWrite):Promise<number|undefined> {
        const {boardId,request,fingerprint,actor,now}=input,headKey=key(boardId),seq=this.fs.meta.seq!;
        const receiptKey=`receipt/${encodeURIComponent(boardId)}/${encodeURIComponent(request.operationId)}`;
        const itemId=request.command.itemId,itemKey=itemId?rowKey('item',boardId,itemId):undefined;
        const rows=await seq.getEntries(this.path,[headKey,receiptKey,...(itemKey?[itemKey]:[])]);
        const marker=rows[headKey];
        if(!marker)return;
        const head=requireHead(marker);
        if(head.messageIdleUntil===undefined||head.messageIdleUntil!==null&&head.messageIdleUntil<=now)return;
        const item=itemKey&&rows[itemKey]?await decodeRow<import('./contracts').KanbanItem>(rows[itemKey],this.bodies):undefined;
        if(item)requireValue(item.id===itemId,'INVALID_STORAGE');
        const state:KanbanState={schema:1,board:{...head.board,items:item?[restoreTaskIdentity(item)]:[]},sequence:head.sequence,events:[],escalations:[]};
        await input.prepare(state);
        if(rows[receiptKey]){verifyReceipt(rows[receiptKey],fingerprint);return head.board.revision;}
        requireValue(head.board.revision===request.expectedRevision,'REVISION_CONFLICT');
        const event=scopedMessage(state,request.command,actor,request.operationId,now);
        return this.commitMessage(head,marker,receiptKey,fingerprint,event);
    }

    private async commitMessage(head:import('./storage-codec').BoardHead,marker:string,receiptKey:string,fingerprint:string,event:KanbanEvent):Promise<number>{
        const headKey=key(head.board.id),eventKey=`event/${encodeURIComponent(head.board.id)}/${String(event.sequence).padStart(16,'0')}`;
        const next={...head,board:{...head.board,revision:head.board.revision+1},sequence:event.sequence};
        const seq=this.fs.meta.seq!;
        return seq.transaction!(async tx=>{
            const receipt=await tx.getEntry(this.path,receiptKey),current=await tx.getEntry(this.path,headKey);
            if(receipt){
                verifyReceipt(receipt,fingerprint);requireValue(current,'CORRUPT_RECEIPT');
                return requireHead(current).board.revision;
            }
            requireValue(current===marker,'REVISION_CONFLICT');
            await writeRows(tx,this.path,[{key:headKey,value:JSON.stringify(next)},
                {key:eventKey,value:JSON.stringify(event)},{key:receiptKey,value:receiptDigest(fingerprint)}]);
            return next.board.revision;
        });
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
        const indexes=this.decisionIndex?indexWrites(id,encoded.generation!,before.manifest?.recordIndex??[],(next.records??[]).map(recordSummary)):[];
        const deadline=messageDeadline(next);
        const committed = await this.fs.meta.seq!.transaction!(async tx => {
            const latestReceipt = await tx.getEntry(this.path, receiptKey);
            if (latestReceipt) {verifyReceipt(latestReceipt, fingerprint); return null;}
            if (await tx.getEntry(this.path, key(id)) !== (before.marker??before.raw)) throw new KanbanError('REVISION_CONFLICT');
            await commitBoardNumber(tx,this.path,id,before,next);
            const eventRows = events.map(event => ({key: `event/${encodeURIComponent(id)}/${String(event.sequence).padStart(16, '0')}`, value: JSON.stringify(event)}));
            await writeRows(tx, this.path, [...eventRows, ...rowChanges(before, encoded),...taskRows,...archives,...indexes,
                {key:key(id),value:encodeBoardHead(next,encoded.generation!,deadline)},{key:boardViewKey(id),value:encoded.raw!}, {key: receiptKey, value: receiptDigest(fingerprint)}]);
            const ids: string[] = JSON.parse(await tx.getEntry(this.path, 'index') ?? '[]');
            if (!ids.includes(id)) await tx.setEntry(this.path, 'index', JSON.stringify([...ids, id]));
            return next;
        });
        if (committed) return committed;
        const replay = await this.read(id); if (!replay) throw new KanbanError('CORRUPT_RECEIPT'); return replay;
    }
}
function messageDeadline(state:KanbanState):number|null|undefined {
    if(state.workflow||!state.board.policy)return;
    const next=scheduledScanAt(state);
    return Number.isFinite(next)?next:null;
}

function indexMeta(raw:string|undefined):DecisionIndexMeta|undefined {
    return raw?JSON.parse(raw) as DecisionIndexMeta:undefined;
}

function indexWrites(id:string,generation:string,previous:import('./contracts').KanbanRecordSummary[],next:import('./contracts').KanbanRecordSummary[]){
    const before=decisionIndexRows(id,previous),after=decisionIndexRows(id,next);
    return [...rowChanges({raw:null,rows:before.rows},{raw:null,rows:after.rows}),
        {key:decisionIndexMetaKey(id),value:JSON.stringify({generation,counts:after.counts} satisfies DecisionIndexMeta)}];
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
