import fs from 'fs';
import path from 'path';

export function splitTitleLinesExact(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split('\n')
    .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

export function resolveConfiguredPath(baseDir, configuredPath) {
  if (!configuredPath) return null;
  return path.isAbsolute(configuredPath) ? configuredPath : path.join(baseDir, configuredPath);
}

function hasPasteTitles(config) {
  return (config.BASE_TITLES || []).some((title) => String(title).trim() !== '');
}

/**
 * Явный выбор: файл или поле ввода. Без TITLES_SOURCE — обратная совместимость:
 * если в интерфейсе есть названия, файл nazvaniya.txt не подменяет их.
 */
export function inferTitlesSource(baseDir, config) {
  const explicit = config.TITLES_SOURCE;
  if (explicit === 'file' || explicit === 'config') return explicit;

  const configuredPath = resolveConfiguredPath(baseDir, config.TITLES_FILE || config.NAZVANIYA_FILE);
  if (configuredPath && fs.existsSync(configuredPath)) return 'file';

  if (hasPasteTitles(config)) return 'config';

  const defaultPath = path.join(baseDir, 'nazvaniya.txt');
  if (fs.existsSync(defaultPath)) return 'file';

  return 'config';
}

export function resolveTitlesFilePath(baseDir, config) {
  const configuredPath = resolveConfiguredPath(baseDir, config.TITLES_FILE || config.NAZVANIYA_FILE);
  if (configuredPath && fs.existsSync(configuredPath)) return configuredPath;

  const defaultPath = path.join(baseDir, 'nazvaniya.txt');
  if (fs.existsSync(defaultPath)) return defaultPath;

  return configuredPath || defaultPath;
}

export function getTitlesSourceDescriptor(baseDir, config) {
  const mode = inferTitlesSource(baseDir, config);
  if (mode === 'config') {
    return { type: 'config' };
  }
  const filePath = resolveTitlesFilePath(baseDir, config);
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(
      'Ошибка: выбран источник «текстовый файл», но файл названий не найден. '
      + `Укажите путь к .txt или переключитесь на ввод названий в интерфейсе.`,
    );
  }
  return { type: 'file', path: path.resolve(filePath) };
}

/**
 * @returns {{ titles: string[], sourceLabel: string, titlesSource: {type:'config'}|{type:'file',path:string} }}
 */
export function loadOrderedTitles(baseDir, config) {
  const titlesSource = getTitlesSourceDescriptor(baseDir, config);

  if (titlesSource.type === 'config') {
    return {
      titles: (config.BASE_TITLES || []).map((title) => String(title)),
      sourceLabel: 'поле названий в интерфейсе',
      titlesSource,
    };
  }

  const raw = fs.readFileSync(titlesSource.path, 'utf-8');
  return {
    titles: splitTitleLinesExact(raw),
    sourceLabel: titlesSource.path,
    titlesSource,
  };
}

export function readTitlesFromFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Файл названий не найден: ${filePath || '(путь не указан)'}`);
  }
  if (!fs.statSync(filePath).isFile()) {
    throw new Error('Путь названий должен указывать на обычный текстовый файл.');
  }
  return splitTitleLinesExact(fs.readFileSync(filePath, 'utf-8'));
}