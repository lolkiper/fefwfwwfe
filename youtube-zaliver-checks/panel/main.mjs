import { app, BrowserWindow, ipcMain, Menu, dialog, shell } from 'electron';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import {
  createFarmOrchestrator,
  getConfigPath,
  loadConfig,
  mergeGuiConfig,
  saveConfig,
} from './farm-orchestrator.mjs';
import { applyFarmModePreset } from './mode-presets.mjs';
import {
  applyModeSettingsToConfig,
  getModeSettings,
  migrateModeSettings,
  normalizeMode,
  saveModeSnapshot,
} from './mode-settings.mjs';
import { ensureFarmScripts } from './ensure-farm-scripts.mjs';
import { resetPublicationData, assertNoPendingCycleCleanup } from './publish-progress.mjs';
import { previewCycleCleanup, applyCycleCleanup, recoverCycleCleanup } from './cycle-cleanup.mjs';

import {redactLog} from './task-telemetry.mjs';
import { readTitlesFromFile } from './titles-source.mjs';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Отдельная идентичность и отдельные данные: старая программа не затрагивается.
app.setName('YouTube Zaliver Checks');
app.setAppUserModelId('com.ytzaliver.checks');
const checksUserData = path.join(app.getPath('appData'), 'YouTube Zaliver Checks');
fs.mkdirSync(checksUserData, { recursive: true });
app.setPath('userData', checksUserData);


function getBaseDir() {
  const baseDir = app.isPackaged
    ? path.join(app.getPath('userData'), 'data')
    : path.join(__dirname, '..');
  fs.mkdirSync(baseDir, { recursive: true });
  return baseDir;
}

let mainWindow = null;
let orchestrator = null;
let resettingPublicationData = false;

function getErrorLogPath() {
  return path.join(getBaseDir(), 'zaliver-error.log');
}

function logStartupError(label, err) {
  const message = err instanceof Error ? err.stack || err.message : String(err);
  const line = `[${new Date().toISOString()}] ${label}: ${message}\n`;
  console.error(line);
  try {
    fs.appendFileSync(getErrorLogPath(), redactLog(line), 'utf-8');
  } catch {
    /* ignore log write errors */
  }
}

function sendLog(data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('farm-log', data);
  }
}

function ensureConfigFile() {
  const baseDir = getBaseDir();
  const configPath = getConfigPath(baseDir);
  const examplePath = path.join(baseDir, 'config.example.json');
  const exampleFallback = path.join(__dirname, '..', 'config.example.json');
  if (!fs.existsSync(configPath)) {
    if (fs.existsSync(examplePath)) {
      fs.copyFileSync(examplePath, configPath);
    } else if (fs.existsSync(exampleFallback)) {
      fs.copyFileSync(exampleFallback, configPath);
    }
  }
}

function createWindow() {
  const WIN_W = 750;
  const WIN_H = 500;

  mainWindow = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    useContentSize: true,
    minWidth: WIN_W,
    maxWidth: WIN_W,
    minHeight: WIN_H,
    maxHeight: WIN_H,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: 'YouTube Zaliver Checks 2.5.5',
    backgroundColor: '#07030d',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'index.html'));
}

function getOrchestrator() {
  if (!orchestrator) {
    orchestrator = createFarmOrchestrator({
      baseDir: getBaseDir(),
      onLog: sendLog,
    });
  }
  return orchestrator;
}

function wrapIpc(handler) {
  return async (...args) => {
    try {
      return await handler(...args);
    } catch (err) {
      logStartupError('IPC', err);
      throw err;
    }
  };
}

process.on('uncaughtException', (err) => {
  logStartupError('uncaughtException', err);
});

process.on('unhandledRejection', (reason) => {
  logStartupError('unhandledRejection', reason);
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
app.on('second-instance', () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);

  const baseDir = getBaseDir();
  try {
    const { copied, missing } = ensureFarmScripts(baseDir, __dirname);
    if (copied.length) {
      console.log(`[Zaliver] Скопированы скрипты фермы: ${copied.join(', ')}`);
    }
    if (missing.length) {
      const text = `Не найдены файлы: ${missing.join(', ')}\n\nПапка запуска:\n${baseDir}\n\nСкопируйте main.mjs и youtube-studio.mjs в эту папку или пересоберите через СБОРКА.bat`;
      logStartupError('ensureFarmScripts', new Error(text));
      dialog.showErrorBox('YouTube Zaliver — ошибка запуска', text);
    }
    await recoverCycleCleanup(baseDir, { trashItem: (file) => shell.trashItem(file) });
    ensureConfigFile();
    createWindow();
  } catch (err) {
    logStartupError('startup', err);
    dialog.showErrorBox('YouTube Zaliver — ошибка запуска', err.message || String(err));
    app.quit();
    return;
  }

  ipcMain.handle('get-config', wrapIpc(() => {
    const raw = loadConfig(baseDir);
    if (!raw) return null;
    const migrated = migrateModeSettings(raw);
    const mode = normalizeMode(migrated.FARM_MODE);
    const withModeFields = applyModeSettingsToConfig(migrated, mode);
    const preset = applyFarmModePreset(withModeFields, mode);
    return {
      ...preset,
      MODE_SETTINGS: migrated.MODE_SETTINGS,
      modeSettings: getModeSettings(migrated, mode),
    };
  }));

  ipcMain.handle('pick-titles-file', wrapIpc(async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      title: 'Файл с названиями видео',
      filters: [{ name: 'Текстовые файлы', extensions: ['txt'] }, { name: 'Все файлы', extensions: ['*'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths?.length) return { cancelled: true };
  return { cancelled: false, path: result.filePaths[0] };
  }));

  ipcMain.handle('read-titles-file', wrapIpc((_event, filePath) => {
    if (!filePath || typeof filePath !== 'string') throw new Error('Не указан путь к файлу названий.');
    const titles = readTitlesFromFile(filePath);
    return { titles, count: titles.length };
  }));

  ipcMain.handle('set-farm-mode', wrapIpc((_event, payload) => {
    if (resettingPublicationData || getOrchestrator().isRunning()) throw new Error('Остановите очередь перед сменой режима.');
    assertNoPendingCycleCleanup(baseDir);
    const mode = normalizeMode(typeof payload === 'string' ? payload : payload?.mode);
    const snapshot = typeof payload === 'object' ? payload?.snapshot : null;

    let existing = migrateModeSettings(loadConfig(baseDir) || {});

    if (snapshot?.forMode) {
      existing = saveModeSnapshot(existing, snapshot.forMode, snapshot);
    }

    existing.FARM_MODE = mode;
    const withFields = applyModeSettingsToConfig(existing, mode);
    const updated = applyFarmModePreset(withFields, mode);
    updated.MODE_SETTINGS = existing.MODE_SETTINGS;
    saveConfig(baseDir, updated);

    return {
      FARM_MODE: updated.FARM_MODE,
      SCHEDULE_SETTINGS: updated.SCHEDULE_SETTINGS,
      modeSettings: getModeSettings(updated, mode),
    };
  }));

  ipcMain.handle('start-farm', wrapIpc((_event, guiConfig) => {
    if (resettingPublicationData) throw new Error('Дождитесь завершения сброса истории и прогресса.');
    assertNoPendingCycleCleanup(baseDir);
    if(getOrchestrator().isRunning())throw new Error('Повторный START запрещён: очередь уже работает.');
    const { missing } = ensureFarmScripts(baseDir, __dirname);
    if (missing.length) {
      throw new Error(`Не найдены скрипты: ${missing.join(', ')}. Положите их в ${baseDir}`);
    }
    const merged = mergeGuiConfig(baseDir, guiConfig);
    saveConfig(baseDir, merged);
    return getOrchestrator().start(merged);
  }));

  ipcMain.handle('clear-publication-data', wrapIpc(async () => {
    if (resettingPublicationData || getOrchestrator().isRunning()) {
      throw new Error('Сначала остановите очередь и дождитесь завершения всех потоков.');
    }
    resettingPublicationData = true;
    try {
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: 'Очистить куки — история и прогресс',
        message: 'Сбросить историю загрузок всех профилей и прогресс публикации?',
        detail: 'Будут удалены локальная история, прогресс очереди и созданное расписание каналов. Следующий START начнёт с первого видео: ранее опубликованные видео могут загрузиться повторно. Настройки программы, список профилей, токен Dolphin, исходные видео, названия и настоящие cookies браузера НЕ удаляются.',
        buttons: ['Отмена', 'Очистить историю и прогресс'], defaultId: 0, cancelId: 0,
        noLink: true,
      });
      if (answer.response !== 1) return { cancelled: true };
      if (getOrchestrator().isRunning()) throw new Error('Очередь ещё работает. Сброс отменён.');
      const result = await resetPublicationData(baseDir);
      sendLog({ threadNum: 999, text: result.message });
      return result;
    } finally { resettingPublicationData = false; }
  }));

  ipcMain.handle('cleanup-cycle', wrapIpc(async (_event, snapshot) => {
    if (resettingPublicationData || getOrchestrator().isRunning()) {
      throw new Error('Сначала STOP и дождитесь завершения всех потоков. Во время работы очистка процесса запрещена.');
    }
    resettingPublicationData = true;
    try {
      const recovered = await recoverCycleCleanup(baseDir, { trashItem: (file) => shell.trashItem(file) });
      const preview = await previewCycleCleanup(baseDir, snapshot || {});
      if (preview.empty) {
        const config = migrateModeSettings(loadConfig(baseDir) || {});
        return { empty: true, message: recovered.recovered ? 'Незавершённая очистка восстановлена. ' + preview.message : preview.message,
          remainingTitles: config.BASE_TITLES || [], mode: normalizeMode(config.FARM_MODE) };
      }
      const names = preview.files.map((entry, index) => `${index + 1}. ${entry.file} — ${entry.title}`);
      const answer = await dialog.showMessageBox(mainWindow, {
        type: 'warning', title: 'Очистить процесс',
        message: `Удалить начатые задания текущего цикла: ${preview.count} видео и ${preview.count} названий?`,
        detail: 'Видео будут перемещены в корзину, соответствующие строки названий удалены. Удаляются и успешные, и неуспешные попытки, включая Claim и использованные замены. Ошибка до передачи файла тоже считается начатым заданием. Нетронутые задания сохранятся, прогресс пересчитается. Настройки, профили, авторизация и история публикаций сохраняются.\n\nПапка: ' + preview.videosDir + '\n' + names.slice(0, 20).join('\n') + (names.length > 20 ? `\n... и ещё ${names.length - 20}` : ''),
        buttons: ['Отмена', 'Очистить процесс'], defaultId: 0, cancelId: 0, noLink: true,
      });
      if (answer.response !== 1) return { cancelled: true };
      if (getOrchestrator().isRunning()) throw new Error('Процессы ещё работают. Очистка отменена.');
      const result = await applyCycleCleanup(baseDir, preview.token, snapshot || {}, { trashItem: (file) => shell.trashItem(file) });
      sendLog({ threadNum: 999, text: result.message });
      return result;
    } finally { resettingPublicationData = false; }
  }));

  ipcMain.handle('stop-farm', wrapIpc(() => {
    getOrchestrator().stop();
    return true;
  }));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

} // single-instance owner
