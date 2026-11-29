import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { applyFarmModePreset } from './mode-presets.mjs';
import {
  applyModeSettingsToConfig,
  getModeSettings,
  migrateModeSettings,
  normalizeMode,
  saveModeSnapshot,
} from './mode-settings.mjs';
import { appendSafeLog,redactLog,setLogSecrets } from './task-telemetry.mjs';
import { finalizeRun, reserveRun, getReservedItem, markItem } from './publish-progress.mjs';
import { loadOrderedTitles } from './titles-source.mjs';

const PANEL_DIR = path.dirname(fileURLToPath(import.meta.url));
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.wmv']);

function naturalCompare(a, b) {
  return a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });
}

function resolveConfiguredPath(baseDir, configuredPath) {
  if (!configuredPath) return null;
  return path.isAbsolute(configuredPath) ? configuredPath : path.join(baseDir, configuredPath);
}

function getOrderedChannels(config) {
  return Object.entries(config.PROFILE_MAPPING || {})
    .map(([profileId, channelData], originalIndex) => ({
      profileId,
      channelNum: channelData?.[0],
      originalIndex,
    }))
    .sort((a, b) => {
      const aNum = Number(a.channelNum);
      const bNum = Number(b.channelNum);
      if (Number.isFinite(aNum) && Number.isFinite(bNum) && aNum !== bNum) return aNum - bNum;
      const byLabel = naturalCompare(String(a.channelNum ?? ''), String(b.channelNum ?? ''));
      return byLabel || a.originalIndex - b.originalIndex;
    });
}

function validateStrictPairing(baseDir, config) {
  const videosDir = resolveConfiguredPath(baseDir, config.VIDEOS_DIR);
  if (!videosDir || !fs.existsSync(videosDir)) {
    throw new Error(`Ошибка: папка с видео не найдена: ${videosDir || '(путь не указан)'}. Публикация остановлена.`);
  }

  const channels = getOrderedChannels(config);
  const videos = fs.readdirSync(videosDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && VIDEO_EXTENSIONS.has(path.extname(entry.name).toLowerCase()))
    .map((entry, originalIndex) => ({ name: entry.name, originalIndex }))
    .sort((a, b) => naturalCompare(a.name, b.name) || a.originalIndex - b.originalIndex)
    .map((entry) => entry.name);
  const { titles, sourceLabel, titlesSource } = loadOrderedTitles(baseDir, config);

  // Количества больше не обязаны совпадать: за запуск берётся диапазон
  // videos[offset : offset+N] и titles[offset : offset+N], где N = число каналов.
  // Проверка достаточности выполняется при резервировании (publish-progress.mjs).
  return { channels, videos, titles, sourceLabel, titlesSource, videosDir };
}

export function getConfigPath(baseDir = process.cwd()) {
  return path.join(baseDir, 'config.json');
}

function resolveMainScript(baseDir) {
  const packagedMain = process.versions.electron && process.resourcesPath
    ? path.join(process.resourcesPath, 'app', 'main.mjs')
    : null;
  const candidates = [
    packagedMain,
    path.join(baseDir, 'main.mjs'),
    path.join(PANEL_DIR, '..', 'main.mjs'),
    path.join(process.resourcesPath || '', 'farm', 'main.mjs'),
  ];
  const found = candidates.find((p) => p && fs.existsSync(p));
  if (found && !fs.readFileSync(found, 'utf-8').includes('PUBLISH_PROGRESS_V1')) {
    throw new Error(
      `Устаревший main.mjs без поддержки прогресса публикации:\n${found}\n`
      + 'Замените main.mjs и publish-progress.mjs файлами из новой версии программы.',
    );
  }
  if (!found) {
    throw new Error(
      `main.mjs не найден в папке запуска.\n`
      + `Положите main.mjs и youtube-studio.mjs сюда:\n${baseDir}\n`
      + `Или пересоберите EXE через СБОРКА.bat`,
    );
  }
  return found;
}

export function getFarmPaths(baseDir = process.cwd()) {
  return {
    configPath: getConfigPath(baseDir),
    mainScript: resolveMainScript(baseDir),
    baseDir,
  };
}

export function loadConfig(baseDir) {
  const configPath = getConfigPath(baseDir);
  if (!fs.existsSync(configPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(configPath, 'utf-8'));
  } catch (err) {
    throw new Error(`config.json повреждён (${configPath}): ${err.message}`);
  }
}

export function saveConfig(baseDir, config) {
  const configPath = getConfigPath(baseDir);
  const tmp=configPath+'.'+process.pid+'.tmp';fs.writeFileSync(tmp,JSON.stringify(config,null,2),{mode:0o600});fs.renameSync(tmp,configPath);
}

export function mergeGuiConfig(baseDir, guiConfig) {
  let existing = migrateModeSettings(loadConfig(baseDir) || {});
  const mode = normalizeMode(guiConfig.FARM_MODE || existing.FARM_MODE || 'single');

  existing = saveModeSnapshot(existing, mode, {
    PROFILE_MAPPING: guiConfig.PROFILE_MAPPING || {},
    VIDEOS_DIR: guiConfig.VIDEOS_DIR,
    CONCURRENCY_LIMIT: guiConfig.CONCURRENCY_LIMIT,
    BASE_TITLES: guiConfig.BASE_TITLES,
    TITLES_FILE: guiConfig.TITLES_FILE,
    TITLES_SOURCE: guiConfig.TITLES_SOURCE,
  });

  const merged = applyFarmModePreset({
    ...existing,
    ...guiConfig,
    MODE_SETTINGS: existing.MODE_SETTINGS,
    PROFILE_MAPPING: guiConfig.PROFILE_MAPPING || {},
    BASE_TITLES: guiConfig.BASE_TITLES || [],
    TITLES_FILE: guiConfig.TITLES_FILE ?? existing.TITLES_FILE ?? '',
    TITLES_SOURCE: guiConfig.TITLES_SOURCE === 'file' || guiConfig.TITLES_SOURCE === 'config'
      ? guiConfig.TITLES_SOURCE
      : (existing.TITLES_SOURCE === 'file' || existing.TITLES_SOURCE === 'config' ? existing.TITLES_SOURCE : 'config'),
    VIDEOS_DIR: guiConfig.VIDEOS_DIR || existing.VIDEOS_DIR,
    CONCURRENCY_LIMIT: guiConfig.CONCURRENCY_LIMIT ?? existing.CONCURRENCY_LIMIT ?? 6,
    MAX_PARALLEL_SLOTS: guiConfig.CONCURRENCY_LIMIT ?? existing.MAX_PARALLEL_SLOTS ?? existing.CONCURRENCY_LIMIT ?? 6,
    TOTAL_CHANNELS: guiConfig.TOTAL_CHANNELS ?? existing.TOTAL_CHANNELS,
  }, mode);

  return merged;
}

export function createFarmOrchestrator({ baseDir, onLog, onStatus }) {
  const { mainScript } = getFarmPaths(baseDir);
  const activeChildren = new Map();
  let stopped = false;
  let running = 0;
  let concurrency = 1;
  let maxRuntimeMs=7200000;

  let slotPool = [];
  let nextJobIndex = 0;
  let jobs = [];

  function emit(threadNum, text, stats = null) {
    text=redactLog(text);appendSafeLog(baseDir,'farm-ui.log',`[${new Date().toISOString()}] [${threadNum}] ${text}`);
    if (onLog) onLog({ threadNum, text, stats });
  }

  function releaseSlot(slot) {
    if (!slotPool.includes(slot)) slotPool.push(slot);
    slotPool.sort((a, b) => a - b);
  }

  function takeSlot() {
    return slotPool.shift();
  }

  function parseWorkerLine(slot, line, onTask = null) {
    const trimmed = line.trim();
    if (!trimmed) return;

    try {
      const json = JSON.parse(trimmed);
      if(json.DATA_TYPE==='TASK_STAGE'){if(onTask)onTask(json);if(onLog)onLog({threadNum:887,text:'',task:json});return;}
      if (json.DATA_TYPE === 'STATS_UPDATE') {
        emit(888, '', {
          channelNum: json.channelNum,
          profileId: json.profileId,
          subs: json.subs,
          views: json.views,
          uploaded: json.uploaded,
          status: json.status,
        });
        return;
      }
    } catch { /* not json */ }

    emit(slot, trimmed);
  }

  let currentRunId = null;
  let finalizing = null;
  let starting = false;

  function finalizeCurrentRun(stoppedByUser) {
    if (!currentRunId || finalizing) return finalizing;
    const runId = currentRunId;
    finalizing = finalizeRun(baseDir, runId, { stopped: stoppedByUser })
      .then((result) => {
        if (result.committed) {
          emit(
            999,
            `💾 Прогресс сохранён: видео/названия №${result.run.start + 1}–${result.run.end} использованы или отклонены проверкой. `
            + `offset ${result.oldOffset} → ${result.newOffset}`,
          );
        } else if (!result.missing) {
          emit(
            999,
            `⚠️ Запуск не завершён полностью (не обработано: ${result.notDone.length}). `
            + `offset НЕ изменён (${result.oldOffset}). Следующий START продолжит тот же диапазон `
            + `№${result.run.start + 1}–${result.run.end}.`,
          );
        }
      })
      .catch((err) => emit(999, `❌ Не удалось сохранить прогресс: ${err.message}`))
      .finally(() => {
        currentRunId = null;
        finalizing = null;
        if (onStatus) onStatus(stoppedByUser ? 'stopped' : 'idle');
        if (!stoppedByUser) emit(999, '🏁 Все потоки завершили работу');
      });
    return finalizing;
  }

  function spawnWorker(slot, job) {
    const { profileId } = job;
    const env = { ...process.env };
    if (process.versions?.electron) env.ELECTRON_RUN_AS_NODE = '1';

    const child = spawn(process.execPath, [mainScript, String(slot), profileId, job.runId, String(job.pairIndex)], {
      cwd: baseDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      env,
    });

    child.profileId=profileId;activeChildren.set(slot, child);

    // Watchdog ограничивает одну попытку, а не всю серию разных файлов.
    const seenAttemptFiles = new Set([job.file]);
    let watchdog;
    const armWatchdog = () => { clearTimeout(watchdog); watchdog = setTimeout(() => {
      emit(slot,'Ошибка: попытка загрузки превысила предельное время. Останавливаем worker без повторной отправки.');
      child.kill('SIGTERM');
    }, maxRuntimeMs); };
    const onTask = task => {
      if (task.run_id === job.runId && task.index === job.pairIndex && task.stage === 'Подключение профиля'
          && typeof task.file === 'string' && task.file && !seenAttemptFiles.has(task.file)) {
        seenAttemptFiles.add(task.file);armWatchdog();
      }
    };
    armWatchdog();
    function streamLines(stream){let buffer='';stream.setEncoding('utf8');stream.on('data',chunk=>{buffer+=chunk;let at;while((at=buffer.indexOf('\n'))!==-1){parseWorkerLine(slot,buffer.slice(0,at),onTask);buffer=buffer.slice(at+1);}if(buffer.length>1024*1024){emit(slot,buffer.slice(0,4096)+' [строка обрезана]');buffer='';}});stream.on('end',()=>{if(buffer)parseWorkerLine(slot,buffer,onTask);});}
    streamLines(child.stdout);streamLines(child.stderr);


    child.on('close', async () => {
      clearTimeout(watchdog);
      try{
        const item=await getReservedItem(baseDir,job.runId,job.pairIndex,job.profileId);
        if(['pending','running'].includes(item.status))await markItem(baseDir,job.runId,job.pairIndex,item.upload_attempted?'blocked':'failed',{reason:'Процесс завершился без подтверждённого конечного результата.',...(item.upload_attempted?{copyright_check:{code:'UPLOAD_RESULT_UNRESOLVED',state:'unknown'}}:{})});
        if(onLog)onLog({threadNum:887,text:'',task:{task_id:job.runId+':'+job.pairIndex,file:item.file,channelNum:item.channelNum,stage:item.status==='done'?'Завершено':'Ошибка',message:item.status==='done'?'':'Проверьте журнал задачи'}});
      }catch(error){emit(slot,'Ошибка фиксации завершения worker: '+error.message);}
      activeChildren.delete(slot);
      running = Math.max(0, running - 1);
      emit(slot, '💤 Слот свободен');
      releaseSlot(slot);
      if (stopped && activeChildren.size === 0) finalizeCurrentRun(true);
      else pumpQueue();
    });

    child.on('error', (err) => {
      emit(slot, `❌ Ошибка процесса: ${err.message}`);
    });

    return child;
  }

  function pumpQueue() {
    if (stopped) return;
    while (running < concurrency && nextJobIndex < jobs.length && slotPool.length > 0) {
      const busy=new Set([...activeChildren.values()].map(child=>child.profileId));
      const available=jobs.findIndex((job,i)=>i>=nextJobIndex&&!busy.has(job.profileId));
      if(available<0)break;
      [jobs[nextJobIndex],jobs[available]]=[jobs[available],jobs[nextJobIndex]];
      const job = jobs[nextJobIndex++];
      const slot = takeSlot();
      running += 1;
      emit(slot, `🔄 Поток №${slot} взял в работу профиль ${job.profileId} (канал №${job.channelNum ?? '?'})`);
      spawnWorker(slot, job);
    }

    if (running === 0 && nextJobIndex >= jobs.length && activeChildren.size === 0 && currentRunId) {
      finalizeCurrentRun(false);
    }
  }

  return {
    async start(config) {
      if (starting || currentRunId || finalizing || activeChildren.size > 0) {
        throw new Error('Ошибка: запуск уже выполняется. Повторный START запрещён.');
      }
      starting = true;
      try {
      stopped = false;
      concurrency = Number(config.CONCURRENCY_LIMIT ?? config.MAX_PARALLEL_SLOTS ?? 1);
      if(!Number.isInteger(concurrency)||concurrency<1||concurrency>64)throw new Error('Лимит потоков должен быть целым числом от 1 до 64.');
      maxRuntimeMs=Number(config.TASK_MAX_RUNTIME_MS??7200000);
      if(!Number.isFinite(maxRuntimeMs)||maxRuntimeMs<1||maxRuntimeMs>86400000)throw new Error('Предельное время задачи должно быть 1–86400000 мс.');
      setLogSecrets([config.DOLPHIN_TOKEN]);
      const pairing = validateStrictPairing(baseDir, config);
      const batchSize=config.FARM_MODE==='multi'?10:1;
      const orderedChannels = pairing.channels.flatMap(channel=>Array.from({length:batchSize},()=>({...channel})));

      if (!orderedChannels.length) {
        emit(999, '❌ Нет профилей Dolphin в таблице каналов');
        return false;
      }

      // Сначала резервируем диапазон в постоянном файле, затем запускаем обработку.
      const { run, resumed, jobs: reservedJobs } = await reserveRun(baseDir, {
        channels: orderedChannels,
        videos: pairing.videos,
        titles: pairing.titles,
        replacementLimit: 'until_exhausted',
        sourceContext: {
          videosDir: path.resolve(pairing.videosDir),
          mode: normalizeMode(config.FARM_MODE),
          titlesSource: pairing.titlesSource,
        },
      });
      currentRunId = run.run_id;
      if (stopped) {
        await finalizeCurrentRun(true);
        return false;
      }

      if(onLog)for(const item of reservedJobs)onLog({threadNum:887,text:'',task:{task_id:run.run_id+':'+item.index,run_id:run.run_id,index:item.index,file:item.file,channelNum:item.channelNum,stage:'В очереди'}});
      jobs = reservedJobs.map((item) => ({
        profileId: item.profileId,
        channelNum: item.channelNum,
        pairIndex: item.index,
        runId: run.run_id,
      }));
      nextJobIndex = 0;
      slotPool = Array.from({ length: concurrency }, (_, i) => i + 1);

      const modeLabel = config.FARM_MODE === 'multi' ? 'МУЛЬТИ (10 видео + расписание)' : 'ОДИНАРНЫЙ (1 видео сразу)';
      emit(
        999,
        `${resumed ? '♻️ Продолжение незавершённого запуска' : '✅ Диапазон зарезервирован'} ${run.run_id}: `
        + `каналов ${run.channels_count}, видео и названия №${run.start + 1}–${run.end} `
        + `(offset ${run.start} → ${run.end} после успешного завершения)`
        + `${resumed ? `, осталось обработать: ${jobs.length}` : ''}. `
        + `Всего видео ${pairing.videos.length}, названий ${pairing.titles.length}. Источник названий: ${pairing.sourceLabel}`,
      );
      emit(999, `🔮 Залив запущен в режиме [${modeLabel}] — каналов в этом запуске: ${jobs.length}, потоков: ${concurrency}`);

      if (onStatus) onStatus('running');
      pumpQueue();
      return true;
      } finally { starting = false; }
    },

    stop() {
      stopped = true;
      jobs = [];
      nextJobIndex = 0;
      slotPool = [];
      for (const [slot, child] of activeChildren.entries()) {
        emit(slot, '🛑 Остановка потока...');
        child.kill('SIGTERM');
      }
      emit(999, activeChildren.size ? '🛑 Остановка: ожидаем завершения процессов...' : '🛑 Работа фермы остановлена');
      if (currentRunId && activeChildren.size === 0) finalizeCurrentRun(true);
      else if (!currentRunId && onStatus) onStatus('stopped');
    },

    isRunning() {
      return starting || Boolean(finalizing) || running > 0 || nextJobIndex < jobs.length || activeChildren.size > 0 || Boolean(currentRunId);
    },
  };
}
