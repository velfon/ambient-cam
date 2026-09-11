/* Ambient Cam — 中央1列だけを時間順に並べるスリットスキャンカメラ
   すべて端末内で完結。映像はどこへも送信しない。 */
'use strict';

const $ = (s) => document.querySelector(s);

/* iOS Safari のキャンバス総面積上限（約16.7Mpx）より安全側に取る */
const MAX_AREA = 14e6;
const MAX_H = 1080;
const CHUNK = 1024;

const el = {
  intro: $('#intro'), live: $('#live'), result: $('#result'),
  demoScene: $('#demoScene'), demoStrip: $('#demoStrip'),
  startCam: $('#startCam'), introNote: $('#introNote'),
  video: $('#video'), slit: $('#slit'), srcTag: $('#srcTag'),
  preview: $('#preview'), ruler: $('#ruler'), feedEmpty: $('#feedEmpty'),
  roTime: $('#roTime'), roCols: $('#roCols'), roFps: $('#roFps'),
  recBtn: $('#recBtn'), recLabel: $('#recLabel'), flipBtn: $('#flipBtn'),
  saveBtn: $('#saveBtn'), backBtn: $('#backBtn'), clearBtn: $('#clearBtn'),
  resultView: $('#resultView'), resultMeta: $('#resultMeta'), zoomBtn: $('#zoomBtn'),
  status: $('#status'), statusText: $('#statusText'), alert: $('#alert'),
};

const state = {
  stream: null,
  facing: 'environment',
  recording: false,
  slitW: 1,
  strip: null,
  loopId: 0,
  useVFC: false,
  lastCT: -1,
  wakeLock: null,
};

/* ══ 記録帯 ══════════════════════════════════════════════════════
   1フレームぶんの中央列を右へ足していく。幅が足りなくなったら倍々で伸ばす。 */

function createStrip(h) {
  const maxW = Math.max(CHUNK, Math.floor(MAX_AREA / h));
  const c = document.createElement('canvas');
  c.width = Math.min(CHUNK, maxW);
  c.height = h;
  return {
    canvas: c,
    ctx: c.getContext('2d', { alpha: false }),
    h, maxW,
    w: 0,          // 書き込み済みの列数
    sampX: [],     // 各フレームの開始列
    sampT: [],     // 各フレームの時刻(ms, performance.now)
    full: false,
  };
}

function ensureWidth(s, need) {
  if (need <= s.canvas.width) return true;
  if (need > s.maxW) { s.full = true; return false; }
  let nw = s.canvas.width;
  while (nw < need) nw = Math.min(nw * 2, s.maxW);
  const n = document.createElement('canvas');
  n.width = nw; n.height = s.h;
  const nctx = n.getContext('2d', { alpha: false });
  nctx.drawImage(s.canvas, 0, 0);
  s.canvas = n; s.ctx = nctx;
  return true;
}

/* 経過時刻 tAbs(ms) に対応する列を二分探索 */
function colAtTime(s, tAbs) {
  const A = s.sampT;
  if (!A.length) return 0;
  let lo = 0, hi = A.length - 1;
  if (tAbs <= A[0]) return s.sampX[0];
  if (tAbs >= A[hi]) return s.sampX[hi];
  while (lo < hi - 1) {
    const m = (lo + hi) >> 1;
    if (A[m] <= tAbs) lo = m; else hi = m;
  }
  return s.sampX[lo];
}

/* ══ 取り込み ════════════════════════════════════════════════════ */

function captureColumn(t) {
  const v = el.video, s = state.strip;
  if (!s || !v.videoWidth) return;
  const sw = Math.min(state.slitW, v.videoWidth);
  const sx = Math.max(0, Math.round(v.videoWidth / 2 - sw / 2));
  if (!ensureWidth(s, s.w + sw)) { stopRecording('記録できる長さの上限に達したので停止しました。'); return; }
  s.ctx.drawImage(v, sx, 0, sw, v.videoHeight, s.w, 0, sw, s.h);
  s.sampX.push(s.w);
  s.sampT.push(t);
  s.w += sw;
}

function onFrame(t) {
  if (state.recording) {
    captureColumn(t);
    drawPreview();
    drawRuler();
    updateReadout();
  }
}

function startLoop() {
  const id = ++state.loopId;
  const v = el.video;
  state.useVFC = typeof v.requestVideoFrameCallback === 'function';

  if (state.useVFC) {
    const step = (now) => {
      if (id !== state.loopId) return;
      onFrame(now);
      v.requestVideoFrameCallback(step);
    };
    v.requestVideoFrameCallback(step);
  } else {
    // rVFC 非対応環境：currentTime の変化で新フレームだけを拾う
    const step = (now) => {
      if (id !== state.loopId) return;
      if (v.currentTime !== state.lastCT) {
        state.lastCT = v.currentTime;
        onFrame(now);
      }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

function stopLoop() { state.loopId++; }

/* ══ 描画 ════════════════════════════════════════════════════════ */

function fitCanvas(c) {
  const r = c.getBoundingClientRect();
  if (!r.width || !r.height) return false;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const w = Math.max(1, Math.round(r.width * dpr));
  const h = Math.max(1, Math.round(r.height * dpr));
  if (c.width !== w || c.height !== h) { c.width = w; c.height = h; return true; }
  return false;
}

/* 記録帯は「1列＝1デバイスピクセル」で等倍表示する。右端が最新。 */
function drawPreview() {
  const c = el.preview, s = state.strip;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#080A0E';
  ctx.fillRect(0, 0, c.width, c.height);
  if (!s || s.w === 0) return;
  const vis = Math.min(c.width, s.w);
  ctx.imageSmoothingQuality = 'low';
  ctx.drawImage(s.canvas, s.w - vis, 0, vis, s.h, c.width - vis, 0, vis, c.height);
}

/* 目盛りは実サンプル時刻から引く。フレームが落ちれば間隔が詰まって見える。 */
function drawRuler() {
  const c = el.ruler, s = state.strip;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  if (!s || s.sampT.length < 2) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const vis = Math.min(c.width, s.w);
  const off = c.width - vis;          // 画面上の x = off + (col - (s.w - vis))
  const base = s.w - vis;
  const t0 = s.sampT[0];
  const tEnd = s.sampT[s.sampT.length - 1];
  const dur = (tEnd - t0) / 1000;
  if (dur <= 0) return;

  const pxPerSec = s.w / dur;                       // デバイスピクセル毎秒
  const minLabelPx = 64 * dpr;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
  let label = steps[steps.length - 1];
  for (const st of steps) { if (st * pxPerSec >= minLabelPx) { label = st; break; } }
  const tick = label / (label >= 10 ? 5 : label >= 5 ? 5 : 2);

  ctx.strokeStyle = '#2C3444';
  ctx.fillStyle = '#828B9B';
  ctx.font = `500 ${Math.round(9 * dpr)}px "Azeret Mono", ui-monospace, monospace`;
  ctx.textBaseline = 'top';
  ctx.lineWidth = 1;

  for (let k = 0; ; k++) {
    const sec = k * tick;
    if (sec > dur + 1e-6) break;
    const col = colAtTime(s, t0 + sec * 1000);
    if (col < base) continue;
    const x = Math.round(off + (col - base)) + 0.5;
    if (x > c.width) break;
    const isLabel = Math.abs(sec / label - Math.round(sec / label)) < 1e-6;
    const len = (isLabel ? 8 : 4) * dpr;
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, len);
    ctx.stroke();
    if (isLabel && sec > 0) {
      const txt = sec >= 60 ? `${Math.floor(sec / 60)}m${String(Math.round(sec % 60)).padStart(2, '0')}` : `${sec}s`;
      const tw = ctx.measureText(txt).width;
      if (x + tw + 6 * dpr < c.width) ctx.fillText(txt, x + 3 * dpr, 9 * dpr);
    }
  }

  // 右端＝いま
  ctx.strokeStyle = state.recording ? '#FF6B3D' : '#F5A65B';
  ctx.beginPath();
  ctx.moveTo(c.width - 0.5, 0); ctx.lineTo(c.width - 0.5, c.height);
  ctx.stroke();
}

/* 直近1秒の実サンプリングレート。瞬間値だと取りこぼしが見えないので窓で測る */
function recentRate(s) {
  const A = s.sampT, n = A.length;
  if (n < 2) return 0;
  const tEnd = A[n - 1];
  let i = n - 1;
  while (i > 0 && tEnd - A[i] < 1000) i--;
  const dt = (tEnd - A[i]) / 1000;
  return dt > 0 ? (n - 1 - i) / dt : 0;
}

function updateReadout() {
  const s = state.strip;
  if (!s || !s.sampT.length) {
    el.roTime.innerHTML = '0.0<small>s</small>';
    el.roCols.innerHTML = '0<small>px</small>';
    el.roFps.innerHTML = '—<small>/s</small>';
    return;
  }
  const dur = (s.sampT[s.sampT.length - 1] - s.sampT[0]) / 1000;
  el.roTime.innerHTML = `${dur.toFixed(1)}<small>s</small>`;
  el.roCols.innerHTML = `${s.w}<small>px</small>`;
  const rate = recentRate(s);
  el.roFps.innerHTML = `${rate ? rate.toFixed(1) : '—'}<small>/s</small>`;
}

/* ══ カメラ ══════════════════════════════════════════════════════ */

function setStatus(kind, text) {
  el.status.dataset.state = kind;
  el.statusText.textContent = text;
}

function showAlert(msg) {
  el.alert.textContent = msg;
  el.alert.hidden = false;
}
function clearAlert() { el.alert.hidden = true; }

async function startCamera() {
  clearAlert();
  if (!window.isSecureContext) {
    showAlert('カメラは https 接続でのみ使えます。公開URLか localhost で開いてください。');
    return;
  }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showAlert('このブラウザはカメラに対応していません。Safari か Chrome の最新版で開いてください。');
    return;
  }

  el.startCam.disabled = true;
  el.startCam.textContent = 'カメラを起動中…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: state.facing },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: 60 },
      },
    });
    attachStream(stream);
    el.intro.hidden = true;
    el.live.hidden = false;
    el.result.hidden = true;
    setStatus('live', 'ライブ');
    requestAnimationFrame(resizeCanvases);
  } catch (err) {
    showAlert(cameraErrorMessage(err));
  } finally {
    el.startCam.disabled = false;
    el.startCam.textContent = 'カメラを開始';
  }
}

function cameraErrorMessage(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'カメラの使用が許可されていません。ブラウザの設定でこのサイトにカメラを許可してから、もう一度開始してください。';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return '使えるカメラが見つかりません。別のカメラを持つ端末で試してください。';
    case 'NotReadableError':
      return 'ほかのアプリがカメラを使用中です。そのアプリを閉じてから、もう一度開始してください。';
    default:
      return `カメラを開始できませんでした（${(err && err.name) || 'Error'}）。ページを再読み込みして試してください。`;
  }
}

function attachStream(stream) {
  stopStream();
  state.stream = stream;
  el.video.srcObject = stream;
  el.video.classList.toggle('mirror', state.facing === 'user');
  el.video.play().catch(() => {});
  el.video.addEventListener('loadedmetadata', () => {
    const t = stream.getVideoTracks()[0];
    const st = t ? t.getSettings() : {};
    el.srcTag.textContent = `${el.video.videoWidth}×${el.video.videoHeight}${st.frameRate ? ` · ${Math.round(st.frameRate)}fps` : ''} · 中央${state.slitW}px`;
  }, { once: true });
  startLoop();
}

function stopStream() {
  stopLoop();
  if (state.stream) {
    state.stream.getTracks().forEach((t) => t.stop());
    state.stream = null;
  }
}

async function flipCamera() {
  if (state.recording) return;
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: state.facing }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 60 } },
    });
    attachStream(stream);
  } catch (err) {
    state.facing = state.facing === 'environment' ? 'user' : 'environment';
    showAlert(cameraErrorMessage(err));
  }
}

/* ══ 記録 ════════════════════════════════════════════════════════ */

async function startRecording() {
  const v = el.video;
  if (!v.videoWidth) { showAlert('カメラの映像がまだ届いていません。数秒おいてから、もう一度開始してください。'); return; }
  clearAlert();

  const h = Math.min(v.videoHeight, MAX_H);
  state.strip = createStrip(h);
  state.recording = true;

  document.body.classList.add('rec');
  el.recBtn.setAttribute('aria-pressed', 'true');
  el.recLabel.textContent = '記録を停止';
  el.feedEmpty.hidden = true;
  el.flipBtn.disabled = true;
  segButtons().forEach((b) => { b.disabled = true; });
  setStatus('rec', '記録中');

  try {
    if ('wakeLock' in navigator) state.wakeLock = await navigator.wakeLock.request('screen');
  } catch { /* 画面が消えても記録自体は続く */ }
}

function stopRecording(note) {
  if (!state.recording) return;
  state.recording = false;

  document.body.classList.remove('rec');
  el.recBtn.setAttribute('aria-pressed', 'false');
  el.recLabel.textContent = '記録を開始';
  el.flipBtn.disabled = false;
  segButtons().forEach((b) => { b.disabled = false; });
  setStatus('live', 'ライブ');

  if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
  if (note) showAlert(note);

  drawRuler();
  const s = state.strip;
  if (s && s.w > 0) showResult(); else el.feedEmpty.hidden = false;
}

function toggleRecording() {
  if (state.recording) stopRecording(); else startRecording();
}

/* ══ 結果 ════════════════════════════════════════════════════════ */

/* 記録済みの幅だけを切り出す。maxPx を渡すと表示用に縮小する */
function cropStrip(s, maxPx) {
  let w = s.w, h = s.h;
  if (maxPx && w * h > maxPx) {
    const k = Math.sqrt(maxPx / (w * h));
    w = Math.max(1, Math.round(s.w * k));
    h = Math.max(1, Math.round(s.h * k));
  }
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(s.canvas, 0, 0, s.w, s.h, 0, 0, w, h);
  return c;
}

function showResult() {
  const s = state.strip;
  const dur = (s.sampT[s.sampT.length - 1] - s.sampT[0]) / 1000;
  el.resultView.replaceChildren(cropStrip(s, 6e6));
  requestAnimationFrame(() => { el.resultView.scrollLeft = el.resultView.scrollWidth; });
  el.resultMeta.textContent =
    `${s.w}×${s.h} · ${dur.toFixed(1)}s · ${(s.sampT.length / Math.max(dur, .001)).toFixed(1)}/s · 幅${state.slitW}px`;
  setZoom('fit');
  el.live.hidden = true;
  el.result.hidden = false;
  setStatus('live', '記録済み');
}

function setZoom(mode) {
  el.resultView.dataset.zoom = mode;
  const actual = mode === 'actual';
  el.zoomBtn.setAttribute('aria-pressed', String(actual));
  el.zoomBtn.textContent = actual ? '全体' : '等倍';
  if (actual) {
    // scrollWidth の読み出しで再レイアウトを確定させてから右端（＝いちばん新しい時刻）へ寄せる
    el.resultView.scrollLeft = el.resultView.scrollWidth;
    requestAnimationFrame(() => { el.resultView.scrollLeft = el.resultView.scrollWidth; });
  }
}

function backToLive() {
  clearAlert();
  el.result.hidden = true;
  el.live.hidden = false;
  setStatus(state.stream ? 'live' : 'idle', state.stream ? 'ライブ' : '待機中');
  requestAnimationFrame(() => { resizeCanvases(); drawPreview(); drawRuler(); });
}

function clearRecording() {
  clearAlert();
  state.strip = null;
  el.resultView.replaceChildren();
  el.feedEmpty.hidden = false;
  updateReadout();
  backToLive();
}

function timestampName() {
  const d = new Date(), p = (n) => String(n).padStart(2, '0');
  return `ambient-cam_${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.png`;
}

async function saveImage() {
  const s = state.strip;
  if (!s || s.w === 0) return;
  el.saveBtn.disabled = true;
  el.saveBtn.textContent = '書き出し中…';
  try {
    const out = cropStrip(s, 0);   // 保存は等倍
    const blob = await new Promise((res) => out.toBlob(res, 'image/png'));
    if (!blob) { showAlert('画像を書き出せませんでした。記録を短くして試してください。'); return; }
    const name = timestampName();
    const file = new File([blob], name, { type: 'image/png' });

    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file] });
    } else {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
  } catch (err) {
    if (!err || err.name !== 'AbortError') showAlert('保存を完了できませんでした。もう一度お試しください。');
  } finally {
    el.saveBtn.disabled = false;
    el.saveBtn.textContent = '画像を保存';
  }
}

/* ══ 設定・レイアウト ════════════════════════════════════════════ */

function segButtons() { return Array.from(document.querySelectorAll('.seg button')); }

function resizeCanvases() {
  fitCanvas(el.preview);
  fitCanvas(el.ruler);
  drawPreview();
  drawRuler();
}

/* ══ 導入デモ：アプリと同じ経路で合成映像をスリットスキャンする ══ */

function introDemo() {
  const sc = el.demoScene, st = el.demoStrip;
  fitCanvas(sc); fitCanvas(st);
  if (!sc.width || !st.width) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const sctx = sc.getContext('2d', { alpha: false });
  const tctx = st.getContext('2d', { alpha: false });

  // マーカーを含まない素の映像。ここの中央列だけを記録する（本編と同じ扱い）
  const buf = document.createElement('canvas');
  buf.width = sc.width; buf.height = sc.height;
  const bctx = buf.getContext('2d', { alpha: false });

  // 帯を左へ送るための控え（自己コピーに頼らない）
  const scratch = document.createElement('canvas');
  scratch.width = st.width; scratch.height = st.height;
  const xctx = scratch.getContext('2d', { alpha: false });

  tctx.fillStyle = '#080A0E';
  tctx.fillRect(0, 0, st.width, st.height);

  const cx = Math.round(buf.width / 2);
  const adv = Math.max(1, Math.round(dpr));
  const mark = Math.max(1, Math.round(dpr));

  const blobs = [
    { y: .32, r: .52, sp: .00040, ph: 0.15, c: '245,166,91', a: .95 },
    { y: .66, r: .34, sp: .00082, ph: 1.05, c: '236,230,218', a: .70 },
    { y: .50, r: .74, sp: .00019, ph: 1.70, c: '245,166,91', a: .55 },
  ];

  function drawScene(t) {
    const W = buf.width, H = buf.height;
    const g = bctx.createLinearGradient(0, 0, 0, H);
    g.addColorStop(0, '#0B0F16'); g.addColorStop(1, '#171E2C');
    bctx.fillStyle = g; bctx.fillRect(0, 0, W, H);
    for (const b of blobs) {
      const x = ((t * b.sp + b.ph) % 2 - .5) * W;
      const rad = b.r * H;
      const rg = bctx.createRadialGradient(x, b.y * H, 0, x, b.y * H, rad);
      rg.addColorStop(0, `rgba(${b.c},${b.a})`);
      rg.addColorStop(.55, `rgba(${b.c},${b.a * .28})`);
      rg.addColorStop(1, `rgba(${b.c},0)`);
      bctx.fillStyle = rg;
      bctx.fillRect(x - rad, b.y * H - rad, rad * 2, rad * 2);
    }
  }

  function push() {
    xctx.drawImage(st, 0, 0);
    tctx.drawImage(scratch, -adv, 0);
    tctx.drawImage(buf, cx, 0, 1, buf.height, st.width - adv, 0, adv, st.height);
  }

  function present() {
    sctx.drawImage(buf, 0, 0);
    sctx.fillStyle = '#F5A65B';
    sctx.fillRect(cx - Math.floor(mark / 2), 0, mark, sc.height);
  }

  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    const n = Math.ceil(st.width / adv);
    for (let i = 0; i < n; i++) { drawScene((i - n) * 16); push(); }
    drawScene(0); present();
    return;
  }

  // 帯を最初から埋めておく（読み込み直後に空の黒帯を見せない）
  const prime = Math.ceil(st.width / adv);
  for (let i = prime; i > 0; i--) { drawScene(-i * 16); push(); }

  let t = 0;
  (function frame() {
    if (el.intro.hidden) return;
    drawScene(t); push(); present();
    t += 16;
    requestAnimationFrame(frame);
  })();
}

/* ══ 起動 ════════════════════════════════════════════════════════ */

el.startCam.addEventListener('click', startCamera);
el.recBtn.addEventListener('click', toggleRecording);
el.flipBtn.addEventListener('click', flipCamera);
el.saveBtn.addEventListener('click', saveImage);
el.backBtn.addEventListener('click', backToLive);
el.clearBtn.addEventListener('click', clearRecording);
el.zoomBtn.addEventListener('click', () => setZoom(el.resultView.dataset.zoom === 'fit' ? 'actual' : 'fit'));

segButtons().forEach((b) => b.addEventListener('click', () => {
  if (state.recording) return;
  state.slitW = Number(b.dataset.w);
  segButtons().forEach((o) => o.classList.toggle('on', o === b));
  if (el.video.videoWidth) {
    el.srcTag.textContent = el.srcTag.textContent.replace(/中央\d+px/, `中央${state.slitW}px`);
  }
}));

window.addEventListener('resize', () => requestAnimationFrame(resizeCanvases));
window.addEventListener('orientationchange', () => setTimeout(resizeCanvases, 300));

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && state.recording && 'wakeLock' in navigator && !state.wakeLock) {
    try { state.wakeLock = await navigator.wakeLock.request('screen'); } catch { /* noop */ }
  }
});

if (!window.isSecureContext) {
  el.introNote.textContent = 'この接続では（https でないため）カメラを使えません。公開URLか localhost で開いてください。';
}

introDemo();
window.addEventListener('resize', () => { if (!el.intro.hidden) { fitCanvas(el.demoScene); fitCanvas(el.demoStrip); } });
