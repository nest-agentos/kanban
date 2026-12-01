import type { KanbanActor, KanbanBoard, KanbanCommand, KanbanDispatch, KanbanEvent, KanbanArchivedItem, KanbanItemSummary } from './contracts';

export interface KanbanState {
    hierarchyVersion?:1;
    workflow?: import('./contracts').KanbanWorkflowState;
    numbering?: {item: number; log: number; decision: number};
    presetVersions?: Record<string, number>;
    records?: import('./contracts').KanbanProjectRecord[];
    discovery?: import('./scan-ports').KanbanDiscoveryState;
    archiveIndex?: KanbanItemSummary[];
    archiveWrites?: Array<{id: string; value: KanbanArchivedItem | null}>;
    restore?: KanbanArchivedItem;
    schema: 1; board: KanbanBoard; sequence: number; events: KanbanEvent[]; escalations: string[];
}
export interface KanbanReadView {
    /** Identifies the exact committed manifest, including changes without a board revision bump. */
    generation?:string;
    /** Board metadata and summary indexes; no item/record bodies. */
    state: KanbanState;
    items: import('./contracts').KanbanItemSummary[];
    records: import('./contracts').KanbanRecordSummary[];
}
export interface KanbanStore {
    /** Validate a new recurring run using the same transaction as its journal commit. */
    assertRecurrenceAdmission?(tx:import('@nestos/vfs-core').ISeqFileTransaction,boardId:string,recordId:string,revision:number):Promise<void>;
    indexedDecisionPage?(boardId:string,request:import('./decision-index').DecisionIndexQuery):Promise<{
        board:KanbanBoard;generation:string;page:import('./contracts').KanbanRecordPage
    }|undefined>;
    appendMessage?(input:KanbanMessageWrite):Promise<number|undefined>;
    heads?(ids:string[]):Promise<KanbanBoard[]>;
    head?(boardId:string):Promise<{board:KanbanBoard;sequence:number;generation?:string}|null>;
    pointRecord?(boardId:string,id:string,authorize:(board:KanbanBoard)=>Promise<void>):Promise<import('./contracts').KanbanProjectRecord>;
    pointItem?(boardId:string,itemId:string,authorize:(board:KanbanBoard)=>Promise<void>,project?:boolean):Promise<KanbanPointItem>;
    entity?(boardId: string, kind: 'item' | 'record', id: string): Promise<KanbanStoredEntity | null>;
    boardId?(number: number): Promise<string | null>;
    view?(id: string): Promise<KanbanReadView | null>;
    ids(): Promise<string[]>;
    archived(boardId: string, itemId: string): Promise<KanbanArchivedItem | null>;
    events(id: string, after: number, limit: number, through: number): Promise<KanbanEvent[]>;
    read(id: string): Promise<KanbanState | null>;
    /** Prepare against the same snapshot used by the reducer and conditional publication. */
    updatePrepared?(id:string,operationId:string,fingerprint:string,
        prepare:(state:KanbanState|null)=>Promise<void>,change:(state:KanbanState|null)=>KanbanState):Promise<KanbanState>;
    update(id: string, operationId: string, fingerprint: string,
        change: (state: KanbanState | null) => KanbanState): Promise<KanbanState>;
}
export interface KanbanMessageWrite {
    boardId:string;request:import('./contracts').KanbanRequest & {command:Extract<KanbanCommand,{type:'message'}>};
    fingerprint:string;actor:KanbanActor;now:number;prepare:(state:KanbanState)=>Promise<void>;
}
export interface KanbanPointItem {
    context:import('./contracts').KanbanItemContext;
    /** Complete projection inputs for a direct item with no related tasks. */
    workflow?:import('./contracts').KanbanWorkflowState;
}
export interface KanbanStoredEntity {
    view: KanbanReadView;
    value?: import('./contracts').KanbanItem | import('./contracts').KanbanProjectRecord;
}
export interface KanbanModuleOptions {
    /** Project outstanding host delivery for coordination plans that have already settled. */
    projectClosedGroups?(boardId:string,items:readonly import('./contracts').KanbanItemSummary[]):Promise<ReadonlyMap<string,Pick<import('./contracts').KanbanTaskProjection,'phase'|'reason'>>>;
    /** Select definition references for a fresh successor; never retain execution resources by default. */
    restartReferences?(references: readonly import('./contracts').KanbanExternalReference[]): import('./contracts').KanbanExternalReference[];
    /** Host supplies metadata within the authorized user's/project's session scope. */
    suggestions?(board: KanbanBoard, kind: import('./contracts').KanbanSuggestionKind, search: string, limit: number): Promise<import('./contracts').KanbanSuggestion[] | undefined>;
    verifyOutputs?(input: {stage?: 'observe' | 'accept'; board: KanbanBoard; itemId: string; dispatchId?: string; outputs: import('./contracts').KanbanArtifactRef[]}): Promise<boolean>;
    onCommitted?(boardId: string, service: import('./contracts').KanbanService, now: number): Promise<void>;
    /** Read and message authorization depend only on the board header and selected task. */
    scopedMessages?:boolean;
    store: KanbanStore;
    /** Trusted identity resolved by the host, never from command payloads. */
    actor: KanbanActor;
    /** Must validate project access, delegated authority and session registration. */
    authorize(input: { actor: KanbanActor; board: KanbanBoard; action: 'create' | 'read' | 'install-content' | KanbanCommand['type']; command?: KanbanCommand }): Promise<void>;
    /** Confirm an automated owner has settled before releasing responsibility. */
    verifyDeletion?(board: KanbanBoard): Promise<void>;
    verifyLifecycle?(board: KanbanBoard, command: KanbanCommand, itemDispatches?:readonly KanbanDispatch[]): Promise<void>;
    verifyRelease?(input: {actor: KanbanActor; board: KanbanBoard; item: import('./contracts').KanbanItem}): Promise<boolean>;
    now?: () => number;
    id?: () => string;
    log(event: { count?:number;readCount?:number;bytes?:number; operationId: string; boardId?: string; sessionId?: string; stage: string; result: 'success' | 'failure'; code?: string; durationMs: number }): void;
}
export class KanbanError extends Error {
    constructor(readonly code: string) { super(code); this.name = 'KanbanError'; }
}

export class KanbanScanNotStartedError extends KanbanError {}
