import { describe, expect, it } from 'vitest';
import type { ActivationView, AgentView, EffectiveCell, EffectiveVia, Snapshot } from '../../src/shared/contracts';
import { getMatrixCellState } from '../../src/renderer/src/lib/derive';

const dsh: AgentView = {
  id: 'dsh',
  name: 'DSH',
  description: '',
  builtin: true,
  detected: true,
  verification: 'verified',
  effectiveWhen: '下一次技能目录读取或文件监听刷新时',
  materialization: 'junction',
  globalRoots: [],
  projectRoots: [],
};

function nativeCell(via: EffectiveVia, homePath: string): EffectiveCell {
  return {
    visible: true,
    status: 'available',
    via,
    winner: {
      kind: via === 'native' ? 'native' : 'projection',
      path: homePath,
      displayPath: homePath,
      rootPath: '/project/.agents/skills',
      rootTemplate: '<workspace>/.agents/skills',
      rootLabel: '项目共享目录',
      rootScope: via === 'native' ? 'workspace' : 'global',
      workspaceId: via === 'native' ? 'media' : null,
      rank: 200,
      matchesHome: true,
      matchedCopyPath: homePath,
    },
    presences: [],
    note: '',
  };
}

function emptyCell(note = '未启用。'): EffectiveCell {
  return { visible: false, status: 'not-visible', via: 'none', presences: [], note };
}

function snapshotWith(input: {
  id: string;
  ownerScope: string;
  placement?: 'in-place' | 'managed';
  effective: EffectiveCell;
  globalEffective?: EffectiveCell;
  activations?: ActivationView[];
  copies?: Array<{ path: string; displayPath: string; managed: boolean; originPath?: string; originDisplayPath?: string }>;
}): Snapshot {
  const primaryPath = input.effective.winner?.path ?? '/project/.agents/skills/film-review';
  return {
    skills: [
      {
        id: input.id,
        name: 'film-review',
        description: '',
        origin: 'local',
        ownerScope: input.ownerScope,
        placement: input.placement ?? 'in-place',
        homePath: '/project/.agents/skills/film-review',
        homeDisplayPath: 'D:/project/.agents/skills/film-review',
        status: 'ready',
        statusLabel: '已就绪',
        updatedAt: '2026-01-01T00:00:00.000Z',
        copies: input.copies ?? [
          {
            path: primaryPath,
            displayPath: primaryPath,
            managed: (input.placement ?? 'in-place') === 'managed',
          },
        ],
        duplicates: [],
        invocation: { readOnly: true, modelInvocable: null, userInvocable: null, note: '' },
      },
    ],
    workspaces: [{ id: 'media', name: 'media', path: '/project', displayPath: 'D:/project', createdAt: '' }],
    agents: [dsh],
    activations: input.activations ?? [],
    effective: {
      [input.id]: {
        dsh: {
          media: input.effective,
          global: input.globalEffective ?? input.effective,
        },
      },
    },
    issues: [],
  } as unknown as Snapshot;
}

describe('matrix cell interactions', () => {
  it('offers adoption when an in-place skill Home sits directly in the Agent root', () => {
    const snapshot = snapshotWith({
      id: 'ws-skill',
      ownerScope: 'media',
      placement: 'in-place',
      effective: nativeCell('native', 'D:/project/.agents/skills/film-review'),
      globalEffective: emptyCell(),
    });
    const cell = getMatrixCellState(snapshot, 'ws-skill', dsh, 'media');
    expect(cell).toMatchObject({ visual: 'native', click: 'convert-native' });
    expect(cell.ariaLabel).toContain('原生可见');
    expect(cell.ariaLabel).toContain('需先托管本体');
    expect(cell.tooltip).toContain('迁入 SkillShelf 受管库');
  });

  it('offers adoption for any in-place copy and keeps informational behavior for managed copies', () => {
    const copySnapshot = snapshotWith({
      id: 'ws-skill',
      ownerScope: 'media',
      placement: 'in-place',
      effective: nativeCell('native', 'D:/project/.claude/skills/film-review'),
      globalEffective: emptyCell(),
    });
    expect(getMatrixCellState(copySnapshot, 'ws-skill', dsh, 'media')).toMatchObject({
      visual: 'native',
      click: 'convert-native',
    });

    const managedSnapshot = snapshotWith({
      id: 'ws-skill',
      ownerScope: 'media',
      placement: 'managed',
      effective: nativeCell('native', 'D:/data/library/workspaces/media/film-review'),
      globalEffective: emptyCell(),
      copies: [
        {
          path: 'D:/data/library/workspaces/media/film-review',
          displayPath: 'D:/data/library/workspaces/media/film-review',
          managed: true,
        },
      ],
    });
    expect(getMatrixCellState(managedSnapshot, 'ws-skill', dsh, 'media')).toMatchObject({
      visual: 'native',
      click: 'native-info',
    });

    const globalSnapshot = snapshotWith({
      id: 'global-skill',
      ownerScope: 'global',
      placement: 'in-place',
      effective: nativeCell('native', 'D:/home/.agents/skills/film-review'),
    });
    expect(getMatrixCellState(globalSnapshot, 'global-skill', dsh, 'global')).toMatchObject({
      visual: 'native',
      click: 'convert-native',
    });
  });

  it('lets any skill target any scope and marks inherited global cells as movable', () => {
    const snapshot = snapshotWith({
      id: 'ws-skill',
      ownerScope: 'media',
      placement: 'managed',
      effective: emptyCell('未在此工作区启用。'),
      globalEffective: emptyCell('未在全局启用。'),
    });
    expect(getMatrixCellState(snapshot, 'ws-skill', dsh, 'global')).toMatchObject({
      visual: 'off',
      click: 'enable',
    });

    const inheritedSnapshot = snapshotWith({
      id: 'global-skill',
      ownerScope: 'global',
      placement: 'managed',
      effective: nativeCell('global', 'D:/data/library/film-review'),
      activations: [
        {
          id: 'act_global',
          skillId: 'global-skill',
          agentId: 'dsh',
          scopeKey: 'global',
          status: 'active',
          message: '投影已验证。',
          targets: [],
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
    });
    const inherited = getMatrixCellState(inheritedSnapshot, 'global-skill', dsh, 'media');
    expect(inherited).toMatchObject({ visual: 'inherited', click: 'move', via: 'global' });
    expect(inherited.ariaLabel).toContain('继承全局启用');
    expect(inherited.ariaLabel).toContain('改为仅在「media」启用');
  });
});
