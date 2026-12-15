// node test/readycheck.test.js: the "Getting ready" screen's steps in the situations agents run into
'use strict';
const assert = require('assert');
const { createReady } = require('../readycheck');
let pass = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } }
const T = 1e9;
const st = (v) => Object.fromEntries(v.steps.map((x) => [x.id, x.state]));
const step = (v, id) => v.steps.find((x) => x.id === id);
const allGood = { online: true, server: true, page: 'app', name: 'Marcus', zoomInstalled: true, zoomRunning: true, zoomSignedIn: true, line: 'ok' };

t('everything already running: done at once', () => {
  const r = createReady(); r.set(allGood);
  const v = r.view(T);
  assert.ok(v.done); assert.strictEqual(v.progress, 1); assert.strictEqual(step(v, 'crm').detail, 'Signed in as Marcus');
});
t('morning start: Zoom closed, CRM loading. Steps work by themselves, nothing asks the person', () => {
  const r = createReady(); r.set({ online: true, server: null, zoomInstalled: true, zoomRunning: false });
  const v = r.view(T);
  assert.deepStrictEqual(st(v), { net: 'work', crm: 'wait', zoom: 'work', zoomin: 'wait', line: 'wait' });
  assert.ok(!v.done); assert.deepStrictEqual(v.needs, []);
  assert.deepStrictEqual(step(v, 'zoom').actions, []);   // no button while it's just starting
});
t('morning start: Zoom up but its sign-in not seen yet, within 25 s of starting: waits for it', () => {
  const r = createReady(); r.set({ ...allGood, zoomSignedIn: null, zoomStartedAt: T - 5000, line: 'work' });
  const v = r.view(T);
  assert.strictEqual(step(v, 'zoomin').state, 'work'); assert.strictEqual(step(v, 'line').state, 'wait');
});
t('Zoom sign-in state unreadable (older/newer Zoom): not blocking once it has had time to start', () => {
  const r = createReady(); r.set({ ...allGood, zoomSignedIn: null, zoomStartedAt: T - 60000 });
  assert.ok(r.view(T).done);
});
t('power cut: no internet. Says so, no button needed, carries on when it is back', () => {
  const r = createReady(); r.set({ online: false, server: false, zoomInstalled: true, zoomRunning: true, zoomSignedIn: true });
  let v = r.view(T);
  assert.strictEqual(step(v, 'net').state, 'need'); assert.deepStrictEqual(step(v, 'net').actions, []);
  assert.strictEqual(step(v, 'crm').state, 'wait');
  r.set({ online: true, server: true, page: 'app', line: 'ok' });
  v = r.view(T + 60000);
  assert.ok(v.done);
});
t('the router is up but the internet is not (online, server unreachable): slow after 25 s with a hint', () => {
  const r = createReady(); r.set({ online: true, server: false, zoomInstalled: true, zoomRunning: true });
  assert.strictEqual(step(r.view(T), 'net').state, 'work');
  const v = r.view(T + 26000);
  assert.strictEqual(step(v, 'net').state, 'slow'); assert.ok(/Trying again/.test(step(v, 'net').detail));
});
t('signed out of the CRM: the step asks to sign in and the screen steps aside', () => {
  const r = createReady(); r.set({ ...allGood, page: 'login' });
  const v = r.view(T);
  assert.strictEqual(step(v, 'crm').state, 'need'); assert.ok(v.aside);
  assert.strictEqual(step(v, 'line').state, 'wait');
});
t('Zoom signed out: one button, Open Zoom', () => {
  const r = createReady(); r.set({ ...allGood, zoomSignedIn: false });
  const v = r.view(T);
  assert.strictEqual(step(v, 'zoomin').state, 'need');
  assert.deepStrictEqual(step(v, 'zoomin').actions.map((a) => a.id), ['zoom-open']);
  assert.ok(!v.aside);   // the screen stays (Zoom's own window is where they sign in)
});
t('Zoom not installed: Download Zoom', () => {
  const r = createReady(); r.set({ ...allGood, zoomInstalled: false, zoomRunning: false });
  const v = r.view(T);
  assert.deepStrictEqual(step(v, 'zoom').actions.map((a) => a.id), ['zoom-download']);
});
t('Zoom never starts: slow after 45 s with Start Zoom', () => {
  const r = createReady(); r.set({ ...allGood, zoomRunning: false });
  r.view(T);
  const v = r.view(T + 46000);
  assert.strictEqual(step(v, 'zoom').state, 'slow');
  assert.deepStrictEqual(step(v, 'zoom').actions.map((a) => a.id), ['zoom-start']);
});
t("Zoom's panel in the CRM needs its one-time sign-in: Connect Zoom", () => {
  const r = createReady(); r.set({ ...allGood, line: 'signin' });
  assert.deepStrictEqual(step(r.view(T), 'line').actions.map((a) => a.id), ['line-connect']);
});
t('phone line slow to connect: Try again after 45 s', () => {
  const r = createReady(); r.set({ ...allGood, line: 'work' });
  r.view(T);
  const v = r.view(T + 46000);
  assert.strictEqual(step(v, 'line').state, 'slow');
  assert.deepStrictEqual(step(v, 'line').actions.map((a) => a.id), ['line-retry']);
});
t('a manager (no calls): Zoom steps are skipped, done once signed in', () => {
  const r = createReady(); r.set({ online: true, server: true, page: 'app', phone: false, zoomRunning: false });
  const v = r.view(T);
  assert.ok(v.done); assert.deepStrictEqual(st(v), { net: 'ok', crm: 'ok', zoom: 'off', zoomin: 'off', line: 'off' });
});
t('progress counts finished steps', () => {
  const r = createReady(); r.set({ online: true, server: true, page: 'app', zoomInstalled: true, zoomRunning: false });
  assert.strictEqual(r.view(T).progress, 2 / 5);
});

// during the day
t('mid-day: a 10 s internet blip does not bring the screen back', () => {
  const r = createReady(); r.set(allGood); r.view(T);
  r.set({ online: false });
  for (let s = 0; s <= 10; s++) assert.strictEqual(r.recover(r.view(T + s * 1000), T + s * 1000, false), '');
  r.set({ online: true });
  assert.strictEqual(r.recover(r.view(T + 11000), T + 11000, false), '');
});
t('mid-day: internet down 20 s brings the screen back (to say it is waiting)', () => {
  const r = createReady(); r.set(allGood);
  r.set({ online: false });
  let why = '';
  for (let s = 0; s <= 21; s++) why = r.recover(r.view(T + s * 1000), T + s * 1000, false) || why;
  assert.strictEqual(why, 'net');
});
t('mid-day: Zoom signed out comes back within 6 s, but never during a call', () => {
  const r = createReady(); r.set({ ...allGood, zoomSignedIn: false });
  assert.strictEqual(r.recover(r.view(T), T, false), '');
  assert.strictEqual(r.recover(r.view(T + 7000), T + 7000, true), '');   // on a call
  assert.strictEqual(r.recover(r.view(T + 8000), T + 8000, false), 'zoomin');
});
t('mid-day: Zoom quit is restarted by itself; the screen only comes if it stays closed 40 s', () => {
  const r = createReady(); r.set({ ...allGood, zoomRunning: false });
  assert.strictEqual(r.recover(r.view(T), T, false), '');
  assert.strictEqual(r.recover(r.view(T + 30000), T + 30000, false), '');
  assert.strictEqual(r.recover(r.view(T + 41000), T + 41000, false), 'zoom');
});
t('mid-day: Continue anyway snoozes it 10 minutes', () => {
  const r = createReady(); r.set({ ...allGood, zoomSignedIn: false });
  r.recover(r.view(T), T, false);
  r.snooze(T + 7000);
  assert.strictEqual(r.recover(r.view(T + 8000), T + 8000, false), '');
  assert.strictEqual(r.recover(r.view(T + 7000 + 600001), T + 7000 + 600001, false), 'zoomin');
});
t('mid-day: signed out of the CRM is left to the CRM page (its own sign-in form)', () => {
  const r = createReady(); r.set({ ...allGood, page: 'login', online: false });
  for (let s = 0; s <= 30; s++) assert.strictEqual(r.recover(r.view(T + s * 1000), T + s * 1000, false), '');
});

console.log(pass + ' passed' + (process.exitCode ? ', some FAILED' : ''));
