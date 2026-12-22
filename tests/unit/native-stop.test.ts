import { describe, expect, it } from 'vitest';
import type { ActivationView, AgentView, EffectiveCell, Snapshot } from '../../src/shared/contracts';
import { adoptEnableImpact, nativeStopImpact, readersForCopy } from '../../src/renderer/src/lib/derive';

function agent(id: string, name: string): AgentView {
  return {
    id,
    name,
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

function nativeCell(copyPath: string): EffectiveCell {
  return {
    visible: true,
    status: 'available',
    via: 'native',
    winner: {
      kind: 'native',
      path: copyPath,
      displayPath: copyPath,
      rootPath: '/project/.agents/skills',
      rootTemplate: '<workspace>/.agents/skills',
      rootLabel: '项目共享目录',
      rootScope: 'workspace',
      workspaceId: 'media',
      rank: 200,
      matchesHome: true,
      matchedCopyPath: copyPath,
    },
    presences: [
      {
        kind: 'native',
        path: copyPath,
        displayPath: copyPath,
        rootPath: '/project/.agents/skills',
        rootTemplate: '<workspace>/.agents/skills',
        rootLabel: '项目共享目录',
        rootScope: 'workspace',
        workspaceId: 'media',
        rank: 200,
        matchesHome: true,
        matchedCopyPath: copyPath,
      },
    ],
    note: '',
  };
}

const SHARED = 'D:/project/.agents/skills/film-review';
const CLAUDE = 'D:/project/.claude/skills/film-review';

function snapshot(activations: ActivationView[] = []): Snapshot {
  return {
    skills: [
      {
        id: 'ws-skill',
        name: 'film-review',
        description: '',
        origin: 'local',
        ownerScope: 'media',
        placement: 'in-place',
        homePath: SHARED,
        homeDisplayPath: SHARED,
        copies: [
          { path: SHARED, displayPath: SHARED, managed: false },
          { path: CLAUDE, displayPath: CLAUDE, managed: false },
        ],
        duplicates: [],
        status: 'ready',
        statusLabel: '已就绪',
        updatedAt: '2026-01-01T00:00:00.000Z',
        invocation: { readOnly: true, modelInvocable: null, userInvocable: null, note: '' },
      },
    ],
    workspaces: [{ id: 'media', name: 'media', path: '/project', displayPath: 'D:/project', createdAt: '' }],
    agents: [agent('dsh', 'DSH'), agent('codex', 'Codex'), agent('claude-code', 'Claude Code')],
    activations,
    effective: {
      'ws-skill': {
        dsh: { media: nativeCell(SHARED) },
        codex: { media: nativeCell(SHARED) },
        'claude-code': { media: nativeCell(CLAUDE) },
      },
    },
    issues: [],
  } as unknown as Snapshot;
}

function relationForAgent(agentId: string, status: ActivationView['status']): ActivationView {
  return {
    id: `act-${agentId}`,
    skillId: 'ws-skill',
    agentId,
    scopeKey: 'media',
    status,
    message: '投影已验证。',
    targets: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

describe('native stop impact', () => {
  it('lists every Agent reading the same shared directory', () => {
    const skill = snapshot().skills[0]!;
    const impact = nativeStopImpact(snapshot(), skill, 'dsh', 'media');
    expect(impact.copies.map((copy) => copy.path)).toEqual([SHARED]);
    expect(impact.stoppedAgents.map((item) => item.id)).toEqual(['dsh', 'codex']);
  });

  it('keeps stopping scoped to the clicked Agent when it reads a separate copy', () => {
    const skill = snapshot().skills[0]!;
    const impact = nativeStopImpact(snapshot(), skill, 'claude-code', 'media');
    expect(impact.copies.map((copy) => copy.path)).toEqual([CLAUDE]);
    expect(impact.stoppedAgents.map((item) => item.id)).toEqual(['claude-code']);
  });

  it('leaves another reader enabled when it already has an active projection', () => {
    const withRecord = snapshot([relationForAgent('codex', 'active')]);
    const impact = nativeStopImpact(withRecord, withRecord.skills[0]!, 'dsh', 'media');
    expect(impact.stoppedAgents.map((item) => item.id)).toEqual(['dsh']);
  });

  it('lists the Agents that directly read a copy directory', () => {
    const snap = snapshot();
    const skill = snap.skills[0]!;
    expect(readersForCopy(snap, skill, { path: SHARED })).toEqual(['DSH', 'Codex']);
    expect(readersForCopy(snap, skill, { path: CLAUDE })).toEqual(['Claude Code']);
  });
});


describe('adopt-enable impact', () => {
  it('lists the other Agents reading the primary copy that adoption moves', () => {
    const snap = snapshot();
    const skill = snap.skills[0]!;
    const impact = adoptEnableImpact(snap, skill, 'claude-code');
    expect(impact.movedCopy?.path).toBe(SHARED);
    expect(impact.targetReadsMovedCopy).toBe(false);
    expect(impact.otherReaders.map((agent) => agent.id)).toEqual(['dsh', 'codex']);
    expect(impact.unaffectedReaders).toEqual([]);
  });

  it('does not count a reader kept visible by an existing effective link', () => {
    const snap = snapshot([relationForAgent('codex', 'active')]);
    const impact = adoptEnableImpact(snap, snap.skills[0]!, 'claude-code');
    expect(impact.otherReaders.map((agent) => agent.id)).toEqual(['dsh']);
    expect(impact.unaffectedReaders.map((agent) => agent.id)).toEqual(['codex']);
  });

  it('marks the target as a direct reader when it also reads the moved copy', () => {
    const snap = snapshot();
    const impact = adoptEnableImpact(snap, snap.skills[0]!, 'dsh');
    expect(impact.targetReadsMovedCopy).toBe(true);
    expect(impact.otherReaders.map((agent) => agent.id)).toEqual(['codex']);
    expect(impact.unaffectedReaders).toEqual([]);
  });
});
