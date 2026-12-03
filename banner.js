'use strict';

/**
 * Расчёт холста баннера. Файл без Node-зависимостей: его же подключает
 * страница предпросмотра, чтобы картинка на экране совпадала с рендером.
 */
(function bannerModule(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.BannerLayout = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function bannerFactory() {
  const POSITIONS = ['top', 'bottom', 'both', 'left', 'right', 'custom'];
  const DURATION_MODES = ['all', 'start', 'end', 'range'];
  const SCALES = ['contain', 'cover', 'stretch', 'crop'];
  const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.webp'];
  const VIDEO_EXTS = ['.mp4', '.mov', '.webm'];

  const DEFAULTS = {
    enabled: false,
    file: '',
    audio: false,
    height: 300,
    width: 300,
    lockAspect: false,
    autoWidth: true,
    position: 'top',
    x: 0,
    y: 0,
    durationMode: 'all',
    durationSeconds: 3,
    timeStart: 0,
    timeEnd: 5,
    background: '#000000',
    scale: 'contain',
    manualCanvas: false,
    canvasWidth: 0,
    canvasHeight: 0
  };

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function even(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.max(2, Math.round(n / 2) * 2);
  }

  function extensionOf(file) {
    const name = String(file || '').split(/[\\/]/).pop();
    const dot = name.lastIndexOf('.');
    return dot >= 0 ? name.slice(dot).toLowerCase() : '';
  }

  function normalizeColor(value) {
    let raw = String(value || '').trim();
    if (/^0x[0-9a-fA-F]{6}$/i.test(raw)) return `0x${raw.slice(2).toUpperCase()}`;
    raw = raw.replace(/^#/, '');
    if (/^[0-9a-fA-F]{6}$/.test(raw)) return `0x${raw.toUpperCase()}`;
    if (/^[0-9a-fA-F]{3}$/.test(raw)) {
      const full = raw.split('').map((ch) => ch + ch).join('');
      return `0x${full.toUpperCase()}`;
    }
    return '0x000000';
  }

  function colorToHex(value) {
    return `#${normalizeColor(value).slice(2).toLowerCase()}`;
  }

  function normalizeBanner(input) {
    const src = input && typeof input === 'object' ? input : {};
    const num = (value, fallback) => {
      const n = Number(value);
      return Number.isFinite(n) ? n : fallback;
    };
    return {
      enabled: Boolean(src.enabled),
      file: typeof src.file === 'string' ? src.file : '',
      audio: Boolean(src.audio),
      height: clamp(num(src.height, DEFAULTS.height), 2, 4320),
      width: clamp(num(src.width, DEFAULTS.width), 2, 7680),
      lockAspect: Boolean(src.lockAspect),
      autoWidth: src.autoWidth !== false,
      position: POSITIONS.indexOf(src.position) >= 0 ? src.position : DEFAULTS.position,
      x: num(src.x, 0),
      y: num(src.y, 0),
      durationMode: DURATION_MODES.indexOf(src.durationMode) >= 0 ? src.durationMode : DEFAULTS.durationMode,
      durationSeconds: Math.max(0, num(src.durationSeconds, DEFAULTS.durationSeconds)),
      timeStart: Math.max(0, num(src.timeStart, DEFAULTS.timeStart)),
      timeEnd: Math.max(0, num(src.timeEnd, DEFAULTS.timeEnd)),
      background: normalizeColor(src.background || DEFAULTS.background),
      scale: SCALES.indexOf(src.scale) >= 0 ? src.scale : DEFAULTS.scale,
      manualCanvas: Boolean(src.manualCanvas),
      canvasWidth: Math.max(0, num(src.canvasWidth, 0)),
      canvasHeight: Math.max(0, num(src.canvasHeight, 0))
    };
  }

  function bannerIsImage(file, media) {
    const ext = extensionOf(file || (media && media.file));
    if (ext === '.jpg' || ext === '.jpeg' || ext === '.png') return true;
    if (ext === '.webp') return !(media && Number(media.duration) > 0.15);
    return false;
  }

  function bannerWindow(banner, duration) {
    const total = Math.max(0, Number(duration) || 0);
    const mode = banner.durationMode || 'all';
    const seconds = Math.max(0, Number(banner.durationSeconds) || 0);
    if (mode === 'start') return { start: 0, end: Math.min(total, seconds) };
    if (mode === 'end') {
      const len = Math.min(total, seconds);
      return { start: Math.max(0, total - len), end: total };
    }
    if (mode === 'range') {
      const start = clamp(Number(banner.timeStart) || 0, 0, total);
      const end = clamp(Number(banner.timeEnd) || 0, start, total);
      return { start, end };
    }
    return { start: 0, end: total };
  }

  /**
   * Прямоугольник баннера. Ширина сверху и снизу равна ширине основного
   * ролика, если включена автоподстройка. Пропорции файла меняют вторую
   * сторону только когда это явно включено.
   */
  function resolveBannerBox(banner, mainWidth, mainHeight, fileWidth, fileHeight) {
    const mainW = even(mainWidth);
    const mainH = even(mainHeight);
    const aspect = fileWidth > 0 && fileHeight > 0 ? fileWidth / fileHeight : 0;
    const side = banner.position === 'left' || banner.position === 'right';
    let width = even(banner.width);
    let height = even(banner.height);
    if (side && banner.autoWidth) {
      height = mainH;
      if (banner.lockAspect && aspect > 0) width = even(height * aspect);
    } else if (banner.autoWidth) {
      width = mainW;
      if (banner.lockAspect && aspect > 0) height = even(width / aspect);
    } else if (banner.lockAspect && aspect > 0) {
      height = even(width / aspect);
    }
    return { width: Math.max(2, width), height: Math.max(2, height) };
  }

  function shiftRects(main, slots) {
    const rects = [{ x: main.x, y: main.y, w: main.w, h: main.h }].concat(slots);
    const minX = Math.min.apply(null, rects.map((rect) => rect.x));
    const minY = Math.min.apply(null, rects.map((rect) => rect.y));
    const dx = minX < 0 ? -minX : 0;
    const dy = minY < 0 ? -minY : 0;
    return {
      mainX: main.x + dx,
      mainY: main.y + dy,
      slots: slots.map((slot) => ({ x: slot.x + dx, y: slot.y + dy, w: slot.w, h: slot.h })),
      width: Math.max.apply(null, rects.map((rect) => rect.x + dx + rect.w)),
      height: Math.max.apply(null, rects.map((rect) => rect.y + dy + rect.h))
    };
  }

  function planBannerLayout(options) {
    const banner = normalizeBanner(options && options.banner);
    const mainW = even(options && options.mainWidth) || 2;
    const mainH = even(options && options.mainHeight) || 2;
    const duration = Math.max(0, Number(options && options.duration) || 0);
    const window = bannerWindow(banner, duration);
    if (!banner.enabled) {
      return {
        enabled: false,
        width: mainW,
        height: mainH,
        mainX: 0,
        mainY: 0,
        mainW,
        mainH,
        slots: [],
        slotW: 0,
        slotH: 0,
        window,
        background: banner.background
      };
    }

    const box = resolveBannerBox(
      banner,
      mainW,
      mainH,
      options && options.fileWidth,
      options && options.fileHeight
    );
    let main = { x: 0, y: 0, w: mainW, h: mainH };
    let slots = [];
    if (banner.position === 'bottom') {
      slots = [{ x: 0, y: mainH, w: box.width, h: box.height }];
    } else if (banner.position === 'both') {
      slots = [
        { x: 0, y: 0, w: box.width, h: box.height },
        { x: 0, y: box.height + mainH, w: box.width, h: box.height }
      ];
      main = { x: 0, y: box.height, w: mainW, h: mainH };
    } else if (banner.position === 'left') {
      slots = [{ x: 0, y: 0, w: box.width, h: box.height }];
      main = { x: box.width, y: 0, w: mainW, h: mainH };
    } else if (banner.position === 'right') {
      slots = [{ x: mainW, y: 0, w: box.width, h: box.height }];
    } else if (banner.position === 'custom') {
      slots = [{
        x: Math.round(banner.x),
        y: Math.round(banner.y),
        w: box.width,
        h: box.height
      }];
    } else {
      slots = [{ x: 0, y: 0, w: box.width, h: box.height }];
      main = { x: 0, y: box.height, w: mainW, h: mainH };
    }

    const placed = shiftRects(main, slots);
    let width = even(placed.width);
    let height = even(placed.height);
    // even() может добавить пиксель чётности — холст не должен обрезать ролик.
    if (width < placed.width) width += 2;
    if (height < placed.height) height += 2;
    if (banner.manualCanvas) {
      const askedW = even(banner.canvasWidth);
      const askedH = even(banner.canvasHeight);
      if (askedW >= width) width = askedW;
      if (askedH >= height) height = askedH;
    }

    return {
      enabled: true,
      width,
      height,
      mainX: placed.mainX,
      mainY: placed.mainY,
      mainW,
      mainH,
      slots: placed.slots,
      slotW: box.width,
      slotH: box.height,
      window,
      background: banner.background,
      scale: banner.scale
    };
  }

  /** Цепочка ffmpeg: баннер занимает свой прямоугольник и не трогает основной ролик. */
  function bannerScaleChain(mode, width, height, color) {
    const w = Math.max(2, even(width));
    const h = Math.max(2, even(height));
    const bg = normalizeColor(color);
    if (mode === 'stretch') return `scale=${w}:${h}:flags=fast_bilinear,setsar=1`;
    if (mode === 'contain') {
      return `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=fast_bilinear,` +
        `pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:${bg},setsar=1`;
    }
    return `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=fast_bilinear,crop=${w}:${h},setsar=1`;
  }

  return {
    DEFAULTS,
    POSITIONS,
    DURATION_MODES,
    SCALES,
    IMAGE_EXTS,
    VIDEO_EXTS,
    even,
    normalizeColor,
    colorToHex,
    normalizeBanner,
    bannerIsImage,
    bannerWindow,
    resolveBannerBox,
    planBannerLayout,
    bannerScaleChain,
    extensionOf
  };
});
