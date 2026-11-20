import type {KanbanRecordSummary,KanbanRecordPage} from './context';
import type {KanbanRecordConversation} from './record-conversation';
import type {KanbanExternalReference} from './configuration';
import type {KanbanBoardSummary} from './contracts';
import type {KanbanRecordResource} from './record-execution';
export type KanbanDecisionRow={kind:'record';value:KanbanRecordSummary;conversation?:KanbanRecordConversation;conversations?:KanbanRecordConversation[]}|{kind:'conversation';value:KanbanRecordConversation};
export const decisionSorts=['title-asc','title-desc','activity-desc','activity-asc','created-desc','created-asc','progress-asc','progress-desc','project-asc','project-desc','attention'] as const;
export type DecisionSort=typeof decisionSorts[number];
export const DEFAULT_DECISION_SORT:DecisionSort='title-asc';
export interface KanbanDecisionQuery {resource?:KanbanExternalReference;cursor?:string;sort?:DecisionSort;attentionOnly?:boolean;archived?:boolean;sections?:Array<'page'|'catalog'|'projects'|'attention'>;locale?:string}
export interface KanbanDecisionPage extends KanbanRecordPage {decisionRows:KanbanDecisionRow[];conversationCode?:string;conversationSignature?:string;attentionTotal?:number;dismissAvailable?:boolean;dismissConversationAvailable?:boolean}
export interface KanbanDecisionConversationQuery {recordIds:string[];includeDrafts:boolean;resource?:KanbanExternalReference}
export interface KanbanDecisionAttention {count?:number;revision?:number;code?:string}
export interface KanbanDecisionSnapshot {dependencyBoards?:string[];attention?:KanbanDecisionAttention;page?:KanbanDecisionPage;boards?:KanbanBoardSummary[];resources?:KanbanRecordResource[];resourceCode?:string;observedAt:number}

export const DECISION_SORT_PREFERENCE_KEY='kanban.decision-sort.v1';
export interface KanbanPreparedDecision {boardId:string;query:KanbanDecisionQuery;value?:KanbanDecisionSnapshot;code?:string}
