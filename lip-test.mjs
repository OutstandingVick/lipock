// Lipock lip test: does SmartSpectra's talking signal follow YOUR lips while other voices play?
// Run: node --env-file=.env lip-test.mjs
// Uses the camera only. No microphone, no video saved. SDK telemetry is off.
import { writeFileSync } from 'node:fs';
import {
  SmartSpectraSDK, CameraSelection, MetricType, decodeMetrics,
} from '@smartspectra/node-sdk';

const ROUND_MS = 5000;   // length of each round
const SETTLE_MS = 1500;  // ignored at the start of a round (your reaction time)
const REST_MS = 2000;    // pause between rounds
const HANG_MS = 700;     // gate stays open this long after lips stop (gaps between words)
const FACE_MS = 500;     // face counts as lost after this long without lip points
const TICK_MS = 50;

const apiKey = process.env.SMARTSPECTRA_API_KEY;
if (!apiKey) {
  console.error('Missing SMARTSPECTRA_API_KEY. Put it in .env, then run:\n  node --env-file=.env lip-test.mjs');
  process.exit(1);
}

const TALK = [
  'Run the tests and show me what failed.', 'Rename this file to settings.',
  'Open the last project I worked on.', 'Add a login button to the home page.',
  'Explain this error in simple words.', 'Write a short message to my client.',
  'Find every place this function is used.', 'Make the heading smaller on mobile.',
  'Undo the last change you made.', 'Summarise this page in three lines.',
].map((s) => ({ kind: 'talk', cue: `SAY (repeat until it stops): "${s}"` }));
const SILENT = [
  ...Array(6).fill('STAY SILENT, look at the screen'),
  'STAY SILENT and smile', 'STAY SILENT and swallow once or twice',
  'STAY SILENT and slowly turn your head a little', 'STAY SILENT and look down at the keyboard',
].map((cue) => ({ kind: 'silent', cue }));

const shuffle = (a) => {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);

// Live state, stamped with arrival time because that is what a real mic gate would feel.
let talking = false, lastTalkAt = -Infinity, lastFaceAt = -Infinity, mouth = null, hint = '';
let talkMessages = 0, fatal = null;

const sdk = new SmartSpectraSDK({
  apiKey,
  requestedMetrics: [MetricType.TALKING, MetricType.FACE_LANDMARKS],
  enableTelemetry: false,
});
sdk.on('metrics', (buf) => {
  const face = decodeMetrics(buf).face;
  if (!face) return;
  const now = performance.now();
  for (const t of face.talking ?? []) {
    talkMessages++;
    talking = !!t.detected;
    if (talking) lastTalkAt = now;
  }
  const pts = face.landmarks?.at(-1)?.value;
  if (pts?.length > 263) {
    lastFaceAt = now;
    const eyes = dist(pts[33], pts[263]);
    if (eyes > 0) mouth = dist(pts[13], pts[14]) / eyes; // inner-lip gap, scaled by eye distance
  }
});
sdk.on('validationStatus', (_code, _ts, h) => { hint = h || ''; });
sdk.on('error', (code, message, retryable) => {
  console.error(`\nSDK error ${code}: ${message}`);
  if (!retryable) fatal = message;
});

async function shutdown(exitCode) {
  try { await sdk.stopAsync(); } catch { /* already stopped */ }
  try { await sdk.destroy(); } catch { /* already destroyed */ }
  process.exit(exitCode);
}
process.on('SIGINT', () => shutdown(130));

async function main() {
  sdk.useCamera(CameraSelection.default);
  sdk.start();
  console.log('Starting camera. If macOS asks, allow camera access for your terminal app.');
  const began = performance.now();
  while (performance.now() - lastFaceAt > FACE_MS) {
    if (fatal) throw new Error(fatal);
    if (performance.now() - began > 60000) {
      throw new Error(`No face found after 60 s. ${hint || 'Check camera permission, lighting and your API key.'}`);
    }
    await sleep(200);
  }

  console.log('\nFace found. Now play a video with people TALKING, fairly loud, and leave it on.');
  console.log('20 rounds, about 2.5 minutes. Follow each instruction until the next one.\n');
  await sleep(8000);

  const rows = [], results = [];
  for (const [i, round] of shuffle([...TALK, ...SILENT]).entries()) {
    if (fatal) throw new Error(fatal);
    console.log(`\x07[${i + 1}/20] ${round.cue}`);
    const start = performance.now();
    let ticks = 0, open = 0, seen = 0, firstOpen = null;
    const gaps = [];
    for (let now = start; now - start < ROUND_MS; now = performance.now()) {
      const face = now - lastFaceAt < FACE_MS;
      const gate = face && (talking || now - lastTalkAt < HANG_MS);
      if (talking && lastTalkAt >= start && firstOpen === null) firstOpen = now - start;
      if (now - start >= SETTLE_MS) {
        ticks++;
        if (face) seen++;
        if (gate) open++;
        if (face && mouth !== null) gaps.push(mouth);
      }
      rows.push([i + 1, round.kind, Math.round(now - start), +talking, +gate, +face, mouth?.toFixed(4) ?? '']);
      await sleep(TICK_MS);
    }
    const share = open / ticks;
    const valid = seen / ticks >= 0.8; // a lost face must not count as a correct silence
    const pass = valid && (round.kind === 'talk' ? share >= 0.7 : share <= 0.1);
    const range = gaps.length ? Math.max(...gaps) - Math.min(...gaps) : 0;
    results.push({ ...round, valid, pass, share, firstOpen, range });
    console.log(`        ${!valid ? 'FACE LOST' : pass ? 'correct' : 'WRONG'} (gate open ${Math.round(share * 100)}%)`);
    if (i < 19) { console.log('        rest, mouth closed'); await sleep(REST_MS); }
  }

  writeFileSync('lip-test.csv', 'round,kind,ms,talking,gate,face,mouth_gap\n' + rows.map((r) => r.join(',')).join('\n') + '\n');

  const talk = results.filter((r) => r.kind === 'talk'), silent = results.filter((r) => r.kind === 'silent');
  const t = talk.filter((r) => r.pass).length, s = silent.filter((r) => r.pass).length;
  const lost = results.filter((r) => !r.valid).length;
  const delay = median(talk.map((r) => r.firstOpen).filter((x) => x !== null));
  console.log('\n===== RESULT =====');
  console.log(`Talking heard:       ${t}/10`);
  console.log(`Silence kept closed: ${s}/10`);
  console.log(`Face lost:           ${lost} round(s)`);
  console.log(`Median time to open: ${delay === null ? 'never opened' : Math.round(delay) + ' ms (includes your reaction time)'}`);
  console.log(`Lip movement range:  talking ${median(talk.map((r) => r.range)).toFixed(3)}, silent ${median(silent.map((r) => r.range)).toFixed(3)}`);
  console.log(`Talking messages:    ${talkMessages}`);
  for (const r of results.filter((x) => !x.pass)) console.log(`  missed: ${r.cue}`);
  console.log(lost >= 3 ? '\nRETRY: face lost too often. Fix lighting or camera position first.'
    : t >= 8 && s >= 8 ? '\nGO: build Lipock.'
    : '\nNOT YET: send this result back before building.');
  console.log('Raw data saved to lip-test.csv (numbers only, no images).');
}

main().then(() => shutdown(0), (e) => { console.error(`\nStopped: ${e.message}`); return shutdown(1); });
