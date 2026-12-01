export type KanbanBatchVerificationState = 'waiting-deployment' | 'waiting-verification' | 'verifying'
    | 'passed' | 'retry' | 'failed' | 'repairing' | 'manual' | 'waived' | 'superseded';

export interface KanbanVerificationWaiverRequest {
    operationId: string; batchId: string; entryId: string; reason: string;
    /** Optional case IDs to waive individually; omit to waive all remaining unresolved cases on the entry. */
    caseIds?: string[];
}
export interface KanbanVerificationWaiver extends KanbanVerificationWaiverRequest {
    actor: import('./configuration').KanbanPrincipal; at: number;
}

export interface KanbanVerificationCaseResult {
    id: string;
    kind?: 'baseline' | 'check' | 'manual';
    outcome: 'passed' | 'failed' | 'retry' | 'manual' | 'missing';
    code?: string;
    evidence?: string;
    waiver?: KanbanVerificationWaiver;
}

export interface KanbanBatchVerificationEntry {
    id: string; boardId: string; recordId: string; recordRevision: number;
    taskBoardId: string; itemId: string; projectId: string; title: string;
    mergeOperationId: string; sourceCommit: string;
    state: KanbanBatchVerificationState; updatedAt: number;
    batchId?: string; version?: string; code?: string; evidence?: string;
    repairAttempts?: number; sessionResource?: string; waiver?: KanbanVerificationWaiver;
}

export type KanbanVerificationStatus = Pick<KanbanBatchVerificationEntry,
    'boardId' | 'projectId' | 'batchId' | 'state' | 'code' | 'waiver'>;

export interface KanbanVerificationBatchItem {
    id: string; title: string;
    outcome?: 'passed' | 'failed' | 'retry' | 'manual';
    code?: string; evidence?: string; waiver?: KanbanVerificationWaiver;
    cases?: KanbanVerificationCaseResult[];
    boardId?: string; recordId?: string; taskBoardId?: string; itemId?: string;
    sessionResource?: string;
}

export interface KanbanVerificationBatch {
    id: string; serviceId: string; version: string; sourceCommit: string;
    projectId?: string;
    createdAt: number; completedAt?: number; code?: string;
    items: KanbanVerificationBatchItem[];
}

export interface KanbanProjectVerificationTask {
    id: string; projectId: string; projectName?: string; createdAt: number;
    lastCheckedAt?: number; pending: number;
    state: 'idle' | 'waiting-deployment' | 'waiting-verification' | 'verifying' | 'manual' | 'paused';
}

export interface KanbanBatchVerificationPage {
    entries: KanbanBatchVerificationEntry[];
    batches: KanbanVerificationBatch[];
    projectTasks?: KanbanProjectVerificationTask[];
    before?: string;
    automaticRepair: boolean;
    timeoutSeconds?: number;
    canWaive?: boolean;
}
