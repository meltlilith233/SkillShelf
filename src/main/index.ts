import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeImage,
  shell,
  Tray,
  type MenuItemConstructorOptions,
} from 'electron';
import { APP_DISPLAY_NAME, IPC_CHANNELS, type AppInfo, type Snapshot } from '@shared/contracts';
import { GitClient } from '../core/git';
import { defaultDataDir } from '../core/paths';
import { errorMessage } from '../core/errors';
import { SkillshelfService } from '../core/service';
import { registerIpc, unregisterIpc } from './ipc';

app.setName(APP_DISPLAY_NAME);
const userDataOverride = process.env.SKILLSHELF_USER_DATA_DIR;
try {
  app.setPath(
    'userData',
    userDataOverride ? path.resolve(userDataOverride) : path.join(app.getPath('appData'), APP_DISPLAY_NAME),
  );
} catch (error) {
  console.warn('[SkillShelf] cannot set userData path', error);
}
if (process.platform === 'win32') app.setAppUserModelId('com.skillshelf.app');

const AUTO_DISABLED = process.env.SKILLSHELF_DISABLE_AUTO === '1';
const gotSingleInstanceLock = app.requestSingleInstanceLock();

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;
let service: SkillshelfService | null = null;
let latestSnapshot: Snapshot | null = null;
let isQuitting = false;
let autoRefreshRunning = false;
let lastAutoRefreshAt = Date.now();
let startupRefreshTimer: NodeJS.Timeout | null = null;
const intervals: NodeJS.Timeout[] = [];

function resolveResource(name: string): string | null {
  const candidates = [
    app.isPackaged ? path.join(process.resourcesPath, 'resources', name) : '',
    path.join(app.getAppPath(), 'resources', name),
    path.join(__dirname, '../../resources', name),
    path.join(process.resourcesPath, 'resources', name),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function platformName(): AppInfo['platform'] {
  if (process.platform === 'darwin') return 'darwin';
  if (process.platform === 'win32') return 'win32';
  return 'linux';
}

function parseRemoteMap(): Record<string, string> | null {
  const raw = process.env.SKILLSHELF_GIT_REMOTE_MAP;
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const result: Record<string, string> = {};
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim()) result[key.toLowerCase()] = value;
      }
      return Object.keys(result).length > 0 ? result : null;
    }
  } catch (error) {
    console.warn('[SkillShelf] invalid SKILLSHELF_GIT_REMOTE_MAP', error);
  }
  return null;
}

function remoteResolverFromEnv(): ((parsed: { owner: string; repo: string; canonicalUrl: string }) => string) | undefined {
  const map = parseRemoteMap();
  if (!map) return undefined;
  return (parsed) => {
    const mapped = map[`${parsed.owner}/${parsed.repo}`.toLowerCase()];
    if (!mapped) return parsed.canonicalUrl;
    if (/^(?:https?|ssh|file):\/\//i.test(mapped)) return mapped;
    if (/^git@[^:]+:/.test(mapped)) return mapped;
    return pathToFileURL(path.resolve(mapped)).href;
  };
}

function sendSnapshot(snapshot: Snapshot): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) {
      window.webContents.send(IPC_CHANNELS.stateChanged, snapshot);
    }
  }
}

function createApplicationMenu(): void {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  const template: MenuItemConstructorOptions[] = [
    {
      label: APP_DISPLAY_NAME,
      submenu: [
        { role: 'about', label: `关于 ${APP_DISPLAY_NAME}` },
        { type: 'separator' },
        { role: 'hide', label: `隐藏 ${APP_DISPLAY_NAME}` },
        { role: 'hideOthers', label: '隐藏其他' },
        { role: 'unhide', label: '全部显示' },
        { type: 'separator' },
        { role: 'quit', label: `退出 ${APP_DISPLAY_NAME}` },
      ],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '窗口',
      submenu: [
        { role: 'minimize', label: '最小化' },
        { role: 'zoom', label: '缩放' },
        { type: 'separator' },
        { role: 'front', label: '前置全部窗口' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow(): void {
  const isMac = process.platform === 'darwin';
  const iconPath = resolveResource('icon.png');
  const window = new BrowserWindow({
    width: 1380,
    height: 900,
    minWidth: 1040,
    minHeight: 700,
    show: false,
    title: APP_DISPLAY_NAME,
    backgroundColor: '#f3eee3',
    ...(iconPath ? { icon: iconPath } : {}),
    ...(isMac
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 15 } }
      : { frame: false }),
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webSecurity: true,
    },
  });
  mainWindow = window;

  window.once('ready-to-show', () => {
    if (!window.isDestroyed()) window.show();
  });
  window.on('close', (event) => {
    if (!isQuitting && latestSnapshot?.settings.closeToTray && tray) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on('closed', () => {
    if (mainWindow === window) mainWindow = null;
  });
  window.on('focus', () => {
    if (!AUTO_DISABLED && service) void service.scan().catch(() => undefined);
  });
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://github.com/')) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, url) => {
    if (url !== window.webContents.getURL()) event.preventDefault();
  });

  const rendererUrl = process.env.ELECTRON_RENDERER_URL;
  if (rendererUrl) {
    void window.loadURL(rendererUrl);
  } else {
    void window.loadFile(path.join(__dirname, '../renderer/index.html'));
  }
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createTray(): void {
  try {
    const iconPath =
      (process.platform === 'darwin' ? resolveResource('trayTemplate.png') : null) ??
      resolveResource('tray.png') ??
      resolveResource('icon.png');
    if (!iconPath) return;
    let image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    if (process.platform === 'darwin') {
      image = image.resize({ width: 18, height: 18 });
      image.setTemplateImage(true);
    }
    tray = new Tray(image);
    tray.setToolTip('SkillShelf · 多 Agent 技能控制面');
    const menu = Menu.buildFromTemplate([
      { label: '打开 SkillShelf', click: () => showMainWindow() },
      {
        label: '立即刷新全部来源',
        click: () => {
          if (service) void service.refreshAll('manual').catch((error) => console.warn('[SkillShelf] tray refresh failed', error));
        },
      },
      { type: 'separator' },
      {
        label: '退出 SkillShelf',
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]);
    tray.setContextMenu(menu);
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => showMainWindow());
  } catch (error) {
    tray = null;
    console.warn('[SkillShelf] tray unavailable; closing the window will quit the app.', error);
  }
}

async function runAutoRefresh(trigger: 'startup' | 'schedule'): Promise<void> {
  if (!service || autoRefreshRunning) return;
  autoRefreshRunning = true;
  lastAutoRefreshAt = Date.now();
  try {
    await service.refreshAll(trigger);
  } catch (error) {
    console.warn(`[SkillShelf] automatic refresh (${trigger}) failed`, error);
  } finally {
    autoRefreshRunning = false;
  }
}

function startSchedulers(): void {
  if (AUTO_DISABLED || !service) return;
  lastAutoRefreshAt = Date.now();
  // Remote refresh starts disabled (0). Only an explicit interval turns on the
  // startup catch-up and the periodic refresh loop.
  if ((latestSnapshot?.settings.refreshIntervalMinutes ?? 0) > 0) {
    startupRefreshTimer = setTimeout(() => {
      void runAutoRefresh('startup');
    }, 900);
  }
  // Periodic discovery: the filesystem is the source of truth, so rescan even
  // when no watcher event is available (network drives, WSL paths, etc.).
  intervals.push(
    setInterval(() => {
      if (service) void service.scan().catch((error) => console.warn('[SkillShelf] periodic scan failed', error));
    }, 8_000),
  );
  intervals.push(
    setInterval(() => {
      if (autoRefreshRunning || !service || !latestSnapshot) return;
      const intervalMinutes = latestSnapshot.settings.refreshIntervalMinutes;
      if (intervalMinutes <= 0 || latestSnapshot.sources.length === 0) return;
      if (Date.now() - lastAutoRefreshAt >= intervalMinutes * 60_000) {
        void runAutoRefresh('schedule');
      }
    }, 30_000),
  );
}

function stopTimers(): void {
  if (startupRefreshTimer) clearTimeout(startupRefreshTimer);
  startupRefreshTimer = null;
  for (const timer of intervals) clearInterval(timer);
  intervals.length = 0;
}

async function bootstrap(): Promise<void> {
  const homeDir = process.env.SKILLSHELF_HOME
    ? path.resolve(process.env.SKILLSHELF_HOME)
    : app.getPath('home');
  const dataDir = process.env.SKILLSHELF_DATA_DIR
    ? path.resolve(process.env.SKILLSHELF_DATA_DIR)
    : defaultDataDir(homeDir);

  service = new SkillshelfService({
    homeDir,
    dataDir,
    git: new GitClient(),
    ...(remoteResolverFromEnv() ? { remoteUrl: remoteResolverFromEnv() } : {}),
  });
  await service.init();
  latestSnapshot = await service.getSnapshot();
  service.onSnapshot((snapshot) => {
    latestSnapshot = snapshot;
    sendSnapshot(snapshot);
  });

  registerIpc({
    service,
    getWindow: () => mainWindow,
    appInfo: {
      name: APP_DISPLAY_NAME,
      version: app.getVersion(),
      platform: platformName(),
      isPackaged: app.isPackaged,
    },
  });
  createApplicationMenu();
  createWindow();
  createTray();
  startSchedulers();
}

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());

  app.whenReady().then(bootstrap).catch((error) => {
    console.error('[SkillShelf] fatal startup error', error);
    dialog.showErrorBox('SkillShelf 无法启动', errorMessage(error));
    app.quit();
  });

  app.on('activate', () => {
    if (service) showMainWindow();
  });

  app.on('before-quit', () => {
    isQuitting = true;
    stopTimers();
  });

  // When tray persistence is enabled the window is hidden rather than closed,
  // so reaching this event means the window genuinely closed or tray failed.
  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('will-quit', () => {
    stopTimers();
    unregisterIpc();
  });
}
