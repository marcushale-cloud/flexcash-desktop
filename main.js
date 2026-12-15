// FlexCashCapital CRM app for Windows.
// It opens the live CRM (nothing is copied: every CRM update reaches the app at once), does the Chrome extension's job
// inside Zoom's panel (preload.js), starts Zoom if it isn't running, and keeps Zoom's big window out of the way during
// calls. The CRM website is not changed by any of this and keeps working in Chrome as before.
'use strict';
const { app, BrowserWindow, Menu, shell, session, ipcMain, dialog, clipboard, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const { spawn, execFile } = require('child_process');

const CRM = 'https://app.flexcashcapital.com/';
const CRM_HOST = 'app.flexcashcapital.com';
const zoomHost = (h) => /(^|\.)zoom\.(us|com)$/i.test(h);
function inApp(u) {   // pages that open inside the app: the CRM, and Zoom's own (its panel and its sign-in)
  try { const x = new URL(u); return x.protocol === 'https:' && (x.host === CRM_HOST || zoomHost(x.hostname)); } catch (_) { return false; }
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
  win.once('ready-to-show', () => { win.show(); if (settings.maximized !== false) win.maximize(); });
  win.on('focus', () => { focusedAt = Date.now(); win.flashFrame(false); });
  win.on('blur', () => { focusedAt = Date.now(); });
  win.on('close', () => {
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
  win.webContents.on('did-fail-load', (_e, code, _d, url, isMain) => {
    if (isMain && code !== -3) setTimeout(() => { if (win && !win.isDestroyed()) win.loadURL(url || CRM); }, 10000);
  });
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
      return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, icon: path.join(__dirname, 'assets', 'icon.png'), webPreferences: windowPrefs() } };
    }
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('will-frame-navigate', (details) => {
    const u = details.url || '';
    if (/^(about|data|blob|javascript):/i.test(u)) return;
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
  const off = { ready: false, callActivity() {}, open() {}, start() {}, ensureRunning() {}, restoreAll() {} };
  if (process.platform !== 'win32') return off;
  let k;
  try { k = require('koffi'); } catch (err) { console.error('koffi', err); return off; }
  let api;
  try {
    const u = k.load('user32.dll'), kn = k.load('kernel32.dll');
    k.struct('RECT', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
    api = {
      FindWindowExW: u.func('intptr_t __stdcall FindWindowExW(intptr_t parent, intptr_t after, str16 cls, str16 title)'),
      IsWindowVisible: u.func('int __stdcall IsWindowVisible(intptr_t h)'),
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
    return out;
  }

  // Two ways to keep a window out of sight, chosen by how Zoom draws it:
  //  - "clear": made see-through and click-through (no flash at all). Only for windows Zoom does not draw as layered
  //    itself: on those, changing the see-through setting breaks Zoom's drawing and leaves a blank box.
  //  - "away": moved far off the screen while hidden, and put back where it was when it is shown on purpose.
  const ghosted = new Map();    // window -> { mode, ex, rect }: how to put it back exactly
  const policy = require('./zoompolicy').createPolicy();   // when to keep it out of sight (see zoompolicy.js)
  let refocusedAt = 0, hadZoom = false;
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
    if (g.mode === 'clear') api.SetWindowLongPtrW(h, GWL_EXSTYLE, g.ex);   // dropping "layered" again restores normal drawing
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
  function restoreAll() { for (const h of Array.from(ghosted.keys())) { try { unghost(h); } catch (_) { /* gone */ } } }
  function repair() {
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
  function refocus() {
    const now = Date.now();
    if (!win || win.isDestroyed() || now - refocusedAt < 400) return;
    if (!win.isFocused() && now - focusedAt > 3000) return;   // you were in another program: leave your focus where it is
    refocusedAt = now;
    setTimeout(() => {
      if (!win || win.isDestroyed()) return;
      try { api.SetForegroundWindow(Number(win.getNativeWindowHandle().readBigUInt64LE(0))); } catch (_) { /* below */ }
      win.focus();
    }, 60);
  }
  function tick() {
    let list, fg = 0;
    try { list = zoomWindows(); } catch (_) { return; }
    const now = Date.now();
    try { fg = api.GetForegroundWindow(); policy.foreground(exeOf(fg)); } catch (_) { /* next time */ }
    for (const h of Array.from(ghosted.keys())) if (list.indexOf(h) === -1) ghosted.delete(h);   // closed for good
    const wins = list.map((h) => ({ h, shown: !!api.IsWindowVisible(h) && !api.IsIconic(h), fg: h === fg }));
    // Zoom has just started (its windows appeared): the CRM's Zoom panel is started again once Zoom is up
    if (list.length && !hadZoom && now - appStartedAt > 3000 && now - zoomStartedAt > 30000) { policy.started(now); tellPage('started'); }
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
  function ensureRunning(show) {
    execFile('tasklist', ['/FI', 'IMAGENAME eq Zoom.exe', '/NH'], { windowsHide: true }, (err, out) => {
      if (!err && /zoom\.exe/i.test(out || '')) return;
      const exe = EXE_PATHS.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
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
      tellPage('started');   // the CRM starts its Zoom panel again once Zoom is up (the panel only finds Zoom when it starts)
    });
  }
  return {
    ready: true,
    callActivity(type) { policy.call(type, Date.now()); },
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
    open() {   // the app's "Open Zoom": shows Zoom's window as normal (to sign in, check settings...)
      policy.open(Date.now());
      const list = zoomWindows();
      if (!list.length) return ensureRunning(true);
      for (const h of list) { unghost(h); api.ShowWindow(h, 9); api.SetForegroundWindow(h); }
    },
  };
})();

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
  if (type === 'zp-make-call' && Date.now() - zoomCheckedAt > 5000) { zoomCheckedAt = Date.now(); zoom.ensureRunning(false); }
});
ipcMain.on('fx-win', (e, what) => {   // the red, yellow and green buttons
  const w = BrowserWindow.fromWebContents(e.sender);
  if (!w) return;
  if (what === 'close') w.close();
  else if (what === 'min') w.minimize();
  else if (what === 'max') { if (w.isMaximized()) w.unmaximize(); else w.maximize(); }
});
ipcMain.on('fx-attention', () => { if (win && !win.isDestroyed() && !win.isFocused()) win.flashFrame(true); });
ipcMain.on('fx-focus', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); } });   // a notification was clicked
ipcMain.on('fx-menu', (e) => { const m = Menu.getApplicationMenu(); if (m) m.popup({ window: BrowserWindow.fromWebContents(e.sender) || undefined }); });

// ------------------------------------------------------------------ menu (press Alt to see it)
let updateReady = false;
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
function restartToUpdate() { if (updater) updater.quitAndInstall(true, true); }
function setupUpdates() {
  if (!app.isPackaged) return;
  try { updater = require('electron-updater').autoUpdater; } catch (e) { console.error('updater', e); return; }
  updater.autoDownload = true;
  updater.autoInstallOnAppQuit = true;
  updater.on('update-downloaded', () => { updateReady = true; buildMenu(); });
  updater.on('error', (e) => console.error('update', e && e.message));
  checkUpdates(false);
  setInterval(() => checkUpdates(false), 4 * 3600 * 1000);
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
    permissions();
    createWindow();
    buildMenu();
    zoom.start();
    setupUpdates();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { try { zoom.restoreAll(); } catch (_) { /* closing anyway */ } });   // Zoom's windows back as they were
}
