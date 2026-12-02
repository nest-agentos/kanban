import type {KanbanDecisionRow as DecisionTableRow} from './decision-page';
import {DEFAULT_DECISION_SORT,decisionSorts,type DecisionSort} from './decision-page';
import {decisionRowPriority,decisionRowState} from './decision-row-state';

const identifier=(row:DecisionTableRow)=>row.kind==='record'?String(row.value.number??row.value.id):'';
const stableOrder=(left:DecisionTableRow,right:DecisionTableRow)=>left.value.id.localeCompare(right.value.id)||left.kind.localeCompare(right.kind);
const textCollator=new Intl.Collator(undefined,{numeric:true,sensitivity:'base'});
const progressStates=['draft','waiting','running','needs-action','checking','failed','cancelling','waiting-verification','cancelled','completed','rejected','superseded'];
export function decisionSort(value:unknown):DecisionSort {
    return decisionSorts.includes(value as DecisionSort)?value as DecisionSort:DEFAULT_DECISION_SORT;
}
export function compareDecisionRows(left:DecisionTableRow,right:DecisionTableRow,sort:DecisionSort,projectLabel?:(row:DecisionTableRow)=>string,collator=textCollator):number {
    return compareDecisionOrder(left,right,sort,projectLabel,collator)||stableOrder(left,right);
}

function compareDecisionOrder(left:DecisionTableRow,right:DecisionTableRow,sort:DecisionSort,projectLabel:((row:DecisionTableRow)=>string)|undefined,collator:Intl.Collator):number {
    if(sort==='priority')return comparePriority(left,right,collator);
    if(sort==='attention')return decisionRowPriority(left)-decisionRowPriority(right)||compareActivity(right,left);
    const [first,second]=sort.endsWith('-asc')?[left,right]:[right,left];
    if(sort.startsWith('title-'))return Number(right.kind==='conversation')-Number(left.kind==='conversation')||
        compareSegmentedIdentifiers(identifier(first),identifier(second),collator)||collator.compare(first.value.title??'',second.value.title??'');
    if(sort.startsWith('created-'))return first.value.createdAt-second.value.createdAt;
    if(sort.startsWith('activity-'))return compareActivity(first,second);
    if(sort.startsWith('project-'))return collator.compare(projectLabel?.(first)??'',projectLabel?.(second)??'');
    return progressStates.indexOf(decisionRowState(first).state)-progressStates.indexOf(decisionRowState(second).state);
}

function compareActivity(left:DecisionTableRow,right:DecisionTableRow):number {
    return decisionRowState(left).lastActivityAt-decisionRowState(right).lastActivityAt;
}

function comparePriority(left:DecisionTableRow,right:DecisionTableRow,collator:Intl.Collator):number {
    const group=decisionGroup(left),diff=group-decisionGroup(right);
    if(diff)return diff;
    const unnumbered=Number(left.kind==='conversation')-Number(right.kind==='conversation');
    return unnumbered||(group===5?compareDecisionIdentifier(right,left,collator):compareDecisionIdentifier(left,right,collator));
}

function compareDecisionIdentifier(left:DecisionTableRow,right:DecisionTableRow,collator:Intl.Collator):number {
    if(left.kind==='record'&&right.kind==='record'&&Number.isSafeInteger(left.value.number)&&Number.isSafeInteger(right.value.number))
        return left.value.number!-right.value.number!;
    return compareSegmentedIdentifiers(identifier(left)||left.value.id,identifier(right)||right.value.id,collator);
}

function decisionGroup(row:DecisionTableRow):number {
    const progress=decisionRowState(row);
    const {state,reason}=progress;
    if(state==='draft'||reason==='confirm-decision'||row.kind==='record'&&row.value.status==='draft')return 0;
    if(['completed','cancelled','rejected','superseded'].includes(state)||state==='failed'&&row.kind==='record')return 5;
    if(decisionRowPriority(row,progress)===0)return 1;
    if(['needs-action','failed','checking'].includes(state))return 2;
    return state==='waiting-verification'?4:3;
}

/** Compare each numeric identifier segment as an integer, including values beyond Number precision. */
export function compareSegmentedIdentifiers(left:string,right:string,collator=textCollator):number {
    const a=left.split('-'),b=right.split('-');
    for(let index=0;index<Math.max(a.length,b.length);index++) {
        if(a[index]===undefined)return -1;
        if(b[index]===undefined)return 1;
        if(/^\d+$/.test(a[index])&&/^\d+$/.test(b[index])) {
            const x=BigInt(a[index]),y=BigInt(b[index]);
            if(x!==y)return x<y?-1:1;
        } else {
            const compared=collator.compare(a[index],b[index]);if(compared)return compared;
        }
    }
    return 0;
}
