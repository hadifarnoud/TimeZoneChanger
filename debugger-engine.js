// "debugger" engine: Chrome's native Emulation.setTimezoneOverride through
// chrome.debugger. Loaded by background.js; uses its getSettings, getPageConfig,
// getHostname and reportFailure. All in-memory maps are caches that can be
// rebuilt after the service worker restarts.

const DEBUGGER_PROTOCOL = "1.3";
const DEBUGGER_DETACHED_KEY = "debuggerDetachedV1";
const DOCUMENT_PATTERNS = [{ resourceType: "Document", requestStage: "Request" }];

// tabId -> { targetId, lateAttach, interceptedMain, timezone }
const debuggerTabs = new Map();
// `${tabId}:${sessionId}` -> { targetId, type, timezone }
const debuggerChildren = new Map();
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

async function getDetachedTabs() {
  const stored = (await chrome.storage.session.get(DEBUGGER_DETACHED_KEY))[DEBUGGER_DETACHED_KEY];
  return stored && typeof stored === "object" ? stored : {};
}

async function setDetachedTab(tabId, url) {
  const detached = await getDetachedTabs();
  if (url === null) {
    if (!(tabId in detached)) return;
    delete detached[tabId];
  } else {
    detached[tabId] = url;
  }
  await chrome.storage.session.set({ [DEBUGGER_DETACHED_KEY]: detached });
}

async function setupDebuggerSession(target) {
  await debuggerSend(target, "Fetch.enable", { patterns: DOCUMENT_PATTERNS });
  await debuggerSend(target, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
}

// Attach to one tab. Returns true when this extension owns a working session.
async function attachDebuggerTab(tabId, { lateAttach = false } = {}) {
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
      debuggerTabs.set(tabId, { targetId: targetInfo.targetId, lateAttach, interceptedMain: false, timezone: "" });
      await setupDebuggerSession(target);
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

async function detachDebuggerTab(tabId) {
  debuggerTabs.delete(tabId);
  for (const key of debuggerChildren.keys()) if (key.startsWith(`${tabId}:`)) debuggerChildren.delete(key);
  try { await chrome.debugger.detach({ tabId }); } catch (_) { /* not attached */ }
}

async function attachAllDebuggerTabs() {
  const detached = await getDetachedTabs();
  const tabs = await chrome.tabs.query({});
  await Promise.all(tabs.map((tab) => {
    if (!getHostname(tab.url || "") || tab.id in detached) return null;
    return attachDebuggerTab(tab.id).catch(reportFailure);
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
  else debuggerTabs.set(tabId, { targetId: targetInfo.targetId, lateAttach: false, interceptedMain: false, timezone: "" });
  return targetInfo.targetId;
}

async function onDebuggerRequestPaused(source, params) {
  const { tabId, sessionId } = source;
  const target = debuggerTarget(tabId, sessionId);
  try {
    // Only a target's own top document selects its timezone. In-process
    // subframes share the renderer (and its timezone) with their parent;
    // out-of-process frames get their own session in onDebuggerAttached.
    if (params.frameId !== await sessionTargetId(tabId, sessionId)) return;
    const timezone = await timezoneForUrl(tabId, params.request?.url);
    const entry = sessionId ? debuggerChildren.get(`${tabId}:${sessionId}`) : debuggerTabs.get(tabId);
    if (!sessionId && entry) entry.interceptedMain = true;
    if (await setSessionTimezone(target, timezone) && entry) entry.timezone = timezone;
  } catch (error) {
    reportFailure(error);
  } finally {
    // A paused request that is never continued hangs the page.
    await debuggerSend(target, "Fetch.continueRequest", { requestId: params.requestId }).catch(reportFailure);
  }
}

async function onDebuggerAttached(source, params) {
  const { tabId } = source;
  const info = params.targetInfo || {};
  const child = { tabId, sessionId: params.sessionId };
  try {
    if (info.type === "iframe") {
      debuggerChildren.set(`${tabId}:${params.sessionId}`, { targetId: info.targetId, type: info.type, timezone: "" });
      const timezone = await timezoneForUrl(tabId, info.url);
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
  for (const key of debuggerChildren.keys()) if (key.startsWith(`${tabId}:`)) debuggerChildren.delete(key);
  if (reason === "target_closed") return;
  // Cancel on the infobar or another client took over: respect it until the
  // tab goes to a different top-level URL or the engine is toggled.
  let url = "";
  try { url = (await chrome.tabs.get(tabId)).url || ""; } catch (_) { return; }
  await setDetachedTab(tabId, url);
}

async function onDebuggerBeforeNavigate(details) {
  if (details.frameId !== 0 || !getHostname(details.url) || debuggerTabs.has(details.tabId)) return;
  if (!(await isDebuggerEngine())) return;
  const detached = await getDetachedTabs();
  if (details.tabId in detached) {
    if (detached[details.tabId] === details.url) return;
    await setDetachedTab(details.tabId, null);
  }
  await attachDebuggerTab(details.tabId, { lateAttach: true });
}

async function onDebuggerCommitted(details) {
  if (details.frameId !== 0) return;
  const entry = debuggerTabs.get(details.tabId);
  if (!entry?.lateAttach) return;
  entry.lateAttach = false;
  // Attached after this navigation's request left the browser: the document
  // was not intercepted, so its timezone may be wrong. Reload once.
  if (!entry.interceptedMain && getHostname(details.url)) await chrome.tabs.reload(details.tabId);
}

async function onDebuggerTabCreated(tab) {
  if (!(await isDebuggerEngine())) return;
  const url = tab.pendingUrl || tab.url || "";
  if (url && url !== "about:blank" && !getHostname(url)) return;
  await attachDebuggerTab(tab.id, { lateAttach: true });
}

async function onDebuggerTabRemoved(tabId) {
  debuggerTabs.delete(tabId);
  for (const key of debuggerChildren.keys()) if (key.startsWith(`${tabId}:`)) debuggerChildren.delete(key);
  await setDetachedTab(tabId, null);
}

async function applyEngine(engine) {
  if (engine === "debugger") {
    await chrome.storage.session.set({ [DEBUGGER_DETACHED_KEY]: {} });
    await attachAllDebuggerTabs();
  } else {
    await detachAllDebuggerTabs();
  }
}

async function getDebuggerTabStatus(tabId) {
  if (debuggerTabs.has(tabId)) return "attached";
  if (tabId in (await getDetachedTabs())) return "detached";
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
