// node test/zoompolicy.test.js: the situations seen with Zoom's window, and what the app must do in each
'use strict';
const assert = require('assert');
const { createPolicy } = require('../zoompolicy');
let pass = 0;
function t(name, fn) { try { fn(); pass++; console.log('  ok  ' + name); } catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); process.exitCode = 1; } }
const acts = (out, h) => out.filter((a) => a.h === h).map((a) => a.do);
// run ticks from t0 to t1 with a window state, return all actions
function run(p, from, to, wins, fgExe) { let all = []; for (let now = from; now <= to; now += 15) { if (fgExe) p.foreground(fgExe); all = all.concat(p.tick(now, wins)); } return all; }
const H = 101;

t('Zoom starting in the morning (the app started it) shows as normal, not hidden', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  const a = run(p, T + 200, T + 400, [{ h: H, shown: true, fg: true }]);
  assert.deepStrictEqual([...new Set(acts(a, H))], ['unghost']);
});
t('opened from the Start menu (not explorer) with no call on: shows at the first click', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'startmenuexperiencehost.exe');
  const a = run(p, T + 200, T + 300, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('unghost')); assert.ok(!acts(a, H).includes('close'));
});
t('opened from the desktop icon right after a call ended (12 s+): shows', () => {
  const p = createPolicy(); const T = 1e9;
  p.call('zp-call-ended-event', T);
  run(p, T, T + 100, [{ h: H, shown: false }], 'explorer.exe');
  const a = run(p, T + 13000, T + 13100, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('unghost'));
});
t('Zoom pops up when the CRM places a call: hidden at once, the CRM gets the focus back, never closed during the call', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  p.call('zp-make-call', T + 200); p.call('zp-call-ringing-event', T + 900);
  const a = run(p, T + 400, T + 60000, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('ghost')); assert.ok(acts(a, H).includes('refocus'));
  assert.ok(!acts(a, H).includes('unghost')); assert.ok(!acts(a, H).includes('close'), 'nothing sent to Zoom during the call');
});
t('after the call ends, the hidden popup is put away once (not over and over), and never reappears', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  p.call('zp-make-call', T + 200); p.call('zp-call-connected-event', T + 3000);
  run(p, T + 400, T + 30000, [{ h: H, shown: true, fg: false }]);
  p.call('zp-call-ended-event', T + 30000);
  const a = run(p, T + 30015, T + 44000, [{ h: H, shown: true, fg: false }]);
  assert.strictEqual(acts(a, H).filter((x) => x === 'close').length, 1, 'one close');
  assert.ok(!acts(a, H).includes('unghost'), 'not shown after the call');
});
t('incoming call where Zoom shows its screen just before the ringing event: taken back out of sight', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  const a1 = run(p, T + 200, T + 600, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a1, H).includes('unghost'));
  p.call('zp-call-ringing-event', T + 700);
  const a2 = run(p, T + 715, T + 1000, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a2, H).includes('ghost'));
});
t('opening Zoom on purpose during a call (desktop icon, 4 s+ after the call event) works', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  p.call('zp-call-connected-event', T + 200);
  run(p, T + 300, T + 5000, [{ h: H, shown: true, fg: false }], 'flexcashcapital crm.exe');   // the hidden popup
  p.foreground('explorer.exe');
  const a = run(p, T + 9000, T + 9100, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('unghost'));
});
t('the app menu\'s Open Zoom always shows it, even mid-call', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  p.call('zp-call-connected-event', T + 200);
  p.open(T + 1000);
  const a = run(p, T + 1015, T + 1100, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('unghost'));
  p.call('zp-call-ended-event', T + 1200);
  const b = run(p, T + 1215, T + 2000, [{ h: H, shown: true, fg: true }]);
  assert.ok(!acts(b, H).includes('ghost'), 'Open Zoom is not undone by the next call event');
});
t('a call whose end Zoom never reported: the CRM saying it is idle releases it, so Zoom opens normally again', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  p.call('zp-call-connected-event', T + 200);
  p.call('crm-idle', T + 70000);
  const a = run(p, T + 80000, T + 80100, [{ h: H, shown: true, fg: true }], 'startmenuexperiencehost.exe');
  assert.ok(acts(a, H).includes('unghost'));
});
t('minimized counts as hidden: restoring it from the taskbar with no call on shows it', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: true, fg: true }], 'explorer.exe');
  run(p, T + 200, T + 300, [{ h: H, shown: false }]);
  const a = run(p, T + 400, T + 500, [{ h: H, shown: true, fg: true }], 'explorer.exe');
  assert.ok(acts(a, H).includes('unghost'));
});
t('Zoom left open behind the CRM since the morning, brought to the front by a call: hidden, CRM focused', () => {
  const p = createPolicy(); const T = 1e9;
  run(p, T, T + 100, [{ h: H, shown: true, fg: true }], 'flexcashcapital crm.exe');   // shown at start, allowed
  run(p, T + 200, T + 5000, [{ h: H, shown: true, fg: false }], 'flexcashcapital crm.exe');   // CRM in front
  p.call('zp-make-call', T + 6000);
  const a = run(p, T + 6100, T + 7000, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('ghost')); assert.ok(acts(a, H).includes('refocus'));
});
t('Zoom open in front on purpose and no call: stays exactly as it is for minutes', () => {
  const p = createPolicy(); const T = 1e9;
  const a = run(p, T, T + 120000, [{ h: H, shown: true, fg: true }], 'explorer.exe');
  assert.deepStrictEqual([...new Set(acts(a, H))], ['unghost']);
});
t('a call placed while Zoom was closed: Zoom starting shows (sign in if it asks), then hides when the call goes out', () => {
  const p = createPolicy(); const T = 1e9;
  p.call('zp-make-call', T); p.started(T + 50);
  run(p, T + 100, T + 200, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  const a = run(p, T + 3000, T + 3100, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('unghost'), 'Zoom starting is seen');
  p.call('zp-make-call', T + 18000);   // the CRM places the call again once Zoom is up
  const b = run(p, T + 18015, T + 19000, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(b, H).includes('ghost'), 'then out of the way for the call');
});
t('Zoom opened with no call on while its window was still kept out of sight (main.js shows it): it stays, never closed', () => {
  const p = createPolicy(); const T = 1e9;
  p.call('zp-call-ended-event', T);
  run(p, T, T + 100, [{ h: H, shown: false }], 'flexcashcapital crm.exe');
  // Zoom brings it up during the call's last seconds: kept out of sight
  p.call('zp-call-connected-event', T + 200); const a0 = run(p, T + 215, T + 400, [{ h: H, shown: true, fg: false }]);
  assert.ok(acts(a0, H).includes('ghost'));
  p.call('zp-call-ended-event', T + 500);
  p.allow(H, T + 20000);   // later, no call on, you click Zoom: main.js puts it back and tells the rules
  const a = run(p, T + 20015, T + 80000, [{ h: H, shown: true, fg: true }], 'flexcashcapital crm.exe');
  assert.deepStrictEqual([...new Set(acts(a, H))], []);
});
t('after that, a call that brings it to the front takes it out of sight again', () => {
  const p = createPolicy(); const T = 1e9;
  p.allow(H, T);
  run(p, T + 15, T + 100, [{ h: H, shown: true, fg: false }], 'flexcashcapital crm.exe');
  p.call('zp-make-call', T + 60000);
  const a = run(p, T + 60015, T + 61000, [{ h: H, shown: true, fg: true }]);
  assert.ok(acts(a, H).includes('ghost'));
});
console.log(pass + ' passed');
