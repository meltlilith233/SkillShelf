import { describe, expect, it } from 'vitest';
import type { ActivationHealth, ActivationView, SkillView, Snapshot } from '../../src/shared/contracts';
import {
  globallyEnabledSkills,
  inheritedGlobalSkillsForScope,
  shelfSkillsForScope,
} from '../../src/renderer/src/lib/derive';

function skill(id: string, ownerScope: string): SkillView {
  return {
    id,
    name: id,
    description: '',
    origin: 'local',
    ownerScope,
    placement: 'managed',
    homePath: `/data/library/${id}`,
    homeDisplayPath: `/data/library/${id}`,
    status: 'ready',
    statusLabel: '已就绪',
    updatedAt: '2026-01-01T00:00:00.000Z',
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

function snapshotWith(skills: SkillView[], activations: ActivationView[]): Snapshot {
  return {
    skills,
    activations,
    workspaces: [
      { id: 'film', name: 'Film', path: '/project/film', displayPath: 'D:/project/film', createdAt: '' },
      { id: 'design', name: 'Design', path: '/project/design', displayPath: 'D:/project/design', createdAt: '' },
    ],
  } as unknown as Snapshot;
}

describe('scope shelves', () => {
  it('keeps idle owned skills on their owner shelf and moves a skill to the scope where it is enabled', () => {
    const shared = skill('shared', 'global');
    const review = skill('review', 'film');
    const idle = snapshotWith([shared, review], []);

    expect(shelfSkillsForScope(idle, 'global').map((item) => item.id)).toEqual(['shared']);
    expect(shelfSkillsForScope(idle, 'film').map((item) => item.id)).toEqual(['review']);
    expect(shelfSkillsForScope(idle, 'design')).toEqual([]);

    const enabledInFilm = snapshotWith([shared, review], [activation('shared', 'codex', 'film')]);
    expect(shelfSkillsForScope(enabledInFilm, 'global')).toEqual([]);
    expect(shelfSkillsForScope(enabledInFilm, 'film').map((item) => item.id)).toEqual(['shared', 'review']);
  });

  it('lists a workspace-owned skill on every scope where it is enabled and returns it home when disabled everywhere', () => {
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
    expect(shelfSkillsForScope(disabledEverywhere, 'film').map((item) => item.id)).toEqual(['review']);
    expect(shelfSkillsForScope(disabledEverywhere, 'global')).toEqual([]);
  });

  it('keeps blocked or broken activation records visible on the shelf where they were enabled', () => {
    const shared = skill('shared', 'global');
    const snapshot = snapshotWith([shared], [activation('shared', 'codex', 'film', 'blocked')]);

    expect(shelfSkillsForScope(snapshot, 'film').map((item) => item.id)).toEqual(['shared']);
    expect(shelfSkillsForScope(snapshot, 'global')).toEqual([]);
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
