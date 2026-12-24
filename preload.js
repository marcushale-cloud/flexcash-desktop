// FlexCashCapital CRM app: runs in every page and frame of the app window (sandboxed, before the page's own scripts).
//  - In the CRM page: tells the app when a call starts or rings, so it knows a Zoom window that opens next is a call popup.
//  - In Zoom's phone panel inside the CRM: does what the FlexCashCapital Chrome Extension does (zoomframe.js, copied
//    below unchanged from flexcash-agent-app/extension), and tells the app when the CRM asks Zoom to place a call.
'use strict';
const { ipcRenderer, contextBridge } = require('electron');
const CRM_ORIGIN = 'https://app.flexcashcapital.com';
const PANEL = /^https:\/\/applications\.zoom\.us\/integration\/phone\//;
const zoomOrigin = (o) => { try { return /(^|\.)zoom\.us$/.test(new URL(o).hostname); } catch (_) { return false; } };

if (location.origin === CRM_ORIGIN && window.top === window) {
  try {
    contextBridge.exposeInMainWorld('flexcashDesktop', {
      app: true,
      focus: () => ipcRenderer.send('fx-focus'),   // a notification was clicked: bring the app to the front
      attention: () => ipcRenderer.send('fx-attention'),   // something new while the app is behind: the taskbar icon flashes
      idle: () => ipcRenderer.send('fx-call', 'crm-idle'),   // no call on in the CRM: Zoom opens as normal again even if Zoom never said a call ended
      // for the "Getting ready" screen: where the page is (sign-in or the app), who, calls or not, the phone line, busy
      status: (s) => { try { ipcRenderer.send('fx-status', JSON.parse(JSON.stringify(s || {}))); } catch (_) { /* next time */ } },
      zoomStatus: () => ipcRenderer.invoke('fx-zoom-status'),   // { installed, running, signedIn } (true, false or null)
      openZoom: () => ipcRenderer.send('fx-open-zoom'),
      version: (() => { try { return ipcRenderer.sendSync('fx-version'); } catch (_) { return ''; } })(),
      updateState: () => ipcRenderer.invoke('fx-update-state'),   // { ready, version }: an app update downloaded and waiting
      onUpdate: (cb) => { if (typeof cb === 'function') ipcRenderer.on('fx-update', (_e, v) => { try { cb({ version: String((v && v.version) || '') }); } catch (_) { /* the page's own */ } }); },
      restartToUpdate: () => ipcRenderer.send('fx-restart-update'),
    });
  } catch (_) { /* already there */ }
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (zoomOrigin(e.origin) && d && typeof d.type === 'string' && d.type.indexOf('zp-call-') === 0) ipcRenderer.send('fx-call', d.type);
  });
  // the app started the Zoom app, or the computer woke up: the CRM starts its Zoom panel again while nobody is on a call
  // 'ready': Zoom has just finished signing in (after starting, or after being signed out)
  const EV = { started: 'fx-zoom-started', resumed: 'fx-resumed', ready: 'fx-zoom-ready' };
  ipcRenderer.on('fx-zoom', (_e, what, at) => {
    try { if (EV[what]) window.dispatchEvent(new CustomEvent(EV[what], { detail: { at: Number(at) || Date.now() } })); } catch (_) { /* next time */ }
  });
  // buttons on the "Getting ready" screen that the page carries out: 'connect' (Zoom's panel sign-in), 'retry'
  ipcRenderer.on('fx-cmd', (_e, what) => {
    try { window.dispatchEvent(new CustomEvent('fx-cmd', { detail: { what: String(what) } })); } catch (_) { /* next time */ }
  });
}

if (PANEL.test(location.href) && window.top !== window) {
  window.addEventListener('message', (e) => {
    const d = e.data;
    if (e.origin === CRM_ORIGIN && d && d.type === 'zp-make-call') ipcRenderer.send('fx-call', 'zp-make-call');
  });

// FlexCashCapital Extension: runs inside the Zoom Phone panel of the FlexCashCapital CRM (app.flexcashcapital.com).
// Zoom's Smart Embed has no command to hang up, answer or decline, so when the CRM's own Hang up, Skip, Answer or
// Decline is pressed, this presses Zoom's matching button for it. It listens only to the CRM page that holds the
// panel, reads nothing else, and sends nothing anywhere else.
//
// How a hang up goes:
//  1. Find Zoom's red end button. Only one that is really on screen counts: Zoom keeps old call screens in the page
//     (slid out of view, or under the current one), and pressing one of those does nothing. So each candidate is
//     checked by asking the page what sits at its centre: it must be the button itself.
//  2. Press it, and answer the CRM at once.
//  3. Watch: when the button goes away, the call is over. If it is still there a moment later, press again, then
//     the next candidate, a few times over about 5 seconds, and tell the CRM how it ended.
(function () {
  'use strict';
  if (window.top === window) return;   // only inside the CRM's panel, never on Zoom's own site
  const CRM = ['https://app.flexcashcapital.com'];
  // Zoom draws its red button as an icon with no words: the "PhoneEndFill" icon (seen in its mask id), or an icon
  // labelled "Phone End" in its newer layout.
  const END_ICON = '[id^="icon_PhoneEndFill" i], [mask*="icon_PhoneEndFill" i], [aria-label="Phone End" i], [data-icon*="phone-end" i]';
  // The green answer icon: a button holding it ("End & Accept" when a second call comes in) is never pressed to hang up.
  const ACCEPT_ICON = '[id^="icon_PhoneFill_" i], [mask*="icon_PhoneFill_" i], [aria-label="Phone" i]';
  const WORDS = /^(end|end call|end the call|end this call|hang ?up|hangup|leave call|phone end)$/i;
  const CODES = /(^|[^a-z])(hand-?over|hang-?up|end-?call|call-?end|endcall|hangup|btn-?end|end-?btn)([^a-z]|$)/i;
  const NOT_OURS = /accept|decline|answer|transfer|voicemail/i;
  const ANSWER_WORDS = /^(accept|answer|accept call|answer call|pick up)$/i;
  const DECLINE_WORDS = /^(decline|reject|decline call|reject call|ignore|dismiss)$/i;
  const BUTTONS = 'button, [role="button"]';

  function shown(el) {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0.05;
  }
  // Really on screen: its centre is inside the panel, and what sits there is this button (or part of it)
  function onTop(el) {
    if (!shown(el)) return false;
    const r = el.getBoundingClientRect(), win = el.ownerDocument.defaultView || window;
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x >= win.innerWidth || y >= win.innerHeight) return false;
    const root = el.getRootNode && el.getRootNode();
    const at = (root && typeof root.elementFromPoint === 'function' ? root : el.ownerDocument).elementFromPoint(x, y);
    return !!at && (at === el || el.contains(at));
  }
  const off = (el) => !!(el.disabled || el.getAttribute('aria-disabled') === 'true' || (el.classList && el.classList.contains('Mui-disabled')) ||
    getComputedStyle(el).pointerEvents === 'none');
  const said = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.getAttribute('data-tooltip'), el.getAttribute('data-title')]
    .filter(Boolean).map((t) => t.trim().replace(/\s+/g, ' '));
  const text = (el) => (el.textContent || '').trim().replace(/\s+/g, ' ');
  const codes = (el) => [typeof el.className === 'string' ? el.className : (el.className && el.className.baseVal) || '', el.id || '',
    el.getAttribute('data-testid') || '', el.getAttribute('data-qa') || '', el.getAttribute('data-test') || ''].join(' ');
  // The page, plus any open shadow roots and same-site frames inside it
  function roots() {
    const out = [document];
    for (let i = 0; i < out.length && out.length < 40; i++) {
      Array.prototype.forEach.call(out[i].querySelectorAll('*'), (el) => {
        if (el.shadowRoot) out.push(el.shadowRoot);
        if (el.tagName === 'IFRAME') { try { if (el.contentDocument) out.push(el.contentDocument); } catch (_) { /* another site's frame */ } }
      });
    }
    return out;
  }
  const all = (rs, q) => rs.reduce((acc, r) => acc.concat(Array.prototype.slice.call(r.querySelectorAll(q))), []);
  function colour(el) { return /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)(?:[,\s/]+([\d.]+))?/.exec(getComputedStyle(el).backgroundColor || ''); }
  function round(el) {
    const r = el.getBoundingClientRect();
    if (r.width < 28 || Math.abs(r.width - r.height) > 6) return false;
    const rad = getComputedStyle(el).borderTopLeftRadius || '';
    return /%$/.test(rad) ? parseFloat(rad) >= 40 : parseFloat(rad) >= r.width * 0.4;
  }
  function redRound(el) { const m = colour(el); return !!m && +m[1] >= 170 && +m[2] <= 90 && +m[3] <= 90 && !(m[4] != null && +m[4] < 0.5) && round(el); }
  function greenRound(el) { const m = colour(el); return !!m && +m[2] >= 120 && +m[1] < 120 && +m[3] < 140 && round(el); }
  // What a hand would press: the button around the icon, or else the clickable box around it
  function owner(el) {
    const b = el.closest(BUTTONS);
    if (b) return b;
    let up = el.nodeType === 1 ? el : el.parentElement;
    if (!up || getComputedStyle(up).cursor !== 'pointer') return null;
    while (up.parentElement && up.parentElement !== up.ownerDocument.body && getComputedStyle(up.parentElement).cursor === 'pointer') up = up.parentElement;
    return up;
  }
  // Every end button Zoom shows, the ones really on screen first (then real buttons, then in page order)
  function candidates(skip) {
    const rs = roots(), out = [];
    const add = (el, how) => {
      const o = owner(el);
      if (!o || (skip && skip.indexOf(o) !== -1) || out.some((c) => c.el === o) || !shown(o)) return;
      if (o.querySelector(ACCEPT_ICON) || NOT_OURS.test(text(o)) || said(o).some((t) => NOT_OURS.test(t))) return;
      out.push({ el: o, how: how, top: onTop(o) ? 1 : 0, button: o.matches(BUTTONS) ? 1 : 0 });
    };
    all(rs, END_ICON).forEach((el) => add(el, 'icon'));
    all(rs, BUTTONS + ', [aria-label], [title], [data-tooltip]').forEach((el) => { if (said(el).some((t) => WORDS.test(t))) add(el, 'label'); });
    const buttons = all(rs, BUTTONS);
    buttons.forEach((b) => { if (WORDS.test(text(b))) add(b, 'text'); });
    buttons.forEach((b) => { if (CODES.test(codes(b)) || Array.prototype.some.call(b.querySelectorAll('*'), (c) => CODES.test(codes(c)))) add(b, 'class'); });
    buttons.forEach((b) => { if (b.querySelector('svg') && redRound(b)) add(b, 'red'); });
    const order = out.map((c, i) => Object.assign(c, { i: i }));
    return order.sort((a, b) => (b.top - a.top) || (b.button - a.button) || (a.i - b.i));
  }
  // Pointer and mouse events on the deepest part (where a finger lands), travelling up as a real click does
  function pressDeep(o, iconSel) {
    const mark = iconSel && o.querySelector(iconSel);
    const icon = (mark && (mark.closest('svg') || mark)) || o.querySelector('svg') || o;
    const r = icon.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, composed: true, view: o.ownerDocument.defaultView || window, button: 0, buttons: 1,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const fire = (type, Kind) => { try { icon.dispatchEvent(new Kind(type, Kind === PointerEvent ? Object.assign({ pointerId: 1, isPrimary: true, pointerType: 'mouse' }, opts) : opts)); } catch (_) { /* next */ } };
    const P = typeof PointerEvent === 'function';
    if (P) fire('pointerover', PointerEvent);
    fire('mouseover', MouseEvent);
    if (P) fire('pointerdown', PointerEvent);
    fire('mousedown', MouseEvent);
    if (P) fire('pointerup', PointerEvent);
    fire('mouseup', MouseEvent);
    fire('click', MouseEvent);
  }
  function press(el) {   // the way a hand would: pointer down and up at its centre, then the click
    const r = el.getBoundingClientRect();
    const opts = { bubbles: true, cancelable: true, composed: true, view: el.ownerDocument.defaultView || window, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    try {
      if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerdown', Object.assign({ pointerId: 1, isPrimary: true, pointerType: 'mouse' }, opts)));
      el.dispatchEvent(new MouseEvent('mousedown', opts));
      if (typeof PointerEvent === 'function') el.dispatchEvent(new PointerEvent('pointerup', Object.assign({ pointerId: 1, isPrimary: true, pointerType: 'mouse' }, opts)));
      el.dispatchEvent(new MouseEvent('mouseup', opts));
    } catch (_) { /* the click below still goes */ }
    el.click();
  }
  // For the CRM's diagnostics: button labels, icon names and where the end buttons are (no other text from the page)
  function look() {
    const rs = roots();
    const buttons = all(rs, BUTTONS).filter(shown);
    const icons = {};
    all(rs, '[id^="icon_"], [role="img"][aria-label]').forEach((el) => {
      const n = el.id ? el.id.replace(/_[0-9a-z]+_[a-z]$/i, '') : 'img:' + el.getAttribute('aria-label');
      icons[n] = (icons[n] || 0) + 1;
    });
    let ends = [];
    try { ends = candidates().slice(0, 5).map((c) => { const r = c.el.getBoundingClientRect(); return c.how + (c.top ? ' on top' : ' covered') + (off(c.el) ? ' greyed' : '') + ' @' + Math.round(r.left) + ',' + Math.round(r.top); }); } catch (_) { /* none */ }
    return { path: location.pathname, size: innerWidth + 'x' + innerHeight, roots: rs.length, buttons: buttons.length, ends: ends,
      labels: buttons.map((b) => said(b)[0] || '').filter(Boolean).slice(0, 20), icons: Object.keys(icons).slice(0, 30) };
  }
  function describe(el) {
    const icons = Array.prototype.map.call(el.querySelectorAll('[id^="icon_"], [mask]'), (x) => (x.id || x.getAttribute('mask') || '').replace(/_[0-9a-z]+_[a-z]$/i, '')).filter(Boolean).slice(0, 4);
    return { tag: el.tagName.toLowerCase(), label: said(el)[0] || (el.children.length <= 2 ? text(el).slice(0, 30) : ''), icons: icons, cls: codes(el).slice(0, 60) };
  }

  // Incoming calls: Answer is the box with the green phone icon next to a red one (never "End & Accept"), or one
  // labelled Accept/Answer; Decline is one labelled Decline/Reject, or the red one next to a green one. The pairing
  // keeps out the keypad's green Call button.
  function paired(o, otherIcon) {
    let up = o.parentElement;
    for (let i = 0; i < 4 && up && up !== up.ownerDocument.body; i++, up = up.parentElement) {
      const others = Array.prototype.filter.call(up.querySelectorAll(otherIcon), (x) => { const w = owner(x); return w && w !== o && !o.contains(w) && shown(w); });
      if (others.length) return true;
    }
    return false;
  }
  function byWords(rs, words) {
    const out = [];
    all(rs, BUTTONS + ', [aria-label], [title], span, div, p').forEach((el) => {
      if (el.children.length > 2) return;
      if (words.test(text(el)) || said(el).some((t) => words.test(t))) out.push(el);
    });
    return out;
  }
  function incomingButton(kind) {
    const rs = roots(), out = [];
    const add = (el, how) => { const o = owner(el); if (o && shown(o) && !off(o) && !out.some((c) => c.el === o)) out.push({ el: o, how: how, top: onTop(o) ? 1 : 0 }); };
    const buttons = all(rs, BUTTONS);
    byWords(rs, kind === 'answer' ? ANSWER_WORDS : DECLINE_WORDS).forEach((el) => add(el, 'label'));
    if (kind === 'answer') {
      all(rs, ACCEPT_ICON).forEach((el) => { const o = owner(el); if (o && !o.querySelector(END_ICON) && !/end/i.test(text(o) + ' ' + said(o).join(' ')) && paired(o, END_ICON)) add(el, 'icon+pair'); });
      buttons.forEach((b) => { if (b.querySelector('svg') && greenRound(b) && paired(b, END_ICON)) add(b, 'green+pair'); });
    } else {
      all(rs, END_ICON).forEach((el) => { const o = owner(el); if (o && !o.querySelector(ACCEPT_ICON) && paired(o, ACCEPT_ICON)) add(el, 'icon+pair'); });
      buttons.forEach((b) => { if (b.querySelector('svg') && redRound(b) && !b.querySelector(ACCEPT_ICON) && paired(b, ACCEPT_ICON)) add(b, 'red+pair'); });
    }
    return out.sort((a, b) => b.top - a.top);
  }

  // ------------------------------------------------------------------ hang up, pressed until Zoom lets go
  // One request is about one call. It ends the moment any of these happens, so it can never touch the next call:
  //  - the button it pressed goes away, or turns grey (Zoom is closing that call),
  //  - the CRM says the call ended, or that it's placing a new call ("cancel"),
  //  - a newer request comes,
  //  - 3 seconds after the first press.
  // It only ever presses buttons that were on screen when it was asked (or, if Zoom hadn't drawn the call yet, the
  // first one that appears), so a new call's button is never pressed by an old request.
  let turn = 0;
  function hangUp(reply, check) {
    const my = ++turn;
    const t0 = Date.now();
    let known = null;   // the end buttons this request is about
    const tried = [];
    let first = true, cur = null, pressedAt = 0, firstPress = 0, deep = false;
    const done = (el) => !shown(el) || !onTop(el) || off(el);
    const finish = (x) => { if (my !== turn) return; turn++; if (first) { first = false; reply(x); } else reply(Object.assign({ late: true }, x)); };
    const pick = () => {
      const found = candidates(tried);
      if (!known) {   // the buttons really on screen; ones covered or out of view only if none shows up within 1.5 s
        const top = found.filter((c) => c.top);
        if (top.length) known = top.map((c) => c.el);
        else if (found.length && Date.now() - t0 > 1500) known = found.map((c) => c.el);
      }
      return known ? found.filter((c) => known.indexOf(c.el) !== -1) : [];
    };
    const step = () => {
      if (my !== turn) return;   // cancelled, or a newer request took over
      if (cur) {
        if (done(cur.el)) return finish({ ok: true, how: cur.how, tries: tried.length, done: true });
        if (Date.now() - firstPress > 3000) return finish({ ok: false, how: 'kept', tries: tried.length, look: look() });
        if (Date.now() - pressedAt < 1000) return setTimeout(step, 100);
        if (!deep) { deep = true; pressDeep(cur.el, END_ICON); pressedAt = Date.now(); return setTimeout(step, 100); }   // the same button, pressed on its icon
      }
      const list = pick();
      const ready = list.find((c) => !off(c.el));
      if (ready) {
        cur = ready; deep = false; tried.push(ready.el);
        press(ready.el); pressedAt = Date.now(); if (!firstPress) firstPress = pressedAt;
        if (first) { first = false; reply({ ok: true, how: ready.how, top: !!ready.top }); }
        return setTimeout(step, 100);
      }
      if (cur) return setTimeout(step, 100);   // nothing else to press: watch the one pressed until the time is up
      if (!list.length && check) return finish({ ok: false, how: '', look: look() });   // only asked whether this is installed
      if (Date.now() - t0 > 5000) return finish({ ok: false, how: list.length ? 'greyed out' : 'no button', look: look() });
      // greyed out while the call is placed, or not drawn yet: keep looking, and say so
      if (first) { first = false; reply({ ok: true, how: list.length ? list[0].how : 'not drawn yet', wait: true }); }
      setTimeout(step, 150);
    };
    step();
  }

  // ------------------------------------------------------------------ calls that don't go through
  // When Zoom can't put a call through (the number is unavailable, not in service, invalid), it shows an error in the
  // panel ("The number you dialed is temporarily unavailable. Error code: 1102480") and goes back to its keypad, with no
  // call left to hang up. The CRM is told the error's words at once (nothing else from the page), so it ends the call
  // itself and moves on instead of pressing a button that isn't there.
  const DEAD = /temporarily unavailable|not available|unavailable|not in service|no longer in service|disconnected|cannot be completed|can't be completed|invalid (phone )?number|not a valid|call failed|unable to (connect|complete)|error code/i;
  const TOASTS = '[role="alert"], [role="alertdialog"], [role="status"], [class*="toast" i], [class*="snackbar" i], [class*="notification" i], [class*="MuiAlert" i], [class*="error" i]';
  let lastErr = '', lastErrAt = 0;
  function errorsShown() {
    const out = [];
    all(roots(), TOASTS).forEach((el) => {
      if (!shown(el)) return;
      const t = text(el).slice(0, 240);
      if (t && DEAD.test(t) && out.indexOf(t) === -1) out.push(t);
    });
    return out;
  }
  let errTimer = null;
  function checkErrors() {
    errTimer = null;
    let list = [];
    try { list = errorsShown(); } catch (_) { return; }
    const t = list[0];
    if (!t) return;
    if (t === lastErr && Date.now() - lastErrAt < 8000) return;   // the same error, already said
    lastErr = t; lastErrAt = Date.now();
    CRM.forEach((o) => { try { window.parent.postMessage({ __zdEvent: { kind: 'call-error', text: t } }, o); } catch (_) { /* not the CRM */ } });
  }
  const watchErrors = () => {
    try {
      new MutationObserver(() => { if (!errTimer) errTimer = setTimeout(checkErrors, 250); })
        .observe(document.documentElement, { childList: true, subtree: true, characterData: true });
    } catch (_) { /* no observer: the CRM's other checks still end such a call */ }
  };
  if (document.documentElement) watchErrors(); else document.addEventListener('DOMContentLoaded', watchErrors, { once: true });

  window.addEventListener('message', (e) => {
    if (e.source !== window.parent || CRM.indexOf(e.origin) === -1) return;
    const d = e.data;
    if (!d || typeof d.__zd !== 'string') return;
    const reply = (x) => window.parent.postMessage({ __zdHang: Object.assign({ id: d.id, v: 2 }, x) }, e.origin);
    try {
      if (d.__zd === 'cancel') { turn++; return; }   // the call ended, or a new one is being placed: stop pressing
      if (d.__zd === 'look') return reply({ ok: true, look: look() });
      if (d.__zd === 'hangup') return hangUp(reply, !!d.check);
      if (d.__zd === 'answer' || d.__zd === 'decline') {
        const list = incomingButton(d.__zd);
        if (!list.length) return reply({ ok: false, how: '', look: look() });
        if (list[0].el.matches(BUTTONS)) press(list[0].el); else pressDeep(list[0].el, d.__zd === 'answer' ? ACCEPT_ICON : END_ICON);
        return reply({ ok: true, how: list[0].how, look: Object.assign(describe(list[0].el), { found: list.length, screen: look() }) });
      }
    } catch (err) { reply({ ok: false, how: 'error', err: String((err && err.message) || err).slice(0, 120) }); }
  });
})();
}

// ------------------------------------------------------------------ the app window's Mac-style frame (app only; the website is unchanged)
// The app tells this page to draw it (main window only): red, yellow and green window buttons top left, and the
// CRM's own top bar and sidebar header become the area you drag the window by, the way Mac apps work.
const CHROME_CSS = `
#fx-lights{position:fixed;top:16px;left:16px;z-index:2147483000;display:flex;gap:8px;-webkit-app-region:no-drag}
#fx-lights button{width:12px;height:12px;border-radius:50%;border:0;padding:0;margin:0;display:grid;place-items:center;cursor:default;
  box-shadow:inset 0 0 0 .5px rgba(0,0,0,.2);transition:background-color .15s,filter .1s}
#fx-lights [data-w="close"]{background:#ff5f57}
#fx-lights [data-w="min"]{background:#febc2e}
#fx-lights [data-w="max"]{background:#28c840}
#fx-lights svg{width:8px;height:8px;opacity:0;transition:opacity .12s;fill:none;stroke:rgba(0,0,0,.55);stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}
#fx-lights:hover svg{opacity:1}
#fx-lights button:active{filter:brightness(.82)}
html.fx-blur #fx-lights:not(:hover) button{background:#d4d4d8;box-shadow:inset 0 0 0 .5px rgba(0,0,0,.12)}
html:has(.app.mini) #fx-lights{left:4px;top:10px;gap:6px}
.side-head{padding-left:84px!important}
.app.mini .side-head{height:64px!important;padding:24px 0 0!important}
.side-head,.top,.phone-head,#fx-drag{-webkit-app-region:drag}
:is(.side-head,.top,.phone-head) :is(button,input,a,select,textarea,label,[role="button"],[contenteditable],[data-act],.inp,.search,.btn,.pill,svg){-webkit-app-region:no-drag}
#fx-drag{position:fixed;top:0;left:0;right:0;height:40px;z-index:2147482000;display:none}
html:has(#app[hidden]) #fx-drag{display:block}
`;
const ICONS = {
  close: '<svg viewBox="0 0 8 8"><path d="M1.6 1.6l4.8 4.8M6.4 1.6L1.6 6.4"/></svg>',
  min: '<svg viewBox="0 0 8 8"><path d="M1.2 4h5.6"/></svg>',
  max: '<svg viewBox="0 0 8 8"><path d="M2.2 5.8V2.2h3.6M5.8 2.2v3.6H2.2" /></svg>',
};
function installChrome() {
  if (document.getElementById('fx-lights') || !document.body) return;
  const st = document.createElement('style');
  st.id = 'fx-chrome-css'; st.textContent = CHROME_CSS;
  document.head.appendChild(st);
  const lights = document.createElement('div');
  lights.id = 'fx-lights';
  lights.innerHTML = ['close', 'min', 'max'].map((w) => '<button type="button" data-w="' + w + '" tabindex="-1" aria-label="' +
    ({ close: 'Close', min: 'Minimize', max: 'Full size' })[w] + '">' + ICONS[w] + '</button>').join('');
  lights.addEventListener('click', (e) => { const b = e.target.closest('button[data-w]'); if (b) ipcRenderer.send('fx-win', b.dataset.w); });
  lights.addEventListener('contextmenu', (e) => { e.preventDefault(); ipcRenderer.send('fx-menu'); });   // right-click: the app's menu
  document.body.appendChild(lights);
  const drag = document.createElement('div');
  drag.id = 'fx-drag';
  document.body.appendChild(drag);
}
ipcRenderer.on('fx-chrome', (_e, s) => {
  const go = () => {
    installChrome();
    document.documentElement.classList.toggle('fx-blur', !s.focus);
    document.documentElement.classList.toggle('fx-max', !!s.max);
  };
  if (document.body) go(); else document.addEventListener('DOMContentLoaded', go, { once: true });
});
