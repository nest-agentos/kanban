export type {KanbanManualChild} from './recurrence';
export type {KanbanDeferredVerification} from './deferred-verification';
export type {KanbanTaskGroup, KanbanPlanning, KanbanProgress, KanbanItemSummary, KanbanArchivedItem, KanbanItemQuery, KanbanItemPage, KanbanOverview} from './planning';
export type {KanbanReferenceTarget} from './references';
export {kanbanReference} from './references';
export {isKanbanRecurringRunBoard,isKanbanHumanChecklistTask} from './contracts';
export type {KanbanPrincipal, KanbanMember, KanbanWorkType, KanbanColumn, KanbanNotificationPolicy, KanbanExternalReference} from './configuration';
import type {KanbanPolicy} from './contracts';
export function kanbanExecutionLimits(policy:Pick<KanbanPolicy,'maxInProgress'|'maxInProgressPerAssignee'|'maxInProgressPerAgent'>) {
    const inProgress = policy.maxInProgress ?? 8;
    return {inProgress, perAssignee: policy.maxInProgressPerAssignee ?? policy.maxInProgressPerAgent ?? inProgress};
}
export {DEFAULT_KANBAN_WORK_TYPES, executableWorkItem,kanbanChildWorkType} from './configuration';
export type {KanbanTaskSnapshot,KanbanTaskSnapshotOptions,KanbanPreparedTask,KanbanTaskRead} from './task-snapshot';
export type {KanbanActor, KanbanEstimate, KanbanPolicy, KanbanParticipant, KanbanAssignment, KanbanItem, KanbanBoard, KanbanEvent, KanbanCommand, KanbanRequest, KanbanBoardSummary, KanbanBoardHeader, KanbanItemContext, KanbanService, KanbanBoardInput} from './contracts';
export type {KanbanSuggestionKind, KanbanSuggestionQuery, KanbanSuggestion, KanbanSuggestionPage} from './suggestions';
export type {KanbanSourceRef, KanbanDiscoveryChange, KanbanDiscoveryBatch} from './source';
export type {KanbanDecisionDependency, KanbanText, KanbanAmendment, KanbanProjectRecord, KanbanRecordActivity, KanbanRecordParticipationTarget, KanbanRecordProgress, KanbanRecordInput, KanbanRecordSummary, KanbanRecordQuery, KanbanDecisionRecordQuery, KanbanRecordPage} from './context';
export type {KanbanRecurrence,KanbanRecurrenceFence,KanbanRecurrenceReservation} from './recurrence';
export type {KanbanArtifactRef, KanbanWorkDefinition, KanbanWorkPlan, KanbanPublishedPlan, KanbanDispatch, KanbanWorkflowState, KanbanWorkflowCommand} from './workflow';

export type {KanbanScanSession, KanbanScanText, KanbanScanConnection, KanbanScanPolicy, KanbanScanInput, KanbanDiscoveryResult} from './discovery';
export {DEFAULT_KANBAN_SCAN_POLICY} from './discovery';
export type {KanbanClient, KanbanSessionPhase, KanbanExecutionSession, KanbanPlanningSession, KanbanSessionActivityQuery, KanbanSessionItemSummary, KanbanSessionItemPage, KanbanExecutionSessionDetail} from './activity';
export {recordAttentionFingerprint,conversationAttentionFingerprint} from './record-attention';
export type {KanbanSessionPurpose, KanbanSessionExecution, KanbanSessionAssociation, KanbanRelatedSession, KanbanSessionDetailQuery} from './activity';
export type {KanbanContent, KanbanContentItem, KanbanContentRecord, KanbanContentAmendment} from './content';
export type {KanbanAutomationSettings, KanbanAutomationOption, KanbanAutomationTarget, KanbanAutomationCatalog, KanbanAnalysisStatus} from './automation';
export {sameAutomationBinding} from './automation';
export type {KanbanItemResourceCatalog, KanbanRecordResource, KanbanRecordExecution, KanbanRecordExecutionPage, KanbanRecordRunRequest} from './record-execution';
export type {KanbanWorkResource, KanbanWorkResourceCleanup, KanbanWorkResourceQuery} from './work-resources';
export type {KanbanOperationContributor, KanbanOperationFact, KanbanOperationAttention, KanbanOperationChoice, KanbanOperationField, KanbanItemOperation, KanbanItemOperations, KanbanItemOperationRequest, KanbanItemOperationBinding,KanbanOperationPluginDescriptor} from './operations';

export type {KanbanDeletionPreview, KanbanDeletionRequest} from './deletion';

export {boardAllowsStart, boardControlPhase} from './board-control';
export type {KanbanBoardControl} from './board-control';

export type {KanbanExecutionCheckWaiver, KanbanLaunch, KanbanTaskControl, KanbanTaskIssue, KanbanTaskPhase, KanbanTaskProjection, KanbanTaskCommand, KanbanFixSession} from './task-state';

export {projectKanbanTask,taskStartAt,taskDue,taskEditing,TASK_START_DELAY_MS} from './task-projection';

export {kanbanVerificationOptions, kanbanVerificationMode} from './verification';
export type {KanbanVerificationMode, KanbanVerificationOptions} from './verification';

export type {KanbanDecisionModule,KanbanRecordConversation,KanbanRecordConversationRequest,KanbanStageHarnesses, KanbanStageHarnessModels, KanbanHarnessStage, KanbanHarnessModelSelection, KanbanHarnessModel, KanbanDecisionSourceSession,KanbanRecordConversationControl} from './record-conversation';

export type {KanbanTaskRecovery,KanbanTaskRecoveryRequest,KanbanTaskRecoveryResult,KanbanReportUsage,KanbanRecoveryReceipt,KanbanTaskConfigurationStatus} from './recovery';

export type {KanbanRestartPreview,KanbanRestartRequest,KanbanRestartResult} from './task-restart';

export {taskCleanupAllowed} from './task-cleanup';

export {kanbanTaskType} from './task-type';
export type {KanbanTaskType} from './task-type';

export type {KanbanBoardWorkResource,KanbanBoardWorkResourceQuery,KanbanBoardWorkResourcePage,KanbanWorkResourceTask} from './work-resources';

export type {KanbanBoardSetting,KanbanBoardSettingsCatalog} from './settings';

export type {KanbanOperationWaiver, KanbanAcceptanceResult} from './operation-waiver';

export {recordArchiveBlocker} from './record-archive';
export type {KanbanRecordArchiveRequest,KanbanRecordArchiveResult} from './record-archive';

export {kanbanColumnStatus,kanbanAttentionRank,kanbanTaskListViews,kanbanTaskListState,type KanbanTaskListState} from './task-display';

export type {KanbanDecisionRow,KanbanDecisionPage,KanbanDecisionSnapshot,KanbanDecisionQuery,DecisionSort} from './decision-page';
export type {KanbanBatchVerificationState,KanbanVerificationWaiver,KanbanVerificationWaiverRequest,KanbanVerificationCaseResult, KanbanVerificationStatus,KanbanBatchVerificationEntry,KanbanVerificationBatch,KanbanVerificationBatchItem,KanbanBatchVerificationPage,KanbanProjectVerificationTask} from './batch-verification';
export {DEFAULT_DECISION_SORT,DEFAULT_DECISION_PAGE_SIZE,MAX_DECISION_PAGE_SIZE,decisionSorts} from './decision-page';
export {decisionRowState,decisionRowPriority} from './decision-row-state';
export {decisionSort,compareDecisionRows} from './decision-sort';

export {DECISION_SORT_PREFERENCE_KEY,DECISION_SEARCH_LIMIT,decisionFilterStates,type DecisionFilterState,type KanbanDecisionFilters} from './decision-page';
export {decisionRecordsQuery,readDecisionRecords,decisionRows,decisionPageFilter} from './decision-filters';
export type {KanbanPreparedDecision} from './decision-page';

export {conversationDraftRemovalBlocker} from './record-conversation';
export type {KanbanRecordDraftRemovalRequest,KanbanRecordDraftRemovalResult} from './record-conversation';

export type {KanbanRecordDelivery} from './verification';

export {projectKanbanSkills, affectedKanbanSkillSessions} from './skill-contributions';
export type {KanbanSkillContribution, KanbanSkillScope, KanbanSkillProjection, KanbanSkillResource, KanbanSkillSource, KanbanSkillProvider, KanbanSkillProviderContext} from './skill-contributions';
