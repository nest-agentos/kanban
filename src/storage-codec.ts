import {restoreTaskIdentity} from './task-identity';
import {randomUUID, sha256HexSync} from './utils';
import type {KanbanArchivedItem,KanbanBoard,KanbanItem,KanbanItemContext,KanbanProjectRecord} from './contracts';
import {summary} from './planning';
import {recordSummary} from './project-records';
import {KanbanError, type KanbanReadView, type KanbanState, type KanbanStoredEntity} from './ports';
import {requireValue} from './rules';

export interface KanbanBodyStore {
    read(sha256: string): Promise<ArrayBuffer | null>;
    write(sha256: string, bytes: ArrayBuffer): Promise<void>;
}
interface Manifest {
    generation:string;
    boardId:string;
    state:Omit<KanbanState,'board'|'sequence'>;
    itemIndex:KanbanReadView['items'];
    recordIndex:KanbanReadView['records'];
}
interface LegacyManifest extends Omit<Manifest,'state'|'boardId'> {layout:2;state:KanbanState;itemIds:string[];recordIds:string[]}
export interface BoardHead {layout:3; board:KanbanBoard; sequence:number; generation:string; messageIdleUntil?:number|null}
interface BodyRef {body: 'kanban-body/v1'; sha256: string; bytes: number}
export interface StoredBoard {raw:string|null;marker?:string;head?:BoardHead;manifest?:Manifest;generation?:string;rows:Record<string,string>}
export const boardKey = (id: string): string => `board/${encodeURIComponent(id)}`;
export const boardViewKey=(id:string):string=>`board-view/${encodeURIComponent(id)}`;

export function splitBoard(raw:string|null):BoardHead|undefined {
    if(raw===null||!raw.startsWith('{"layout":3,'))return;
    const head=JSON.parse(raw) as BoardHead;
    requireValue(head.layout===3&&head.board?.id&&head.generation&&Number.isSafeInteger(head.sequence),'INVALID_STORAGE');
    return head;
}

export function requireHead(raw:string):BoardHead {
    const head=splitBoard(raw);
    requireValue(head,'INVALID_STORAGE');
    return head;
}

export function encodeBoardHead(state:KanbanState,generation:string,messageIdleUntil?:number|null):string {
    const {items:_,...board}=state.board;
    return JSON.stringify({layout:3,board:{...board,items:[]},sequence:state.sequence,generation,messageIdleUntil});
}

export function boardSnapshot(marker:string|null,view:string|null):Pick<StoredBoard,'raw'|'marker'|'head'|'manifest'> {
    const head=splitBoard(marker);
    if(marker===null)return {raw:null};
    requireValue(head&&view!==null&&view.startsWith('{"generation":'+JSON.stringify(head.generation)+','),'INVALID_STORAGE');
    return {raw:view,marker,head,manifest:JSON.parse(view) as Manifest};
}

export async function pointRecord(row:string|null,id:string,bodies?:KanbanBodyStore):Promise<KanbanProjectRecord> {
    requireValue(row!==null,'RECORD_NOT_FOUND');
    const record=await decodeRow<KanbanProjectRecord>(row,bodies);
    requireValue(record.id===id,'INVALID_STORAGE');
    return record;
}

export async function pointItem(head:BoardHead,row:string|null,archive:string|null,id:string,bodies?:KanbanBodyStore):Promise<KanbanItemContext> {
    const {items:_,...board}=head.board;
    if(row!==null){
        const item=restoreTaskIdentity(await decodeRow<KanbanItem>(row,bodies));
        requireValue(item.id===id,'INVALID_STORAGE');
        return {board,item};
    }
    requireValue(archive!==null,'ITEM_NOT_FOUND');
    const record=await decodeRow<KanbanArchivedItem>(archive,bodies);
    requireValue(record.item.id===id,'INVALID_STORAGE');
    return {board,item:restoreTaskIdentity(record.item),archive:{archivedAt:record.archivedAt,reason:record.reason}};
}

export const archiveKey = (board: string, item: string): string => `archive/${encodeURIComponent(board)}/${encodeURIComponent(item)}`;
export const rowKey = (kind: 'item' | 'record', board: string, id: string): string => `${kind}/${encodeURIComponent(board)}/${encodeURIComponent(id)}`;

/** Decode only the selected entity; unrelated bodies never enter a detail query. */
export async function hydrateEntity(snapshot:Pick<StoredBoard,'raw'|'head'|'manifest'>,row:string|null,kind:'item'|'record',id:string,bodies?:KanbanBodyStore):Promise<KanbanStoredEntity|null> {
    const view=indexedView(snapshot);
    if(!view)return null;
    if (!(kind === 'item' ? view.items : view.records).some(value => value.id === id)) return {view};
    requireValue(typeof row === 'string', 'MISSING_STORAGE_ROW');
    const value = await decodeRow<KanbanItem | KanbanProjectRecord>(row, bodies);
    requireValue(value.id === id, 'INVALID_STORAGE'); if(kind==='item')restoreTaskIdentity(value as KanbanItem);return {view, value};
}

export function rowKeys({raw,manifest:saved}:Pick<StoredBoard,'raw'|'manifest'>):string[] {
    if(raw===null)return [];
    requireValue(saved?.boardId&&Array.isArray(saved.itemIndex)&&Array.isArray(saved.recordIndex),'INVALID_STORAGE');
    return [...saved.itemIndex.map(row=>rowKey('item',saved.boardId,row.id)),...saved.recordIndex.map(row=>rowKey('record',saved.boardId,row.id))];
}
export async function hydrate(saved: StoredBoard, bodies?: KanbanBodyStore): Promise<KanbanState | null> {
    if (saved.raw === null) return null;
    const view=indexedView(saved)!;
    const state=view.state,id=state.board.id;
    state.board.items=await Promise.all(view.items.map(async ({id:itemId})=>{
        const item = await decodeRow<KanbanItem>(requiredRow(saved, rowKey('item', id, itemId)), bodies);
        requireValue(item.id === itemId, 'INVALID_STORAGE'); return restoreTaskIdentity(item);
    }));
    state.records = await Promise.all(view.records.map(async ({id:recordId})=>{
        const record = await decodeRow<KanbanProjectRecord>(requiredRow(saved, rowKey('record', id, recordId)), bodies);
        requireValue(record.id === recordId, 'INVALID_STORAGE'); return record;
    }));
    return state;
}
export async function encodeBoard(state: KanbanState, bodies?: KanbanBodyStore, previous: StoredBoard['rows'] = {}): Promise<StoredBoard> {
    const rows: Record<string, string> = {}, id = state.board.id;
    for (const item of state.board.items) {
        const key=rowKey('item',id,item.id);
        rows[key]=await encodeRow(item,bodies,previous[key]);
    }
    for (const record of state.records ?? []) {
        const key=rowKey('record',id,record.id);
        rows[key]=await encodeRow(record,bodies,previous[key]);
    }
    const view=serializeView(state,state.board.items.map(summary),(state.records??[]).map(recordSummary));
    return {...view,rows};
}

function serializeView(state:KanbanState,itemIndex:Manifest['itemIndex'],recordIndex:Manifest['recordIndex'],generation=randomUUID()) {
    const {board,sequence:_,...rest}=state;
    const manifest:Manifest={generation,boardId:board.id,state:{...rest,records:[]},itemIndex,recordIndex};
    return {raw:JSON.stringify(manifest),generation};
}
export function rowChanges(before: StoredBoard, after: StoredBoard): Array<{key: string; value: string | null}> {
    const writes = Object.entries(after.rows).filter(([key, value]) => before.rows[key] !== value).map(([key, value]) => ({key, value: value as string | null}));
    for (const key of Object.keys(before.rows)) if (!(key in after.rows)) writes.push({key, value: null});
    return writes;
}
export function receiptDigest(fingerprint: string): string {return `sha256:v1:${sha256HexSync(fingerprint)}`;}
export function verifyReceipt(saved: string, fingerprint: string): void {
    requireValue(saved === fingerprint || saved === receiptDigest(fingerprint), 'IDEMPOTENCY_CONFLICT');
}
export async function encodeRow(value: unknown, bodies?: KanbanBodyStore, verifiedPrevious?:string): Promise<string> {
    const raw=JSON.stringify(value);
    if(raw===verifiedPrevious||!bodies)return raw;
    const bytes=new TextEncoder().encode(raw);
    if(bytes.length<=8192)return raw;
    const ref: BodyRef = {body: 'kanban-body/v1', sha256: sha256HexSync(bytes), bytes: bytes.length};
    const reference=JSON.stringify(ref);
    // The write snapshot already verified this immutable body during hydration.
    if(reference===verifiedPrevious)return reference;
    // Body publication precedes the referencing transaction; unreferenced files are retained.
    const existing = await bodies.read(ref.sha256);
    if (existing !== null) verifyBody(existing, ref);
    else {
        let failure: unknown;
        try {await bodies.write(ref.sha256, bytes.buffer);} catch (error) {failure = error;}
        const confirmed = await bodies.read(ref.sha256);
        if (confirmed === null) throw failure ?? new KanbanError('BODY_WRITE_UNCONFIRMED');
        verifyBody(confirmed, ref);
    }
    return reference;
}
export async function decodeRow<T>(raw: string, bodies?: KanbanBodyStore): Promise<T> {
    const parsed = JSON.parse(raw) as BodyRef;
    if (parsed?.body !== 'kanban-body/v1') return parsed as T;
    requireValue(/^[a-f0-9]{64}$/.test(parsed.sha256) && Number.isSafeInteger(parsed.bytes) && parsed.bytes > 8192, 'INVALID_BODY_REFERENCE');
    requireValue(bodies, 'BODY_STORE_REQUIRED'); const bytes = await bodies.read(parsed.sha256);
    requireValue(bytes !== null, 'BODY_MISSING'); verifyBody(bytes, parsed);
    return JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes)) as T;
}
function verifyBody(bytes: ArrayBuffer, ref: BodyRef): void {
    requireValue(bytes instanceof ArrayBuffer && bytes.byteLength === ref.bytes && sha256HexSync(bytes) === ref.sha256, 'BODY_INTEGRITY');
}
function requiredRow(saved: StoredBoard, key: string): string {requireValue(typeof saved.rows[key] === 'string', 'MISSING_STORAGE_ROW'); return saved.rows[key];}
export function validateState(state: KanbanState): KanbanState {
    requireValue(state?.schema === 1 && state.board && Array.isArray(state.board.items) && Array.isArray(state.events), 'INVALID_STORAGE');
    state.board.items.forEach(restoreTaskIdentity);state.archiveIndex?.forEach(restoreTaskIdentity);return state;
}

export function indexedView({raw,head,manifest:parsed}:Pick<StoredBoard,'raw'|'head'|'manifest'>):KanbanReadView|null {
    if(raw===null)return null;
    requireValue(head&&parsed?.boardId===head.board.id&&parsed.generation===head.generation
        &&Array.isArray(parsed.itemIndex)&&Array.isArray(parsed.recordIndex),'INVALID_STORAGE');
    const state=validateState({...parsed.state,board:head.board,sequence:head.sequence});
    return {generation:head.generation,state,items:parsed.itemIndex.map(restoreTaskIdentity),records:parsed.recordIndex};
}

/** Move an indexed legacy manifest without re-encoding or opening its bodies. */
export function repackLegacyView(raw:string):{state:KanbanState;items:Manifest['itemIndex'];entries:StoredBoard}|undefined {
    const legacy=JSON.parse(raw) as LegacyManifest;
    if(legacy.layout!==2)return;
    const state=validateState(legacy.state);
    requireValue(sameIndex(legacy.itemIds,legacy.itemIndex)&&sameIndex(legacy.recordIds,legacy.recordIndex),'INVALID_STORAGE');
    const entries=serializeView(state,legacy.itemIndex,legacy.recordIndex,legacy.generation);
    return {state,items:legacy.itemIndex,entries:{...entries,rows:{}}};
}

function sameIndex(ids:string[],rows:{id:string}[]):boolean {
    return Array.isArray(ids)&&Array.isArray(rows)&&ids.length===rows.length&&ids.every((id,index)=>rows[index]?.id===id);
}

export function viewFromState(state: KanbanState): KanbanReadView {
    return {state: {...state, board: {...state.board, items: []}, records: []}, items: state.board.items.map(summary), records: (state.records ?? []).map(recordSummary)};
}
