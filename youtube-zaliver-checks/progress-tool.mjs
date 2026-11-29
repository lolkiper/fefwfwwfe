// Просмотр и ручное управление прогрессом публикации.
//   status — показать offset и незавершённый запуск
//   skip   — закрыть незавершённый диапазон, пропустив необработанные элементы (offset = end)
//   cancel — снять резервацию, если из неё ещё ничего не опубликовано (offset не меняется)
import { readProgress, resolveUnfinishedRun } from './publish-progress.mjs';

const baseDir = process.cwd();
const action = process.argv[2] || 'status';

try {
  if (action === 'status') {
    const s = await readProgress(baseDir);
    console.log(`video_offset = ${s.video_offset}`);
    console.log(`title_offset = ${s.title_offset}`);
    console.log(`Следующий запуск начнёт с видео/названия №${s.video_offset + 1}`);
    console.log(`Последнее использованное видео: ${s.consumed?.last_video ?? '—'}`);
    console.log(`Успешных запусков: ${s.completed_runs || 0}`);
    const r = s.active_run;
    if (!r) {
      console.log('Незавершённых запусков нет.');
    } else {
      console.log(`\nНезавершённый запуск ${r.run_id} (${r.status}), видео/названия №${r.start + 1}–${r.end}:`);
      for (const it of r.items) {
        console.log(`  №${it.index + 1}  канал ${it.channelNum}  ${it.file}  [${it.status}]${it.reason ? `  ${it.reason}` : ''}`);
      }
    }
  } else if (action === 'skip' || action === 'cancel') {
    const res = await resolveUnfinishedRun(baseDir, action);
    console.log(res.message);
  } else {
    console.log('Использование: progress-tool.mjs status|skip|cancel');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`❌ ${err.message}`);
  process.exitCode = 1;
}
