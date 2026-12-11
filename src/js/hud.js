// Menu, HUD and results rendering. No game logic lives here.

import { clamp } from './math.js';
import { SCENARIOS, scenarioById } from './scenarios.js';
import {
  CAPTURE_RPC, CS2_M_YAW, RPC_LIMITS,
  cmPer360, cmPer360ToRpc, describe, gameById, gameToRpc,
  resolveHorizontalFovDeg, rpcToGame,
} from './sensitivity.js';

const $ = (selector) => document.querySelector(selector);

/* ── localStorage ────────────────────────────────────────────────────────
   Settings and run history survive reloads. Both helpers swallow storage
   errors (private mode, quota) — the app must work identically without. */
const STORE_SETTINGS = 'abc.settings.v1';
const STORE_RUNS = 'abc.runs.v1';
const RUN_HISTORY_CAP = 60;

function readStore(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeStore(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch { /* storage unavailable — session-only behaviour */ }
}

// 'micro' is a scenario from earlier builds; its stored runs stay readable.
const KNOWN_SCENARIOS = new Set([...SCENARIOS.map((s) => s.id), 'micro']);

// Every numeric field the results pipeline reads off a stored run. Anything
// else in the blob rides along untouched.
const RUN_NUMS = [
  'seed', 'score', 'shots', 'attempts', 'hits', 'duration_ms', 'planned_duration_ms',
  'radians_per_count', 'horizontal_fov_deg', 'hit_rate', 'accuracy',
  'median_time_to_hit_ms', 'median_reaction_ms', 'median_travel_ms',
  'median_correction_ms', 'median_efficiency', 'mean_overshoots',
  'median_hit_offset_counts', 'b_attempts', 'b_fired', 'b_fire_rate',
  'median_assist_duration_ms', 'median_assist_lag_ms',
  'median_assist_landing_error_counts',
];

/**
 * localStorage is writable by anything on the origin and survives schema
 * drift, so every stored run is re-validated on the way in. Returns null for
 * runs the pipeline cannot render (unknown scenario, no usable seed).
 */
function sanitizeRun(run) {
  if (!run || typeof run !== 'object') return null;
  if (!KNOWN_SCENARIOS.has(run.scenario)) return null;
  const clean = { ...run };
  for (const key of RUN_NUMS) clean[key] = num(run[key]);
  if (clean.seed === null) return null;
  clean.mode = run.mode === 'abcurves' ? 'abcurves' : 'human';
  clean.target_geometry = run.target_geometry === 'counts' ? 'counts' : 'angular';
  const reasons = {};
  if (run.reject_reasons && typeof run.reject_reasons === 'object') {
    for (const [reason, count] of Object.entries(run.reject_reasons)) {
      const n = num(count);
      if (n !== null) reasons[String(reason)] = n;
    }
  }
  clean.reject_reasons = reasons;
  return clean;
}

/** Number.parseFloat-with-bounds for an <input type=number>: NaN/empty → fallback. */
function boxNum(el, fallback) {
  // A type=number input's value is '' when empty or unparsable — never rely on
  // truthiness, or a legitimate 0 (e.g. "landing hold off") becomes the fallback.
  const n = el.value === '' ? NaN : Number(el.value);
  return clamp(Number.isFinite(n) ? n : fallback, Number(el.min), Number(el.max));
}

// Run length is a stepped index selector, not a continuous range: #duration's
// value is an index into this array, never milliseconds. Edit this one array to
// change the choices -- the tick row is built from its length.
const DURATION_STOPS = [15000, 30000, 45000, 60000, 90000, 120000, 180000, 300000];
const DEFAULT_DURATION_INDEX = 3;

// The ABCurves author's live-play tuning. The HTML value attributes carry the
// same numbers; this map exists so the reset button has one authority.
const ASSIST_DEV_DEFAULTS = {
  '#assist-cut-short': 90,
  '#assist-cut-long': 92,
  '#assist-ramp-lo': 150,
  '#assist-ramp-hi': 400,
  '#assist-max-ab': 1500,
  '#tracking-delay': 30,
};

const DEG = '°';

/* ── scenario glyphs ──────────────────────────────────────────────────────
   One drawing per scenario, every length derived from scenarios.js so a
   change there cannot make the picture lie. K is the single scale: it applies
   to distance and radius alike, so a ring next to the ruler is honestly that
   fraction of the flick. */
const GLYPH = {
  W: 180,
  H: 58,
  X0: 10, // crosshair x AND ruler origin
  Y: 24, // scene axis y
  SY: 48, // scale row y
  K: 0.33, // px per scenario unit -- 10 + 0.33 * 500 = 175, a 5px margin
  MAXU: 500, // ruler full scale (= largest distUnits[1] in SCENARIOS)
  TRAIL_S: 0.35, // seconds of target travel drawn as a motion trail
  ANGLE: -28, // motion heading, off-axis so it never merges with the ruler
};

// Where each concurrent target sits in the distance range. x carries magnitude;
// dy is decorative, so three equal rings do not read as one target three times.
const SPREAD = {
  1: [{ t: 0.50, dy: 0 }],
  3: [{ t: 0.25, dy: 5.5 }, { t: 0.55, dy: -5.5 }, { t: 0.85, dy: 2.5 }],
};

/* ── sensitivity sources ─────────────────────────────────────────────────
   The two games share one input row: they differ only in degrees per count. */
const MARKS = {
  // The two game glyphs are vendored from Simple Icons (CC0); trademarks
  // belong to their owners — they identify the games, nothing more.
  cs2: '<span class="gmark" style="--gm:#f0a02a"><svg viewBox="0 0 24 24" fill="currentColor">'
    + '<path d="M21.7101 3.2348a.0218.0218 0 0 1-.0216-.0215c.001-.0815.003-.3698.004-.424 0-.1292-.1428-.1831-.2117-.0829-.0113.016-.1457.212-.2287.3323a.0244.0244 0 0 1-.0198.0103h-6.5508a.0473.0473 0 0 1-.0473-.0463l-.0131-.177a.0477.0477 0 0 1 .056-.0477l.335.0319a.059.059 0 0 0 .0624-.0445l.2441-.989a.0475.0475 0 0 0-.0295-.0542l-.2268-.0848a.0427.0427 0 0 1-.0263-.0295c-.0412-.1722-.3766-1.3235-1.9935-1.581-.7867-.125-1.302.2107-1.577.4784a1.594 1.594 0 0 0-.3018.4095l-.0965.2125c-.008.0164-.046.2157-.046.234l.0513.9815a.109.109 0 0 0 .0422.0856l.3546.153-.1958.3244a.055.055 0 0 1-.053.0402s-.417.0108-.6227.0192c-.3856.0155-1.2444.4858-1.8773 1.8385-.6219 1.3282-.724 1.5496-.724 1.5496a.0736.0736 0 0 1-.0684.0398l-.5776.0019c-.0356 0-.0736.0285-.0886.0608l-.8982 2.5428c-.0149.0323-.006.081.0173.1081l.627.3918a.059.059 0 0 1 .0195.059l-.3274.9664a.1916.1916 0 0 1-.0235.0618l-.4343.3824a.1056.1056 0 0 0-.0356.059l-.5978 1.5308a.0632.0632 0 0 1-.0608.0455l-.3355.0018a.1633.1633 0 0 0-.162.1488l-.2007 2.2883a1.7194 1.7194 0 0 1-.0159.1207l-.1583.908a.128.128 0 0 1-.0333.0553l-.5584.4263c-.2559.2443-.5988.6903-.7665 1.0015l-1.86 3.9235c-.045.0833-.0811.227-.0788.3221l.1321.2354c.002.0842-.0319.4559-.0707.5307L.817 23.6545a.0985.0985 0 0 0-.003.0856l.0309.0706.0932.1859 1.8913.0029c.1173.0106.247-.1396.2507-.3005l.1027-1.2965-.0268-.1952 3.6063-4.232c.0942-.1146.222-.3168.2861-.4506l1.7186-3.7892a.1712.1712 0 0 1 .1004-.088l.1086-.035a.1694.1694 0 0 1 .1827.0528c.1505.1807.5042.781.6765 1.0315.1425.2079.8495 1.2304 1.1582 1.5675.0853.0926.3481.198.4658.2696a.083.083 0 0 1 .029.1119l-1.0298 1.8083-.4549 2.1357a.9542.9542 0 0 0-.0356.1526l-.4118 1.4831c.003.1873-.141.2856-.1527.5064l-.15 1.084a.0581.0581 0 0 0 .0582.0614l2.5445.014c.0951-.0003.1902-.0045.2854-.0067a1.1049 1.1049 0 0 0 .0755-.0069c.1242-.0158.5629-.0754.75-.1503.1097-.0388.1809-.0819.2268-.1295.1855-.1935.2002-.278.2034-.3975.001-.0212-.011-.0726-.0283-.1049-.0053-.0117-.0316-.0382-.059-.0477l-1.1815-.3562a.3693.3693 0 0 1-.1889-.1338l-.3172-.469a.0865.0865 0 0 1 .0173-.0973l.618-.609a.2017.2017 0 0 0 .0483-.072l1.9036-4.488c.089-.285.0595-.6056 0-.9445-.044-.2504-.6854-1.3264-.8532-1.6236-.1476-.262-1.0677-1.8707-1.286-2.2517-.0793-.1376-.1894-.1328-.2287-.276l-.0726-1.1173a.0398.0398 0 0 1 .0356-.0505l.3312-.0276a.093.093 0 0 0 .0741-.0487l1.147-2.1544a.0958.0958 0 0 0-.002-.094l-.2349-.2907a.0874.0874 0 0 1-.001-.0875l.3515-.3796a.054.054 0 0 1 .0736-.0206l.9343.5266a.3819.3819 0 0 0 .186.0505c.259-.0019.6858-.1549.908-.2906a.3833.3833 0 0 0 .1386-.148l.4583-1.0703c.006-.0136.0262-.0117.029.0028l.1278.5953a.0635.0635 0 0 0 .0788.0501l1.3494-.3a.0662.0662 0 0 0 .05-.0786l-.318-1.3437a.0716.0716 0 0 1 .009-.0534l.1313-.2036a.281.281 0 0 0 .036-.0814l.1589-.725a.0408.0408 0 0 1 .0397-.0323l3.7327.0047a.0916.0916 0 0 0 .0932-.0931v-.6336a.022.022 0 0 1 .0216-.0216h1.4393a.0465.0465 0 0 0 .0464-.0463v-.2855a.0465.0465 0 0 0-.0464-.0463h-1.4398z"/></svg></span>',
  valorant: '<span class="gmark" style="--gm:#ff4655"><svg viewBox="0 0 24 24" fill="currentColor">'
    + '<path d="M23.792 2.152a.252.252 0 0 0-.098.083c-3.384 4.23-6.769 8.46-10.15 12.69-.107.093-.025.288.119.265 2.439.003 4.877 0 7.316.001a.66.66 0 0 0 .552-.25c.774-.967 1.55-1.934 2.324-2.903a.72.72 0 0 0 .144-.49c-.002-3.077 0-6.153-.003-9.23.016-.11-.1-.206-.204-.167zM.077 2.166c-.077.038-.074.132-.076.205.002 3.074.001 6.15.001 9.225a.679.679 0 0 0 .158.463l7.64 9.55c.12.152.308.25.505.247 2.455 0 4.91.003 7.365 0 .142.02.222-.174.116-.265C10.661 15.176 5.526 8.766.4 2.35c-.08-.094-.174-.272-.322-.184z"/></svg></span>',
  cm360: '<span class="gmark"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"'
    + ' stroke-width="1.5" stroke-linecap="round"><rect x="1.6" y="5" width="12.8" height="6" rx="1.4"/>'
    + '<path d="M4.6 5v2.2M8 5v3M11.4 5v2.2"/></svg></span>',
  rpc: '<span class="gmark"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor"'
    + ' stroke-width="1.5" stroke-linecap="round"><path d="M2.4 13.2A7 7 0 0 1 13.6 13.2"/>'
    + '<path d="M8 13.2 12.4 5.4"/></svg></span>',
};

const SOURCES = [
  { id: 'cs2', game: 'cs2', label: 'Counter-Strike 2', note: 'sensitivity' },
  { id: 'valorant', game: 'valorant', label: 'VALORANT', note: 'sensitivity' },
  { id: 'cm360', label: 'Centimetres / 360' + DEG, note: 'needs DPI' },
  { id: 'rpc', label: 'Radians / count', note: 'raw' },
];

/* ── primitives ─────────────────────────────────────────────────────────── */

const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v));
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// 60 stays "60 s" rather than "1:00": the run length everyone talks about is
// "a 60 second block", and m:ss only starts earning its keep above that.
function formatDuration(ms) {
  const s = Math.round(ms / 1000);
  return s <= 60 ? `${s} s` : `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function formatClock(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/* ── wave slider ────────────────────────────────────────────────────────── */

// Tick growth by distance from the thumb: the crest sits under the dot and
// falls off over two neighbours. scaleY only — the row's geometry never
// changes, so the ticks can never shift position, only stretch in place.
const WAVE_AMPS = [2.2, 1.7, 1.25, 1];

/**
 * One tick per detent, painted as a wave centred on the thumb. `describe`
 * turns the input's numeric value into { label, aria } for the value box and
 * aria-valuetext. Returns the paint function so hydration and reset can
 * repaint without faking events.
 */
function mountWaveSlider(range, ticksEl, valueEl, describe) {
  const min = Number(range.min);
  const step = Number(range.step) || 1;
  const count = Math.round((Number(range.max) - min) / step) + 1;
  ticksEl.innerHTML = Array.from({ length: count }, () => '<span class="slider-tick"></span>').join('');
  const marks = [...ticksEl.children];

  // Width-lock the value box to this slider's widest label (rendered invisibly
  // by .slider-val::after), so "30 ms" -> "100 ms" cannot nudge the slider.
  let widest = '';
  for (let i = 0; i < count; i += 1) {
    const { label } = describe(min + i * step);
    if (label.length > widest.length) widest = label;
  }
  valueEl.dataset.max = widest;

  const paint = () => {
    const index = Math.round((Number(range.value) - min) / step);
    marks.forEach((mark, i) => {
      mark.classList.toggle('past', i <= index);
      mark.classList.toggle('cur', i === index);
      const d = Math.abs(i - index);
      mark.style.setProperty('--amp', String(WAVE_AMPS[Math.min(d, WAVE_AMPS.length - 1)]));
    });
    const info = describe(Number(range.value));
    valueEl.textContent = info.label;
    range.setAttribute('aria-valuetext', info.aria ?? info.label);
  };

  range.addEventListener('input', paint);
  paint();
  return paint;
}

/* ── scenario cards ─────────────────────────────────────────────────────── */

/**
 * Honesty ledger: ruler = 500 units · band = distUnits · ring x = where in that
 * band the target sits · ring r = K × mean(radiusUnits) · ring count =
 * concurrent · trail = K × mean(speedUnits) × 0.35 s. timeoutMs and the radius
 * RANGE are deliberately not drawn: an rMin/rMax ring pair is 1.1 px apart on
 * Micro.
 */
function glyphFor(s) {
  const { X0, Y, SY, K, MAXU, TRAIL_S, ANGLE } = GLYPH;
  const x = (u) => +(X0 + K * u).toFixed(1);
  const a = x(s.distUnits[0]);
  const b = x(s.distUnits[1]);
  const end = x(MAXU);
  const r = +((K * (s.radiusUnits[0] + s.radiusUnits[1])) / 2).toFixed(1);
  const span = s.distUnits[1] - s.distUnits[0];
  const rings = (SPREAD[s.concurrent] ?? SPREAD[1]).map(({ t, dy }, index) => `<circle`
    + ` class="target-ring target-ring--${index + 1}" cx="${x(s.distUnits[0] + t * span)}"`
    + ` cy="${Y + dy}" r="${r}" fill="currentColor" fill-opacity=".14"/>`).join('');

  let motion = '';
  if (s.speedUnits) {
    const L = +((K * (s.speedUnits[0] + s.speedUnits[1])) / 2 * TRAIL_S).toFixed(1);
    const i = +(r + 2).toFixed(1); // clear of the ring
    const o = +(i + 7).toFixed(1); // head stub end
    motion = `<g class="motion-glyph" transform="translate(${x(s.distUnits[0] + 0.5 * span)} ${Y}) rotate(${ANGLE})">`
      + `<path class="motion-trail" d="M${-(i + L)} 0H${-i}" stroke-width="1.3" stroke-opacity=".5" stroke-dasharray="0.1 3.2"/>`
      + `<path class="motion-arrow" d="M${i} 0H${o}"/>`
      + `<path class="motion-arrow" d="M${(o - 3.5).toFixed(1)} -3.3L${o} 0L${(o - 3.5).toFixed(1)} 3.3"/></g>`;
  }

  return `<svg class="card-glyph" viewBox="0 0 ${GLYPH.W} ${GLYPH.H}" aria-hidden="true"`
    + ' focusable="false" fill="none" stroke="currentColor" stroke-width="1.4"'
    + ' stroke-linecap="round" stroke-linejoin="round">'
    + motion + rings
    + `<path d="M${X0} 18.6V21.8M${X0} 26.2V29.4M4.6 24H7.8M12.2 24H15.4" stroke-opacity=".9"/>`
    + '<g stroke-linecap="butt">'
    + `<path d="M${X0} ${SY}H${end}" stroke-opacity=".25"/>`
    + `<path d="M${a} ${SY}H${b}" stroke-width="2.5"/>`
    + `<path d="M${a} 49.4V53.4M${b} 49.4V53.4" stroke-width="1.2" stroke-opacity=".7"/>`
    + '</g></svg>';
}

/**
 * Glyph, name, one short tag — nothing else. The drawing already encodes travel
 * and radius at a shared scale, so printing the numbers repeated it; the exact
 * figures live on the Sensitivity tab's readout and in the blurb tooltip.
 */
function cardHtml(s) {
  const tag = s.concurrent > 1 ? (s.speedUnits ? `${s.concurrent} moving at once` : `${s.concurrent} at once`)
    : s.speedUnits ? 'moving target' : 'still target';
  const feature = s.featureLabel
    ? `<span class="card-feature"><i aria-hidden="true"></i>${s.featureLabel}</span>` : '';
  return glyphFor(s)
    + `<span class="card-head"><span class="card-name">${s.name}</span>${feature}</span>`
    + `<span class="card-tag">${tag}</span>`;
}

/* ── controls ───────────────────────────────────────────────────────────── */

/** A segmented control whose pill glides onto the active button. */
function mountSegmented(root, onChange) {
  const pill = root.querySelector('.seg-pill');
  const buttons = [...root.querySelectorAll('.seg-btn')];
  let value = buttons.find((button) => button.classList.contains('on'))?.dataset.value;
  let locked = false;
  let placed = false;

  const mark = () => {
    for (const button of buttons) button.classList.toggle('on', button.dataset.value === value);
    root.dataset.active = value ?? '';
  };

  const place = (animate = true) => {
    const active = buttons.find((button) => button.dataset.value === value);
    if (!active || !active.offsetWidth) return;
    if (!animate) pill.style.transition = 'none';
    pill.style.left = `${active.offsetLeft}px`;
    pill.style.width = `${active.offsetWidth}px`;
    if (!animate) requestAnimationFrame(() => { pill.style.transition = ''; });
    placed = true;
  };

  mark();

  // A .seg inside a hidden page measures 0, the web fonts reflow the labels
  // after first paint, and the mode control loses a button while the run is
  // paused -- all three are size changes on the control itself, which a window
  // resize listener can never see.
  if (typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => place(placed)).observe(root);
  }

  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (button.disabled || button.dataset.value === value) return;
      value = button.dataset.value;
      mark();
      place();
      onChange?.(value);
    });
  }

  return {
    get value() { return value; },
    set(next, silent = false) {
      if (!buttons.some((button) => button.dataset.value === next)) return;
      value = next;
      mark();
      place();
      if (!silent) onChange?.(value);
    },
    /** Freeze the whole control (mid-run: the mode is part of the recording). */
    lock(next) {
      locked = next;
      for (const button of buttons) button.disabled = locked;
    },
    refresh: () => place(false),
  };
}

const CHECK = '<span class="check" aria-hidden="true"><svg viewBox="0 0 16 16" fill="none"'
  + ' stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
  + '<path d="m3 8.4 3.4 3.4L13 5.2"/></svg></span>';

/**
 * A listbox with a mark per option -- a native <select> cannot draw the game
 * marks, and this is the only control on the page that needs an icon per row.
 * Focus moves onto the item buttons while it is open, so arrow keys, Home/End
 * and Escape all behave without a roving-tabindex table.
 */
function mountSelect(root, items, onChange) {
  const trigger = root.querySelector('.gsel-trigger');
  const face = root.querySelector('.gsel-face');
  const panel = root.querySelector('.gsel-panel');
  let value = root.dataset.value || items[0].id;
  let open = false;

  panel.innerHTML = items.map((item) => `<button class="gsel-item" type="button" role="option"`
    + ` data-id="${item.id}" aria-selected="false">${item.mark}<span>${item.label}</span>`
    + `${item.note ? `<small>${item.note}</small>` : ''}${CHECK}</button>`).join('');
  const nodes = [...panel.children];

  const mark = () => {
    const item = items.find((entry) => entry.id === value) ?? items[0];
    face.innerHTML = `${item.mark}<span>${item.label}</span>`;
    root.dataset.value = value;
    for (const node of nodes) {
      const on = node.dataset.id === value;
      node.classList.toggle('on', on);
      node.setAttribute('aria-selected', String(on));
    }
  };

  const setOpen = (next) => {
    open = next;
    root.dataset.open = open ? '1' : '';
    panel.classList.toggle('hidden', !open);
    trigger.setAttribute('aria-expanded', String(open));
    if (open) (nodes.find((node) => node.dataset.id === value) ?? nodes[0])?.focus();
  };

  const choose = (next) => {
    setOpen(false);
    trigger.focus();
    if (next === value) return;
    value = next;
    mark();
    onChange?.(value);
  };

  trigger.addEventListener('click', () => setOpen(!open));
  trigger.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
    }
  });

  panel.addEventListener('click', (event) => {
    const item = event.target.closest('.gsel-item');
    if (item) choose(item.dataset.id);
  });
  panel.addEventListener('keydown', (event) => {
    const index = nodes.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); setOpen(false); trigger.focus(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); nodes[Math.min(nodes.length - 1, index + 1)]?.focus(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); nodes[Math.max(0, index - 1)]?.focus(); }
    else if (event.key === 'Home') { event.preventDefault(); nodes[0]?.focus(); }
    else if (event.key === 'End') { event.preventDefault(); nodes[nodes.length - 1]?.focus(); }
  });

  // Pointerdown, not click: a click that lands on another control must close
  // this before that control's own handler runs.
  document.addEventListener('pointerdown', (event) => {
    if (open && !root.contains(event.target)) setOpen(false);
  });
  panel.addEventListener('focusout', () => {
    requestAnimationFrame(() => {
      if (open && !root.contains(document.activeElement)) setOpen(false);
    });
  });

  mark();

  return {
    get value() { return value; },
    set(next, silent = false) {
      if (!items.some((item) => item.id === next)) return;
      value = next;
      mark();
      if (!silent) onChange?.(value);
    },
  };
}

/* ── the sessions list ──────────────────────────────────────────────────── */

/** The row's inline figures; a session with no resolved targets shows score alone. */
function statText(run) {
  const rate = num(run.hit_rate);
  const ttk = num(run.median_time_to_hit_ms);
  const parts = [`${run.score ?? 0} pts`];
  if (rate !== null) parts.push(`${(rate * 100).toFixed(0)}% hit`);
  if (ttk !== null) parts.push(`${Math.round(ttk)} ms`);
  return parts.join(' &middot; ');
}

/* ── html builders ──────────────────────────────────────────────────────── */

function sessionsHtml(runs) {
  const rows = runs.map((run) => {
    const model = run.mode === 'abcurves';
    const meta = [`seed ${run.seed}`];
    if (num(run.duration_ms) !== null) meta.push(formatDuration(run.duration_ms));
    return '<div class="sess-row">'
      + `<span class="tag ${model ? 'm' : 'h'}">${model ? 'ABCurves' : 'Human'}</span>`
      + `<span class="nm">${scenarioById(run.scenario).name}</span>`
      + `<span class="stats num">${statText(run)}</span>`
      + `<span class="meta num">${meta.join(' &middot; ')}</span>`
      + '</div>';
  }).join('');
  return '<section class="cmp-card"><div class="cmp-sechead"><span>Sessions</span><i></i>'
    + `<b>${runs.length} run${runs.length === 1 ? '' : 's'}</b></div>`
    + `<div class="cmp-hist">${rows}</div></section>`;
}

function emptyHtml() {
  return '<div class="cmp-empty"><span class="cmp-empty-ico" aria-hidden="true">'
    + '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor"'
    + ' stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">'
    + '<path d="M5 21v-6"/><path d="M12 21V3"/><path d="M19 21V9"/></svg></span>'
    + '<h2>No sessions yet</h2>'
    + '<p>Finish a run and it lands here.</p></div>';
}

/* ── the UI ─────────────────────────────────────────────────────────────── */

export class UI {
  constructor(handlers) {
    this.handlers = handlers;
    const saved = readStore(STORE_SETTINGS);
    const savedRuns = readStore(STORE_RUNS);
    this.selectedScenario = scenarioById(saved?.scenario).id;
    this.mode = saved?.mode === 'human' ? 'human' : 'abcurves';
    this.gameId = gameById(saved?.game).id;
    this.runs = (Array.isArray(savedRuns) ? savedRuns : [])
      .map(sanitizeRun)
      .filter(Boolean)
      .slice(0, RUN_HISTORY_CAP);
    // Pre-sensSet blobs: a positive stored rpc means a sensitivity was chosen.
    this._sensSet = Boolean(saved?.sensSet ?? (saved?.radiansPerCount > 0));
    // Until a numeric value is committed, each game's honest first-use default
    // is 1.0. Once committed, switching source remains a unit conversion and
    // never changes the physical sensitivity.
    this._freshGameDefaults = !this._sensSet;
    this._toastTimer = 0;
    this._marker = null;
    this._markerShown = false;
    this._saveTimer = 0;
    this._ready = false; // gates persistence until construction settles
    // Seed the dirty guard with what is actually on disk, so the first
    // _saveSettings after load can skip the write when nothing changed.
    try { this._lastSaved = localStorage.getItem(STORE_SETTINGS); } catch { this._lastSaved = null; }

    this.menu = $('#menu');
    this.hud = $('#hud');
    this.startButton = $('#start');
    this.markers = $('#markers');
    this.crosshair = $('#crosshair');
    this.sensPage = $('.page[data-page="sens"]');

    this._buildScenarios();
    this._buildDuration();
    this._buildAssist();
    this._syncSessionsBadge(); // the nav pill must be right before Sessions is ever opened
    this._bindNav();
    this._bindControls();
    this._applySaved(saved);
    this.setCrosshairStyle($('#crosshair-style').value);
    const savedRpc = Number(saved?.radiansPerCount);
    this._rpc = Number.isFinite(savedRpc) && savedRpc > 0
      ? clamp(savedRpc, RPC_LIMITS[0], RPC_LIMITS[1]) : this._readActiveRpc();
    // Hydration paints every sensitivity box, the active one included, so a
    // restored value is visible in its own field on first show.
    this._syncSensSource(this.sourceValue());
    this._seed = Number($('#seed').value) || 0;
    this._syncOnboard();
    // First visit: sensitivity is the one thing worth setting before playing.
    this._ready = true;

    // Persistence is one delegated mechanism, not a call in every handler:
    // every control lives inside #menu, and any user change ends in an input,
    // change or click that bubbles here after the control's own handler ran.
    for (const type of ['input', 'change', 'click']) {
      this.menu.addEventListener(type, () => this._queueSave());
    }
    // The onboarding card leaves on commit (change), never mid-keystroke —
    // hiding it on input would yank the page while the user is typing into it.
    this.menu.addEventListener('change', () => this._syncOnboard());
    window.addEventListener('pagehide', () => this._flushSave());
    // pagehide never fires on some mobile tab kills; hidden is the last
    // reliable moment to write.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') this._flushSave();
    });

    window.addEventListener('resize', () => {
      this._refreshPills();
      this._refreshSensitivity();
    });
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => this._refreshPills());
    }
  }

  // ------------------------------------------------------------ scaffolding

  _refreshPills() {
    this.plannerSeg?.refresh();
    this.modeSeg?.refresh();
    this.geomSeg?.refresh();
    this.fovSeg?.refresh();
    this._placeNav();
  }

  _bindNav() {
    const nav = $('#nav');
    const highlight = $('#nav-hl');
    this.navItems = [...nav.querySelectorAll('.nav-item')];
    this._placeNav = () => {
      const active = this.navItems.find((item) => item.classList.contains('on'));
      if (active) highlight.style.transform = `translateY(${active.offsetTop}px)`;
    };
    for (const item of this.navItems) {
      item.addEventListener('click', () => {
        for (const other of this.navItems) other.classList.toggle('on', other === item);
        for (const page of document.querySelectorAll('.page')) {
          page.classList.toggle('hidden', page.dataset.page !== item.dataset.page);
        }
        this._placeNav();
        if (item.dataset.page === 'results') {
          this.renderResults(); // 60 small rows at most — rebuild on every show
        } else if (item.dataset.page === 'sens') {
          // The readout skips repaints while its page is hidden; catch up now.
          this._refreshSensitivity();
        }
        this._refreshPills();
      });
    }
    requestAnimationFrame(() => this._placeNav());
  }

  _buildScenarios() {
    const list = $('#scenario-list');
    list.innerHTML = '';
    for (const scenario of SCENARIOS) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `card${scenario.feature ? ` card--feature card--${scenario.feature}` : ''}`
        + `${scenario.id === this.selectedScenario ? ' on' : ''}`;
      card.dataset.id = scenario.id;
      card.setAttribute('aria-pressed', String(scenario.id === this.selectedScenario));
      if (scenario.blurb) card.title = scenario.blurb; // the prose, hover-only
      card.innerHTML = cardHtml(scenario);
      card.addEventListener('click', () => this.selectScenario(scenario.id));
      list.appendChild(card);
    }
  }

  /** The one place scenario selection is written. */
  selectScenario(id) {
    this.selectedScenario = id;
    for (const node of $('#scenario-list').children) {
      const on = node.dataset.id === id;
      node.classList.toggle('on', on);
      node.setAttribute('aria-pressed', String(on));
    }
    this._refreshSensitivity();
  }

  /**
   * Run length as a stepped index selector. The input holds the INDEX; the
   * milliseconds live in DURATION_STOPS, and aria-valuetext carries the real
   * value because the native announcement would otherwise read "3".
   */
  _buildDuration() {
    const range = $('#duration');
    range.min = '0';
    range.max = String(DURATION_STOPS.length - 1);
    range.step = '1';
    range.value = String(DEFAULT_DURATION_INDEX);
    this._paintDuration = mountWaveSlider(
      range, $('#duration-ticks'), $('#duration-value'),
      (index) => {
        const ms = DURATION_STOPS[index] ?? 60000;
        return { label: formatDuration(ms), aria: `${Math.round(ms / 1000)} seconds` };
      },
    );
  }

  /** The Assist-tuning sliders share the duration slider's wave mechanics. */
  _buildAssist() {
    const specs = [
      ['assist-cut-short', (v) => ({ label: `${v}%`, aria: `${v} percent` })],
      ['assist-cut-long', (v) => ({ label: `${v}%`, aria: `${v} percent` })],
      ['assist-max-ab', (v) => ({ label: `${v} ms`, aria: `${v} milliseconds` })],
      ['tracking-delay', (v) => ({ label: `${v} ms`, aria: `${v} milliseconds` })],
    ];
    this._paintAssists = specs.map(([id, describe]) => mountWaveSlider(
      $(`#${id}`), $(`#${id}-ticks`), $(`#${id}-value`), describe,
    ));
  }

  /**
   * Re-hydrate the controls from a saved settings object. Values go straight
   * into the DOM and the mounted controls with `silent` sets — the constructor
   * runs the normal paint pipeline (_syncSensSource, _refreshSensitivity)
   * right after, so nothing here needs to trigger change handlers. The
   * mounted controls reject unknown values themselves, and each input's own
   * min/max is the single authority on its range.
   */
  _applySaved(saved) {
    if (!saved) return;
    const restore = (selector, value) => {
      if (!Number.isFinite(value)) return;
      const el = $(selector);
      // An input with no min/max would clamp against NaN and eat the value.
      const bound = (raw, fallback) => (raw === '' ? fallback : Number(raw));
      el.value = String(clamp(value, bound(el.min, -Infinity), bound(el.max, Infinity)));
    };
    restore('#duration', saved.durationIndex); // the range input snaps to its steps
    this._paintDuration();
    restore('#seed', saved.seed);
    restore('#fov-cs', saved.fovCsDebug);
    restore('#fov', saved.customFovDeg);
    restore('#dpi', saved.dpi);
    restore('#assist-cut-short', saved.assistCutShortPct);
    restore('#assist-cut-long', saved.assistCutLongPct);
    restore('#assist-ramp-lo', saved.assistRampLoCounts);
    restore('#assist-ramp-hi', saved.assistRampHiCounts);
    this.plannerSeg.set(String(saved.plannerInterval ?? 32), true);
    $('#use-prefix').checked = saved.usePrefix ?? true;
    $('#model-scale').checked = saved.modelScale ?? true;
    $('#breakaway').checked = saved.breakaway ?? true;
    restore('#tracking-delay', saved.trackingDelayMs);
    restore('#assist-max-ab', saved.assistMaxAbMs);
    this._paintAssists.forEach((paint) => paint());

    this.modeSeg.set(this.mode, true);
    this.geomSeg.set(saved.geometry, true);
    this.fovSeg.set(saved.fovMode, true);
    this._syncFovRows(this.fovSeg.value);
    this.sourceSel.set(saved.source, true);

    const style = $('#crosshair-style');
    style.value = saved.crosshairStyle ?? style.value;
    if (style.selectedIndex < 0) style.value = 'dot';
    $('#telemetry').checked = saved.recordTelemetry ?? true;
    $('#adaptive-res').checked = saved.adaptiveResolution ?? true;
    $('#trail').checked = saved.drawTrail ?? true;
  }

  /** Coalesce saves: many events describe one gesture, and writes are sync I/O. */
  _queueSave() {
    if (!this._ready) return;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this._saveSettings(), 250);
  }

  _flushSave() {
    if (!this._ready) return;
    clearTimeout(this._saveTimer);
    this._saveSettings();
  }

  _saveSettings() {
    // settings() already assembles the state; persist it minus the derived
    // fields, plus the identity bits it does not carry. Delegation fires on
    // every menu click, so identical states are compared away before touching
    // localStorage.
    const { horizontalFovDeg, durationMs, dpiKnown, mYaw, ...settings } = this.settings();
    const blob = JSON.stringify({
      ...settings,
      sensSet: this._sensSet,
      source: this.sourceValue(),
      scenario: this.selectedScenario,
      mode: this.mode,
      durationIndex: this.durationIndex(),
    });
    if (blob === this._lastSaved) return;
    this._lastSaved = blob;
    try {
      localStorage.setItem(STORE_SETTINGS, blob);
    } catch { /* storage unavailable — session-only behaviour */ }
  }

  /** The first-visit card on the sens page; gone once a sensitivity is set. */
  _syncOnboard() {
    $('#sens-onboard').classList.toggle('hidden', this._sensSet);
  }

  _syncFovRows(value) {
    for (const row of document.querySelectorAll('[data-fov]')) {
      row.classList.toggle('hidden', row.dataset.fov !== value);
    }
  }

  _bindControls() {
    this.plannerSeg = mountSegmented($('#planner-seg'), () => {});
    this.modeSeg = mountSegmented($('#mode-seg'), (value) => { this.mode = value; });
    this.geomSeg = mountSegmented($('#geom-seg'), () => this._refreshSensitivity());
    this.fovSeg = mountSegmented($('#fov-seg'), (value) => {
      this._syncFovRows(value);
      this._refreshSensitivity();
      this._pushDisplay();
    });

    this.sourceSel = mountSelect(
      $('#sens-source'),
      SOURCES.map((source) => ({ id: source.id, label: source.label, note: source.note, mark: MARKS[source.id] })),
      // Hydration sets the source silently, so this callback only fires on a
      // real user choice. Picking a game is not yet a numeric sensitivity edit.
      (value) => {
        const source = SOURCES.find((entry) => entry.id === value);
        if (this._freshGameDefaults && source?.game) {
          this._rpc = gameToRpc(1, source.game);
        }
        this._syncSensSource(value);
        this._syncOnboard();
      },
    );

    this.startButton.addEventListener('click', () => {
      // Starting a run with the defaults is also a decision.
      this._sensSet = true;
      this._freshGameDefaults = false;
      this._syncOnboard();
      this.handlers.onStart();
    });
    $('#assist-reset').addEventListener('click', () => {
      for (const [selector, value] of Object.entries(ASSIST_DEV_DEFAULTS)) {
        $(selector).value = String(value);
      }
      this.plannerSeg.set('32', true);
      $('#use-prefix').checked = true;
      $('#model-scale').checked = true;
      $('#breakaway').checked = true;
      this._paintAssists.forEach((paint) => paint());
      // The click bubbles into the menu's delegated save, which reads the DOM
      // after this handler — no explicit save needed, but harmless to queue.
      this._queueSave();
    });

    $('#save-session').addEventListener('click', () => this.handlers.onSave());
    $('#play-log').addEventListener('click', () => this.handlers.onPlayLog?.());
    $('#download-csv').addEventListener('click', () => this.handlers.onDownload());
    $('#clear-results').addEventListener('click', () => {
      this.runs = [];
      this._saveRuns();
      this.renderResults();
      this.handlers.onClear?.();
    });

    // Display settings are live: they take effect on the run in progress.
    $('#crosshair-style').addEventListener('change', (event) => {
      this.setCrosshairStyle(event.target.value);
      this._pushDisplay();
    });
    for (const id of ['telemetry', 'trail', 'adaptive-res']) {
      $(`#${id}`).addEventListener('change', () => this._pushDisplay());
    }
    for (const id of ['fov', 'fov-cs']) {
      $(`#${id}`).addEventListener('input', () => {
        this._refreshSensitivity();
        this._pushDisplay();
      });
    }
    for (const id of ['game-sens', 'cm360', 'rpc']) {
      $(`#${id}`).addEventListener('input', () => this._commitSensitivity());
    }
    // DPI is a hardware fact, not a sensitivity. Correcting it re-expresses the
    // held rpc in the new unit — the cm box is rewritten, the aim is not. The
    // box was seeded at an assumed 800, so deriving rpc from it on a DPI edit
    // would rescale the live sensitivity by the DPI ratio.
    $('#dpi').addEventListener('input', () => this._refreshSensitivity(true));

    // The seed the run uses is held in _seed, not in the box: an emptied or
    // out-of-range box must not silently become seed 0.
    $('#seed').addEventListener('input', () => {
      const raw = $('#seed').value;
      const n = Number(raw);
      if (raw !== '' && Number.isFinite(n)) this._seed = clamp(n, 0, 999999);
    });
    $('#seed-random').addEventListener('click', () => this.randomizeSeed());

    $('#seed-field').addEventListener('animationend', (event) => {
      if (event.target === $('#seed')) $('#seed-field').classList.remove('roll');
    });
  }

  // ------------------------------------------------------------ sensitivity

  sourceValue() {
    return this.sourceSel?.value ?? 'cs2';
  }

  /**
   * Show the row that belongs to the chosen source, and gate DPI: it converts
   * centimetres to counts and nothing else, so on every other source it is
   * switched off and the readout drops to counts per 360, which needs no DPI.
   */
  _syncSensSource(value) {
    const source = SOURCES.find((entry) => entry.id === value) ?? SOURCES[0];
    const rowKey = source.game ? 'game' : source.id;
    for (const row of document.querySelectorAll('[data-sens]')) {
      row.classList.toggle('hidden', row.dataset.sens !== rowKey);
    }

    if (source.game) {
      this.gameId = source.game;
      const game = gameById(this.gameId);
      const input = $('#game-sens');
      input.step = String(game.step);
      input.max = String(game.max);
      $('#game-sens-name').textContent = `${game.short} sensitivity`;
      $('#game-sens-hint').textContent = `Copy the number you use in ${game.short} — DPI doesn't matter.`;
    }

    // DPI converts centimetres to counts and nothing else; on every other
    // source the row disappears entirely.
    $('#dpi-row').classList.toggle('hidden', source.id !== 'cm360');

    // A source switch is not a keystroke: paint every box, the newly active one
    // included, or the next nudge reinterprets CS2 3.25 as a Valorant 3.25 — a
    // silent 3.18× jump.
    this._refreshSensitivity(true);
  }

  scenario() {
    return scenarioById(this.selectedScenario);
  }

  /**
   * Radians per count is held here, not re-derived from whichever box happens
   * to be visible. Changing the UNIT you express a sensitivity in must not
   * change the sensitivity, and re-reading a rounded echo (16.0 cm/360) would:
   * repeated hops through the picker must not walk a rounded value downward.
   * Only a keystroke in the active field moves it.
   */
  radiansPerCount() {
    return this._rpc;
  }

  _activeBox() {
    const source = this.sourceValue();
    if (source === 'cm360') return $('#cm360');
    if (source === 'rpc') return $('#rpc');
    return $('#game-sens');
  }

  _readActiveRpc() {
    const source = this.sourceValue();
    if (source === 'cm360') return cmPer360ToRpc(boxNum($('#cm360'), 40), this.dpi());
    if (source === 'rpc') return boxNum($('#rpc'), CAPTURE_RPC);
    return gameToRpc(boxNum($('#game-sens'), 1), source);
  }

  _commitSensitivity() {
    // Mid-edit states — an emptied box, "3e", a lone zero — must not move the
    // held rpc; the last committed value stands until a positive number lands.
    const raw = this._activeBox().value;
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isFinite(n) || n <= 0) return;
    this._rpc = clamp(this._readActiveRpc(), RPC_LIMITS[0], RPC_LIMITS[1]);
    this._sensSet = true; // _syncOnboard picks this up on the change event
    this._freshGameDefaults = false;
    this._refreshSensitivity();
  }

  dpi() {
    return boxNum($('#dpi'), 800);
  }

  /** The aspect the arena is actually rendered at. */
  viewport() {
    const canvas = document.querySelector('#scene');
    const width = canvas.clientWidth || window.innerWidth || 1920;
    const height = canvas.clientHeight || window.innerHeight || 1080;
    return { width, height, aspect: width / height };
  }

  fov() {
    return {
      fovMode: this.fovSeg?.value ?? 'cs2',
      fovCsDebug: Number($('#fov-cs').value) || 90,
      customFovDeg: Number($('#fov').value) || 106,
    };
  }

  geometry() {
    return this.geomSeg?.value ?? 'angular';
  }

  /**
   * paintAll=false (keystrokes, page shows): echo into every box EXCEPT the
   * active one, so a keystroke can't be rounded out from under you.
   * paintAll=true (hydration, source switch, DPI edit): paint the active box
   * too — those are not keystrokes, and the box must show the held rpc.
   */
  _refreshSensitivity(paintAll = false) {
    // Keystroke-path repaints into a hidden page are wasted; paintAll calls
    // must still land, or the active box never seeds while sens is hidden.
    if (!paintAll && this.sensPage?.classList.contains('hidden')) return;
    const dpi = this.dpi();
    const rpc = this.radiansPerCount();
    const source = this.sourceValue();
    const game = gameById(this.gameId);
    const geometry = this.geometry();
    const view = this.viewport();
    const fovDeg = resolveHorizontalFovDeg(this.fov(), view.aspect);
    const info = describe(rpc, dpi, this.scenario(), {
      geometry, horizontalFovDeg: fovDeg, widthPx: view.width,
    });

    if (paintAll || source !== this.gameId) $('#game-sens').value = rpcToGame(rpc, this.gameId).toFixed(4);
    if (paintAll || source !== 'cm360') $('#cm360').value = cmPer360(rpc, dpi).toFixed(2);
    if (paintAll || source !== 'rpc') $('#rpc').value = rpc.toFixed(6);

    const band = info.distribution;
    const cells = [
      ['rad / count', rpc.toFixed(6), ''],
      [`${game.short} sensitivity`, rpcToGame(rpc, this.gameId).toFixed(4), 'exact 1:1'],
      // DPI is off for every source but cm/360, so a cm figure would be quoting
      // a number the player never gave. Counts per 360 needs no DPI at all.
      ...(source === 'cm360'
        ? [['cm / 360°', info.cm360.toFixed(1), `at ${dpi} DPI`]]
        : [['counts / 360°', Math.round(info.countsPer360).toLocaleString('en-US'), 'DPI independent']]),
      ['pixels / count', info.pixelsPerCount.toFixed(3), `at ${view.width}px wide`],
      ['field of view', `${fovDeg.toFixed(1)}°`,
        this.fovSeg?.value === 'custom' ? 'custom' : `CS2 ${$('#fov-cs').value} · Hor+`],
      ['target travel', `${info.minTargetDeg.toFixed(1)}–${info.maxTargetDeg.toFixed(1)}°`,
        `${Math.round(band.travel[0])}–${Math.round(band.travel[1])} counts`],
    ];
    $('#sens-readout').innerHTML = cells
      .map(([label, value, note]) => `<div><span>${label}</span><b>${value}`
        + `${note ? ` <small>${note}</small>` : ''}</b></div>`)
      .join('');

    const note = $('#sens-note');
    const travelText = `${Math.round(band.travel[0])}–${Math.round(band.travel[1])} counts`;
    note.className = 'hint';
    note.textContent = geometry === 'counts'
      ? `Count-locked: hand travel stays ${travelText}; changing sensitivity changes the arena's angular size.`
      : `Angular geometry: ${travelText} of hand travel. Sensitivity changes your mouse travel; the model receives the same angular target.`;

  }

  /** The half of the settings that may change while a run is in progress. */
  displaySettings() {
    const view = this.viewport();
    const fov = this.fov();
    return {
      ...fov,
      horizontalFovDeg: resolveHorizontalFovDeg(fov, view.aspect),
      recordTelemetry: $('#telemetry').checked,
      adaptiveResolution: $('#adaptive-res').checked,
      drawTrail: $('#trail').checked,
      crosshairStyle: $('#crosshair-style').value,
    };
  }

  _pushDisplay() {
    this.handlers.onDisplayChange?.(this.displaySettings());
  }

  settings() {
    return {
      radiansPerCount: this.radiansPerCount(),
      dpi: this.dpi(),
      // Whether the player actually supplied that DPI: it is only unlocked (and
      // therefore only true) on the cm/360 source. Consumers quoting cm must check.
      dpiKnown: this.sourceValue() === 'cm360',
      mYaw: CS2_M_YAW,
      game: this.gameId,
      geometry: this.geometry(),
      ...this.displaySettings(),
      durationMs: DURATION_STOPS[this.durationIndex()] ?? 60000,
      seed: this._seed,
      assistCutShortPct: boxNum($('#assist-cut-short'), 90),
      assistCutLongPct: boxNum($('#assist-cut-long'), 92),
      assistRampLoCounts: boxNum($('#assist-ramp-lo'), 150),
      assistRampHiCounts: boxNum($('#assist-ramp-hi'), 400),
      plannerInterval: Number(this.plannerSeg.value) || 32,
      usePrefix: $('#use-prefix').checked,
      modelScale: $('#model-scale').checked,
      breakaway: $('#breakaway').checked,
      trackingDelayMs: boxNum($('#tracking-delay'), 30),
      assistMaxAbMs: boxNum($('#assist-max-ab'), 1500),
    };
  }

  durationIndex() {
    return Number($('#duration').value);
  }

  setCrosshairStyle(style) {
    this.crosshair.className = style === 'dot' ? '' : style;
  }

  scenarioId() {
    return this.selectedScenario;
  }

  // ------------------------------------------------------------ chrome

  showMenu(show) {
    this.menu.classList.toggle('hidden', !show);
    this.hud.classList.toggle('hidden', show);
    this.crosshair.style.display = show ? 'none' : '';
    if (show) {
      this.clearMarkers();
      requestAnimationFrame(() => this._refreshPills());
    }
  }

  /**
   * The start screen and a paused run are the same shell in two states. `info`
   * is null at the start screen, or {scenarioName, mode, seed, durationMs,
   * remainingMs} while a run is paused mid-scenario.
   */
  setRunState(info) {
    const paused = Boolean(info);
    this.menu.dataset.state = paused ? 'paused' : 'idle';
    $('#start-label').textContent = paused ? 'Resume run' : 'Start run';

    // The real lock. Disabled controls leave the tab order entirely; the seed is
    // readonly instead, because Chromium makes disabled input text unselectable
    // and the whole point is that you can still copy it.
    for (const card of document.querySelectorAll('#scenario-list .card')) card.disabled = paused;
    this.modeSeg.lock(paused);
    this.plannerSeg.lock(paused);
    $('#duration').disabled = paused;
    $('#seed-random').disabled = paused;
    $('#seed').readOnly = paused;
    for (const knob of document.querySelectorAll('#assist-fold [data-assist]')) knob.disabled = paused;
    $('#assist-reset').disabled = paused;

    if (paused) {
      // The paused Play page hides every unchosen option, so the chosen one has
      // to be the RUN's mode rather than whatever the picker was last left on --
      // otherwise a paused ABCurves run reads "Human only".
      this.modeSeg.set(info.mode);
      $('#runbar-scenario').textContent = info.scenarioName;
      const mode = $('#runbar-mode');
      mode.textContent = info.mode === 'abcurves' ? 'ABCurves assist' : 'Human only';
      mode.dataset.mode = info.mode;
      $('#runbar-left').textContent = formatClock(info.remainingMs);
      $('#runbar-length').textContent = formatDuration(info.durationMs);
      $('#runbar-seed').textContent = String(info.seed);
    }

    // The mode control loses a button here, so the pill must be re-measured.
    this._refreshPills();
  }

  setStatus(detail, kind = '') {
    $('#status-detail').textContent = detail;
    $('#status').className = `status ${kind}`;
  }

  setStartEnabled(enabled) {
    this.startButton.disabled = !enabled;
  }

  toast(message, ms = 2800) {
    const node = $('#toast');
    node.textContent = message;
    node.classList.add('show');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => node.classList.remove('show'), ms);
  }

  goToPage(name) {
    const item = this.navItems.find((node) => node.dataset.page === name);
    if (item) item.click();
  }

  // ------------------------------------------------------------ hud

  /** Write `text` only when it differs from what the node already shows. */
  _put(id, text) {
    const cache = this._hud ??= {};
    let slot = cache[id];
    if (!slot) slot = cache[id] = { node: $(id), text: null, cls: null };
    if (slot.text !== text) { slot.text = text; slot.node.textContent = text; }
    return slot;
  }

  _cls(id, cls) {
    const cache = this._hud ??= {};
    let slot = cache[id];
    if (!slot) slot = cache[id] = { node: $(id), text: null, cls: null };
    if (slot.cls !== cls) { slot.cls = cls; slot.node.className = cls; }
  }

  updateHud(view) {
    this._put('#hud-hz', String(view.packetHz));
    this._put('#hud-input', view.inputLabel);
    this._cls('#chip-input', `hud-chip ${view.inputKind}`);
    this._put('#hud-sidecar', view.sidecarLabel);
    this._cls('#chip-sidecar', `hud-chip ${view.sidecarKind}`);
    this._put('#hud-timer', view.remaining);
    this._cls('#hud-timer', view.counting ? 'num count' : 'num');
    this._put('#hud-scenario', view.scenarioName);
    this._put('#hud-mode', view.modeLabel);
    this._cls('#hud-mode', `hud-mode${view.mode === 'abcurves' ? ' model' : ''}`);
    this._put('#hud-score', String(view.score));
    this._put('#hud-accuracy', view.accuracy);
    this._put('#hud-ttk', view.medianTtk);
    this._put('#hud-seam', view.seam);
    this._put('#hud-build', view.build);

    // The A·B·C spine lights as each event actually happens: A while your
    // movement is being measured, B once the planner has taken over, C while
    // it is on the target.
    const key = (view.a ? 1 : 0) | (view.b ? 2 : 0) | (view.c ? 4 : 0);
    if (this._spineKey !== key) {
      this._spineKey = key;
      const spine = this._spine ??= $('#hud-spine');
      spine.classList.add('show');
      spine.dataset.a = view.a ? '1' : '';
      spine.dataset.b = view.b ? '1' : '';
      spine.dataset.c = view.c ? '1' : '';
    }
  }

  // ------------------------------------------------------------ markers

  clearMarkers() {
    if (this._marker) this._marker.style.display = 'none';
    this._markerShown = false;
  }

  /** The B marker: where the planner took over. Moved by transform, never by layout. */
  setMarker(visible, x, y) {
    if (!visible) {
      if (this._markerShown) this.clearMarkers();
      return;
    }
    if (!this._marker) {
      const node = document.createElement('div');
      node.className = 'marker b';
      node.innerHTML = '<span class="ring"></span>B';
      this.markers.appendChild(node);
      this._marker = node;
    }
    if (!this._markerShown) { this._marker.style.display = ''; this._markerShown = true; }
    this._marker.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
  }

  setPlayLogCount(count) {
    const pill = $('#play-log-count');
    pill.hidden = !count;
    pill.textContent = `${count} run${count === 1 ? '' : 's'}`;
  }

  // ------------------------------------------------------------ sessions

  /**
   * New random seed — the dice button, and every finished run (each session
   * gets fresh targets by default; type a seed back in to replay a sequence).
   */
  randomizeSeed() {
    this._seed = Math.floor(Math.random() * 1000000);
    $('#seed').value = String(this._seed);
    const field = $('#seed-field');
    field.classList.remove('roll');
    void field.offsetWidth; // restart the keyframes
    field.classList.add('roll');
    // The run-end path arrives with no menu event, so the delegated persistence
    // never sees this change — queue the save directly.
    this._queueSave();
  }

  addRun(summary) {
    this.runs.unshift(summary);
    this._saveRuns();
    this.renderResults();
  }

  _saveRuns() {
    if (this.runs.length > RUN_HISTORY_CAP) this.runs.length = RUN_HISTORY_CAP;
    writeStore(STORE_RUNS, this.runs);
  }

  /** Enable the session/CSV exports once a finished run exists to serve. */
  setExportReady(ready) {
    for (const id of ['save-session', 'download-csv']) $(`#${id}`).disabled = !ready;
  }

  renderResults() {
    $('#results-body').innerHTML = this.runs.length ? sessionsHtml(this.runs) : emptyHtml();
    this._syncSessionsBadge();
  }

  /** The count pill on the Sessions nav item. Hidden at zero — an empty log
      needs no advertising. */
  _syncSessionsBadge() {
    const badge = $('#sessions-count');
    badge.hidden = !this.runs.length;
    badge.textContent = String(this.runs.length);
  }
}
