import type {KanbanService} from './contracts';
import type {KanbanItemPage, KanbanItemQuery, KanbanItemSummary} from './planning';
export type KanbanSessionPhase = 'running' | 'queued' | 'waiting' | 'waiting-input' | 'waiting-approval' | 'paused' | 'idle' | 'completed' | 'failed' | 'cancelled' | 'unknown';
export interface KanbanExecutionSession {
    interactionIds?:string[];
    sessionId: string; resourceId?:string; title?: string; state: KanbanSessionPhase;
    createdAt?: number;
    lastActivityAt?: number; observedAt?: number; stale: boolean; recent: boolean; code?: string;
}
export interface KanbanPlanningSession extends KanbanExecutionSession {workDirectory?:import('./configuration').KanbanExternalReference;itemId: string; analysisId: string; coordination?:{id:string;state:string;code?:string;summary?:string;suggestions?:Array<{itemId:string;action:string;reason:string}>}}
export interface KanbanSessionActivityQuery extends KanbanItemQuery {execution?: 'all' | 'running' | 'recent' | 'active'}
export interface KanbanSessionItemSummary extends KanbanItemSummary {execution?: KanbanExecutionSession}
export interface KanbanSessionItemPage extends Omit<KanbanItemPage,'items'|'attentionItems'|'groups'> {groups?:Array<{parentId:string;total:number;items:KanbanSessionItemSummary[]}>;attentionItems?:KanbanSessionItemSummary[];items: KanbanSessionItemSummary[]}
export type KanbanSessionPurpose = 'execution' | 'planning' | 'fix' | 'finalization' | 'discussion';
/** A run belongs to a Session; continuing it does not create another Session. */
export interface KanbanSessionExecution {
    id: string; purpose: KanbanSessionPurpose; dispatchId?: string; attempt?: number;
    previousDispatchId?: string; roundId?: string; turnId?: string;
    state?: KanbanSessionPhase; outcome?: import('./workflow').KanbanDispatch['outcome'];
    createdAt?: number; completedAt?: number; code?: string;
    resources?: Array<{label: string; value: string}>;
}
export interface KanbanSessionAssociation {sessionId: string; purpose: KanbanSessionPurpose; execution?: KanbanSessionExecution}
export interface KanbanRelatedSession extends KanbanExecutionSession {
    current: boolean; purposes: KanbanSessionPurpose[]; executions: KanbanSessionExecution[];
}
export interface KanbanSessionDetailQuery {includeRelated?: boolean}
export interface KanbanExecutionSessionDetail {
    continuation?: {previousDispatchId: string};
    current?: KanbanExecutionSession;
    history: Array<{sessionId: string; bindingId?: string; current: boolean}>;
    /** Loaded explicitly so activity polling never enumerates historical Sessions. */
    sessions?: KanbanRelatedSession[];
    sessionsCode?: string;
}

/** Transport-facing service with optional authorized resource activity. */
export interface KanbanClient extends KanbanService {
    taskSnapshot?(boardId:string,itemId:string,options?:import('./task-snapshot').KanbanTaskSnapshotOptions):Promise<import('./task-snapshot').KanbanTaskSnapshot>;
    boardSettings?(boardId:string):Promise<import('./settings').KanbanBoardSettingsCatalog>;
    previewTaskRestart?(boardId:string,itemId:string):Promise<import('./task-restart').KanbanRestartPreview>;
    restartTask?(boardId:string,request:import('./task-restart').KanbanRestartRequest):Promise<import('./task-restart').KanbanRestartResult>;
    cancelBoard?(boardId: string, request: {operationId:string; expectedRevision:number}): Promise<void>;
    requestBoardDeletion?(boardId:string, request:import('./deletion').KanbanDeletionRequest & {mode:'drain'|'cancel'}):Promise<void>;
    previewDeletion?(boardId: string): Promise<import('./deletion').KanbanDeletionPreview>;
    deleteBoard?(boardId: string, request: import('./deletion').KanbanDeletionRequest): Promise<void>;
    itemOperations?(boardId: string, itemId: string): Promise<import('./operations').KanbanItemOperations>;
    runItemOperation?(boardId: string, request: import('./operations').KanbanItemOperationRequest): Promise<import('./operations').KanbanItemOperations>;
    bindItemOperation?(boardId: string, request: import('./operations').KanbanItemOperationBinding): Promise<import('./operations').KanbanItemOperations>;
    boardWorkResources?(boardId:string,query?:import('./work-resources').KanbanBoardWorkResourceQuery):Promise<import('./work-resources').KanbanBoardWorkResourcePage>;
    workResources?(boardId: string, itemId: string, query?: import('./work-resources').KanbanWorkResourceQuery): Promise<import('./work-resources').KanbanWorkResource[]>;
    cleanupWorkResource?(boardId: string, request: import('./work-resources').KanbanWorkResourceCleanup): Promise<import('./work-resources').KanbanWorkResource>;
    replyTask?(boardId:string,request:{itemId:string;attemptId:string;replyTo:string;operationId:string;content:string}):Promise<void>;
    taskFixes?(boardId: string, itemId: string): Promise<import('./task-state').KanbanFixSession[]>;
    cancelFix?(boardId: string, request: {fixId: string; operationId: string}): Promise<import('./task-state').KanbanFixSession>;
    archiveRecords?(boardId:string,request:import('./record-archive').KanbanRecordArchiveRequest):Promise<import('./record-archive').KanbanRecordArchiveResult>;
    controlRecord?(boardId: string, request: {recordId: string; operationId: string; action: 'pause' | 'resume' | 'cancel' | 'archive' | 'delete' | 'restart' | 'dismiss-attention'; expectedRevision?:number;attentionFingerprint?:string}): Promise<void>;
    fixTask?(boardId:string,request:{itemId:string;operationId:string}):Promise<import('./task-state').KanbanFixSession>;
    itemResources?(boardId:string,parentId?:string):Promise<import('./record-execution').KanbanItemResourceCatalog>;
    checkTaskConfiguration?(boardId:string,itemId:string):Promise<import('./recovery').KanbanTaskConfigurationStatus>;
    reloadTaskConfiguration?(boardId:string,request:{itemId:string;sessionId:string;operationId:string;purpose?:'report-handoff'}):Promise<{operationId:string;revision:string}>;
    inspectTaskReports?(boardId:string,itemId:string):Promise<import('./recovery').KanbanReportUsage>;
    taskRecovery?(boardId:string,itemId:string):Promise<import('./recovery').KanbanTaskRecovery>;
    openTaskRecovery?(boardId:string,request:{itemId:string;operationId:string;expectedRevision?:string}):Promise<import('./recovery').KanbanTaskRecoveryResult>;
    recoverTask?(boardId:string,request:import('./recovery').KanbanTaskRecoveryRequest):Promise<import('./recovery').KanbanTaskRecoveryResult>;
    startRecordConversation?(boardId:string,request:import('./record-conversation').KanbanRecordConversationRequest):Promise<import('./record-conversation').KanbanRecordConversation>;
    openTaskCommunication?(boardId:string,request:{itemId:string;operationId:string}):Promise<import('./record-conversation').KanbanRecordConversation>;
    openTaskCoordination?(boardId:string,request:{itemId:string;operationId:string}):Promise<import('./record-conversation').KanbanRecordConversation>;
    openRecordCoordination?(boardId:string,request:{recordId:string;operationId:string;runId?:string}):Promise<import('./record-conversation').KanbanRecordConversation>;
    removeRecordConversations?(boardId:string,request:import('./record-conversation').KanbanRecordDraftRemovalRequest):Promise<import('./record-conversation').KanbanRecordDraftRemovalResult>;
    controlRecordConversation?(boardId:string,request:import('./record-conversation').KanbanRecordConversationControl):Promise<void>;
    decisionSnapshot?(boardId:string,query?:import('./decision-page').KanbanDecisionQuery):Promise<import('./decision-page').KanbanDecisionSnapshot>;
    batchVerification?(boardId:string,before?:string,batchId?:string):Promise<import('./batch-verification').KanbanBatchVerificationPage>;
    runBatchVerification?(boardId:string,operationId:string):Promise<void>;
    waiveBatchVerification?(boardId:string,request:import('./batch-verification').KanbanVerificationWaiverRequest):Promise<void>;
    configureBatchVerification?(boardId:string,operationId:string,automaticRepair:boolean,timeoutSeconds?:number):Promise<void>;
    recordConversations?(boardId:string):Promise<import('./record-conversation').KanbanRecordConversation[]>;
    recordDelivery?(boardId:string,itemId:string):Promise<import('./verification').KanbanRecordDelivery|undefined>;
    decisionHarnessModels?(boardId:string,projectId:string,profileId:string):Promise<import('./record-conversation').KanbanHarnessModel[]>;
    decisionModules?(): Promise<import('./record-conversation').KanbanDecisionModule[]>;
    recordResources?(): Promise<import('./record-execution').KanbanRecordResource[]>;
    runRecord?(boardId: string, request: import('./record-execution').KanbanRecordRunRequest): Promise<import('./record-execution').KanbanRecordExecution>;
    planningSession?(boardId: string, itemId: string): Promise<KanbanPlanningSession | undefined>;
    recordSessions?(boardId:string,recordId:string,query?:{includeArchived?:boolean}): Promise<KanbanPlanningSession[]>;
    recordExecutions?(boardId: string, recordId: string, query?:{includeManagementTasks?:boolean}): Promise<import('./record-execution').KanbanRecordExecution[]>;
    recordExecutionPage?(boardId:string,recordId:string,query?:{limit?:number;cursor?:string;includeManagementTasks?:boolean|'page'}):Promise<import('./record-execution').KanbanRecordExecutionPage>;
    automationCatalog?(): Promise<import('./automation').KanbanAutomationCatalog>;
    analysisStatus?(boardId: string, itemId: string): Promise<import('./automation').KanbanAnalysisStatus | null>;
    queryActivity?(boardId: string, query?: KanbanSessionActivityQuery): Promise<KanbanSessionItemPage>;
    executionSession?(boardId: string, itemId: string, query?: KanbanSessionDetailQuery): Promise<KanbanExecutionSessionDetail>;
}
