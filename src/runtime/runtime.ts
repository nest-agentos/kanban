import {requestRecordControl} from './record-controls';
import {recordReadSource} from './record-read-source';
import {decisionSnapshot} from './decision-page';
import {taskSnapshot} from './task-snapshot';
import {createOperationPluginRegistry} from './operation-plugins';
import {recordArchival} from './record-archive';
import {withRecordProgress} from './record-progress';
import {withRecordAttention,dismissRecordAttention} from './record-attention';
import {createTaskRestart} from './task-restart';
import {SeqKanbanStore} from '../storage';
import {createKanbanActivityModule} from '../activity';
import {KanbanAutomationJournal} from './automation-journal';
import {KanbanWorkLog} from './work-log';
import {defaultReferences} from './ports';
import {createRecordExecution} from './record-execution';
import {createRecurrenceScheduler,recurrenceNextTime,recurrenceAdmissionCode} from './recurrence-scheduler';
import {createKanbanAutomation} from './automation';
import {createBoardDeletion,withBoardDeletion} from './board-deletion';
import {scanBoardStopWork} from './board-stop-work';
import {scanTaskControls} from './task-controls';
import {verifyRuntimeLifecycle,runtimeLifecycle} from './runtime-lifecycle';
import type {KanbanRuntimeOptions,KanbanRuntimeContext,KanbanRuntimeExtension} from './runtime-ports';
import type {KanbanActor} from '../contracts';
import {kanbanTaskType} from '../contracts';

/** One entry point owns durable coordination; the host supplies I/O and authorization. */
export async function assembleKanbanRuntime(options:KanbanRuntimeOptions) {
    const directory=options.directory??'/kanban',fs=options.fs;
    const store=options.store??await SeqKanbanStore.open(fs,directory);
    const journal=options.journal instanceof KanbanAutomationJournal?options.journal:new KanbanAutomationJournal(fs,{directory:directory+'/runtime',diagnostic:options.log,...options.journal});
    const workLog=new KanbanWorkLog(fs,{directory:directory+'/runtime',diagnostic:options.log,...options.workLog});
    await journal.open();await workLog.open();
    let verifyDeletion:(id:string)=>Promise<void>=async()=>{};
    let runtimeClient:import('../contracts').KanbanClient|undefined;
    const createService=options.createService??createKanbanActivityModule;
    const serviceFor=(actor:KanbanActor)=>createService({...options,store,actor,
        referenceSystem:options.referenceSystem??defaultReferences.execution,
        verifyLifecycle:async(board,command,itemDispatches)=>{await verifyRuntimeLifecycle(command.type==='archive-record'?runtimeClient??service:service,journal,board,command,itemDispatches);if(command.type==='commit-task-restart')await options.assertRestartIdle?.(board.id,command.affectedIds);await options.verifyLifecycle?.(board,command);},
        verifyDeletion:async board=>{await verifyDeletion(board.id);await options.verifyDeletion?.(board);},
        onCommitted:async(id,source,now)=>{await workLog.synchronize(id,source);await options.onCommitted?.(id,source,now);}});
    const service=serviceFor(options.actor),context:KanbanRuntimeContext={fs,store,journal,workLog,service,serviceFor};
    const extensions=options.extensions?.(context)??[];
    const plugins=[...options.operationPlugins??[],...extensions.flatMap(extension=>extension.operationPlugins??[])];
    if(plugins.length&&extensions.some(extension=>extension.capabilities?.itemOperations||extension.capabilities?.runItemOperation||extension.capabilities?.bindItemOperation))throw Object.assign(new Error('Operation plugins conflict with legacy operation capabilities'),{code:'OPERATION_PLUGIN_CAPABILITY_CONFLICT'});
    if(plugins.length)extensions.push(await createOperationPluginRegistry(context,plugins));
    const runtime=assembleRuntime(options,context,extensions,verify=>{verifyDeletion=verify;});
    runtimeClient=runtime.service;return runtime;
}
function assembleRuntime(options:KanbanRuntimeOptions,context:KanbanRuntimeContext,extensions:KanbanRuntimeExtension[],setDeletion:(verify:(id:string)=>Promise<void>)=>void) {
    const {service,journal,workLog}=context,directory=options.directory??'/kanban';
    const restarts=createTaskRestart({service,journal,assertIdle:options.assertRestartIdle});
    const capabilities:Partial<import('../contracts').KanbanClient>=Object.assign({},...extensions.map(extension=>extension.capabilities));
    const projectManagementTask=async(board:string,item:string,task:import('../contracts').KanbanTaskProjection)=>{
        for(const extension of extensions)if(extension.projectManagementTask)task=await extension.projectManagementTask(board,item,task);
        return task;
    };
    const records=options.resources?createRecordExecution({service,journal,store:context.store,recurringAutomation:options.recurringAutomation,dependencyRecords:async board=>(await client.records(board,{kind:'decision',includeArchived:true,limit:200})).items,dismissAttention:(board,request):Promise<void>=>dismissRecordAttention(client,journal,board,request),archiveSession:options.archiveSession,archiveItemResources:async(board,item,operation)=>{for(const extension of extensions)await extension.archiveItemResources?.(board,item,operation);},resources:options.resources,requiresItemResource:options.requiresItemResource,planningSession:capabilities.planningSession,projectManagementTask:async(board,item,task)=>{
        return projectManagementTask(board,item,task);
    },log:options.log??(()=>{})}):undefined;
    const recordApi=records?{itemResources:records.itemResources,recordDelivery:records.recordDelivery,recordResources:records.recordResources,runRecord:records.runRecord,controlRecord:records.controlRecord,recordSessions:records.recordSessions}:undefined;
    const archival=recordArchival(service,journal,options.log??(()=>{}),board=>client.records(board,{kind:'decision',includeArchived:true,limit:200}));
    const automation=options.automation?createKanbanAutomation({...options.automation,...context,
        directory:directory+'/automation',log:options.log??(()=>{})}):undefined;
    const recordReads=()=>options.prepareRecordReads?.(service)??(options.createService?service:recordReadSource(service,options));
    const projectRecords=async(board:string,raw:import('../contracts').KanbanRecordPage,reads=recordReads())=>{
        let page=await withRecordProgress(raw,board,journal,reads);
        for(const extension of extensions)if(extension.projectRecords)page=await extension.projectRecords(board,page);
        return withRecordAttention(page,board,journal);
    };
    const client:import('../contracts').KanbanClient={...service,...capabilities,decisionSnapshot:(board,query)=>decisionSnapshot(client,board,query,options.log),taskSnapshot:(board,item,request)=>taskSnapshot(client,board,item,options.log,request),previewTaskRestart:restarts.previewTaskRestart,restartTask:restarts.restartTask,
        item:async(board,id)=>{
            const detail=await service.item(board,id);
            return detail.task&&!detail.archive&&kanbanTaskType(detail.item)==='coordination'
                ?{...detail,task:await projectManagementTask(board,id,detail.task)}:detail;
        },
        ...(records?{...recordApi,recordExecutionPage:records.recordExecutionPage,recordExecutions:async(board:string,id:string,query?:{includeManagementTasks?:boolean})=>(await workLog.record(service,board,id)).kind==='decision'?records.recordExecutions(board,id,query):[]}:{}),
        archiveRecords:archival.archiveRecords,
        controlRecord:async(board,request)=>{if(request.action==='archive')return archival.archive(board,request);if(!records){
            const record=request.action==='delete'?await service.record(board,request.recordId):undefined;
            if(record&&!record.itemIds.length&&['draft','confirmed'].includes(record.status)&&!(await journal.runSummaries(board,record.id)).length){await requestRecordControl(service,journal,board,{...request,action:'delete'});return;}
            throw Object.assign(new Error('Record control unavailable'),{code:'RECORD_CONTROL_UNAVAILABLE'});
        }return records.controlRecord(board,request);},
        ...(automation?{automationCatalog:automation.automationCatalog,analysisStatus:automation.analysisStatus}:{}),
        records:async(board,query)=>projectRecords(board,await workLog.records(service,board,query)),
        ...(service.archiveDecisionPage&&{archiveDecisionPage:async(board:string,query:Parameters<NonNullable<typeof service.archiveDecisionPage>>[1])=>{
            const page=await service.archiveDecisionPage!(board,query);
            return page?projectRecords(board,page):undefined;
        }}),
        ...(service.decisionRecords&&{decisionRecords:async(board:string,query:import('../contracts').KanbanDecisionRecordQuery)=>{
            const snapshot=await service.decisionRecords!(board,query);
            const items:typeof snapshot.items=[],reads=recordReads();
            for(let offset=0;offset<snapshot.items.length;offset+=200){
                const page=await projectRecords(board,{...snapshot,items:snapshot.items.slice(offset,offset+200)},reads);
                items.push(...page.items);
            }
            return {...snapshot,items};
        }}),
        record:async(board:string,id:string)=>{
            const record=await workLog.record(service,board,id);
            const [next,code]=await Promise.all([recurrenceNextTime(journal,board,record),recurrenceAdmissionCode(journal,record)]);
            return {...record,...(next===undefined?{}:{recurrenceNextAt:next}),...(code?{recurrenceAdmissionCode:code}:{})};
        }};
    const deletion=createBoardDeletion({service:client,journal});setDeletion(deletion.assertSettled);
    const recurrence=records?createRecurrenceScheduler(service,journal,records,options.log??(()=>{}),options.now??Date.now):undefined;
    const participants=[restarts,archival,...extensions,...records?[records]:[],...recurrence?[recurrence]:[],...automation?[automation]:[]];
    const lifecycle=runtimeLifecycle(service,journal,participants,async()=>{
        await scanBoardStopWork({service,journal,ports:options.control??{control:{control:async()=> 'unknown'}},fixes:capabilities.cancelFix?{cancelFix:capabilities.cancelFix}:undefined,records});
        if(!automation&&options.control)for(const board of await service.list())await scanTaskControls(options.control,journal,board,service);
    });
    return {...context,service:withBoardDeletion({...client,...lifecycle},deletion)};
}
