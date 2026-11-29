import fs from 'fs';
import path from 'path';

const FARM_FILES = ['main.mjs', 'youtube-studio.mjs', 'publish-progress.mjs', 'progress-tool.mjs'];

/**
 * Копирует main.mjs и youtube-studio.mjs рядом с EXE при первом запуске.
 */
export function ensureFarmScripts(baseDir, panelDir) {
  fs.mkdirSync(baseDir, { recursive: true });
  const packagedRoot = process.versions.electron && process.resourcesPath
    ? path.join(process.resourcesPath, 'app') : null;
  const packaged = packagedRoot && fs.existsSync(path.join(packagedRoot, 'main.mjs'));
  const copied = [];
  const missing = [];

  for (const file of FARM_FILES) {
    // В установочной сборке код читается из resources/app рядом с зависимостями.
    // В пользовательскую папку не копируются устаревающие версии worker-скриптов.
    if (packaged) {
      if (!fs.existsSync(path.join(packagedRoot, file))) missing.push(file);
      continue;
    }
    const dest = path.join(baseDir, file);
    if (fs.existsSync(dest)) continue;

    const sources = [
      path.join(process.resourcesPath || '', 'farm', file),
      path.join(panelDir, '..', file),
    ];

    let found = false;
    for (const src of sources) {
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, dest);
        copied.push(file);
        found = true;
        break;
      }
    }
    if (!found) missing.push(file);
  }

  const videosDir = path.join(baseDir, 'videos');
  if (!fs.existsSync(videosDir)) fs.mkdirSync(videosDir, { recursive: true });

  return { copied, missing };
}
