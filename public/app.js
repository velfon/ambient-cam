/* Ambient Cam — 中央1列だけを時間順に並べるスリットスキャンカメラ
   すべて端末内で完結。映像はどこへも送信しない。 */
'use strict';

const $ = (s) => document.querySelector(s);

const MAX_AREA = 12e6;   // iOS Safari のキャンバス総面積上限（約16.7Mpx）より安全側
const MAX_H = 1080;
const CHUNK = 1024;
const VIEW_CAP = 4e6;    // 結果表示用キャンバスの上限
const RING_CAP = 1536;   // 遡り用リングバッファの列数
const EXPO_MAX = 8;      // 露光（時間積分）の最大フレーム数

/* 動き検出：中央の帯を縮小して1フレーム前と相関をとる */
const FLOW_SRC = 256, FLOW_W = 128, FLOW_H = 6, FLOW_MAX = 24, ADV_MAX = 64;

const el = {
  intro: $('#intro'), live: $('#live'), result: $('#result'),
  demoScene: $('#demoScene'), demoStrip: $('#demoStrip'),
  startCam: $('#startCam'), introNote: $('#introNote'),
  video: $('#video'), slit: $('#slit'), srcTag: $('#srcTag'), flipBtn: $('#flipBtn'),
  preview: $('#preview'), ruler: $('#ruler'), feedEmpty: $('#feedEmpty'),
  roTimeLabel: $('#roTimeLabel'), roTime: $('#roTime'), roCols: $('#roCols'), roFps: $('#roFps'),
  recBtn: $('#recBtn'), recLabel: $('#recLabel'), hint: $('#hint'),
  saveBtn: $('#saveBtn'), backBtn: $('#backBtn'), clearBtn: $('#clearBtn'),
  resultView: $('#resultView'), resultMeta: $('#resultMeta'), zoomBtn: $('#zoomBtn'),
  status: $('#status'), statusText: $('#statusText'), alert: $('#alert'),
  aboutBtn: $('#aboutBtn'), aboutOverlay: $('#aboutOverlay'), aboutClose: $('#aboutClose'),
};

const state = {
  stream: null, track: null, facing: 'environment',
  recording: false,
  mode: 'time',     // 'time' | 'motion'
  expo: 1,          // 露光フレーム数
  ring: null,       // 常時記録：直近を保持するリングバッファ
  strip: null,      // 記録中の本体（右へ伸びる）
  acc: null,        // 露光積分
  flow: null,       // 動き検出
  pressT: 0,        // 記録ボタンを押した時刻（＝時間軸の0）
  locked: '',       // ロックできた項目
  loopId: 0, lastCT: -1, lastUiT: 0, wakeLock: null,
};

/* ══ リングバッファ：カメラが動いている間ずっと直近を溜める ══════ */

function createRing(h) {
  const c = document.createElement('canvas');
  c.width = RING_CAP; c.height = h;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#080A0E'; ctx.fillRect(0, 0, RING_CAP, h);
  return { canvas: c, ctx, cap: RING_CAP, h, ptr: 0, count: 0, times: new Float64Array(RING_CAP) };
}

/* リング上の可視範囲（右端が最新）。i 番目の論理列 → (start + i) % cap */
function ringView(width) {
  const r = state.ring;
  if (!r || r.count === 0) return null;
  const n = Math.min(width, r.count, r.cap);
  const start = (r.ptr - n + r.cap * 2) % r.cap;
  return { r, n, start, last: r.times[(r.ptr - 1 + r.cap) % r.cap] };
}

function ringTime(v, i) { return v.r.times[(v.start + i) % v.r.cap]; }

/* 時刻 → 可視範囲内の列番号（二分探索） */
function colForTime(v, tAbs) {
  let lo = 0, hi = v.n - 1;
  if (tAbs <= ringTime(v, 0)) return 0;
  if (tAbs >= ringTime(v, hi)) return hi;
  while (lo < hi - 1) {
    const m = (lo + hi) >> 1;
    if (ringTime(v, m) <= tAbs) lo = m; else hi = m;
  }
  return lo;
}

/* ══ 記録帯：記録中だけ右へ伸ばす ═══════════════════════════════ */

function createStrip(h) {
  const maxW = Math.max(CHUNK, Math.floor(MAX_AREA / h));
  const c = document.createElement('canvas');
  c.width = Math.min(CHUNK, maxW); c.height = h;
  return {
    canvas: c, ctx: c.getContext('2d', { alpha: false }),
    h, maxW, w: 0, times: new Float64Array(Math.min(CHUNK, maxW)), full: false,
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
  const nt = new Float64Array(nw);
  nt.set(s.times.subarray(0, Math.min(s.times.length, nw)));
  s.times = nt;
  return true;
}

/* 記録開始時、帯に見えているぶんをそのまま先頭へ写す（＝遡り） */
function seedFromRing(s, want) {
  const v = ringView(want);
  if (!v) return;
  if (!ensureWidth(s, v.n)) return;
  const first = Math.min(v.n, v.r.cap - v.start);
  s.ctx.drawImage(v.r.canvas, v.start, 0, first, v.r.h, 0, 0, first, s.h);
  if (v.n > first) s.ctx.drawImage(v.r.canvas, 0, 0, v.n - first, v.r.h, first, 0, v.n - first, s.h);
  for (let i = 0; i < v.n; i++) s.times[i] = ringTime(v, i);
  s.w = v.n;
}

/* ══ 露光（時間積分）：直近Nフレームの中央1列の真の平均をつくる ══
   'lighter'（加算合成）に 1/N の不透明度で重ねるので、読み戻しなしで箱型平均になる。 */

function createAcc(h) {
  const fifo = document.createElement('canvas');
  fifo.width = EXPO_MAX; fifo.height = h;
  const col = document.createElement('canvas');
  col.width = 1; col.height = h;
  return {
    h, p: 0, count: 0,
    fifo, fifoCtx: fifo.getContext('2d', { alpha: false }),
    col, colCtx: col.getContext('2d', { alpha: false }),
  };
}

function pushExpo() {
  const v = el.video, a = state.acc;
  const sx = Math.min(v.videoWidth - 1, Math.max(0, Math.round(v.videoWidth / 2)));
  a.fifoCtx.drawImage(v, sx, 0, 1, v.videoHeight, a.p, 0, 1, a.h);
  a.p = (a.p + 1) % EXPO_MAX;
  a.count++;

  const n = Math.min(state.expo, a.count, EXPO_MAX);
  const c = a.colCtx;
  c.globalCompositeOperation = 'source-over';
  c.globalAlpha = 1;
  c.fillStyle = '#000';
  c.fillRect(0, 0, 1, a.h);
  c.globalCompositeOperation = 'lighter';
  c.globalAlpha = 1 / n;
  for (let i = 0; i < n; i++) {
    const idx = (a.p - 1 - i + EXPO_MAX * 2) % EXPO_MAX;
    c.drawImage(a.fifo, idx, 0, 1, a.h, 0, 0, 1, a.h);
  }
  c.globalAlpha = 1;
  c.globalCompositeOperation = 'source-over';
}

/* ══ 動き検出：正規化相互相関で水平方向のずれを測る ═════════════ */

function createFlow() {
  const c = document.createElement('canvas');
  c.width = FLOW_W; c.height = FLOW_H;
  return {
    canvas: c, ctx: c.getContext('2d', { alpha: false, willReadFrequently: true }),
    cur: new Float32Array(FLOW_W * FLOW_H), prev: null,
    scores: new Float32Array(FLOW_MAX * 2 + 1),
    pending: 0, dir: 0, lastMove: 0,
  };
}

function measureFlow(t) {
  const v = el.video, f = state.flow;
  const bw = Math.min(FLOW_SRC, v.videoWidth);
  const sx = Math.max(0, Math.round(v.videoWidth / 2 - bw / 2));
  f.ctx.drawImage(v, sx, 0, bw, v.videoHeight, 0, 0, FLOW_W, FLOW_H);

  const px = f.ctx.getImageData(0, 0, FLOW_W, FLOW_H).data;
  const cur = f.cur;
  for (let i = 0, j = 0; i < cur.length; i++, j += 4) {
    cur[i] = px[j] * 0.299 + px[j + 1] * 0.587 + px[j + 2] * 0.114;
  }
  if (!f.prev) { f.prev = Float32Array.from(cur); return 0; }
  const prev = f.prev;

  let best = 0, bestScore = -2;
  f.scores.fill(-2);
  for (let s = -FLOW_MAX; s <= FLOW_MAX; s++) {
    const x0 = Math.max(0, -s), x1 = Math.min(FLOW_W, FLOW_W - s);
    if (x1 - x0 < FLOW_W * 0.5) continue;
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0, n = 0;
    for (let y = 0; y < FLOW_H; y++) {
      const row = y * FLOW_W;
      for (let x = x0; x < x1; x++) {
        const a = cur[row + x + s], b = prev[row + x];
        sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b; n++;
      }
    }
    const va = saa - sa * sa / n, vb = sbb - sb * sb / n;
    const den = Math.sqrt(va * vb);
    const score = den > 1e-3 ? (sab - sa * sb / n) / den : -2;
    f.scores[s + FLOW_MAX] = score;
    if (score > bestScore) { bestScore = score; best = s; }
  }
  prev.set(cur);

  if (bestScore < 0.35) return 0;   // 相関が弱い＝動きとみなさない

  // 放物線あてはめでサブピクセル化
  let sub = best;
  const i = best + FLOW_MAX;
  if (i > 0 && i < f.scores.length - 1 && f.scores[i - 1] > -2 && f.scores[i + 1] > -2) {
    const y0 = f.scores[i - 1], y1 = f.scores[i], y2 = f.scores[i + 1];
    const den = y0 - 2 * y1 + y2;
    if (Math.abs(den) > 1e-6) sub = best - 0.5 * (y2 - y0) / den;
  }

  const shift = sub * (bw / FLOW_W);        // 元映像のピクセル数
  const mag = Math.abs(shift);
  if (mag < 0.3) return 0;

  const sign = Math.sign(shift);
  if (!f.dir || t - f.lastMove > 400) f.dir = sign;   // 振りごとに向きを取り直す
  f.lastMove = t;
  if (sign !== f.dir) return 0;

  f.pending += mag;
  const adv = Math.min(Math.floor(f.pending), ADV_MAX);
  f.pending -= adv;
  return adv;
}

/* ══ 取り込み ════════════════════════════════════════════════════ */

function useAcc() { return state.mode === 'time' && state.expo > 1 && state.acc && state.acc.count > 0; }

function ringWrite(d, t) {
  const r = state.ring, v = el.video, acc = useAcc();
  const sw = acc ? 0 : Math.min(d, v.videoWidth);
  const sx = acc ? 0 : Math.max(0, Math.round(v.videoWidth / 2 - sw / 2));
  let done = 0;
  while (done < d) {
    const chunk = Math.min(d - done, r.cap - r.ptr);
    if (acc) r.ctx.drawImage(state.acc.col, 0, 0, 1, state.acc.h, r.ptr, 0, chunk, r.h);
    else r.ctx.drawImage(v, sx + done, 0, chunk, v.videoHeight, r.ptr, 0, chunk, r.h);
    for (let i = 0; i < chunk; i++) r.times[r.ptr + i] = t;
    r.ptr = (r.ptr + chunk) % r.cap;
    r.count += chunk;
    done += chunk;
  }
}

function stripWrite(d, t) {
  const s = state.strip, v = el.video;
  if (!ensureWidth(s, s.w + d)) { stopRecording('記録できる長さの上限に達したので停止しました。'); return; }
  if (useAcc()) {
    s.ctx.drawImage(state.acc.col, 0, 0, 1, state.acc.h, s.w, 0, d, s.h);
  } else {
    const sw = Math.min(d, v.videoWidth);
    const sx = Math.max(0, Math.round(v.videoWidth / 2 - sw / 2));
    s.ctx.drawImage(v, sx, 0, sw, v.videoHeight, s.w, 0, d, s.h);
  }
  for (let i = 0; i < d; i++) s.times[s.w + i] = t;
  s.w += d;
}

function onFrame(t) {
  const v = el.video;
  if (!v.videoWidth) return;
  const h = Math.min(v.videoHeight, MAX_H);
  if (!state.ring || state.ring.h !== h) resetBuffers();
  if (!state.ring) return;

  if (state.mode === 'time' && state.expo > 1) pushExpo();
  const d = state.mode === 'motion' ? measureFlow(t) : 1;
  if (d > 0) {
    ringWrite(d, t);
    if (state.recording) stripWrite(d, t);
  }

  drawPreview();
  if (t - state.lastUiT > 80) {    // 目盛りと読み出しは毎フレーム描かない
    state.lastUiT = t;
    drawRuler();
    updateReadout();
    if (el.feedEmpty.hidden === false && state.ring.count > 0) el.feedEmpty.hidden = true;
  }
}

function startLoop() {
  const id = ++state.loopId;
  const v = el.video;
  if (typeof v.requestVideoFrameCallback === 'function') {
    const step = (now) => { if (id !== state.loopId) return; onFrame(now); v.requestVideoFrameCallback(step); };
    v.requestVideoFrameCallback(step);
  } else {
    // rVFC 非対応環境：currentTime の変化で新フレームだけを拾う
    const step = (now) => {
      if (id !== state.loopId) return;
      if (v.currentTime !== state.lastCT) { state.lastCT = v.currentTime; onFrame(now); }
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

function stopLoop() { state.loopId++; }

function resetBuffers() {
  const v = el.video;
  if (!v.videoWidth) { state.ring = null; state.acc = null; return; }
  const h = Math.min(v.videoHeight, MAX_H);
  state.ring = createRing(h);
  state.acc = createAcc(h);
  if (!state.flow) state.flow = createFlow();
  state.flow.prev = null; state.flow.pending = 0; state.flow.dir = 0;
}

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

/* 帯は「1列＝1デバイスピクセル」で等倍表示する。右端がいま。 */
function drawPreview() {
  const c = el.preview;
  const ctx = c.getContext('2d', { alpha: false });
  ctx.fillStyle = '#080A0E';
  ctx.fillRect(0, 0, c.width, c.height);
  const v = ringView(c.width);
  if (!v) return;

  const off = c.width - v.n;
  const first = Math.min(v.n, v.r.cap - v.start);
  ctx.imageSmoothingQuality = 'low';
  ctx.drawImage(v.r.canvas, v.start, 0, first, v.r.h, off, 0, first, c.height);
  if (v.n > first) {
    ctx.drawImage(v.r.canvas, 0, 0, v.n - first, v.r.h, off + first, 0, v.n - first, c.height);
  }

  // 記録開始点。ここより左は遡って拾った分。
  if (state.recording && state.pressT >= ringTime(v, 0) && state.pressT <= v.last) {
    const x = off + colForTime(v, state.pressT);
    ctx.fillStyle = 'rgba(245,166,91,.95)';
    ctx.fillRect(x, 0, Math.max(1, Math.round((window.devicePixelRatio || 1) / 2)), c.height);
  }
}

/* 目盛りは実サンプル時刻から引く。0 は押した瞬間（待機中はいま）。 */
function drawRuler() {
  const c = el.ruler;
  const ctx = c.getContext('2d');
  ctx.clearRect(0, 0, c.width, c.height);
  const v = ringView(c.width);
  if (!v || v.n < 2) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const off = c.width - v.n;
  const tFirst = ringTime(v, 0), tLast = v.last;
  const span = (tLast - tFirst) / 1000;
  if (span <= 0) return;

  const origin = state.recording ? state.pressT : tLast;
  const pxPerSec = v.n / span;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300];
  let label = steps[steps.length - 1];
  for (const st of steps) { if (st * pxPerSec >= 64 * dpr) { label = st; break; } }
  const tick = label / (label >= 5 ? 5 : 2);

  ctx.font = `500 ${Math.round(9 * dpr)}px "Azeret Mono", ui-monospace, monospace`;
  ctx.textBaseline = 'top';
  ctx.lineWidth = 1;

  const secFrom = (tFirst - origin) / 1000, secTo = (tLast - origin) / 1000;
  for (let k = Math.ceil(secFrom / tick - 1e-6); k * tick <= secTo + 1e-6; k++) {
    const sec = k * tick;
    const x = Math.round(off + colForTime(v, origin + sec * 1000)) + 0.5;
    if (x > c.width) break;
    const isLabel = Math.abs(sec / label - Math.round(sec / label)) < 1e-6;
    const zero = Math.abs(sec) < 1e-6;
    ctx.strokeStyle = zero && state.recording ? '#F5A65B' : '#2C3444';
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, (zero ? 12 : isLabel ? 8 : 4) * dpr);
    ctx.stroke();
    if (!isLabel) continue;
    if (zero && !state.recording) continue;     // 待機中の 0 は右端のキャレットと重なる
    const a = Math.abs(sec);
    const body = a >= 60 ? `${Math.floor(a / 60)}m${String(Math.round(a % 60)).padStart(2, '0')}` : `${a}s`;
    const txt = zero ? '0' : (sec < 0 ? '−' : '') + body;
    ctx.fillStyle = zero ? '#F5A65B' : '#828B9B';
    if (x + ctx.measureText(txt).width + 6 * dpr < c.width) ctx.fillText(txt, x + 3 * dpr, 9 * dpr);
  }

  ctx.strokeStyle = state.recording ? '#FF6B3D' : '#F5A65B';
  ctx.beginPath();
  ctx.moveTo(c.width - 0.5, 0); ctx.lineTo(c.width - 0.5, c.height);
  ctx.stroke();
}

/* 直近1秒で実際に進んだ列数。動きモードでは「送り速度」そのものになる。 */
function recentRate() {
  const v = ringView(RING_CAP);
  if (!v || v.n < 2) return 0;
  let i = v.n - 1;
  while (i > 0 && v.last - ringTime(v, i) < 1000) i--;
  const dt = (v.last - ringTime(v, i)) / 1000;
  return dt > 0 ? (v.n - 1 - i) / dt : 0;
}

function updateReadout() {
  const v = ringView(el.preview.width);
  if (!v) {
    el.roTime.innerHTML = '0.0<small>s</small>';
    el.roCols.innerHTML = '0<small>px</small>';
    el.roFps.innerHTML = '—<small>/s</small>';
    return;
  }
  if (state.recording) {
    const s = state.strip;
    el.roTimeLabel.textContent = '経過';
    el.roTime.innerHTML = `${((s.times[s.w - 1] - s.times[0]) / 1000).toFixed(1)}<small>s</small>`;
    el.roCols.innerHTML = `${s.w}<small>px</small>`;
  } else {
    el.roTimeLabel.textContent = '遡れる';
    el.roTime.innerHTML = `${((v.last - ringTime(v, 0)) / 1000).toFixed(1)}<small>s</small>`;
    el.roCols.innerHTML = `${v.n}<small>px</small>`;
  }
  const rate = recentRate();
  el.roFps.innerHTML = `${rate ? rate.toFixed(1) : '0.0'}<small>/s</small>`;
}

/* ══ カメラ ══════════════════════════════════════════════════════ */

function setStatus(kind, text) {
  el.status.dataset.state = kind;
  el.statusText.textContent = text;
}

function showAlert(msg) { el.alert.textContent = msg; el.alert.hidden = false; }
function clearAlert() { el.alert.hidden = true; }

function videoConstraints() {
  return {
    audio: false,
    video: {
      facingMode: { ideal: state.facing },
      width: { ideal: 1920 }, height: { ideal: 1080 },
      frameRate: { ideal: 60 },
    },
  };
}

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
    attachStream(await navigator.mediaDevices.getUserMedia(videoConstraints()));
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
  state.track = stream.getVideoTracks()[0] || null;
  state.locked = '';
  el.video.srcObject = stream;
  el.video.classList.toggle('mirror', state.facing === 'user');
  el.video.play().catch(() => {});
  el.video.addEventListener('loadedmetadata', () => { resetBuffers(); updateTag(); }, { once: true });
  startLoop();
}

function stopStream() {
  stopLoop();
  if (state.stream) { state.stream.getTracks().forEach((t) => t.stop()); state.stream = null; }
  state.track = null;
}

function updateTag() {
  const v = el.video;
  if (!v.videoWidth) { el.srcTag.textContent = '—'; return; }
  const st = state.track && state.track.getSettings ? state.track.getSettings() : {};
  let txt = `${v.videoWidth}×${v.videoHeight}`;
  if (st.frameRate) txt += ` · ${Math.round(st.frameRate)}fps`;
  el.srcTag.classList.remove('warn');
  if (state.recording) {
    if (state.locked) txt += ` · 固定 ${state.locked}`;
    else { txt += ' · 自動露出'; el.srcTag.classList.add('warn'); }
  }
  el.srcTag.textContent = txt;
}

async function flipCamera() {
  if (state.recording) return;
  state.facing = state.facing === 'environment' ? 'user' : 'environment';
  try {
    attachStream(await navigator.mediaDevices.getUserMedia(videoConstraints()));
  } catch (err) {
    state.facing = state.facing === 'environment' ? 'user' : 'environment';
    showAlert(cameraErrorMessage(err));
  }
}

/* 露出・WB・ピントを現在値で固定する。止めないと明るさの変化が縦縞になる。 */
async function lockCamera(on) {
  const tr = state.track;
  state.locked = '';
  if (!tr || !tr.applyConstraints) return;

  if (!on) {
    for (const c of [{ exposureMode: 'continuous' }, { whiteBalanceMode: 'continuous' }, { focusMode: 'continuous' }]) {
      try { await tr.applyConstraints(c); } catch { /* 非対応なら元から自動のまま */ }
    }
    return;
  }

  const caps = tr.getCapabilities ? tr.getCapabilities() : {};
  const cur = tr.getSettings ? tr.getSettings() : {};
  const done = [];
  const tryLock = async (key, extra, tag) => {
    if (!caps[key] || !caps[key].includes || !caps[key].includes('manual')) return;
    const c = { [key]: 'manual', ...extra };
    try { await tr.applyConstraints(c); } catch { return; }
    const after = tr.getSettings ? tr.getSettings() : {};
    if (after[key] === 'manual') done.push(tag);
  };

  await tryLock('exposureMode', cur.exposureTime != null ? { exposureTime: cur.exposureTime } : {}, '露出');
  await tryLock('whiteBalanceMode', cur.colorTemperature != null ? { colorTemperature: cur.colorTemperature } : {}, 'WB');
  await tryLock('focusMode', cur.focusDistance != null ? { focusDistance: cur.focusDistance } : {}, 'ピント');
  state.locked = done.join('・');
}

/* ══ 記録 ════════════════════════════════════════════════════════ */

async function startRecording() {
  if (!state.ring || state.ring.count === 0) {
    showAlert('カメラの映像がまだ届いていません。数秒おいてから、もう一度開始してください。');
    return;
  }
  clearAlert();

  state.strip = createStrip(state.ring.h);
  seedFromRing(state.strip, el.preview.width);   // 帯に見えているぶんを先頭にする
  state.pressT = performance.now();
  state.recording = true;

  document.body.classList.add('rec');
  el.recBtn.setAttribute('aria-pressed', 'true');
  el.recLabel.textContent = '記録を停止';
  el.flipBtn.disabled = true;
  setOptionsEnabled(false);
  setStatus('rec', '記録中');

  await lockCamera(true);
  updateTag();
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
  setOptionsEnabled(true);
  setStatus('live', 'ライブ');

  lockCamera(false).then(updateTag);
  if (state.wakeLock) { state.wakeLock.release().catch(() => {}); state.wakeLock = null; }
  if (note) showAlert(note);

  drawRuler();
  if (state.strip && state.strip.w > 0) showResult();
}

function toggleRecording() { if (state.recording) stopRecording(); else startRecording(); }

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
  const dur = (s.times[s.w - 1] - s.times[0]) / 1000;
  const back = (state.pressT - s.times[0]) / 1000;
  el.resultView.replaceChildren(cropStrip(s, VIEW_CAP));
  el.resultMeta.textContent =
    `${s.w}×${s.h} · ${dur.toFixed(1)}s（遡り ${back.toFixed(1)}s） · `
    + (state.mode === 'motion' ? '動き送り' : `露光${state.expo}F`);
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
    el.resultView.scrollLeft = el.resultView.scrollWidth;
    requestAnimationFrame(() => { el.resultView.scrollLeft = el.resultView.scrollWidth; });
  }
}

function backToLive() {
  clearAlert();
  el.result.hidden = true;
  el.live.hidden = false;
  setStatus(state.stream ? 'live' : 'idle', state.stream ? 'ライブ' : '待機中');
  requestAnimationFrame(() => { resizeCanvases(); });
}

function clearRecording() {
  state.strip = null;
  el.resultView.replaceChildren();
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

const HINTS = {
  time: '1フレームに1列ずつ進みます。動くものが横軸に伸びます。',
  motion: '映像が動いたぶんだけ進みます。カメラを横に振ると、歪みのないパノラマになります。',
};

function optionButtons(group) { return Array.from(document.querySelectorAll(`.seg[data-group="${group}"] button`)); }

function setOptionsEnabled(on) {
  optionButtons('mode').forEach((b) => { b.disabled = !on; });
  optionButtons('expo').forEach((b) => { b.disabled = !on || state.mode === 'motion'; });
}

function applyMode(mode) {
  state.mode = mode;
  optionButtons('mode').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
  el.hint.textContent = HINTS[mode];
  setOptionsEnabled(!state.recording);
  resetBuffers();
}

function applyExpo(n) {
  state.expo = n;
  optionButtons('expo').forEach((b) => b.classList.toggle('on', Number(b.dataset.expo) === n));
  resetBuffers();
}

function resizeCanvases() {
  fitCanvas(el.preview);
  fitCanvas(el.ruler);
  drawPreview();
  drawRuler();
}

/* ══ About ══════════════════════════════════════════════════════ */

let aboutReturnFocus = null;

function openAbout() {
  aboutReturnFocus = document.activeElement;
  el.aboutOverlay.hidden = false;
  el.aboutClose.focus();
}

function closeAbout() {
  if (el.aboutOverlay.hidden) return;
  el.aboutOverlay.hidden = true;
  if (aboutReturnFocus && aboutReturnFocus.focus) aboutReturnFocus.focus();
  aboutReturnFocus = null;
}

/* ══ 導入デモ：アプリと同じ経路で合成映像をスリットスキャンする ══ */

function introDemo() {
  const sc = el.demoScene, st = el.demoStrip;
  fitCanvas(sc); fitCanvas(st);
  if (!sc.width || !st.width) return;

  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const sctx = sc.getContext('2d', { alpha: false });
  const tctx = st.getContext('2d', { alpha: false });

  const buf = document.createElement('canvas');
  buf.width = sc.width; buf.height = sc.height;
  const bctx = buf.getContext('2d', { alpha: false });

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

el.aboutBtn.addEventListener('click', openAbout);
el.aboutClose.addEventListener('click', closeAbout);
el.aboutOverlay.addEventListener('click', (e) => { if (e.target === el.aboutOverlay) closeAbout(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeAbout(); });

optionButtons('mode').forEach((b) => b.addEventListener('click', () => { if (!state.recording) applyMode(b.dataset.mode); }));
optionButtons('expo').forEach((b) => b.addEventListener('click', () => { if (!state.recording) applyExpo(Number(b.dataset.expo)); }));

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

applyMode('time');
applyExpo(1);
introDemo();
window.addEventListener('resize', () => { if (!el.intro.hidden) { fitCanvas(el.demoScene); fitCanvas(el.demoStrip); } });
