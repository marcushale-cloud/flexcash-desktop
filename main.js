// FlexCashCapital CRM app for Windows.
// It opens the live CRM (nothing is copied: every CRM update reaches the app at once), does the Chrome extension's job
// inside Zoom's panel (preload.js), starts Zoom if it isn't running, and keeps Zoom's big window out of the way during
// calls. The CRM website is not changed by any of this and keeps working in Chrome as before.
'use strict';
const { app, BrowserWindow, Menu, shell, session, ipcMain, dialog, clipboard, powerMonitor, net } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const CRM = 'https://app.flexcashcapital.com/';
const CRM_HOST = 'app.flexcashcapital.com';
const zoomHost = (h) => /(^|\.)zoom\.(us|com)$/i.test(h);
function inApp(u) {   // pages that open inside the app: the CRM, and Zoom's own (its panel and its sign-in)
  try { const x = new URL(u); return x.protocol === 'https:' && (x.host === CRM_HOST || zoomHost(x.hostname)); } catch (_) { return false; }
}
// A file's name for its viewer window: from ?name= in the link, or from the file's own download name (seen as it arrives)
const FILE_NAMES = new Map();
function fileName(u) {
  try {
    const x = new URL(u);
    if (x.host !== CRM_HOST || !/\/(att|file)\b/.test(x.pathname)) return '';
    return (x.searchParams.get('name') || FILE_NAMES.get(u) || 'File').slice(0, 120);
  } catch (_) { return ''; }
}
function openOutside(u) {   // everything else goes to the computer's own browser, mail or phone app
  if (/^(https?|mailto|tel|zoomphonecall|zoomtel|zoommtg|callto|sms):/i.test(u)) shell.openExternal(u).catch(() => {});
}

// Some sites treat unknown browsers differently: the app presents itself as the Chrome it is built on.
app.userAgentFallback = (process.platform === 'darwin'
  ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
  : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)') + ' AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + process.versions.chrome + ' Safari/537.36';
app.setAppUserModelId('com.flexcashcapital.crm');

// ------------------------------------------------------------------ settings kept between runs (window size, start with Windows)
const SETTINGS = path.join(app.getPath('userData'), 'settings.json');
let settings = {};
try { settings = JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (_) { settings = {}; }
const save = () => { try { fs.writeFileSync(SETTINGS, JSON.stringify(settings)); } catch (_) { /* not important */ } };

let win = null;
const MAC_FRAME = process.platform === 'win32';
let focusedAt = 0;   // when the CRM window last had focus (to give it back after Zoom grabs it)

function createWindow() {
  const b = settings.bounds || { width: 1400, height: 900 };
  win = new BrowserWindow({
    x: b.x, y: b.y, width: b.width, height: b.height, minWidth: 900, minHeight: 600,
    title: 'FlexCashCapital CRM', icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true, backgroundColor: '#ffffff', show: false,
    ...(MAC_FRAME ? { titleBarStyle: 'hidden' } : {}),   // no Windows title bar: the page draws Mac-style window buttons
    webPreferences: windowPrefs(),
  });
  if (MAC_FRAME) {
    const frameState = () => { if (win && !win.isDestroyed()) win.webContents.send('fx-chrome', { max: win.isMaximized(), focus: win.isFocused() }); };
    win.webContents.on('dom-ready', frameState);
    ['maximize', 'unmaximize', 'restore', 'focus', 'blur'].forEach((ev) => win.on(ev, frameState));
  }
  // The window shows at once with the "Getting ready" screen over it (the CRM loads underneath, or waits for the internet)
  let shown = false;
  const showWin = () => {
    if (shown || !win) return;
    shown = true; win.show(); if (settings.maximized !== false) win.maximize();
    if (overlayOn && overlay && !overlay.isDestroyed()) overlay.show();
    [0, 250, 800].forEach((ms) => setTimeout(placeOverlay, ms));
  };
  win.once('ready-to-show', showWin);
  setTimeout(showWin, 4000);
  ['resize', 'move', 'maximize', 'unmaximize', 'restore'].forEach((ev) => win.on(ev, () => setTimeout(placeOverlay, 0)));
  startEpisode('start', showWin);
  win.on('focus', () => { focusedAt = Date.now(); win.flashFrame(false); });
  win.on('blur', () => { focusedAt = Date.now(); });
  win.on('close', (e) => {
    // Closing in the middle of a calling session: asked once (it stops the calls)
    if (!quitting && page.session && dialog.showMessageBoxSync(win, { type: 'question', buttons: ['Keep the CRM open', 'Close anyway'], defaultId: 0, cancelId: 0,
      title: 'FlexCashCapital CRM', message: "You're in a calling session.", detail: 'Closing the CRM stops your calls. Close it anyway?' }) === 0) { e.preventDefault(); return; }
    settings.maximized = win.isMaximized();
    if (!settings.maximized && !win.isMinimized()) settings.bounds = win.getBounds();
    save();
  });
  win.on('closed', () => { win = null; });
  win.loadURL(CRM);
  // No connection when the app opened: try again every 10 seconds instead of leaving a blank window
  // The CRM page (re)loaded: if Zoom started in the last few minutes, the page is told again with the time it started.
  // In the morning the app starts Zoom before the page has loaded; Zoom's panel in the page then needs one restart
  // once Zoom is up, or the first call doesn't go out.
  win.webContents.on('did-finish-load', () => setTimeout(() => {
    if (zoomStartedAt && Date.now() - zoomStartedAt < 180000 && win && !win.isDestroyed()) win.webContents.send('fx-zoom', 'started', zoomStartedAt);
  }, 1500));
  win.webContents.on('did-finish-load', () => { if (!pageFailed) page.loadedAt = Date.now(); });
  win.webContents.on('did-start-navigation', (d) => { if (d && d.isMainFrame && !d.isSameDocument) { page.reported = false; ready.set({ page: '', line: '' }); } });
  // No connection: tried again as soon as the CRM answers (checked every few seconds), and every 10 seconds anyway
  win.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (!isMain || code === -3) return;
    pageFailed = true;
    setTimeout(() => { if (pageFailed && win && !win.isDestroyed()) win.loadURL(url || CRM); }, 10000);
  });
  // The CRM's page crashed (out of memory, a graphics driver) or froze: it comes back on its own instead of staying blank
  let crashes = [];
  win.webContents.on('render-process-gone', (_e, d) => {
    if (d && d.reason === 'clean-exit') return;
    crashes = crashes.filter((t) => Date.now() - t < 600000).concat(Date.now());
    try { rlog('CRM page crashed: ' + (d && d.reason)); } catch (_) { /* no log */ }
    if (crashes.length > 3) return;   // over and over: left for a restart rather than a loop
    setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(CRM); }, 1500);
  });
  let frozen = null;
  win.webContents.on('unresponsive', () => { if (!frozen) frozen = setTimeout(() => { frozen = null; if (win && !win.isDestroyed()) win.webContents.reload(); }, 30000); });   // frozen half a minute: reloaded
  win.webContents.on('responsive', () => { if (frozen) { clearTimeout(frozen); frozen = null; } });
}
const windowPrefs = () => ({
  preload: path.join(__dirname, 'preload.js'),
  contextIsolation: true, sandbox: true, nodeIntegration: false,
  nodeIntegrationInSubFrames: true,   // so preload.js also runs inside Zoom's panel, like the extension did
  spellcheck: true,
  plugins: true,   // PDFs (documents, statements, attachments) open in the app's own viewer instead of downloading
});

// Every page and popup of the app gets the same rules
app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(({ url }) => {
    if (url === 'about:blank' || inApp(url)) {
      // a file (a PDF or picture from an email or the documents) opens in a viewer window named after the file
      const file = fileName(url);
      return { action: 'allow', overrideBrowserWindowOptions: Object.assign({ autoHideMenuBar: true, icon: path.join(__dirname, 'assets', 'icon.png'), webPreferences: windowPrefs() },
        file ? { title: file, width: 1100, height: 860, backgroundColor: '#525659' } : {}) };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('did-create-window', (child, d) => {
    const file = fileName((d && d.url) || '');
    if (!file) return;
    child.setTitle(file);
    child.on('page-title-updated', (e) => { e.preventDefault(); child.setTitle(FILE_NAMES.get(child.webContents.getURL()) || file); });
  });
  wc.on('will-frame-navigate', (details) => {
    const u = details.url || '';
    if (/^(about|data|blob|javascript):/i.test(u)) return;
    // Chrome's own PDF viewer (inside the app's viewer window) runs from its built-in pages
    // (web pages can't open these themselves, so letting them through opens nothing new)
    if (/^(chrome-extension|chrome|chrome-untrusted):/i.test(u)) return;
    if (/^https?:/i.test(u)) {
      if (details.isMainFrame && !inApp(u)) { details.preventDefault(); openOutside(u); }
      return;
    }
    details.preventDefault();   // tel:, mailto:, zoomphonecall: ... go to the app that handles them
    openOutside(u);
  });
  wc.on('context-menu', (_ev, p) => {
    const items = [];
    if (p.misspelledWord) {
      (p.dictionarySuggestions || []).slice(0, 5).forEach((s) => items.push({ label: s, click: () => wc.replaceMisspelling(s) }));
      items.push({ label: 'Add to dictionary', click: () => wc.session.addWordToSpellCheckerDictionary(p.misspelledWord) }, { type: 'separator' });
    }
    if (p.linkURL && /^https?:/i.test(p.linkURL)) {
      items.push({ label: 'Open link in browser', click: () => openOutside(p.linkURL) }, { label: 'Copy link', click: () => clipboard.writeText(p.linkURL) }, { type: 'separator' });
    }
    if (p.isEditable) items.push({ role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { type: 'separator' }, { role: 'selectAll' });
    else if (p.selectionText) items.push({ role: 'copy' });
    while (items.length && items[items.length - 1].type === 'separator') items.pop();
    if (items.length) Menu.buildFromTemplate(items).popup();
  });
});

function fileNames() {   // remembers each file's name from its download header, for the viewer window's title
  session.defaultSession.webRequest.onHeadersReceived({ urls: [CRM + 'api/*'] }, (d, cb) => {
    const cd = d.responseHeaders && (d.responseHeaders['content-disposition'] || d.responseHeaders['Content-Disposition']);
    const m = cd && /filename\*=UTF-8''([^;]+)/i.exec(String(cd[0] || cd));
    if (m) { try { FILE_NAMES.set(d.url, decodeURIComponent(m[1]).slice(0, 120)); } catch (_) { /* name stays */ } if (FILE_NAMES.size > 200) FILE_NAMES.delete(FILE_NAMES.keys().next().value); }
    cb({ responseHeaders: d.responseHeaders });
  });
}
function permissions() {
  const allowed = new Set(['notifications', 'media', 'clipboard-read', 'clipboard-sanitized-write', 'fullscreen']);
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((wc, perm, cb, details) => cb(allowed.has(perm) && inApp((details && details.requestingUrl) || wc.getURL())));
  ses.setPermissionCheckHandler((_wc, perm, origin) => allowed.has(perm) && inApp(origin));
}

// ------------------------------------------------------------------ Zoom (Windows)
// Zoom brings its big "Zoom Workplace" window forward whenever a call is placed or rings, and has no setting to stop it.
// The app keeps that window see-through ahead of time while it is hidden, so a call popup shows nothing, gives the CRM
// its focus back, and puts the window away once the call is over. Opened any other way (desktop icon, Start menu,
// taskbar, tray, search, Zoom starting in the morning, or the app's "Open Zoom"), Zoom shows as normal at the first
// click. The rules are in zoompolicy.js, with tests in test/zoompolicy.test.js.
const zoom = (() => {
  const off = { ready: false, callActivity() {}, open() {}, start() {}, ensureRunning() {}, restoreAll() {}, key: async () => ({ ok: false, how: 'only on Windows' }), fullscreenInFront: () => false, status: () => ({ installed: null, running: null, signedIn: null }), describe: () => 'Zoom is only handled on Windows.' };
  if (process.platform !== 'win32') return off;
  let k;
  try { k = require('koffi'); } catch (err) { console.error('koffi', err); return off; }
  let api;
  try {
    const u = k.load('user32.dll'), kn = k.load('kernel32.dll');
    k.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
    k.struct('MONITORINFO', { cbSize: 'uint32_t', rcMonitor: 'RECT', rcWork: 'RECT', dwFlags: 'uint32_t' });
    api = {
      FindWindowExW: u.func('intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, str16 cls, str16 title)'),
      IsWindowVisible: u.func('int __stdcall IsWindowVisible(intptr_t h)'),
      GetClassNameW: u.func('int __stdcall GetClassNameW(intptr_t h, void *buf, int max)'),
      IsIconic: u.func('int __stdcall IsIconic(intptr_t h)'),
      GetWindowThreadProcessId: u.func('uint32_t __stdcall GetWindowThreadProcessId(intptr_t h, _Out_ uint32_t *pid)'),
      GetWindowLongPtrW: u.func('intptr_t __stdcall GetWindowLongPtrW(intptr_t h, int i)'),
      SetWindowLongPtrW: u.func('intptr_t __stdcall SetWindowLongPtrW(intptr_t h, int i, intptr_t v)'),
      SetLayeredWindowAttributes: u.func('int __stdcall SetLayeredWindowAttributes(intptr_t h, uint32_t key, uint8_t alpha, uint32_t flags)'),
      PostMessageW: u.func('int __stdcall PostMessageW(intptr_t h, uint32_t msg, uintptr_t w, intptr_t l)'),
      ShowWindow: u.func('int __stdcall ShowWindow(intptr_t h, int cmd)'),
      SetForegroundWindow: u.func('int __stdcall SetForegroundWindow(intptr_t h)'),
      GetForegroundWindow: u.func('intptr_t __stdcall GetForegroundWindow()'),
      GetWindowRect: u.func('int __stdcall GetWindowRect(intptr_t h, _Out_ RECT *r)'),
      SetWindowPos: u.func('int __stdcall SetWindowPos(intptr_t h, intptr_t after, int x, int y, int cx, int cy, uint32_t flags)'),
      OpenProcess: kn.func('intptr_t __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)'),
      QueryFullProcessImageNameW: kn.func('int __stdcall QueryFullProcessImageNameW(intptr_t h, uint32_t flags, void *buf, _Inout_ uint32_t *size)'),
      CloseHandle: kn.func('int __stdcall CloseHandle(intptr_t h)'),
      keybd_event: u.func('void __stdcall keybd_event(uint8_t vk, uint8_t scan, uint32_t flags, uintptr_t extra)'),
      IsWindow: u.func('int __stdcall IsWindow(intptr_t h)'),
      MonitorFromWindow: u.func('intptr_t __stdcall MonitorFromWindow(intptr_t h, uint32_t flags)'),
      GetMonitorInfoW: u.func('int __stdcall GetMonitorInfoW(intptr_t m, _Inout_ MONITORINFO *mi)'),
      GetWindowTextW: u.func('int __stdcall GetWindowTextW(intptr_t h, void *buf, int max)'),
      RedrawWindow: u.func('int __stdcall RedrawWindow(intptr_t h, intptr_t rc, intptr_t rgn, uint32_t flags)'),
    };
  } catch (err) { console.error('zoom api', err); return off; }

  const TITLE = 'Zoom Workplace';
  const GWL_EXSTYLE = -20, WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOOLWINDOW = 0x80, LWA_ALPHA = 2, WM_CLOSE = 0x10;
  const exeByPid = new Map();
  const isZoom = (h) => exeOf(h) === 'zoom.exe';
  function exeOf(h) {
    if (!h) return '';
    const out = [0];
    api.GetWindowThreadProcessId(h, out);
    const pid = out[0];
    if (!exeByPid.has(pid)) {
      let name = '';
      const ph = api.OpenProcess(0x1000, 0, pid);   // PROCESS_QUERY_LIMITED_INFORMATION
      if (ph) {
        const buf = Buffer.alloc(1040), size = [520];
        if (api.QueryFullProcessImageNameW(ph, 0, buf, size)) name = path.basename(buf.toString('utf16le', 0, size[0] * 2));
        api.CloseHandle(ph);
      }
      exeByPid.set(pid, name.toLowerCase());
    }
    return exeByPid.get(pid);
  }
  function zoomWindows() {
    const out = [];
    let h = 0;
    for (let i = 0; i < 30; i++) {
      h = api.FindWindowExW(0, h, null, TITLE);
      if (!h) break;
      if (isZoom(h)) out.push(h);
    }
    // also Zoom's main window under any title (Zoom renames it when signed out, say), and every window the app is
    // keeping hidden, for as long as it exists: a window is never left see-through because its title changed
    h = 0;
    for (let i = 0; i < 10; i++) { h = api.FindWindowExW(0, h, 'ZPPTMainFrmWndClassEx', null); if (!h) break; if (isZoom(h) && out.indexOf(h) === -1) out.push(h); }
    for (const g of ghosted.keys()) if (out.indexOf(g) === -1 && api.IsWindow(g)) out.push(g);
    return out;
  }

  // Two ways to keep a window out of sight, chosen by how Zoom draws it:
  //  - "clear": made see-through and click-through (no flash at all). Only for windows Zoom does not draw as layered
  //    itself: on those, changing the see-through setting breaks Zoom's drawing and leaves a blank box.
  //  - "away": moved far off the screen while hidden, and put back where it was when it is shown on purpose.
  const ghosted = new Map();    // window -> { mode, ex, rect }: how to put it back exactly
  const policy = require('./zoompolicy').createPolicy();
  const { SHELL } = require('./zoompolicy');   // when to keep it out of sight (see zoompolicy.js)
  let refocusedAt = 0, hadZoom = false, shownFor = 0;
  const appStartedAt = Date.now();
  const SWP_NOSIZE = 1, SWP_NOZORDER = 4, SWP_NOACTIVATE = 0x10, AWAY = -32000;
  function ghost(h) {
    if (ghosted.has(h)) return;
    const ex = Number(api.GetWindowLongPtrW(h, GWL_EXSTYLE));
    if (ex & WS_EX_LAYERED) {
      const r = {};
      api.GetWindowRect(h, r);
      const rect = r.left > -20000 ? { x: r.left, y: r.top } : null;
      ghosted.set(h, { mode: 'away', ex, rect });
      api.SetWindowPos(h, 0, AWAY, AWAY, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    } else {
      ghosted.set(h, { mode: 'clear', ex });
      api.SetWindowLongPtrW(h, GWL_EXSTYLE, ex | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW);
      api.SetLayeredWindowAttributes(h, 0, 0, LWA_ALPHA);
    }
  }
  function unghost(h) {
    const g = ghosted.get(h);
    if (!g) return;
    ghosted.delete(h);
    if (g.mode === 'clear') { api.SetWindowLongPtrW(h, GWL_EXSTYLE, g.ex); redraw(h); }   // dropping "layered" again restores normal drawing
    else {
      const r = {};
      api.GetWindowRect(h, r);
      if (r.left <= -20000) {
        const p = g.rect || { x: 100, y: 100 };
        api.SetWindowPos(h, 0, p.x, p.y, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
      }
    }
  }
  // Every window the app hid is put back as it was when the app closes (otherwise a see-through Zoom window would stay
  // see-through until Zoom restarts), and on start any window a previous run left hidden is repaired.
  // Zoom asked to draw its window again (after it comes back from see-through, so it never stays a blank black box)
  function redraw(h) {
    try {
      api.SetWindowPos(h, 0, 0, 0, 0, 0, 0x20 | 2 | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);   // FRAMECHANGED | NOMOVE
      api.RedrawWindow(h, 0, 0, 0x1 | 0x4 | 0x80 | 0x100 | 0x400);   // INVALIDATE | ERASE | ALLCHILDREN | UPDATENOW | FRAME
    } catch (_) { /* Zoom redraws at its next change anyway */ }
  }
  // A Zoom window still hidden by this app (see-through, or moved off the screen) that the app no longer keeps track of:
  // Zoom renamed it (signed out, say), or an earlier run of the app left it that way. It is put back so it can be seen.
  function hiddenByUs(h) {
    const ex = Number(api.GetWindowLongPtrW(h, GWL_EXSTYLE));
    if ((ex & WS_EX_TRANSPARENT) && (ex & WS_EX_TOOLWINDOW) && (ex & WS_EX_LAYERED)) return 'see-through';
    if (!api.IsIconic(h)) { const r = {}; api.GetWindowRect(h, r); if (r.left <= -20000) return 'off the screen'; }
    return '';
  }
  function fixOne(h) {
    if (ghosted.has(h)) { unghost(h); return true; }
    const why = hiddenByUs(h);
    if (!why) return false;
    const ex = Number(api.GetWindowLongPtrW(h, GWL_EXSTYLE));
    if (why === 'see-through') { api.SetWindowLongPtrW(h, GWL_EXSTYLE, ex & ~(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED)); redraw(h); }
    else api.SetWindowPos(h, 0, 120, 120, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    return true;
  }
  function titleOf(h) { const buf = Buffer.alloc(512); const n = api.GetWindowTextW(h, buf, 256); return buf.toString('utf16le', 0, Math.max(0, n) * 2); }
  // every top-level window Zoom has (about a hundred, most hidden); only used on demand, never every tick
  function allZoom() {
    const out = []; let h = 0;
    for (let i = 0; i < 4000; i++) { h = api.FindWindowExW(0, h, null, null); if (!h) break; if (isZoom(h)) out.push(h); }
    return out;
  }
  // only Zoom's own app windows (main, sign-in, "Zoom Workplace"): its small notification windows are see-through on purpose
  const MAIN_CLASSES = new Set(['ZPPTMainFrmWndClassEx', 'ZPFTEWndClass']);
  const isMainWindow = (h) => MAIN_CLASSES.has(classOf(h)) || titleOf(h) === TITLE;
  function repairAll() { let n = 0; for (const h of allZoom()) { try { if (isMainWindow(h) && fixOne(h)) n++; } catch (_) { /* next */ } } return n; }
  function restoreAll() { for (const h of Array.from(ghosted.keys())) { try { unghost(h); } catch (_) { /* gone */ } } }
  function repair() {
    try { const n = repairAll(); if (n) rlog('start: ' + n + ' Zoom window(s) an earlier run left hidden were put back'); } catch (_) { /* below */ }
    let list = [];
    try { list = zoomWindows(); } catch (_) { return; }
    for (const h of list) {
      try {
        const ex = Number(api.GetWindowLongPtrW(h, GWL_EXSTYLE));
        if ((ex & WS_EX_TRANSPARENT) && (ex & WS_EX_TOOLWINDOW) && (ex & WS_EX_LAYERED)) api.SetWindowLongPtrW(h, GWL_EXSTYLE, ex & ~(WS_EX_TRANSPARENT | WS_EX_TOOLWINDOW | WS_EX_LAYERED));
        const r = {}; api.GetWindowRect(h, r);
        if (r.left <= -20000) api.SetWindowPos(h, 0, 120, 120, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
      } catch (_) { /* next */ }
    }
  }
  // Zoom takes the focus when a call starts, even though its window is kept out of sight. The focus goes straight back
  // to whatever had it before: the CRM, or another program you were in (a video on another screen, something you were
  // typing in). Windows only lets a program hand the focus over right after a key press, so a press of a key no
  // keyboard has (0xE8, unassigned: no program reacts to it) comes first; otherwise Windows refuses and flashes the
  // taskbar instead, which shows the taskbar over a full-screen video. Not Alt: a lone Alt reaching the program that
  // gets the focus back opens its menu keys (Notepad's key tips, Chrome's menu button), and the next key goes there.
  let lastOtherFg = 0, lastFgSeen = 0;   // the last window with the focus that wasn't Zoom's; the last one logged
  function giveBack(target) {
    const h = target && api.IsWindow(target) ? target : crmHandle();
    if (!h) return;
    for (let i = 0; i < 3; i++) {
      if (api.GetForegroundWindow() === h) break;
      api.keybd_event(VK_NOKEY, 0, 0, 0); api.keybd_event(VK_NOKEY, 0, KEYUP, 0);
      api.SetForegroundWindow(h);
    }
    if (h === crmHandle() && win && !win.isDestroyed()) win.focus();
  }
  function refocus() {
    const now = Date.now();
    if (!win || win.isDestroyed() || now - refocusedAt < 400) return;
    refocusedAt = now;
    const target = lastOtherFg;
    setTimeout(() => {
      try {
        const f = api.GetForegroundWindow();
        if (exeOf(f) === 'zoom.exe' && ghosted.has(f)) { giveBack(target); rlog('focus given back to ' + (exeOf(target) || 'the CRM') + ' (now ' + exeOf(api.GetForegroundWindow()) + ')'); }
      } catch (_) { /* next time */ }
    }, 60);
  }
  // A full-screen program in front (a video, a game, a presentation): the app doesn't flash its taskbar icon then
  function fullscreenInFront() {
    try {
      const fg = api.GetForegroundWindow();
      if (!fg || fg === crmHandle()) return false;
      const r = {}; api.GetWindowRect(fg, r);
      const mi = { cbSize: 72, rcMonitor: {}, rcWork: {}, dwFlags: 0 };
      if (!api.GetMonitorInfoW(api.MonitorFromWindow(fg, 2), mi)) return false;
      const m = mi.rcMonitor;
      return r.left <= m.left && r.top <= m.top && r.right >= m.right && r.bottom >= m.bottom;
    } catch (_) { return false; }
  }
  // NOTE (tested live 17 Dec 2026): Zoom ignores these shortcuts for calls placed from the CRM's Zoom panel, so key() is
  // not used. The CRM asks Zoom's webhook instead when the panel loses track of a call. Kept for reference only.
  // ---- Zoom's own keyboard shortcuts, pressed in the Zoom app itself: Ctrl+Shift+E ends the current call,
  // Ctrl+Shift+A answers, Ctrl+Shift+D declines. The CRM's Zoom panel sometimes loses track of a call (it shows its
  // keypad while the call goes on in the Zoom app), so its red button can't end it; the Zoom app always can. Zoom is
  // brought forward for a moment while see-through (nothing shows), the keys are pressed, and the CRM gets the focus
  // back. Zoom's window is left exactly as it was (hidden stays hidden), and the window rules skip that moment.
  const VK_SHIFT = 0x10, VK_CONTROL = 0x11, VK_MENU = 0x12, VK_NOKEY = 0xE8, KEYUP = 2, SW_HIDE = 0, SW_SHOWNA = 8;
  const LETTER = { end: 0x45, accept: 0x41, decline: 0x44 };
  let pressing = 0;
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const crmHandle = () => { try { return Number(win.getNativeWindowHandle().readBigUInt64LE(0)); } catch (_) { return 0; } };
  async function key(kind) {
    const letter = LETTER[kind];
    if (!letter) return { ok: false, how: 'unknown key' };
    if (pressing && Date.now() - pressing < 4000) return { ok: false, how: 'busy' };
    let list = [];
    try { list = zoomWindows(); } catch (_) { /* below */ }
    const target = list.find((h) => api.IsWindowVisible(h)) || list[0] || findClass('ZPPTMainFrmWndClassEx');
    if (!target) return { ok: false, how: 'Zoom has no window (not running?)' };
    pressing = Date.now();
    const before = api.GetForegroundWindow();
    const back = before && exeOf(before) !== 'zoom.exe' ? before : lastOtherFg;
    const shown = !!api.IsWindowVisible(target), mine = ghosted.has(target);
    let ok = false, how = '';
    try {
      if (!shown) { ghost(target); api.ShowWindow(target, SW_SHOWNA); }   // see-through first, so showing it shows nothing
      for (let i = 0; i < 4 && !ok; i++) {
        if (i) { api.keybd_event(VK_NOKEY, 0, 0, 0); api.keybd_event(VK_NOKEY, 0, KEYUP, 0); }   // Windows lets a program bring another forward right after a key press
        api.SetForegroundWindow(target);
        await pause(70);
        ok = exeOf(api.GetForegroundWindow()) === 'zoom.exe';
      }
      if (!ok) how = 'Zoom would not come forward';
      else {
        api.keybd_event(VK_CONTROL, 0, 0, 0); api.keybd_event(VK_SHIFT, 0, 0, 0);
        api.keybd_event(letter, 0, 0, 0); api.keybd_event(letter, 0, KEYUP, 0);
        api.keybd_event(VK_SHIFT, 0, KEYUP, 0); api.keybd_event(VK_CONTROL, 0, KEYUP, 0);
        how = 'pressed in ' + classOf(api.GetForegroundWindow()) + (shown ? '' : ' (hidden window)');
        await pause(180);
      }
    } catch (e) {
      ok = false; how = 'error: ' + (e && e.message);
      try { api.keybd_event(VK_SHIFT, 0, KEYUP, 0); api.keybd_event(VK_CONTROL, 0, KEYUP, 0); } catch (_) { /* nothing held */ }
    } finally {
      try {
        if (!shown) { api.ShowWindow(target, SW_HIDE); if (!mine) unghost(target); }   // as it was
        giveBack(back);
      } catch (_) { /* the focus comes back at the next click */ }
      setTimeout(() => { pressing = 0; }, 250);
    }
    rlog('Zoom app shortcut (' + kind + '): ' + (ok ? 'ok, ' : 'failed, ') + how);
    return { ok, how };
  }
  function tick() {
    if (pressing) return;   // the shortcut's moment: Zoom is forward on purpose, not opened by a person
    let list, fg = 0;
    try { list = zoomWindows(); } catch (_) { return; }
    const now = Date.now();
    try {
      fg = api.GetForegroundWindow(); const fx = exeOf(fg); policy.foreground(fx);
      if (fg !== lastFgSeen) { lastFgSeen = fg; rlog('focus: ' + (fx || '?') + (fx === 'zoom.exe' ? ' ' + classOf(fg) + (ghosted.has(fg) ? ' (out of sight)' : '') : '')); }
      if (fg && fx && fx !== 'zoom.exe') lastOtherFg = fg;
      // No call on, and a Zoom window you can't see has the focus: you opened Zoom (taskbar, tray, desktop icon,
      // a Zoom notification...). It is shown, whatever hid it. Calls never reach here: around a call it stays hidden.
      else if (fg && fx === 'zoom.exe' && !(now < policy.s.inCallUntil || now - policy.s.lastCall < 12000) && fg !== shownFor) {
        if (ghosted.has(fg) || (isMainWindow(fg) && hiddenByUs(fg))) { shownFor = fg; fixOne(fg); policy.allow(fg, now); rlog('Zoom opened with no call on: its window ' + classOf(fg) + ' shown'); }
      }
      // a Zoom window you can't see has the focus around a call (not one you just opened from the taskbar or Start)
      else if (fg && fx === 'zoom.exe' && ghosted.has(fg) && (now < policy.s.inCallUntil || now - policy.s.lastCall < 12000) && !SHELL.has(policy.s.lastFgExe)) refocus();
    } catch (_) { /* next time */ }
    if (fg !== shownFor && !(fg && isZoom(fg))) shownFor = 0;
    for (const h of Array.from(ghosted.keys())) if (list.indexOf(h) === -1) ghosted.delete(h);   // closed for good (the list keeps every one that still exists)
    const wins = list.map((h) => ({ h, shown: !!api.IsWindowVisible(h) && !api.IsIconic(h), fg: h === fg }));
    // Zoom has just started (its windows appeared): the CRM's Zoom panel is started again once Zoom is up
    if (list.length && !hadZoom && now - appStartedAt > 3000 && now - zoomStartedAt > 30000) { policy.started(now); tellPage('started'); }
    // Zoom was quit (from its tray icon, or it crashed): started again in a few seconds, not at the next 2-minute check
    if (!list.length && hadZoom) setTimeout(() => ensureRunning(false), 4000);
    hadZoom = list.length > 0;
    for (const a of policy.tick(now, wins)) {
      try {
        if (a.do === 'ghost') ghost(a.h);
        else if (a.do === 'unghost') unghost(a.h);
        else if (a.do === 'close') api.PostMessageW(a.h, WM_CLOSE, 0, 0);   // back to the tray, once, after the call
        else if (a.do === 'refocus') refocus();
      } catch (e) { console.error('zoom window', e && e.message); }
    }
  }

  const EXE_PATHS = [
    path.join(process.env.APPDATA || '', 'Zoom', 'bin', 'Zoom.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Zoom', 'bin', 'Zoom.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Zoom', 'bin', 'Zoom.exe'),
  ];
  // What's known about Zoom right now (for the "Getting ready" screen): installed, running, signed in
  const known = { installed: null, running: null, updating: false, checkedAt: 0 };
  const exePath = () => EXE_PATHS.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
  function checkRunning(cb) {
    // the whole list once: Zoom.exe, and Zoom's own updater (Zoom is never started while it updates itself)
    execFile('tasklist', ['/NH', '/FO', 'CSV'], { windowsHide: true, maxBuffer: 4 << 20 }, (err, out) => {
      if (err) { if (cb) cb(null); return; }
      const names = String(out || '').split(/\r?\n/).map((l) => (l.split('","')[0] || '').replace(/^"/, '').toLowerCase());
      known.running = names.includes('zoom.exe');
      known.updating = names.some((n) => /^(installer|zoominstaller|zoomupdater|zoom_updater|zoominstallerfull)\.exe$/.test(n));
      known.installed = !!exePath();
      known.checkedAt = Date.now();
      if (cb) cb(known.running);
    });
  }
  // Signed in: Zoom's main window is there. Signed out: only its sign-in window is. Neither: not known (Zoom is
  // starting, or sits in the tray with no windows), which never stops anything.
  function findClass(cls, shownOnly) {
    let h = 0;
    for (let i = 0; i < 20; i++) { h = api.FindWindowExW(0, h, cls, null); if (!h) return 0; if (isZoom(h) && (!shownOnly || api.IsWindowVisible(h))) return h; }
    return 0;
  }
  function signedIn() {
    try {
      if (findClass('ZPPTMainFrmWndClassEx')) return true;   // the main window is only there when signed in (an old sign-in window can linger)
      if (findClass('ZPFTEWndClass', true)) return false;   // its sign-in window, on screen (a hidden leftover one never counts)
    } catch (_) { /* not known */ }
    return null;
  }
  function classOf(h) { const buf = Buffer.alloc(512); const n = api.GetClassNameW(h, buf, 256); return buf.toString('utf16le', 0, Math.max(0, n) * 2); }
  // Help > Zoom status: what the app sees (for support)
  function describe() {
    const out = [];
    let h = 0;
    try {
      for (let i = 0; i < 4000; i++) {
        h = api.FindWindowExW(0, h, null, null);
        if (!h) break;
        if (!isZoom(h) || !api.IsWindowVisible(h)) continue;   // only the ones on screen (Zoom keeps about a hundred hidden)
        const t = titleOf(h), why = ghosted.has(h) ? 'out of sight' : hiddenByUs(h);
        out.push(classOf(h) + (t ? ' "' + t.slice(0, 40) + '"' : '') + (why ? ' (' + why + ')' : ''));
      }
    } catch (e) { out.push('error: ' + (e && e.message)); }
    const s = signedIn();
    return 'Zoom installed: ' + (known.installed == null ? 'checking' : known.installed ? 'yes' : 'no') +
      '\nZoom running: ' + (known.running == null ? 'checking' : known.running ? 'yes' : 'no') + (known.updating ? ' (updating itself)' : '') +
      '\nZoom signed in: ' + (s == null ? 'not known' : s ? 'yes' : 'no') +
      '\n\nZoom windows on screen (' + out.length + '):\n' + (out.slice(0, 25).join('\n') || 'none');
  }
  function ensureRunning(show) {
    checkRunning((running) => {
      if (running || running == null || known.updating) return;
      const exe = exePath();
      if (!exe) {
        if (!settings.noZoomWarned) {
          settings.noZoomWarned = true; save();
          dialog.showMessageBox({ type: 'warning', title: 'FlexCashCapital CRM', message: "The Zoom app isn't installed on this computer.",
            detail: 'Calls from the CRM need the Zoom Workplace app installed and signed in. Install it from zoom.us/download, sign in once, then open the CRM again.' });
        }
        return;
      }
      if (show) policy.open(Date.now());
      try { spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false }).unref(); } catch (e) { console.error('zoom start', e); return; }
      policy.started(Date.now());
      known.running = true;
      tellPage('started');   // the CRM starts its Zoom panel again once Zoom is up (the panel only finds Zoom when it starts)
    });
  }
  return {
    ready: true,
    callActivity(type) { policy.call(type, Date.now()); },
    key,   // Zoom's own shortcut in the Zoom app: 'end', 'accept' or 'decline'
    fullscreenInFront,
    // Zoom is kept running all day: started with the app (checked again at 10 and 30 seconds, in case Zoom was still
    // closing when the app opened), and again within 2 minutes if it was quit
    start() {
      repair();
      setInterval(tick, 15);
      ensureRunning(false); setTimeout(() => ensureRunning(false), 10000); setTimeout(() => ensureRunning(false), 30000);
      setInterval(() => ensureRunning(false), 120000);
    },
    restoreAll,
    ensureRunning,
    checkRunning,
    describe,
    status: () => ({ installed: known.installed, running: known.running, updating: known.updating, signedIn: signedIn() }),
    open() {   // the app's "Open Zoom": shows Zoom's window as normal (to sign in, check settings...)
      policy.open(Date.now());
      try { const n = repairAll(); if (n) rlog('Open Zoom: ' + n + ' hidden Zoom window(s) put back'); } catch (_) { /* below */ }
      const list = zoomWindows();
      if (!list.length) return ensureRunning(true);
      // only Zoom's main window (signed in), never an old sign-in window Zoom keeps hidden; the sign-in window only when
      // Zoom has no main window (signed out)
      const main = list.find((h) => classOf(h) === 'ZPPTMainFrmWndClassEx') || list.find((h) => classOf(h) === 'ZPFTEWndClass') || list[0];
      fixOne(main); api.ShowWindow(main, 9); redraw(main); api.SetForegroundWindow(main);
    },
  };
})();

// ------------------------------------------------------------------ "Getting ready" (ready.html over the CRM)
// When the app opens: internet, the CRM signed in, Zoom running and signed in, and the CRM's phone line connected,
// each done by itself where it can be, with one button where a person has to act, until calls can go out. During the
// day, the same screen comes back if one of those breaks and stays broken (never during a call). Rules: readycheck.js.
const ready = require('./readycheck').createReady();
const LOG = [];   // the last things the screen did (Help > Status shows them, for support)
function rlog(what) { LOG.push(new Date().toLocaleTimeString() + '  ' + what); if (LOG.length > 40) LOG.shift(); }
process.on('uncaughtException', (e) => rlog('error: ' + (e && e.stack || e).toString().slice(0, 300)));
const page = { reported: false, loadedAt: 0, busy: false, session: false };   // from the CRM page
let pageFailed = false, quitting = false;
let overlay = null, overlayOn = false, leaveTimer = null;
let episode = '', episodeDoneAt = 0, startFinished = false, connecting = 0, lastCallAt = 0, onShown = null, shownAt = 0;
// The screen is its own borderless window, owned by the CRM window and laid exactly over its content area: it stays
// on top of the CRM, moves and resizes with it, and hides when it's minimized. (A view inside the CRM window wasn't
// drawn on Windows.)
function placeOverlay() {
  if (!overlay || overlay.isDestroyed() || !win || win.isDestroyed()) return;
  const b = win.getContentBounds();
  overlay.setBounds({ x: b.x, y: b.y, width: b.width, height: b.height });
}
let fadeTimer = null;
function overlayShow() {
  if (!win || win.isDestroyed()) return;
  clearTimeout(leaveTimer); leaveTimer = null; clearInterval(fadeTimer); fadeTimer = null;
  if (!overlay || overlay.isDestroyed()) {
    overlay = new BrowserWindow({ parent: win, frame: false, show: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, hasShadow: false, backgroundColor: '#fafafa', title: 'FlexCashCapital CRM',
      icon: path.join(__dirname, 'assets', 'icon.png'),
      webPreferences: { preload: path.join(__dirname, 'ready-preload.js'), contextIsolation: true, sandbox: true, nodeIntegration: false, backgroundThrottling: false } });
    overlay.setMenu(null);
    overlay.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    overlay.webContents.on('will-navigate', (e) => e.preventDefault());
    overlay.webContents.once('did-finish-load', () => { rlog('screen loaded'); pushReady(); if (onShown) { onShown(); onShown = null; } });
    overlay.webContents.on('did-fail-load', (_e, code, d) => rlog('screen failed to load: ' + code + ' ' + d));
    overlay.webContents.on('preload-error', (_e, _p, err) => rlog('screen preload error: ' + (err && err.message)));
    overlay.webContents.on('render-process-gone', (_e, d) => rlog('screen crashed: ' + (d && d.reason)));
    overlay.webContents.on('console-message', (e, level, msg) => {
      const lv = e && e.level != null ? e.level : level, m = e && e.message != null ? e.message : msg;
      if (lv === 'error' || lv === 'warning' || lv >= 2) rlog('screen: ' + String(m).slice(0, 200));
    });
    overlay.on('closed', () => { overlay = null; overlayOn = false; });
    overlay.loadFile(path.join(__dirname, 'ready.html'));
  } else overlay.webContents.send('ready-reset');
  placeOverlay();
  try { overlay.setOpacity(1); } catch (_) { /* not on this system */ }
  if (!overlayOn) { overlayOn = true; shownAt = Date.now(); rlog('screen shown (' + (episode || '-') + ')'); }
  // it takes the focus only if you're in the CRM; working in another program (a video on the other screen), it appears
  // without taking it
  if (!win.isMinimized()) { if (win.isVisible() && win.isFocused()) overlay.show(); else overlay.showInactive(); }
  pushReady();
}
function overlayHide(why) {
  if (!overlay || overlay.isDestroyed() || !overlayOn || leaveTimer) return;
  rlog('screen hidden: ' + (why || ''));
  overlay.webContents.send('ready-leave');
  // the screen zooms away by itself first, then the window fades (the CRM shows through as it goes) and hides
  let o = 1;
  clearInterval(fadeTimer);
  setTimeout(() => {
    if (!leaveTimer) return;
    fadeTimer = setInterval(() => { o -= 0.1; try { if (overlay && !overlay.isDestroyed()) overlay.setOpacity(Math.max(0, o)); } catch (_) { /* hidden below */ } if (o <= 0) { clearInterval(fadeTimer); fadeTimer = null; } }, 30);
  }, 180);
  leaveTimer = setTimeout(() => {
    leaveTimer = null; clearInterval(fadeTimer); fadeTimer = null;
    const had = !!(overlay && !overlay.isDestroyed() && overlay.isFocused()) || !!(win && !win.isDestroyed() && win.isFocused());
    if (overlay && !overlay.isDestroyed()) overlay.hide();
    overlayOn = false;
    if (had && win && !win.isDestroyed()) { win.focus(); win.webContents.focus(); }   // back to the CRM only if you were there
  }, 540);
}
function startEpisode(kind, then) {
  episode = kind; episodeDoneAt = 0; connecting = 0;
  if (then) onShown = then;
  overlayShow();
}
function endEpisode(why) {
  if (episode === 'start') startFinished = true;
  rlog('finished ' + (episode || '-') + ': ' + (why || ''));
  episode = ''; episodeDoneAt = 0; connecting = 0;
  overlayHide(why);
}
function pushReady() {
  if (!overlay || !overlayOn) return;
  const v = ready.view(Date.now());
  overlay.webContents.send('ready-state', Object.assign({}, v, { mode: episode || 'start', name: ready.facts.name, phone: ready.facts.phone, version: app.getVersion() }));
}
// The CRM answering (its health check): every 3 seconds while the screen is up, every 5 otherwise
let serverChecking = false, serverCheckedAt = 0;
function checkServer(now) {
  if (serverChecking || now - serverCheckedAt < (overlayOn ? 3000 : 5000)) return;
  serverChecking = true; serverCheckedAt = now;
  net.fetch(CRM + 'api/health', { cache: 'no-store', signal: AbortSignal.timeout(6000) })
    .then((r) => r.ok).catch(() => false)
    .then((ok) => {
      serverChecking = false;
      ready.set({ server: ok });
      if (ok && pageFailed && win && !win.isDestroyed()) { pageFailed = false; win.loadURL(CRM); }   // the internet is back: open the CRM now
    });
}
let zoomCheckAt = 0, zoomEnsureAt = 0, wasSignedIn = null;
function readyTick() {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  let online = true;
  try { online = net.isOnline(); } catch (_) { /* assume online */ }
  ready.set({ online });
  if (!online) ready.set({ server: false });
  checkServer(now);
  if (zoom.ready && now - zoomCheckAt > (overlayOn ? 2500 : 6000)) { zoomCheckAt = now; zoom.checkRunning(); }
  const z = zoom.status();
  ready.set({ zoomInstalled: z.installed, zoomRunning: z.running, zoomSignedIn: z.signedIn, zoomStartedAt });
  // Zoom not running: started (every 15 seconds while it isn't, not while it updates itself)
  if (zoom.ready && z.installed && z.running === false && !z.updating && now - zoomEnsureAt > 15000) { zoomEnsureAt = now; zoom.ensureRunning(false); }
  // Zoom just finished signing in (after starting, or after being signed out): the CRM's phone line is started again
  if (z.signedIn === true && wasSignedIn !== true && (wasSignedIn === false || (zoomStartedAt && now - zoomStartedAt < 120000))) tellPage('ready');
  if (z.signedIn != null) wasSignedIn = z.signedIn;
  // an older CRM page that doesn't report: taken as signed in and connected once it has loaded
  if (!page.reported && page.loadedAt && now - page.loadedAt > 10000) ready.set({ page: 'app', line: 'ok' });
  const v = ready.view(now);
  const busy = page.busy || now - lastCallAt < 90000;
  if (episode) {
    if (connecting && (v.steps.find((x) => x.id === 'line').state === 'ok' || now - connecting > 180000)) connecting = 0;
    const away = v.aside || connecting;   // signing in to the CRM, or to Zoom's panel: the screen steps aside meanwhile
    if (away && overlayOn) overlayHide(v.aside ? 'sign-in' : 'connecting Zoom');
    else if (!away && !overlayOn && !v.done) overlayShow();
    // done: the green check shows for a moment (and the screen is up at least 2.5 seconds, so it's never a flash)
    if (v.done) {
      if (!episodeDoneAt) { episodeDoneAt = now; rlog('all ready'); if (!overlayOn && episode === 'recover') { endEpisode('ready'); return; } if (!overlayOn) overlayShow(); }
      else if (now - episodeDoneAt > 1900 && now - shownAt > 2500) endEpisode('ready');
    } else episodeDoneAt = 0;
  } else if (startFinished) {
    const why = ready.recover(v, now, busy);
    if (why) { rlog('something broke: ' + why); startEpisode('recover'); }
  }
  pushReady();
}
setInterval(readyTick, 1000);
ipcMain.on('ready-act', (_e, id) => {
  rlog('pressed ' + id);
  if (id === 'continue') { if (episode === 'recover') ready.snooze(Date.now()); endEpisode('continue anyway'); }
  else if (id === 'zoom-download') shell.openExternal('https://zoom.us/download').catch(() => {});
  else if (id === 'zoom-start') { zoomEnsureAt = Date.now(); zoom.ensureRunning(true); }
  else if (id === 'zoom-open') zoom.open();
  else if (id === 'line-connect') { connecting = Date.now(); overlayHide(); if (win) win.webContents.send('fx-cmd', 'connect'); }
  else if (id === 'line-retry') { if (win) win.webContents.send('fx-cmd', 'retry'); }
  else if (id === 'reload') { if (win) win.loadURL(CRM); }
});
// The CRM page says where it is: the sign-in screen or the app, who is signed in, whether this person makes calls,
// the phone line, and whether a call or a calling session is on
ipcMain.on('fx-status', (e, s) => {
  if (!win || e.sender !== win.webContents || !s || typeof s !== 'object') return;
  page.reported = true;
  page.busy = !!s.busy; page.session = !!s.session;
  ready.set({ page: s.page === 'app' || s.page === 'login' ? s.page : '', name: String(s.name || '').slice(0, 60), phone: s.phone !== false,
    line: ['ok', 'work', 'signin', 'fail'].includes(s.line) ? s.line : '' });
});
ipcMain.handle('fx-zoom-status', () => zoom.status());
ipcMain.on('fx-open-zoom', () => zoom.open());
ipcMain.on('fx-version', (e) => { e.returnValue = app.getVersion(); });
ipcMain.handle('fx-update-state', () => ({ ready: updateReady, version: updateVersion, current: app.getVersion() }));   // a downloaded update waiting
ipcMain.on('fx-restart-update', (e) => { if (e.sender === (win && win.webContents)) restartToUpdate(); });   // the CRM's "Restart and update" button   // the CRM page puts it in its reports (which version each agent runs)

// A call is starting or ringing: Zoom's big window that pops up next is a call popup. And if Zoom was closed (quit
// from its tray icon, or never opened today), it's started now: the CRM sees no ringing, restarts its Zoom panel and
// places the call again by itself once Zoom is up, so the click still ends in a call.
let zoomCheckedAt = 0;
let zoomStartedAt = 0;   // when Zoom was last seen starting (by the app, or by hand)
function tellPage(what) {
  if (what === 'started') zoomStartedAt = Date.now();
  if (win && !win.isDestroyed()) win.webContents.send('fx-zoom', what, what === 'started' ? zoomStartedAt : 0);
}
// The computer woke up or was unlocked: Zoom's panel in the CRM is started again (it loses its connection in sleep)
app.whenReady().then(() => { try { powerMonitor.on('resume', () => setTimeout(() => tellPage('resumed'), 8000)); powerMonitor.on('unlock-screen', () => tellPage('resumed')); } catch (_) { /* older Windows */ } });
ipcMain.on('fx-call', (_e, type) => {
  zoom.callActivity(type);
  if (type !== 'crm-idle') lastCallAt = Date.now();
  if (type === 'zp-make-call' && Date.now() - zoomCheckedAt > 5000) { zoomCheckedAt = Date.now(); zoom.ensureRunning(false); }
});
ipcMain.on('fx-win', (e, what) => {   // the red, yellow and green buttons (on the CRM, or on the Getting ready screen)
  let w = BrowserWindow.fromWebContents(e.sender) || win;
  if (w && w.getParentWindow && w.getParentWindow()) w = w.getParentWindow();
  if (!w) return;
  if (what === 'close') w.close();
  else if (what === 'min') w.minimize();
  else if (what === 'max') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
});
// something new while the app is behind: its taskbar icon flashes, but not over a full-screen video or game (Windows
// would show the taskbar on top of it)
ipcMain.on('fx-attention', () => { if (win && !win.isDestroyed() && !win.isFocused() && !zoom.fullscreenInFront()) win.flashFrame(true); });
ipcMain.on('fx-focus', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });   // a notification was clicked
ipcMain.on('fx-menu', (e) => { const m = Menu.getApplicationMenu(); if (m) m.popup({ window: BrowserWindow.fromWebContents(e.sender) || win || undefined }); });

// ------------------------------------------------------------------ menu (press Alt to see it)
let updateReady = false, updateVersion = '';
function buildMenu() {
  const isWin = process.platform === 'win32';
  const startsWithComputer = app.getLoginItemSettings().openAtLogin;
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: 'CRM', submenu: [
      { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => win && win.webContents.reload() },
      { label: 'Go to the start page', click: () => win && win.loadURL(CRM) },
      { type: 'separator' },
      { role: 'zoomIn', accelerator: 'CmdOrCtrl+=' }, { role: 'zoomOut' }, { role: 'resetZoom' },
      { type: 'separator' },
      { label: isWin ? 'Start with Windows' : 'Start when the computer starts', type: 'checkbox', checked: startsWithComputer,
        click: (it) => { app.setLoginItemSettings({ openAtLogin: it.checked }); settings.autoStartSet = true; save(); } },
      { type: 'separator' },
      { role: 'quit' },
    ] },
    { label: 'Zoom', submenu: [
      { label: 'Open Zoom', accelerator: 'CmdOrCtrl+Shift+Z', enabled: zoom.ready, click: () => zoom.open() },
      { label: 'Start Zoom if it is closed', enabled: zoom.ready, click: () => zoom.ensureRunning(false) },
      { label: 'Check everything again', click: () => { if (!episode) startEpisode('recover'); } },
      { label: 'Status', click: () => {
        const v = ready.view(Date.now());
        dialog.showMessageBox(win, { title: 'Status', message: 'What the app sees',
          detail: v.steps.map((x) => x.label + ': ' + x.state + (x.detail ? ' (' + x.detail + ')' : '')).join('\n') + '\n\n' + zoom.describe() +
            '\n\nScreen: ' + (episode || 'not up') + '\n' + LOG.slice(-30).join('\n') });
      } },
    ] },
    { label: 'Help', submenu: [
      { label: 'Version ' + app.getVersion(), enabled: false },
      { label: updateReady ? 'Restart to update' : 'Check for updates', click: () => updateReady ? restartToUpdate() : checkUpdates(true) },
      { type: 'separator' },
      { role: 'toggleDevTools', accelerator: 'CmdOrCtrl+Shift+I' },
    ] },
  ]));
}

// ------------------------------------------------------------------ updates: downloaded quietly, used the next time the app opens
let updater = null;
function checkUpdates(byHand) {
  if (!updater) {
    if (byHand) dialog.showMessageBox({ message: 'Updates work in the installed app only.' });
    return;
  }
  updater.checkForUpdates().then((r) => {
    if (byHand && (!r || !r.updateInfo || r.updateInfo.version === app.getVersion())) dialog.showMessageBox({ message: 'You have the latest version (' + app.getVersion() + ').' });
  }).catch((e) => { if (byHand) dialog.showMessageBox({ type: 'warning', message: "Couldn't check for updates.", detail: String(e && e.message || e).slice(0, 200) }); });
}
function restartToUpdate() { if (updater) { quitting = true; updater.quitAndInstall(true, true); } }
function setupUpdates() {
  if (!app.isPackaged) return;
  try { updater = require('electron-updater').autoUpdater; } catch (e) { console.error('updater', e); return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('update-downloaded', (info) => {
    updateReady = true; updateVersion = (info && info.version) || '';
    buildMenu();
    try { if (win && !win.isDestroyed()) win.webContents.send('fx-update', { version: updateVersion }); } catch (_) { /* the page asks when it loads */ }   // the CRM shows "Restart and update"
  });
  updater.on('error', (e) => console.error('update', e && e.message));
  checkUpdates(false);
  setInterval(() => checkUpdates(false), 4 * 3600 * 1000);
  // A downloaded update installs by itself (the app closes and opens again) outside calling hours, when nobody has
  // been on a call for 30 minutes: agents never stay on an old version because they never closed the app.
  setInterval(() => {
    if (!updateReady || quitting) return;
    const ny = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
    const h = ny.getHours() + ny.getMinutes() / 60, weekend = ny.getDay() === 0 || ny.getDay() === 6;
    const calling = !weekend && h >= 8.5 && h < 17.5;
    if (calling || Date.now() - (lastCallAt || 0) < 30 * 60e3 || (page && page.session)) return;   // never in the middle of a dialer session
    rlog('installing the downloaded update by itself (outside calling hours, no calls for 30 minutes)');
    quitting = true;
    try { updater.quitAndInstall(true, true); } catch (e) { quitting = false; console.error('update install', e && e.message); }
  }, 5 * 60e3);
}

// ------------------------------------------------------------------ start
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });
  app.whenReady().then(() => {
    if (!settings.autoStartSet && app.isPackaged) {   // first run: start with the computer, so Zoom is ready before the first call
      app.setLoginItemSettings({ openAtLogin: true });
      settings.autoStartSet = true; save();
    }
    permissions(); fileNames();
    createWindow();
    buildMenu();
    zoom.start();
    setupUpdates();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => { try { zoom.restoreAll(); } catch (_) { /* closing anyway */ } });   // Zoom's windows back as they were
}
