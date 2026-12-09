(() => {
  'use strict';

  // ---------- DOM ----------
  const $ = (s) => document.querySelector(s);
  const canvas = $('#game');
  const ctx = canvas.getContext('2d');
  const stageEl = $('#stage');
  const wrap = $('#canvasWrap');
  const fistEl = $('#fist');
  const markersEl = $('#markers');
  const dropzone = $('#dropzone');
  const fileInput = $('#file');
  const hud = $('#hud');
  const calibBar = $('#calibBar');
  const teethChk = $('#teethChk');
  const dmgFill = $('#dmgFill');
  const dmgLabel = $('#dmgLabel');
  const dmgPct = $('#dmgPct');
  const powFill = $('#powFill');
  const powLabel = $('#powLabel');
  const punchCountEl = $('#punchCount');
  const bestHitEl = $('#bestHit');
  const muteBtn = $('#muteBtn');

  // ---------- constants ----------
  const CHARGE_MS = 1000;          // time to reach full power
  const DPR = Math.min(window.devicePixelRatio || 1, 2);
  const TAU = Math.PI * 2;
  const COMIC = 'Impact, "Avenir Next Condensed", "Arial Black", "Helvetica Neue", sans-serif';
  const IS_TOUCH = window.matchMedia('(pointer: coarse)').matches;
  const MAX_DRIPS = 40;
  let W = 0, H = 0;                // logical (CSS px) size of the play area

  // ---------- helpers ----------
  const clamp = (v, a = 0, b = 1) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const sm = (a, b, x) => { const t = clamp((x - a) / (b - a)); return t * t * (3 - 2 * t); };
  const rand = (a = 0, b = 1) => a + Math.random() * (b - a);
  const pick = (arr) => arr[(Math.random() * arr.length) | 0];
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function makeCanvas() {
    const c = document.createElement('canvas');
    c.width = Math.round(W * DPR);
    c.height = Math.round(H * DPR);
    const x = c.getContext('2d');
    x.setTransform(DPR, 0, 0, DPR, 0, 0);
    return [c, x];
  }
  function wipe(x) {
    x.save();
    x.setTransform(1, 0, 0, 1, 0, 0);
    x.globalCompositeOperation = 'source-over';
    x.globalAlpha = 1;
    x.clearRect(0, 0, x.canvas.width, x.canvas.height);
    x.restore();
  }
  function radial(c, x, y, r, stops) {
    const g = c.createRadialGradient(x, y, 0, x, y, r);
    for (const [o, col] of stops) g.addColorStop(o, col);
    c.fillStyle = g;
    c.beginPath();
    c.arc(x, y, r, 0, TAU);
    c.fill();
  }

  // ---------- state ----------
  const S = {
    mode: 'upload',        // upload | calibrate | fight
    ready: false,
    pts: null,             // {e1, e2, m} in logical px
    geo: null,
    damage: 0,
    punches: 0,
    best: 0,
    eyeBonus: [0, 0],
    mouthHits: 0,
    teeth: [null, null, null, null, null, null],
    nosebleed: false,
    teethVisible: false,   // photo already shows teeth; otherwise draw a fake mouth
    lip: null,             // sampled lip colour [r,g,b]
    ko: false,
    drips: [],
    particles: [],
    fx: [],
    jolt: { x: 0, y: 0, vx: 0, vy: 0, rot: 0, vr: 0, sq: 0 },
    shake: 0,
    flash: 0,
    charging: false,
    chargeStart: 0,
    ptr: { cx: 0, cy: 0, x: 0, y: 0, inside: false },
    fistAnim: null,
    muted: false,
    dirty: true,
  };

  // ---------- audio (synthesised, no files) ----------
  let AC = null, noiseBuf = null;
  function ensureAudio() {
    if (!AC) {
      try { AC = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { AC = null; }
    }
    if (AC && AC.state === 'suspended') AC.resume();
  }
  function noise() {
    if (!noiseBuf) {
      noiseBuf = AC.createBuffer(1, AC.sampleRate * 0.6, AC.sampleRate);
      const d = noiseBuf.getChannelData(0);
      for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1;
    }
    return noiseBuf;
  }
  function env(gainNode, t, peak, attack, decay) {
    gainNode.gain.setValueAtTime(0.0001, t);
    gainNode.gain.exponentialRampToValueAtTime(peak, t + attack);
    gainNode.gain.exponentialRampToValueAtTime(0.0001, t + attack + decay);
  }
  function noiseBurst(t, type, freq, q, peak, attack, decay, out) {
    const n = AC.createBufferSource();
    n.buffer = noise();
    const f = AC.createBiquadFilter();
    f.type = type; f.frequency.value = freq; f.Q.value = q;
    const g = AC.createGain();
    env(g, t, peak, attack, decay);
    n.connect(f).connect(g).connect(out);
    n.start(t);
    n.stop(t + attack + decay + 0.05);
    return f;
  }
  function sfxPunch(f, wet) {
    if (!AC || S.muted) return;
    const t = AC.currentTime;
    const out = AC.createGain();
    out.gain.value = 0.3 + 0.6 * f;
    out.connect(AC.destination);
    // low thump
    const o = AC.createOscillator();
    o.type = 'sine';
    o.frequency.setValueAtTime(150 + 60 * f, t);
    o.frequency.exponentialRampToValueAtTime(38, t + 0.2);
    const og = AC.createGain();
    env(og, t, 1, 0.004, 0.25 + 0.1 * f);
    o.connect(og).connect(out);
    o.start(t); o.stop(t + 0.4);
    // skin smack
    noiseBurst(t, 'lowpass', 1000 + 3000 * f, 0.7, 0.9, 0.002, 0.07 + 0.08 * f, out);
    // squelch once things are bloody
    if (wet) {
      const filt = noiseBurst(t + 0.02, 'bandpass', 700, 4, 0.7, 0.01, 0.22, out);
      filt.frequency.setValueAtTime(1100, t + 0.02);
      filt.frequency.exponentialRampToValueAtTime(300, t + 0.25);
    }
  }
  function sfxWhoosh() {
    if (!AC || S.muted) return;
    const t = AC.currentTime;
    const filt = noiseBurst(t, 'bandpass', 400, 2, 0.35, 0.08, 0.18, AC.destination);
    filt.frequency.setValueAtTime(300, t);
    filt.frequency.exponentialRampToValueAtTime(2200, t + 0.25);
  }
  function sfxCrack() {
    if (!AC || S.muted) return;
    const t = AC.currentTime + 0.03;
    noiseBurst(t, 'highpass', 2500, 1, 0.6, 0.001, 0.03, AC.destination);
    noiseBurst(t + 0.035, 'highpass', 3500, 1, 0.4, 0.001, 0.025, AC.destination);
  }
  function sfxBell() {
    if (!AC || S.muted) return;
    const t = AC.currentTime + 0.1;
    for (const [fr, a] of [[660, 0.3], [1320, 0.15], [1985, 0.08], [2640, 0.05]]) {
      for (const off of [0, 0.35, 0.7]) {
        const o = AC.createOscillator();
        o.frequency.value = fr;
        const g = AC.createGain();
        env(g, t + off, a, 0.003, 1.2);
        o.connect(g).connect(AC.destination);
        o.start(t + off); o.stop(t + off + 1.3);
      }
    }
  }

  // ---------- image setup ----------
  async function setupImage(src, preset, opts = {}) {
    const iw = src.naturalWidth || src.width;
    const ih = src.naturalHeight || src.height;
    const box = fitBox();
    const sc = Math.min(box.w / iw, box.h / ih, 2);
    W = Math.round(iw * sc);
    H = Math.round(ih * sc);
    canvas.width = Math.round(W * DPR);
    canvas.height = Math.round(H * DPR);
    fitCanvas();

    let bx;
    [S.base, bx] = makeCanvas();
    bx.drawImage(src, 0, 0, W, H);
    [S.face, S.faceCtx] = makeCanvas();
    [S.stain, S.stainCtx] = makeCanvas();
    [S.blood, S.bloodCtx] = makeCanvas();
    [S.scratch, S.scratchCtx] = makeCanvas();
    [S.mask, S.maskCtx] = makeCanvas();
    [S.flush, S.flushCtx] = makeCanvas();

    resetDamage();

    let pts = null;
    if (preset) {
      const k = W / iw;
      pts = {};
      for (const key of ['e1', 'e2', 'm']) pts[key] = { x: preset[key].x * k, y: preset[key].y * k };
    } else {
      pts = await autoDetect(src, W / iw);
    }
    if (!pts) {
      pts = {
        e1: { x: W * 0.40, y: H * 0.43 },
        e2: { x: W * 0.60, y: H * 0.43 },
        m:  { x: W * 0.50, y: H * 0.66 },
      };
    }
    S.pts = pts;
    computeGeo();
    buildMarkers();

    dropzone.hidden = true;
    wrap.hidden = false;
    hud.hidden = false;
    S.ready = true;
    // known face points (the dummy) go straight to the fight; photos get the marker step first
    S.teethVisible = !!opts.teeth;   // uploads default to a closed mouth; tick 'Teeth showing' if not
    teethChk.checked = S.teethVisible;
    if (opts.fight) startFight(); else startCalibrate();
  }

  // Room available for the play area. On phones leave space below for the meters.
  function fitBox() {
    const vw = window.visualViewport ? window.visualViewport.width : window.innerWidth;
    const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
    const narrow = vw <= 700;
    return {
      w: Math.min((stageEl.clientWidth || vw) || vw, 960),
      h: Math.max(narrow ? 260 : 340, Math.min(vh - (narrow ? 250 : 170), 820)),
    };
  }
  // Display size only (logical W/H stay fixed so damage keeps its place)
  function fitCanvas() {
    if (!W) return;
    const box = fitBox();
    const k = Math.min(box.w / W, box.h / H);
    canvas.style.width = Math.floor(W * k) + 'px';
  }
  let fitTimer = 0;
  const refit = () => { clearTimeout(fitTimer); fitTimer = setTimeout(() => { fitCanvas(); if (S.pts) placeMarkers(); }, 120); };
  window.addEventListener('resize', refit);
  window.addEventListener('orientationchange', refit);
  if (window.visualViewport) window.visualViewport.addEventListener('resize', refit);

  // Chrome's experimental FaceDetector, if the browser has it. Otherwise markers start at a guess.
  async function autoDetect(src, k) {
    if (!('FaceDetector' in window)) return null;
    try {
      const fd = new window.FaceDetector({ fastMode: false, maxDetectedFaces: 1 });
      const faces = await fd.detect(src);
      if (!faces.length) return null;
      const f = faces[0];
      const avg = (l) => {
        const L = l.locations || [];
        if (!L.length) return null;
        return { x: L.reduce((s, p) => s + p.x, 0) / L.length * k, y: L.reduce((s, p) => s + p.y, 0) / L.length * k };
      };
      const lm = f.landmarks || [];
      const eyes = lm.filter((l) => l.type === 'eye').map(avg).filter(Boolean);
      const mouth = lm.filter((l) => l.type === 'mouth').map(avg).filter(Boolean)[0];
      if (eyes.length >= 2 && mouth) {
        eyes.sort((a, b) => a.x - b.x);
        return { e1: eyes[0], e2: eyes[1], m: mouth };
      }
      const b = f.boundingBox;
      return {
        e1: { x: (b.x + b.width * 0.3) * k, y: (b.y + b.height * 0.4) * k },
        e2: { x: (b.x + b.width * 0.7) * k, y: (b.y + b.height * 0.4) * k },
        m:  { x: (b.x + b.width * 0.5) * k, y: (b.y + b.height * 0.78) * k },
      };
    } catch (e) {
      return null;
    }
  }

  function computeGeo() {
    const { e1, e2, m } = S.pts;
    const em = { x: (e1.x + e2.x) / 2, y: (e1.y + e2.y) / 2 };
    const ed = Math.max(12, dist(e1, e2));
    let ang = Math.atan2(e2.y - e1.y, e2.x - e1.x);
    if (Math.abs(ang) > Math.PI / 2) ang -= Math.sign(ang) * Math.PI;
    const md = Math.max(10, dist(em, m));
    S.geo = {
      e1, e2, m, em, ed, ang,
      cx: em.x + (m.x - em.x) * 0.3,
      cy: em.y + (m.y - em.y) * 0.3,
      rx: Math.max(ed * 1.15, md * 1.1),
      ry: Math.max(ed * 1.55, md * 1.75),
      nose: { x: em.x + (m.x - em.x) * 0.62, y: em.y + (m.y - em.y) * 0.62 },
      tw: ed * 0.085,
      th: ed * 0.11,
    };
    buildMasks();
    S.dirty = true;
  }

  function faceEllipsePath(c, scale = 1) {
    const g = S.geo;
    c.beginPath();
    c.ellipse(g.cx, g.cy, g.rx * scale, g.ry * scale, g.ang, 0, TAU);
  }

  function buildMasks() {
    const g = S.geo;
    for (const [c, col] of [[S.maskCtx, '0,0,0'], [S.flushCtx, '255,110,100']]) {
      wipe(c);
      c.save();
      c.translate(g.cx, g.cy);
      c.rotate(g.ang);
      c.scale(g.rx, g.ry);
      const gr = c.createRadialGradient(0, 0, 0, 0, 0, 1);
      gr.addColorStop(0, `rgba(${col},1)`);
      gr.addColorStop(0.75, `rgba(${col},1)`);
      gr.addColorStop(1, `rgba(${col},0)`);
      c.fillStyle = gr;
      c.beginPath();
      c.arc(0, 0, 1, 0, TAU);
      c.fill();
      c.restore();
    }
  }

  // normalised distance from face centre (1 = on the ellipse edge)
  function faceNorm(x, y) {
    const g = S.geo;
    const dx = x - g.cx, dy = y - g.cy;
    const c = Math.cos(-g.ang), s = Math.sin(-g.ang);
    const lx = dx * c - dy * s, ly = dx * s + dy * c;
    return Math.hypot(lx / g.rx, ly / g.ry);
  }

  function resetDamage() {
    S.damage = 0;
    S.punches = 0;
    S.best = 0;
    S.eyeBonus = [0, 0];
    S.mouthHits = 0;
    S.teeth = [null, null, null, null, null, null];
    S.nosebleed = false;
    S.ko = false;
    S.drips = [];
    S.particles = [];
    S.fx = [];
    S.jolt = { x: 0, y: 0, vx: 0, vy: 0, rot: 0, vr: 0, sq: 0 };
    if (S.stainCtx) wipe(S.stainCtx);
    if (S.bloodCtx) wipe(S.bloodCtx);
    S.dirty = true;
    updateHUD();
  }

  // ---------- markers / calibration ----------
  const MARKER_LABELS = { e1: 'Eye', e2: 'Eye', m: 'Mouth' };
  function buildMarkers() {
    markersEl.innerHTML = '';
    for (const key of ['e1', 'e2', 'm']) {
      const d = document.createElement('div');
      d.className = 'marker';
      d.dataset.key = key;
      d.dataset.label = MARKER_LABELS[key];
      markersEl.appendChild(d);
      d.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        d.setPointerCapture(ev.pointerId);
        d.classList.add('drag');
        const move = (e) => {
          const p = toLogical(e);
          S.pts[key] = { x: clamp(p.x, 0, W), y: clamp(p.y, 0, H) };
          placeMarkers();
          computeGeo();
        };
        const up = () => {
          d.classList.remove('drag');
          d.removeEventListener('pointermove', move);
          d.removeEventListener('pointerup', up);
          d.removeEventListener('pointercancel', up);
        };
        d.addEventListener('pointermove', move);
        d.addEventListener('pointerup', up);
        d.addEventListener('pointercancel', up);
      });
    }
    placeMarkers();
  }
  function placeMarkers() {
    for (const d of markersEl.children) {
      const p = S.pts[d.dataset.key];
      d.style.left = (p.x / W * 100) + '%';
      d.style.top = (p.y / H * 100) + '%';
    }
  }
  function startCalibrate() {
    S.mode = 'calibrate';
    S.charging = false;
    markersEl.hidden = false;
    calibBar.hidden = false;
    wrap.classList.remove('fighting');
    fistEl.classList.remove('show');
    placeMarkers();
  }
  function startFight() {
    computeGeo();
    S.teethVisible = teethChk.checked;
    sampleLipColor();
    S.mode = 'fight';
    markersEl.hidden = true;
    calibBar.hidden = true;
    wrap.classList.add('fighting');
    S.dirty = true;
  }

  // ---------- input ----------
  function toLogical(e) {
    const r = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) * W / r.width,
      y: (e.clientY - r.top) * H / r.height,
      cx: e.clientX - r.left,
      cy: e.clientY - r.top,
    };
  }
  function trackPointer(e) {
    const p = toLogical(e);
    S.ptr.touch = e.pointerType === 'touch' || e.pointerType === 'pen';
    S.ptr.x = p.x; S.ptr.y = p.y; S.ptr.cx = p.cx; S.ptr.cy = p.cy;
  }
  function chargeLevel() {
    if (!S.charging) return 0;
    return clamp((performance.now() - S.chargeStart) / CHARGE_MS);
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (S.mode !== 'fight' || e.button > 0) return;
    e.preventDefault();
    ensureAudio();
    trackPointer(e);
    S.ptr.inside = true;
    try { canvas.setPointerCapture(e.pointerId); } catch (_) { /* ignore */ }
    S.charging = true;
    S.chargeStart = performance.now();
    fistEl.classList.add('show');
  });
  canvas.addEventListener('pointermove', (e) => {
    trackPointer(e);
    if (S.mode === 'fight' && !(S.ptr.touch && !S.charging)) fistEl.classList.add('show');
  });
  canvas.addEventListener('pointerenter', () => { S.ptr.inside = true; });
  canvas.addEventListener('pointerleave', () => {
    S.ptr.inside = false;
    if (!S.charging && !S.fistAnim) fistEl.classList.remove('show');
  });
  const release = (e) => {
    if (!S.charging) return;
    trackPointer(e);
    const c = chargeLevel();
    S.charging = false;
    punch(S.ptr.x, S.ptr.y, 0.08 + 0.92 * c);
    if (S.ptr.touch) setTimeout(() => { if (!S.charging) fistEl.classList.remove('show'); }, 450);
  };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', () => { S.charging = false; });
  window.addEventListener('pointerup', release);
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') S.charging = false; });
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  // iOS: stop long-press callout, magnifier, text selection, scroll and double-tap zoom on the play area
  for (const t of ['touchstart', 'touchmove', 'touchend']) {
    wrap.addEventListener(t, (e) => { if (S.mode === 'fight' || e.target.classList.contains('marker')) e.preventDefault(); }, { passive: false });
  }
  for (const t of ['gesturestart', 'gesturechange']) wrap.addEventListener(t, (e) => e.preventDefault());
  // iOS only lets Web Audio start from a touchend/click
  const unlockAudio = () => {
    ensureAudio();
    if (AC) {
      const b = AC.createBuffer(1, 1, 22050), src = AC.createBufferSource();
      src.buffer = b; src.connect(AC.destination); src.start(0);
      if (AC.state === 'running') {
        document.removeEventListener('touchend', unlockAudio, true);
        document.removeEventListener('click', unlockAudio, true);
      }
    }
  };
  document.addEventListener('touchend', unlockAudio, true);
  document.addEventListener('click', unlockAudio, true);

  // ---------- the punch ----------
  const WORDS = {
    soft: ['tap', 'pat', 'boop', 'poke'],
    mid: ['POW!', 'BAM!', 'SMACK!', 'WHAP!', 'BIFF!'],
    hard: ['KA-POW!', 'WHAMMO!', 'CRUNCH!', 'BOOM!', 'THWACK!'],
  };

  function punch(x, y, f) {
    S.fistAnim = { t: 0, f };
    const g = S.geo;

    if (faceNorm(x, y) > 1.08) {
      sfxWhoosh();
      addText('MISS', x, y, 30, '#ddd', 0.7);
      return;
    }

    S.punches++;
    S.best = Math.max(S.best, f);
    const before = S.damage;
    S.damage = Math.min(150, S.damage + 1 + 11 * Math.pow(f, 1.6));
    const D = S.damage;

    // head snaps away from the side that got hit
    let dx = g.cx - x, dy = g.cy - y;
    const dl = Math.hypot(dx, dy);
    if (dl < g.ed * 0.15) { const a = rand(0, TAU); dx = Math.cos(a); dy = Math.sin(a); } else { dx /= dl; dy /= dl; }
    const imp = 180 + 720 * f;
    S.jolt.vx += dx * imp;
    S.jolt.vy += dy * imp * 0.7;
    S.jolt.vr += dx * (0.5 + 1.6 * f);
    S.jolt.sq = 0.05 + 0.07 * f;
    S.shake = Math.max(S.shake, 3 + 16 * f);
    if (f > 0.7) S.flash = 0.25 + 0.3 * (f - 0.7);

    // bruising & redness (persistent)
    paintBruise(x, y, f);

    // black eyes: hits near an eye make it worse
    [g.e1, g.e2].forEach((p, i) => {
      const d = dist({ x, y }, p) / g.ed;
      if (d < 0.6 && D > 10) S.eyeBonus[i] = clamp(S.eyeBonus[i] + f * 0.45 * (1 - d / 0.6), 0, 1);
    });

    // teeth
    const dm = dist({ x, y }, g.m) / g.ed;
    if (dm < 0.5 && f > 0.5 && D > 28) S.mouthHits++;
    const target = Math.min(6, Math.floor(clamp((D - 40) / 50) * 6) + S.mouthHits);
    let cracked = 0;
    while (S.teeth.filter(Boolean).length < target && cracked < 2) {
      if (!breakTooth()) break;
      cracked++;
    }
    if (cracked) {
      sfxCrack();
      const tp = g.m;
      setTimeout(() => addText('CRACK!', tp.x + rand(-30, 30), tp.y + g.ed * 0.4, 26, '#fff', 0.9), 80);
    }

    // blood
    const bloodAmt = sm(52, 95, D);
    if (bloodAmt > 0) {
      if (f > 0.25) splatter(x, y, bloodAmt * (0.4 + 0.6 * f));
      spawnBloodSpray(x, y, Math.round((6 + 26 * f) * bloodAmt), f);
      if (f > 0.6) paintCut(x, y, f);
      if (Math.random() < bloodAmt * 0.6) spawnDrip(x, y + g.ed * 0.05, 1);
    } else if (f > 0.4) {
      spawnSweat(x, y, f);
    }
    // nosebleed
    const nearNose = dist({ x, y }, g.nose) / g.ed < 0.45;
    if ((!S.nosebleed && (D >= 60 || (nearNose && f > 0.5 && D > 35))) || (S.nosebleed && Math.random() < 0.45)) {
      S.nosebleed = true;
      nosebleed();
    }
    // mouth blood once teeth are going
    if (S.teeth.some(Boolean) && D > 55 && Math.random() < 0.5) {
      const side = pick([-1, 1]);
      const p = { x: g.m.x + Math.cos(g.ang) * side * g.ed * 0.3, y: g.m.y + Math.sin(g.ang) * side * g.ed * 0.3 };
      spawnDrip(p.x, p.y, 1.1);
    }

    // comic impact
    addRing(x, y, g.ed * (0.4 + 0.8 * f));
    const words = f < 0.25 ? WORDS.soft : f < 0.65 ? WORDS.mid : WORDS.hard;
    addText(pick(words), x + rand(-20, 20), y - g.ed * 0.35, 22 + 40 * f, f < 0.25 ? '#fff' : f < 0.65 ? '#ffd23f' : '#ff4b2b', 0.85);

    sfxPunch(f, D > 55);

    if (before < 100 && D >= 100) {
      S.ko = true;
      sfxBell();
      setTimeout(() => addText('K.O.!', W / 2, H * 0.45, Math.min(W, H) * 0.28, '#ff2a1a', 2.4, true), 120);
    }

    S.dirty = true;
    updateHUD();
  }

  // ---------- persistent damage painting ----------
  function paintStain(fn) {
    const x = S.scratchCtx;
    wipe(x);
    fn(x);
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(S.mask, 0, 0, W, H);
    x.globalCompositeOperation = 'source-over';
    S.stainCtx.globalCompositeOperation = 'multiply';
    S.stainCtx.drawImage(S.scratch, 0, 0, W, H);
    S.stainCtx.globalCompositeOperation = 'source-over';
  }

  function paintBruise(x, y, f) {
    const ed = S.geo.ed, D = S.damage;
    const r = ed * (0.28 + 0.3 * f);
    paintStain((c) => {
      // fresh redness
      const a = 0.2 + 0.4 * f;
      radial(c, x, y, r, [[0, `rgba(205,35,35,${a})`], [0.5, `rgba(220,70,60,${a * 0.5})`], [1, 'rgba(230,90,80,0)']]);
      // bruise blotches
      const b = sm(14, 50, D) * (0.35 + 0.65 * f);
      if (b > 0.01) {
        const cols = ['85,30,110', '60,40,125', '115,40,95', '45,20,60'];
        for (let k = 0; k < 5; k++) {
          const an = rand(0, TAU), d = rand(0, r * 0.35);
          const col = cols[k % cols.length];
          radial(c, x + Math.cos(an) * d, y + Math.sin(an) * d, r * rand(0.25, 0.55),
            [[0, `rgba(${col},${0.55 * b})`], [0.6, `rgba(${col},${0.25 * b})`], [1, `rgba(${col},0)`]]);
        }
        if (D > 40) {
          // yellow-green halo of an older bruise
          radial(c, x, y, r * 1.25, [[0.55, 'rgba(170,170,70,0)'], [0.8, `rgba(170,165,80,${0.2 * b})`], [1, 'rgba(170,170,70,0)']]);
        }
      }
    });
  }

  function paintCut(x, y, f) {
    const b = S.bloodCtx, ed = S.geo.ed;
    const len = ed * (0.08 + 0.12 * f);
    const a = rand(0, Math.PI);
    const pts = [];
    const n = 6;
    for (let i = 0; i <= n; i++) {
      const t = i / n - 0.5;
      pts.push({
        x: x + Math.cos(a) * len * t + Math.cos(a + Math.PI / 2) * rand(-1, 1) * ed * 0.012,
        y: y + Math.sin(a) * len * t + Math.sin(a + Math.PI / 2) * rand(-1, 1) * ed * 0.012,
      });
    }
    const path = () => { b.beginPath(); b.moveTo(pts[0].x, pts[0].y); for (const p of pts) b.lineTo(p.x, p.y); };
    b.save();
    b.lineCap = 'round';
    b.lineJoin = 'round';
    path(); b.strokeStyle = 'rgba(170,20,20,0.5)'; b.lineWidth = ed * 0.04; b.stroke();
    path(); b.strokeStyle = 'rgba(55,0,0,0.95)'; b.lineWidth = ed * 0.013; b.stroke();
    b.restore();
  }

  function splatter(x, y, amt) {
    const b = S.bloodCtx, ed = S.geo.ed;
    b.save();
    radial(b, x, y, ed * (0.07 + 0.1 * amt), [[0, `rgba(110,0,0,${0.2 + 0.55 * amt})`], [1, 'rgba(110,0,0,0)']]);
    const n = 10 + Math.floor(45 * amt);
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU);
      const d = Math.pow(Math.random(), 1.7) * ed * (0.25 + 0.9 * amt);
      const r = 0.6 + Math.pow(Math.random(), 3) * ed * 0.05 * (0.6 + amt);
      const cx = x + Math.cos(a) * d, cy = y + Math.sin(a) * d;
      b.fillStyle = `rgba(${(100 + Math.random() * 70) | 0},0,${(Math.random() * 12) | 0},${rand(0.75, 1)})`;
      b.beginPath();
      if (Math.random() < 0.25) b.ellipse(cx, cy, r * 3, r * 0.8, a, 0, TAU);
      else b.arc(cx, cy, r, 0, TAU);
      b.fill();
    }
    b.restore();
  }

  function spawnDrip(x, y, scale = 1) {
    if (S.drips.length >= MAX_DRIPS) return;
    const ed = S.geo.ed;
    S.drips.push({
      x, y,
      vy: rand(45, 100),
      w: ed * rand(0.02, 0.04) * scale,
      life: rand(1.5, 4),
      c: (rand(110, 150)) | 0,
    });
  }
  function nosebleed() {
    const g = S.geo;
    for (const side of [-1, 1]) {
      if (Math.random() < 0.25) continue;
      const off = g.ed * 0.11 * side;
      const nx = g.nose.x + Math.cos(g.ang) * off - Math.sin(g.ang) * g.ed * 0.06;
      const ny = g.nose.y + Math.sin(g.ang) * off + Math.cos(g.ang) * g.ed * 0.06;
      radial(S.bloodCtx, nx, ny, g.ed * 0.05, [[0, 'rgba(120,0,0,0.9)'], [1, 'rgba(120,0,0,0)']]);
      spawnDrip(nx, ny, 1.2);
    }
  }

  function toothPos(i) {
    const g = S.geo;
    const u = (i - 2.5) * g.tw * 1.08;
    return { x: g.m.x + Math.cos(g.ang) * u, y: g.m.y + Math.sin(g.ang) * u };
  }
  function breakTooth() {
    const free = [];
    S.teeth.forEach((t, i) => { if (!t) free.push(i); });
    if (!free.length) return false;
    // front teeth go first (more satisfying)
    free.sort((a, b) => Math.abs(a - 2.5) - Math.abs(b - 2.5) + rand(-1.2, 1.2));
    const i = free[0];
    const gone = Math.random() < 0.75;
    S.teeth[i] = { type: gone ? 'gone' : 'chip', seed: Math.random() };
    const p = toothPos(i), g = S.geo;
    if (gone) {
      S.particles.push({
        type: 'tooth', x: p.x, y: p.y - g.th * 0.4,
        vx: rand(-260, 260), vy: rand(-650, -380),
        rot: rand(0, TAU), vr: rand(-14, 14), life: 2.2,
        w: g.tw, h: g.th,
      });
    }
    radial(S.bloodCtx, p.x, p.y, g.ed * 0.05, [[0, 'rgba(140,0,0,0.6)'], [1, 'rgba(140,0,0,0)']]);
    return true;
  }

  // ---------- transient effects ----------
  function spawnBloodSpray(x, y, n, f) {
    for (let i = 0; i < n; i++) {
      const a = rand(0, TAU);
      const sp = rand(150, 700) * (0.4 + f);
      S.particles.push({
        type: 'blood', x, y,
        vx: Math.cos(a) * sp, vy: Math.sin(a) * sp - rand(100, 350),
        r: rand(1.5, 5), life: rand(0.5, 1.1),
      });
    }
  }
  function spawnSweat(x, y, f) {
    for (let i = 0; i < 4 + 6 * f; i++) {
      const a = rand(-Math.PI, 0);
      const sp = rand(200, 500);
      S.particles.push({ type: 'sweat', x, y, vx: Math.cos(a) * sp, vy: Math.sin(a) * sp, r: rand(2, 4), life: rand(0.4, 0.8) });
    }
  }
  function addRing(x, y, size) { S.fx.push({ type: 'ring', x, y, size, t: 0, dur: 0.3 }); }
  function addText(text, x, y, size, color, dur, big) {
    S.fx.push({ type: 'text', text, x, y, size, color, t: 0, dur, rot: rand(-0.25, 0.25), big: !!big });
  }

  // ---------- per-frame update ----------
  function eyeLevel(i) { return clamp(sm(22, 65, S.damage) * 0.9 + S.eyeBonus[i]); }

  function update(dt) {
    // head spring
    const j = S.jolt, k = 220, c = 15;
    j.vx += (-k * j.x - c * j.vx) * dt; j.x += j.vx * dt;
    j.vy += (-k * j.y - c * j.vy) * dt; j.y += j.vy * dt;
    j.vr += (-k * j.rot - c * j.vr) * dt; j.rot += j.vr * dt;
    j.sq *= Math.exp(-dt * 10);
    S.shake *= Math.exp(-dt * 9);
    S.flash *= Math.exp(-dt * 8);

    // blood drips run down the face
    if (S.drips.length) {
      const b = S.bloodCtx;
      b.save();
      b.lineCap = 'round';
      for (const d of S.drips) {
        const ny = d.y + d.vy * dt;
        const nx = d.x + rand(-0.4, 0.4);
        b.strokeStyle = `rgba(${d.c},0,0,0.92)`;
        b.lineWidth = d.w;
        b.beginPath(); b.moveTo(d.x, d.y); b.lineTo(nx, ny); b.stroke();
        d.x = nx; d.y = ny;
        d.vy = Math.max(6, d.vy * (1 - 0.45 * dt));
        d.w *= (1 - 0.1 * dt);
        d.life -= dt;
      }
      b.restore();
      S.drips = S.drips.filter((d) => d.life > 0 && d.y < H + 10);
      S.dirty = true;
    }

    for (const p of S.particles) {
      p.vy += 1500 * dt;
      p.x += p.vx * dt; p.y += p.vy * dt;
      if (p.vr) p.rot += p.vr * dt;
      p.life -= dt;
    }
    S.particles = S.particles.filter((p) => p.life > 0 && p.y < H + 60);

    for (const e of S.fx) e.t += dt;
    S.fx = S.fx.filter((e) => e.t < e.dur);

    if (S.fistAnim) { S.fistAnim.t += dt; if (S.fistAnim.t > 0.2) S.fistAnim = null; }
    updateFist();
    updatePower();
  }

  function updateFist() {
    if (S.mode !== 'fight') return;
    let s = 1, rot = -12, jx = 0, jy = 0;
    const ch = chargeLevel();
    if (S.charging) {
      s = 1 - 0.38 * ch;                         // pulling the fist back
      jx = rand(-1, 1) * ch * 4;
      jy = rand(-1, 1) * ch * 4;
      rot = -12 - 18 * ch;
    }
    if (S.fistAnim) {
      const t = S.fistAnim.t / 0.2;
      const peak = 1.25 + 1.0 * S.fistAnim.f;
      s = t < 0.35 ? lerp(0.65, peak, t / 0.35) : lerp(peak, 1, (t - 0.35) / 0.65);
      rot = 0;
    }
    fistEl.classList.toggle('maxed', S.charging && ch >= 1);
    // on touch, float the fist above the finger so it isn't hidden; it drops onto the spot as it lands
    let lift = S.ptr.touch ? 70 : 0;
    if (S.fistAnim && lift) lift *= Math.max(0, 1 - S.fistAnim.t / 0.07);
    fistEl.style.transform = `translate(${S.ptr.cx + jx}px, ${S.ptr.cy + jy - lift}px) translate(-50%, -50%) scale(${s}) rotate(${rot}deg)`;
  }

  function updatePower() {
    const ch = chargeLevel();
    const f = S.charging ? 0.08 + 0.92 * ch : 0;
    powFill.style.width = (f * 100).toFixed(1) + '%';
    powLabel.textContent = !S.charging ? '—' : ch >= 1 ? 'MAXIMUM!' : f < 0.3 ? 'Jab' : f < 0.7 ? 'Hook' : 'Haymaker';
  }

  const STAGES = [
    [0, 'Pristine'], [1, 'Flushed'], [18, 'Bruised'], [38, 'Busted up'], [58, 'Bloodied'], [100, 'K.O.!'],
  ];
  function updateHUD() {
    const D = S.damage;
    dmgFill.style.width = Math.min(100, D).toFixed(1) + '%';
    dmgPct.textContent = Math.min(100, Math.round(D)) + '%';
    let label = STAGES[0][1];
    for (const [th, l] of STAGES) if (D >= th) label = l;
    dmgLabel.textContent = label;
    punchCountEl.textContent = S.punches;
    bestHitEl.textContent = Math.round(S.best * 100) + '%';
  }

  // ---------- rendering ----------
  function swell(cx, cy, r, amt) {
    if (amt < 0.005) return;
    const x = S.scratchCtx;
    wipe(x);
    x.save();
    x.translate(cx, cy); x.scale(1 + amt, 1 + amt); x.translate(-cx, -cy);
    x.drawImage(S.face, 0, 0, W, H);
    x.restore();
    x.globalCompositeOperation = 'destination-in';
    const gr = x.createRadialGradient(cx, cy, 0, cx, cy, r);
    gr.addColorStop(0, 'rgba(0,0,0,1)');
    gr.addColorStop(0.55, 'rgba(0,0,0,0.9)');
    gr.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = gr;
    x.fillRect(0, 0, W, H);
    x.globalCompositeOperation = 'source-over';
    S.faceCtx.drawImage(S.scratch, 0, 0, W, H);
  }

  // soft elliptical blob: radial gradient squashed to ry/rx
  function blob(c, x, y, rx, ry, stops) {
    c.save();
    c.translate(x, y);
    c.scale(1, ry / rx);
    radial(c, 0, 0, rx, stops);
    c.restore();
  }

  // A periorbital bruise: darkest in a crescent along the lower lid and in the upper lid
  // crease, heavier toward the nose, fading out across the orbit. Fresh it's red-purple;
  // as it deepens the core goes near-black plum and a yellow-green halo spreads round it.
  // Painted on the scratch canvas, the eye opening is cut back out, then multiplied on.
  function drawBlackEye(c, p, e, other) {
    const g = S.geo, ed = g.ed;
    const ew = ed * 0.24;          // half the eye's width
    const eh = ed * 0.08;          // half the eye opening's height
    // which local x direction points at the nose (toward the other eye)
    const nx = Math.sign(Math.cos(g.ang) * (other.x - p.x) + Math.sin(g.ang) * (other.y - p.y)) || 1;
    const age = sm(0.45, 1, e);    // 0 = fresh and red, 1 = deep with a yellow-green rim
    const x = S.scratchCtx;
    wipe(x);
    x.save();
    x.translate(p.x, p.y);
    x.rotate(g.ang);

    // diffuse swelling over the whole orbit, sitting low and toward the nose
    blob(x, nx * ew * 0.12, eh * 0.9, ew * 1.65, ew * 1.3, [
      [0, `rgba(120,50,100,${0.5 * e})`],
      [0.55, `rgba(150,70,110,${0.32 * e})`],
      [0.85, `rgba(${lerp(190, 165, age) | 0},${lerp(80, 140, age) | 0},${lerp(95, 90, age) | 0},${0.14 * e})`],
      [1, 'rgba(180,120,110,0)'],
    ]);

    // ageing halo: yellow-green ring at the edge
    if (age > 0) {
      blob(x, nx * ew * 0.1, eh, ew * 2.05, ew * 1.6, [
        [0.55, 'rgba(180,175,90,0)'],
        [0.78, `rgba(178,170,88,${0.32 * age})`],
        [1, 'rgba(180,175,90,0)'],
      ]);
    }

    // lower-lid crescent: a row of soft blobs following the lid line, darkest near the nose
    const core = `${lerp(95, 48, age) | 0},${lerp(25, 8, age) | 0},${lerp(60, 45, age) | 0}`;
    const mid = `${lerp(140, 85, age) | 0},${lerp(40, 30, age) | 0},${lerp(80, 95, age) | 0}`;
    for (let k = 0; k <= 8; k++) {
      const t = k / 4 - 1;                                   // -1 outer corner .. 1 inner corner
      const bx = t * ew * 0.95 * nx;
      const by = eh * 0.55 + (1 - t * t) * ew * 0.34;
      const r = ew * (0.44 - 0.13 * Math.abs(t));
      const a = 0.42 * e * (1 + 0.35 * Math.max(0, t));
      blob(x, bx, by, r, r * 0.72, [[0, `rgba(${core},${a})`], [0.5, `rgba(${mid},${a * 0.55})`], [1, `rgba(${mid},0)`]]);
    }

    // upper-lid crease, fainter, arching under the brow
    for (let k = 0; k <= 6; k++) {
      const t = k / 3 - 1;
      const bx = t * ew * 0.9 * nx;
      const by = -eh * 1.15 - (1 - t * t) * ew * 0.3;
      const r = ew * (0.36 - 0.1 * Math.abs(t));
      const a = 0.3 * e * (1 + 0.3 * Math.max(0, t));
      blob(x, bx, by, r, r * 0.6, [[0, `rgba(${core},${a})`], [0.6, `rgba(${mid},${a * 0.45})`], [1, `rgba(${mid},0)`]]);
    }

    // clear the eye opening itself so the eye still reads (lids keep a little colour)
    x.globalCompositeOperation = 'destination-out';
    blob(x, 0, 0, ew * 0.98, eh * 1.15, [[0, 'rgba(0,0,0,0.92)'], [0.7, 'rgba(0,0,0,0.75)'], [1, 'rgba(0,0,0,0)']]);
    x.globalCompositeOperation = 'source-over';

    // when it's bad, blood bleeds into the white of the eye (outer side first)
    const bleed = sm(0.65, 1, e);
    if (bleed > 0) {
      blob(x, -nx * ew * 0.55, eh * 0.1, ew * 0.3, eh * 0.75, [[0, `rgba(200,20,30,${0.6 * bleed})`], [0.6, `rgba(205,40,45,${0.35 * bleed})`], [1, 'rgba(210,60,60,0)']]);
      blob(x, nx * ew * 0.55, eh * 0.2, ew * 0.2, eh * 0.55, [[0, `rgba(200,25,35,${0.4 * bleed})`], [1, 'rgba(210,60,60,0)']]);
    }
    x.restore();

    c.drawImage(S.scratch, 0, 0, W, H);   // c is in multiply mode
  }

  function drawTeeth(c) {
    const g = S.geo, tw = g.tw, th = g.th;
    S.teeth.forEach((t, i) => {
      if (!t) return;
      c.save();
      c.translate(g.m.x, g.m.y);
      c.rotate(g.ang);
      const u = (i - 2.5) * tw * 1.08;
      c.translate(u, S.teethVisible ? 0 : smileY(fakeMouthGeom(), u) * 0.85);
      c.fillStyle = 'rgba(28,4,6,0.93)';
      c.beginPath();
      if (t.type === 'gone') {
        c.moveTo(-tw / 2, -th * 0.9);
        c.lineTo(tw / 2, -th * 0.9);
        c.lineTo(tw / 2, th * 0.15);
        c.lineTo(tw * 0.2, th * 0.04);
        c.lineTo(-tw * 0.1, th * 0.2);
        c.lineTo(-tw / 2, th * 0.08);
        c.closePath();
        c.fill();
        c.fillStyle = 'rgba(150,10,20,0.85)';
        c.fillRect(-tw / 2, -th * 0.95, tw, th * 0.24);
      } else {
        const s = t.seed < 0.5 ? -1 : 1;
        c.moveTo(s * tw / 2, th * 0.15);
        c.lineTo(s * tw / 2, -th * 0.5);
        c.lineTo(s * tw * 0.05, -th * 0.1);
        c.lineTo(-s * tw * 0.15, th * 0.15);
        c.closePath();
        c.fill();
      }
      c.restore();
    });
  }

  // Average colour just around the mouth marker, so the fake lips blend with the photo
  function sampleLipColor() {
    const g = S.geo, fallback = [168, 80, 80];
    try {
      const x = S.base.getContext('2d');
      const sx = Math.round((g.m.x - g.ed * 0.15) * DPR), sy = Math.round((g.m.y - g.ed * 0.05) * DPR);
      const sw = Math.max(1, Math.round(g.ed * 0.3 * DPR)), sh = Math.max(1, Math.round(g.ed * 0.1 * DPR));
      const d = x.getImageData(sx, sy, sw, sh).data;
      let r = 0, gg = 0, b = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) { if (d[i + 3] < 200) continue; r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++; }
      S.lip = n ? [r / n, gg / n, b / n].map(Math.round) : fallback;
    } catch (e) {
      S.lip = fallback;   // canvas can be unreadable when opened from file://
    }
  }

  // stable pseudo-random per index, so the mouth doesn't flicker between frames
  const prand = (i) => { const v = Math.sin(i * 127.1 + 311.7) * 43758.5453; return v - Math.floor(v); };

  // Shape of the fake mouth: a lopsided, dazed grin. Corners lift more as it opens,
  // the left a bit higher than the right.
  function fakeMouthGeom() {
    const g = S.geo;
    const open = Math.max(sm(25, 55, S.damage), S.teeth.some(Boolean) ? 0.75 : 0);
    const lift = g.th * (0.7 + 0.6 * open);
    return { open, mw: g.ed * 0.36, cuL: lift * 1.2, cuR: lift * 0.75 };
  }
  // height of the grin's curve at horizontal offset u (negative = up); matches the corners
  function smileY(m, u) {
    const t = clamp(u / m.mw, -1, 1);
    return -((m.cuL + m.cuR) / 2) * t * t + ((m.cuL - m.cuR) / 2) * t;
  }

  // For photos with a closed mouth: a mouth that splits open as the damage builds, showing
  // teeth in the same slots the tooth-break logic uses, so the broken ones show as gaps.
  function drawFakeMouth(c) {
    const D = S.damage, g = S.geo;
    const m = fakeMouthGeom();
    const { open, mw, cuL, cuR } = m;
    if (open < 0.01) return;
    const ed = g.ed, tw = g.tw, th = g.th;
    const top = -th * 1.1;                     // upper lip edge at the centre
    const bot = th * (0.35 + 1.3 * open);      // lower lip edge, drops as it opens
    const blood = sm(52, 95, D);
    // the sample usually catches some skin too, so pull it toward a swollen-lip red
    const [lr, lg, lb] = (S.lip || [168, 80, 80]).map((v, i) => Math.round((v * 0.5 + [165, 62, 66][i] * 0.5) * 0.92));
    const lip = `rgb(${lr},${lg},${lb})`;
    const lipDark = `rgb(${(lr * 0.6) | 0},${(lg * 0.4) | 0},${(lb * 0.42) | 0})`;
    const shape = () => {
      c.beginPath();
      // upper lip: corners up, centre dips to just above the teeth
      const cy = (8 * top + cuL + cuR) / 6;
      c.moveTo(-mw, -cuL);
      c.bezierCurveTo(-mw * 0.45, cy, mw * 0.45, cy, mw, -cuR);
      // lower lip: deeper U under the teeth
      c.bezierCurveTo(mw * 0.5, bot * 1.35, -mw * 0.5, bot * 1.35, -mw, -cuL);
      c.closePath();
    };

    c.save();
    c.translate(g.m.x, g.m.y);
    c.rotate(g.ang);
    c.globalAlpha = clamp(open * 1.6);

    // puffy lips, blurred so they melt into the photo
    c.save();
    c.shadowColor = lipDark;
    c.shadowBlur = ed * 0.06;
    c.lineWidth = ed * (0.06 + 0.03 * open);
    c.strokeStyle = lip;
    c.lineJoin = 'round';
    shape();
    c.stroke();
    c.restore();

    // mouth interior
    shape();
    const ig = c.createLinearGradient(0, top, 0, bot);
    ig.addColorStop(0, '#3a070b');
    ig.addColorStop(1, '#120103');
    c.fillStyle = ig;
    c.fill();

    c.save();
    shape();
    c.clip();

    // gums
    const gumTop = top * 1.3 - Math.max(cuL, cuR);
    c.fillStyle = '#b4424b';
    c.fillRect(-mw, gumTop, mw * 2, -th * 0.82 - gumTop);

    // tongue
    c.fillStyle = 'rgba(125,25,35,0.75)';
    c.beginPath();
    c.ellipse(0, bot * 0.9, mw * 0.5, th * 0.45, 0, 0, TAU);
    c.fill();

    // lower teeth, once the jaw drops
    if (open > 0.45) {
      c.globalAlpha = clamp(open * 1.6) * clamp((open - 0.45) / 0.3);
      for (let i = 0; i < 6; i++) {
        const u = (i - 2.5) * tw * 0.95, w = tw * 0.86, h = th * 0.65;
        const y = bot * 0.97 - h + smileY(m, u) * 0.45;
        c.fillStyle = '#cfc6af';
        c.beginPath();
        c.roundRect(u - w / 2, y, w, h + th, [w * 0.3, w * 0.3, 0, 0]);
        c.fill();
      }
      c.globalAlpha = clamp(open * 1.6);
    }

    // upper teeth: slots 0..5 line up with S.teeth, plus a side tooth each end
    for (let i = -1; i <= 6; i++) {
      const side = i < 0 || i > 5;
      const u = (i - 2.5) * tw * 1.08;
      const w = tw * 0.97 * (side ? 0.9 : 1);
      const h = th * (side ? 0.92 : 1.05);
      const y0 = -th * 0.9 + smileY(m, u) * 0.85;   // teeth ride the grin's curve
      const tg = c.createLinearGradient(0, y0, 0, y0 + h);
      tg.addColorStop(0, side ? '#d6ccb4' : '#e8e1cd');
      tg.addColorStop(1, side ? '#e6dfcb' : '#fbf8ef');
      c.fillStyle = tg;
      c.beginPath();
      c.roundRect(u - w / 2, y0, w, h, [0, 0, w * 0.28, w * 0.28]);
      c.fill();
      c.strokeStyle = 'rgba(110,90,70,0.45)';
      c.lineWidth = 1;
      c.stroke();
    }

    // blood pooling in the mouth and running over the teeth
    if (blood > 0) {
      c.fillStyle = `rgba(130,0,5,${0.35 * blood})`;
      c.fillRect(-mw, gumTop, mw * 2, bot - gumTop);
      c.fillStyle = `rgba(120,0,0,${0.85 * blood})`;
      for (let k = 0; k < 7; k++) {
        const x = (prand(k) - 0.5) * mw * 1.7;
        const len = th * (0.4 + prand(k + 20) * 1.1) * blood;
        c.beginPath();
        c.roundRect(x - tw * 0.12, -th * 0.95 + smileY(m, x) * 0.85, tw * (0.15 + prand(k + 40) * 0.2), len, tw * 0.1);
        c.fill();
      }
    }
    c.restore();

    // inner lip edge
    c.lineWidth = ed * 0.012;
    c.strokeStyle = lipDark;
    shape();
    c.stroke();

    // smile creases curling up and out from each corner
    c.save();
    c.globalAlpha = clamp(open * 1.6) * 0.55;
    c.strokeStyle = lipDark;
    c.lineCap = 'round';
    c.lineWidth = ed * 0.014;
    c.shadowColor = lipDark;
    c.shadowBlur = ed * 0.02;
    for (const [sx, cu] of [[-1, cuL], [1, cuR]]) {
      c.beginPath();
      c.moveTo(sx * mw * 1.02, -cu + th * 0.15);
      c.quadraticCurveTo(sx * mw * 1.2, -cu - th * 0.1, sx * mw * 1.16, -cu - th * 0.75);
      c.stroke();
    }
    c.restore();
    c.restore();
  }

  // Build the battered face: photo -> flush -> bruises -> black eyes -> swelling -> teeth -> blood
  function compose() {
    const f = S.faceCtx, g = S.geo, D = S.damage;
    wipe(f);
    f.drawImage(S.base, 0, 0, W, H);

    f.globalCompositeOperation = 'multiply';
    const flush = sm(0, 35, D) * 0.5;
    if (flush > 0) { f.globalAlpha = flush; f.drawImage(S.flush, 0, 0, W, H); f.globalAlpha = 1; }
    f.drawImage(S.stain, 0, 0, W, H);
    [g.e1, g.e2].forEach((p, i) => { const e = eyeLevel(i); if (e > 0.02) drawBlackEye(f, p, e, i ? g.e1 : g.e2); });
    f.globalCompositeOperation = 'source-over';

    [g.e1, g.e2].forEach((p, i) => {
      const e = eyeLevel(i);
      const off = g.ed * 0.08;
      swell(p.x - Math.sin(g.ang) * off, p.y + Math.cos(g.ang) * off, g.ed * 0.42, 0.16 * e);
    });
    swell(g.m.x, g.m.y, g.ed * 0.42, 0.1 * sm(45, 95, D));

    if (!S.teethVisible) drawFakeMouth(f);
    drawTeeth(f);
    f.drawImage(S.blood, 0, 0, W, H);
  }

  function drawGuide() {
    ctx.save();
    ctx.setLineDash([8, 6]);
    ctx.lineWidth = 2;
    ctx.strokeStyle = 'rgba(255,197,49,0.9)';
    faceEllipsePath(ctx);
    ctx.stroke();
    ctx.restore();
  }

  function drawParticles() {
    for (const p of S.particles) {
      ctx.save();
      if (p.type === 'blood') {
        ctx.fillStyle = `rgba(150,0,0,${clamp(p.life * 2)})`;
        ctx.beginPath();
        const sp = Math.hypot(p.vx, p.vy);
        ctx.ellipse(p.x, p.y, p.r * (1 + sp / 900), p.r, Math.atan2(p.vy, p.vx), 0, TAU);
        ctx.fill();
      } else if (p.type === 'sweat') {
        ctx.fillStyle = `rgba(190,230,255,${clamp(p.life * 2) * 0.85})`;
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.r, 0, TAU);
        ctx.fill();
      } else if (p.type === 'tooth') {
        ctx.translate(p.x, p.y);
        ctx.rotate(p.rot);
        const w = p.w * 1.2, h = p.h * 1.3;
        ctx.fillStyle = '#f6f1e4';
        ctx.strokeStyle = '#8a7f6a';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(-w / 2, -h / 2);
        ctx.lineTo(w / 2, -h / 2);
        ctx.lineTo(w * 0.35, h / 2);
        ctx.lineTo(w * 0.05, h * 0.25);
        ctx.lineTo(-w * 0.3, h / 2);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
        ctx.fillStyle = 'rgba(160,0,0,0.8)';
        ctx.fillRect(-w * 0.35, h * 0.2, w * 0.6, h * 0.25);
      }
      ctx.restore();
    }
  }

  function drawFx() {
    for (const e of S.fx) {
      const q = e.t / e.dur;
      ctx.save();
      if (e.type === 'ring') {
        ctx.globalAlpha = 1 - q;
        ctx.strokeStyle = '#fff';
        ctx.lineWidth = 6 * (1 - q) + 1;
        ctx.beginPath();
        ctx.arc(e.x, e.y, e.size * (0.25 + q), 0, TAU);
        ctx.stroke();
        // comic burst lines
        ctx.strokeStyle = '#ffd23f';
        ctx.lineWidth = 3 * (1 - q) + 1;
        for (let i = 0; i < 10; i++) {
          const a = i / 10 * TAU + 0.2;
          const r1 = e.size * (0.35 + q * 0.8), r2 = r1 + e.size * 0.35 * (1 - q);
          ctx.beginPath();
          ctx.moveTo(e.x + Math.cos(a) * r1, e.y + Math.sin(a) * r1);
          ctx.lineTo(e.x + Math.cos(a) * r2, e.y + Math.sin(a) * r2);
          ctx.stroke();
        }
      } else if (e.type === 'text') {
        const pop = q < 0.12 ? lerp(0.3, 1.2, q / 0.12) : q < 0.22 ? lerp(1.2, 1, (q - 0.12) / 0.1) : 1;
        ctx.globalAlpha = q > 0.6 ? 1 - (q - 0.6) / 0.4 : 1;
        ctx.translate(e.x, e.y - (e.big ? 0 : q * 30));
        ctx.rotate(e.rot * (e.big ? 0.3 : 1));
        ctx.scale(pop, pop);
        ctx.font = `900 ${Math.round(e.size)}px ${COMIC}`;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(3, e.size * 0.14);
        ctx.strokeStyle = '#000';
        ctx.strokeText(e.text, 0, 0);
        ctx.fillStyle = e.color;
        ctx.fillText(e.text, 0, 0);
      }
      ctx.restore();
    }
  }

  function drawDizzyStars(now) {
    const g = S.geo;
    ctx.save();
    ctx.font = `${Math.round(g.ed * 0.32)}px serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const top = { x: g.cx + Math.sin(g.ang) * g.ry * 0.95, y: g.cy - Math.cos(g.ang) * g.ry * 0.95 };
    for (let i = 0; i < 4; i++) {
      const a = now * 0.003 + i / 4 * TAU;
      ctx.globalAlpha = 0.6 + 0.4 * Math.sin(a);
      ctx.fillText('⭐', top.x + Math.cos(a) * g.rx * 0.7, top.y + Math.sin(a) * g.ry * 0.12);
    }
    ctx.restore();
  }

  function render(now) {
    if (S.dirty) { compose(); S.dirty = false; }
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = '#0d0d10';
    ctx.fillRect(0, 0, W, H);
    ctx.save();
    if (S.shake > 0.2) ctx.translate(rand(-1, 1) * S.shake, rand(-1, 1) * S.shake);

    const g = S.geo, j = S.jolt;
    ctx.save();
    ctx.translate(g.cx + j.x, g.cy + j.y);
    ctx.rotate(j.rot);
    ctx.scale(1 + j.sq * 0.6, 1 - j.sq);
    ctx.translate(-g.cx, -g.cy);
    ctx.drawImage(S.face, 0, 0, W, H);
    ctx.restore();

    if (S.ko) {
      ctx.save();
      ctx.translate(j.x, j.y);
      drawDizzyStars(now);
      ctx.restore();
    }
    if (S.mode === 'calibrate') drawGuide();
    drawParticles();
    drawFx();
    ctx.restore();

    if (S.flash > 0.01) {
      ctx.fillStyle = `rgba(255,255,255,${S.flash})`;
      ctx.fillRect(0, 0, W, H);
    }
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    if (S.ready) { update(dt); render(now); }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);

  // ---------- test dummy ----------
  // dummy.png: a 600x720 cartoon. Marker spots are in its pixel space; update them if the image changes.
  const DUMMY = {
    src: 'dummy.png',
    w: 600,
    h: 720,
    pts: { e1: { x: 208, y: 336 }, e2: { x: 377, y: 335 }, m: { x: 287, y: 461 } },
    teeth: false,   // closed lips, so the fake grin is used
  };
  function loadDummy() {
    const img = new Image();
    img.onload = () => {
      // The preset points only fit the stock dummy. If dummy.png was swapped for another
      // image, treat it like an upload so the player places the markers.
      if (img.naturalWidth === DUMMY.w && img.naturalHeight === DUMMY.h) setupImage(img, DUMMY.pts, { fight: true, teeth: DUMMY.teeth });
      else setupImage(img);
    };
    img.onerror = () => { dropzone.hidden = false; };
    img.src = DUMMY.src;
  }

  // ---------- loading photos ----------
  function loadFile(file) {
    if (!file || !file.type.startsWith('image/')) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = async () => { await setupImage(img); URL.revokeObjectURL(url); };
    img.onerror = () => { URL.revokeObjectURL(url); alert('Could not read that image. Try a JPG or PNG.'); };
    img.src = url;
  }

  fileInput.addEventListener('change', () => { loadFile(fileInput.files[0]); fileInput.value = ''; });
  $('#dummyBtn').addEventListener('click', loadDummy);

  // start straight away with the test dummy
  loadDummy();

  ['dragenter', 'dragover'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); dropzone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((t) => document.addEventListener(t, (e) => { e.preventDefault(); dropzone.classList.remove('over'); }));
  document.addEventListener('drop', (e) => {
    const f = e.dataTransfer && e.dataTransfer.files[0];
    if (f) loadFile(f);
  });
  document.addEventListener('paste', (e) => {
    const item = [...(e.clipboardData ? e.clipboardData.items : [])].find((i) => i.type.startsWith('image/'));
    if (item) loadFile(item.getAsFile());
  });

  // ---------- buttons ----------
  $('#fightBtn').addEventListener('click', () => { ensureAudio(); startFight(); });
  $('#adjustBtn').addEventListener('click', startCalibrate);
  $('#healBtn').addEventListener('click', resetDamage);
  $('#newBtn').addEventListener('click', () => {
    S.ready = false;
    S.mode = 'upload';
    wrap.hidden = true;
    hud.hidden = true;
    dropzone.hidden = false;
    wrap.classList.remove('fighting');
  });
  muteBtn.addEventListener('click', () => {
    S.muted = !S.muted;
    muteBtn.textContent = 'Sound: ' + (S.muted ? 'off' : 'on');
  });
  $('#saveBtn').addEventListener('click', () => {
    canvas.toBlob(async (b) => {
      const file = new File([b], 'frapper-gaquer.png', { type: 'image/png' });
      if (IS_TOUCH && navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: 'Frapper Gaquer' }); return; } catch (e) { if (e.name === 'AbortError') return; }
      }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(b);
      a.download = 'frapper-gaquer.png';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    });
  });
})();
