'use strict';

/**
 * SPDX-License-Identifier: GPL-3.0-or-later
 * Copyright (C) 2026 WorkBuddy AI
 * Licensed under the GNU GPL v3 or later; see LICENSE.
 *
 * MV3 service worker.
 * Owns the WebSocket to the local Bridge and relays messages between the
 * Bridge and the content script in the active AI tab.
 */

const DEFAULT_URL = 'ws://127.0.0.1:8765';
// The ports the desktop app's bridge may take when 8765 is in use or reserved
// by Windows. Unless a custom address is set in the options, the extension
// tries them in turn and remembers the one that answers.
const BRIDGE_PORTS = [8765, 8766, 8767, 8768, 8769, 18765, 28765];
const BRIDGE_READY_TIMEOUT_MS = 2500;
let portIndex = 0;

let ws = null;
let connected = false;
let allowAnyCommand = false;
let desktops = 0; // desktop apps connected to the bridge
let tokenRejected = false; // the bridge refused the saved token
let reconnectTimer = null;
let outbox = [];
const pendingTabs = new Map(); // reqId -> tabId
const connectionWaiters = new Set();
const folderRequests = new Map();
// AI tabs (Gemini, ChatGPT) and their state, reported by the content script and shared
// with the desktop app through the bridge.
const tabStates = new Map(); // tabId -> state
let tabsTimer = null;
// Where the desktop app's New chat opens each AI site.
const NEW_CHAT_URLS = { gemini: 'https://gemini.google.com/app', chatgpt: 'https://chatgpt.com/', claude: 'https://claude.ai/new', deepseek: 'https://chat.deepseek.com/' };
const SITE_NAMES = { gemini: 'Gemini', chatgpt: 'ChatGPT', claude: 'Claude', deepseek: 'DeepSeek' };
const AI_TAB_URLS = ['https://gemini.google.com/*', 'https://chatgpt.com/*', 'https://chat.openai.com/*', 'https://claude.ai/*', 'https://chat.deepseek.com/*'];

// The WebLLM browser: a separate profile the desktop app starts with
// background throttling turned off, so chats keep working out of view. The
// app opens its setup page with a mark after the #; the extension there keeps
// the mark and says it in its hello, and the app opens new chats in it.
const MARK_PAGE = /^http:\/\/(?:127\.0\.0\.1|localhost):\d+\/webllm-browser#([A-Za-z0-9_-]{8,64})$/;
let browserMark = '';
function noteMarkPage(url) {
  const match = MARK_PAGE.exec(url || '');
  if (!match || match[1] === browserMark) return;
  browserMark = match[1];
  chrome.storage.local.set({ webllmBrowserMark: browserMark }, () => {
    // Say hello again with the mark.
    if (ws) { try { ws.close(); } catch (_) { /* already closed */ } }
  });
}
function findMarkPage() {
  try { chrome.tabs.query({}, (tabs) => { for (const tab of tabs || []) noteMarkPage(tab.url); }); } catch (_) { /* no tabs permission */ }
}
// In the WebLLM browser each new chat gets a window of its own, which the app
// moves off the screen. These are the windows it has moved.
const HOLD_PREFIX = 'WebLLM-hold-';
const hiddenWindows = new Set();
const holdTabs = new Set();
// The app moves a hidden chat window thousands of pixels left of every screen.
const OFF_SCREEN_LEFT = -4000;

function browserName() {
  const ua = (typeof navigator !== 'undefined' && navigator.userAgent) || '';
  const brands = ((typeof navigator !== 'undefined' && navigator.userAgentData && navigator.userAgentData.brands) || [])
    .map((b) => b.brand).join(' ');
  // The browser inside the WebLLM desktop app.
  if (/\bElectron\//.test(ua)) return 'WebLLM';
  if (/Opera GX/i.test(brands)) return 'Opera GX';
  if (/Opera/i.test(brands) || /OPR\//.test(ua)) return 'Opera';
  if (/Edge/i.test(brands) || /Edg\//.test(ua)) return 'Edge';
  if (/Brave/i.test(brands)) return 'Brave';
  return 'Chrome';
}

// Hidden tabs have their timers throttled (down to once a minute), which
// stalls Agentic mode and Auto-send while Gemini is behind another window.
// A tab that is hidden and has work asks for ticks; this worker's timers are
// not throttled, and a message wakes the tab's content script at once.
const TICK_MS = 250;
const tickTabs = new Set();
let tickTimer = null;

function setTicking(tabId, on) {
  if (on) tickTabs.add(tabId);
  else tickTabs.delete(tabId);
  // Keep the browser's memory saver from discarding a tab mid-task.
  try { chrome.tabs.update(tabId, { autoDiscardable: !on }, () => void chrome.runtime.lastError); } catch (_) {}
  if (tickTabs.size && !tickTimer) {
    tickTimer = setInterval(() => {
      for (const id of tickTabs) {
        try { chrome.tabs.sendMessage(id, { type: 'awt:tick' }).catch(() => tickTabs.delete(id)); } catch (_) { tickTabs.delete(id); }
      }
      if (!tickTabs.size) { clearInterval(tickTimer); tickTimer = null; }
    }, TICK_MS);
  } else if (!tickTabs.size && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function sendTabs() {
  clearTimeout(tabsTimer);
  tabsTimer = setTimeout(() => {
    tabsTimer = null;
    send({ type: 'tabs.state', tabs: [...tabStates.values()] }, false);
  }, 100);
}

function getConfig() {
  return new Promise((resolve) => {
    chrome.storage.local.get(['bridgeUrl', 'bridgeToken', 'bridgePort', 'webllmBrowserMark'], (r) => {
      if (r.webllmBrowserMark && !browserMark) browserMark = String(r.webllmBrowserMark);
      const custom = Boolean(r.bridgeUrl && r.bridgeUrl !== DEFAULT_URL);
      const ports = [...new Set([Number(r.bridgePort) || 0, ...BRIDGE_PORTS].filter(Boolean))];
      const url = custom ? r.bridgeUrl : 'ws://127.0.0.1:' + ports[portIndex % ports.length];
      resolve({ url, token: r.bridgeToken || '', custom, ports });
    });
  });
}

// With no token, or one the bridge rejected, the socket asks to pair instead:
// while the desktop app is setting up this browser, the bridge hands over the
// token and the extension saves it.
async function ensureConnection() {
  const cfg = await getConfig();
  if (!cfg.token) broadcastStatus('no-token');
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
    return Boolean(cfg.token);
  }
  connect(cfg);
  return Boolean(cfg.token);
}

function connect(cfg) {
  let socket;
  try {
    socket = new WebSocket(cfg.url);
  } catch (_) {
    scheduleReconnect();
    return;
  }
  ws = socket;
  socket.bridgePort = cfg.custom ? 0 : Number((/:(\d+)\/?$/.exec(cfg.url) || [])[1]) || 0;
  let opened = false;

  socket.onopen = () => {
    opened = true;
    try {
      if (cfg.token && !tokenRejected) {
        socket.send(JSON.stringify({ type: 'hello', token: cfg.token, client: 'extension', browser: browserName(), ...(browserMark ? { mark: browserMark } : {}) }));
      } else {
        socket.send(JSON.stringify({ type: 'pair', client: 'extension', browser: browserName() }));
      }
    } catch (_) {}
  };

  socket.onmessage = (ev) => {
    if (ws !== socket) return;
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (_) {
      return;
    }
    handleBridgeMessage(msg);
  };

  socket.onclose = () => {
    if (ws !== socket) return;
    connected = false;
    allowAnyCommand = false;
    desktops = 0;
    settleConnectionWaiters();
    for (const finish of folderRequests.values()) {
      finish({ ok: false, message: 'The local bridge disconnected.' });
    }
    broadcastStatus('closed');
    keepAwake();
    // Nothing there, or a bridge that would not pair: try the next port
    // soon; after a full round, wait as usual.
    if (!cfg.custom && (!opened || socket.denied)) {
      portIndex++;
      if (portIndex % cfg.ports.length !== 0) { scheduleReconnect(250); return; }
    }
    scheduleReconnect();
  };

  socket.onerror = () => {
    try { socket.close(); } catch (_) {}
  };
}

function settleConnectionWaiters() {
  for (const finish of connectionWaiters) finish();
}

function respondWhenBridgeReady(sendResponse) {
  if (connected) {
    sendResponse({ connected: true, allowAnyCommand, desktops });
    return false;
  }

  // A new MV3 worker can have a cold socket even while the tab's status dot is green.
  // Wait for authentication here. The tab decides whether to dispatch a command afterward.
  function finish() {
    if (!connectionWaiters.delete(finish)) return;
    clearTimeout(timer);
    sendResponse({ connected, allowAnyCommand, desktops });
  }
  const timer = setTimeout(finish, BRIDGE_READY_TIMEOUT_MS);
  connectionWaiters.add(finish);
  ensureConnection().then((started) => {
    if (!started) finish();
  }, finish);
  return true;
}

// While this worker is awake it retries every second, so the bridge is found
// right after the desktop app starts it.
function scheduleReconnect(delay = 1000) {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    ensureConnection();
  }, delay);
}

function flushOutbox() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  const items = outbox;
  outbox = [];
  for (const item of items) {
    try { ws.send(JSON.stringify(item)); } catch (_) {}
  }
}

function handleBridgeMessage(msg) {
  if (!msg || !msg.type) return;

  if (msg.type === 'folder.result' ||
      (msg.type === 'error' && typeof msg.reqId === 'string' && msg.reqId.startsWith('folder-'))) {
    const finish = folderRequests.get(msg.reqId);
    if (finish) finish(msg);
    return;
  }
  if (msg.type === 'desktops') {
    desktops = Number(msg.count) || 0;
    broadcastStatus('desktops');
    return;
  }
  if (msg.type === 'pair.ok' && typeof msg.token === 'string' && msg.token) {
    // Paired: keep the token and sign in on this same socket.
    tokenRejected = false;
    chrome.storage.local.set({ bridgeToken: msg.token }, () => {
      send({ type: 'hello', token: msg.token, client: 'extension', browser: browserName(), ...(browserMark ? { mark: browserMark } : {}) }, false);
    });
    return;
  }
  if (msg.type === 'pair.denied') { if (ws) ws.denied = true; return; } // the socket closes; it tries again later
  if (msg.type === 'hello.ok') {
    connected = true;
    tokenRejected = false;
    // Remember the port that answered, so the next connection starts there.
    if (ws && ws.bridgePort) {
      portIndex = 0;
      chrome.storage.local.set({ bridgePort: ws.bridgePort });
    }
    allowAnyCommand = msg.allowAnyCommand === true;
    desktops = Number(msg.desktops) || 0;
    flushOutbox();
    settleConnectionWaiters();
    broadcastStatus('connected');
    if (tabStates.size) sendTabs();
    return;
  }
  if (msg.type === 'extension.reload') {
    // Picks up a new version of the extension's files; onInstalled then
    // refreshes the AI tabs so they run the new content scripts.
    chrome.runtime.reload();
    return;
  }
  if (msg.type === 'tab.request' || msg.type === 'browser.request') {
    handleDesktopRequest(msg);
    return;
  }
  if (msg.type === 'auth.error') {
    connected = false;
    tokenRejected = true;
    allowAnyCommand = false;
    settleConnectionWaiters();
    broadcastStatus('auth');
    return;
  }

  // A background app that stopped goes to the tab that started it.
  const tabId = msg.reqId != null ? pendingTabs.get(msg.reqId)
    : msg.type === 'background.done' && Number.isInteger(msg.tabId) ? msg.tabId : undefined;
  if (msg.reqId != null && (msg.type === 'result' || msg.type === 'error')) {
    pendingTabs.delete(msg.reqId);
  }

  const payload = { type: 'awt:' + msg.type, payload: msg };
  if (tabId != null) {
    try { chrome.tabs.sendMessage(tabId, payload).catch(() => {}); } catch (_) {}
  } else {
    broadcastToTabs(payload);
  }
}

function broadcastToTabs(payload) {
  chrome.tabs.query({}, (tabs) => {
    for (const t of tabs) {
      if (t.id == null) continue;
      try { chrome.tabs.sendMessage(t.id, payload).catch(() => {}); } catch (_) {}
    }
  });
}

function broadcastStatus(reason) {
  broadcastToTabs({ type: 'awt:status', payload: { connected, allowAnyCommand, desktops, reason } });
}

function send(msg, queue = true) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch (_) {}
  }
  if (queue) {
    outbox.push(msg);
    ensureConnection();
  }
  return false;
}

// A request from the desktop app, relayed by the bridge. Tab focus and new
// tabs are handled here; everything else goes to the tab's content script.
function handleDesktopRequest(msg) {
  const reply = (result) => send({ type: 'relay.reply', relayId: msg.relayId, ...(result || { ok: false }) }, false);
  const fail = (message) => reply({ ok: false, message });
  try {
    if (msg.type === 'browser.request') {
      const payload = msg.payload || {};
      const wanted = payload.site;
      const site = NEW_CHAT_URLS[wanted] ? wanted : 'gemini';
      // A hidden chat: a minimized window of its own holding a page whose
      // title the app looks for to move the window off the screen. The app
      // then asks for the chat ("load").
      if (msg.action === 'newTab' && payload.hidden && chrome.windows && chrome.windows.create) {
        openHoldWindow(site, reply, fail);
        return;
      }
      if (msg.action === 'load') {
        loadInHoldWindow(Number(payload.tabId), site, reply, fail);
        return;
      }
      if (msg.action !== 'newTab') return fail('Unknown browser request.');
      chrome.tabs.create({ url: NEW_CHAT_URLS[site], active: true }, (tab) => {
        if (chrome.runtime.lastError || !tab) return fail('Could not open a ' + SITE_NAMES[site] + ' tab.');
        reply({ ok: true, tabId: tab.id });
      });
      return;
    }
    const tabId = msg.tabId;
    if (!tabStates.has(tabId)) return fail('That chat’s tab is no longer open.');
    if (msg.action === 'focus') {
      chrome.tabs.update(tabId, { active: true }, (tab) => {
        if (chrome.runtime.lastError || !tab) return fail('Could not switch to the tab.');
        const show = (onScreen) => {
          // A chat window moved off the screen comes back onto it first.
          const bounds = onScreen ? {} : { left: 80, top: 60, width: 1200, height: 860 };
          chrome.windows.update(tab.windowId, { ...bounds, state: 'normal', focused: true }, () => {
            void chrome.runtime.lastError;
            hiddenWindows.delete(tab.windowId);
            reply({ ok: true });
          });
        };
        if (!browserMark || !chrome.windows.get) return chrome.windows.update(tab.windowId, { focused: true }, () => reply({ ok: true }));
        chrome.windows.get(tab.windowId, (win) => {
          void chrome.runtime.lastError;
          show(!(hiddenWindows.has(tab.windowId) || (win && win.left <= OFF_SCREEN_LEFT)));
        });
      });
      return;
    }
    if (msg.action === 'close') {
      chrome.tabs.remove(tabId, () => reply(chrome.runtime.lastError ? { ok: false, message: 'Could not close the tab.' } : { ok: true }));
      return;
    }
    chrome.tabs.sendMessage(tabId, { type: 'awt:tab.request', action: msg.action, payload: msg.payload || {} }, (resp) => {
      if (chrome.runtime.lastError) return fail('The browser tab did not answer. Refresh it and try again.');
      reply(resp);
    });
  } catch (error) {
    fail(error.message);
  }
}

// A hidden chat's window: minimized, holding the extension's hold page, whose
// title the app looks for to move the window off the screen. Opera GX opens
// every new window with its start page in front and the page asked for in a
// second tab a moment later, so the extension waits for the hold page's tab
// and puts it in front. (Opera does not let an extension change or close its
// start page tab, so that stays behind it.) If it never comes, it opens one.
function holdBase() { return chrome.runtime.getURL('hold.html'); }
function isHoldTab(tab) { return Boolean(tab) && String(tab.url || tab.pendingUrl || '').indexOf(holdBase()) === 0; }
function lastErrorText() {
  const e = chrome.runtime.lastError;
  return e && e.message ? ' (' + e.message + ')' : '';
}
const KEEP_IN_FRONT_MS = 20000;
const keepInFront = new Map(); // windowId -> { tabId, until }
function guardFront(info) {
  const guard = info && keepInFront.get(info.windowId);
  if (!guard) return;
  if (Date.now() > guard.until) { keepInFront.delete(info.windowId); return; }
  if (info.tabId !== guard.tabId) chrome.tabs.update(guard.tabId, { active: true }, () => void chrome.runtime.lastError);
}
function openHoldWindow(site, reply, fail) {
  const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  const url = holdBase() + '#' + nonce;
  const done = (windowId, tabId) => {
    hiddenWindows.add(windowId);
    holdTabs.add(tabId);
    reply({ ok: true, tabId, windowId, marker: HOLD_PREFIX + nonce });
  };
  const ours = (tab) => Boolean(tab) && (tab.url || tab.pendingUrl) === url;
  // The hold page in front, so the window has its title. Opera brings its
  // start page forward again a few seconds later; for a while the hold tab
  // (later the chat) is put back in front whenever that happens.
  const settle = (windowId, hold) => {
    keepInFront.set(windowId, { tabId: hold.id, until: Date.now() + KEEP_IN_FRONT_MS });
    const bringForward = () => chrome.tabs.update(hold.id, { active: true }, () => void chrome.runtime.lastError);
    bringForward();
    setTimeout(bringForward, 400);
    setTimeout(bringForward, 1200);
    done(windowId, hold.id);
  };
  chrome.windows.create({ url, focused: false, state: 'minimized' }, (win) => {
    if (chrome.runtime.lastError || !win) return fail('Could not open a window for the ' + SITE_NAMES[site] + ' chat' + lastErrorText() + '.');
    const first = win.tabs && win.tabs[0];
    if (ours(first) && win.tabs.length === 1) return done(win.id, first.id);
    let tries = 0;
    (function look() {
      chrome.tabs.query({ windowId: win.id }, (tabs) => {
        const list = tabs || [];
        const hold = list.find(ours);
        if (hold) return settle(win.id, hold);
        if (++tries < 25) return setTimeout(look, 150);
        chrome.tabs.create({ windowId: win.id, url, active: true }, (tab) => {
          if (chrome.runtime.lastError || !tab) return fail('Could not open a window for the ' + SITE_NAMES[site] + ' chat' + lastErrorText() + '.');
          settle(win.id, tab);
        });
      });
    })();
  });
}
// The chat goes into the hold window's tab. Should the browser refuse to
// navigate it, the hold page asks where to go and goes there itself.
const holdNext = new Map(); // tabId -> chat address
function loadInHoldWindow(tabId, site, reply, fail) {
  const url = NEW_CHAT_URLS[site];
  chrome.tabs.get(tabId, (tab) => {
    if (chrome.runtime.lastError || !tab || !(holdTabs.has(tabId) || isHoldTab(tab)) || (tab.url && !isHoldTab(tab))) {
      return fail('That window is not one WebLLM opened.');
    }
    holdTabs.delete(tabId);
    holdNext.set(tabId, url);
    chrome.tabs.update(tabId, { url }, (updated) => {
      if (!chrome.runtime.lastError && updated) { holdNext.delete(tabId); return reply({ ok: true, tabId }); }
      const why = lastErrorText();
      let tries = 0;
      (function check() {
        chrome.tabs.get(tabId, (now) => {
          void chrome.runtime.lastError;
          if (now && !isHoldTab(now)) { holdNext.delete(tabId); return reply({ ok: true, tabId }); }
          if (++tries > 20) { holdNext.delete(tabId); return fail('Could not open ' + SITE_NAMES[site] + ' in its window' + why + '.'); }
          setTimeout(check, 300);
        });
      })();
    });
  });
}

function handleFolderRequest(message, sender, reply) {
  const optionsPage = sender.url === chrome.runtime.getURL('options.html');
  const aiTab = sender.frameId === 0 && /^https:\/\/(gemini\.google\.com|chatgpt\.com|chat\.openai\.com|claude\.ai|chat\.deepseek\.com)\//.test(sender.url || '');
  const type = message.type.slice('awt:'.length);
  let fields;
  if (type === 'folder.status' && (optionsPage || aiTab)) {
    fields = { details: optionsPage };
  } else if (type === 'folder.configure' && optionsPage) {
    fields = { directory: message.directory };
  } else if (type === 'folder.write' && aiTab) {
    fields = { scope: message.scope, request: message.request };
  } else {
    return false;
  }

  const unavailable = { ok: false, message: 'The local bridge is unavailable.' };
  function request(status) {
    if (!status.connected) {
      reply(unavailable);
      return;
    }
    const reqId = 'folder-' + crypto.randomUUID();
    function finish(message) {
      if (!folderRequests.delete(reqId)) return;
      clearTimeout(timer);
      reply(message);
    }
    const timer = setTimeout(() => finish({
      ok: false, message: 'The local bridge did not acknowledge the folder request.'
    }), 7000);
    folderRequests.set(reqId, finish);
    if (!send({ type, reqId, ...fields }, false)) finish(unavailable);
  }

  if (type === 'folder.write') request({ connected });
  else respondWhenBridgeReady(request);
  return true;
}

function forgetTab(tabId) {
  holdTabs.delete(tabId);
  if (tickTabs.has(tabId)) setTicking(tabId, false);
  if (tabStates.delete(tabId)) sendTabs();
}
chrome.tabs.onRemoved.addListener(forgetTab);

// The browser inside the WebLLM app never reports closed tabs (Electron has no
// tabs.onRemoved event), so there the worker looks for them every few seconds.
const CLOSED_TAB_CHECK_MS = 3000;
function dropClosedTabs() {
  for (const tabId of [...tabStates.keys()]) {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) forgetTab(tabId);
    });
  }
}
if (browserName() === 'WebLLM') setInterval(dropClosedTabs, CLOSED_TAB_CHECK_MS);

chrome.runtime.onInstalled.addListener((details) => {
  ensureConnection();
  findMarkPage();
  // After an install or reload, open AI tabs still run the old content
  // scripts (or none). Refresh them so LLM2Shell works there right away.
  if (details && (details.reason === 'update' || details.reason === 'install')) {
    try {
      chrome.tabs.query({ url: AI_TAB_URLS }, (tabs) => {
        for (const tab of tabs || []) chrome.tabs.reload(tab.id, () => void chrome.runtime.lastError);
      });
    } catch (_) { /* no tabs permission */ }
  }
});
chrome.runtime.onStartup.addListener(() => { ensureConnection(); findMarkPage(); });
findMarkPage();
try {
  if (chrome.windows && chrome.windows.onRemoved) chrome.windows.onRemoved.addListener((windowId) => { hiddenWindows.delete(windowId); keepInFront.delete(windowId); });
} catch (_) { /* older browsers */ }

// The browser puts this worker to sleep about 30 seconds after the bridge
// goes away (the desktop app closed), and its retry timer sleeps with it.
// An alarm wakes it every 30 seconds to try again, so the app connects when
// it opens even with no AI tab open. (Open AI tabs also nudge it.)
try {
  chrome.alarms.create('awt-reconnect', { periodInMinutes: 0.5 });
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm && alarm.name === 'awt-reconnect' && !connected) wakeAndConnect();
  });
} catch (_) { /* no alarms permission */ }

// While the bridge is away, keep this worker awake so it keeps retrying
// every second and connects about a second after the desktop app starts.
// The browser stops a worker after 30 seconds without extension activity; a
// cheap extension call every 20 seconds counts as activity. Once connected,
// it lets the worker rest as usual.
const KEEP_AWAKE_MS = 20000;
let keepAwakeTimer = null;
function keepAwake() {
  if (keepAwakeTimer) return;
  keepAwakeTimer = setTimeout(function beat() {
    keepAwakeTimer = null;
    if (connected) return;
    try { chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError); } catch (_) { /* not available */ }
    if (!reconnectTimer && !(ws && ws.readyState === WebSocket.CONNECTING)) ensureConnection();
    keepAwake();
  }, KEEP_AWAKE_MS);
}
keepAwake();

// Any tab or window activity in the browser wakes this worker too: switching
// tabs, a page finishing loading, focusing the window. Each one tries the
// bridge at once, so the app connects as soon as you use the browser after
// opening it, without waiting for the alarm.
function wakeAndConnect() {
  if (connected) return;
  if (ws && ws.readyState === WebSocket.CONNECTING) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  ensureConnection();
}
try {
  chrome.tabs.onActivated.addListener((info) => { guardFront(info); wakeAndConnect(); });
  chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
    noteMarkPage((info && info.url) || (tab && tab.url));
    if (info && info.status === 'complete') wakeAndConnect();
  });
  if (chrome.windows && chrome.windows.onFocusChanged) chrome.windows.onFocusChanged.addListener(() => wakeAndConnect());
} catch (_) { /* older browsers */ }

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return false;
  if (message.type.startsWith('awt:folder.')) return handleFolderRequest(message, sender, sendResponse);
  if (message.type === 'awt:hold.next') {
    const own = sender && sender.id === chrome.runtime.id && sender.tab && String(sender.url || '').indexOf(holdBase()) === 0;
    const next = own ? holdNext.get(sender.tab.id) || '' : '';
    if (next) holdNext.delete(sender.tab.id);
    sendResponse({ url: next });
    return false;
  }

  if (message.type === 'awt:run' || message.type === 'awt:run.auto' || message.type === 'awt:run.any') {
    // Automatic runs are never queued: a command replayed after a reconnect
    // could run long after the chat that produced it moved on.
    const automatic = message.type !== 'awt:run';
    if (automatic && !connected) {
      sendResponse({ ok: false });
      return false;
    }
    const reqId = 'r_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    if (sender.tab && sender.tab.id != null) pendingTabs.set(reqId, sender.tab.id);
    const ok = send({
      type: message.type.slice('awt:'.length),
      reqId,
      command: message.command,
      lang: message.lang,
      sessionId: message.sessionId,
      // Lets the desktop app show this run in the tab's terminal.
      tabId: sender.tab && sender.tab.id != null ? sender.tab.id : undefined
    }, !automatic);
    if (automatic && !ok) pendingTabs.delete(reqId);
    sendResponse({ ok, queued: !automatic && !ok, reqId });
    return true;
  }

  // Gemini tab state and chat mirror for the desktop app. Never queued:
  // the next report replaces them anyway.
  // Something the desktop app should show for this tab (an auto-send problem).
  if (message.type === 'awt:notice') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) send({ type: 'tab.notice', tabId, level: String(message.level || 'info'), text: String(message.text || '').slice(0, 500) }, false);
    sendResponse({ ok: true });
    return false;
  }

  if (message.type === 'awt:ticks') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId != null) setTicking(tabId, message.on === true);
    sendResponse({ ok: true });
    return false;
  }

  // A generated image or interactive page from a Gemini reply, for the app.
  if (message.type === 'awt:media.put') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null || !Array.isArray(message.items)) return false;
    send({ type: 'media.put', tabId, chatId: message.chatId, messageId: message.messageId, items: message.items }, false);
    sendResponse({ ok: connected });
    return false;
  }

  if (message.type === 'awt:tab.state' || message.type === 'awt:chat.update') {
    const tabId = sender.tab && sender.tab.id;
    if (tabId == null) return false;
    if (message.type === 'awt:tab.state') {
      tabStates.set(tabId, { ...(message.state || {}), tabId });
      sendTabs();
    } else {
      send({ type: 'chat.update', tabId, chatId: message.chatId, reset: message.reset === true,
        busy: message.busy === true, messages: message.messages || [] }, false);
    }
    sendResponse({ ok: connected });
    return false;
  }

  if (message.type === 'awt:sessions') {
    send({ type: 'session.list', reqId: 'q_' + Date.now() });
    sendResponse({ ok: connected });
    return true;
  }

  if (message.type === 'awt:createSession') {
    const reqId = 'c_' + Date.now();
    const payload = Object.assign(
      { type: 'session.create', reqId },
      message.session || { name: message.name }
    );
    send(payload);
    sendResponse({ ok: connected, reqId });
    return true;
  }

  if (message.type === 'awt:killSession') {
    const reqId = 'k_' + Date.now();
    if (sender.tab && sender.tab.id != null) pendingTabs.set(reqId, sender.tab.id);
    send({ type: 'session.kill', reqId, sessionId: message.sessionId });
    sendResponse({ ok: connected, reqId });
    return true;
  }

  if (message.type === 'awt:status') {
    if (message.waitForBridge === true) return respondWhenBridgeReady(sendResponse);
    ensureConnection().then((hasToken) => {
      // reason: connected, no-token, auth (token rejected) or offline.
      const reason = connected ? 'connected' : !hasToken ? 'no-token' : tokenRejected ? 'auth' : 'offline';
      sendResponse({ connected, allowAnyCommand, desktops, reason });
    });
    return true;
  }

  // The toolbar popup and the options page save the token here. The popup
  // sends only the token; the URL stays as it was.
  if (message.type === 'awt:setConfig') {
    const token = String(message.token || '').trim();
    if (!token) { sendResponse({ ok: false, message: 'Paste the bridge token first.' }); return false; }
    const values = { bridgeToken: token };
    if (message.url) values.bridgeUrl = String(message.url).trim();
    chrome.storage.local.set(values, () => {
      if (ws) { try { ws.close(); } catch (_) {} ws = null; }
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      connected = false;
      allowAnyCommand = false;
      tokenRejected = false;
      ensureConnection();
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});
