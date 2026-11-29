import path from 'path';
import fs from 'fs';

// =============================================================================
// АНТИ-ДЕТЕКТ: человеческие паузы и движение курсора
// =============================================================================

function randomBetween(min, max) {
  return min + Math.floor(Math.random() * (max - min + 1));
}

/** Минимальные паузы: >10с→1с, 2–10с→500мс, 0.5–2с→200мс */
function capDelay(ms) {
  if (ms > 10000) return 1000;
  if (ms >= 2000) return 500;
  if (ms >= 500) return 200;
  return ms;
}

function humanDelay(minMs = 80, maxMs = 200) {
  return new Promise((r) => setTimeout(r, capDelay(randomBetween(minMs, maxMs))));
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, capDelay(ms)));
}

function sleepRaw(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** Случайно 1–10: заменяет последнюю цифру минут стандартного слота (00/15/30/45). */
function computeMinuteFuzz(standardMinute) {
  const rand = randomBetween(1, 10);
  const prefix = String(standardMinute).padStart(2, '0').slice(0, -1);
  const fuzzMinute = rand === 10
    ? parseInt(prefix, 10) * 10 + 10
    : parseInt(prefix + String(rand), 10);
  return { rand, minute: Math.min(fuzzMinute, 59) };
}

function buildTimeLabels(hour, minute) {
  const time24 = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
  const time24Short = `${hour}:${String(minute).padStart(2, '0')}`;
  const period = hour >= 12 ? 'PM' : 'AM';
  let hour12 = hour % 12;
  if (hour12 === 0) hour12 = 12;
  const time12 = `${hour12}:${String(minute).padStart(2, '0')} ${period}`;
  const time12Padded = `${String(hour12).padStart(2, '0')}:${String(minute).padStart(2, '0')} ${period}`;
  // 24ч формат первым — у большинства аккаунтов Studio именно он (07:15, не 7:15 AM)
  return [...new Set([time24, time24Short, time12, time12Padded])];
}

async function humanMouseMove(page, targetX, targetY) {
  const start = await page.evaluate(() => ({
    x: window.__farmMouseX ?? (80 + Math.floor(Math.random() * 320)),
    y: window.__farmMouseY ?? (80 + Math.floor(Math.random() * 220)),
  })).catch(() => ({ x: 200, y: 200 }));

  const steps = randomBetween(10, 22);
  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const ease = t * t * (3 - 2 * t);
    const x = start.x + (targetX - start.x) * ease + randomBetween(-3, 3);
    const y = start.y + (targetY - start.y) * ease + randomBetween(-3, 3);
    await page.mouse.move(x, y);
    await page.waitForTimeout(randomBetween(3, 10));
  }

  await page.evaluate(({ x, y }) => {
    window.__farmMouseX = x;
    window.__farmMouseY = y;
  }, { x: targetX, y: targetY }).catch(() => {});
}

async function humanClick(page, target, options = {}) {
  if (typeof target === 'string') {
    return humanClick(page, page.locator(target).first(), options);
  }

  // Locator
  if (target && typeof target.scrollIntoViewIfNeeded === 'function') {
    await target.scrollIntoViewIfNeeded().catch(() => {});
    await humanDelay(50, 150);

    if (typeof target.boundingBox === 'function') {
      const box = await target.boundingBox().catch(() => null);
      if (box) {
        const x = box.x + box.width * (0.28 + Math.random() * 0.44);
        const y = box.y + box.height * (0.28 + Math.random() * 0.44);
        await humanMouseMove(page, x, y);
        await page.waitForTimeout(randomBetween(20, 60));
        await page.mouse.click(x, y, { delay: randomBetween(20, 60) });
        return;
      }
    }

    await target.click({ delay: randomBetween(50, 140), force: true, ...options });
    return;
  }

  // ElementHandle (waitForSelector / page.$)
  if (target && typeof target.click === 'function') {
    if (typeof target.boundingBox === 'function') {
      const box = await target.boundingBox().catch(() => null);
      if (box) {
        const x = box.x + box.width * (0.28 + Math.random() * 0.44);
        const y = box.y + box.height * (0.28 + Math.random() * 0.44);
        await humanMouseMove(page, x, y);
        await page.waitForTimeout(randomBetween(20, 60));
        await page.mouse.click(x, y, { delay: randomBetween(20, 60) });
        return;
      }
    }
    await target.click({ delay: randomBetween(50, 140), ...options });
    return;
  }

  throw new Error('humanClick: не удалось кликнуть — неизвестный тип элемента');
}

async function humanType(page, text, delayRange = [55, 130]) {
  for (const char of text) {
    await page.keyboard.type(char, { delay: randomBetween(delayRange[0], delayRange[1]) });
    if (Math.random() < 0.04) await page.waitForTimeout(randomBetween(180, 520));
  }
}

/**
 * Выбор часового пояса (GMT+03:00) Москва в планировщике YouTube Studio.
 * Приоритет: строка с "Москва"/"Moscow" и GMT+3.
 */
async function selectTimezoneMoscowGmt3(page) {
  console.log(`[Робот] Устанавливаю часовой пояс: (GMT+03:00) Москва...`);

  const tzButton = page.locator([
    '#timezone-select-button',
    'ytcp-button[label="Time zone"]',
    'ytcp-button[label="Часовой пояс"]',
    'button[aria-label="Time zone"]',
    'button[aria-label="Часовой пояс"]',
  ].join(', ')).first();

  await tzButton.waitFor({ state: 'visible', timeout: 12000 });
  await tzButton.scrollIntoViewIfNeeded().catch(() => {});
  await humanClick(page, tzButton);
  await humanDelay(200, 400);

  const tzListbox = page.locator([
    'ytcp-text-menu tp-yt-paper-listbox',
    'ytcp-time-zone-picker tp-yt-paper-listbox',
    'tp-yt-paper-listbox#paper-list',
  ].join(', ')).last();
  await tzListbox.waitFor({ state: 'visible', timeout: 8000 });

  const picked = await page.evaluate(() => {
    const norm = (t) => (t || '').replace(/\u202f/g, ' ').replace(/\s+/g, ' ').trim();
    const listboxes = Array.from(document.querySelectorAll(
      'ytcp-text-menu tp-yt-paper-listbox, ytcp-time-zone-picker tp-yt-paper-listbox, tp-yt-paper-listbox#paper-list'
    ));
    const listbox = listboxes[listboxes.length - 1];
    if (!listbox) return { ok: false, reason: 'listbox not found' };

    const items = Array.from(listbox.querySelectorAll('tp-yt-paper-item'));
    const scrollEl = listbox.querySelector('iron-list #items')
      || listbox.querySelector('#items')
      || listbox.querySelector('iron-list')
      || listbox;

    const scoreItem = (text) => {
      const t = norm(text);
      if (/москв/i.test(t) && /gmt\+0?3/i.test(t)) return 100;
      if (/moscow/i.test(t) && /gmt\+0?3/i.test(t)) return 100;
      if (/\(gmt\+0?3:00\).*москв/i.test(t)) return 95;
      if (/\(gmt\+0?3:00\).*moscow/i.test(t)) return 95;
      if (/москв/i.test(t)) return 90;
      if (/moscow/i.test(t)) return 90;
      if (/gmt\+0?3:00/i.test(t)) return 60;
      return 0;
    };

    const tryPick = () => {
      let best = null;
      let bestScore = 0;
      for (const item of items) {
        const text = norm(item.innerText || item.textContent);
        const s = scoreItem(text);
        if (s > bestScore) {
          bestScore = s;
          best = { text, item };
        }
      }
      if (best && bestScore >= 60) {
        best.item.scrollIntoView({ block: 'center', behavior: 'instant' });
        best.item.click();
        return { ok: true, matched: best.text, score: bestScore };
      }
      return null;
    };

    let result = tryPick();
    if (result) return result;

    const itemHeight = items[0]?.getBoundingClientRect().height || 36;
    for (let top = 0; top <= (scrollEl.scrollHeight || 8000); top += itemHeight) {
      scrollEl.scrollTop = top;
      scrollEl.dispatchEvent(new Event('scroll', { bubbles: true }));
      result = tryPick();
      if (result) return result;
    }

    return {
      ok: false,
      reason: 'Moscow GMT+3 not found',
      sample: items.slice(0, 8).map((i) => norm(i.innerText || i.textContent)),
    };
  });

  if (!picked.ok) {
    const tzOption = tzListbox
      .locator('tp-yt-paper-item')
      .filter({ hasText: /Москв|Moscow|GMT\+0?3:00/i })
      .first();
    await tzOption.waitFor({ state: 'attached', timeout: 5000 });
    await tzOption.scrollIntoViewIfNeeded().catch(() => {});
    await humanClick(page, tzOption);
    const fallbackText = await tzOption.innerText().catch(() => '');
    if (!/москв|moscow|gmt\+0?3/i.test(fallbackText)) {
      await page.screenshot({ path: 'timezone-error.png', fullPage: true }).catch(() => {});
      throw new Error(`Не найден часовой пояс Москва GMT+3. См. timezone-error.png`);
    }
    console.log(`✅ Часовой пояс установлен: ${fallbackText.trim()}`);
  } else {
    console.log(`✅ Часовой пояс установлен: ${picked.matched}`);
  }

  await tzListbox.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => {});
  await page.keyboard.press('Escape').catch(() => {});
  await page.waitForTimeout(capDelay(300));
}

// =============================================================================
// Обязательная проверка Copyright на шаге Checks (до Visibility/публикации).
// Не используем capDelay: подготовка до 60 минут, проверка до 15 минут отдельно;
// ни один из тайм-аутов не разрешает публикацию.
// =============================================================================
import {reportStage,normaliseUploadTimeouts} from './panel/task-telemetry.mjs';

export class CopyrightCheckError extends Error {
  constructor(code, message, result = {}) {
    super(message);
    this.name = 'CopyrightCheckError';
    this.code = code;
    this.retryable = false;
    this.checkResult = result;
  }
}

/** Только текст внутри секции Copyright, НЕ body/вкладка Checks целиком. */
export function classifyCopyrightStatus(text) {
  const lines = String(text || '').split(/[\r\n]+/)
    .map((s) => s.replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.!:]+$/, ''))
    .filter(Boolean);
  const claim = /^(?:claim found|claims found|copyright claim|copyright claims(?: found)?|(?:\d+ )?copyright claims? found|\d+ copyright claims?|content id claim(?: found)?|copyright[- ]protected content (?:found|detected))$/;
  const checking = /^(?:checking\b|checks running\b|copyright checks? (?:running|in progress)\b|checks? in progress\b)/;
  const claimedContent = /^claimed content (?:(?:was|has been) )?found(?: in this video)?(?:$|[.!]\s| that exceeds (?:the )?length limits\b)/;
  const protectedContent = /^copyright[- ]protected content (?:was |has been )?(?:found|detected) in (?:this|your) video(?:$|[.!]\s)/;
  if (lines.some((s) => claim.test(s) || claimedContent.test(s) || protectedContent.test(s))) return 'claim';
  // При противоречивом состоянии не разрешаем дальнейшие действия.
  if (lines.some((s) => checking.test(s))) return 'checking';
  if (lines.some((s) => /^(?:no issues found|no copyright issues found|no copyright claims found|copyright check(?:s)? complete(?:d)?[ —–:-]+no issues found)$/.test(s))) return 'clear';
  return 'unknown';
}

/** Готовность upstream: не принимаем отсутствие прогресса за завершение. */
export function classifyVideoPreparation(snapshot, copyrightState) {
  const p = snapshot.preparation || {};
  if (p.uploadPending || p.sdPending || p.checksBlocked) return 'waiting';
  if (p.uploadComplete && p.sdComplete) return 'ready';
  // Итог самой проверки — также положительное свидетельство: YouTube уже выполнил
  // требуемую обработку SD. Но явные признаки незавершённости выше имеют приоритет.
  if (snapshot.panelFound && snapshot.sectionFound && ['claim', 'clear'].includes(copyrightState)) return 'ready';
  return 'unknown';
}

async function boundedCheckRead(page, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      readCopyrightCheckState(page),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Истекло время чтения интерфейса проверки.')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Каждый вызов заново читает DOM; старые ElementHandle не сохраняются. */
export async function readCopyrightCheckState(page) {
  return page.evaluate(() => {
    const visible = (el) => !!el && el.getClientRects().length > 0
      && getComputedStyle(el).visibility !== 'hidden'
      && !el.closest('[hidden], [aria-hidden="true"]');
    const text = (el) => (el?.innerText || '').trim();
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    const dialog = [...document.querySelectorAll('ytcp-video-upload-dialog, ytcp-uploads-dialog')].find(visible);
    if (!dialog) return { panelFound: false, sectionFound: false, text: '', reason: 'Окно загрузки недоступно' };
    const isMetadata = el => !!el.closest('[contenteditable], textarea, input, h1, h2, h3, [role="heading"], #dialog-title, ytcp-video-title, ytcp-video-metadata-editor');
    const exactNegativeFooter = /^checks? complete(?:d)?[.!:]\s*claimed content (?:(?:was|has been) )?found[.!]?$/i;
    const claimInFooterLeaf = [...dialog.querySelectorAll('*')].some(el => visible(el)
      && !el.children.length && !isMetadata(el) && exactNegativeFooter.test(norm(text(el))));
    const dedicated = [...dialog.querySelectorAll('ytcp-video-upload-checks, ytcp-video-checks, ytcp-video-upload-initial-check, ytcp-video-upload-initial-checks, #checks, #checks-content, #initial-check, #initial-checks')].find(visible);
    const selectedTab = [...dialog.querySelectorAll('[aria-selected="true"], [aria-current="step"]')]
      .some((el) => /^(?:3\s*)?(?:Checks?|Initial checks?)$/i.test(norm(text(el))));
    const heading = [...dialog.querySelectorAll('h1, h2, h3, [role="heading"]')]
      .some((el) => visible(el) && /^(?:Checks?|Initial checks?)$/i.test(norm(text(el))));
    const panel = dedicated || (selectedTab || heading ? dialog : null);
    if (!panel) return { panelFound: false, sectionFound: false, claimFoundInProgress: claimInFooterLeaf, text: '', reason: 'Вкладка Initial check / Check / Checks не открылась' };

    // Сначала специализированные контейнеры. Не берём общий результат Ad suitability.
    const selectors = 'ytcp-video-upload-copyright-check, ytcp-copyright-check, #copyright, #copyright-section, #copyright-check, #copyright-checks';
    const sections = [...panel.querySelectorAll(selectors)].filter(visible);
    const semantic = [...panel.querySelectorAll('*')].filter((el) => visible(el)
      && norm(text(el)) === 'Copyright'
      && ![...el.children].some((child) => norm(text(child)) === 'Copyright'));
    for (const heading of semantic) {
      // Самый близкий контейнер со статусом и только одной тематической секцией.
      let parent = heading.parentElement;
      while (parent && parent !== panel && parent !== dialog) {
        const t = text(parent);
        if (/\bAd suitability\b|\bCommunity Guidelines\b|\bVisibility\b|\bVideo elements\b/i.test(t)) break;
        if (t.length > 5000) break;
        if (t.split('\n').some((line) => /^(?:no (?:copyright )?(?:issues|claims) found|claim found|claims found|claimed content (?:(?:was|has been) )?found|(?:\d+ )?copyright claim|checks? running|checking|copyright[- ]protected content|content id claim)/i.test(line.trim()))) {
          sections.push(parent);
          break;
        }
        parent = parent.parentElement;
      }
    }
    // Объединяем видимые секции: претензия имеет приоритет над успехом.
    const texts = [...new Set(sections.map(text))].filter((t) => t && !/\bAd suitability\b|\bCommunity Guidelines\b/i.test(t));
    // Прогресс читается отдельно от результата Copyright. В частности, "Uploading
    // 100%" не равнозначно подтверждённому Upload complete или завершению SD.
    const progressNodes = [...dialog.querySelectorAll(
      'ytcp-video-upload-progress, #upload-progress, .progress-label, .status-area, #footer, footer, [role="status"], [role="progressbar"]'
    )].filter(visible);
    const progressTexts = progressNodes.map((el) => norm(text(el)));
    // Резерв для изменённого footer: только видимые конечные подписи прогресса.
    for (const el of dialog.querySelectorAll('*')) {
      if (visible(el) && !el.children.length && !el.closest('[contenteditable], textarea, input, h1, h2, h3, [role="heading"], #dialog-title, ytcp-video-title, ytcp-video-metadata-editor') && /^(?:Uploading\b|Upload complete\b|Upload finished\b|SD processing\b|Processing SD\b|Processing complete\b|Processing finished\b|Checks? complete(?:d)?[.!:]\s*Claimed content (?:(?:was|has been) )?found[.!]?$)/i.test(norm(text(el)))) {
        progressTexts.push(norm(text(el)));
      }
    }
    const progressText = [...new Set(progressTexts)].filter(Boolean).join('\n');
    // Точный отрицательный footer текущего upload-dialog — только запрет, НЕ разрешение.
    const claimFoundInProgress = claimInFooterLeaf || progressTexts.some(t => /^checks? complete(?:d)?[.!:]\s*claimed content (?:(?:was|has been) )?found[.!]?$/i.test(t));
    const panelText = norm(text(panel));
    const blockedMessage = /checks? (?:will not|won't|cannot|can't) (?:run|start) until SD has (?:finished|completed) processing/i.test(panelText);
    const uploadComplete = /\b(?:upload complete|upload finished|upload completed|uploaded successfully)\b/i.test(progressText);
    const uploadPending = /\buploading\b(?!\s+(?:complete|completed|finished)\b)/i.test(progressText);
    const sdComplete = /\b(?:SD processing (?:complete|completed|finished)|SD (?:version )?(?:processed|ready)|processing SD (?:complete|completed|finished)|processing (?:complete|completed|finished))\b/i.test(progressText);
    const sdPending = blockedMessage || /\b(?:processing SD|SD processing)\b(?!\s+(?:complete|completed|finished)\b)|\b(?:processing up to SD|processing will begin shortly)\b/i.test(progressText);
    const disabled = sections.some((el) => el.getAttribute('aria-disabled') === 'true' || el.hasAttribute('disabled'));
    const preparation = {
      uploadPending, uploadComplete, sdPending, sdComplete,
      checksBlocked: blockedMessage || disabled,
      error: /\b(?:upload failed|upload abandoned|processing failed|processing abandoned|could not process|couldn't process)\b/i.test(progressText),
      progressText: progressText.slice(0, 4000),
    };
    return {
      panelFound: true,
      claimFoundInProgress,
      sectionFound: texts.length > 0,
      preparation,
      text: texts.join('\n').slice(0, 12000),
      reason: texts.length ? '' : 'Не найден однозначный статус в секции Copyright',
    };
  });
}

async function openChecksTab(page, timeoutMs) {
  const dialog = page.locator('ytcp-video-upload-dialog:visible, ytcp-uploads-dialog:visible').first();
  const candidates = [
    dialog.getByRole('tab', { name: /^(?:Checks?|Initial checks?)$/i }),
    dialog.locator('ytcp-button[label="Checks"], button[aria-label="Checks"], ytcp-button[label="Check"], button[aria-label="Check"], ytcp-button[label="Initial check"], button[aria-label="Initial check"]'),
    dialog.getByText(/^(?:Checks?|Initial checks?)$/i, { exact: true }),
  ];
  const deadline = performance.now() + timeoutMs;
  for (const candidate of candidates) {
    const tab = candidate.first();
    if (await tab.isVisible().catch(() => false)) {
      try {
        await tab.click({ timeout: Math.max(1, deadline - performance.now()) });
        return true;
      } catch { /* Динамический DOM: следующий локатор получает актуальный элемент. */ }
    }
    if (performance.now() >= deadline) break;
  }
  return false;
}

/** Никаких reload/goto/setInputFiles при восстановлении: та же сессия загрузки. */
export async function waitForCopyrightChecks(page, {
  timeoutMs = 15 * 60 * 1000,
  preparationTimeoutMs = 60 * 60 * 1000,
  interfaceTimeoutMs = 2 * 60 * 1000,
  pollMs = 1000,
  maxRecoveryAttempts = 3,
} = {}) {
  if (![timeoutMs, preparationTimeoutMs, interfaceTimeoutMs, pollMs].every((ms) => Number.isFinite(ms) && ms > 0)
    || !Number.isInteger(maxRecoveryAttempts) || maxRecoveryAttempts < 0) {
    throw new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED', 'Некорректные параметры ожидания проверки авторских прав.');
  }
  console.log('Ожидание полной загрузки файла и завершения обработки SD перед проверкой авторских прав...');
  const preparationDeadline = performance.now() + preparationTimeoutMs;
  let copyrightDeadline = null;
  let lastInterfaceAt = performance.now();
  let recoveries = 0;
  let readErrors = 0;
  let last = {};
  let lastState = '';
  const deadline = () => copyrightDeadline ?? preparationDeadline;
  const remaining = () => Math.max(1, Math.min(5000, deadline() - performance.now()));
  while (performance.now() < deadline()) {
    try {
      if (page.isClosed()) throw new Error('Страница браузера закрыта.');
      last = { ...(await boundedCheckRead(page, remaining())),
        phase: copyrightDeadline === null ? 'preparing' : 'copyright' };
      readErrors = 0;
      if (performance.now() >= deadline()) break;
      const state = last.claimFoundInProgress ? 'claim' : (last.sectionFound ? classifyCopyrightStatus(last.text) : 'unknown');
      const preparation = classifyVideoPreparation(last, state);
      last = { ...last, phase: copyrightDeadline === null ? 'preparing' : 'copyright' };
      if (last.preparation?.error) {
        throw new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED',
          'YouTube сообщил об ошибке загрузки или обработки видео. Дальнейшая обработка видео приостановлена.', last);
      }
      if (last.claimFoundInProgress || (last.panelFound && last.sectionFound)) lastInterfaceAt = performance.now();
      else if (performance.now() - lastInterfaceAt >= interfaceTimeoutMs) {
        throw new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED',
          'Не удалось прочитать вкладку Initial check / Check / Checks и результат Copyright. Дальнейшая обработка видео приостановлена.', last);
      }
      // Подтверждённая претензия всегда запрещает дальнейшую публикацию,
      // в том числе если интерфейс ещё показывает старый прогресс загрузки.
      if (state === 'claim') return { ...last, state };
      if (preparation === 'ready') {
        if (copyrightDeadline === null) {
          copyrightDeadline = performance.now() + timeoutMs;
          reportStage('Проверка авторских прав');
          console.log('Подготовка видео подтверждена. Начата проверка авторских прав; ожидаем окончательный результат YouTube.');
        }
        last.phase = 'copyright';
        if (state === 'clear') {
          console.log('Проверка завершена: претензий по авторским правам не обнаружено. Продолжаем загрузку.');
          return { ...last, state };
        }
      }
      const logState = preparation !== 'ready' ? `preparing:${preparation}` : `copyright:${state}`;
      if (logState !== lastState) {
        console.log(preparation !== 'ready'
          ? 'Загрузка файла или обработка SD ещё не завершена либо её завершение пока не подтверждено. Публикация запрещена.'
          : `[Проверка авторских прав] ${state === 'checking' ? 'Проверка ещё выполняется.' : 'Результат пока не определён.'}`);
        lastState = logState;
      }
      if (!last.panelFound && recoveries < maxRecoveryAttempts) {
        recoveries++;
        console.log(`Восстановление вкладки Initial check / Check / Checks: попытка ${recoveries}/${maxRecoveryAttempts}.`);
        await openChecksTab(page, remaining());
      }
    } catch (error) {
      if (error instanceof CopyrightCheckError) throw error;
      last = { ...last, readError: error.message };
      readErrors++;
      console.error(`Ошибка чтения проверки авторских прав: ${error.message}`);
      if (page.isClosed() || readErrors > maxRecoveryAttempts) {
        throw new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED',
          'Не удалось определить результат проверки авторских прав из-за ошибки браузера. Дальнейшая обработка видео приостановлена.', last);
      }
    }
    await sleepRaw(Math.min(pollMs, Math.max(0, deadline() - performance.now())));
  }
  throw new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED', copyrightDeadline === null
    ? 'Загрузка файла или обработка SD превысила установленное время ожидания. Проверка авторских прав не подтверждена. Дальнейшая обработка видео приостановлена.'
    : 'Проверка авторских прав превысила установленное время ожидания. Дальнейшая обработка видео приостановлена.', last);
}

/** Только явно названная отмена загрузки; Close/общий Cancel не означают отмену. */
export async function cancelClaimedUpload(page) {
  const dialog = page.locator('ytcp-video-upload-dialog:visible, ytcp-uploads-dialog:visible').first();
  const cancelName = /^(?:Cancel upload|Cancel uploading|Discard upload)$/i;
  const candidates = [
    dialog.getByRole('button', { name: cancelName }),
    dialog.locator('ytcp-button').filter({ hasText: cancelName }),
    dialog.locator('[aria-label="Cancel upload"], ytcp-button[label="Cancel upload"]'),
  ];
  for (const candidate of candidates) {
    const button = candidate.first();
    try {
      if (!(await button.isVisible()) || !(await button.isEnabled())
        || await button.getAttribute('disabled') !== null || await button.getAttribute('aria-disabled') === 'true') continue;
      await button.click({ timeout: 2500 });
      // Некоторые версии Studio требуют подтверждения явно названной отмены.
      const confirmation = page.locator('ytcp-confirmation-dialog, [role="alertdialog"]')
        .filter({ hasText: /cancel upload|discard upload|discard.*video|stop uploading/i }).last();
      if (await confirmation.waitFor({ state: 'visible', timeout: 1500 }).then(() => true, () => false)) {
        const confirm = confirmation.getByRole('button', { name: /^(?:Cancel upload|Discard upload|Discard)$/i }).first();
        await confirm.click({ timeout: 2500 });
      }
      const closed = await dialog.waitFor({ state: 'hidden', timeout: 3000 }).then(() => true, () => false);
      console.log(closed
        ? 'Отмена загрузки подтверждена закрытием окна. Публикация не выполнялась.'
        : 'Команда отмены загрузки отправлена, но завершение отмены не подтверждено. Публикация не выполняется.');
      return closed;
    } catch (error) {
      console.error(`Не удалось подтвердить отмену загрузки: ${error.message}`);
      return false; // Не повторяем уже отправленную команду.
    }
  }
  console.log('Команда отмены загрузки недоступна. Дальнейшие действия по публикации не выполняются; видео может остаться черновиком в YouTube Studio.');
  return false;
}

/** Закрытие через X, без навигации/Discard/Delete. Ограниченное ожидание динамического UI. */
export async function leaveClaimedVideoAsDraft(page, { timeoutMs = 6000 } = {}) {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - performance.now());
  const read = promise => publicationRead(promise, remaining());
  const dialog = page.locator('ytcp-video-upload-dialog:visible, ytcp-uploads-dialog:visible').first();
  // Не принимаем уход со страницы за сохранение черновика. Native beforeunload
  // отклоняется, иначе Playwright может ждать его до тайм-аута команды.
  const onDialog = async nativeDialog => {
    console.log(nativeDialog.type() === 'beforeunload'
      ? 'YouTube запросил уход со страницы при закрытии черновика. Переход отменён; публикация не выполняется.'
      : 'При закрытии черновика появился браузерный диалог. Он отклонён; публикация не выполняется.');
    await nativeDialog.dismiss().catch(() => {});
  };
  page.on('dialog', onDialog);
  try {
    if (!(await read(dialog.isVisible()))) {
      console.log('Окно загрузки уже закрыто. Публикация видео с Claim не выполняется.');
      return !page.isClosed();
    }
    const candidates = [
      dialog.locator('#close-button:visible, #close-icon-button:visible, #close-icon:visible').first(),
      dialog.getByRole('button', { name: /^(?:Close|Close dialog|Close upload dialog|Закрыть|×|✕)$/i }).first(),
      dialog.locator('ytcp-icon-button[icon="yt-sys-icons:close"]:visible, ytcp-icon-button[icon="icons:close"]:visible, ytcp-icon-button[icon="close"]:visible, tp-yt-paper-icon-button[icon="icons:close"]:visible, button[aria-label="Close"]:visible, ytcp-icon-button[aria-label="Close"]:visible, ytcp-icon-button[title="Close"]:visible').first(),
    ];
    let clicked = false;
    while (performance.now() < deadline && !page.isClosed()) {
      if (!(await read(dialog.isVisible()))) return true;
      if (!clicked) {
        for (const button of candidates) {
          if (!(await read(button.isVisible())) || !(await read(button.isEnabled()))
            || await read(button.getAttribute('disabled')) !== null || await read(button.getAttribute('aria-disabled')) === 'true') continue;
          console.log('Обнаружена претензия. Нажимаем крестик окна загрузки, оставляем видео в черновиках.');
          // Один клик X: неопределённый исход не разрешает повторные нажатия.
          clicked = true;
          try { await button.click({ timeout: Math.min(2500, remaining()) }); }
          catch (error) {
            if (!(await read(dialog.isVisible()))) return true;
            throw error;
          }
          break;
        }
      } else {
        const prompt = page.locator('ytcp-confirmation-dialog:visible, ytcp-dialog:visible, [role="alertdialog"]:visible, [role="dialog"]:visible')
          .filter({ hasText: /(?:save|keep).{0,35}(?:as )?draft/i }).last();
        if (await read(prompt.isVisible())) {
          const save = prompt.getByRole('button', { name: /^(?:Save|Save draft|Save as draft|Save and close|Keep draft)$/i }).first();
          if (await read(save.isVisible()) && await read(save.isEnabled())) {
            await save.click({ timeout: Math.min(2500, remaining()) });
            // Не повторяем сохранение при медленном ответе сервера.
            const closed = await dialog.waitFor({ state: 'hidden', timeout: remaining() }).then(() => true, () => false);
            console.log(closed ? 'Окно черновика закрыто.' : 'Сохранение черновика нажато, но закрытие окна не подтверждено.');
            return closed;
          }
        }
      }
      const closed = await dialog.waitFor({ state: 'hidden', timeout: Math.min(150, remaining()) }).then(() => true, () => false);
      if (closed) {
        console.log('Окно загрузки закрыто без публикации. Переходим к доступной замене.');
        return true;
      }
    }
    console.log(clicked
      ? 'Крестик нажат, но закрытие окна не подтверждено. Статистика до замены не открывается; профиль будет закрыт.'
      : 'Не найден доступный крестик окна загрузки. Видео с Claim не публикуется; профиль будет закрыт.');
    return false;
  } catch (error) {
    console.error('Не удалось закрыть окно загрузки с сохранением черновика: ' + error.message);
    return false;
  } finally {
    page.off('dialog', onDialog);
  }
}

export async function requireCopyrightClearance(page, options) {
  const result = await waitForCopyrightChecks(page, options);
  if (result.state === 'claim') {
    console.error('Обнаружена претензия по авторским правам. Дальнейшая обработка видео остановлена.');
    result.cancelled = false; // 2.5.2: не отменяем/не удаляем видео, сохраняем черновик.
    result.draftClosed = await leaveClaimedVideoAsDraft(page);
    throw new CopyrightCheckError('COPYRIGHT_CLAIM',
      'Обнаружена претензия по авторским правам. Дальнейшая обработка видео остановлена.', result);
  }
  return result;
}

// Publish anyway относится только к уже проверенному текущему файлу.
// Разрешение живёт в локальной uploadVideo, не переносится между загрузками.
function hasCopyrightClearance(result) {
  return result?.state === 'clear' && result.sectionFound === true
    && result.phase === 'copyright' && classifyCopyrightStatus(result.text) === 'clear'
    && classifyVideoPreparation(result, 'clear') === 'ready';
}

const PENDING_CHECKS_TITLE = /^We['’]re still checking your content$/i;
const SUCCESS_TITLE = /^(?:Video (?:published|scheduled|uploaded)|Your video has been (?:published|scheduled)|Видео (?:опубликовано|запланировано|загружено)|Vídeo (?:publicado|programado|subido))!?$/i;
const CONFIRMATION_ANCESTOR = 'xpath=ancestor::*[@role="dialog" or @role="alertdialog" or self::dialog or self::ytcp-dialog or self::ytcp-confirmation-dialog or self::tp-yt-paper-dialog][1]';

function publicationUnresolved(message, details = {}) {
  return new CopyrightCheckError('COPYRIGHT_CHECK_UNRESOLVED', message, {
    phase: 'publication', state: 'unknown', ...details,
  });
}

// Ограничиваем только чтение. Отложенное завершение чтения не может отправить клик.
async function publicationRead(promise, timeoutMs) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(publicationUnresolved('Истекло время чтения интерфейса публикации. Повторная загрузка запрещена.')), Math.max(1, timeoutMs));
    })]);
  } finally { clearTimeout(timer); }
}

async function publicationDialogFor(page, title, read, success = false) {
  const xpath = success
    ? 'xpath=ancestor::*[@role="dialog" or @role="alertdialog" or self::dialog or self::ytcp-dialog or self::tp-yt-paper-dialog or self::ytcp-video-share-dialog or self::ytcp-video-upload-success-dialog or self::ytcp-video-upload-share-dialog][1]'
    : CONFIRMATION_ANCESTOR;
  const nearest = title.locator(xpath);
  if (await read(nearest.count()) === 1 && await read(nearest.isVisible())) return nearest;
  // XPath не пересекает shadow-root; роли/has локаторы Playwright пересекают открытый Shadow DOM.
  const candidates = [page.getByRole('alertdialog').filter({ has: title }),
    page.getByRole('dialog').filter({ has: title }),
    page.locator('ytcp-confirmation-dialog, ytcp-dialog, tp-yt-paper-dialog, dialog, ytcp-video-share-dialog, ytcp-video-upload-success-dialog, ytcp-video-upload-share-dialog, [aria-modal="true"]').filter({ has: title })];
  for (const candidate of candidates) {
    for (let i = await read(candidate.count()) - 1; i >= 0; i--) {
      if (await read(candidate.nth(i).isVisible())) return candidate.nth(i);
    }
  }
  return null;
}

// getByText/Locator проходят открытый Shadow DOM, а Element.closest — нет.
// Проверяем заголовок через границы shadow-root и не принимаем пользовательский textbox.
async function isPublicationResultTitle(title, dialog, read) {
  const context = await read(title.evaluate((el) => {
    let current = el, heading = false, editable = false;
    while (current) {
      if (current.nodeType === 1) {
        if (current.isContentEditable || current.matches('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"]')) editable = true;
        if (current.matches('h1,h2,h3,[role="heading"],#title,#dialog-title,[slot="title"]')) heading = true;
      }
      current = current.parentElement || current.getRootNode()?.host || null;
    }
    return { heading, editable };
  }));
  if (context.editable) return false;
  if (context.heading) return true;
  // Вариант Studio со скриншота: простой div-заголовок в окне Share a link.
  // Одного Video published где-либо на странице недостаточно: нужны видимые
  // поля результата, действительная ссылка YouTube и доступная команда Close.
  const labels = dialog.getByText(/^(?:Share a link|Video link)$/i, { exact: true });
  let hasLabel = false;
  for (let i = 0; i < await read(labels.count()); i++) if (await read(labels.nth(i).isVisible())) { hasLabel = true; break; }
  if (!hasLabel) return false;
  const links = dialog.locator('a[href], input[value], textarea');
  let hasVideoLink = false;
  for (let i = 0; i < await read(links.count()); i++) {
    const link = links.nth(i);
    if (!(await read(link.isVisible()))) continue;
    const value = await read(link.evaluate(el => el.getAttribute('href') || el.value || ''));
    try {
      const url = new URL(value);
      if (url.protocol === 'https:' && ((/^(?:www\.)?youtube\.com$/i.test(url.hostname)
        && (/^\/shorts\/[A-Za-z0-9_-]+/.test(url.pathname) || (url.pathname === '/watch' && url.searchParams.has('v'))))
        || (url.hostname === 'youtu.be' && /^\/[A-Za-z0-9_-]+/.test(url.pathname)))) { hasVideoLink = true; break; }
    } catch { /* Не ссылка результата YouTube. */ }
  }
  if (!hasVideoLink) return false;
  const close = dialog.getByRole('button', { name: /^(?:Close|Закрыть|Cerrar)$/i, exact: true })
    .or(dialog.locator('ytcp-button[label="Close"], ytcp-button[label="Закрыть"], ytcp-button[label="Cerrar"]'));
  for (let i = 0; i < await read(close.count()); i++) {
    const button = close.nth(i);
    if (await read(button.isVisible()) && await read(button.isEnabled())
      && await read(button.getAttribute('disabled')) === null && await read(button.getAttribute('aria-disabled')) !== 'true') return true;
  }
  return false;
}

export async function handlePendingChecksConfirmation(page, copyrightResult, options = {}) {
  try { return await handlePendingChecksConfirmationImpl(page, copyrightResult, options); }
  catch (error) {
    if (error instanceof CopyrightCheckError) throw error;
    throw publicationUnresolved(`Не удалось прочитать окно Publish anyway: ${error.message}. Публикация приостановлена.`);
  }
}

/** Только узнаваемое предупреждение Studio, точная кнопка и подтверждённый Copyright. */
async function handlePendingChecksConfirmationImpl(page, copyrightResult, {
  alreadyHandled = false, timeoutMs = 5000, waitForHidden = true,
} = {}) {
  const deadline = performance.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - performance.now());
  const read = (promise) => publicationRead(promise, remaining());
  const headings = page.getByText(PENDING_CHECKS_TITLE, { exact: true });
  const visible = [];
  for (let i = 0; i < await read(headings.count()); i++) {
    if (await read(headings.nth(i).isVisible())) visible.push(headings.nth(i));
  }
  if (!visible.length) return { handled: false };
  if (!hasCopyrightClearance(copyrightResult)) {
    throw publicationUnresolved('Publish anyway не нажат: успешная проверка Copyright текущего видео не подтверждена.');
  }
  if (alreadyHandled || visible.length !== 1) {
    throw publicationUnresolved('Повторное или неоднозначное окно Publish anyway. Публикация приостановлена; повторный клик запрещён.');
  }
  const dialog = await publicationDialogFor(page, visible[0], read);
  if (!dialog) {
    throw publicationUnresolved('Не удалось определить окно подтверждения Publish anyway. Публикация приостановлена.');
  }
  try {
    // Если Copyright всё ещё виден, его новый отрицательный/промежуточный статус
    // запрещает опираться на прежний успех. Скрытую вкладку не открываем поверх окна.
    const fresh = await boundedCheckRead(page, Math.min(remaining(), 5000));
    if (fresh.sectionFound || fresh.claimFoundInProgress) {
      const state = fresh.claimFoundInProgress ? 'claim' : classifyCopyrightStatus(fresh.text);
      if (state === 'claim') {
        const draftClosed = await leaveClaimedVideoAsDraft(page);
        throw new CopyrightCheckError('COPYRIGHT_CLAIM',
          'Обнаружена претензия по авторским правам перед Publish anyway. Дальнейшая обработка видео остановлена.',
          { ...fresh, state, cancelled: false, draftClosed });
      }
      if (state !== 'clear' || classifyVideoPreparation(fresh, state) !== 'ready') {
        throw publicationUnresolved('Publish anyway не нажат: текущий видимый результат Copyright больше не подтверждает успешную проверку.', fresh);
      }
    }
    const name = /^Publish anyway$/i;
    const candidates = [
      dialog.getByRole('button', { name, exact: true }),
      dialog.locator('ytcp-button[label="Publish anyway"], button[aria-label="Publish anyway"], [role="button"][aria-label="Publish anyway"]'),
      dialog.locator('ytcp-button, tp-yt-paper-button').filter({ hasText: name }),
    ];
    while (performance.now() < deadline) {
      for (const candidate of candidates) {
        for (let i = 0; i < await read(candidate.count()); i++) {
          const button = candidate.nth(i);
          if (!(await read(button.isVisible())) || !(await read(button.isEnabled()))
            || await read(button.getAttribute('disabled')) !== null || await read(button.getAttribute('aria-disabled')) === 'true') continue;
          if (performance.now() >= deadline) throw publicationUnresolved('Истекло время поиска Publish anyway. Клик не отправлен.');
          console.log('Copyright: претензий не обнаружено. Остальные проверки YouTube ещё идут — нажимаем Publish anyway.');
          // Не force/координаты/JS. После отправки не повторяем клик даже при ошибке.
          await button.click({ timeout: remaining() });
          if (waitForHidden) {
            await dialog.waitFor({ state: 'hidden', timeout: remaining() });
            console.log('Окно Publish anyway закрыто.');
          } else {
            console.log('Publish anyway нажат. Отдельное подтверждение публикации не ожидается.');
          }
          return { handled: true };
        }
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(100, remaining())));
    }
    throw publicationUnresolved('Кнопка Publish anyway недоступна. Публикация не подтверждена; дальнейшая обработка приостановлена.');
  } catch (error) {
    if (error instanceof CopyrightCheckError) throw error;
    throw publicationUnresolved(`Не удалось подтвердить действие Publish anyway: ${error.message}. Повторный клик и повторная загрузка запрещены.`);
  }
}

/** Upload complete — это НЕ подтверждение публикации и не закрывает предупреждение. */
export async function waitForPublicationConfirmation(page, copyrightResult, {
  timeoutMs = 100000, dialogTimeoutMs = 5000, pollMs = 200,
} = {}) {
  if (!hasCopyrightClearance(copyrightResult)) {
    throw publicationUnresolved('Публикация не подтверждена: отсутствует успешная проверка Copyright текущего видео.');
  }
  const deadline = performance.now() + timeoutMs;
  const read = (promise) => publicationRead(promise, Math.max(1, Math.min(5000, deadline - performance.now())));
  let handled = false;
  let lastProgress = '';
  try {
    while (performance.now() < deadline) {
      if (page.isClosed()) throw new Error('Страница браузера закрыта.');
      const confirmation = await handlePendingChecksConfirmation(page, copyrightResult, {
        alreadyHandled: handled, timeoutMs: Math.max(1, Math.min(dialogTimeoutMs, deadline - performance.now())),
      });
      if (confirmation.handled) {
        handled = true;
        continue;
      }
      // Только отдельный результат Video published/Video scheduled, не кнопка X
      // исходного окна загрузки и не старый footer Upload complete/Processing.
      // Некоторые варианты Studio размещают итоговое окно во фрейме.
      for (const root of page.frames()) {
        const successes = root.getByText(SUCCESS_TITLE, { exact: true });
        for (let i = 0; i < await read(successes.count()); i++) {
          const title = successes.nth(i);
          if (!(await read(title.isVisible()))) continue;
          const dialog = await publicationDialogFor(root, title, read, true);
          if (!dialog || !(await isPublicationResultTitle(title, dialog, read))) continue;
          console.log('YouTube подтвердил результат публикации/планирования видео. Окно Video published/Video scheduled распознано; переходим к исходному сбору статистики.');
          const closeName = /^(?:Close|Закрыть|Cerrar)$/i;
          const closeCandidates = [dialog.getByRole('button', { name: closeName, exact: true }),
            dialog.locator('ytcp-button[label="Close"], ytcp-button[label="Закрыть"], ytcp-button[label="Cerrar"]'),
            dialog.locator('ytcp-button, tp-yt-paper-button').filter({ hasText: closeName })];
          let closeAttempted = false;
          for (const candidate of closeCandidates) {
            for (let j = 0; j < await read(candidate.count()); j++) {
              const button = candidate.nth(j);
              if (!(await read(button.isVisible())) || !(await read(button.isEnabled()))
                || await read(button.getAttribute('disabled')) !== null || await read(button.getAttribute('aria-disabled')) === 'true') continue;
              closeAttempted = true;
              await button.click({ timeout: Math.max(1, Math.min(3000, deadline - performance.now())) }).catch((error) => {
                console.log(`Публикация подтверждена, но окно результата не удалось закрыть: ${error.message}. Повторная публикация не выполняется.`);
              });
              break;
            }
            if (closeAttempted) break;
          }
          return { published: true, publishAnywayClicked: handled };
        }
      }
      const progress = await page.locator('ytcp-video-upload-progress, .progress-label, .status-area').first().innerText({ timeout: Math.max(1, Math.min(1000, deadline - performance.now())) }).catch(() => '');
      if (progress && progress !== lastProgress) {
        console.log(`[Прогресс загрузки]: ${progress}. Ожидаем отдельного подтверждения публикации.`);
        lastProgress = progress;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - performance.now()))));
    }
    throw publicationUnresolved('Не получено подтверждение публикации от YouTube за установленное время. Дальнейшая обработка приостановлена; автоматическая повторная загрузка запрещена.');
  } catch (error) {
    if (error instanceof CopyrightCheckError) throw error;
    throw publicationUnresolved(`Не удалось определить результат публикации: ${error.message}. Автоматическая повторная загрузка запрещена.`);
  }
}

/** 2.5.1: завершение по клику. Video published/scheduled не ожидается.
 * Publish anyway обрабатывается во время обязательной паузы перед статистикой.
 */
export async function finishPublicationByClick(page, copyrightResult, {
  settleMs = 10000, pollMs = 200, dialogTimeoutMs = 2000,
} = {}) {
  if (!hasCopyrightClearance(copyrightResult)) {
    throw publicationUnresolved('Продолжение после Publish запрещено: нет успешной проверки Copyright текущего видео.');
  }
  for (const value of [settleMs, pollMs, dialogTimeoutMs]) {
    if (!Number.isFinite(value) || value <= 0 || value > 86400000) throw new Error('Некорректный интервал ожидания после Publish.');
  }
  let deadline = performance.now() + settleMs;
  let handled = false;
  console.log('Кнопка публикации нажата. Отдельное подтверждение YouTube не ожидается. Ожидание 10 секунд перед сбором статистики.');
  reportStage('Ожидание 10 секунд', 'Завершение по клику, без отдельного подтверждения YouTube');
  while (performance.now() < deadline) {
    if (page.isClosed()) throw publicationUnresolved('Браузер закрыт после Publish. Статистику собрать невозможно; повторная отправка запрещена.');
    const confirmation = handled ? { handled: false } : await handlePendingChecksConfirmation(page, copyrightResult, {
      waitForHidden: false, timeoutMs: dialogTimeoutMs,
    });
    if (confirmation.handled) {
      handled = true;
      deadline = performance.now() + settleMs;
      console.log('Ожидание 10 секунд после Publish anyway перед сбором статистики.');
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(pollMs, Math.max(1, deadline - performance.now()))));
  }
  return { publicationClickAccepted: true, publicationConfirmed: false,
    statisticsDelayCompleted: true, publishAnywayClicked: handled };
}

export class UploadInterfaceError extends Error {
  constructor(message) { super(message); this.name='UploadInterfaceError'; this.code='UPLOAD_INTERFACE_UNRESOLVED'; this.retryable=false; this.checkResult={phase:'file-selection',state:'unknown'}; }
}

/** Реальные 10000 мс: не capDelay и не блокирующий sleep. */
export async function waitForUploadFileSelectionDelay() {
  console.log('Ожидание 10 секунд после перехода на страницу загрузки перед выбором файла.');
  await new Promise((resolve)=>setTimeout(resolve,10000));
}

async function uploadRead(promise, ms) {
  let timer;
  try {return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new UploadInterfaceError('Истекло время чтения окна загрузки. Проверьте соединение/прокси; повторная отправка файла не выполняется.')),Math.max(1,ms));})]);}
  finally {clearTimeout(timer);}
}
async function firstReadyUploadControl(page,kind,ms) {
  const names={select:/^(?:Select files|Выбрать файлы|Seleccionar archivos)$/i,create:/^(?:Create|Создать|Crear)$/i,upload:/^(?:Upload videos|Добавить видео|Subir vídeos)$/i};
  for(const frame of page.frames()) {
    const candidates=kind==='create'?[frame.getByRole('button',{name:names.create,exact:true}),frame.locator('#create-icon, ytcp-button[label="Create"], button[aria-label="Create"]')]
      :kind==='upload'?[frame.getByRole('menuitem',{name:names.upload,exact:true}),frame.locator('#upload-item, ytcp-text-menu-item').filter({hasText:names.upload})]
      :[frame.getByRole('button',{name:names.select,exact:true}),frame.locator('ytcp-button[label="Select files"], #select-files-button'),frame.locator('ytcp-button, tp-yt-paper-button').filter({hasText:names.select})];
    for(const candidate of candidates)for(let i=0;i<await uploadRead(candidate.count(),ms);i++){
      const control=candidate.nth(i);
      if(await uploadRead(control.isVisible(),ms) && await uploadRead(control.isEnabled(),ms)
        && await uploadRead(control.getAttribute('disabled'),ms)===null && await uploadRead(control.getAttribute('aria-disabled'),ms)!=='true')return control;
    }
  }
  return null;
}
async function findUploadInput(page,ms) {
  for(const frame of page.frames()) {
    for(const selector of ['ytcp-uploads-dialog input[type="file"], ytcp-video-upload-dialog input[type="file"]','input[type="file"]']){
      const inputs=frame.locator(selector);
      for(let i=0;i<await uploadRead(inputs.count(),ms);i++){
        const input=inputs.nth(i);const accept=await uploadRead(input.getAttribute('accept'),ms)||'';
        if(/image/i.test(accept)&&!/video/i.test(accept))continue;
        if(await uploadRead(input.getAttribute('disabled'),ms)!==null)continue;
        return input; // hidden file-input — нормальный способ передачи файла в Studio.
      }
    }
  }
  return null;
}
async function uploadDialogVisible(page,ms) {
  for(const frame of page.frames()){
    const dialogs=frame.locator('ytcp-uploads-dialog, ytcp-video-upload-dialog, [role="dialog"]').filter({hasText:/Upload videos|Drag and drop video files|Select files|Выбрать файлы/i});
    for(let i=0;i<await uploadRead(dialogs.count(),ms);i++)if(await uploadRead(dialogs.nth(i).isVisible(),ms))return true;
  }
  return false;
}
async function setVideoFiles(page,target,file,{chooser=false,timeoutMs=30000}={}) {
  try {
    if(chooser)await target.setFiles(file,{timeout:timeoutMs});
    else await target.setInputFiles(file,{timeout:timeoutMs});
  }catch(error){
    if(!/larger than 100Mb|transfer files/i.test(error.message))throw error;
    console.log('Файл тяжелее лимита передачи Playwright. Передаём путь через CDP в реальный найденный file-input.');
    const element=chooser?target.element():await target.elementHandle({timeout:timeoutMs});
    if(!element)throw new UploadInterfaceError('Реальное поле выбора файла исчезло. CDP-передача не выполнялась.');
    const marker=`checks-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    let session;
    try{
      await element.evaluate((el,id)=>el.setAttribute('data-checks-upload-input',id),marker);
      const owner=await element.ownerFrame();session=await page.context().newCDPSession(owner||page);
      const {root}=await uploadRead(session.send('DOM.getDocument',{depth:-1,pierce:true}),timeoutMs);
      const pending=[root];let backendNodeId;
      while(pending.length){const node=pending.pop();const attrs=node.attributes||[];
        for(let i=0;i<attrs.length;i+=2)if(attrs[i]==='data-checks-upload-input'&&attrs[i+1]===marker)backendNodeId=node.backendNodeId;
        pending.push(...(node.children||[]),...(node.shadowRoots||[]));if(node.contentDocument)pending.push(node.contentDocument);
      }
      if(!backendNodeId)throw new UploadInterfaceError('CDP не нашёл подтверждённое поле файла. Повторная отправка запрещена.');
      await uploadRead(session.send('DOM.setFileInputFiles',{files:[file],backendNodeId}),timeoutMs);
      console.log('Тяжёлый файл передан через CDP. Ожидаем дальнейших этапов YouTube.');
    }finally{
      await element.evaluate(el=>el.removeAttribute('data-checks-upload-input')).catch(()=>{});
      if(session)await session.detach().catch(()=>{});
    }
  }
}

/** Тот же профиль/CDP. Не открывает Create поверх уже открытого Upload videos. */
export async function selectVideoFileForUpload(page,file,{
  timeoutMs=60000,chooserTimeoutMs=10000,pollMs=250,maxRecoveryAttempts=2,
}={}) {
  const deadline=performance.now()+timeoutMs;
  const remaining=()=>Math.max(1,deadline-performance.now());
  const readMs=()=>Math.min(3000,remaining());
  let createAttempts=0,selectAttempts=0,lastRecovery=0,chooser=null;
  const onChooser=(value)=>{chooser=value;};page.on('filechooser',onChooser);
  try{
    console.log('Ожидаем готовности выбора файла до 60 секунд. Уже открытое окно загрузки повторно не открываем.');
    while(performance.now()<deadline){
      if(page.isClosed())throw new UploadInterfaceError('Страница загрузки закрыта. Файл повторно не отправляется.');
      if(chooser){await setVideoFiles(page,chooser,file,{chooser:true,timeoutMs:remaining()});return {method:'filechooser'};}
      const input=await findUploadInput(page,readMs());
      if(input){await setVideoFiles(page,input,file,{timeoutMs:remaining()});console.log('Файл передан найденному полю загрузки.');return {method:'input'};}
      const select=await firstReadyUploadControl(page,'select',readMs());
      if(select && selectAttempts<maxRecoveryAttempts && (selectAttempts===0||performance.now()-lastRecovery>=chooserTimeoutMs)){
        selectAttempts++;lastRecovery=performance.now();
        reportStage('Резерв выбора файла','Select files');
        console.log(`Окно Upload videos уже открыто. Нажимаем Select files (${selectAttempts}/${maxRecoveryAttempts}).`);
        await select.click({timeout:Math.min(5000,remaining())}).catch(error=>console.log('Select files пока недоступна; повторно читаем текущее окно: '+error.message));
      }else if(!select && !(await uploadDialogVisible(page,readMs())) && createAttempts<maxRecoveryAttempts
        && (createAttempts===0||performance.now()-lastRecovery>=chooserTimeoutMs)){
        const create=await firstReadyUploadControl(page,'create',readMs());
        if(create){
          createAttempts++;lastRecovery=performance.now();
          reportStage('Резерв выбора файла','Create → Upload videos');
          console.log(`Окно загрузки не открыто. Резерв: Create → Upload videos (${createAttempts}/${maxRecoveryAttempts}).`);
          await create.click({timeout:Math.min(5000,remaining())}).catch(error=>console.log('Create пока недоступна; проверяем текущее меню: '+error.message));
          const menuDeadline=Math.min(deadline,performance.now()+10000);
          let opened=false;
          while(performance.now()<menuDeadline){
            const upload=await firstReadyUploadControl(page,'upload',readMs());
            if(upload){await upload.click({timeout:Math.min(5000,remaining())});opened=true;break;}
            if(await findUploadInput(page,readMs())||await uploadDialogVisible(page,readMs())){opened=true;break;}
            await new Promise(r=>setTimeout(r,Math.min(pollMs,remaining())));
          }
          if(!opened)console.log('Меню Upload videos пока не готово. Продолжаем ожидание в текущем профиле.');
        }
      }
      await new Promise(r=>setTimeout(r,Math.min(pollMs,remaining())));
    }
    throw new UploadInterfaceError('Не удалось выбрать файл в YouTube за 60 секунд. Проверьте прокси/соединение и доступность Select files. Задание остановлено без повторной отправки файла.');
  }catch(error){
    if(error instanceof UploadInterfaceError)throw error;
    throw new UploadInterfaceError(`Ошибка интерфейса выбора файла: ${error.message}. Автоматическая повторная отправка запрещена.`);
  }finally{page.off('filechooser',onChooser);}
}

/**
 * Функция загрузки и планирования Shorts на YouTube (С чистыми CSS-селекторами)
 * @param {object} page - Объект страницы Playwright
 * @param {object} videoToUpload - Объект с данными видео { file: "...", title: "..." }
 * @param {string} videosDir - Корневая папка с видеороликами
 * @param {string|null} scheduledTime - Время планирования в формате "DD.MM.YYYY HH:MM" (если null — публикует сразу)
 */
export async function uploadVideo(page, videoToUpload, videosDir, scheduledTime = null, timeouts = {}) {
  try{return await uploadVideoImpl(page,videoToUpload,videosDir,scheduledTime,normaliseUploadTimeouts(timeouts));}
  catch(error){reportStage('Ошибка',error.message);if(error.retryable===false||error.message==='BAN_DETECTED')throw error;
    const wrapped=new Error('Результат загрузки не подтверждён. Повторная отправка запрещена: '+error.message);wrapped.code='UPLOAD_RESULT_UNRESOLVED';wrapped.retryable=false;wrapped.checkResult={state:'unknown',phase:'upload'};throw wrapped;}
}
async function uploadVideoImpl(page, videoToUpload, videosDir, scheduledTime = null, timeouts = {}) {
  // Высчитываем точный абсолютный путь к видеофайлу на ПК
  const absoluteVideoPath = path.isAbsolute(videoToUpload.file) 
    ? videoToUpload.file 
    : path.join(videosDir, videoToUpload.file);

  if (!fs.existsSync(absoluteVideoPath)) {
    throw new Error(`Файл не найден по пути: ${absoluteVideoPath}`);
  }

  reportStage('Открытие загрузки');
  console.log(`[Робот] Перехожу по прямой ссылке загрузки https://www.youtube.com/upload ...`);
  await page.goto('https://www.youtube.com/upload', { waitUntil: 'domcontentloaded' }).catch(() => {});
  await waitForUploadFileSelectionDelay();

  // Проверяем, не вылетела ли собака-ошибка интерфейса
  let checkText = await page.innerText('body').catch(() => '');
  if (checkText.toLowerCase().includes('something went wrong')) {
    console.log('⚠️ Ютуб выдал ошибку интерфейса. Перезагружаю страницу...');
    await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    await waitForUploadFileSelectionDelay();
    await new Promise(r => setTimeout(r, capDelay(1000)));
  }

  if (page.url().includes('disabled') || page.url().includes('banned')) {
    throw new Error('BAN_DETECTED');
  }

  reportStage('Выбор файла');
  await selectVideoFileForUpload(page, absoluteVideoPath,{timeoutMs:timeouts.fileSelectionMs||60000});
  reportStage('Загрузка');

  console.log(`[Робот] Ожидаю загрузку модального окна и ищу поле заголовка...`);
  
  const titleSelectors = [
    '#textbox[local-id="title-textbox"]',
    '#title-textarea #textbox',
    'ytcp-video-title #textbox',
    'ytcp-social-suggestions-textbox div#textbox',
    'ytcp-video-metadata-editor div[contenteditable="true"]',
    'div[contenteditable="true"][aria-label*="название"]',
    'div[contenteditable="true"][aria-label*="Title"]',
    'div[contenteditable="true"][aria-label*="Título"]'
  ];
  let titleField = null;
  const maxWaitTitle = 40000; 
  const startTitleTime = Date.now();
  while (!titleField && (Date.now() - startTitleTime < maxWaitTitle)) {
    for (const selector of titleSelectors) {
      const element = await page.$(selector).catch(() => null);
      if (element && await element.isVisible()) {
        titleField = element;
        console.log(`[Робот] Поле ввода названия найдено через: ${selector}`);
        break;
      }
    }
    if (!titleField) {
      await new Promise(r => setTimeout(r, capDelay(1000)));
    }
  }

  if (!titleField) {
    throw new Error('Не удалось найти поле ввода названия видео.');
  }
  await humanDelay(100, 250);

  await titleField.focus();
  await page.keyboard.press('Control+A').catch(() => {});
  await page.keyboard.press('Backspace').catch(() => {});
  await humanType(page, videoToUpload.title);
  console.log(`[Робот] Перехожу к пошаговому прохождению вкладок...`);
  
  let copyrightClearance = null;
  for (let i = 0; i < 3; i++) {
    if (i === 0) {
      console.log("🔍 Ищем настройку 'Возрастные ограничения (Не для детей)'...");
      
      const kidsRadio = page.locator([
        'tp-yt-paper-radio-button[name="NOT_MADE_FOR_KIDS"]',
        '#not-made-for-kids-radio-button',
        '#not-made-for-kids',
        'tp-yt-paper-radio-button:has-text("No,")',
        'tp-yt-paper-radio-button:has-text("Нет,")',
        '[role="radio"]:has-text("No,")'
      ].join(', ')).first();

      let kidsSelected = false;

      try {
        await kidsRadio.waitFor({ state: 'visible', timeout: 10000 });
        await kidsRadio.scrollIntoViewIfNeeded().catch(() => {});
        await page.waitForTimeout(capDelay(200));

        // ФИКС: обычный click() у tp-yt-paper-radio-button часто виснет в
        // Timeout, а не падает с "элемент не найден" — Playwright ждёт,
        // что элемент гарантированно получит клик, но поверх радио-кнопки
        // лежит слой material-ripple, который перехватывает pointer-события
        // и никогда не "стабилизируется". force: true отключает эту проверку
        // и кликает напрямую по центру элемента.
        await kidsRadio.click({ force: true, timeout: 8000 }).catch(() => humanClick(page, kidsRadio));
        console.log("✅ Успешно отмечено: 'Нет, это видео не для детей'");
        await page.waitForTimeout(capDelay(200));
        kidsSelected = true;
      } catch (kidsErr) {
        console.log(`⚠️ Предупреждение: Кнопка "Не для детей" не поддалась (${kidsErr.message}), пробуем текст...`);

        const backupTextClick = page.locator([
          'text="No, it\'s not made for kids"',
          'text="Нет, это видео не для детей"',
          'text="No, no es contenido creado para niños"'
        ].join(', ')).first();

        try {
          await backupTextClick.scrollIntoViewIfNeeded().catch(() => {});
          // ФИКС: тот же force: true — та же причина зависания на клике
          await backupTextClick.click({ force: true, timeout: 8000 }).catch(() => humanClick(page, backupTextClick));
          console.log("✅ Сработал запасной клик по тексту 'Не для детей'");
          await page.waitForTimeout(capDelay(200));
          kidsSelected = true;
        } catch (err) {
          console.log(`⚠️ Резервный текстовый клик тоже не сработал (${err.message}). Пробую прямой клик через JS...`);
        }
      }

      // ФИКС: последний резерв — обходим Playwright-actionability целиком и
      // кликаем по нативному DOM-элементу через page.evaluate. Это надёжно
      // "прошибает" ripple-перехватчики, потому что не проверяет, что именно
      // находится в точке клика на экране, а просто вызывает .click()
      // на найденном элементе/его внутреннем input.
      if (!kidsSelected) {
        kidsSelected = await page.evaluate(() => {
          const candidates = Array.from(document.querySelectorAll(
            'tp-yt-paper-radio-button[name="NOT_MADE_FOR_KIDS"], #not-made-for-kids-radio-button, #not-made-for-kids, [role="radio"]'
          )).filter(el => {
            const t = (el.innerText || el.textContent || '').trim();
            return t.startsWith('No,') || t.startsWith('Нет,') || el.id.includes('not-made-for-kids') || el.getAttribute('name') === 'NOT_MADE_FOR_KIDS';
          });
          const target = candidates[0];
          if (!target) return false;
          const inner = target.shadowRoot ? target.shadowRoot.querySelector('input, #radioContainer, .radioContainer') : null;
          (inner || target).click();
          return true;
        }).catch(() => false);

        if (kidsSelected) {
          console.log("✅ Аудитория выбрана прямым JS-кликом (обход Playwright actionability)");
          await page.waitForTimeout(capDelay(200));
        } else {
          console.log(`❌ Не удалось выбрать аудиторию ни одним из трёх способов. Пробую идти дальше...`);
        }
      }
    }
    
    // После двух переходов открыт третий шаг Checks. Выход с него запрещён
    // до однозначного результата Copyright; ошибки не разрешают публикацию.
    if (i === 2){reportStage('Обработка');copyrightClearance = await requireCopyrightClearance(page,{timeoutMs:timeouts.copyrightMs||900000,preparationTimeoutMs:timeouts.preparationMs||3600000});}

    await page.waitForSelector('#next-button', { timeout: 15000 });
    await humanClick(page, '#next-button');
    await humanDelay(100, 250);
  }

  if (!hasCopyrightClearance(copyrightClearance)) {
    throw publicationUnresolved('Продолжение публикации запрещено: Copyright текущего видео не подтверждён.');
  }
  await page.waitForTimeout(capDelay(300));

  // =========================================================================
  // 🔥 НАЧАЛО ШАГА №4: ЗАЩИЩЕННОЕ ПЛАНИРОВАНИЕ (ФИКС ПО РЕКОМЕНДАЦИЯМ)
  // =========================================================================
  if (scheduledTime) {
    console.log(`[Робот] Включен режим отложенной публикации. Парсим тайм-слот: ${scheduledTime}`);
    
    const [datePart, timePartRaw] = scheduledTime.split(' ');
    const [day, month, year] = datePart.split('.');

    const [rawH] = timePartRaw.split(':').map(Number);
    const targetH = rawH;
    const standardLabels = buildTimeLabels(targetH, 0);

    function parseHourFromField(value) {
      const norm = (value || '').replace(/\u202f/g, ' ').trim();
      let m = norm.match(/^(\d{1,2}):(\d{2})$/);
      if (m) return parseInt(m[1], 10);
      m = norm.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
      if (m) {
        let h = parseInt(m[1], 10);
        const p = m[3].toUpperCase();
        if (p === 'PM' && h !== 12) h += 12;
        if (p === 'AM' && h === 12) h = 0;
        return h;
      }
      return null;
    }

    function parseMinuteFromField(value) {
      const norm = (value || '').replace(/\u202f/g, ' ').trim();
      let m = norm.match(/^\d{1,2}:(\d{2})(?:\s*(?:AM|PM))?$/i);
      if (m) return parseInt(m[1], 10);
      return null;
    }

    function pickTimeLabelForField(labels, fieldBefore) {
      const norm = (fieldBefore || '').replace(/\u202f/g, ' ').trim();
      const is12h = /AM|PM/i.test(norm);
      if (!is12h) {
        const unpadded = /^\d{1}:\d{2}$/.test(norm);
        if (unpadded) {
          return labels.find((l) => /^\d{1}:\d{2}$/.test(l)) ?? labels.find((l) => !/AM|PM/i.test(l)) ?? labels[0];
        }
        return labels.find((l) => /^\d{2}:\d{2}$/.test(l)) ?? labels[0];
      }
      const paddedHour = /^\d{2}:/.test(norm);
      return labels.find((l) => {
        if (!/AM|PM/i.test(l)) return false;
        return paddedHour ? /^\d{2}:/.test(l) : /^\d{1}:/.test(l);
      }) ?? labels.find((l) => /AM|PM/i.test(l)) ?? labels.at(-1);
    }

    async function verifyFieldHour(timeInput, expectedH) {
      const val = await timeInput.inputValue().catch(() => '');
      const h = parseHourFromField(val);
      return h === expectedH;
    }

    // После клика :00 в списке — вписываем fuzz 1–10 в минуты (12ч и 24ч форматы)
    async function applyMinuteFuzz(timeInput) {
      const fieldBefore = await timeInput.inputValue().catch(() => '');
      if (!(await verifyFieldHour(timeInput, targetH))) {
        throw new Error(`Перед fuzz в поле "${fieldBefore}", ожидался час ${String(targetH).padStart(2, '0')}:00`);
      }

      const { rand, minute: fuzzMinute } = computeMinuteFuzz(0);
      const labels = buildTimeLabels(targetH, fuzzMinute);
      const targetTime = pickTimeLabelForField(labels, fieldBefore);

      await timeInput.scrollIntoViewIfNeeded().catch(() => {});
      await timeInput.click();
      await humanDelay(120, 220);
      await page.keyboard.press('Control+A');
      await humanDelay(80, 150);
      await page.keyboard.type(targetTime, { delay: randomBetween(45, 95) });
      await humanDelay(100, 200);
      await page.keyboard.press('Tab').catch(() => page.keyboard.press('Enter').catch(() => {}));
      await humanDelay(150, 250);

      let fieldAfter = await timeInput.inputValue().catch(() => '');
      let afterMinute = parseMinuteFromField(fieldAfter);

      if (afterMinute !== fuzzMinute) {
        console.log(`⚠️ Fuzz через Ctrl+A не сработал (${fieldAfter}), пробую fill...`);
        await timeInput.fill(targetTime);
        await timeInput.evaluate((el) => {
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await humanDelay(100, 200);
        await page.keyboard.press('Tab').catch(() => {});
        fieldAfter = await timeInput.inputValue().catch(() => targetTime);
        afterMinute = parseMinuteFromField(fieldAfter);
      }

      if (afterMinute !== fuzzMinute) {
        throw new Error(`Минуты не изменились: было "${fieldBefore}", ожидалось ${targetTime}, в поле "${fieldAfter}"`);
      }

      console.log(`✅ Fuzz: ${fieldBefore} → ${targetTime} (rand ${rand}, минуты ${fuzzMinute})`);
      return targetTime;
    }

    async function clickStandardTimeInList(timeListbox) {
      const labelPattern = standardLabels
        .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        .join('|');

      const clicked = await page.evaluate((labels) => {
        const norm = (text) => (text || '').replace(/\u202f/g, ' ').replace(/\s+/g, ' ').trim();
        const listboxes = Array.from(document.querySelectorAll('ytcp-time-of-day-picker tp-yt-paper-listbox'));
        const listbox = listboxes[listboxes.length - 1];
        if (!listbox) return { ok: false, reason: 'listbox not found' };

        const scrollEl = listbox.querySelector('iron-list #items')
          || listbox.querySelector('#items')
          || listbox.querySelector('iron-list')
          || listbox;

        const sample = listbox.querySelector('tp-yt-paper-item');
        const itemHeight = sample?.getBoundingClientRect().height || 36;

        const tryClick = () => {
          for (const item of listbox.querySelectorAll('tp-yt-paper-item')) {
            const text = norm(item.innerText || item.textContent);
            if (labels.some((label) => text === label)) {
              item.scrollIntoView({ block: 'center', behavior: 'instant' });
              item.click();
              return text;
            }
          }
          return null;
        };

        let matched = tryClick();
        if (matched) return { ok: true, matched };

        const maxScroll=Math.min(scrollEl.scrollHeight||4000,50000);
        for (let top = 0; top <= maxScroll; top += itemHeight) {
          scrollEl.scrollTop = top;
          scrollEl.dispatchEvent(new Event('scroll', { bubbles: true }));
          matched = tryClick();
          if (matched) return { ok: true, matched };
        }

        const visible = Array.from(listbox.querySelectorAll('tp-yt-paper-item'))
          .slice(0, 10)
          .map((i) => norm(i.innerText || i.textContent));
        return { ok: false, reason: 'exact label not found', visible };
      }, standardLabels);

      if (clicked.ok) return clicked;

      // Playwright fallback — точное совпадение текста
      const item = timeListbox.locator('tp-yt-paper-item').filter({
        hasText: new RegExp(`^\\s*(${labelPattern})\\s*$`),
      }).first();

      if (await item.count()) {
        await item.scrollIntoViewIfNeeded().catch(() => {});
        await humanClick(page, item);
        const text = await item.innerText().catch(() => standardLabels[0]);
        return { ok: true, matched: text.trim() };
      }

      return clicked;
    }

    async function selectTimeByClick(timeInput) {
      console.log(`[Робот] Ищу в списке: ${standardLabels.join(' / ')}`);

      for (let attempt = 1; attempt <= 5; attempt++) {
        try {
          await timeInput.scrollIntoViewIfNeeded().catch(() => {});
          await humanClick(page, timeInput);
          await humanDelay(400, 700);

          const timeListbox = page.locator('ytcp-time-of-day-picker tp-yt-paper-listbox').last();
          await timeListbox.waitFor({ state: 'visible', timeout: 10000 });

          const result = await clickStandardTimeInList(timeListbox);
          if (!result.ok) {
            console.log(`⚠️ Попытка ${attempt}/5: ${result.reason}${result.visible?.length ? `, видно: ${result.visible.join(', ')}` : ''}`);
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(capDelay(400));
            continue;
          }

          await humanDelay(200, 400);
          const fieldVal = await timeInput.inputValue().catch(() => '');
          if (!(await verifyFieldHour(timeInput, targetH))) {
            console.log(`⚠️ Попытка ${attempt}/5: кликнули "${result.matched}", но в поле "${fieldVal}" (нужен час ${targetH})`);
            await page.keyboard.press('Escape').catch(() => {});
            await page.waitForTimeout(capDelay(400));
            continue;
          }

          console.log(`✅ Стандартный слот: ${result.matched} (поле: ${fieldVal})`);
          await applyMinuteFuzz(timeInput);
          return;
        } catch (err) {
          console.log(`⚠️ Попытка ${attempt}/5: ${err.message}`);
          await page.keyboard.press('Escape').catch(() => {});
          await page.waitForTimeout(capDelay(400));
        }
      }

      await page.screenshot({ path: 'time-list-error.png', fullPage: true }).catch(() => {});
      throw new Error(`Не удалось выбрать ${standardLabels[0]} в списке. См. time-list-error.png`);
    }

    const monthsEn = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const monthIndex = parseInt(month) - 1;
    const formattedDate = `${monthsEn[monthIndex]} ${parseInt(day)}, ${year}`;

    try {
      // === 1. РАЗВОРАЧИВАЕМ СЕКЦИЮ "SCHEDULE" ===
      // ВАЖНО: в текущей верстке YouTube Studio нет радиокнопки name="SCHEDULE".
      // "Schedule" — это отдельная сворачиваемая секция (#second-container) рядом
      // с блоком "Save or publish" (#first-container, там лежат PUBLIC/UNLISTED/PRIVATE).
      // По умолчанию секция Schedule свёрнута, и её нужно раскрыть кликом по шеврону.
      console.log(`[Робот] Разворачиваю секцию "Schedule"...`);

      const scheduleExpandButton = page.locator([
        '#second-container-expand-button',
        '#second-container ytcp-icon-button',
        'ytcp-video-visibility-select #second-container'
      ].join(', ')).first();

      await scheduleExpandButton.waitFor({ state: 'attached', timeout: 15000 });
      await scheduleExpandButton.scrollIntoViewIfNeeded().catch(() => {});
      await humanClick(page, scheduleExpandButton);
      await humanDelay(100, 250);

      const datetimePickerProbe = page.locator('ytcp-visibility-scheduler ytcp-datetime-picker').first();
      const pickerVisible = await datetimePickerProbe.isVisible({ timeout: 3000 }).catch(() => false);
      if (!pickerVisible) {
        console.log(`⚠️ Пикер даты/времени не появился после первого клика, пробую ещё раз...`);
        await page.locator('#second-container').first().click({ force: true }).catch(() => humanClick(page, '#second-container'));
        await humanDelay(100, 200);
      }

      // === 1.5 ЧАСОВОЙ ПОЯС: (GMT+03:00) Москва ===
      await selectTimezoneMoscowGmt3(page);

      // === 2. ВВОД ДАТЫ ===
      // Точная структура (подтверждена реальным HTML):
      // ytcp-visibility-scheduler > ytcp-datetime-picker
      //   #datepicker-trigger      — КНОПКА-триггер ("Jul 2, 2026"), открывает календарь-попап
      //   #time-of-day-container   — поле времени, открывает выпадающий список по клику
      const dateTrigger = page.locator('ytcp-visibility-scheduler ytcp-datetime-picker #datepicker-trigger').first();
      await dateTrigger.waitFor({ state: 'visible', timeout: 10000 });
      await dateTrigger.scrollIntoViewIfNeeded().catch(() => {});
      await humanClick(page, dateTrigger);
      await humanDelay(100, 200);

      // Пытаемся выбрать день кликом по нужной ячейке.
      // ФИКС: реальная разметка календаря — это НЕ кнопки и НЕ [role="gridcell"],
      // а <span class="calendar-day">N</span> внутри <div class="calendar-month">
      // (подтверждено calendar-opened.html). Старые селекторы (button/[role=dialog]/
      // [role=gridcell]) ничего не находили, поэтому клик по дню никогда не срабатывал
      // и дата оставалась дефолтной (см. after-schedule-expand.png == before-final-save.png,
      // они идентичны — "Jul 2, 2026, 12:00 AM").
      //
      // Так как в попапе одновременно отрендерено несколько месяцев подряд
      // (Jul/Aug/Sep...) с одинаковыми номерами дней, сначала находим контейнер
      // нужного месяца по подписи ".calendar-month-label" (например "Jul 2026"),
      // и только внутри него ищем нужный день — иначе можно случайно кликнуть
      // "2" не того месяца.
      // ФИКС: текст внутри <span class="calendar-day"> окружён переводами
      // строк и отступами ("\n                2\n              "), поэтому
      // "^2$" без "\s*" вокруг не матчился НИКОГДА (проверено в Node) — клик
      // по дню всегда проваливался, просто это маскировалось тем, что целевой
      // день почти всегда совпадал с уже выбранным по умолчанию "сегодня".
      const targetDay = String(parseInt(day));
      const targetMonthLabel = `${monthsEn[monthIndex]} ${year}`;
      let dayClicked = false;
      try {
        const monthContainer = page.locator('.calendar-month').filter({
          has: page.locator('.calendar-month-label', { hasText: targetMonthLabel })
        }).first();
        await monthContainer.waitFor({ state: 'visible', timeout: 5000 });
        await monthContainer.scrollIntoViewIfNeeded().catch(() => {});

        const dayCell = monthContainer
          .locator('span.calendar-day:not(.invisible)')
          .filter({ hasText: new RegExp(`^\\s*${targetDay}\\s*$`) })
          .first();
        await dayCell.waitFor({ state: 'visible', timeout: 5000 });
        await dayCell.scrollIntoViewIfNeeded().catch(() => {});
        await humanClick(page, dayCell);
        dayClicked = true;
      } catch (dayErr) {
        console.log(`⚠️ Не смог кликнуть день ${targetDay} месяца ${targetMonthLabel}: ${dayErr.message}`);
      }

      if (dayClicked) {
        console.log(`✅ Дата установлена: ${formattedDate} (клик по дню ${targetDay} в календаре)`);
      } else {
        throw new Error('День календаря не выбран. Планирование с неверной датой запрещено.');
      }
      await page.keyboard.press('Escape').catch(() => {});
      await page.waitForTimeout(capDelay(200));

      // === 3. ВЫБОР ВРЕМЕНИ (клик + прокрутка списка, 24ч и 12ч форматы) ===
      const timeInput = page.locator('ytcp-visibility-scheduler ytcp-datetime-picker #time-of-day-container input').first();
      await timeInput.waitFor({ state: 'visible', timeout: 10000 });

      await selectTimeByClick(timeInput);
      await page.keyboard.press('Escape').catch(() => {});

      console.log(`[Робот] Ожидаю валидации формы серверами YouTube...`);
      await page.waitForTimeout(capDelay(500));

    } catch (scheduleUiError) {
      // Скриншот ошибки: Если что-то упало внутри try
      await page.screenshot({ path: 'schedule-error.png', fullPage: true }).catch(() => {});
      throw new Error(`Ошибка при заполнении календаря: ${scheduleUiError.message}`);
    }

  } else {
    console.log(`[Робот] Время публикации не передано. Выбираю публичный доступ...`);
    await page.waitForSelector('[name="PUBLIC"], #public-radio-button', { timeout: 15000 });
    await humanClick(page, '[name="PUBLIC"], #public-radio-button');
  }

  // =========================================================================
  // 🔥 ФИНАЛЬНЫЙ КЛИК С ПРОВЕРКОЙ АКТИВНОСТИ КНОПКИ
  // =========================================================================
  console.log(`[Робот] Нажимаю финальную кнопку финализации...`);
  
  const finalBtnSelector = [
    'button:has-text("Schedule")',
    'button:has-text("Publish")',
    '#done-button',
    '#publish-button',
    '#save-button'
  ].join(', ');

  await page.waitForSelector(finalBtnSelector, { timeout: 15000 });
  const doneBtn = page.locator(finalBtnSelector).first();
  
  // Проверяем, активна ли кнопка
  const isDisabled = await doneBtn.getAttribute('disabled') !== null;
  if (isDisabled) {
    await page.screenshot({ path: 'disabled-button-error.png', fullPage: true }).catch(() => {});
    throw new Error('Кнопка финализации заблокирована! Скорее всего, YouTube не принял формат даты или времени.');
  }
  
  await doneBtn.click({ timeout: 15000 });
  console.log(`Кнопка Publish/Schedule нажата успешно. Завершаем по клику, без отдельного подтверждения.`);
  
  reportStage('Кнопка публикации нажата');
  const receipt = await finishPublicationByClick(page, copyrightClearance);
  reportStage('Переход к статистике', 'Публикация засчитана по клику');
  return receipt;
}