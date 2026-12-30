import { describe, expect, it } from 'vitest';
import type { ActivationView, AgentView, EffectiveCell, SkillView, Snapshot } from '../../src/shared/contracts';
import {
  conflictingRelations,
  conflictingRelationsFor,
  nativeStopImpact,
  primarySkillCopy,
  shelfSkillsForScope,
  skillCopies,
} from '../../src/shared/skill-rules';

function agent(id: string): AgentView {
  return {
    id,
    name: id,
    description: '',
    builtin: true,
    detected: true,
    verification: 'convention',
    effectiveWhen: '',
    materialization: 'junction',
    globalRoots: [],
    projectRoots: [],
  };
}

function skill(overrides: Partial<SkillView> = {}): SkillView {
  return {
    id: 'skill',
    name: 'sample',
    description: '',
    origin: 'local',
    ownerScope: 'media',
    placement: 'in-place',
    homePath: '/project/.agents/skills/sample',
    homeDisplayPath: '/project/.agents/skills/sample',
    copies: [
      { path: '/project/.agents/skills/sample', displayPath: '/project/.agents/skills/sample', managed: false },
      { path: '/project/.claude/skills/sample', displayPath: '/project/.claude/skills/sample', managed: false },
    ],
    status: 'ready',
    statusLabel: '已就绪',
    updatedAt: '2026-01-01T00:00:00.000Z',
    invocation: { readOnly: true, modelInvocable: null, userInvocable: null, note: '' },
    ...overrides,
  };
}

function nativeCell(path: string): EffectiveCell {
  return {
    visible: true,
    status: 'available',
    via: 'native',
    winner: {
      kind: 'native',
      path,
      displayPath: path,
      rootPath: '/project/.agents/skills',
      rootTemplate: '<workspace>/.agents/skills',
      rootLabel: 'shared',
      rootScope: 'workspace',
      workspaceId: 'media',
      rank: 100,
      matchesHome: true,
      matchedCopyPath: path,
    },
    presences: [
      {
        kind: 'native',
        path,
        displayPath: path,
        rootPath: '/project/.agents/skills',
        rootTemplate: '<workspace>/.agents/skills',
        rootLabel: 'shared',
        rootScope: 'workspace',
        workspaceId: 'media',
        rank: 100,
        matchesHome: true,
        matchedCopyPath: path,
      },
    ],
    note: '',
  };
}

function snapshotWith(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    revision: 1,
    scannedAt: '',
    skills: [skill()],
    workspaces: [{ id: 'media', name: 'media', path: '/project', displayPath: '/project', createdAt: '' }],
    agents: [agent('shared-reader'), agent('other-reader')],
    activations: [],
    effective: {
      skill: {
        'shared-reader': { media: nativeCell('/project/.agents/skills/sample') },
        'other-reader': { media: nativeCell('/project/.agents/skills/sample') },
      },
    },
    sources: [],
    settings: { refreshIntervalMinutes: 60, closeToTray: true, theme: 'system' },
    localDirs: [],
    trash: [],
    issues: [],
    ...overrides,
  } as Snapshot;
}

describe('shared skill rules', () => {
  it('falls back to the primary Home only when no copies are present', () => {
    const legacy = skill({
      copies: [],
      homePath: '/data/library/sample',
      homeDisplayPath: '/data/library/sample',
      placement: 'managed',
    });
    expect(skillCopies(legacy)).toEqual([
      { path: '/data/library/sample', displayPath: '/data/library/sample', managed: true },
    ]);
    expect(primarySkillCopy(legacy).path).toBe('/data/library/sample');
    expect(primarySkillCopy(skill()).path).toBe('/project/.agents/skills/sample');
  });

  it('shares the same native reader impact between core and renderer', () => {
    const current = snapshotWith();
    const impact = nativeStopImpact(current, current.skills[0]!, 'shared-reader', 'media');
    expect(impact.copies.map((copy) => copy.path)).toEqual(['/project/.agents/skills/sample']);
    expect(impact.stoppedAgents.map((item) => item.id)).toEqual(['shared-reader', 'other-reader']);
  });

  it('filters opposite-scope conflicts for both persisted records and views', () => {
    const relations = [
      { id: 'global', skillId: 'skill', agentId: 'codex', scopeKey: 'global' },
      { id: 'media', skillId: 'skill', agentId: 'codex', scopeKey: 'media' },
      { id: 'other', skillId: 'skill', agentId: 'other', scopeKey: 'global' },
    ];
    expect(conflictingRelations(relations, 'skill', 'codex', 'media').map((item) => item.id)).toEqual(['global']);
    expect(conflictingRelations(relations, 'skill', 'codex', 'global').map((item) => item.id)).toEqual(['media']);
    const view = { activations: relations as unknown as ActivationView[] } as Pick<Snapshot, 'activations'>;
    expect(conflictingRelationsFor(view, 'skill', 'codex', 'global').map((item) => item.id)).toEqual(['media']);
  });

  it('keeps shelf membership and fallback copies consistent', () => {
    const legacy = skill({
      copies: [],
      ownerScope: 'media',
      placement: 'in-place',
      homePath: '/project/.agents/skills/sample',
      homeDisplayPath: '/project/.agents/skills/sample',
    });
    const current = snapshotWith({ skills: [legacy] });
    expect(shelfSkillsForScope(current, 'media').map((item) => item.id)).toEqual(['skill']);
    expect(shelfSkillsForScope(current, 'global')).toEqual([]);
  });
});
