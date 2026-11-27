import type {KanbanExternalReference} from './configuration';

/** Opaque skill sources are supplied by trusted modules, never inferred from names. */
export interface KanbanSkillContribution {
    moduleId: string;
    moduleVersion: string;
    serverId: string;
    uri: string;
    stages: readonly string[];
    permission: string;
    resources?: readonly KanbanSkillResource[] | 'dynamic';
    dynamicPath?: string;
    source?: KanbanSkillSource;
    frontmatter?: Record<string, unknown>;
}
export interface KanbanSkillSource { projectId:string; revision:number; mountId:string }
export interface KanbanSkillResource { uri:string; digest:string; size:number; path:string }
export interface KanbanSkillProviderContext extends KanbanSkillSource {
    serverId:string;operationId:string;workspacePath:string;
    readBytes(path:string):Promise<Uint8Array>;
    parseYaml(text:string):unknown;
    log?(event:{operation:string;operationId:string;stage:string;result:'success'|'failure';code?:string;durationMs:number}):void;
}
export interface KanbanSkillProvider {
    moduleId:string;moduleVersion:string;stages:readonly string[];permission:string;
    build(context:KanbanSkillProviderContext):Promise<KanbanSkillContribution>;
}
export interface KanbanSkillScope {
    modules: readonly KanbanExternalReference[];
    stage: string;
    permissions: readonly string[];
    projectId?: string;
}
export interface KanbanSkillProjection {
    moduleId: string;
    moduleVersion: string;
    serverId: string;
    uri: string;
    resources?: KanbanSkillResource[] | 'dynamic';
    dynamicPath?: string;
    source?: KanbanSkillSource;
    frontmatter?: Record<string, unknown>;
}

/** Project only explicitly selected module versions and explicitly granted permissions. */
export function projectKanbanSkills(contributions: readonly KanbanSkillContribution[], scope: KanbanSkillScope): KanbanSkillProjection[] {
    const result: KanbanSkillProjection[] = [];
    const identities = new Set<string>();
    for (const skill of contributions) {
        if (!skill.moduleId || !skill.moduleVersion || !skill.serverId || !skill.uri || !skill.permission) throw new Error('SKILL_CONTRIBUTION_INVALID');
        if (!skill.stages.includes(scope.stage) || !scope.permissions.includes(skill.permission)) continue;
        if (!scope.modules.some(ref => ref.system === 'nestos-decision-module' && ref.id === skill.moduleId && ref.revision === skill.moduleVersion)) continue;
        if (skill.resources||skill.dynamicPath!==undefined) validateSource(skill,scope);
        const identity = JSON.stringify([skill.serverId, skill.uri]);
        if (identities.has(identity)) throw new Error('SKILL_IDENTITY_CONFLICT');
        identities.add(identity);
        result.push({moduleId: skill.moduleId, moduleVersion: skill.moduleVersion, serverId: skill.serverId, uri: skill.uri,
            ...(skill.resources?{resources:skill.resources==='dynamic'?'dynamic':skill.resources.map(resource=>({...resource})),source:{...skill.source!},frontmatter:structuredClone(skill.frontmatter!)}:{}),
            ...(skill.dynamicPath===undefined?{}:{dynamicPath:skill.dynamicPath})});
    }
    return result;
}

function validateSource(skill:KanbanSkillContribution,scope:KanbanSkillScope):void {
    const source=skill.source,meta=skill.frontmatter;
    const id=/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
    if(!source||!id.test(source.projectId)||source.projectId!==scope.projectId||!id.test(source.mountId)||!Number.isSafeInteger(source.revision)||source.revision<1
        ||!meta||typeof meta.name!=='string'||!meta.name||typeof meta.description!=='string'||!meta.description||!validJson(meta,new Set())) throw new Error('SKILL_SOURCE_INVALID');
    if(skill.dynamicPath!==undefined&&(skill.resources!=='dynamic'||!validResourcePath(skill.dynamicPath)))throw new Error('SKILL_SOURCE_INVALID');
    if(skill.resources==='dynamic')validateSkillUri(skill.uri);else validateResources(skill.uri,skill.resources!);
    const url=new URL(skill.uri),parts=url.pathname.split('/').filter(Boolean);
    if(meta.name!==(parts.length>1?parts[parts.length-2]:url.hostname)) throw new Error('SKILL_SOURCE_INVALID');
}

function validateSkillUri(value:string):void {
    try {const uri=new URL(value);if(uri.href!==value||uri.search||uri.hash||!uri.pathname.endsWith('/SKILL.md'))throw 0;}
    catch {throw new Error('SKILL_MANIFEST_INVALID');}
}

function validResourcePath(path:string):boolean {
    return typeof path==='string'&&path.length<=4096&&!path.includes('\\')&&!path.includes('\0')
        &&path.split('/').every(part=>part!==''&&part!=='.'&&part!=='..');
}

function validJson(value:unknown,seen:Set<object>):boolean {
    if(value===null||typeof value==='string'||typeof value==='boolean')return true;
    if(typeof value==='number')return Number.isFinite(value);
    if(typeof value!=='object'||seen.has(value))return false;
    if(!Array.isArray(value)&&![Object.prototype,null].includes(Object.getPrototypeOf(value)))return false;
    seen.add(value);const valid=Object.values(value).every(item=>validJson(item,seen));seen.delete(value);return valid;
}

function validateResources(skillUri:string, resources:readonly KanbanSkillResource[]):void {
    let root:URL;
    try {const skill=new URL(skillUri); if(skill.href!==skillUri||skill.search||skill.hash||!skill.pathname.endsWith('/SKILL.md')) throw 0; root=new URL('.',skill);}
    catch {throw new Error('SKILL_MANIFEST_INVALID');}
    const seen=new Set<string>();
    for(const resource of resources) {
        let uri:URL;
        try {uri=new URL(resource.uri);} catch {throw new Error('SKILL_MANIFEST_INVALID');}
        if(uri.href!==resource.uri||uri.search||uri.hash||!resource.uri.startsWith(root.href)||seen.has(resource.uri)
            ||!/^sha256:[a-f0-9]{64}$/.test(resource.digest)||!Number.isSafeInteger(resource.size)||resource.size<0
            ||!validResourcePath(resource.path)) throw new Error('SKILL_MANIFEST_INVALID');
        seen.add(resource.uri);
    }
    if(!seen.has(skillUri)) throw new Error('SKILL_MANIFEST_INVALID');
}

/** Select sessions that actually adopted a different version of the updated module. */
export function affectedKanbanSkillSessions(sessions: readonly {id: string; skills: readonly KanbanSkillProjection[]}[], moduleId: string, version: string): string[] {
    return sessions.filter(session => session.skills.some(skill => skill.moduleId === moduleId && skill.moduleVersion !== version)).map(session => session.id);
}
