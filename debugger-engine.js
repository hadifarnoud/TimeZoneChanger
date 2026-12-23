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
// `${tabId} ${url}` -> { initiator, at } from webRequest.onBeforeRequest
// (main_frame). initiator is undefined for browser-initiated navigations.
const debuggerNavInitiators = new Map();
// `${tabId} ${url}` -> { type, at } from Page.frameStartedNavigating.
const debuggerNavTypes = new Map();
const NAV_SIGNAL_WAIT_MS = 500;
const NAV_SIGNAL_TTL_MS = 30000;
// At most RESTART_LIMIT restarts per tab within RESTART_WINDOW_MS.
const RESTART_LIMIT = 3;
const RESTART_WINDOW_MS = 10000;
// tabId -> counter bumped on every detach, so an attach or rebuild that
// started before the detach cannot leave an orphan entry.
const debuggerGenerations = new Map();

function debuggerGeneration(tabId) {
  return debuggerGenerations.get(tabId) || 0;
}

function bumpDebuggerGeneration(tabId) {
  debuggerGenerations.set(tabId, debuggerGeneration(tabId) + 1);
}

function sentKey(tabId, sessionId) {
  return sessionId ? `${tabId}:${sessionId}` : String(tabId);
}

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
//   sent:     sentKey(tabId, sessionId) -> override last sent on that session,
//             so a restarted service worker knows the session state
let debuggerStateCache = null;
let debuggerStateWrites = Promise.resolve();

function normalizeDebuggerState(raw) {
  return {
    detached: raw?.detached && typeof raw.detached === "object" ? raw.detached : {},
    canceled: raw?.canceled === true,
    sent: raw?.sent && typeof raw.sent === "object" ? raw.sent : {}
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

// May this tab be attached for a top-level navigation to `url`? Nothing is
// attached after a user Cancel until the engine is toggled or re-enabled
// from the popup. A tab detached for another reason stays detached until it
// navigates to a different URL.
async function mayAttachForNavigation(tabId, url) {
  const { detached, canceled } = await getDebuggerState();
  if (canceled) return false;
  if (!(tabId in detached)) return true;
  if (detached[tabId] === url) return false;
  await mutateDebuggerState((state) => {
    if (state.detached[tabId] === url) return false;
    delete state.detached[tabId];
  });
  return true;
}

async function setupDebuggerSession(target) {
  // Page events give the navigation type (reload, history) of the top frame.
  if (!target.sessionId) await debuggerSend(target, "Page.enable");
  await debuggerSend(target, "Fetch.enable", { patterns: DOCUMENT_PATTERNS });
  await debuggerSend(target, "Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
}

// Register this extension's session for a tab, unless the tab was detached
// since `generation` was read. Returns the (possibly existing) entry or null.
async function adoptDebuggerTab(tabId, targetInfo, generation, lateAttach, adopted) {
  const sent = (await getDebuggerState()).sent[sentKey(tabId)];
  if (debuggerTabs.has(tabId)) return debuggerTabs.get(tabId);
  if (debuggerGeneration(tabId) !== generation) return null;
  const entry = { targetId: targetInfo.targetId, lateAttach, interceptedMain: false, timezone: typeof sent === "string" ? sent : null, bounced: "", expectAbort: "", restartedUrls: new Set(), restartTimes: [], adopted };
  debuggerTabs.set(tabId, entry);
  return entry;
}

// Attach to one tab, or adopt the session this extension already has on it
// (service worker restart). Returns true when this extension owns a working
// session. Also used to rebuild state from a debugger event, so concurrent
// callers share one attempt.
async function attachDebuggerTab(tabId, { lateAttach = false, url = "" } = {}) {
  if (debuggerTabs.has(tabId)) return true;
  if (debuggerAttaching.has(tabId)) return debuggerAttaching.get(tabId);
  const attempt = (async () => {
    const target = { tabId };
    const generation = debuggerGeneration(tabId);
    let fresh = true;
    try {
      await chrome.debugger.attach(target, DEBUGGER_PROTOCOL);
    } catch (error) {
      // Attached earlier by this extension before a service worker restart?
      // Only then does sendCommand succeed; restricted pages and foreign
      // debuggers fail here and are skipped.
      if (!/already attached/i.test(String(error?.message || error))) return false;
      fresh = false;
    }
    let entry = null;
    try {
      const { targetInfo } = await debuggerSend(target, "Target.getTargetInfo");
      entry = await adoptDebuggerTab(tabId, targetInfo, generation, lateAttach, !fresh);
      if (!entry) {
        if (fresh) await chrome.debugger.detach(target).catch(() => {});
        return false;
      }
      await setupDebuggerSession(target);
      // Prime the override while no navigation is in flight: Chrome keeps it
      // in the session state and restores it into every new document of the
      // tab before any script runs. Not awaited, because during a navigation
      // Chrome holds renderer commands until commit.
      if (fresh || entry.timezone === null) {
        sendTimezone(tabId, "", entry, await timezoneForUrl(tabId, url || targetInfo.url)).catch(reportFailure);
      }
      return true;
    } catch (error) {
      if (entry && debuggerTabs.get(tabId) === entry) debuggerTabs.delete(tabId);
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
  bumpDebuggerGeneration(tabId);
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
  await mutateDebuggerState((state) => { state.sent = {}; });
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

// Record and send an override. `entry.timezone` mirrors the session state:
// it is set before sending (later decisions must see it) and reset to
// unknown when Chrome rejects the override.
async function sendTimezone(tabId, sessionId, entry, timezone) {
  if (entry) entry.timezone = timezone;
  const persisted = mutateDebuggerState((state) => {
    if (state.sent[sentKey(tabId, sessionId)] === timezone) return false;
    state.sent[sentKey(tabId, sessionId)] = timezone;
  }).catch(reportFailure);
  const ok = await setSessionTimezone(debuggerTarget(tabId, sessionId), timezone);
  await persisted;
  if (!ok && entry && entry.timezone === timezone) {
    entry.timezone = null;
    await mutateDebuggerState((state) => { delete state.sent[sentKey(tabId, sessionId)]; }).catch(reportFailure);
  }
  return ok;
}

async function timezoneForUrl(tabId, url) {
  const hostname = getHostname(url || "");
  if (!hostname) return "";
  // Never hold a paused request for an IP lookup: without a known IP
  // timezone, auto mode uses the system timezone (not locked) while the
  // lookup started by onBeforeNavigate continues.
  const config = await getPageConfig(tabId, hostname, { waitForIp: false });
  return config.shouldSpoof && config.timezone ? config.timezone : "";
}

async function sessionTargetId(tabId, sessionId) {
  if (!sessionId) {
    if (!debuggerTabs.has(tabId) && !(await attachDebuggerTab(tabId))) throw new Error(`tab ${tabId} is not attached`);
    return debuggerTabs.get(tabId).targetId;
  }
  const key = `${tabId}:${sessionId}`;
  if (debuggerChildren.has(key)) return debuggerChildren.get(key).targetId;
  // Rebuild after a service worker restart.
  const generation = debuggerGeneration(tabId);
  const { targetInfo } = await debuggerSend(debuggerTarget(tabId, sessionId), "Target.getTargetInfo");
  const sent = (await getDebuggerState()).sent[key];
  if (debuggerGeneration(tabId) !== generation) throw new Error(`tab ${tabId} was detached`);
  if (!debuggerChildren.has(key)) debuggerChildren.set(key, { targetId: targetInfo.targetId, type: targetInfo.type, timezone: typeof sent === "string" ? sent : null });
  return debuggerChildren.get(key).targetId;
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
      if (bounce) {
        bounce.entry.bounced = "";
        bounce.entry.expectAbort = "";
      }
      bounce = null;
      await debuggerSend(target, "Fetch.continueRequest", { requestId: params.requestId }).catch(reportFailure);
    }
  }
  if (!bounce) return;
  try {
    await renavigate(target, bounce);
  } catch (error) {
    // Never lose the user's navigation.
    reportFailure(error);
    await chrome.tabs.update(tabId, { url: bounce.url }).catch(reportFailure);
  }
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
  // Signals recorded for this navigation (or older ones) must not be reused
  // for a later navigation to the same URL.
  const signals = sessionId ? null : takeNavSignals(tabId, url);
  const timezone = await timezoneForUrl(tabId, url);
  const entry = sessionId ? debuggerChildren.get(`${tabId}:${sessionId}`) : debuggerTabs.get(tabId);
  if (!sessionId && entry) entry.interceptedMain = true;
  if (entry?.timezone === timezone) {
    if (entry) entry.bounced = "";
    return null;
  }
  const now = Date.now();
  if (entry?.restartTimes) entry.restartTimes = entry.restartTimes.filter((at) => now - at < RESTART_WINDOW_MS);
  if (!sessionId && entry && params.request?.method === "GET" && entry.bounced !== url && entry.restartTimes.length < RESTART_LIMIT) {
    const navigation = await restartableNavigation(tabId, url, signals, entry, !!params.redirectedRequestId);
    if (navigation) {
      // One restart per navigation; the restarted request clears the guard.
      entry.bounced = url;
      entry.restartedUrls.add(url);
      entry.restartTimes.push(now);
      entry.expectAbort = url;
      return { entry, timezone, url, navigationType: navigation.type, referrer: params.request.headers?.Referer || params.request.headers?.referer || "" };
    }
  }
  // POST, child frame or repeated bounce: best effort, may apply late.
  if (entry) entry.bounced = "";
  sendTimezone(tabId, sessionId, entry, timezone).catch(reportFailure);
  return null;
}

function navSignalKey(tabId, url) {
  return `${tabId} ${url}`;
}

function pruneNavSignals() {
  const now = Date.now();
  for (const map of [debuggerNavInitiators, debuggerNavTypes]) {
    for (const [key, value] of map) if (now - value.at > NAV_SIGNAL_TTL_MS) map.delete(key);
  }
}

function onDebuggerBeforeRequest(details) {
  if (details.frameId !== 0 || details.tabId < 0) return;
  pruneNavSignals();
  debuggerNavInitiators.set(navSignalKey(details.tabId, details.url), { initiator: details.initiator, at: Date.now() });
}

function onDebuggerNavigationStarted(source, params) {
  if (source.sessionId || params.frameId !== debuggerTabs.get(source.tabId)?.targetId) return;
  if (params.navigationType === "sameDocument" || params.navigationType === "historySameDocument") return;
  debuggerNavTypes.set(navSignalKey(source.tabId, params.url), { type: params.navigationType, at: Date.now() });
}

function takeNavSignals(tabId, url) {
  const key = navSignalKey(tabId, url);
  const signals = { initiator: debuggerNavInitiators.get(key), type: debuggerNavTypes.get(key)?.type || "" };
  debuggerNavInitiators.delete(key);
  debuggerNavTypes.delete(key);
  return signals;
}

// A restart replaces the navigation with a browser-initiated one. For a
// navigation started by a page that would change its request (no
// Sec-Fetch-Site cross-site, SameSite=Strict cookies sent): a CSRF bypass.
// Even a same-origin restart is unsafe, because the restarted request can be
// redirected cross-site and every later hop then looks browser-initiated. So
// restart only the first hop of a navigation that is already
// browser-initiated (address bar, bookmark, back/forward button: webRequest
// reports no initiator). The restarted request itself, and later reloads of
// its history entry, report this extension as initiator; they are trusted
// only for the URL this extension restarted from a browser-initiated
// navigation (`entry.restartedUrls`), never for a redirect hop.
async function restartableNavigation(tabId, url, signals, entry, isRedirect) {
  let signal = signals.initiator;
  if (!signal && !isRedirect) {
    // The webRequest event normally arrives before the pause; wait briefly.
    const key = navSignalKey(tabId, url);
    const deadline = Date.now() + NAV_SIGNAL_WAIT_MS;
    while (!debuggerNavInitiators.has(key) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    signal = debuggerNavInitiators.get(key);
    debuggerNavInitiators.delete(key);
  }
  const ownOrigin = !!signal && signal.initiator === new URL(chrome.runtime.getURL("")).origin;
  const browserInitiated = !!signal && (signal.initiator === undefined || (ownOrigin && entry.restartedUrls.has(url)));
  const restart = browserInitiated && !isRedirect;
  console.debug("[TZ] debugger navigation", JSON.stringify({ tabId, url, initiator: signal ? signal.initiator ?? "browser" : "unknown", redirect: isRedirect, type: signals.type, restart }));
  return restart ? { type: signals.type } : null;
}

async function renavigate(target, { entry, timezone, url, navigationType, referrer }) {
  await sendTimezone(target.tabId, "", entry, timezone);
  if (navigationType === "reload" || navigationType === "reloadBypassingCache") {
    await debuggerSend(target, "Page.reload", { ignoreCache: navigationType === "reloadBypassingCache" });
    return;
  }
  if (navigationType === "historyDifferentDocument" || navigationType === "restore") {
    const { currentIndex, entries } = await debuggerSend(target, "Page.getNavigationHistory");
    const match = entries
      .map((item, index) => ({ item, distance: Math.abs(index - currentIndex) }))
      .filter(({ item, distance }) => distance > 0 && item.url === url)
      .sort((a, b) => a.distance - b.distance)[0];
    if (match) {
      await debuggerSend(target, "Page.navigateToHistoryEntry", { entryId: match.item.id });
      return;
    }
  }
  await debuggerSend(target, "Page.navigate", referrer ? { url, referrer } : { url });
}

async function onDebuggerAttached(source, params) {
  const { tabId } = source;
  const info = params.targetInfo || {};
  const child = { tabId, sessionId: params.sessionId };
  try {
    if (info.type === "iframe") {
      const childEntry = { targetId: info.targetId, type: info.type, timezone: null };
      debuggerChildren.set(`${tabId}:${params.sessionId}`, childEntry);
      const timezone = await timezoneForUrl(tabId, info.url || debuggerFrameUrls.get(`${tabId}:${info.targetId}`));
      debuggerFrameUrls.delete(`${tabId}:${info.targetId}`);
      await sendTimezone(tabId, params.sessionId, childEntry, timezone);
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
  mutateDebuggerState((state) => {
    if (!(sentKey(source.tabId, params.sessionId) in state.sent)) return false;
    delete state.sent[sentKey(source.tabId, params.sessionId)];
  }).catch(reportFailure);
}

function forgetSent(state, tabId) {
  for (const key of Object.keys(state.sent)) if (key === String(tabId) || key.startsWith(`${tabId}:`)) delete state.sent[key];
}

async function onDebuggerDetach(source, reason) {
  const { tabId } = source;
  if (!Number.isInteger(tabId)) return;
  bumpDebuggerGeneration(tabId);
  debuggerTabs.delete(tabId);
  forgetDebuggerChildren(tabId);
  if (reason === "target_closed") {
    await mutateDebuggerState((state) => forgetSent(state, tabId));
    return;
  }
  // Cancel on the infobar (Chrome detaches every tab at once) or another
  // client took over: respect it until the tab goes to a different top-level
  // URL or the engine is toggled.
  let url = "";
  try { url = (await chrome.tabs.get(tabId)).url || ""; } catch (_) { return; }
  await mutateDebuggerState((state) => {
    forgetSent(state, tabId);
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
  await sendTimezone(tabId, "", entry, timezone);
}

// A new IP timezone reaches pages without a reload where the auto lock allows
// it (tabs that only had the unlocked system fallback); locked tabs and
// fixed/disabled rules resolve to the timezone they already have.
async function onDebuggerRuntimeTimezoneChanged() {
  await Promise.all([...debuggerTabs.keys()].map(async (tabId) => {
    let url = "";
    try { url = (await chrome.tabs.get(tabId)).url || ""; } catch (_) { return; }
    await reconcileDebuggerTab(tabId, url);
  }));
  await Promise.all([...debuggerChildren].filter(([, child]) => child.type === "iframe").map(async ([key, child]) => {
    const [tabId, sessionId] = [Number(key.slice(0, key.indexOf(":"))), key.slice(key.indexOf(":") + 1)];
    try {
      const { targetInfo } = await debuggerSend({ tabId, sessionId }, "Target.getTargetInfo");
      const timezone = await timezoneForUrl(tabId, targetInfo.url);
      if (child.timezone !== timezone) await sendTimezone(tabId, sessionId, child, timezone);
    } catch (_) { /* frame gone */ }
  }));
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
    // An adopted session (service worker restart) was attached all along;
    // this document (for example a back/forward cache restore) only needs
    // the reconcile below.
    reload = !entry?.adopted;
  } else if (entry.lateAttach) {
    entry.lateAttach = false;
    // Attached after this navigation's request left the browser.
    reload = !entry.adopted && !entry.interceptedMain && !!getHostname(url);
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
  bumpDebuggerGeneration(tabId);
  debuggerTabs.delete(tabId);
  forgetDebuggerChildren(tabId);
  await mutateDebuggerState((state) => {
    delete state.detached[tabId];
    forgetSent(state, tabId);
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
  const state = await getDebuggerState();
  if (state.canceled) return "canceled";
  if (tabId in state.detached) return "detached";
  return "not-attached";
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (method === "Fetch.requestPaused") onDebuggerRequestPaused(source, params).catch(reportFailure);
  else if (method === "Target.attachedToTarget") onDebuggerAttached(source, params).catch(reportFailure);
  else if (method === "Target.detachedFromTarget") onDebuggerDetachedFromTarget(source, params);
  else if (method === "Page.frameStartedNavigating") onDebuggerNavigationStarted(source, params);
});
chrome.debugger.onDetach.addListener((source, reason) => { onDebuggerDetach(source, reason).catch(reportFailure); });
chrome.tabs.onCreated.addListener((tab) => { onDebuggerTabCreated(tab).catch(reportFailure); });
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "sync" || !changes.settings) return;
  const before = changes.settings.oldValue?.engine === "debugger" ? "debugger" : "patch";
  const after = changes.settings.newValue?.engine === "debugger" ? "debugger" : "patch";
  if (before !== after) applyEngine(after).catch(reportFailure);
});
