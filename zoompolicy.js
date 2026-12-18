// When the app keeps Zoom's big "Zoom Workplace" window out of sight, and when it leaves it alone. Plain rules, no
// Windows calls here, so they can be tested (test/zoompolicy.test.js); main.js does what they decide.
//
// The rule: Zoom is only kept out of sight when it pops up because of a call. Zoom starting up (the app starts it in
// the morning, or when a call is placed while it was closed) always shows, so you can see it is running and sign in. Opened any other way (the desktop icon,
// the Start menu, the taskbar, the tray, search, or Zoom starting in the morning), it shows as normal, at the first click.
//  - "Around a call": a call is ringing or on, or a call event came in the last 12 seconds.
//  - A window shown around a call is made see-through at once and the CRM gets the focus back. It stays that way until
//    the call is over, then Zoom is asked once to put it away (back to the tray), so it never appears after the call.
//  - Opening Zoom on purpose during a call still works: clicked from the desktop, Start menu, taskbar or search (and
//    not in the first 4 seconds of a call event, when Zoom pops up by itself), or from the app's own "Open Zoom".
//  - Zoom's window left open behind the CRM (it started in the morning, say) and brought to the front by a call is
//    taken out of sight too.
//  - A window that showed a moment before a call event (Zoom can show its call screen just before it tells the CRM)
//    is taken back out of sight when the event arrives.
'use strict';
const SHELL = new Set(['explorer.exe', 'startmenuexperiencehost.exe', 'searchhost.exe', 'searchapp.exe', 'searchui.exe', 'shellexperiencehost.exe', 'shellhost.exe']);
const AROUND_MS = 12000, POPUP_MS = 4000, LATE_EVENT_MS = 3000, CLOSE_EVERY_MS = 5000, CALL_CAP_MS = 2 * 3600e3;

function createPolicy() {
  const s = { lastCall: 0, inCallUntil: 0, allowUntil: 0, startedAt: 0, lastFgExe: '', wins: new Map() };
  const rec = (h) => { let r = s.wins.get(h); if (!r) { r = { shown: false, allowed: false, allowedAt: 0, explicit: false, closedAt: 0, retake: false }; s.wins.set(h, r); } return r; };
  const around = (now) => now < s.inCallUntil || now - s.lastCall < AROUND_MS;
  return {
    s,
    // a call event from Zoom's panel or the CRM: zp-make-call, zp-call-ringing-event, zp-call-connected-event,
    // zp-call-ended-event, zp-call-log-completed-event; crm-idle = the CRM has no call on (clears a call whose end was missed)
    call(type, now) {
      type = String(type || '');
      if (type === 'crm-idle') { if (now - s.lastCall > 60000) s.inCallUntil = 0; return; }
      s.lastCall = now;
      if (/ringing|connected/.test(type)) s.inCallUntil = now + CALL_CAP_MS;
      else if (/ended|log-completed/.test(type)) s.inCallUntil = 0;
      for (const r of s.wins.values()) if (r.allowed && !r.explicit && now - r.allowedAt < LATE_EVENT_MS) r.retake = true;
    },
    open(now) { s.allowUntil = now + 30000; },
    // main.js showed this window because you opened Zoom with no call on: it stays on screen like any window you open
    allow(h, now) { const r = rec(h); Object.assign(r, { shown: true, allowed: true, allowedAt: now, explicit: false, retake: false, ghost: false }); },   // the app's "Open Zoom"
    started(now) { s.startedAt = now; },   // the app just started Zoom: its first window is Zoom starting, not a call popup
    foreground(exe) { if (exe && exe !== 'zoom.exe') s.lastFgExe = exe; },
    // wins: [{ h, shown, fg }] (shown = visible and not minimized; fg = it is the foreground window). Returns actions.
    tick(now, wins) {
      const out = [];
      const seen = new Set(wins.map((w) => w.h));
      for (const h of Array.from(s.wins.keys())) if (!seen.has(h)) s.wins.delete(h);   // closed for good
      const busy = around(now);
      const userOpened = SHELL.has(s.lastFgExe) && now - s.lastCall > POPUP_MS;
      for (const w of wins) {
        const r = rec(w.h);
        if (!w.shown) {   // hidden or minimized: kept see-through ahead of time, so a call popup never flashes
          if (r.shown || !r.ghost) out.push({ h: w.h, do: 'ghost' });
          Object.assign(r, { shown: false, allowed: false, explicit: false, retake: false, ghost: true });
          continue;
        }
        if (!r.shown) {   // it has just appeared
          r.shown = true;
          if (now < s.allowUntil) { allow(r, w.h, now, true); continue; }
          if (!busy || userOpened || now - s.startedAt < 20000) { allow(r, w.h, now, false); continue; }
          out.push({ h: w.h, do: 'ghost' }, { h: w.h, do: 'refocus' }); r.ghost = true; r.allowed = false;
          continue;
        }
        if (r.allowed) {   // on screen on purpose: left alone, unless a call event showed it was the call popup
          // or it was left open (Zoom started in the morning, say) and Zoom brings it to the front for a call
          if (!r.explicit && w.fg && s.lastCall > r.allowedAt && now - s.lastCall < POPUP_MS && !SHELL.has(s.lastFgExe)) r.retake = true;
          if (r.retake) { r.retake = false; r.allowed = false; r.ghost = true; out.push({ h: w.h, do: 'ghost' }, { h: w.h, do: 'refocus' }); }
          continue;
        }
        // shown but kept out of sight (a call popup)
        if (w.fg && (now < s.allowUntil || userOpened)) { allow(r, w.h, now, now < s.allowUntil); continue; }   // brought forward on purpose
        if (!busy && now - r.closedAt > CLOSE_EVERY_MS) { r.closedAt = now; out.push({ h: w.h, do: 'close' }); }   // the call is over: back to the tray
      }
      return out;
      function allow(r, h, t, explicit) {
        Object.assign(r, { allowed: true, allowedAt: t, explicit, retake: false, ghost: false });
        out.push({ h, do: 'unghost' });
      }
    },
  };
}
module.exports = { createPolicy, SHELL };
