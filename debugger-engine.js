// "debugger" engine: Chrome's native Emulation.setTimezoneOverride through
// chrome.debugger. Loaded by background.js; uses its getSettings, getPageConfig,
// getHostname and reportFailure. All in-memory maps are caches that can be
// rebuilt after the service worker restarts.

const DEBUGGER_PROTOCOL = "1.3";
const DEBUGGER_STATE_KEY = "debuggerStateV1";
const DOCUMENT_PATTERNS = [{ resourceType: "Document", requestStage: "Request" }];

// tabId -> { targetId, lateAttach, interceptedMain, timezone, bounced }
// `timezone` is the override last sent on that session (null = unknown).
const debuggerTabs = new Map();
// `${tabId}:${sessionId}` -> { targetId, type, timezone }
const debuggerChildren = new Map();
// `${tabId}:${frameId}` -> URL of a subframe document request seen by a
// parent session; out-of-process iframe targets attach with an empty URL.
const debuggerFrameUrls = new Map();
// tabId -> Promise of an attach in progress
const debuggerAttaching = new Map();

async function isDebuggerEngine() {
  return (await getSettings()).engine === "debugger";
}

function debuggerSend(target, method, params = {}) {
  return chrome.debugger.sendCommand(target, method, params);
}

function debuggerTarget(tabId, sessionId) {
  return sessionId ? { tabId, sessionId } : { tabId };
}

// Persistent (storage.session) engine state, written through one queue like
// mutateTabState so concurrent onDetach events cannot overwrite each other.
//   detached: tabId -> top-level URL when the debugger was detached
//   canceled: the user clicked Cancel on the infobar; no automatic re-attach
//             (start-up, new tabs) until the engine is toggled
let debuggerStateCache = null;
let debuggerStateWrites = Promise.resolve();

function normalizeDebuggerState(raw) {
  return {
    detached: raw?.detached && typeof raw.detached === "object" ? raw.detached : {},
    canceled: raw?.canceled === true
  };
}

async function getDebuggerState() {
  if (debuggerStateCache) return debuggerStateCache;
  const loaded = normalizeDebuggerState((await chrome.storage.session.get(DEBUGGER_STATE_KEY))[DEBUGGER_STATE_KEY]);
  debuggerStateCache ??= loaded;
  return debuggerStateCache;
}

function mutateDebuggerState(change) {
  const write = debuggerStateWrites.catch(() => {}).then(async () => {
    const next = structuredClone(await getDebuggerState());
    if (change(next) === false) return;
    await chrome.storage.session.set({ [DEBUGGER_STATE_KEY]: next });
    debuggerStateCache = next;
  });
  debuggerStateWrites = write;
  return write;
}

// May this tab be attached for a top-level navigation to `url`? A detached
// tab stays detached until it navigates to a different URL.
async function mayAttachForNavigation(tabId, url) {
  const { detached } = await getDebuggerState();
  if (!(tabId in detached)) return true;
  if (detached[tabId] === url) return false;
  await mutateDebuggerState((state) => {
    if (state.detached[tabId] === url) return false;
    delete state.detached[tabId];
  });
  return true;
}

async function setupDebuggerSession(target) {
  await debuggerSend(target, "Fetch.enable", { patterns: DOCUMENT_PATTERNS });
  await debuggerSend(target, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
}

// Attach to one tab. Returns true when this extension owns a working session.
async function attachDebuggerTab(tabId, { lateAttach = false, url = "" } = {}) {
  if (debuggerTabs.has(tabId)) return true;
  if (debuggerAttaching.has(tabId)) return debuggerAttaching.get(tabId);
  const attempt = (async () => {
    const target = { tabId };
    try {
      await chrome.debugger.attach(target, DEBUGGER_PROTOCOL);
    } catch (error) {
      // Attached earlier by this extension before a service worker restart?
      // Only then does sendCommand succeed; restricted pages and foreign
      // debuggers fail here and are skipped.
      if (!/already attached/i.test(String(error?.message || error))) return false;
    }
    try {
      const { targetInfo } = await debuggerSend(target, "Target.getTargetInfo");
      const entry = { targetId: targetInfo.targetId, lateAttach, interceptedMain: false, timezone: null, bounced: "" };
      debuggerTabs.set(tabId, entry);
      await setupDebuggerSession(target);
      // Prime the override while no navigation is in flight: Chrome keeps it
      // in the session state and restores it into every new document of the
      // tab before any script runs. Not awaited, because during a navigation
      // Chrome holds renderer commands until commit.
      const timezone = await timezoneForUrl(tabId, url || targetInfo.url);
      entry.timezone = timezone;
      setSessionTimezone(target, timezone).catch(reportFailure);
      return true;
    } catch (error) {
      debuggerTabs.delete(tabId);
      return false;
    }
  })();
  debuggerAttaching.set(tabId, attempt);
  try {
    return await attempt;
  } finally {
    debuggerAttaching.delete(tabId);
  }
}

function forgetDebuggerChildren(tabId) {
  for (const map of [debuggerChildren, debuggerFrameUrls]) {
    for (const key of map.keys()) if (key.startsWith(`${tabId}:`)) map.delete(key);
  }
}

async function detachDebuggerTab(tabId) {
  debuggerTabs.delete(tabId);
  forgetDebuggerChildren(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch (_) { /* not attached */ }
}

async function attachAllDebuggerTabs() {
  const { detached, canceled } = await getDebuggerState();
  if (canceled) return;
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => {
    if (!getHostname(tab.url || "") || tab.id in detached) return null;
    return attachDebuggerTab(tab.id, { url: tab.url }).catch(reportFailure);
  }));
}

async function detachAllDebuggerTabs() {
  const targets = await chrome.debugger.getTargets();
  const tabIds = new Set(debuggerTabs.keys());
  for (const target of targets) if (target.attached && Number.isInteger(target.tabId)) tabIds.add(target.tabId);
  await Promise.all([...tabIds].map(detachDebuggerTab));
}

async function setSessionTimezone(target, timezone) {
  try {
    await debuggerSend(target, "Emulation.setTimezoneOverride", { timezoneId: timezone });
    return true;
  } catch (error) {
    reportFailure(new Error(`setTimezoneOverride(${timezone || "<clear>"}) on tab ${target.tabId}${target.sessionId ? " session " + target.sessionId : ""}: ${error?.message || error}`));
    return false;
  }
}

async function timezoneForUrl(tabId, url) {
  const hostname = getHostname(url || "");
  if (!hostname) return "";
  const config = await getPageConfig(tabId, hostname);
  return config.shouldSpoof && config.timezone ? config.timezone : "";
}

async function sessionTargetId(tabId, sessionId) {
  if (!sessionId) {
    const known = debuggerTabs.get(tabId);
    if (known) return known.targetId;
  } else {
    const known = debuggerChildren.get(`${tabId}:${sessionId}`);
    if (known) return known.targetId;
  }
  // Rebuild after a service worker restart.
  const { targetInfo } = await debuggerSend(debuggerTarget(tabId, sessionId), "Target.getTargetInfo");
  if (sessionId) debuggerChildren.set(`${tabId}:${sessionId}`, { targetId: targetInfo.targetId, type: targetInfo.type, timezone: "" });
  else debuggerTabs.set(tabId, { targetId: targetInfo.targetId, lateAttach: false, interceptedMain: false, timezone: null, bounced: "" });
  return targetInfo.targetId;
}

// Why not just set the override and continue: while a frame navigates, Chrome
// holds commands for its renderer until the navigation commits (awaiting the
// command here deadlocks), and the held command then races the new document's
// first scripts and loses. Only the override already in the session state
// when a navigation starts is applied before page scripts. So when the next
// top-level document needs a different timezone, abort this navigation, set
// the override while the tab is idle, and start the same navigation again.
async function onDebuggerRequestPaused(source, params) {
  const { tabId, sessionId } = source;
  const target = debuggerTarget(tabId, sessionId);
  let bounce = null;
  try {
    bounce = await planRequest(tabId, sessionId, params);
  } catch (error) {
    reportFailure(error);
  } finally {
    // A paused request must always be resumed (continued or aborted), or the
    // page hangs.
    const aborted = !!bounce && await debuggerSend(target, "Fetch.failRequest", { requestId: params.requestId, errorReason: "Aborted" }).then(() => true, () => false);
    if (!aborted) {
      bounce = null;
      await debuggerSend(target, "Fetch.continueRequest", { requestId: params.requestId }).catch(reportFailure);
    }
  }
  if (bounce) await renavigate(target, bounce);
}

// Returns a bounce plan when the paused top-level request must be restarted
// under a new override, or null to continue it.
async function planRequest(tabId, sessionId, params) {
  const url = params.request?.url || "";
  if (params.frameId !== await sessionTargetId(tabId, sessionId)) {
    // In-process subframes share their parent's renderer and timezone.
    // Remember the URL in case this frame becomes an out-of-process target.
    debuggerFrameUrls.set(`${tabId}:${params.frameId}`, url);
    return null;
  }
  const timezone = await timezoneForUrl(tabId, url);
  const entry = sessionId ? debuggerChildren.get(`${tabId}:${sessionId}`) : debuggerTabs.get(tabId);
  if (!sessionId && entry) entry.interceptedMain = true;
  if (entry?.timezone === timezone) {
    if (entry) entry.bounced = "";
    return null;
  }
  if (!sessionId && entry && params.request?.method === "GET" && entry.bounced !== url) {
    // One restart per navigation; the restarted request clears the guard.
    entry.bounced = url;
    entry.expectAbort = url;
    return { entry, timezone, url, referrer: params.request.headers?.Referer || params.request.headers?.referer || "" };
  }
  // POST, child frame or repeated bounce: best effort, may apply late.
  if (entry) {
    entry.timezone = timezone;
    entry.bounced = "";
  }
  setSessionTimezone(debuggerTarget(tabId, sessionId), timezone).catch(reportFailure);
  return null;
}

async function renavigate(target, { entry, timezone, url, referrer }) {
  if (await setSessionTimezone(target, timezone)) entry.timezone = timezone;
  const { currentIndex, entries } = await debuggerSend(target, "Page.getNavigationHistory");
  const near = [currentIndex - 1, currentIndex + 1].map((index) => entries[index]).find((item) => item?.url === url);
  if (entries[currentIndex]?.url === url) await debuggerSend(target, "Page.reload");
  else if (near) await debuggerSend(target, "Page.navigateToHistoryEntry", { entryId: near.id });
  else await debuggerSend(target, "Page.navigate", referrer ? { url, referrer } : { url });
}

async function onDebuggerAttached(source, params) {
  const { tabId } = source;
  const info = params.targetInfo || {};
  const child = { tabId, sessionId: params.sessionId };
  try {
    if (info.type === "iframe") {
      debuggerChildren.set(`${tabId}:${params.sessionId}`, { targetId: info.targetId, type: info.type, timezone: "" });
      const timezone = await timezoneForUrl(tabId, info.url || debuggerFrameUrls.get(`${tabId}:${info.targetId}`));
      debuggerFrameUrls.delete(`${tabId}:${info.targetId}`);
      if (await setSessionTimezone(child, timezone)) debuggerChildren.get(`${tabId}:${params.sessionId}`).timezone = timezone;
      await setupDebuggerSession(child);
    } else if (info.type === "worker" || info.type === "shared_worker") {
      const parent = source.sessionId ? debuggerChildren.get(`${tabId}:${source.sessionId}`) : debuggerTabs.get(tabId);
      if (parent?.timezone) {
        try { await debuggerSend(child, "Emulation.setTimezoneOverride", { timezoneId: parent.timezone }); }
        catch (_) { /* Workers share their renderer's timezone; the domain may be unavailable here. */ }
      }
    }
  } catch (error) {
    reportFailure(error);
  } finally {
    await debuggerSend(child, "Runtime.runIfWaitingForDebugger").catch(() => {});
  }
}

function onDebuggerDetachedFromTarget(source, params) {
  debuggerChildren.delete(`${source.tabId}:${params.sessionId}`);
}

async function onDebuggerDetach(source, reason) {
  const { tabId } = source;
  if (!Number.isInteger(tabId)) return;
  debuggerTabs.delete(tabId);
  forgetDebuggerChildren(tabId);
  if (reason === "target_closed") return;
  // Cancel on the infobar (Chrome detaches every tab at once) or another
  // client took over: respect it until the tab goes to a different top-level
  // URL or the engine is toggled.
  let url = "";
  try { url = (await chrome.tabs.get(tabId)).url || ""; } catch (_) { return; }
  await mutateDebuggerState((state) => {
    state.detached[tabId] = url;
    if (reason === "canceled_by_user") state.canceled = true;
  });
}

async function onDebuggerBeforeNavigate(details) {
  if (details.frameId !== 0 || !getHostname(details.url) || debuggerTabs.has(details.tabId)) return;
  if (!(await isDebuggerEngine())) return;
  if (!(await mayAttachForNavigation(details.tabId, details.url))) return;
  await attachDebuggerTab(details.tabId, { lateAttach: true, url: details.url });
}

// The override is chosen before a navigation commits. When it does not commit
// (download, 204, Stop, cancelled beforeunload) or a document arrives with no
// request (back/forward cache, prerender activation), the tab can be left
// with another document's timezone. Set it again for the current document.
async function reconcileDebuggerTab(tabId, url) {
  const entry = debuggerTabs.get(tabId);
  if (!entry) return;
  const timezone = await timezoneForUrl(tabId, url);
  if (debuggerTabs.get(tabId) !== entry || entry.timezone === timezone) return;
  entry.timezone = timezone;
  await setSessionTimezone({ tabId }, timezone);
}

async function onDebuggerCommitted(details) {
  if (details.frameId !== 0) return;
  const { tabId, url } = details;
  if (debuggerAttaching.has(tabId)) await debuggerAttaching.get(tabId);
  let entry = debuggerTabs.get(tabId);
  let reload = false;
  if (!entry) {
    // Not attached yet: a new tab left chrome://newtab (attach is refused
    // while a chrome:// page is committed), or attach lost the race with the
    // commit. Attach now and reload so the page starts under the override.
    if (!getHostname(url) || !(await isDebuggerEngine())) return;
    if (!(await mayAttachForNavigation(tabId, url))) return;
    if (!(await attachDebuggerTab(tabId, { url }))) return;
    entry = debuggerTabs.get(tabId);
    reload = true;
  } else if (entry.lateAttach) {
    entry.lateAttach = false;
    // Attached after this navigation's request left the browser.
    reload = !entry.interceptedMain && !!getHostname(url);
  }
  // Never reload a form submission: it could silently re-send a POST. Its
  // override is applied late by the reconcile below.
  if (reload && details.transitionType !== "form_submit") {
    await chrome.tabs.reload(tabId);
    return;
  }
  await reconcileDebuggerTab(tabId, url);
}

async function onDebuggerNavigationError(details) {
  if (details.frameId !== 0) return;
  const entry = debuggerTabs.get(details.tabId);
  if (!entry) return;
  // Our own abort before a restart: the restart sets the override.
  if (entry.expectAbort && entry.expectAbort === details.url) {
    entry.expectAbort = "";
    return;
  }
  let url = "";
  try { url = (await chrome.tabs.get(details.tabId)).url || ""; } catch (_) { return; }
  await reconcileDebuggerTab(details.tabId, url);
}

async function onDebuggerTabCreated(tab) {
  if (!(await isDebuggerEngine()) || (await getDebuggerState()).canceled) return;
  const url = tab.pendingUrl || tab.url || "";
  if (url && url !== "about:blank" && !getHostname(url)) return;
  await attachDebuggerTab(tab.id, { lateAttach: true, url });
}

async function onDebuggerTabRemoved(tabId) {
  debuggerTabs.delete(tabId);
  forgetDebuggerChildren(tabId);
  await mutateDebuggerState((state) => {
    if (!(tabId in state.detached)) return false;
    delete state.detached[tabId];
  });
}

async function applyEngine(engine) {
  if (engine === "debugger") {
    await mutateDebuggerState((state) => {
      state.detached = {};
      state.canceled = false;
    });
    await attachAllDebuggerTabs();
  } else {
    await detachAllDebuggerTabs();
  }
}

async function getDebuggerTabStatus(tabId) {
  if (debuggerTabs.has(tabId)) return "attached";
  if (tabId in (await getDebuggerState()).detached) return "detached";
  return "not-attached";
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Fetch.requestPaused") onDebuggerRequestPaused(source, params).catch(reportFailure);
  else if (method === "Target.attachedToTarget") onDebuggerAttached(source, params).catch(reportFailure);
  else if (method === "Target.detachedFromTarget") onDebuggerDetachedFromTarget(source, params);
});
chrome.debugger.onDetach.addListener((source, reason) => { onDebuggerDetach(source, reason).catch(reportFailure); });
chrome.tabs.onCreated.addListener((tab) => { onDebuggerTabCreated(tab).catch(reportFailure); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.settings) return;
  const before = changes.settings.oldValue?.engine === "debugger" ? "debugger" : "patch";
  const after = changes.settings.newValue?.engine === "debugger" ? "debugger" : "patch";
  if (before !== after) applyEngine(after).catch(reportFailure);
});
