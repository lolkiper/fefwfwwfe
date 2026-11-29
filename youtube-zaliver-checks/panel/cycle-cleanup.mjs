import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { withIdlePublicationProgress, isProcessAlive, assertNoPendingCycleCleanup } from './publish-progress.mjs';
import { loadOrderedTitles } from './titles-source.mjs';

const PENDING = '.cycle-cleanup.pending.json';
const VIDEO_EXT = new Set(['.mp4','.mov','.mkv','.avi','.webm','.m4v','.wmv']);
const hash = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const modeOf = (mode) => mode === 'multi' ? 'multi' : 'single';
const resolve = (base, value) => path.resolve(base, value || 'videos');
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
const readText = (file) => fs.readFileSync(file, 'utf8');
function atomicText(file, text) {
  const tmp = `${file}.cleanup-${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeSync(fd,text);fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp,file);
}
function parseTitleFile(raw) {
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  const chunks = raw.slice(bom.length).match(/[^\n]*\n|[^\n]+$/g) || [];
  return { bom, chunks, titles:chunks.map((chunk)=>chunk.replace(/\n$/,'').replace(/\r$/,'')) };
}
function fingerprint(file) {
  const stat=fs.lstatSync(file);
  if(!stat.isFile() || stat.isSymbolicLink())throw new Error(`Очистка остановлена: ${path.basename(file)} не обычный видеофайл.`);
  return {size:stat.size,mtimeMs:stat.mtimeMs,ino:stat.ino,dev:stat.dev};
}
function assertIdentity(actual, expected, file) {
  if(expected && !same(actual,expected))throw new Error(`Видео ${file} изменилось после начала обработки. Автоматическое удаление запрещено.`);
}
function currentSource(baseDir, config, run) {
  const mode=run.source_snapshot?.mode || modeOf(config.FARM_MODE);
  const currentMode=modeOf(config.FARM_MODE);
  const settings=mode===currentMode ? config : (config.MODE_SETTINGS?.[mode] || config);
  const videosDir=resolve(baseDir, settings.VIDEOS_DIR || config.VIDEOS_DIR);
  if(!fs.existsSync(videosDir) || !fs.statSync(videosDir).isDirectory())throw new Error('Папка видео цикла не найдена. Очистка отменена.');
  const realDir=fs.realpathSync(videosDir);
  const videos=fs.readdirSync(realDir,{withFileTypes:true}).filter(e=>e.isFile()&&VIDEO_EXT.has(path.extname(e.name).toLowerCase())).map(e=>e.name)
    .sort((a,b)=>a.localeCompare(b,undefined,{numeric:true,sensitivity:'base'}));
  const titlesConfig={
    ...config,
  BASE_TITLES: settings.BASE_TITLES || config.BASE_TITLES || [],
  TITLES_FILE: settings.TITLES_FILE ?? config.TITLES_FILE ?? '',
  TITLES_SOURCE: settings.TITLES_SOURCE ?? config.TITLES_SOURCE,
  };
  const { titles, titlesSource } = loadOrderedTitles(baseDir, titlesConfig);
  let titleRaw=null, parsed=null;
  const titleFile=titlesSource.type==='file'?titlesSource.path:null;
  if(titleFile){
    if(!fs.lstatSync(titleFile).isFile() || fs.lstatSync(titleFile).isSymbolicLink())throw new Error('Файл названий не должен быть ссылкой или каталогом.');
    const protectedPaths=['config.json','publish-progress.json','publish-progress.json.bak',PENDING].map(name=>path.join(baseDir,name));
    if(protectedPaths.includes(fs.realpathSync(titleFile)) || VIDEO_EXT.has(path.extname(titleFile).toLowerCase()))throw new Error('Небезопасный файл названий: совпадает с настройками, прогрессом или видео.');
    titleRaw=readText(titleFile);
    parsed=parseTitleFile(titleRaw);
  }
  const source=run.source_snapshot;
  if(source && (resolve(baseDir,source.videosDir)!==videosDir || !same(source.titlesSource,titlesSource)))throw new Error('Источник видео/названий изменён после запуска. Верните папку и источник исходного цикла.');
  if(source && (!same(videos.slice(0,source.videos.length),source.videos) || !same(titles.slice(0,source.titles.length),source.titles)))throw new Error('Порядок видео или названий изменён после запуска. Очистка отменена, чтобы не удалить чужие строки.');
  const expected=run.consumed_after;
  if(expected && (hash(videos.slice(0,run.end))!==expected.videos_sha256 || hash(titles.slice(0,run.end))!==expected.titles_sha256))throw new Error('Зарезервированный диапазон изменён. Очистка отменена.');
  return {mode,currentMode,videosDir,realDir,videos,titles,titlesSource,titleRaw,parsed};
}
function buildPlan(baseDir,state,request={}) {
  const run=state.active_run || state.last_run;
  if(!run || run.cleaned_at)return {empty:true,message:'В текущем цикле нет начатых заданий для очистки.'};
  const configPath=path.join(baseDir,'config.json');
  if(!fs.lstatSync(configPath).isFile())throw new Error('config.json не обычный файл. Очистка отменена.');
  const configRaw=readText(configPath);const config=JSON.parse(configRaw.replace(/^\uFEFF/,''));
  const source=currentSource(baseDir,config,run);
  if(request.forMode && modeOf(request.forMode)!==source.mode)throw new Error('Переключитесь в режим, в котором запущен очищаемый цикл.');
  if(request.VIDEOS_DIR && resolve(baseDir,request.VIDEOS_DIR)!==source.videosDir)throw new Error('Папка видео в интерфейсе изменена. Верните папку текущего цикла.');
  if(source.titlesSource.type==='config' && request.BASE_TITLES && !same(request.BASE_TITLES,source.titles))throw new Error('Названия в интерфейсе изменены и не совпадают с циклом. Очистка отменена, чтобы не потерять правки.');
  const entries=new Map();
  function add(entry,index,identity) {
    if(!Number.isInteger(index)||index<run.start||index>=run.end||source.videos[index]!==entry.file||source.titles[index]!==entry.title)throw new Error('Привязка начатого задания к файлу/строке неоднозначна. Удаление запрещено.');
    if(path.basename(entry.file)!==entry.file || !VIDEO_EXT.has(path.extname(entry.file).toLowerCase()))throw new Error('Небезопасный путь видео. Очистка отменена.');
    const file=path.join(source.realDir,entry.file);const actual=fingerprint(file);assertIdentity(actual,identity,entry.file);
    entries.set(index,{index,file:entry.file,title:entry.title,source:file,identity:actual});
  }
  for(const item of run.items || []) {
    for(const attempt of item.claim_attempts || [])if(!attempt.cleaned)add(attempt,attempt.source_index,attempt.processing_identity);
    const started=!!item.processing_started_at || (!run.attempt_tracking && ['running','done','failed','blocked','skipped_claim'].includes(item.status));
    if(started)add(item,item.source_index??item.index,item.processing_identity);
  }
  if(!entries.size)return {empty:true,message:'Нет начатых заданий: нетронутые видео и названия остаются на месте.'};
  const selected=[...entries.values()].sort((a,b)=>a.index-b.index);
  const token=hash({state,configRaw,titleRaw:source.titleRaw,selected,videoList:source.videos,titleList:source.titles});
  return {empty:false,runId:run.run_id,token,selected,source,config,configRaw,configPath,run};
}
export async function previewCycleCleanup(baseDir,request={}) {
  assertNoPendingCycleCleanup(baseDir);
  return withIdlePublicationProgress(baseDir,state=>{
    assertNoPendingCycleCleanup(baseDir);
    const plan=buildPlan(baseDir,state,request);
    if(plan.empty)return plan;
    return {empty:false,runId:plan.runId,token:plan.token,count:plan.selected.length,
      mode:plan.source.mode,files:plan.selected.map(e=>({file:e.file,title:e.title})),videosDir:plan.source.videosDir};
  });
}
function compactState(state,plan,id) {
  const next=structuredClone(state);const removed=new Set(plan.selected.map(e=>e.index));
  const videos=plan.source.videos.filter((_,i)=>!removed.has(i));const titles=plan.source.titles.filter((_,i)=>!removed.has(i));
  const remap=index=>index-[...removed].filter(i=>i<index).length;
  const run=structuredClone(plan.run);
  const remaining=run.items.filter(item=>!removed.has(item.source_index??item.index)).map((item,position)=>{
    const index=remap(item.source_index??item.index);
    return {...item,index,source_index:index,position,
      claim_attempts:(item.claim_attempts||[]).map(a=>removed.has(a.source_index)?{...a,cleaned:true}:{...a,source_index:a.cleaned?a.source_index:remap(a.source_index)})};
  });
  const prefix=plan.run.start;
  next.video_offset=prefix;next.title_offset=prefix;
  next.consumed={videos_sha256:hash(videos.slice(0,prefix)),titles_sha256:hash(titles.slice(0,prefix)),last_video:videos[prefix-1]??null,last_title:titles[prefix-1]??null};
  if(next.active_run && remaining.length){
    run.items=remaining;run.channels_count=remaining.length;run.end=remap(run.end);run.next_spare_index=remap(run.next_spare_index??plan.run.end);
    // Не храним байты config/файла названий в снимке очереди.
    run.source_snapshot={videosDir:plan.source.videosDir,mode:plan.source.mode,titlesSource:plan.source.titlesSource,videos,titles};
    run.replacement_inventory=(run.replacement_limit===1||run.replacement_limit==='until_exhausted')?{videos,titles}:null;
    run.consumed_after={videos_sha256:hash(videos.slice(0,run.end)),titles_sha256:hash(titles.slice(0,run.end)),last_video:videos[run.end-1]??null,last_title:titles[run.end-1]??null};
    run.status='stopped';run.owner_pid=null;run.in_progress_here=false;run.cleanup_revision=(run.cleanup_revision||0)+1;
    next.active_run=run;
  }else{
    next.active_run=null;
    next.last_run={...plan.run,cleaned_at:new Date().toISOString()};
  }
  next.last_cleanup={transaction_id:id,run_id:plan.runId,time:new Date().toISOString(),files:plan.selected.map(e=>({file:e.file,title:e.title})),remaining_jobs:remaining.length};
  return {next,videos,titles};
}
function metadataWrites(plan,titles) {
  const config=structuredClone(plan.config);const old=plan.source.titles;
  const settings=config.MODE_SETTINGS?.[plan.source.mode];
  if(settings)settings.BASE_TITLES=titles;
  if(plan.source.currentMode===plan.source.mode)config.BASE_TITLES=titles;
  for(const [mode,other] of Object.entries(config.MODE_SETTINGS||{})) {
    if(mode!==plan.source.mode && resolve(path.dirname(plan.configPath),other.VIDEOS_DIR||config.VIDEOS_DIR)===plan.source.videosDir && same(other.BASE_TITLES,old))other.BASE_TITLES=titles;
  }
  const writes=[{path:plan.configPath,before:plan.configRaw,after:JSON.stringify(config,null,2)}];
  if(plan.source.titlesSource.type==='file'){
    const removed=new Set(plan.selected.map(e=>e.index));
    const text=plan.source.parsed.bom+plan.source.parsed.chunks.filter((_,i)=>!removed.has(i)).join('');
    writes.push({path:plan.source.titlesSource.path,before:plan.source.titleRaw,after:text});
  }
  return writes;
}
function validateJournal(baseDir,tx) {
  if(tx.format!==1 || !/^[a-f0-9]{24}$/.test(tx.id) || path.resolve(tx.stageDir)!==path.join(tx.videosDir,`.checks-cleanup-${tx.id}`))throw new Error('Повреждён журнал очистки. START запрещён; требуется ручная проверка.');
  for(const file of tx.files){if(path.basename(file.name)!==file.name || path.resolve(file.source)!==path.join(tx.videosDir,file.name)||path.resolve(file.staged)!==path.join(tx.stageDir,file.name))throw new Error('Некорректный путь в журнале очистки.');}
  if(tx.writes[0]?.path!==path.join(baseDir,'config.json'))throw new Error('Некорректный config.json в журнале очистки.');
}
async function recoverLocked(baseDir,state,save) {
  const journal=path.join(baseDir,PENDING);if(!fs.existsSync(journal))return null;
  const tx=JSON.parse(readText(journal));validateJournal(baseDir,tx);
  if(tx.owner_pid!==process.pid && isProcessAlive(tx.owner_pid))throw new Error('Очистка выполняется другим процессом.');
  if(tx.phase==='committed' || state.last_cleanup?.transaction_id===tx.id){
    fs.copyFileSync(path.join(baseDir,'publish-progress.json'),path.join(baseDir,'publish-progress.json.bak'));
    tx.phase='committed';atomicText(journal,JSON.stringify(tx));return tx;
  }
  for(const write of tx.writes){
    if(!fs.existsSync(write.path))throw new Error('Не найден файл для восстановления незавершённой очистки.');
    const now=readText(write.path);if(now!==write.before && now!==write.after)throw new Error('После сбоя были изменены настройки/названия. Автоматическое восстановление запрещено, чтобы не потерять правки.');
  }
  for(const file of tx.files){if(fs.existsSync(file.staged)&&fs.existsSync(file.source))throw new Error('На месте удаляемого файла появился другой файл. Восстановление остановлено.');}
  for(const file of tx.files)if(fs.existsSync(file.staged))fs.renameSync(file.staged,file.source);
  for(const write of tx.writes)atomicText(write.path,write.before);
  save(tx.beforeState);fs.copyFileSync(path.join(baseDir,'publish-progress.json'),path.join(baseDir,'publish-progress.json.bak'));
  if(fs.existsSync(tx.stageDir))fs.rmdirSync(tx.stageDir);fs.unlinkSync(journal);return null;
}
async function finishTrash(baseDir,tx,trashItem) {
  if(!tx)return;
  if(fs.existsSync(tx.stageDir)){
    if(typeof trashItem!=='function')throw new Error('Корзина недоступна. Обработанные файлы изолированы, но очистка не завершена.');
    try{await trashItem(tx.stageDir);}catch(error){throw new Error(`Не удалось переместить обработанные видео в корзину: ${error.message}. Файлы сохранены отдельно; повторите «Очистить процесс».`);}
    if(fs.existsSync(tx.stageDir))throw new Error('Корзина не подтвердила удаление. Повторите «Очистить процесс».');
  }
  fs.appendFileSync(path.join(baseDir,'cycle-cleanup-history.jsonl'),JSON.stringify({id:tx.id,time:new Date().toISOString(),run_id:tx.run_id,files:tx.files.map(f=>({file:f.name,title:f.title}))})+'\n');
  fs.unlinkSync(path.join(baseDir,PENDING));
}
export async function recoverCycleCleanup(baseDir,{trashItem}={}) {
  if(!fs.existsSync(path.join(baseDir,PENDING)))return {recovered:false};
  const tx=await withIdlePublicationProgress(baseDir,(state,save)=>recoverLocked(baseDir,state,save));
  await finishTrash(baseDir,tx,trashItem);return {recovered:true};
}
export async function applyCycleCleanup(baseDir,token,request={}, {trashItem}={}) {
  assertNoPendingCycleCleanup(baseDir);
  const result=await withIdlePublicationProgress(baseDir,async(state,save)=>{
    assertNoPendingCycleCleanup(baseDir);
    const plan=buildPlan(baseDir,state,request);
    if(plan.empty||plan.token!==token)throw new Error('Список или состояние изменились после подтверждения. Ничего не удалено; повторите очистку.');
    const id=crypto.randomBytes(12).toString('hex');const stageDir=path.join(plan.source.realDir,`.checks-cleanup-${id}`);
    const {next,titles}=compactState(state,plan,id);const writes=metadataWrites(plan,titles);
    const tx={format:1,id,owner_pid:process.pid,phase:'prepared',run_id:plan.runId,videosDir:plan.source.realDir,stageDir,beforeState:state,writes,
      files:plan.selected.map(e=>({name:e.file,title:e.title,source:e.source,staged:path.join(stageDir,e.file),identity:e.identity}))};
    const journal=path.join(baseDir,PENDING);
    if(!fs.existsSync(path.join(baseDir,'publish-progress.json')))save(state);
    const journalFd=fs.openSync(journal,'wx',0o600);
    try{fs.writeSync(journalFd,JSON.stringify(tx));fs.fsyncSync(journalFd);}finally{fs.closeSync(journalFd);}
    try{
      fs.mkdirSync(stageDir);
      for(const file of tx.files){assertIdentity(fingerprint(file.source),file.identity,file.name);fs.renameSync(file.source,file.staged);}
      for(const write of writes){if(readText(write.path)!==write.before)throw new Error('Настройки/названия изменены во время очистки. Перезапись запрещена.');atomicText(write.path,write.after);}
      save(next);fs.copyFileSync(path.join(baseDir,'publish-progress.json'),path.join(baseDir,'publish-progress.json.bak'));
      tx.phase='committed';atomicText(journal,JSON.stringify(tx));
      return {tx,count:plan.selected.length,remainingTitles:titles,mode:plan.source.mode,remainingJobs:next.active_run?.items.length||0};
    }catch(error){
      await recoverLocked(baseDir,JSON.parse(readText(path.join(baseDir,'publish-progress.json'))),save);
      throw new Error(`Очистка не завершена: ${error.message}. Данные восстановлены либо защищены журналом; повторите кнопку.`);
    }
  });
  await finishTrash(baseDir,result.tx,trashItem);
  return {count:result.count,remainingTitles:result.remainingTitles,mode:result.mode,remainingJobs:result.remainingJobs,
    message:`Очищен процесс: видео перемещены в корзину — ${result.count}, соответствующие названия удалены. Нетронутых заданий осталось: ${result.remainingJobs}. Настройки и профили сохранены.`};
}
