// "Getting ready": what has to be true before calls work, step by step, from facts main.js gathers.
// No Windows calls in here (tested in test/readycheck.test.js). Each step is one of:
//   wait  (an earlier step isn't done)   work (being done by itself)   ok
//   slow  (still being done, taking long: a hint and a Try again)   need (a person has to do something: one button)
//   off   (not needed, e.g. a manager makes no calls)
'use strict';

const SLOW = { net: 25000, crm: 30000, zoom: 45000, zoomin: 60000, line: 45000 };
const LABEL = { net: 'Internet', crm: 'FlexCashCapital CRM', zoom: 'Zoom app', zoomin: 'Zoom sign-in', line: 'Phone line' };

function createReady() {
  // online: the computer has a network; server: the CRM answered; page: '' | 'login' | 'app' (from the CRM page)
  // phone: this person makes calls; zoomInstalled/zoomRunning/zoomSignedIn: true, false or null (not known yet)
  // line: from the CRM page: 'ok' | 'work' | 'signin' (Zoom's panel needs a one-time sign-in) | 'fail'
  const f = { online: null, server: null, page: '', name: '', phone: true, zoomInstalled: null, zoomRunning: null,
    zoomSignedIn: null, zoomStartedAt: 0, line: '' };
  const since = {};   // step -> { state, at }: when it got into its current state (for "slow")

  function raw(now) {
    const s = {};
    // 1. internet and the CRM's server
    if (f.online === false) s.net = { state: 'need', detail: "No internet. Check the Wi-Fi or the cable. This carries on by itself once it's back." };
    else if (f.server === true) s.net = { state: 'ok', detail: 'Connected' };
    else s.net = { state: 'work', detail: f.server === false ? 'Reaching FlexCashCapital...' : 'Checking the connection',
      slow: "Can't reach FlexCashCapital yet. Trying again every few seconds." };
    // 2. the CRM, signed in
    if (f.page === 'app') s.crm = { state: 'ok', detail: f.name ? 'Signed in as ' + f.name : 'Signed in' };
    else if (f.page === 'login') s.crm = { state: 'need', detail: 'Sign in with your email and password.', aside: true };
    else if (s.net.state !== 'ok') s.crm = { state: 'wait', detail: 'Opens once the connection is there' };
    else s.crm = { state: 'work', detail: 'Opening the CRM', slow: 'The CRM is taking long to open.', actions: [{ id: 'reload', label: 'Reload' }] };
    // 3. the Zoom app running (started by itself, at the same time as the rest)
    if (!f.phone) { s.zoom = { state: 'off' }; s.zoomin = { state: 'off' }; s.line = { state: 'off' }; return s; }
    if (f.zoomInstalled === false) s.zoom = { state: 'need', detail: "Zoom Workplace isn't installed on this computer. Install it, sign in, and this carries on by itself.", actions: [{ id: 'zoom-download', label: 'Download Zoom' }] };
    else if (f.zoomRunning === true) s.zoom = { state: 'ok', detail: 'Open' };
    else s.zoom = { state: 'work', detail: 'Starting Zoom', slow: "Zoom hasn't started yet.", actions: [{ id: 'zoom-start', label: 'Start Zoom' }] };
    // 4. Zoom signed in (read from its windows: the sign-in window, or its main window)
    const justStarted = f.zoomStartedAt && now - f.zoomStartedAt < 25000;
    if (s.zoom.state !== 'ok') s.zoomin = { state: 'wait', detail: 'Once Zoom is open' };
    else if (f.zoomSignedIn === false) s.zoomin = { state: 'need', detail: 'Zoom is signed out. Sign in with your work email, then this carries on by itself.', actions: [{ id: 'zoom-open', label: 'Open Zoom' }] };
    else if (f.zoomSignedIn === true || !justStarted) s.zoomin = { state: 'ok', detail: 'Signed in' };
    else s.zoomin = { state: 'work', detail: 'Waiting for Zoom to finish starting' };
    // 5. the CRM's phone line (Zoom's panel in the page) connected to the Zoom app
    if (s.crm.state !== 'ok' || s.zoomin.state !== 'ok') s.line = { state: 'wait', detail: 'Once the CRM and Zoom are ready' };
    else if (f.line === 'ok') s.line = { state: 'ok', detail: 'Ready for calls' };
    else if (f.line === 'signin') s.line = { state: 'need', detail: "Connect Zoom to the CRM: sign in to Zoom in the panel that opens. You only do this once.", actions: [{ id: 'line-connect', label: 'Connect Zoom' }] };
    else if (f.line === 'fail') s.line = { state: 'need', detail: "Zoom isn't answering the CRM.", actions: [{ id: 'line-retry', label: 'Try again' }] };
    else s.line = { state: 'work', detail: 'Connecting calls to the CRM', slow: 'Connecting is taking longer than usual.', actions: [{ id: 'line-retry', label: 'Try again' }] };
    return s;
  }

  function view(now) {
    const s = raw(now);
    const steps = [];
    for (const id of Object.keys(LABEL)) {
      const x = s[id];
      const was = since[id];
      if (!was || was.state !== x.state) since[id] = { state: x.state, at: now };
      let state = x.state, detail = x.detail || '', actions = x.state === 'need' ? (x.actions || []) : [];
      if (state === 'work' && now - since[id].at > SLOW[id]) { state = 'slow'; detail = x.slow || detail; actions = x.actions || []; }
      if (state === 'work' && x.actions && x.actions[0] && x.actions[0].id === 'zoom-start') actions = [];   // only once it's slow
      steps.push({ id, label: LABEL[id], state, detail, actions, aside: !!x.aside });
    }
    const live = steps.filter((x) => x.state !== 'off');
    const done = live.every((x) => x.state === 'ok');
    const okCount = live.filter((x) => x.state === 'ok').length;
    return { steps, done, progress: live.length ? okCount / live.length : 1, needs: live.filter((x) => x.state === 'need' || x.state === 'slow').map((x) => x.id),
      aside: live.some((x) => x.aside && x.state === 'need') };
  }

  // During the day (the start screen is done): something broke and stayed broken. The screen comes back to fix it,
  // never during or right after a call, and not again for 10 minutes after "Continue anyway". The CRM page handles a
  // sign-out by itself (its sign-in form), and short internet blips don't count.
  const RECOVER_AFTER = { net: 20000, zoom: 40000, zoomin: 6000 };
  const badSince = {};
  let snoozeUntil = 0;
  function recover(v, now, busy) {
    let why = '';
    for (const x of v.steps) {
      const bad = RECOVER_AFTER[x.id] && x.state !== 'ok' && x.state !== 'off' && x.state !== 'wait';
      if (!bad) { delete badSince[x.id]; continue; }
      if (!badSince[x.id]) badSince[x.id] = now;
      if (!why && now - badSince[x.id] >= RECOVER_AFTER[x.id]) why = x.id;
    }
    if (!why || busy || now < snoozeUntil || f.page === 'login') return '';
    return why;
  }

  return {
    facts: f,
    set(facts) { Object.assign(f, facts); },
    view,
    recover,
    snooze(now, ms) { snoozeUntil = now + (ms || 600000); },
  };
}

module.exports = { createReady, SLOW, LABEL };
