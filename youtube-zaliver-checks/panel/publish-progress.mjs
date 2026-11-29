// PUBLISH_PROGRESS_V1
// Постоянное состояние прогресса публикации: offset в списках видео/названий,
// резервирование диапазона под запуск, журнал запусков.
//
// Формула: N = количество каналов, start = saved_offset, end = start + N,
// используются videos[start:end] и titles[start:end]; после успешного
// завершения всего запуска saved_offset = end. При replacement_limit=1 общий
// резерв начинается за основным диапазоном; end включает выделенные замены.
// Один канал = основное видео и не более одной замены только после Claim.
//
// Файлы (в папке запуска программы):
//   publish-progress.json      — текущее состояние (offset + активная резервация)
//   publish-progress.json.bak  — предыдущая версия состояния (страховка)
//   publish-progress.log       — человекочитаемый журнал запусков
//   publish-progress-runs.jsonl — тот же журнал в машинном формате (1 строка = 1 событие)
//   publish-progress.lock      — эксклюзивная блокировка на время чтения/записи

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export const PUBLISH_PROGRESS_VERSION = 1;
const STATE_FILE = 'publish-progress.json';
const LOCK_FILE = 'publish-progress.lock';
const LOG_FILE = 'publish-progress.log';
const RUNS_FILE = 'publish-progress-runs.jsonl';
const LOCK_STALE_MS = 60 * 1000;
const LOCK_RETRY_MS = 100;
const LOCK_MAX_WAIT_MS = 60 * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function filePaths(baseDir) {
  return {
    state: path.join(baseDir, STATE_FILE),
    backup: path.join(baseDir, `${STATE_FILE}.bak`),
    lock: path.join(baseDir, LOCK_FILE),
    log: path.join(baseDir, LOG_FILE),
    runs: path.join(baseDir, RUNS_FILE),
  };
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

// ---------------------------------------------------------------------------
// Блокировка (межпроцессная, через эксклюзивное создание файла)
// ---------------------------------------------------------------------------
async function acquireLock(lockPath) {
  const started = Date.now();
  while (Date.now() - started < LOCK_MAX_WAIT_MS) {
    try {
      fs.writeFileSync(lockPath, `${process.pid}\n${Date.now()}`, { flag: 'wx' });
      return;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      try {
        const raw = fs.readFileSync(lockPath, 'utf-8');
        const ownerPid = parseInt(raw.split('\n')[0], 10);
        const age = Date.now() - fs.statSync(lockPath).mtimeMs;
        if (!isProcessAlive(ownerPid)) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch { /* lock исчез — пробуем снова */ }
      await sleep(LOCK_RETRY_MS);
    }
  }
  throw new Error(`Ошибка: не удалось получить блокировку файла прогресса (${lockPath}). Публикация остановлена.`);
}

function releaseLock(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf-8');
    if (parseInt(raw.split('\n')[0], 10) === process.pid) fs.unlinkSync(lockPath);
  } catch { /* уже снят */ }
}

async function withProgressLock(baseDir, fn) {
  const { lock } = filePaths(baseDir);
  await acquireLock(lock);
  try {
    return await fn();
  } finally {
    releaseLock(lock);
  }
}

// ---------------------------------------------------------------------------
// Чтение/запись состояния
// ---------------------------------------------------------------------------
function emptyState() {
  return {
    schema: PUBLISH_PROGRESS_VERSION,
    video_offset: 0,
    title_offset: 0,
    consumed: { videos_sha256: null, titles_sha256: null, last_video: null, last_title: null },
    active_run: null,
    completed_runs: 0,
    updated_at: new Date().toISOString(),
  };
}

function readJsonStrict(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, ''));
}

function validateState(state, source) {
  const ok = state && typeof state === 'object'
    && Number.isInteger(state.video_offset) && state.video_offset >= 0
    && Number.isInteger(state.title_offset) && state.title_offset >= 0;
  if (!ok) throw new Error(`некорректная структура (${source})`);
  state.consumed = state.consumed || {};
  if (state.active_run === undefined) state.active_run = null;
  return state;
}

function loadStateUnsafe(baseDir) {
  const p = filePaths(baseDir);
  if (!fs.existsSync(p.state)) {
    if (fs.existsSync(p.backup)) {
      // Основной файл пропал, но резервная копия есть — НЕ начинаем с нуля.
      throw new Error('Основной файл прогресса отсутствует, но есть резервная копия. Автоматический откат запрещён: возможен повтор публикации. Требуется ручная проверка.');
    }
    return emptyState();
  }
  try {
    return validateState(readJsonStrict(p.state), p.state);
  } catch (err) {
    // Никогда молча не сбрасываем offset в 0 — это привело бы к повторному использованию видео.
    throw new Error(
      `Ошибка: файл прогресса повреждён (${p.state}): ${err.message}. `
      + `Восстановите его из ${p.backup} или исправьте вручную. Публикация остановлена.`,
    );
  }
}

function saveStateUnsafe(baseDir, state) {
  const p = filePaths(baseDir);
  state.updated_at = new Date().toISOString();
  const json = JSON.stringify(state, null, 2);
  const tmp = `${p.state}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, json, null, 'utf-8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (fs.existsSync(p.state)) {
    try { fs.copyFileSync(p.state, p.backup); } catch { /* ignore */ }
  }
  fs.renameSync(tmp, p.state);
}

export async function readProgress(baseDir) {
  return withProgressLock(baseDir, () => loadStateUnsafe(baseDir));
}

export function assertNoPendingCycleCleanup(baseDir) {
  if (fs.existsSync(path.join(baseDir, '.cycle-cleanup.pending.json'))) {
    throw new Error('Есть незавершённая очистка процесса. Нажмите «Очистить процесс» для восстановления; START временно запрещён.');
  }
}

export async function withIdlePublicationProgress(baseDir, operation) {
  return withProgressLock(baseDir, async () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    if (run && ((run.status === 'running' && isProcessAlive(run.owner_pid))
      || (run.items || []).some((item) => isProcessAlive(item.worker_pid)))) {
      throw new Error('Очистка запрещена: очередь или её процессы ещё работают. Сначала STOP и дождитесь завершения.');
    }
    for (const name of fs.readdirSync(baseDir).filter((name) => /^history_profile_.+\.lock$/.test(name) || name === 'channel-state.lock')) {
      const file = path.join(baseDir, name);
      if (!fs.lstatSync(file).isFile()) throw new Error('Очистка запрещена: некорректный файл блокировки.');
      if (isProcessAlive(Number.parseInt(fs.readFileSync(file, 'utf8').split('\n')[0], 10))) {
        throw new Error(`Очистка запрещена: используется ${name}.`);
      }
    }
    return operation(state, (next) => saveStateUnsafe(baseDir, next));
  });
}

// ---------------------------------------------------------------------------
// Журнал
// ---------------------------------------------------------------------------
function rangeLabel(start, end) {
  return end > start ? `№${start + 1}–${end}` : '—';
}

function appendRunLog(baseDir, event, run, extra = {}) {
  const p = filePaths(baseDir);
  const now = new Date();
  const record = {
    time: now.toISOString(),
    event,
    run_id: run?.run_id ?? null,
    channels: run?.channels_count ?? null,
    video_range: run ? { from: run.start + 1, to: run.end } : null,
    title_range: run ? { from: run.start + 1, to: run.end } : null,
    old_offset: extra.old_offset ?? run?.start ?? null,
    new_offset: extra.new_offset ?? null,
    ...extra,
  };
  const lines = [
    `===== ${now.toLocaleString('ru-RU')} (${record.time}) — ${event} =====`,
    run ? `Запуск: ${run.run_id}` : null,
    run ? `Количество каналов: ${run.channels_count}` : null,
    run ? `Видео: ${rangeLabel(run.start, run.end)} (${run.items[0]?.file ?? '—'} … ${run.items[run.items.length - 1]?.file ?? '—'})` : null,
    run ? `Названия: строки ${rangeLabel(run.start, run.end)}` : null,
    `Старый offset: video_offset=${record.old_offset ?? '—'}, title_offset=${record.old_offset ?? '—'}`,
    `Новый offset: ${record.new_offset === null ? 'не изменён' : `video_offset=${record.new_offset}, title_offset=${record.new_offset}`}`,
    extra.message ? `Комментарий: ${extra.message}` : null,
    '',
  ].filter((l) => l !== null);
  try {
    fs.appendFileSync(p.log, `${lines.join('\n')}\n`, 'utf-8');
    fs.appendFileSync(p.runs, `${JSON.stringify(record)}\n`, 'utf-8');
  } catch { /* журнал не должен ронять публикацию */ }
}

// ---------------------------------------------------------------------------
// Защита от изменения уже использованной части списков
// ---------------------------------------------------------------------------
function sha256(list) {
  return crypto.createHash('sha256').update(JSON.stringify(list), 'utf-8').digest('hex');
}

function verifyConsumedPrefix(state, videos, titles) {
  const offset = state.video_offset;
  if (offset === 0 || !state.consumed?.videos_sha256) return;
  if (videos.length < offset || sha256(videos.slice(0, offset)) !== state.consumed.videos_sha256) {
    throw new Error(
      `Ошибка: список видео до сохранённой позиции изменился (video_offset=${offset}, `
      + `последнее использованное видео: ${state.consumed.last_video ?? '—'}). `
      + 'Уже использованные видео были удалены, переименованы или добавлены перед ними — '
      + 'продолжение привело бы к смещению. Верните файлы на место. Публикация остановлена.',
    );
  }
  if (titles.length < state.title_offset || sha256(titles.slice(0, state.title_offset)) !== state.consumed.titles_sha256) {
    throw new Error(
      `Ошибка: строки названий до сохранённой позиции изменились (title_offset=${state.title_offset}). `
      + 'Уже использованные строки nazvaniya.txt были удалены или изменены — '
      + 'продолжение привело бы к смещению. Верните файл в прежний вид. Публикация остановлена.',
    );
  }
}

// ---------------------------------------------------------------------------
// Резервирование диапазона под запуск
// ---------------------------------------------------------------------------
/**
 * @param {object} p
 * @param {Array<{profileId:string, channelNum:any}>} p.channels упорядоченные каналы
 * @param {string[]} p.videos упорядоченный список видео
 * @param {string[]} p.titles строки nazvaniya.txt без изменений
 * @returns {{run:object, resumed:boolean, jobs:object[]}}
 */
export async function reserveRun(baseDir, { channels, videos, titles, replacementLimit = 0, sourceContext = null }) {
  return withProgressLock(baseDir, () => {
    assertNoPendingCycleCleanup(baseDir);
    const state = loadStateUnsafe(baseDir);
    const active = state.active_run;

    if (active) {
      const ownerAlive = active.status === 'running'
        && active.owner_pid !== process.pid
        && isProcessAlive(active.owner_pid);
      if (ownerAlive) {
        throw new Error(
          `Ошибка: другой запуск уже выполняется (${active.run_id}, видео/названия `
          + `${rangeLabel(active.start, active.end)}, процесс ${active.owner_pid}). `
          + 'Повторный запуск запрещён, чтобы один диапазон не был выдан дважды.',
        );
      }
      if (active.status === 'running' && active.owner_pid === process.pid && active.in_progress_here) {
        throw new Error(`Ошибка: запуск ${active.run_id} уже выполняется в этом окне программы.`);
      }

      const busyWorkers = active.items.filter((it) => it.status === 'running' && isProcessAlive(it.worker_pid));
      if (busyWorkers.length) {
        throw new Error(
          `Ошибка: процессы прошлого запуска ${active.run_id} ещё работают `
          + `(${busyWorkers.map((it) => `канал ${it.channelNum}, PID ${it.worker_pid}`).join('; ')}). Дождитесь их завершения.`,
        );
      }

      // Незавершённый (ошибка/остановка/вылет) запуск: offset НЕ сдвинут,
      // продолжаем ТОТ ЖЕ зарезервированный диапазон с теми же связками канал→видео→название.
      if (active.source_snapshot && sourceContext && (path.resolve(active.source_snapshot.videosDir)!==path.resolve(sourceContext.videosDir) || active.source_snapshot.mode!==sourceContext.mode || JSON.stringify(active.source_snapshot.titlesSource)!==JSON.stringify(sourceContext.titlesSource)))throw new Error('Источник видео/режим/названия изменён. Верните источник текущего цикла.');
      for(const item of active.items)if(['running','failed'].includes(item.status) && item.upload_attempted){item.status='blocked';item.reason='Процесс прерван после начала отправки. Результат нужно проверить в Studio, автоматический повтор запрещён.';item.copyright_check={code:'UPLOAD_RESULT_UNRESOLVED',state:'unknown'};}
      const knownProfiles = new Set(channels.map((c) => c.profileId));
      if (active.consumed_after && (sha256(videos.slice(0, active.end)) !== active.consumed_after.videos_sha256
          || sha256(titles.slice(0, active.end)) !== active.consumed_after.titles_sha256)) {
        throw new Error('Список видео или названий изменился в зарезервированном диапазоне. Продолжение остановлено.');
      }
      // Проверяем также заменённые пары: index — ключ канала, source_index — файл в списке.
      for (const item of active.items) {
        const sourceIndex = item.source_index ?? item.index;
        if (videos[sourceIndex] !== item.file || titles[sourceIndex] !== item.title) {
          throw new Error(`Список видео или названий изменился для канала №${item.channelNum}. Продолжение остановлено.`);
        }
      }
      if ((replacementLimit === 1 && !active.replacement_limit)
          || (replacementLimit === 'until_exhausted' && active.replacement_limit !== 'until_exhausted')) {
        active.replacement_limit = replacementLimit;
        active.replacement_inventory = { videos: [...videos], titles: [...titles] };
        active.next_spare_index = active.end;
      }
      if (active.replacement_limit === 1 || active.replacement_limit === 'until_exhausted') {
        for (const item of active.items) {
          if (item.status === 'blocked' && item.copyright_check?.code === 'COPYRIGHT_CLAIM') {
            allocateClaimReplacementUnsafe(baseDir, state, active, item);
          }
        }
      }
      // blocked требует явного решения через progress-tool: не загружаем повторно.
      const pending = active.items.filter((item) => item.status !== 'done' && item.status !== 'blocked' && item.status !== 'skipped_claim');
      const missing = pending.filter((item) => !knownProfiles.has(item.profileId));
      if (missing.length) {
        throw new Error(
          `Ошибка: незавершённый запуск ${active.run_id} (видео/названия ${rangeLabel(active.start, active.end)}) `
          + `содержит каналы, которых больше нет в таблице: ${missing.map((m) => `№${m.channelNum} (${m.profileId})`).join(', ')}. `
          + 'Верните каналы или завершите резервацию через ПРОГРЕСС.bat. Публикация остановлена.',
        );
      }
      if (!active.source_snapshot && sourceContext) active.source_snapshot = { ...sourceContext, videos: [...videos], titles: [...titles] };
      active.status = 'running';
      active.owner_pid = process.pid;
      active.in_progress_here = true;
      active.resumed_at = new Date().toISOString();
      active.attempts = (active.attempts || 1) + 1;
      saveStateUnsafe(baseDir, state);
      appendRunLog(baseDir, 'ПРОДОЛЖЕНИЕ НЕЗАВЕРШЁННОГО ЗАПУСКА', active, {
        old_offset: state.video_offset,
        new_offset: null,
        message: `осталось обработать ${pending.length} из ${active.items.length}; заблокировано проверкой: ${active.items.filter((it) => it.status === 'blocked').length}. offset будет обновлён только после успешной обработки всего диапазона`,
      });
      return { run: active, resumed: true, jobs: pending };
    }

    if (state.video_offset !== state.title_offset) {
      throw new Error(
        `Ошибка: video_offset (${state.video_offset}) и title_offset (${state.title_offset}) различаются. `
        + 'Публикация остановлена, чтобы не сместить названия.',
      );
    }
    verifyConsumedPrefix(state, videos, titles);

    const n = channels.length;
    const start = state.video_offset;
    const end = start + n;
    const videosLeft = Math.max(0, videos.length - start);
    const titlesLeft = Math.max(0, titles.length - start);

    if (n === 0) throw new Error('Ошибка: нет каналов в таблице. Публикация остановлена.');
    if (videosLeft < n || titlesLeft < n) {
      throw new Error(
        `Ошибка: недостаточно данных для запуска. Требуется каналов: ${n}. `
        + `Доступно видео: ${videosLeft} (всего в папке ${videos.length}). `
        + `Доступно названий: ${titlesLeft} (всего строк ${titles.length}). `
        + `Продолжение с индекса №${start + 1} (offset=${start}). Публикация остановлена.`,
      );
    }

    const blank = titles.slice(start, end).findIndex((t) => t.trim() === '');
    if (blank >= 0) {
      throw new Error(`Ошибка: строка названия №${start + blank + 1} пуста. Публикация остановлена.`);
    }

    const runId = `run-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    const run = {
      run_id: runId,
      status: 'running',
      owner_pid: process.pid,
      in_progress_here: true,
      created_at: new Date().toISOString(),
      attempts: 1,
      channels_count: n,
      attempt_tracking: true,
      source_snapshot: sourceContext ? { ...sourceContext, videos: [...videos], titles: [...titles] } : null,
      replacement_limit: replacementLimit === 'until_exhausted' ? 'until_exhausted' : replacementLimit === 1 ? 1 : 0,
      replacement_inventory: (replacementLimit === 1 || replacementLimit === 'until_exhausted') ? { videos: [...videos], titles: [...titles] } : null,
      next_spare_index: end,
      start,
      end,
      items: channels.map((channel, i) => ({
        index: start + i, // абсолютный индекс: videos[index] и titles[index]
        position: i, // позиция канала в запуске
        profileId: channel.profileId,
        channelNum: channel.channelNum,
        file: videos[start + i],
        title: titles[start + i],
        status: 'pending',
      })),
      consumed_after: {
        videos_sha256: sha256(videos.slice(0, end)),
        titles_sha256: sha256(titles.slice(0, end)),
        last_video: videos[end - 1],
        last_title: titles[end - 1],
      },
    };
    state.active_run = run; // резервация записывается ДО начала обработки
    saveStateUnsafe(baseDir, state);
    appendRunLog(baseDir, 'ДИАПАЗОН ЗАРЕЗЕРВИРОВАН', run, { old_offset: start, new_offset: null });
    return { run, resumed: false, jobs: run.items };
  });
}

// ---------------------------------------------------------------------------
// Работа воркера с элементом резервации
// ---------------------------------------------------------------------------
export async function getReservedItem(baseDir, runId, index, profileId) {
  return withProgressLock(baseDir, () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    if (!run || run.run_id !== runId) {
      throw new Error(`Ошибка: запуск ${runId} не найден в файле прогресса (нет активной резервации). Публикация остановлена.`);
    }
    const item = run.items.find((it) => it.index === index);
    if (!item) throw new Error(`Ошибка: индекс №${index + 1} не входит в диапазон запуска ${runId}.`);
    if (item.profileId !== profileId) {
      throw new Error(
        `Ошибка: индекс №${index + 1} зарезервирован за профилем ${item.profileId}, а не ${profileId}. Публикация остановлена.`,
      );
    }
    return { ...item, total: run.items.length, runStart: run.start, runEnd: run.end };
  });
}

export async function markItem(baseDir, runId, index, status, details = {}) {
  return withProgressLock(baseDir, () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    if (!run || run.run_id !== runId) return false;
    const item = run.items.find((it) => it.index === index);
    if (!item) return false;
    if (status==='running' && details.worker_pid && item.status==='running' && item.worker_pid && item.worker_pid!==details.worker_pid && isProcessAlive(item.worker_pid))return false;
    if (item.status === 'done' && status !== 'done') return false; // успех не откатываем
    if (item.status === 'blocked' || item.status === 'skipped_claim') return false; // проверка запретила автоматический повтор
    item.status = status;
    item.updated_at = new Date().toISOString();
    if (status === 'running') item.processing_started_at = item.processing_started_at || item.updated_at;
    if(details.publication_click_accepted!==undefined)item.publication_click_accepted=details.publication_click_accepted;
    if(details.publication_method!==undefined)item.publication_method=details.publication_method;
    if(details.publication_confirmed!==undefined)item.publication_confirmed=details.publication_confirmed;
    if(details.scheduled_for!==undefined)item.scheduled_for=details.scheduled_for;
    if (details.upload_attempted !== undefined)item.upload_attempted=details.upload_attempted;
    if (details.processing_identity !== undefined) item.processing_identity = details.processing_identity;
    if (details.reason !== undefined) item.reason = details.reason;
    if (details.worker_pid !== undefined) item.worker_pid = details.worker_pid;
    if (details.copyright_check !== undefined) item.copyright_check = details.copyright_check;
    if (status === 'done') item.done_at = item.updated_at;
    saveStateUnsafe(baseDir, state);
    if (status === 'blocked') {
      appendRunLog(baseDir, 'ВИДЕО ОСТАНОВЛЕНО ПРОВЕРКОЙ АВТОРСКИХ ПРАВ', run, {
        index: item.index, copyright_check: item.copyright_check,
        message: `№${item.index + 1}: ${item.reason}. Автоматическая повторная загрузка запрещена.`,
      });
    }
    return true;
  });
}

// Только эта операция может перевести подтверждённый Claim в НОВОЕ задание.
// Файл с Claim не повторяется. Выделение общей запасной пары атомарно под lock.
function allocateClaimReplacementUnsafe(baseDir, state, run, item) {
  const unlimited = run.replacement_limit === 'until_exhausted';
  if ((!unlimited && run.replacement_limit !== 1) || item.status !== 'blocked'
      || item.copyright_check?.code !== 'COPYRIGHT_CLAIM') return { allocated: false };
  const inventory = run.replacement_inventory;
  const sourceIndex = run.next_spare_index ?? run.end;
  if (!Number.isInteger(sourceIndex) || sourceIndex < run.end) throw new Error('Повреждён индекс резерва: повторная выдача видео запрещена.');
  const canReplace = (unlimited || (!item.replacement_used && !run.items.some(other=>other!==item && other.profileId===item.profileId && other.replacement_used))) && inventory
    && sourceIndex < inventory.videos.length && sourceIndex < inventory.titles.length
    && String(inventory.titles[sourceIndex]).trim() !== '';
  if (canReplace && inventory.videos.slice(0, sourceIndex).includes(inventory.videos[sourceIndex])) {
    throw new Error('В списке резерва повторяется файл. Повторная загрузка запрещена; проверьте список видео.');
  }
  item.claim_attempts = [...(item.claim_attempts || []), {
    source_index: item.source_index ?? item.index, file: item.file, title: item.title,
    check: item.copyright_check, reason: item.reason, time: new Date().toISOString(),
    processing_identity: item.processing_identity, processing_started_at: item.processing_started_at,
  }];
  if (!canReplace) {
    item.status = 'skipped_claim';
    item.reason = !unlimited && item.replacement_used
      ? 'Замена тоже получила претензию. Лимит — одна замена; канал пропущен.'
      : unlimited ? 'Свободные видео или названия закончились. Канал пропущен после подтверждённой претензии.'
      : 'Нет запасной пары видео/название. Канал пропущен после подтверждённой претензии.';
    appendRunLog(baseDir, 'КАНАЛ ПРОПУЩЕН ПОСЛЕ CLAIM', run, { index: item.index, message: item.reason });
    return { allocated: false, skipped: true, reason: item.reason };
  }
  // Сохраняем крайний срок атомарно вместе с запасным файлом: STOP/START не обходит паузу.
  item.dolphin_reopen_not_before = Date.now() + 90000;
  item.replacement_used = true;
  item.replacement_count = (item.replacement_count || 0) + 1;
  item.source_index = sourceIndex;
  item.file = inventory.videos[sourceIndex];
  item.title = inventory.titles[sourceIndex];
  item.status = 'pending';
  item.reason = unlimited ? 'Выделено следующее свободное видео после подтверждённого Claim.' : 'Выделена единственная замена после подтверждённого Claim.';
  delete item.copyright_check;
  delete item.worker_pid;
  delete item.processing_started_at;
  delete item.processing_identity;
  delete item.upload_attempted;
  run.next_spare_index = sourceIndex + 1;
  run.end = sourceIndex + 1;
  run.consumed_after = {
    videos_sha256: sha256(inventory.videos.slice(0, run.end)),
    titles_sha256: sha256(inventory.titles.slice(0, run.end)),
    last_video: inventory.videos[run.end - 1], last_title: inventory.titles[run.end - 1],
  };
  appendRunLog(baseDir, unlimited ? 'СЛЕДУЮЩЕЕ ВИДЕО ПОСЛЕ CLAIM' : 'ЕДИНСТВЕННАЯ ЗАМЕНА ПОСЛЕ CLAIM', run, {
    index: item.index, source_index: sourceIndex, file: item.file, title: item.title,
    message: `Канал №${item.channelNum}: запасное видео №${sourceIndex + 1} (${item.file}).`,
  });
  return { allocated: true, item: { ...item } };
}

export async function reserveClaimReplacement(baseDir, runId, index, profileId) {
  return withProgressLock(baseDir, () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    const item = run?.run_id === runId ? run.items.find((it) => it.index === index) : null;
    if (!item || item.profileId !== profileId) throw new Error('Задание для замены не найдено. Загрузка остановлена.');
    const result = allocateClaimReplacementUnsafe(baseDir, state, run, item);
    if (result.allocated || result.skipped) saveStateUnsafe(baseDir, state);
    return result;
  });
}

/** Явный сброс только созданной программой истории/прогресса, НЕ cookies Dolphin. */
export async function resetPublicationData(baseDir) {
  return withProgressLock(baseDir, () => {
    assertNoPendingCycleCleanup(baseDir);
    // Не требуем валидный JSON: пользователь может сбросить повреждённый прогресс.
    let state;
    try { state = loadStateUnsafe(baseDir); } catch { state = null; }
    const run = state?.active_run;
    if (run && ((run.status === 'running' && isProcessAlive(run.owner_pid))
        || run.items.some((it) => isProcessAlive(it.worker_pid)))) {
      throw new Error('Сброс запрещён: очередь или её процессы ещё работают. Сначала остановите очередь и дождитесь завершения.');
    }
    const names = fs.readdirSync(baseDir);
    const auxiliaryLocks = names.filter((name) => /^history_profile_.+\.lock$/.test(name) || name === 'channel-state.lock');
    for (const name of auxiliaryLocks) {
      const lockPath = path.join(baseDir, name);
      if (fs.lstatSync(lockPath).isSymbolicLink()) throw new Error('Сброс остановлен: файл блокировки является ссылкой.');
      const pid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').split('\n')[0], 10);
      if (isProcessAlive(pid)) throw new Error(`Сброс запрещён: используется ${name}. Дождитесь завершения процессов.`);
    }
    const fixed = new Set(['publish-progress.json', 'publish-progress.json.bak',
      'publish-progress.log', 'publish-progress-runs.jsonl', 'channel-state.json', 'channel-state.json.bak']);
    const selected = names.filter((name) => fixed.has(name)
      || /^history_profile_.+\.json(?:\.bak)?$/.test(name) || auxiliaryLocks.includes(name));
    for (const name of selected) {
      if (!fs.lstatSync(path.join(baseDir, name)).isFile()) throw new Error(`Сброс остановлен: ${name} не обычный файл.`);
    }
    // На ошибке перемещения откатываем всё: backup не должен воскресить старый offset.
    const quarantine = fs.mkdtempSync(path.join(baseDir, '.reset-publication-'));
    const moved = [];
    try {
      for (const name of selected) {
        fs.renameSync(path.join(baseDir, name), path.join(quarantine, name));
        moved.push(name);
      }
    } catch (error) {
      for (const name of moved.reverse()) fs.renameSync(path.join(quarantine, name), path.join(baseDir, name));
      fs.rmdirSync(quarantine);
      throw error;
    }
    fs.rmSync(quarantine, { recursive: true, force: true });
    return { removed: selected, message: 'История всех профилей и прогресс очищены. Настройки, профили и cookies браузера сохранены. Следующий START начнёт с первого видео.' };
  });
}

// ---------------------------------------------------------------------------
// Завершение: все задания done либо явно skipped_claim; неизвестный статус не успех
// ---------------------------------------------------------------------------
export async function finalizeRun(baseDir, runId, { stopped = false } = {}) {
  return withProgressLock(baseDir, () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    if (!run || run.run_id !== runId) return { committed: false, missing: true };

    const notDone = run.items.filter((it) => it.status !== 'done' && it.status !== 'skipped_claim');
    const oldOffset = state.video_offset;

    if (!notDone.length && !stopped) {
      state.video_offset = run.end;
      state.title_offset = run.end;
      state.consumed = run.consumed_after;
      state.completed_runs = (state.completed_runs || 0) + 1;
      state.last_run = {
        run_id: run.run_id,
        finished_at: new Date().toISOString(),
        channels_count: run.channels_count,
        start: run.start,
        end: run.end,
        skipped_claims: run.items.filter((it) => it.status === 'skipped_claim').length,
        items: run.items,
        source_snapshot: run.source_snapshot,
        attempt_tracking: run.attempt_tracking,
        replacement_inventory: run.replacement_inventory,
        replacement_limit: run.replacement_limit,
        next_spare_index: run.next_spare_index,
        consumed_after: run.consumed_after,
      };
      state.active_run = null;
      saveStateUnsafe(baseDir, state);
      appendRunLog(baseDir, 'ЗАПУСК УСПЕШНО ЗАВЕРШЁН', run, { old_offset: oldOffset, new_offset: run.end });
      return { committed: true, oldOffset, newOffset: run.end, run };
    }

    run.status = stopped ? 'stopped' : 'incomplete';
    run.in_progress_here = false;
    run.finished_at = new Date().toISOString();
    saveStateUnsafe(baseDir, state);
    const failedList = notDone
      .map((it) => `№${it.index + 1} (канал ${it.channelNum}, ${it.file}${it.reason ? `: ${it.reason}` : ''})`)
      .join('; ');
    appendRunLog(baseDir, stopped ? 'ЗАПУСК ОСТАНОВЛЕН' : 'ЗАПУСК ЗАВЕРШЁН С ОШИБКАМИ', run, {
      old_offset: oldOffset,
      new_offset: null,
      not_done: notDone.map((it) => it.index + 1),
      message: `не обработано ${notDone.length} из ${run.items.length}: ${failedList}. `
        + 'Следующий запуск продолжит этот же диапазон с теми же связками. '
        + 'Элементы blocked повторно не загружаются: проверьте их в Studio; для закрытия диапазона используйте явный skip через progress-tool.mjs.',
    });
    return { committed: false, oldOffset, notDone, run };
  });
}

// ---------------------------------------------------------------------------
// Ручное управление (ПРОГРЕСС.bat): явное решение пользователя
// ---------------------------------------------------------------------------
export async function resolveUnfinishedRun(baseDir, action) {
  return withProgressLock(baseDir, () => {
    const state = loadStateUnsafe(baseDir);
    const run = state.active_run;
    if (!run) return { changed: false, message: 'Незавершённых запусков нет.' };
    if (run.status === 'running' && run.owner_pid !== process.pid && isProcessAlive(run.owner_pid)) {
      throw new Error(`Запуск ${run.run_id} сейчас выполняется (процесс ${run.owner_pid}). Сначала остановите его.`);
    }
    const oldOffset = state.video_offset;
    if (action === 'skip') {
      state.last_run = { ...run, finished_at: new Date().toISOString() };
      // Диапазон считается израсходованным: видео/названия из него больше не выдаются.
      const skipped = run.items.filter((it) => it.status !== 'done').map((it) => it.index + 1);
      state.video_offset = run.end;
      state.title_offset = run.end;
      state.consumed = run.consumed_after;
      state.active_run = null;
      saveStateUnsafe(baseDir, state);
      appendRunLog(baseDir, 'НЕЗАВЕРШЁННЫЙ ДИАПАЗОН ЗАКРЫТ ВРУЧНУЮ (пропуск)', run, {
        old_offset: oldOffset, new_offset: run.end, skipped,
        message: `необработанные индексы пропущены по решению пользователя: ${skipped.join(', ') || '—'}`,
      });
      return { changed: true, message: `offset: ${oldOffset} → ${run.end}. Пропущены: ${skipped.join(', ') || '—'}` };
    }
    if (action === 'cancel') {
      const done = run.items.filter((it) => it.status === 'done' || it.replacement_used || it.status === 'skipped_claim' || it.copyright_check);
      if (done.length) {
        throw new Error(
          `Отмена невозможна: ${done.length} элемент(ов) диапазона уже опубликованы, отклонены или получили замену (${done.map((d) => `№${d.index + 1}`).join(', ')}). `
          + 'Используйте пропуск (skip) либо продолжите запуск.',
        );
      }
      state.active_run = null;
      saveStateUnsafe(baseDir, state);
      appendRunLog(baseDir, 'РЕЗЕРВАЦИЯ ОТМЕНЕНА ВРУЧНУЮ', run, {
        old_offset: oldOffset, new_offset: null, message: 'ни один элемент не был опубликован, offset не изменён',
      });
      return { changed: true, message: `Резервация снята, offset остаётся ${oldOffset}.` };
    }
    throw new Error(`Неизвестное действие: ${action}`);
  });
}
