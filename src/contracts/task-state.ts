import type {KanbanAnalysisStatus} from './automation';
import type {KanbanPlanning} from './planning';
import type {KanbanExternalReference, KanbanPrincipal} from './configuration';

export interface KanbanLaunch {
    mode?: 'automatic' | 'manual';
    startAt: number; analysisEpoch?: string; analysisPreparation?: KanbanExternalReference; requestedAt?: number; admittedAt?: number;
    editing?: {persistent?: boolean; id: string; principal: KanbanPrincipal; expiresAt: number};
}
export interface KanbanTaskControl {
    id: string; dispatchId?: string; action: 'pause' | 'resume' | 'cancel';
    state: 'requested' | 'accepted' | 'paused' | 'resumed' | 'cancelled' | 'failed' | 'unknown'; code?: string;
}
export interface KanbanTaskIssue {id: string; attemptId: string; type: 'clarification' | 'error'; summary?:string; handler?:'self'|'parent'; resolvedBy?: string}
export type KanbanTaskPhase = 'waiting-start' | 'analyzing' | 'queued' | 'waiting-dependency' | 'preparing' | 'running'
    | 'cancelling' | 'pausing' | 'paused' | 'resuming' | 'waiting-input' | 'error' | 'review' | 'completed' | 'cancelled' | 'unknown' | 'waiting-verification';
export interface KanbanTaskProjection {
    blockingChild?:{id:string;title?:string};
    verification?: import('./batch-verification').KanbanVerificationStatus[];
    completion?: 'accepted' | 'waived' | 'mixed' | 'children';
    cleanupAllowed?: boolean;
    phase: KanbanTaskPhase; reason?: string; reasonDetail?:string; startAt?: number; sessionId?: string; dispatchId?: string;
    actions: Array<'delete' | 'run' | 'edit' | 'cancel' | 'pause' | 'resume' | 'fix' | 'open-session' | 'resolve' | 'review'>;
}
export interface KanbanExecutionCheckWaiver {id:string;dispatchId:string;checks:string[];reason:string;acceptance:string;actor:import('./contracts').KanbanActor;at:number}
export type KanbanTaskCommand =
    | {type:'waive-execution-checks';itemId:string;dispatchId:string;expectedItemRevision:number;waiver:Pick<KanbanExecutionCheckWaiver,'id'|'checks'|'reason'>}
    | {type:'mark-planning'|'finish-planning';itemId:string}
    | {type: 'reopen-item'; itemId: string; reopenId: string}
    | {type: 'begin-edit'; itemId: string; editId: string; leaseMs: number}
    | {type: 'end-edit'; itemId: string; editId: string}
    | {type: 'save-edit'; itemId: string; editId: string; title: string; responsibility: string; acceptance: string; planning: KanbanPlanning; launchMode?: 'automatic' | 'manual'; externalRefs?: KanbanExternalReference[]}
    | {type: 'retry-analysis'; itemId: string; retryId: string; preparation?: {target: KanbanExternalReference; expectedItemRevision: number}}
    | {type: 'set-launch-mode'; itemId: string; mode: 'automatic' | 'manual'}
    | {type: 'request-run'; itemId: string}
    | {type: 'admit-item'; itemId: string; trigger: 'manual' | 'automatic'}
    | {type: 'report-analysis'; itemId: string; operationId: string; status: KanbanAnalysisStatus}
    | {type: 'request-control'; itemId: string; controlId: string; action: 'pause' | 'resume' | 'cancel'}
    | {type: 'control-receipt'; itemId: string; controlId: string; state: KanbanTaskControl['state']; code?: string}
    | {type: 'report-issue'; itemId: string; issue: KanbanTaskIssue}
    | {type: 'resolve-issue'; itemId: string; issueId: string; attemptId: string; resolvedBy: string};

export interface KanbanFixSession {code?: string; id:string;boardId:string;itemId:string;sessionId:string;state:'clarifying'|'frozen'|'accepted'|'cancelling'|'cancelled';createdItemId?:string}
