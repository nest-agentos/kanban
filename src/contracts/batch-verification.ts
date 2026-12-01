export type KanbanBatchVerificationState = 'waiting-deployment' | 'waiting-verification' | 'verifying'
    | 'passed' | 'retry' | 'failed' | 'repairing' | 'manual' | 'superseded';

export interface KanbanBatchVerificationEntry {
    id: string; boardId: string; recordId: string; recordRevision: number;
    taskBoardId: string; itemId: string; projectId: string; title: string;
    mergeOperationId: string; sourceCommit: string;
    state: KanbanBatchVerificationState; updatedAt: number;
    batchId?: string; version?: string; code?: string; evidence?: string;
    repairAttempts?: number; sessionResource?: string;
}

export type KanbanVerificationStatus = Pick<KanbanBatchVerificationEntry,
    'boardId' | 'projectId' | 'batchId' | 'state' | 'code'>;

export interface KanbanVerificationBatch {
    id: string; serviceId: string; version: string; sourceCommit: string;
    projectId?: string;
    createdAt: number; completedAt?: number; code?: string;
    items: Array<{id: string; title: string; outcome?: 'passed' | 'failed' | 'retry' | 'manual'; code?: string; evidence?: string}>;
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
}
