import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../../src/shared/contracts';
import { collectAttentions } from '../../src/renderer/src/lib/derive';

function shadowedSnapshot(): Snapshot {
  const home = path.join('/shelf', 'get-me');
  const conflict = path.join('/dsh', 'skills', 'get-me');
  return {
    skills: [
      {
        id: 'local-1',
        name: 'get-me',
        description: '',
        origin: 'local',
        homePath: home,
        homeDisplayPath: '~/shelf/get-me',
        status: 'ready',
        statusLabel: '已是最新',
        updatedAt: '2026-01-01T00:00:00.000Z',
        duplicates: [],
        invocation: { readOnly: true, modelInvocable: null, userInvocable: null, note: '' },
      },
    ],
    workspaces: [],
    agents: [
      {
        id: 'dsh',
        name: 'DSH',
        description: '',
        builtin: true,
        detected: true,
        verification: 'verified',
        effectiveWhen: '新会话启动时',
        materialization: 'junction',
        globalRoots: [],
        projectRoots: [],
      },
    ],
    activations: [],
    effective: {
      'local-1': {
        dsh: {
          global: {
            visible: false,
            status: 'shadowed',
            via: 'other',
            shadowedBy: {
              kind: 'unmanaged-skill',
              path: conflict,
              displayPath: '~/.dsh/skills/get-me',
              rootPath: '/dsh',
              rootTemplate: '~/.dsh/skills',
              rootLabel: 'DSH 根目录',
              rootScope: 'global',
              workspaceId: null,
              rank: 1,
              matchesHome: false,
            },
            presences: [],
            note: 'DSH 会先读取自己目录里的同名技能 get-me（~/.dsh/skills/get-me）。',
          },
        },
      },
    },
    issues: [],
  } as unknown as Snapshot;
}

describe('attention actions for a shadowing copy', () => {
  it('names the conflicting copy and offers direct folder and recheck entries', () => {
    const items = collectAttentions(shadowedSnapshot(), 'local-1');
    expect(items).toHaveLength(1);
    const item = items[0]!;
    expect(item.title).toBe('DSH · 全局：DSH 自己的 get-me 会先被读取');
    expect(item.actions.map((action) => action.id)).toEqual(['open-conflict', 'open-copy', 'recheck']);
    expect(item.actions[0]).toMatchObject({
      id: 'open-conflict',
      label: '打开要移走的 get-me 文件夹',
      tone: 'primary',
      path: path.join('/dsh', 'skills', 'get-me'),
    });
    expect(item.actions[1]).toMatchObject({
      id: 'open-copy',
      label: '打开 SkillShelf 里的 get-me 文件夹',
    });
    expect(item.actions[2]).toMatchObject({ id: 'recheck', tone: 'quiet' });
  });
});
