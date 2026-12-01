import type {SeqRowQuery,SeqRowSchema} from '@nestos/vfs-core/seq';
import type {KanbanRecordSummary} from './contracts';
import {KanbanError} from './ports';
import {sha256HexSync} from './utils';

const prefix='decision-index/';
const stateCodes={draft:1,confirmed:2,rejected:3,superseded:4,cancelling:5,cancelled:6} satisfies Record<KanbanRecordSummary['status'],number>;
const ascending='asc' as const;
const scopeColumns=['board','visibility'];
const orders=(fields:string[])=>fields.map(column=>({column,direction:ascending}));

export const decisionIndexSchema:SeqRowSchema={
    version:1,keyPrefix:prefix,
    columns:{board:{type:'text'},visibility:{type:'integer'},recurring:{type:'boolean'},
        state:{type:'integer'},created:{type:'integer'},newest:{type:'integer'},tie:{type:'integer'}},
    indexes:[
        {name:'recurring_created',columns:orders([...scopeColumns,'recurring','created','tie'])},
        ...[[],['recurring'],['state'],['recurring','state']].map(fields=>({name:'newest_'+(fields.join('_')||'all'),
            columns:orders([...scopeColumns,...fields,'newest','tie'])})),
    ],
};

export type DecisionIndexQuery={limit:number;ascending:boolean;archived:boolean;recurring?:boolean;status?:KanbanRecordSummary['status'];cursor?:string};
export interface DecisionIndexMeta {generation:string;counts:Record<string,number>}
interface DecisionIndexValue {
    board:string;visibility:number;recurring:boolean;state:number;created:number;newest:number;tie:number;summary:KanbanRecordSummary;
}
export const decisionIndexPrefix=(board:string)=>prefix+encodeURIComponent(board)+'/';
export const decisionIndexMetaKey=(board:string)=>`decision-index-meta/${encodeURIComponent(board)}`;

export function decisionIndexRows(board:string,records:KanbanRecordSummary[]) {
    const rows:Record<string,string>={},counts:Record<string,number>={};
    const decisions=records.filter(record=>record.kind==='decision').sort((a,b)=>a.id.localeCompare(b.id));
    const ties=new Map<number,number>();
    for(const summary of decisions){
        const tie=ties.get(summary.createdAt)??0;
        ties.set(summary.createdAt,tie+1);
        const archived=summary.archivedAt!==undefined,deleted=summary.deletedAt!==undefined;
        const value:DecisionIndexValue={board,visibility:deleted?2:Number(archived),recurring:!!summary.recurrence,
            state:stateCodes[summary.status],created:summary.createdAt,newest:-summary.createdAt,tie,summary};
        if(!deleted)for(const recurring of [undefined,value.recurring])for(const status of [undefined,summary.status]){
            const key=countKey({archived,recurring,status});
            counts[key]=(counts[key]??0)+1;
        }
        rows[decisionIndexPrefix(board)+encodeURIComponent(summary.id)]=JSON.stringify(value);
    }
    return {rows,counts};
}

export function countKey(query:Pick<DecisionIndexQuery,'archived'|'recurring'|'status'>):string {
    return [Number(query.archived),query.recurring===undefined?-1:Number(query.recurring),query.status?stateCodes[query.status]:0].join('/');
}

export function decisionIndexQuery(board:string,generation:string,revision:number,request:DecisionIndexQuery):{sql:SeqRowQuery;next:(after:string)=>string} {
    const scope=sha256HexSync(JSON.stringify([board,generation,revision,request.limit,request.ascending,
        request.archived,request.recurring??null,request.status??null]));
    const after=request.cursor?readDecisionCursor(request.cursor,scope):undefined;
    const orderBy=orders([request.ascending?'created':'newest','tie']);
    const values={board,visibility:Number(request.archived),recurring:request.recurring,state:request.status?stateCodes[request.status]:undefined};
    const and=Object.entries(values).flatMap(([column,value])=>value===undefined?[]:[{column,op:'eq' as const,value}]);
    return {sql:{select:['created'],where:{and},orderBy,
        limit:request.limit,after},next:after=>JSON.stringify({scope,after})};
}

function readDecisionCursor(cursor:string,scope:string):string {
    let parsed;
    try{parsed=JSON.parse(cursor);}catch{throw new KanbanError('CURSOR_STALE');}
    if(parsed?.scope!==scope||typeof parsed.after!=='string')throw new KanbanError('CURSOR_STALE');
    return parsed.after;
}

export function decodeDecisionIndexRow(raw:string):KanbanRecordSummary {
    return (JSON.parse(raw) as DecisionIndexValue).summary;
}
