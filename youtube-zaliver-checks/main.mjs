import { uploadVideo } from './youtube-studio.mjs';
import { chromium } from 'playwright';
import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import {setTaskContext,reportStage,setLogSecrets,redactLog} from './panel/task-telemetry.mjs';
import { getReservedItem, markItem, reserveClaimReplacement, isProcessAlive, readProgress } from './publish-progress.mjs';
import { loadOrderedTitles as loadOrderedTitlesFromConfig } from './panel/titles-source.mjs';

// PUBLISH_PROGRESS_V1: воркер берёт видео/название только из зарезервированного диапазона.

/**
 * main.mjs — единственная точка входа фермы.
 * Worker: node main.mjs <slot> <dolphin_profile_id>
 * Панель: spawn(process.execPath, [main.mjs, slot, profileId], { cwd: process.cwd() })
 *
 * Мульти-режим (10 видео + расписание) — логика 1:1 из рабочего скрипта пользователя.
 * Одиночный режим (1 видео сразу) — отдельная ветка для переключателя в панели.
 */

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const baseDir = process.cwd();
const WORKER_LOG_FILE = path.join(baseDir, 'farm-worker.log');
const configPath = path.join(baseDir, 'config.json');

function workerLog(message) {
  const line = `[${new Date().toISOString()}] ${redactLog(message)}`;
  console.log(line);
  try {
    fs.appendFileSync(WORKER_LOG_FILE, `${line}\n`, 'utf-8');
  } catch { /* ignore */ }
}

function workerLogError(message) {
  const line = `[${new Date().toISOString()}] ${redactLog(message)}`;
  console.error(line);
  try {
    fs.appendFileSync(WORKER_LOG_FILE, `${line}\n`, 'utf-8');
  } catch { /* ignore */ }
}

if (!fs.existsSync(configPath)) {
  console.error(`❌ Критическая ошибка: Файл конфигурации не найден по пути: ${configPath}`);
  process.exit(1);
}

function normalizeConfig(raw) {
  const schedule = raw.SCHEDULE_SETTINGS || {};
  return {
    ...raw,
    MAX_PARALLEL_SLOTS: raw.MAX_PARALLEL_SLOTS ?? raw.CONCURRENCY_LIMIT ?? 1,
    SCHEDULE_SETTINGS: {
      ...schedule,
      VIDEOS_PER_CHANNEL: schedule.VIDEOS_PER_CHANNEL ?? raw.VIDEOS_PER_CHANNEL ?? 50,
    },
    ANTIDETECT: raw.ANTIDETECT || {},
  };
}

const CONFIG = normalizeConfig(JSON.parse(fs.readFileSync(configPath, 'utf-8').replace(/^\uFEFF/,'')));
setLogSecrets([CONFIG.DOLPHIN_TOKEN]);

const SCHEDULE_SETTINGS = CONFIG.SCHEDULE_SETTINGS || {};
// UI планировщика использует Moscow GMT+3; расчёт слотов в том же часовом поясе.
process.env.TZ='Europe/Moscow';
const ANTIDETECT = CONFIG.ANTIDETECT || {};
const VIDEOS_PER_CHANNEL = SCHEDULE_SETTINGS.VIDEOS_PER_CHANNEL ?? 50;
const BATCH_SIZE = SCHEDULE_SETTINGS.BATCH_SIZE ?? 10;
const IS_MULTI_MODE = CONFIG.FARM_MODE === 'multi' || (CONFIG.FARM_MODE !== 'single' && BATCH_SIZE > 1);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv']);

const CHANNEL_STATE_FILE = path.join(baseDir, 'channel-state.json');
const CHANNEL_STATE_LOCK_FILE = path.join(baseDir, 'channel-state.lock');

const LOCK_STALE_MS = SCHEDULE_SETTINGS.LOCK_STALE_MS ?? 5 * 60 * 1000;
const LOCK_RETRY_MS = SCHEDULE_SETTINGS.LOCK_RETRY_MS ?? 250;
const LOCK_MAX_WAIT_MS = SCHEDULE_SETTINGS.LOCK_MAX_WAIT_MS ?? 120000;

// =============================================================================
// MUTEX: эксклюзивные lock-файлы (channel-state.lock / history_profile_*.lock)
// Асинхронное ожидание — не блокирует event loop (Playwright/CDP/Axios).
// =============================================================================

function asyncSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function capDelay(ms) {
  if (ms > 10000) return 5000;
  if (ms >= 2000) return 1000;
  return ms;
}

function randomBetween(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

function countChannelUploads(history, channelNumber) {
  return (history.uploaded || []).filter((item) => item.channel === channelNumber).length;
}

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function loadOrderedTitles() {
  return loadOrderedTitlesFromConfig(baseDir, CONFIG).titles;
}

async function loadReservedPair(runId, absoluteIndex, profileId, finalVideosDir) {
  const item = await getReservedItem(baseDir, runId, absoluteIndex, profileId);
  const videoPath = path.join(finalVideosDir, item.file);
  if (!fs.existsSync(videoPath)) {
    throw new Error(
      `Ошибка: видео №${absoluteIndex + 1} (${item.file}) отсутствует в папке ${finalVideosDir}. `
      + 'Индекс считается ошибочным, другое видео не подставляется.',
    );
  }
  return {
    index: item.position,
    total: item.total,
    absoluteIndex,
    runId,
    status: item.status,
    sourceIndex: item.source_index ?? item.index,
    upload_attempted:item.upload_attempted,
    dolphinReopenNotBefore:item.dolphin_reopen_not_before,
    channelNumber: item.channelNum,
    file: item.file,
    title: item.title,
  };
}

function logStrictPair(pair) {
  console.log(
    `\n[${pair.index + 1}/${pair.total}]\n`
    + `Индекс в списках: №${(pair.sourceIndex ?? pair.absoluteIndex) + 1}\n`
    + `Канал: Канал ${pair.channelNumber}\n`
    + `Видео: ${pair.file}\n`
    + `Название: ${pair.title}`,
  );
}

async function acquireFileLock(lockPath, label) {
  const started = Date.now();
  while (Date.now() - started < LOCK_MAX_WAIT_MS) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}`, { flag: 'wx' });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const stat = fs.statSync(lockPath);
        const owner=Number.parseInt(fs.readFileSync(lockPath,'utf8'),10);
        if (!isProcessAlive(owner)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock исчез */ }
      await asyncSleep(LOCK_RETRY_MS);
    }
  }
  throw new Error(`Таймаут ожидания ${label} (${lockPath})`);
}

function releaseFileLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf-8');
    const lockPid = parseInt(raw.split('\n')[0], 10);
    if (lockPid === process.pid) fs.unlinkSync(lockPath);
  } catch { /* уже снят */ }
}

async function withFileLock(lockPath, label, fn) {
  await acquireFileLock(lockPath, label);
  try {
    return await fn();
  } finally {
    releaseFileLock(lockPath);
  }
}

function atomicWriteJson(filePath, data) {
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

function pauseBetweenUploads() {
  const rawMin = Number(ANTIDETECT.BETWEEN_UPLOAD_MIN_MS ?? 10000);
  const rawMax = Number(ANTIDETECT.BETWEEN_UPLOAD_MAX_MS ?? 12000);
  const lo = Math.min(rawMin, rawMax);
  const hi = Math.max(rawMin, rawMax);
  const waitMs = randomBetween(lo, hi);
  console.log(`[Anti-detect] Пауза ${Math.round(waitMs / 1000)}с перед следующим видео...`);
  return new Promise((r) => setTimeout(r, waitMs));
}

// =============================================================================
// РАСПИСАНИЕ КАНАЛОВ (per-channel state в channel-state.json)
// =============================================================================

const SCHEDULE_DEFAULTS = {
  SCHEDULE_HOURS: [7, 13, 19, 1],
  LOW_SCHEDULE_THRESHOLD: 10,
  VIDEOS_PER_CHANNEL: 50,
  SCHEDULE_EXTENSION_BUFFER: 50,
};

function mergeScheduleSettings(settings = {}) {
  return { ...SCHEDULE_DEFAULTS, ...settings };
}

function normalizeScheduleHours(settings) {
  const merged = mergeScheduleSettings(settings);
  const raw = merged.SCHEDULE_HOURS;
  if (Array.isArray(raw) && raw.length) {
    return raw.map((v) => {
      if (typeof v === 'number') return v;
      if (typeof v === 'string' && v.includes(':')) return parseInt(v.split(':')[0], 10);
      return parseInt(v, 10);
    }).filter((h) => !Number.isNaN(h));
  }
  // Старый конфиг: STEP_HOURS: 6 → [7, 13, 19, 1]
  if (merged.STEP_HOURS) {
    const step = Number(merged.STEP_HOURS) || 6;
    const start = Number(merged.NEW_CHANNEL_START_HOUR ?? 7);
    const hours = [];
    for (let h = start; hours.length < Math.floor(24 / step); h = (h + step) % 24) {
      hours.push(h);
      if (hours.length > 24) break;
    }
    return hours.length ? hours : [7, 13, 19, 1];
  }
  return [7, 13, 19, 1];
}

function parseScheduleTime(str) {
  const [datePart, timePart] = str.split(' ');
  const [day, month, year] = datePart.split('.').map(Number);
  const [hours, minutes] = timePart.split(':').map(Number);
  return new Date(year, month - 1, day, hours, minutes, 0, 0);
}

function formatScheduleTime(date) {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const year = date.getFullYear();
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return `${day}.${month}.${year} ${hours}:${minutes}`;
}

function snapToQuarterHour(date) {
  const result = new Date(date.getTime());
  result.setMinutes(Math.round(result.getMinutes() / 15) * 15);
  result.setSeconds(0, 0);
  return result;
}

function advanceScheduleSlot(date, hours) {
  const list = hours.length ? hours : [7, 13, 19, 1];
  const currentH = date.getHours();
  const idx = list.indexOf(currentH);
  const nextIdx = idx >= 0 ? (idx + 1) % list.length : 0;
  const nextHour = list[nextIdx];
  const result = new Date(date.getTime());

  // 19:00 → 01:00 = следующий день; 01:00 → 07:00 = тот же день
  if (idx >= 0 && nextHour < list[idx]) {
    result.setDate(result.getDate() + 1);
  }

  result.setHours(nextHour, 0, 0, 0);
  result.setMinutes(0, 0, 0);
  return result;
}

function addScheduleStep(date, settings) {
  return advanceScheduleSlot(date, normalizeScheduleHours(settings));
}

function getTomorrowAt(hour) {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(hour, 0, 0, 0);
  return d;
}

function generateInitialSchedule(slotCount, settings) {
  const hours = normalizeScheduleHours(settings);
  const schedule = [];
  let current = getTomorrowAt(hours[0]);
  current.setMinutes(0, 0, 0);
  for (let i = 0; i < slotCount; i++) {
    schedule.push(formatScheduleTime(current));
    if (i < slotCount - 1) current = addScheduleStep(current, settings);
  }
  return schedule;
}

function extendSchedule(existingSchedule, slotsToAdd, settings) {
  const merged = mergeScheduleSettings(settings);
  if (!existingSchedule.length) return generateInitialSchedule(slotsToAdd, merged);
  const extended = [...existingSchedule];
  let last = parseScheduleTime(extended[extended.length - 1]);
  for (let i = 0; i < slotsToAdd; i++) {
    last = addScheduleStep(last, merged);
    extended.push(formatScheduleTime(last));
  }
  return extended;
}

function loadChannelStateUnsafe() {
  if (!fs.existsSync(CHANNEL_STATE_FILE)) return { version: 1, channels: {} };
  try {
    return JSON.parse(fs.readFileSync(CHANNEL_STATE_FILE, 'utf-8'));
  } catch {throw new Error('Повреждено расписание channel-state.json. Автоматический сброс запрещён.');}
}

function saveChannelStateUnsafe(state) {
  atomicWriteJson(CHANNEL_STATE_FILE, state);
}

async function withChannelStateLock(fn) {
  return withFileLock(CHANNEL_STATE_LOCK_FILE, 'channel-state.lock', fn);
}

async function loadChannelState() {
  return withChannelStateLock(() => loadChannelStateUnsafe());
}

async function mutateChannelState(mutator) {
  return withChannelStateLock(async () => {
    const state = loadChannelStateUnsafe();
    const result = await mutator(state);
    saveChannelStateUnsafe(state);
    return result;
  });
}

async function getChannelFromState(channelNumber) {
  const state = await loadChannelState();
  return state.channels[String(channelNumber)] || null;
}

async function syncChannelsFromMapping(profileMapping) {
  return mutateChannelState((state) => {
    const discovered = { new: [], existing: [] };

    for (const [profileId, channelData] of Object.entries(profileMapping || {})) {
      const channelNumber = channelData?.[0];
      if (!channelNumber) continue;
      const key = String(channelNumber);

      if (!state.channels[key]) {
        state.channels[key] = {
          channelNumber,
          profileId,
          initialized: false,
          schedule: [],
          createdAt: new Date().toISOString(),
        };
        discovered.new.push({ channelNumber, profileId });
      } else {
        discovered.existing.push({ channelNumber, profileId });
        if (state.channels[key].profileId !== profileId) {
          state.channels[key].profileId = profileId;
        }
      }
    }

    return discovered;
  });
}

function migrateScheduleFromHistory(channelNumber, history, settings) {
  const merged = mergeScheduleSettings(settings);

  return mutateChannelState((state) => {
    const key = String(channelNumber);
    const channel = state.channels[key];
    if (!channel) return null;

    const uploads = (history.uploaded || [])
      .filter((item) => item.channel === channelNumber && item.scheduledFor)
      .sort((a, b) => parseScheduleTime(a.scheduledFor) - parseScheduleTime(b.scheduledFor));

    if (!uploads.length) return null;
    if (channel.initialized && channel.schedule.length) return channel.schedule;

    const schedule = uploads.map((u) => u.scheduledFor);
    const uploadedCount = uploads.length;
    const remaining = merged.VIDEOS_PER_CHANNEL - uploadedCount;

    channel.schedule = remaining > 0
      ? extendSchedule(schedule, Math.max(remaining, merged.LOW_SCHEDULE_THRESHOLD), merged)
      : schedule;
    channel.initialized = true;
    channel.initializedAt = channel.initializedAt || new Date().toISOString();
    channel.migratedFromHistory = true;

    console.log(`[Schedule] Канал №${channelNumber}: миграция из history (${uploadedCount} слотов, всего ${channel.schedule.length})`);
    return channel.schedule;
  });
}

function migrateScheduleFromLegacyConfig(channelNumber, legacySchedule, settings) {
  if (!legacySchedule?.length) return null;

  return mutateChannelState((state) => {
    const key = String(channelNumber);
    const channel = state.channels[key];
    if (!channel || channel.initialized) return channel?.schedule || null;

    channel.schedule = [...legacySchedule];
    channel.initialized = true;
    channel.initializedAt = new Date().toISOString();
    channel.migratedFromLegacyConfig = true;

    console.log(`[Schedule] Канал №${channelNumber}: миграция из CONFIG.SCHEDULE (${legacySchedule.length} слотов)`);
    return channel.schedule;
  });
}

function initializeChannelSchedule(channelNumber, settings) {
  const merged = mergeScheduleSettings(settings);

  return mutateChannelState((state) => {
    const key = String(channelNumber);
    const channel = state.channels[key];
    if (!channel) throw new Error(`Канал №${channelNumber} не найден в channel-state.json`);
    if (channel.initialized && channel.schedule.length) return channel.schedule;

    channel.schedule = generateInitialSchedule(merged.VIDEOS_PER_CHANNEL, merged);
    channel.initialized = true;
    channel.initializedAt = new Date().toISOString();

    console.log(`[Schedule] Канал №${channelNumber}: новое расписание с ${channel.schedule[0]} (${channel.schedule.length} слотов, часы ${normalizeScheduleHours(merged).map((h) => String(h).padStart(2, '0') + ':00').join(' → ')}, fuzz +1–10 мин в Studio)`);
    return channel.schedule;
  });
}

function ensureChannelScheduleCapacity(channelNumber, uploadedCount, settings) {
  const merged = mergeScheduleSettings(settings);

  return mutateChannelState((state) => {
    const key = String(channelNumber);
    const channel = state.channels[key];
    if (!channel) throw new Error(`Канал №${channelNumber} не найден в channel-state.json`);

    if (!channel.initialized) {
      channel.schedule = generateInitialSchedule(merged.VIDEOS_PER_CHANNEL, merged);
      channel.initialized = true;
      channel.initializedAt = new Date().toISOString();
      return channel.schedule;
    }

    const remainingSlots = channel.schedule.length - uploadedCount;
    if (remainingSlots < merged.LOW_SCHEDULE_THRESHOLD) {
      const videosStillNeeded = Math.max(0, merged.VIDEOS_PER_CHANNEL - uploadedCount);
      const targetRemaining = Math.max(videosStillNeeded, merged.LOW_SCHEDULE_THRESHOLD, merged.SCHEDULE_EXTENSION_BUFFER);
      const slotsToAdd = targetRemaining - remainingSlots;

      if (slotsToAdd > 0) {
        const before = channel.schedule.length;
        const lastSlot = channel.schedule[channel.schedule.length - 1];
        channel.schedule = extendSchedule(channel.schedule, slotsToAdd, merged);
        channel.lastExtendedAt = new Date().toISOString();
        console.log(`[Schedule] Канал №${channelNumber}: продлено ${before} → ${channel.schedule.length} (последний был ${lastSlot}, новый ${channel.schedule[channel.schedule.length - 1]})`);
      }
    }

    return channel.schedule;
  });
}

async function getChannelBatchSlots(channelNumber, uploadedCount, batchSize) {
  const channel = await getChannelFromState(channelNumber);
  if (!channel?.schedule?.length) return [];
  return channel.schedule.slice(uploadedCount, uploadedCount + batchSize);
}

async function prepareChannelSchedule(channelNumber, profileId, history, settings, legacySchedule) {
  const merged = mergeScheduleSettings(settings);
  await syncChannelsFromMapping({ [profileId]: [channelNumber] });

  const channel = await getChannelFromState(channelNumber);
  const isInitialized = Boolean(channel?.initialized && channel.schedule?.length);

  let schedule =
    (await migrateScheduleFromHistory(channelNumber, history, merged)) ||
    (await migrateScheduleFromLegacyConfig(channelNumber, legacySchedule, merged));

  if (!schedule) {
    schedule = isInitialized ? channel.schedule : await initializeChannelSchedule(channelNumber, merged);
  }

  const uploadedCount = (history.uploaded || []).filter((item) => item.channel === channelNumber).length;
  schedule = await ensureChannelScheduleCapacity(channelNumber, uploadedCount, merged);

  return {
    schedule,
    uploadedCount,
    batchSlots: (batchSize) => getChannelBatchSlots(channelNumber, uploadedCount, batchSize),
  };
}

// =============================================================================
// ФЕРМА
// =============================================================================

function shuffle(array) {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

function getHistoryPaths(profileId) {
  return {
    historyFile: path.join(baseDir, `history_profile_${profileId}.json`),
    lockFile: path.join(baseDir, `history_profile_${profileId}.lock`),
  };
}

function loadHistoryUnsafe(historyFile) {
  if (!fs.existsSync(historyFile)){if(fs.existsSync(historyFile+'.bak'))throw new Error('Основная история отсутствует, есть .bak; требуется ручная проверка.');return {uploaded:[]};}
  try { const history=JSON.parse(fs.readFileSync(historyFile, 'utf-8').replace(/^\uFEFF/,''));if(!Array.isArray(history.uploaded))throw new Error('uploaded');return history; }
  catch (e) { throw new Error('История повреждена; автоматический сброс запрещён: '+path.basename(historyFile)); }
}

async function loadHistory(profileId) {
  const { historyFile, lockFile } = getHistoryPaths(profileId);
  return withFileLock(lockFile, 'history.lock', async () => {
    const history=loadHistoryUnsafe(historyFile),state=await readProgress(baseDir);let changed=false;
    for(const run of [state.last_run,state.active_run])for(const item of run?.items||[]){
      if(item.profileId===profileId&&item.status==='done'&&(item.publication_confirmed||item.publication_click_accepted)&&!history.uploaded.some(e=>e.file===item.file&&e.channel===item.channelNum)){
        history.uploaded.push({file:item.file,title:item.title,channel:item.channelNum,date:item.done_at,...(item.scheduled_for?{scheduledFor:item.scheduled_for}:{})});changed=true;
      }
    }
    if(changed)atomicWriteJson(historyFile,history);return history;
  });
}

async function saveToHistory(profileId, file, title, channelNum, scheduledTime) {
  const { historyFile, lockFile } = getHistoryPaths(profileId);
  await withFileLock(lockFile, 'history.lock', () => {
    const history = loadHistoryUnsafe(historyFile);
    const entry = {
      file,
      title,
      channel: channelNum,
      date: new Date().toLocaleString(),
    };
    if (scheduledTime) entry.scheduledFor = scheduledTime;
    history.uploaded.push(entry);
    if(fs.existsSync(historyFile))fs.copyFileSync(historyFile,historyFile+'.bak');
    atomicWriteJson(historyFile, history);
  });
}

function resolveVideosDir() {
  let finalVideosDir = CONFIG.VIDEOS_DIR;
  if (!path.isAbsolute(finalVideosDir)) {
    finalVideosDir = path.join(baseDir, finalVideosDir);
  }
  if (!fs.existsSync(finalVideosDir) && finalVideosDir.includes('yt-farm\\yt-farm')) {
    finalVideosDir = finalVideosDir.replace('yt-farm\\yt-farm', 'yt-farm');
  }
  return finalVideosDir;
}

const ownedBrowsers=new Map();
/** Пауза только для очередной замены после Claim; срок сохранён в прогрессе. */
export async function waitForDolphinReplacement(notBefore) {
  if (notBefore == null) return;
  if (typeof notBefore !== 'number' || !Number.isFinite(notBefore)) {
    throw new Error('Повреждён срок ожидания перед повторным открытием Dolphin. Загрузка остановлена.');
  }
  const remaining = Math.max(0, notBefore - Date.now());
  if (!remaining) return;
  reportStage('Ожидание повторного открытия Dolphin');
  workerLog(`После Claim: ожидание ${Math.ceil(remaining / 1000)} секунд перед открытием Dolphin для следующего видео после Claim.`);
  await asyncSleep(remaining); // НЕ capDelay: неблокирующий таймер, полные оставшиеся 90 секунд.
}

async function connectDolphin(slot, profileId, { notBefore } = {}) {
  await waitForDolphinReplacement(notBefore);
  const response = await axios.get(`${CONFIG.DOLPHIN_API_URL}/v1.0/browser_profiles/${profileId}/start?automation=1`, {
    headers: { 'Authorization': `Bearer ${CONFIG.DOLPHIN_TOKEN}` }, timeout:30000,
  });

  if (response.data && response.data.automation) {
    const { port, wsEndpoint } = response.data.automation;
    if (!port || !wsEndpoint) throw new Error('Dolphin не отдал порт или wsEndpoint.');
    const fullWsUrl = /^wss?:\/\//i.test(wsEndpoint) ? wsEndpoint : `ws://127.0.0.1:${port}${wsEndpoint}`;
    const browser = await chromium.connectOverCDP(fullWsUrl,{timeout:30000});
    const context = browser.contexts()[0];
    if(!context){await browser.close().catch(()=>{});throw new Error('Dolphin не предоставил контекст браузера.');}
    ownedBrowsers.set(profileId,browser);return { browser, context };
  }
  throw new Error('Dolphin не вернул блок автоматизации.');
}

export async function collectChannelStats(page, channelNumber, { delayAlreadyCompleted = false } = {}) {
  let subscribersCount = '0';
  let viewsCount = '0';
  let finalChannelStatus = 'АКТИВЕН';

  console.log(`\n📊 [КАНАЛ №${channelNumber}] Захожу на главную https://studio.youtube.com/ для финального сбора статистики...`);
  try {
    if (!delayAlreadyCompleted) {
      console.log('Ожидание 10 секунд перед переходом в YouTube Studio для сбора статистики.');
      await asyncSleep(10000); // НЕ capDelay: только этот переход, полные 10 секунд.
    } else {
      console.log('10 секунд после Publish уже выдержаны. Переходим в YouTube Studio для сбора статистики.');
    }
    await page.goto('https://studio.youtube.com/', { waitUntil: 'networkidle', timeout:60000 });
    await new Promise((r) => setTimeout(r, capDelay(6000)));

    const dashboardText = await page.evaluate(() => {
      const cards = Array.from(document.querySelectorAll('*'));
      for (const card of cards) {
        if (card.innerText && (/Аналитика по каналу|Channel analytics/i.test(card.innerText)) && (/Подписчики|subscribers/i.test(card.innerText)) && card.innerText.length < 1500) {
          return card.innerText;
        }
      }
      return document.body ? document.body.innerText : '';
    });

    if (dashboardText) {
      const lines = dashboardText.split('\n').map((l) => l.trim()).filter(Boolean);
      const subIdx = lines.findIndex((l) => /подписчики|subscribers/i.test(l));
      if (subIdx !== -1 && lines[subIdx + 1]) {
        subscribersCount = lines[subIdx + 1].replace(/[^\d.KkМмMmsS  ]/g, '').trim();
      }
      const viewsIdx = lines.findIndex((l) => /^(?:просмотры|views)$/i.test(l));
      if (viewsIdx !== -1 && lines[viewsIdx + 1]) {
        viewsCount = lines[viewsIdx + 1].replace(/[^\d.KkМмMmsS  ]/g, '').trim();
      }
    }

    if (!subscribersCount || subscribersCount === '0') {
      subscribersCount = await page.$eval('#subscriber-count', (el) => el.innerText.trim()).catch(() => '0');
      subscribersCount = subscribersCount.replace(/[^\d.KkМмMmsS]/g, '');
    }
  } catch (statError) {
    finalChannelStatus='ОШИБКА СТАТИСТИКИ';
    console.error(`⚠️ Не удалось считать текст дашборда:`, statError.message);
    try {
      if (page.url().includes('disabled') || page.url().includes('banned')) finalChannelStatus = 'BAN_DETECTED';
    } catch {
      finalChannelStatus = 'ВЫЛЕТ БРАУЗЕРА';
    }
  }

  return { subscribersCount, viewsCount, finalChannelStatus };
}

async function stopDolphin(profileId) {
  const owned=ownedBrowsers.get(profileId);if(owned){ownedBrowsers.delete(profileId);await owned.close().catch(()=>{});}
  await axios.get(`${CONFIG.DOLPHIN_API_URL}/v1.0/browser_profiles/${profileId}/stop`, {
    headers: { 'Authorization': `Bearer ${CONFIG.DOLPHIN_TOKEN}` }, timeout:30000,
  }).catch(() => {});
}

/** Результат проверки — не транспортная ошибка и НЕ повод повторять загрузку. */
async function recordCopyrightStop(strictPair, error) {
  const outcome = { ok: false, status: 'blocked', reason: error.message, code: error.code };
  workerLogError(error.message);
  // Записываем ДО статистики/закрытия браузера, чтобы START не отправил файл снова.
  const saved = await markItem(baseDir, strictPair.runId, strictPair.absoluteIndex, 'blocked', {
    reason: error.message,
    copyright_check: { code: error.code, ...error.checkResult },
  });
  if (!saved) throw new Error('Не удалось зафиксировать остановку проверки в файле прогресса. Публикация остановлена.');
  return outcome;
}

/** Мульти-режим: 10 видео + расписание — 1:1 из рабочего скрипта */
async function runFarmMulti(slot, profileId, channelNumber, finalVideosDir, strictPair) {
  const CURRENT_SLOT = slot;
  const directProfileId = profileId;

  const history = await loadHistory(directProfileId);
  const availableVideos = history.uploaded.some((item) => item.file === strictPair.file)
    ? []
    : [{ file: strictPair.file, title: strictPair.title, channel: channelNumber }];

  const discovered = await syncChannelsFromMapping(CONFIG.PROFILE_MAPPING);
  const isNewChannel = discovered.new.some((c) => c.channelNumber === channelNumber);

  const schedulePrep = await prepareChannelSchedule(
    channelNumber,
    directProfileId,
    history,
    SCHEDULE_SETTINGS,
    CONFIG.SCHEDULE,
  );

  if (isNewChannel) {
    console.log(`🆕 Канал №${channelNumber} — первый запуск, расписание с завтра ${String(normalizeScheduleHours(SCHEDULE_SETTINGS)[0]).padStart(2, '0')}:00`);
  } else {
    const remaining = schedulePrep.schedule.length - schedulePrep.uploadedCount;
    console.log(`📋 Канал №${channelNumber} — известный, свободных слотов: ${remaining}, всего в графике: ${schedulePrep.schedule.length}`);
  }

  if (availableVideos.length === 0) {
    console.log(`✅ Видео ${strictPair.file} для Канала №${channelNumber} уже было опубликовано ранее!`);
    console.log(JSON.stringify({
      DATA_TYPE: 'STATS_UPDATE', channelNum: channelNumber, profileId: directProfileId,
      subs: 'Готово', views: '100%', uploaded: 1, status: 'АКТИВЕН',
    }));
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: все видео уже в history`);
    return { ok: true, reason: 'уже опубликовано ранее (history)' };
  }

  const currentBatch = availableVideos.slice(0, BATCH_SIZE);
  console.log(`🎯 Слот ${CURRENT_SLOT} собрал пачку из ${currentBatch.length} видео для этого пакетного захода.`);

  const batchTimeSlots = await schedulePrep.batchSlots(currentBatch.length);
  if (batchTimeSlots.length < currentBatch.length) {
    console.error(`❌ Не хватает тайм-слотов в расписании канала №${channelNumber} (нужно ${currentBatch.length}, есть ${batchTimeSlots.length})`);
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: мало слотов в расписании`);
    return { ok: false, reason: 'не хватает тайм-слотов в расписании' };
  }

  logStrictPair(strictPair);

  let browser = null;
  let context = null;

  console.log(`🔄 Слот ${CURRENT_SLOT} открывает профиль Dolphin ОДИН раз для всей пачки: ${directProfileId}...`);
  try {
    ({ browser, context } = await connectDolphin(CURRENT_SLOT, directProfileId, { notBefore: strictPair.dolphinReopenNotBefore }));
  } catch (err) {
    await stopDolphin(directProfileId);
    console.error(`❌ Слот ${CURRENT_SLOT} не смог подключиться к Dolphin:`, err.message);
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: ошибка Dolphin (${err.message})`);
    return { ok: false, reason: `ошибка Dolphin: ${err.message}` };
  }

  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(60000);

  let isBanned = false;
  let browserClosed = false;
  let totalUploadedInSession = 0;
  let copyrightStop = null;
  let lastPublicationReceipt = null;

  for (let i = 0; i < currentBatch.length; i++) {
    const videoToUpload = currentBatch[i];
    const videoTimeSlot = batchTimeSlots[i];

    if (!videoTimeSlot) {
      console.log(`⚠️ Предупреждение: в расписании канала №${channelNumber} закончились тайм-слоты на шаге ${i + 1}. Остаток пачки пропускается.`);
      break;
    }

    console.log(`🎬 Начинаю процесс для: ${videoToUpload.file}`);
    console.log(`📅 Целевой тайм-слот публикации: ${videoTimeSlot}`);

    let attempts = 1;
    let success = false;

    while (attempts > 0 && !success) {
      try {
        await markItem(baseDir,strictPair.runId,strictPair.absoluteIndex,'running',{upload_attempted:true});
        reportStage('Загрузка');
        lastPublicationReceipt = await uploadVideo(page, videoToUpload, finalVideosDir, videoTimeSlot,CONFIG.UPLOAD_TIMEOUTS||{});

        await markItem(baseDir,strictPair.runId,strictPair.absoluteIndex,'done',{reason:'Завершено по успешному нажатию Publish/Schedule (без подтверждения YouTube)',publication_confirmed:false,publication_click_accepted:true,publication_method:'button-click',scheduled_for:videoTimeSlot});
        success = true;
        totalUploadedInSession++;
        await saveToHistory(directProfileId, videoToUpload.file, videoToUpload.title, channelNumber, videoTimeSlot);
        console.log(`💾 Успешно запланировано! Файл ${videoToUpload.file} закреплен за временем ${videoTimeSlot}`);
      } catch (error) {
        if (error.retryable === false && ['COPYRIGHT_CLAIM', 'COPYRIGHT_CHECK_UNRESOLVED', 'UPLOAD_INTERFACE_UNRESOLVED', 'UPLOAD_RESULT_UNRESOLVED'].includes(error.code)) {
          copyrightStop = await recordCopyrightStop(strictPair, error);
          break;
        }
        if (error.message === 'BAN_DETECTED') { isBanned = true; break; }
        if (error.message.includes('closed') || error.message.includes('browser has been closed')) { browserClosed = true; break; }

        attempts--;
        console.error(`⚠️ Ошибка загрузки файла ${videoToUpload.file}. Попыток осталось: ${attempts}. Ошибка: ${error.message}`);
        if (attempts > 0 && !browserClosed) {
          await page.goto('https://studio.youtube.com/', { waitUntil: 'domcontentloaded' }).catch(() => {});
          await pauseBetweenUploads();
        }
      }
    }

    if (isBanned || browserClosed) {
      console.log(`🛑 Пакетный цикл экстренно прерван из-за критического статуса сессии.`);
      break;
    }

    if (copyrightStop) {
      console.log('Текущее видео остановлено по результату проверки. Автоматический повтор запрещён; очередь продолжит остальные задания.');
      continue;
    }

    if (!success) {
      console.log(`🔴 Файл ${videoToUpload.file} не удалось обработать; автоматический повтор не выполняется. Защита от сдвигов: прерываем сессию, сохраняя время ${videoTimeSlot} для следующего перезапуска.`);
      break;
    }

    if (!isBanned && !browserClosed && i < currentBatch.length - 1) {
      await pauseBetweenUploads();
    }
  }

  let finalChannelStatus = 'АКТИВЕН';
  if (isBanned) finalChannelStatus = 'BAN_DETECTED';
  if (browserClosed) finalChannelStatus = 'ВЫЛЕТ БРАУЗЕРА';

  let subscribersCount = '0';
  let viewsCount = '0';
  if (copyrightStop) workerLog('Видео остановлено проверкой. Статистику до замены не открываем; закрываем профиль и передаём результат в очередь.');
  if (!isBanned && !browserClosed && !copyrightStop) {
    const stats = await collectChannelStats(page, channelNumber, { delayAlreadyCompleted: lastPublicationReceipt?.statisticsDelayCompleted === true });
    subscribersCount = stats.subscribersCount;
    viewsCount = stats.viewsCount;
    if (stats.finalChannelStatus !== 'АКТИВЕН') finalChannelStatus = stats.finalChannelStatus;
  }

  if(!totalUploadedInSession && !copyrightStop && !isBanned && !browserClosed)finalChannelStatus='ОШИБКА ЗАГРУЗКИ';
  if (copyrightStop) finalChannelStatus = copyrightStop.code === 'COPYRIGHT_CLAIM' ? 'ПРЕТЕНЗИЯ АВТОРСКИХ ПРАВ' : 'РЕЗУЛЬТАТ ПРОВЕРКИ НЕИЗВЕСТЕН';
  const finalHistory = await loadHistory(directProfileId);
  const currentChannelUploads = finalHistory.uploaded.filter((item) => item.channel === channelNumber).length;

  console.log(JSON.stringify({
    DATA_TYPE: 'STATS_UPDATE', channelNum: channelNumber, profileId: directProfileId,
    ...(copyrightStop ? {} : { subs: browserClosed ? 'Ошибка' : (subscribersCount || '0'), views: browserClosed ? 'Ошибка' : (viewsCount || '0') }),
    uploaded: currentChannelUploads, status: finalChannelStatus,
  }));

  if (!browserClosed) {
    await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  await stopDolphin(directProfileId);

  console.log(`🏁 [КАНАЛ №${channelNumber}] Сессия закрыта. Запланировано за этот круг: ${totalUploadedInSession} видео.`);
  workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: загружено ${totalUploadedInSession} видео, канал №${channelNumber}`);
  if (copyrightStop) return copyrightStop;
  return totalUploadedInSession >= currentBatch.length
    ? { ok: true, reason: 'запланировано' }
    : { ok: false, reason: `не загружено (статус: ${finalChannelStatus})` };
}

/** Одиночный режим: 1 видео, публикация сразу */
async function runFarmSingle(slot, profileId, channelNumber, finalVideosDir, strictPair) {
  const CURRENT_SLOT = slot;
  const directProfileId = profileId;
  const history = await loadHistory(directProfileId);
  const availableVideos = history.uploaded.some((item) => item.file === strictPair.file)
    ? []
    : [{ file: strictPair.file, title: strictPair.title, channel: channelNumber }];

  if (availableVideos.length === 0) {
    console.log(`✅ Видео ${strictPair.file} для Канала №${channelNumber} уже было опубликовано ранее!`);
    console.log(JSON.stringify({
      DATA_TYPE: 'STATS_UPDATE', channelNum: channelNumber, profileId: directProfileId,
      subs: 'Готово', views: '100%', uploaded: 1, status: 'АКТИВЕН',
    }));
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: все видео уже в history`);
    return { ok: true, reason: 'уже опубликовано ранее (history)' };
  }

  const currentBatch = availableVideos.slice(0, 1);
  console.log(`🎯 Слот ${CURRENT_SLOT} — одиночный режим: 1 видео, публикация сразу`);
  logStrictPair(strictPair);

  let browser = null;
  let context = null;
  let isBanned = false;
  let browserClosed = false;
  let totalUploadedInSession = 0;
  let copyrightStop = null;
  let lastPublicationReceipt = null;

  console.log(`🔄 Слот ${CURRENT_SLOT} открывает профиль Dolphin: ${directProfileId}...`);
  try {
    ({ browser, context } = await connectDolphin(CURRENT_SLOT, directProfileId, { notBefore: strictPair.dolphinReopenNotBefore }));
  } catch (err) {
    await stopDolphin(directProfileId);
    console.error(`❌ Слот ${CURRENT_SLOT} не смог подключиться к Dolphin:`, err.message);
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: ошибка Dolphin (${err.message})`);
    return { ok: false, reason: `ошибка Dolphin: ${err.message}` };
  }

  const page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(60000);
  const videoToUpload = currentBatch[0];

  console.log(`🎬 Начинаю процесс для: ${videoToUpload.file}`);
  console.log(`📅 Публикация: сразу (без расписания)`);

  let attempts = 1;
  let success = false;
  while (attempts > 0 && !success) {
    try {
      await markItem(baseDir,strictPair.runId,strictPair.absoluteIndex,'running',{upload_attempted:true});
      reportStage('Загрузка');
      lastPublicationReceipt = await uploadVideo(page, videoToUpload, finalVideosDir, null,CONFIG.UPLOAD_TIMEOUTS||{});
      await markItem(baseDir,strictPair.runId,strictPair.absoluteIndex,'done',{reason:'Завершено по успешному нажатию Publish/Schedule (без подтверждения YouTube)',publication_confirmed:false,publication_click_accepted:true,publication_method:'button-click',scheduled_for:null});
      success = true;
      totalUploadedInSession++;
      await saveToHistory(directProfileId, videoToUpload.file, videoToUpload.title, channelNumber, null);
      console.log(`💾 Успешно опубликовано сразу! Файл ${videoToUpload.file}`);
    } catch (error) {
      if (error.retryable === false && ['COPYRIGHT_CLAIM', 'COPYRIGHT_CHECK_UNRESOLVED', 'UPLOAD_INTERFACE_UNRESOLVED', 'UPLOAD_RESULT_UNRESOLVED'].includes(error.code)) {
        copyrightStop = await recordCopyrightStop(strictPair, error);
        break;
      }
      if (error.message === 'BAN_DETECTED') { isBanned = true; break; }
      if (error.message.includes('closed') || error.message.includes('browser has been closed')) { browserClosed = true; break; }
      attempts--;
      console.error(`⚠️ Ошибка загрузки файла ${videoToUpload.file}. Попыток осталось: ${attempts}. Ошибка: ${error.message}`);
    }
  }

  let finalChannelStatus = 'АКТИВЕН';
  if (isBanned) finalChannelStatus = 'BAN_DETECTED';
  if (browserClosed) finalChannelStatus = 'ВЫЛЕТ БРАУЗЕРА';

  let subscribersCount = '0';
  let viewsCount = '0';
  if (copyrightStop) workerLog('Видео остановлено проверкой. Статистику до замены не открываем; закрываем профиль и передаём результат в очередь.');
  if (!isBanned && !browserClosed && !copyrightStop) {
    const stats = await collectChannelStats(page, channelNumber, { delayAlreadyCompleted: lastPublicationReceipt?.statisticsDelayCompleted === true });
    subscribersCount = stats.subscribersCount;
    viewsCount = stats.viewsCount;
    if (stats.finalChannelStatus !== 'АКТИВЕН') finalChannelStatus = stats.finalChannelStatus;
  }

  if(!totalUploadedInSession && !copyrightStop && !isBanned && !browserClosed)finalChannelStatus='ОШИБКА ЗАГРУЗКИ';
  if (copyrightStop) finalChannelStatus = copyrightStop.code === 'COPYRIGHT_CLAIM' ? 'ПРЕТЕНЗИЯ АВТОРСКИХ ПРАВ' : 'РЕЗУЛЬТАТ ПРОВЕРКИ НЕИЗВЕСТЕН';
  const finalHistory = await loadHistory(directProfileId);
  const currentChannelUploads = finalHistory.uploaded.filter((item) => item.channel === channelNumber).length;

  console.log(JSON.stringify({
    DATA_TYPE: 'STATS_UPDATE', channelNum: channelNumber, profileId: directProfileId,
    ...(copyrightStop ? {} : { subs: browserClosed ? 'Ошибка' : (subscribersCount || '0'), views: browserClosed ? 'Ошибка' : (viewsCount || '0') }),
    uploaded: currentChannelUploads, status: finalChannelStatus,
  }));

  if (!browserClosed) {
    await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
  }

  await stopDolphin(directProfileId);

  console.log(`🏁 [КАНАЛ №${channelNumber}] Сессия закрыта. Опубликовано за этот круг: ${totalUploadedInSession} видео.`);
  workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: загружено ${totalUploadedInSession} видео, канал №${channelNumber}`);
  if (copyrightStop) return copyrightStop;
  return success
    ? { ok: true, reason: 'опубликовано' }
    : { ok: false, reason: `не загружено (статус: ${finalChannelStatus})` };
}

export async function runFarm(slot, profileId, runId, absoluteIndex) {
  const CURRENT_SLOT = slot;
  const directProfileId = profileId;
  if(!/^[A-Za-z0-9_-]{1,200}$/.test(String(profileId)))throw new Error('Некорректный идентификатор профиля Dolphin.');
  console.log(`[Farm] Анти-детект: паузы 2–10с→1с, >10с→макс 5с (обновлённый main.mjs)`);
  workerLog(`▶️ Слот ${CURRENT_SLOT} старт, профиль ${directProfileId}, cwd=${baseDir}, режим=${IS_MULTI_MODE ? 'multi' : 'single'}`);

  const finalVideosDir = resolveVideosDir();
  if (!fs.existsSync(finalVideosDir)) {
    console.error(`❌ Папка с video не найдена по пути: ${finalVideosDir}`);
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: нет папки videos (${finalVideosDir})`);
    return;
  }

  const channelData = CONFIG.PROFILE_MAPPING?.[directProfileId];

  if (!channelData || !channelData[0]) {
    console.error(`\n❌ [ОШИБКА] Профиль Dolphin ID: ${directProfileId} не привязан ни к одному каналу в конфиге! Пропускаю этот поток.`);

    console.log(JSON.stringify({
      DATA_TYPE: 'STATS_UPDATE',
      channelNum: '???',
      profileId: directProfileId,
      subs: 'Ошибка',
      views: 'Ошибка',
      uploaded: 0,
      status: 'ОШИБКА КОНФИГУРАЦИИ',
    }));

    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: ошибка конфигурации`);
    return;
  }

  const channelNumber = channelData[0];
  if (!runId || !Number.isInteger(absoluteIndex) || absoluteIndex < 0) {
    console.error('❌ Ошибка: воркер запущен без зарезервированного диапазона. Запускайте публикацию кнопкой START в панели.');
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: нет резервации`);
    return;
  }

  let strictPair;
  try {
    strictPair = await loadReservedPair(runId, absoluteIndex, directProfileId, finalVideosDir);
  } catch (error) {
    console.error(`❌ ${error.message}`);
    workerLog(`🏁 Слот ${CURRENT_SLOT} завершён: ${error.message}`);
    await markItem(baseDir, runId, absoluteIndex, 'failed', { reason: error.message }).catch(() => {});
    return;
  }

  if (strictPair.status === 'blocked' || strictPair.status === 'done' || strictPair.status === 'skipped_claim') {
    workerLog(`Индекс №${absoluteIndex + 1} уже завершён или заблокирован проверкой. Повторная загрузка не выполняется.`);
    return;
  }
  if(strictPair.upload_attempted && ['running','failed'].includes(strictPair.status)){await markItem(baseDir,runId,absoluteIndex,'blocked',{reason:'Прерванная отправка требует проверки в Studio; повтор запрещён.',copyright_check:{code:'UPLOAD_RESULT_UNRESOLVED',state:'unknown'}});return;}
  const inputPath=path.join(finalVideosDir,strictPair.file);
  const inputStat = fs.lstatSync(inputPath);
  if(!inputStat.isFile()||inputStat.isSymbolicLink())throw new Error('Входной файл не является обычным видеофайлом.');
  fs.accessSync(inputPath,fs.constants.R_OK);
  const claimed = await markItem(baseDir, runId, absoluteIndex, 'running', { worker_pid: process.pid, processing_identity: { size: inputStat.size, mtimeMs: inputStat.mtimeMs, ino: inputStat.ino, dev: inputStat.dev } });
  if (!claimed) throw new Error('Не удалось получить задание: оно завершено или заблокировано.');
  setTaskContext({baseDir,task_id:runId+':'+absoluteIndex,run_id:runId,index:absoluteIndex,file:strictPair.file,channelNum:channelNumber});
  reportStage('Подключение профиля');
  console.log(`\n📺 ================= ОБРАБОТКА КАНАЛА №${channelNumber} =================`);

  let outcome;
  try {
    outcome = IS_MULTI_MODE
      ? await runFarmMulti(CURRENT_SLOT, directProfileId, channelNumber, finalVideosDir, strictPair)
      : await runFarmSingle(CURRENT_SLOT, directProfileId, channelNumber, finalVideosDir, strictPair);
  } catch (error) {
    await stopDolphin(directProfileId);
    reportStage('Ошибка',error.message);
    outcome = { ok: false, reason: error.message };
    await markItem(baseDir, runId, absoluteIndex, 'failed', { reason: outcome.reason }).catch(() => {});
    throw error;
  }
  outcome = outcome || { ok: false, reason: 'неизвестный результат' };
  await markItem(baseDir, runId, absoluteIndex, outcome.status || (outcome.ok ? 'done' : 'failed'), { reason: outcome.reason });
  reportStage(outcome.ok?'Завершено':'Ошибка',outcome.reason);
  if (outcome.status === 'blocked') {
    const replacement = await reserveClaimReplacement(baseDir, runId, absoluteIndex, directProfileId);
    if (replacement.allocated) {
      workerLog(`Канал №${channelNumber}: подтверждён Claim. Следующее свободное видео №${replacement.item.source_index + 1}: ${replacement.item.file}.`);
      return runFarm(CURRENT_SLOT, directProfileId, runId, absoluteIndex);
    }
    if (replacement.skipped) workerLog(replacement.reason);
  }
  reportStage(outcome.ok?'Завершено':'Ошибка',outcome.reason);
  console.log(`${outcome.ok ? '✅' : '❌'} Индекс №${absoluteIndex + 1}: ${outcome.ok ? 'обработан' : 'НЕ обработан'} (${outcome.reason})`);
}

/** Запуск worker-процесса (для UI-панели вместо upload-farm.mjs) */
export function spawnFarmWorker(slot, profileId, runId, absoluteIndex) {
  const mainScript = path.join(SCRIPT_DIR, 'main.mjs');
  const env = { ...process.env };
  if (process.versions?.electron) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  const child = spawn(process.execPath, [mainScript, String(slot), profileId, String(runId ?? ''), String(absoluteIndex ?? '')], {
    cwd: baseDir,
    stdio: 'inherit',
    shell: false,
    env: { ...env, FARM_SCRIPT_DIR: SCRIPT_DIR },
  });
  child.on('error', (err) => {
    workerLogError(`❌ Spawn слота ${slot} не удался: ${err.message}`);
  });
  child.on('exit', (code, signal) => {
    workerLog(`💤 Spawn слота ${slot} завершился (code=${code}, signal=${signal || 'none'})`);
  });
  return child;
}

export { baseDir, CONFIG, normalizeConfig, loadHistory, saveToHistory, connectDolphin, stopDolphin };

// Worker-режим: node main.mjs <slot> <profileId>
if (process.argv[2] && process.argv[3]) {
  const slot = parseInt(process.argv[2], 10);
  const profileId = process.argv[3];
  const runId = process.argv[4] || null;
  const absoluteIndex = process.argv[5] !== undefined && process.argv[5] !== '' ? Number(process.argv[5]) : null;
  workerLog(`🚀 Worker старт слота ${slot}, профиль ${profileId}, запуск ${runId ?? '—'}, индекс ${absoluteIndex === null ? '—' : absoluteIndex + 1}`);
  runFarm(slot, profileId, runId, absoluteIndex)
    .then(() => workerLog(`💤 Worker слот ${slot} завершён OK`))
    .catch((err) => {
      workerLogError(`❌ Worker слот ${slot} упал: ${err.message}`);
      if (err.stack) workerLogError(err.stack);
      process.exit(1);
    });
}
