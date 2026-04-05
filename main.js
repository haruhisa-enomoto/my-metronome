// ============================================================
// Constants
// ============================================================

const LOOKAHEAD_MS = 25; // scheduler interval (ms)
let scheduleAhead = 0.3; // how far ahead to schedule audio (s)

const TEMPO_MARKINGS = [
  { max: 24, name: "Larghissimo" },
  { max: 40, name: "Grave" },
  { max: 55, name: "Largo" },
  { max: 66, name: "Larghetto" },
  { max: 76, name: "Adagio" },
  { max: 92, name: "Andante" },
  { max: 108, name: "Moderato" },
  { max: 120, name: "Allegretto" },
  { max: 156, name: "Allegro" },
  { max: 176, name: "Vivace" },
  { max: 200, name: "Presto" },
  { max: Infinity, name: "Prestissimo" },
];

const CLICK_CONFIG = {
  accent: { freq: 1200, vol: 1.0, decay: 0.05 },
  normal: { freq: 880, vol: 0.7, decay: 0.04 },
  sub: { freq: 660, vol: 0.3, decay: 0.03 },
};

// ============================================================
// State
// ============================================================

let audioCtx = null;
let bpm = 120;
let beatsPerMeasure = 4;
let subdivisionCount = 1; // 1 = none, 2 = 8th, 3 = triplet, 4 = 16th
let isPlaying = false;

// Scheduler
let currentBeat = 0; // 0-indexed beat within measure
let currentSub = 0; // 0-indexed sub-beat within beat
let nextNoteTime = 0;
let schedulerTimer = null;

// Pendulum visual tracking (math-driven, not queue-dependent)
let beatQueue = []; // { time, beat } — only for beat indicator dots
let beatCount = 0;
let animFrameId = null;
let pendulumAngle = 0;
let phaseAnchorTime = 0; // audioCtx.currentTime when phase tracking started/reset
let phaseOffset = 0; // accumulated phase at last anchor

// Tap tempo
let tapTimes = [];

// Speed trainer
let trainerEnabled = false;
let trainerStart = 80;
let trainerMax = 160;
let trainerStep = 5;
let trainerBarsPerStep = 2;
let trainerBarCount = 0;
let trainerDirection = 1; // 1 = ramping up, -1 = ramping down

// ============================================================
// DOM
// ============================================================

const pendulumEl = document.getElementById("pendulum");
const weightEl = document.getElementById("pendulumWeight");
const tempoNameEl = document.getElementById("tempoName");
const beatIndicatorsEl = document.getElementById("beatIndicators");
const bpmInput = document.getElementById("bpmInput");
const bpmSlider = document.getElementById("bpmSlider");
const bpmDownBtn = document.getElementById("bpmDown");
const bpmUpBtn = document.getElementById("bpmUp");
const bpmDown10Btn = document.getElementById("bpmDown10");
const bpmUp10Btn = document.getElementById("bpmUp10");
const timeSigSelect = document.getElementById("timeSig");
const subdivSelect = document.getElementById("subdivision");
const tapBtn = document.getElementById("tapBtn");
const startBtn = document.getElementById("startBtn");
const trainerToggle = document.getElementById("trainerToggle");
const trainerSettingsEl = document.getElementById("trainerSettings");
const trainerStartInput = document.getElementById("trainerStart");
const trainerMaxInput = document.getElementById("trainerMax");
const trainerStepInput = document.getElementById("trainerStep");
const trainerBarsInput = document.getElementById("trainerBars");
const trainerStatusEl = document.getElementById("trainerStatus");

// ============================================================
// Audio Engine
// ============================================================

function initAudio() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === "suspended") {
    audioCtx.resume();
  }
}

function playClick(time, type) {
  const cfg = CLICK_CONFIG[type];
  const osc = audioCtx.createOscillator();
  const gain = audioCtx.createGain();

  osc.type = "sine";
  osc.frequency.setValueAtTime(cfg.freq, time);
  osc.frequency.exponentialRampToValueAtTime(cfg.freq * 0.5, time + cfg.decay);

  gain.gain.setValueAtTime(cfg.vol, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + cfg.decay);

  osc.connect(gain);
  gain.connect(audioCtx.destination);

  osc.start(time);
  osc.stop(time + cfg.decay + 0.01);
}

function scheduleNote(beat, sub, time) {
  // Determine click type
  let type;
  if (sub === 0 && beat === 0) {
    type = "accent";
  } else if (sub === 0) {
    type = "normal";
  } else {
    type = "sub";
  }

  playClick(time, type);

  // Track main beats for beat indicator dots
  if (sub === 0) {
    beatQueue.push({ time, beat });
    beatCount++;
  }
}

function advanceNote() {
  const secPerBeat = 60.0 / bpm;
  const secPerSub = secPerBeat / subdivisionCount;

  currentSub++;
  if (currentSub >= subdivisionCount) {
    currentSub = 0;
    currentBeat++;
    if (currentBeat >= beatsPerMeasure) {
      currentBeat = 0;
      // Bar completed — check speed trainer
      if (trainerEnabled) {
        trainerBarCount++;
        if (trainerBarCount >= trainerBarsPerStep) {
          trainerBarCount = 0;
          advanceTrainer();
        }
        updateTrainerStatus();
      }
    }
  }

  nextNoteTime += secPerSub;
}

function scheduler() {
  while (nextNoteTime < audioCtx.currentTime + scheduleAhead) {
    scheduleNote(currentBeat, currentSub, nextNoteTime);
    advanceNote();
  }
}

// ============================================================
// Beat Indicators
// ============================================================

function createBeatIndicators() {
  beatIndicatorsEl.innerHTML = "";
  for (let i = 0; i < beatsPerMeasure; i++) {
    const dot = document.createElement("div");
    dot.className = "beat-dot" + (i === 0 ? " accent-dot" : "");
    beatIndicatorsEl.appendChild(dot);
  }
}

function updateBeatIndicator(now) {
  // Find the most recent main beat at or before now
  let activeBeat = -1;
  for (let i = beatQueue.length - 1; i >= 0; i--) {
    if (beatQueue[i].time <= now + 0.02) {
      activeBeat = beatQueue[i].beat;
      break;
    }
  }
  if (activeBeat < 0) return;

  const dots = beatIndicatorsEl.querySelectorAll(".beat-dot");
  dots.forEach((d, i) => d.classList.toggle("active", i === activeBeat));
}

// ============================================================
// Pendulum Animation
// ============================================================

function getMaxAngle() {
  // Wider swing at slow tempos, narrower at fast
  return 35 - ((bpm - 30) / 270) * 20; // 35deg at 30 BPM, 15deg at 300 BPM
}

function animationLoop() {
  if (!isPlaying) {
    // Smoothly return pendulum to center
    pendulumAngle *= 0.85;
    if (Math.abs(pendulumAngle) < 0.1) {
      pendulumAngle = 0;
      pendulumEl.style.transform = "rotate(0deg)";
      return; // stop loop
    }
    pendulumEl.style.transform = `rotate(${pendulumAngle}deg)`;
    animFrameId = requestAnimationFrame(animationLoop);
    return;
  }

  const now = audioCtx.currentTime;

  // Continuous math-driven pendulum — never freezes regardless of BPM
  // phase advances by 1 per beat (cos(π*phase) swings between extremes)
  const phase = phaseOffset + (now - phaseAnchorTime) * (bpm / 60);
  const maxAngle = getMaxAngle();
  pendulumAngle = maxAngle * Math.cos(Math.PI * phase);

  pendulumEl.style.transform = `rotate(${pendulumAngle}deg)`;

  // Clean old beat queue entries for indicator
  while (beatQueue.length > 2 && beatQueue[1].time <= now) {
    beatQueue.shift();
  }
  updateBeatIndicator(now);

  animFrameId = requestAnimationFrame(animationLoop);
}

function updateWeightPosition() {
  // Weight near top of arm = slow, near bottom (pivot) = fast
  const progress = (bpm - 30) / (300 - 30);
  const topPercent = 12 + progress * 55; // 12% to 67%
  weightEl.style.top = topPercent + "%";
}

// ============================================================
// Tempo Name
// ============================================================

function updateTempoName() {
  const marking =
    TEMPO_MARKINGS.find((m) => bpm <= m.max) ||
    TEMPO_MARKINGS[TEMPO_MARKINGS.length - 1];
  tempoNameEl.textContent = marking.name;
}

// ============================================================
// BPM Control
// ============================================================

function setBpm(newBpm) {
  const oldBpm = bpm;
  bpm = Math.max(30, Math.min(300, Math.round(newBpm)));

  // Preserve pendulum phase continuity when BPM changes mid-play
  if (isPlaying && audioCtx) {
    const now = audioCtx.currentTime;
    phaseOffset += (now - phaseAnchorTime) * (oldBpm / 60);
    phaseAnchorTime = now;
  }

  bpmInput.value = bpm;
  bpmSlider.value = bpm;
  updateTempoName();
  updateWeightPosition();
}

// ============================================================
// Tap Tempo
// ============================================================

function handleTap() {
  const now = performance.now();
  tapTimes.push(now);

  // Keep only taps within last 3 seconds
  tapTimes = tapTimes.filter((t) => now - t < 3000);

  if (tapTimes.length >= 2) {
    let total = 0;
    for (let i = 1; i < tapTimes.length; i++) {
      total += tapTimes[i] - tapTimes[i - 1];
    }
    const avgMs = total / (tapTimes.length - 1);
    setBpm(60000 / avgMs);
  }
}

// ============================================================
// Speed Trainer
// ============================================================

function advanceTrainer() {
  // At boundary, flip direction first
  if (bpm >= trainerMax && trainerDirection === 1) {
    trainerDirection = -1;
  } else if (bpm <= trainerStart && trainerDirection === -1) {
    trainerDirection = 1;
  }

  let newBpm = bpm + trainerStep * trainerDirection;
  newBpm = Math.max(trainerStart, Math.min(trainerMax, newBpm));
  setBpm(newBpm);
}

function updateTrainerStatus() {
  if (!trainerEnabled || !isPlaying) {
    trainerStatusEl.textContent = "";
    return;
  }
  const arrow = trainerDirection === 1 ? "\u25b2" : "\u25bc";
  const barsLeft = trainerBarsPerStep - trainerBarCount;
  trainerStatusEl.textContent = `${arrow} ${bpm} BPM \u2014 ${barsLeft} bar${barsLeft !== 1 ? "s" : ""} left`;
}

function readTrainerSettings() {
  trainerStart = Math.max(30, Math.min(300, parseInt(trainerStartInput.value, 10) || 80));
  trainerMax = Math.max(30, Math.min(300, parseInt(trainerMaxInput.value, 10) || 160));
  trainerStep = Math.max(1, Math.min(50, parseInt(trainerStepInput.value, 10) || 5));
  trainerBarsPerStep = Math.max(1, Math.min(32, parseInt(trainerBarsInput.value, 10) || 2));
  // Ensure max >= start
  if (trainerMax < trainerStart) {
    trainerMax = trainerStart;
    trainerMaxInput.value = trainerMax;
  }
}

// ============================================================
// Start / Stop
// ============================================================

function start() {
  initAudio();

  isPlaying = true;
  currentBeat = 0;
  currentSub = 0;
  beatCount = 0;
  beatQueue = [];

  // Initialize trainer if enabled
  if (trainerEnabled) {
    readTrainerSettings();
    trainerBarCount = 0;
    trainerDirection = 1;
    setBpm(trainerStart);
    updateTrainerStatus();
  }

  nextNoteTime = audioCtx.currentTime + 0.05;

  // Anchor phase so the first click aligns with pendulum at the extreme
  // phase=0 → cos(0)=+maxAngle (right extreme) — first click happens here
  phaseAnchorTime = nextNoteTime;
  phaseOffset = 0;

  schedulerTimer = setInterval(scheduler, LOOKAHEAD_MS);
  animFrameId = requestAnimationFrame(animationLoop);

  startBtn.textContent = "STOP";
  startBtn.classList.add("playing");
}

function stop() {
  isPlaying = false;

  if (schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }

  // Clear beat indicators
  const dots = beatIndicatorsEl.querySelectorAll(".beat-dot");
  dots.forEach((d) => d.classList.remove("active"));

  // Pendulum returns to center via animation loop
  if (!animFrameId) {
    animFrameId = requestAnimationFrame(animationLoop);
  }

  startBtn.textContent = "START";
  startBtn.classList.remove("playing");
  trainerStatusEl.textContent = "";
}

function togglePlay() {
  if (isPlaying) {
    stop();
  } else {
    start();
  }
}

// ============================================================
// Event Listeners
// ============================================================

startBtn.addEventListener("click", togglePlay);
tapBtn.addEventListener("click", handleTap);

bpmInput.addEventListener("change", () => {
  setBpm(parseInt(bpmInput.value, 10) || 120);
});

bpmSlider.addEventListener("input", () => {
  setBpm(parseInt(bpmSlider.value, 10));
});

bpmDownBtn.addEventListener("click", () => setBpm(bpm - 1));
bpmUpBtn.addEventListener("click", () => setBpm(bpm + 1));
bpmDown10Btn.addEventListener("click", () => setBpm(bpm - 10));
bpmUp10Btn.addEventListener("click", () => setBpm(bpm + 10));

// Hold to repeat for +/- buttons
let holdTimer = null;
let holdDelay = 400;

function startHold(delta) {
  holdDelay = 400;
  holdTimer = setTimeout(function repeat() {
    setBpm(bpm + delta);
    holdDelay = Math.max(50, holdDelay * 0.8);
    holdTimer = setTimeout(repeat, holdDelay);
  }, holdDelay);
}

function stopHold() {
  clearTimeout(holdTimer);
  holdTimer = null;
}

bpmDownBtn.addEventListener("mousedown", () => startHold(-1));
bpmDownBtn.addEventListener("mouseup", stopHold);
bpmDownBtn.addEventListener("mouseleave", stopHold);
bpmUpBtn.addEventListener("mousedown", () => startHold(1));
bpmUpBtn.addEventListener("mouseup", stopHold);
bpmUpBtn.addEventListener("mouseleave", stopHold);

// Touch hold support
bpmDownBtn.addEventListener("touchstart", (e) => {
  e.preventDefault();
  setBpm(bpm - 1);
  startHold(-1);
});
bpmDownBtn.addEventListener("touchend", stopHold);
bpmUpBtn.addEventListener("touchstart", (e) => {
  e.preventDefault();
  setBpm(bpm + 1);
  startHold(1);
});
bpmUpBtn.addEventListener("touchend", stopHold);

timeSigSelect.addEventListener("change", () => {
  beatsPerMeasure = parseInt(timeSigSelect.value, 10);
  createBeatIndicators();
  if (isPlaying) {
    stop();
    start();
  }
});

subdivSelect.addEventListener("change", () => {
  subdivisionCount = parseInt(subdivSelect.value, 10);
  if (isPlaying) {
    stop();
    start();
  }
});

// Trainer toggle
trainerToggle.addEventListener("change", () => {
  trainerEnabled = trainerToggle.checked;
  trainerSettingsEl.classList.toggle("visible", trainerEnabled);
  if (!trainerEnabled) {
    trainerStatusEl.textContent = "";
  }
});

// Read trainer settings on input change
[trainerStartInput, trainerMaxInput, trainerStepInput, trainerBarsInput].forEach(
  (el) => el.addEventListener("change", readTrainerSettings)
);

// Keyboard shortcuts
document.addEventListener("keydown", (e) => {
  if (e.target.tagName === "INPUT") return;

  switch (e.code) {
    case "Space":
      e.preventDefault();
      togglePlay();
      break;
    case "KeyT":
      handleTap();
      break;
    case "ArrowUp":
      e.preventDefault();
      setBpm(bpm + (e.shiftKey ? 10 : 1));
      break;
    case "ArrowDown":
      e.preventDefault();
      setBpm(bpm - (e.shiftKey ? 10 : 1));
      break;
  }
});

// Adjust schedule-ahead when tab is hidden (setInterval throttled)
document.addEventListener("visibilitychange", () => {
  scheduleAhead = document.hidden ? 1.0 : 0.3;
});

// ============================================================
// Init
// ============================================================

function init() {
  createBeatIndicators();
  updateTempoName();
  updateWeightPosition();
}

init();
