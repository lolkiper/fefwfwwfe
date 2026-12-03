'use strict';

/**
 * Баннер: холст, положение, интервал показа и звук.
 *   node scripts/banner-smoke-test.js
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  ffmpegPath,
  probeMedia,
  renderVideo,
  prepareRender
} = require('../processor');
const banner = require('../banner');

const ROOT = path.join(os.tmpdir(), `shorts-banner-smoke-${process.pid}`);
let failures = 0;

function check(condition, description, details = '') {
  if (condition) console.log(`  OK   ${description}`);
  else {
    failures += 1;
    console.log(`  FAIL ${description}${details ? ` — ${details}` : ''}`);
  }
}

function ffmpegRun(args) {
  execFileSync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    stdio: ['ignore', 'ignore', 'pipe']
  });
}

function samplePoint(file, time, x, y) {
  const buffer = execFileSync(
    ffmpegPath,
    [
      '-hide_banner', '-loglevel', 'error',
      '-ss', String(time), '-i', file,
      '-frames:v', '1',
      '-vf', `crop=2:2:${Math.round(x)}:${Math.round(y)},scale=1:1`,
      '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'
    ],
    { maxBuffer: 1024 }
  );
  return [buffer[0], buffer[1], buffer[2]];
}

function near(actual, expected, tolerance = 45) {
  return actual.every((value, index) => Math.abs(value - expected[index]) <= tolerance);
}

async function render(source, output, bannerSettings) {
  return renderVideo({
    source,
    shorts: null,
    overlay: null,
    closeup: null,
    outputFile: output,
    percent: 90,
    encoder: 'h264',
    frame: 'source',
    fit: 'contain',
    forceCpu: true,
    resourceUsage: 'low',
    duration: source.duration,
    banner: bannerSettings
  });
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  console.log('1) Размер холста');
  const top = banner.planBannerLayout({
    banner: { enabled: true, height: 300, autoWidth: true, position: 'top' },
    mainWidth: 1080,
    mainHeight: 1080,
    fileWidth: 200,
    fileHeight: 80,
    duration: 8
  });
  check(top.width === 1080 && top.height === 1380 && top.mainY === 300 && top.mainW === 1080, 'верх 300 px → 1080×1380, ролик не сдвинут по размеру');
  const both = banner.planBannerLayout({
    banner: { enabled: true, height: 300, autoWidth: true, position: 'both' },
    mainWidth: 1080,
    mainHeight: 1080,
    duration: 8
  });
  check(both.height === 1680 && both.slots.length === 2, 'верх и низ по 300 px → 1080×1680');
  const off = banner.planBannerLayout({
    banner: { enabled: false, height: 300 },
    mainWidth: 1080,
    mainHeight: 1080,
    duration: 8
  });
  check(off.enabled === false && off.width === 1080 && off.height === 1080, 'выключенный баннер не меняет кадр');
  const side = banner.planBannerLayout({
    banner: { enabled: true, position: 'left', width: 300, autoWidth: true, height: 100 },
    mainWidth: 1080,
    mainHeight: 1080,
    duration: 8
  });
  check(side.width === 1380 && side.height === 1080 && side.mainX === 300, 'слева толщина 300 px, высота равна ролику');
  const manual = banner.planBannerLayout({
    banner: { enabled: true, position: 'top', height: 300, autoWidth: true, manualCanvas: true, canvasWidth: 1080, canvasHeight: 1000 },
    mainWidth: 1080,
    mainHeight: 1080,
    duration: 8
  });
  check(manual.height === 1380, 'ручной холст меньше ролика с баннером не обрезает ролик');
  const window = banner.bannerWindow({ durationMode: 'end', durationSeconds: 1.5 }, 4);
  check(window.start === 2.5 && window.end === 4, 'показ только в конце занимает последние секунды');
  check(banner.normalizeColor('#00ff00') === '0x00FF00' && banner.normalizeColor('0x00FF00') === '0x00FF00', 'цвет фона не сбрасывается при повторном разборе');

  console.log('\n2) Рендер изображения сверху на часть ролика');
  const sourceFile = path.join(ROOT, 'source.mp4');
  const imageFile = path.join(ROOT, 'banner.png');
  const videoFile = path.join(ROOT, 'banner.mp4');
  ffmpegRun([
    '-f', 'lavfi', '-i', 'color=c=red:size=320x240:rate=30:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
    '-filter_complex', '[0:v]drawbox=x=0:y=0:w=320:h=20:color=white:t=fill[v]',
    '-map', '[v]', '-map', '1:a',
    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', sourceFile
  ]);
  ffmpegRun(['-f', 'lavfi', '-i', 'color=c=blue:size=64x32:rate=1:duration=1', '-frames:v', '1', imageFile]);
  ffmpegRun([
    '-f', 'lavfi', '-i', 'color=c=yellow:size=64x32:rate=30:duration=0.4',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=0.4',
    '-shortest', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', videoFile
  ]);
  const source = await probeMedia(sourceFile);
  const image = await probeMedia(imageFile);
  const clip = await probeMedia(videoFile);
  const plainGraph = prepareRender({
    source,
    shorts: null,
    outputFile: path.join(ROOT, 'unused.mp4'),
    percent: 90,
    encoder: 'h264',
    frame: 'source',
    fit: 'contain',
    forceCpu: true,
    duration: source.duration
  });
  check(!plainGraph.filters.some((line) => line.includes('bnrcanvas')), 'без баннера граф как раньше');
  check(plainGraph.canvas.width === source.width && plainGraph.canvas.height === source.height, 'без баннера холст равен ролику');

  const imageOut = path.join(ROOT, 'image-top.mp4');
  await render(source, imageOut, {
    enabled: true,
    file: imageFile,
    media: image,
    audio: false,
    height: 40,
    autoWidth: true,
    position: 'top',
    scale: 'stretch',
    background: '#00ff00',
    durationMode: 'start',
    durationSeconds: 0.5
  });
  const imageInfo = await probeMedia(imageOut);
  check(imageInfo.width === 320 && imageInfo.height === 280, 'итог 320×280', `${imageInfo.width}x${imageInfo.height}`);
  check(Math.abs(imageInfo.duration - source.duration) < 0.25, 'длительность ролика не изменилась', imageInfo.duration);
  check(imageInfo.hasAudio, 'звук основного ролика на месте');
  check(
    imageInfo.audioDuration && Math.abs(imageInfo.audioDuration - imageInfo.duration) < 0.3,
    'звук совпадает с длиной видео',
    `audio ${imageInfo.audioDuration} video ${imageInfo.duration}`
  );
  const earlyBanner = samplePoint(imageOut, 0.15, 10, 8);
  const earlyMain = samplePoint(imageOut, 0.15, 10, 48);
  const earlyBody = samplePoint(imageOut, 0.15, 10, 100);
  const lateBanner = samplePoint(imageOut, 1.2, 10, 8);
  const lateMain = samplePoint(imageOut, 1.2, 10, 48);
  check(near(earlyBanner, [0, 0, 255]), 'в начале полоса — цвет баннера', earlyBanner.join(','));
  check(near(earlyMain, [255, 255, 255]), 'верх ролика не обрезан и не сдвинут под баннер', earlyMain.join(','));
  check(near(earlyBody, [255, 0, 0]), 'середина ролика осталась красной', earlyBody.join(','));
  check(near(lateBanner, [0, 255, 0]), 'после интервала полоса залита фоном', lateBanner.join(','));
  check(near(lateMain, [255, 255, 255]), 'после исчезновения баннера ролик на том же месте', lateMain.join(','));

  console.log('\n3) Короткое видео баннера зацикливается и не удлиняет ролик');
  const videoOut = path.join(ROOT, 'video-top.mp4');
  await render(source, videoOut, {
    enabled: true,
    file: videoFile,
    media: clip,
    audio: true,
    height: 40,
    autoWidth: true,
    position: 'top',
    scale: 'stretch',
    background: '#0000ff',
    durationMode: 'all'
  });
  const videoInfo = await probeMedia(videoOut);
  check(videoInfo.width === 320 && videoInfo.height === 280, 'видео-баннер даёт тот же холст', `${videoInfo.width}x${videoInfo.height}`);
  check(Math.abs(videoInfo.duration - source.duration) < 0.25, 'зацикленный баннер не удлиняет ролик', videoInfo.duration);
  check(videoInfo.hasAudio && videoInfo.audioDuration && Math.abs(videoInfo.audioDuration - videoInfo.duration) < 0.3, 'звук баннера смешан и не короче ролика');
  check(near(samplePoint(videoOut, 0.2, 10, 8), [255, 255, 0]), 'в начале полоса жёлтая', samplePoint(videoOut, 0.2, 10, 8).join(','));
  check(near(samplePoint(videoOut, 1.5, 10, 8), [255, 255, 0]), 'после конца файла баннера полоса снова жёлтая', samplePoint(videoOut, 1.5, 10, 8).join(','));

  console.log('\n4) Баннер снизу и сверху одновременно');
  const bothOut = path.join(ROOT, 'both.mp4');
  await render(source, bothOut, {
    enabled: true,
    file: videoFile,
    media: clip,
    audio: false,
    height: 20,
    autoWidth: true,
    position: 'both',
    scale: 'stretch',
    background: '#000000',
    durationMode: 'all'
  });
  const bothInfo = await probeMedia(bothOut);
  check(bothInfo.width === 320 && bothInfo.height === 280, 'две полосы по 20 px → 320×280', `${bothInfo.width}x${bothInfo.height}`);
  check(near(samplePoint(bothOut, 0.3, 10, 4), [255, 255, 0]), 'верхняя полоса на месте', samplePoint(bothOut, 0.3, 10, 4).join(','));
  check(near(samplePoint(bothOut, 0.3, 10, 270), [255, 255, 0]), 'нижняя полоса на месте', samplePoint(bothOut, 0.3, 10, 270).join(','));
  check(near(samplePoint(bothOut, 0.3, 10, 30), [255, 255, 255]), 'ролик между полосами не обрезан', samplePoint(bothOut, 0.3, 10, 30).join(','));

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(`\nИтог: ${failures ? `${failures} проверок провалено` : 'баннер прошёл проверки'}`);
  if (failures) process.exit(1);
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
