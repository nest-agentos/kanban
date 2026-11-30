import {expect,it} from 'vitest';
import {compareDecisionRows,recordAttentionFingerprint} from '../src/contracts';
import {compareSegmentedIdentifiers} from '../src/contracts/decision-sort';
const record=(id:string,number:number,title:string)=>({kind:'record',value:{id,number,title,createdAt:1,updatedAt:1,status:'confirmed'}} as any);
const draft=(id:string,title:string)=>({kind:'conversation',value:{id,title,createdAt:1,state:'draft',sessionId:'native'}} as any);
it('compares every ID segment as an integer rather than a decimal or string',()=>{
 const values=['KBD-10-1','KBD-2-10','KBD-2-2','KBD-2-1-10','KBD-2-1-2'];
 expect(values.sort((a,b)=>compareSegmentedIdentifiers(a,b))).toEqual(['KBD-2-1-2','KBD-2-1-10','KBD-2-2','KBD-2-10','KBD-10-1']);
 expect(compareSegmentedIdentifiers('KBD-02-0010','KBD-2-10')).toBe(0);
 expect(compareSegmentedIdentifiers('KBD-1-9007199254740993','KBD-1-9007199254740992')).toBeGreaterThan(0);
});
it.each(['title-asc','title-desc'] as const)('keeps drafts first and compares the displayed record number for %s',sort=>{
 const rows=[record('a',10,'Alpha'),draft('internal-conversation-id','Zulu draft'),record('z',2,'Zulu')];
 expect(rows.sort((a,b)=>compareDecisionRows(a,b,sort)).map(row=>row.value.id)).toEqual(sort==='title-asc'?['internal-conversation-id','z','a']:['internal-conversation-id','a','z']);
});
it('does not treat a saved decision with a formal number as an unnumbered conversation draft',()=>{
 const numbered={...record('saved',10,'Alpha'),value:{...record('saved',10,'Alpha').value,status:'draft'}};
 const rows=[numbered,record('approved',2,'Zulu'),draft('chat','Discussion')];
 expect(rows.sort((a,b)=>compareDecisionRows(a,b,'title-asc')).map(row=>row.value.id)).toEqual(['chat','approved','saved']);
});
it('orders ended decisions together by descending number in the default list',()=>{
 const ended=(id:string,number:number,state:string)=>{
  const row=record(id,number,id);
  return {...row,value:{...row.value,progress:{state,lastActivityAt:1}}};
 };
 const rows=[ended('old-completed',2,'completed'),ended('failed',11,'failed'),
  ended('active',1,'running'),ended('cancelled',10,'cancelled'),ended('new-completed',12,'completed')];
 expect(rows.sort((a,b)=>compareDecisionRows(a,b,'priority')).map(row=>row.value.id))
  .toEqual(['active','new-completed','failed','cancelled','old-completed']);
});
it('sorts drafts, reminders, acknowledged blockers, unfinished and ended decisions by group then number',()=>{
 const row=(id:string,number:number,state:string,reason?:string)=>{
  const base=record(id,number,id);
  return {...base,value:{...base.value,progress:{state,reason,lastActivityAt:1}}};
 };
 const blocked=row('blocked',1,'needs-action','input-required');
 blocked.value.attentionDismissal={fingerprint:recordAttentionFingerprint(blocked.value,[]),at:1};
 const rows=[row('ended-2',2,'completed'),row('unfinished-2',2,'waiting'),blocked,row('reminder-12',12,'checking'),
  row('saved-draft',20,'draft'),row('reminder-3',3,'needs-action'),row('unfinished-11',11,'running'),row('awaiting-verification',1,'waiting-verification'),
  draft('draft-10','Draft'),row('ended-10',10,'cancelled'),draft('draft-2','Draft')];
 expect(rows.sort((a,b)=>compareDecisionRows(a,b,'priority')).map(item=>item.value.id)).toEqual([
  'saved-draft','draft-2','draft-10','reminder-3','reminder-12','blocked','unfinished-2','unfinished-11','awaiting-verification','ended-10','ended-2']);
});
