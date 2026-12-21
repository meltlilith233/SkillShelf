import { describe, expect, it } from 'vitest';
import type {
  ActivationHealth,
  ActivationView,
  AgentView,
  EffectiveCell,
  EffectiveIndex,
  SkillView,
  Snapshot,
} from '../../src/shared/contracts';
import {
  ALL_SCOPE,
  globallyEnabledSkills,
  inheritedGlobalSkillsForScope,
  shelfSkillsForScope,
  skillsForView,
  summarizeSkillEverywhere,
} from '../../src/renderer/src/lib/derive';

function skill(
  id: string,
  ownerScope: string,
  placement: 'managed' | 'in-place' = 'managed',
  copies: SkillView['copies'] = [
    { path: `/data/library/${id}`, displayPath: `/data/library/${id}`, managed: placement === 'managed' },
  ],
): SkillView {
  return {
    id,
    name: id,
    description: '',
    origin: 'local',
    ownerScope,
    placement,
    homePath: `/data/library/${id}`,
    homeDisplayPath: `/data/library/${id}`,
    status: 'ready',
    statusLabel: '已就绪',
    updatedAt: '2026-01-01T00:00:00.000Z',
    copies,
    duplicates: [],
    invocation: { readOnly: true, modelInvocable: null, userInvocable: null, note: '' },
  } as unknown as SkillView;
}

function activation(
  skillId: string,
  agentId: string,
  scopeKey: string,
  status: ActivationHealth = 'active',
): ActivationView {
  return {
    id: `act_${skillId}_${agentId}_${scopeKey}`,
    skillId,
    agentId,
    scopeKey,
    status,
    message: '',
    targets: [],
    createdAt: '2026-01-01T00:00:00.000Z',
  };
}

function cell(via: EffectiveCell['via'], visible = true): EffectiveCell {
  return { visible, status: visible ? 'available' : 'not-visible', via, presences: [], note: '' };
}

function hidden(): EffectiveCell {
  return { visible: false, status: 'not-visible', via: 'none', presences: [], note: '' };
}

function agent(id: string, name: string): AgentView {
  return { id, name, builtin: true, detected: true } as unknown as AgentView;
}

function snapshotWith(
  skills: SkillView[],
  activations: ActivationView[],
  effective: EffectiveIndex = {},
): Snapshot {
  return {
    skills,
    activations,
    effective,
    issues: [],
    workspaces: [
      { id: 'film', name: 'Film', path: '/project/film', displayPath: 'D:/project/film', createdAt: '' },
      { id: 'design', name: 'Design', path: '/project/design', displayPath: 'D:/project/design', createdAt: '' },
    ],
  } as unknown as Snapshot;
}

describe('scope shelves', () => {
  it('lists only the skills that have an activation record in the scope', () => {
    const shared = skill('shared', 'global');
    const review = skill('review', 'film');
    const idle = snapshotWith([shared, review], []);

    expect(shelfSkillsForScope(idle, 'global')).toEqual([]);
    expect(shelfSkillsForScope(idle, 'film')).toEqual([]);
    expect(shelfSkillsForScope(idle, 'design')).toEqual([]);

    const enabledInFilm = snapshotWith([shared, review], [activation('shared', 'codex', 'film')]);
    expect(shelfSkillsForScope(enabledInFilm, 'global')).toEqual([]);
    expect(shelfSkillsForScope(enabledInFilm, 'film').map((item) => item.id)).toEqual(['shared']);
  });

  it('lists a skill on every scope where it is enabled and nowhere once it is disabled everywhere', () => {
    const review = skill('review', 'film');
    const globalOnly = snapshotWith([review], [activation('review', 'codex', 'global')]);
    expect(shelfSkillsForScope(globalOnly, 'global').map((item) => item.id)).toEqual(['review']);
    expect(shelfSkillsForScope(globalOnly, 'film')).toEqual([]);

    const both = snapshotWith([review], [
      activation('review', 'codex', 'global'),
      activation('review', 'claude', 'film'),
    ]);
    expect(shelfSkillsForScope(both, 'global').map((item) => item.id)).toEqual(['review']);
    expect(shelfSkillsForScope(both, 'film').map((item) => item.id)).toEqual(['review']);

    const disabledEverywhere = snapshotWith([review], []);
    expect(shelfSkillsForScope(disabledEverywhere, 'film')).toEqual([]);
    expect(shelfSkillsForScope(disabledEverywhere, 'global')).toEqual([]);
  });

  it('keeps blocked or broken activation records visible on the shelf where they were enabled', () => {
    const shared = skill('shared', 'global');
    const snapshot = snapshotWith([shared], [activation('shared', 'codex', 'film', 'blocked')]);

    expect(shelfSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['shared']);
    expect(shelfSkillsForScope(snapshot, 'global')).toEqual([]);
  });

  it('keeps a skill on the shelf that holds its files', () => {
    const review = skill('review', 'film', 'in-place');
    const shared = skill('shared', 'global', 'in-place');
    const snapshot = snapshotWith([review, shared], []);

    expect(shelfSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['review']);
    expect(shelfSkillsForScope(snapshot, 'global').map((item) => item.id)).toEqual(['shared']);
  });

  it('keeps a mixed shelf skill on the shelf while one of its copies stays in place', () => {
    const mixed = skill('mixed', 'film', 'managed', [
      { path: '/data/library/mixed', displayPath: '/data/library/mixed', managed: true },
      { path: '/project/film/.claude/skills/mixed', displayPath: 'D:/project/film/.claude/skills/mixed', managed: false },
    ]);
    const snapshot = snapshotWith([mixed], []);

    expect(shelfSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['mixed']);
    expect(shelfSkillsForScope(snapshot, 'global')).toEqual([]);
  });

  it('keeps a global in-place skill off a workspace shelf', () => {
    const shared = skill('shared', 'global', 'in-place');
    const snapshot = snapshotWith([shared], []);

    expect(shelfSkillsForScope(snapshot, 'film')).toEqual([]);
    expect(shelfSkillsForScope(snapshot, 'global').map((item) => item.id)).toEqual(['shared']);
  });

  it('does not list a globally enabled skill on a workspace shelf', () => {
    const shared = skill('shared', 'global');
    const snapshot = snapshotWith([shared], [activation('shared', 'claude', 'global')]);

    expect(shelfSkillsForScope(snapshot, 'film')).toEqual([]);
    expect(shelfSkillsForScope(snapshot, 'global').map((item) => item.id)).toEqual(['shared']);
  });

  it('lists every collected skill in the all view', () => {
    const shared = skill('shared', 'global');
    const review = skill('review', 'film');
    const snapshot = snapshotWith([shared, review], [activation('shared', 'codex', 'film')]);

    expect(skillsForView(snapshot, ALL_SCOPE).map((item) => item.id)).toEqual(['shared', 'review']);
    expect(skillsForView(snapshot, 'film').map((item) => item.id)).toEqual(['shared']);
  });

  it('counts only active or partial global activations as inherited and hides skills already on the workspace shelf', () => {
    const shared = skill('shared', 'global');
    const review = skill('review', 'film');
    const blocked = skill('blocked', 'film');
    const snapshot = snapshotWith(
      [shared, review, blocked],
      [
        activation('shared', 'claude', 'global'),
        activation('review', 'codex', 'global'),
        activation('blocked', 'codex', 'global', 'blocked'),
        activation('shared', 'codex', 'film'),
      ],
    );

    expect(globallyEnabledSkills(snapshot).map((item) => item.id)).toEqual(['shared', 'review']);
    expect(shelfSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['shared']);
    expect(inheritedGlobalSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['review']);
    expect(inheritedGlobalSkillsForScope(snapshot, 'design').map((item) => item.id)).toEqual(['shared', 'review']);
    expect(inheritedGlobalSkillsForScope(snapshot, 'global')).toEqual([]);
  });
});

describe('skill summary across scopes', () => {
  const agents = [agent('claude-code', 'Claude Code'), agent('codex', 'Codex')];

  it('reports a skill as enabled when any scope has it on', () => {
    const shared = skill('shared', 'global');
    const snapshot = snapshotWith(
      [shared],
      [activation('shared', 'claude-code', 'global'), activation('shared', 'codex', 'film')],
      {
        shared: {
          'claude-code': { global: cell('global'), film: cell('global'), design: cell('global') },
          codex: { global: hidden(), film: cell('workspace'), design: hidden() },
        },
      },
    );

    const summary = summarizeSkillEverywhere(snapshot, shared, agents);
    expect(summary.enabled).toBe(true);
    expect(summary.enabledAgentIds.sort()).toEqual(['claude-code', 'codex']);
    expect(summary.attention).toBe(false);
  });

  it('reports a skill as not enabled when no scope has it on, and keeps the attention of one scope', () => {
    const shared = skill('shared', 'global');
    const snapshot = snapshotWith([shared], [activation('shared', 'codex', 'film', 'blocked')], {
      shared: { codex: { film: { visible: false, status: 'blocked', via: 'none', presences: [], note: '' } } },
    });

    const summary = summarizeSkillEverywhere(snapshot, shared, agents);
    expect(summary.enabled).toBe(false);
    expect(summary.attention).toBe(true);
    expect(summary.attentionReasons.length).toBeGreaterThan(0);
  });
});
