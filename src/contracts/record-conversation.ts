import type {KanbanRecurrence} from './recurrence';
import type {KanbanExternalReference} from './configuration';
export interface KanbanDecisionModule {id:string;version:string;label:string;description?:string}
export interface KanbanDecisionSourceSession {projectId:string;profileId:string;sessionId:string}
export type KanbanHarnessStage='decision'|'coordination'|'execution';
export type KanbanStageHarnesses=Partial<Record<KanbanHarnessStage,string>>;
export interface KanbanHarnessModelSelection {modelId:string;reasoningEffort?:string}
export type KanbanStageHarnessModels=Partial<Record<KanbanHarnessStage,KanbanHarnessModelSelection>>;
export interface KanbanHarnessModel {id:string;label:string;reasoningEfforts:{id:string;label:string}[]}
export interface KanbanRecordConversationRequest {operationId:string;manualStart?:true;expectedHarnessFingerprint?:string;harnesses?:KanbanStageHarnesses;harnessModels?:KanbanStageHarnessModels;resources?:KanbanExternalReference[];primaryResource?:KanbanExternalReference;moduleIds?:string[];recurrence?:KanbanRecurrence|null;sourceSession?:KanbanDecisionSourceSession}
export interface KanbanRecordConversation {
    id:string;boardId:string;sessionId?:string;resourceId?:string;recordId?:string;
    attentionFingerprint?:string;
    attentionDismissal?:{fingerprint:string;operationId:string;at:number};
    unavailable?:{kind:'project'|'session';code:string;cleanupAllowed:boolean};
    purpose?:'decision'|'coordination';title?:string;scopeSelectionRequired?:boolean;pendingReports?:Array<{id:string;type:'error'|'clarification';handler?:'self'|'parent'}>;
    moduleIds?:string[];
    harnesses?:KanbanStageHarnesses;
    harnessModels?:KanbanStageHarnessModels;
    harnessSelectionEditable?:boolean;
    sourceSession?:KanbanDecisionSourceSession;
    sourceResourceId?:string;
    manualStart?:true;
    recurrence?:KanbanRecurrence|null;
    state:'preparing'|'clarifying'|'draft'|'confirmed'|'blocked'|'cancelling'|'cancelled'|'error';code?:string;createdAt:number;lastActivityAt?:number;resources?:KanbanExternalReference[];primaryResource?:KanbanExternalReference;
}

export interface KanbanRecordConversationControl {
    conversationId:string;operationId:string;action:'dismiss-attention'|'cleanup-reference'|'remove-draft';fingerprint:string;confirmed?:boolean;
}

/** Removing a draft entry never cancels its native Session or removes a formal decision. */
export function conversationDraftRemovalBlocker(value:KanbanRecordConversation):string|undefined {
    if(value.recordId||value.purpose==='coordination'||value.state==='confirmed')return 'CONVERSATION_HAS_RECORD';
    if(value.state==='preparing')return 'CONVERSATION_SUBMISSION_UNSETTLED';
}

export interface KanbanRecordDraftRemovalRequest {requests:KanbanRecordConversationControl[]}
export interface KanbanRecordDraftRemovalResult {items:Array<{conversationId:string;outcome:'removed'|'failed'|'unknown';code?:string}>}
