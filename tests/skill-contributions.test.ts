import {describe, expect, it} from 'vitest';
import {affectedKanbanSkillSessions, projectKanbanSkills, type KanbanSkillContribution} from '../src/contracts';

const source: KanbanSkillContribution = {moduleId:'software', moduleVersion:'1', serverId:'trusted', uri:'skill://software/SKILL.md', stages:['execution'], permission:'read'};
const scope = {modules:[{system:'nestos-decision-module', id:'software', revision:'1'}], stage:'execution', permissions:['read'],projectId:'project'};

describe('module skill projection', () => {
    it('requires exact selected version, stage and permission', () => {
        expect(projectKanbanSkills([source], scope)).toHaveLength(1);
        expect(projectKanbanSkills([source], {...scope, modules:[]})).toEqual([]);
        expect(projectKanbanSkills([source], {...scope, modules:[{...scope.modules[0], revision:'2'}]})).toEqual([]);
        expect(projectKanbanSkills([source], {...scope, stage:'planning'})).toEqual([]);
        expect(projectKanbanSkills([source], {...scope, permissions:[]})).toEqual([]);
    });
    it('keeps origins distinct and rejects duplicate identities', () => {
        expect(projectKanbanSkills([source, {...source, serverId:'other'}], scope)).toHaveLength(2);
        expect(() => projectKanbanSkills([source, source], scope)).toThrow('SKILL_IDENTITY_CONFLICT');
    });
    it('selects only sessions using an older version of the updated module', () => {
        const skills = projectKanbanSkills([source], scope);
        expect(affectedKanbanSkillSessions([{id:'old', skills}, {id:'unrelated', skills:[]}, {id:'new', skills:skills.map(skill => ({...skill, moduleVersion:'2'}))}], 'software', '2')).toEqual(['old']);
    });
    it('freezes a complete, well-formed manifest and rejects foreign or duplicate resources', () => {
        const entry={uri:source.uri,digest:'sha256:'+'a'.repeat(64),size:2,path:'skills/software/SKILL.md'};
        const resources=[entry];
        const bound={...source,resources,source:{projectId:'project',revision:1,mountId:'root'},frontmatter:{name:'software',description:'Software',metadata:{version:'1'}}};
        const projected=projectKanbanSkills([bound],scope);
        entry.size=3;
        expect(Array.isArray(projected[0].resources)&&projected[0].resources[0].size).toBe(2);
        for(const bad of [[],[entry,entry],[{...entry,uri:'skill://other/SKILL.md'}],[{...entry,digest:'bad'}],[{...entry,path:'../secret'}]]) {
            expect(()=>projectKanbanSkills([{...bound,resources:bad}],scope)).toThrow('SKILL_MANIFEST_INVALID');
        }
        expect(()=>projectKanbanSkills([{...bound,source:{...bound.source,projectId:'other'}}],scope)).toThrow('SKILL_SOURCE_INVALID');
        expect(()=>projectKanbanSkills([{...bound,source:{...bound.source,revision:0}}],scope)).toThrow('SKILL_SOURCE_INVALID');
    });
    it('projects dynamic metadata only with the same explicit scope and source',()=>{
        const dynamic={...source,resources:'dynamic' as const,source:{projectId:'project',revision:1,mountId:'root'},frontmatter:{name:'software',description:'Software'}};
        expect(projectKanbanSkills([dynamic],scope)[0].resources).toBe('dynamic');
        expect(projectKanbanSkills([dynamic],{...scope,permissions:[]})).toEqual([]);
        expect(()=>projectKanbanSkills([{...dynamic,source:{...dynamic.source,projectId:'other'}}],scope)).toThrow('SKILL_SOURCE_INVALID');
    });
});
