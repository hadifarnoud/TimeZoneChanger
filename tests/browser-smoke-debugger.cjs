// Isolated Chrome E2E probe for engine=debugger. Same launch model as
// browser-smoke.cjs: temporary headless profile, unpacked extension via CDP.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const {CDP, pause, until} = require('./browser-smoke.cjs');

const JAN = "new Date('2026-01-15T12:00:00Z').getTimezoneOffset()";
const TZ = 'Intl.DateTimeFormat().resolvedOptions().timeZone';
const RULES = {
  'a.test': {mode: 'fixed', timezone: 'Asia/Tokyo'},
  'b.test': {mode: 'fixed', timezone: 'America/New_York'},
  'c.test': {mode: 'fixed', timezone: 'Asia/Kolkata'},
  'off.test': {mode: 'disable', timezone: ''},
  'solo.test': {mode: 'fixed', timezone: 'Australia/Sydney'},
  'pre.a.test': {mode: 'fixed', timezone: 'Europe/Paris'}
};

async function main() {
  const defaultChrome = process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : process.platform === 'win32' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : 'google-chrome';
  const chromePath = process.env.CHROME_PATH || defaultChrome;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'tzc-chrome-'));
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (req.url === '/worker.js') { res.setHeader('Content-Type', 'text/javascript'); res.end(fs.readFileSync(path.join(__dirname, 'fixtures/worker.js'))); return; }
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/plain-pre-source') {
      prerenderRequests.length = 0;
      res.end(`<!doctype html><script>window.early={timezone:${TZ},offset:${JAN}};</script><script type="speculationrules">{"prerender":[{"source":"list","urls":["http://pre.a.test:${server.address().port}/plain-prerendered"]}]}</script><a id="go" href="http://pre.a.test:${server.address().port}/plain-prerendered">go</a>`);
      return;
    }
    if (req.url === '/plain-prerendered') {
      prerenderRequests.push(req.headers['sec-purpose'] || '');
      res.setHeader('Supports-Loading-Mode', 'credentialed-prerender');
      res.end(`<!doctype html><script>window.early={timezone:${TZ},offset:${JAN},prerendering:document.prerendering===true};</script><title>prerendered</title>`);
      return;
    }
    if (req.url === '/r') { res.writeHead(302, {Location: `http://b.test:${server.address().port}/plain-redirected`}); res.end(); return; }
    if (req.url === '/204') { res.writeHead(204); res.end(); return; }
    if (req.url.startsWith('/plain')) { res.end(`<!doctype html><script>window.early={timezone:${TZ},offset:${JAN}};addEventListener('pageshow',e=>{window.persisted=e.persisted;});</script><title>plain</title><a id="cross" href="http://b.test:${server.address().port}/plain-linked">b</a>`); return; }
    if (req.url === '/frame.html') { res.end(`<!doctype html><script>window.early={timezone:${TZ},offset:${JAN}};</script><title>frame</title>`); return; }
    res.end(fs.readFileSync(path.join(__dirname, 'fixtures/debugger.html'), 'utf8').replaceAll('PORT', server.address().port));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const child = spawn(chromePath, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--enable-unsafe-extension-debugging', '--site-per-process',
    '--host-resolver-rules=MAP *.test 127.0.0.1', '--no-first-run', '--no-default-browser-check', 'about:blank'], {stdio: 'ignore'});
  let cdp;
  const results = {engine: 'debugger', checks: {}, observations: {}};
  const swLogs = [];
  const prerenderRequests = [];
  try {
    const endpointFile = path.join(profile, 'DevToolsActivePort');
    const endpoint = await until(() => fs.existsSync(endpointFile) && fs.readFileSync(endpointFile, 'utf8'), 'Chrome DevTools endpoint');
    const [devtoolsPort, wsPath] = endpoint.trim().split(/\r?\n/);
    cdp = await CDP.connect(`ws://127.0.0.1:${devtoolsPort}${wsPath}`);
    results.browser = (await cdp.send('Browser.getVersion')).product;
    const {id} = await cdp.send('Extensions.loadUnpacked', {path: path.resolve(__dirname, '..')});
    results.extensionId = id;
    results.profile = profile;

    // Service worker console, to capture the extension's failure reports.
    const sw = await until(async () => (await cdp.send('Target.getTargets')).targetInfos.find(t => t.type === 'service_worker' && t.url.includes(id)), 'service worker');
    const swSession = (await cdp.send('Target.attachToTarget', {targetId: sw.targetId, flatten: true})).sessionId;
    cdp.socket.addEventListener('message', event => {
      const msg = JSON.parse(event.data);
      if (msg.sessionId === swSession && msg.method === 'Runtime.consoleAPICalled') swLogs.push(msg.params.args.map(a => a.value ?? a.description).join(' '));
    });
    await cdp.send('Runtime.enable', {}, swSession);

    async function open(url) {
      const {targetId} = await cdp.send('Target.createTarget', {url: 'about:blank'});
      const {sessionId} = await cdp.send('Target.attachToTarget', {targetId, flatten: true});
      await cdp.send('Runtime.enable', {}, sessionId);
      await cdp.send('Page.enable', {}, sessionId);
      if (url) {
        await navigate({sessionId}, url);
        // The extension may reload a first page it attached to too late.
        await pause(400);
        await until(() => cdp.evaluate(sessionId, 'document.readyState === "complete"').catch(() => false), 'settled ' + url);
      }
      return {targetId, sessionId};
    }
    async function navigate(tab, url) {
      await cdp.send('Page.navigate', {url}, tab.sessionId);
      await until(() => cdp.evaluate(tab.sessionId, `location.href === ${JSON.stringify(url)} && document.readyState === "complete"`).catch(() => false), 'load ' + url);
    }
    async function reload(tab) {
      const marker = Math.random().toString(36).slice(2);
      await cdp.evaluate(tab.sessionId, `window.__reloadMarker=${JSON.stringify(marker)}`);
      await cdp.send('Page.reload', {}, tab.sessionId);
      await until(() => cdp.evaluate(tab.sessionId, `window.__reloadMarker !== ${JSON.stringify(marker)} && document.readyState === "complete"`).catch(() => false), 'reload');
    }
    const options = await open(`chrome-extension://${id}/options.html`);
    const systemTimezone = await cdp.evaluate(options.sessionId, TZ);
    results.systemTimezone = systemTimezone;
    await cdp.evaluate(options.sessionId, `chrome.storage.local.set({timezone:'Europe/Berlin'})`);
    await cdp.evaluate(options.sessionId, `chrome.storage.sync.set({settings:{defaultMode:'auto',engine:'debugger',excludedDomains:[],whitelistDomains:[],siteRules:${JSON.stringify(RULES)}}})`);
    // Engine switch is applied by the service worker's storage.onChanged.
    await pause(500);
    const message = msg => cdp.evaluate(options.sessionId, `chrome.runtime.sendMessage(${JSON.stringify(msg)})`);
    const expectOffset = tz => cdp.evaluate(options.sessionId, `(()=>{const d=new Date('2026-01-15T12:00:00Z');const p=Object.fromEntries(new Intl.DateTimeFormat('en-US',{timeZone:${JSON.stringify(tz)},hourCycle:'h23',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).formatToParts(d).map(x=>[x.type,x.value]));return (d.getTime()-Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute))/60000;})()`);
    const tabIdOf = async url => cdp.evaluate(options.sessionId, `chrome.tabs.query({}).then(tabs=>tabs.find(t=>t.url===${JSON.stringify(url)}).id)`);
    const canon = tz => cdp.evaluate(options.sessionId, `new Intl.DateTimeFormat('en',{timeZone:${JSON.stringify(tz)}}).resolvedOptions().timeZone`);

    async function crossFrame(host) {
      const target = await until(async () => (await cdp.send('Target.getTargets')).targetInfos.find(t => t.type === 'iframe' && t.url.includes(`${host}:${port}`)), `${host} OOPIF target`);
      const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: target.targetId, flatten: true});
      await until(() => cdp.evaluate(sessionId, 'document.readyState === "complete" && !!window.early').catch(() => false), 'cross frame load');
      const value = await cdp.evaluate(sessionId, `({early:window.early,timezone:${TZ},offset:${JAN},url:location.href})`);
      await cdp.send('Target.detachFromTarget', {sessionId});
      return {...value, oopif: true};
    }
    async function probe(tab) {
      return cdp.evaluate(tab.sessionId, `(async()=>{
        const fresh=document.createElement('iframe');document.body.appendChild(fresh);
        const native=f=>Function.prototype.toString.call(f).includes('[native code]');
        return {
          url:location.href, early:window.early, timezone:${TZ}, offset:${JAN},
          blobWorker:await window.blobWorker, fileWorker:await window.fileWorker,
          frames:{same:document.getElementById('same').contentWindow.early, sameNow:document.getElementById('same').contentWindow.eval(${JSON.stringify(TZ)}),
            blank:document.getElementById('blank').contentWindow.eval(${JSON.stringify(TZ)}), created:fresh.contentWindow.eval(${JSON.stringify(TZ)})},
          native:{
            getTimezoneOffset:native(Date.prototype.getTimezoneOffset), Date:native(Date), DateTimeFormat:native(Intl.DateTimeFormat),
            resolvedOptions:native(Intl.DateTimeFormat.prototype.resolvedOptions), toString:native(Function.prototype.toString),
            dateTimeFormatIsRealmNative: fresh.contentWindow.Intl.DateTimeFormat.prototype.constructor === fresh.contentWindow.Intl.DateTimeFormat && Object.getPrototypeOf(Intl.DateTimeFormat) === Function.prototype,
            dateOwnKeys: Object.getOwnPropertyNames(Date).sort().join(','), freshDateOwnKeys: Object.getOwnPropertyNames(fresh.contentWindow.Date).sort().join(',')
          }
        };
      })()`);
    }

    // a-d: tab on a.test (Tokyo) with a c.test (Kolkata) OOPIF.
    const tabA = await open(`http://a.test:${port}/probe`);
    const a = await probe(tabA);
    a.cross = await crossFrame('c.test');
    results.checks.a_site = a;
    const tokyo = 'Asia/Tokyo', tokyoOffset = await expectOffset(tokyo);
    const kolkata = await canon('Asia/Kolkata'), kolkataOffset = await expectOffset('Asia/Kolkata');
    const verdict = {};
    const check = (name, fn) => { try { fn(); verdict[name] = 'PASS'; } catch (error) { verdict[name] = 'FAIL: ' + error.message; } };
    check('a_earlyInlineScript', () => { assert.equal(a.early.timezone, tokyo); assert.equal(a.early.offset, tokyoOffset); assert.equal(a.offset, tokyoOffset); });
    check('b_dedicatedWorkers', () => { assert.equal(a.blobWorker.timezone, tokyo); assert.equal(a.blobWorker.offset, tokyoOffset); assert.equal(a.fileWorker.timezone, tokyo); });
    check('c_iframes', () => {
      assert.equal(a.frames.same.timezone, tokyo); assert.equal(a.frames.sameNow, tokyo); assert.equal(a.frames.blank, tokyo); assert.equal(a.frames.created, tokyo);
      assert.equal(a.cross.early.timezone, kolkata); assert.equal(a.cross.early.offset, kolkataOffset); assert.equal(a.cross.timezone, kolkata);
    });
    check('d_nativeFunctions', () => {
      for (const [key, value] of Object.entries(a.native)) if (typeof value === 'boolean') assert.equal(value, true, key);
      assert.equal(a.native.dateOwnKeys, a.native.freshDateOwnKeys);
    });

    // e: disabled site reports the real system timezone.
    const tabOff = await open(`http://off.test:${port}/probe`);
    const off = await probe(tabOff);
    results.checks.e_disabledSite = {early: off.early, timezone: off.timezone, blobWorker: off.blobWorker};
    check('e_disabledSite', () => { assert.equal(off.early.timezone, systemTimezone); assert.equal(off.timezone, systemTimezone); assert.equal(off.blobWorker.timezone, systemTimezone); });

    // f: two sites, two tabs, two fixed timezones at the same time.
    const tabB = await open(`http://b.test:${port}/probe`);
    const b = await probe(tabB);
    const aAgain = await cdp.evaluate(tabA.sessionId, `({timezone:${TZ},offset:${JAN}})`);
    await reload(tabA);
    const aReloaded = await cdp.evaluate(tabA.sessionId, `({early:window.early,timezone:${TZ}})`);
    results.checks.f_twoSites = {a: aAgain, aReloadedAfterB: aReloaded, b: {early: b.early, timezone: b.timezone, blobWorker: b.blobWorker}};
    check('f_twoSitesTwoTimezones', () => {
      assert.equal(b.early.timezone, 'America/New_York'); assert.equal(b.blobWorker.timezone, 'America/New_York');
      assert.equal(aAgain.timezone, tokyo); assert.equal(aReloaded.early.timezone, tokyo);
    });

    // a (navigation): one tab moving between sites with different timezones.
    const nav = await open(`http://a.test:${port}/nav1`);
    const navEarly = async () => cdp.evaluate(nav.sessionId, `({url:location.href,early:window.early,historyLength:history.length})`);
    const hops = [await navEarly()];
    await navigate(nav, `http://b.test:${port}/nav2`); hops.push(await navEarly());
    await navigate(nav, `http://a.test:${port}/nav3`); hops.push(await navEarly());
    // Back button: browser-initiated history navigation.
    const history = await cdp.send('Page.getNavigationHistory', {}, nav.sessionId);
    await cdp.send('Page.navigateToHistoryEntry', {entryId: history.entries[history.currentIndex - 1].id}, nav.sessionId);
    await until(() => cdp.evaluate(nav.sessionId, 'location.pathname === "/nav2" && document.readyState === "complete"').catch(() => false), 'history back');
    hops.push(await navEarly());
    await cdp.evaluate(nav.sessionId, `location.href='http://b.test:${port}/nav4'`);
    await until(() => cdp.evaluate(nav.sessionId, 'location.pathname === "/nav4" && document.readyState === "complete"').catch(() => false), 'script navigation');
    hops.push(await navEarly());
    results.checks.a_navigationSequence = hops;
    check('a_navigationSequence', () => {
      assert.deepEqual(hops.map(h => h.early.timezone), [tokyo, 'America/New_York', tokyo, 'America/New_York', 'America/New_York']);
      assert.deepEqual(hops.map(h => h.historyLength), [2, 3, 4, 4, 4]);
    });

    // Rule change + reload in a tab whose site has no other tab (popup
    // "Apply and reload" flow).
    const soloUrl = `http://solo.test:${port}/solo`;
    const solo = await open(soloUrl);
    const soloBefore = await cdp.evaluate(solo.sessionId, `({early:window.early,historyLength:history.length})`);
    await message({action: 'tzc:set-tab-rule', tabId: await tabIdOf(soloUrl), mode: 'fixed', timezone: 'America/Sao_Paulo'});
    await reload(solo);
    const soloAfter = await cdp.evaluate(solo.sessionId, `({early:window.early,timezone:${TZ},historyLength:history.length})`);
    results.checks.a_ruleChangeReload = {before: soloBefore, after: soloAfter};
    check('a_ruleChangeReload', () => {
      assert.equal(soloBefore.early.timezone, 'Australia/Sydney');
      assert.equal(soloAfter.early.timezone, 'America/Sao_Paulo');
      assert.equal(soloAfter.historyLength, soloBefore.historyLength);
    });

    // Page-initiated cross-site navigation (link on a.test to b.test): not
    // restarted (CSRF safety), so the override can be late; the reconcile on
    // commit must still leave the page on the right timezone.
    const linkTab = await open(`http://a.test:${port}/plain-link-source`);
    await cdp.evaluate(linkTab.sessionId, 'document.getElementById("cross").click()');
    await until(() => cdp.evaluate(linkTab.sessionId, `location.pathname === '/plain-linked' && document.readyState === 'complete'`).catch(() => false), 'cross-site link');
    const linked = {early: await cdp.evaluate(linkTab.sessionId, 'window.early')};
    linked.later = await until(async () => { const tz = await cdp.evaluate(linkTab.sessionId, TZ); return tz === 'America/New_York' && tz; }, 'reconciled link target').catch(() => cdp.evaluate(linkTab.sessionId, TZ));
    linked.decision = swLogs.filter(l => l.includes('debugger navigation') && l.includes('/plain-linked')).at(-1);
    results.checks.pageInitiatedCrossSite = linked;
    check('pageInitiatedCrossSite_notRestarted_reconciled', () => {
      assert.match(linked.decision, /"restart":false/);
      assert.equal(linked.later, 'America/New_York');
    });

    // Same-origin page navigation to /r that redirects cross-site: neither
    // hop may be restarted (a restart would launder the redirect into a
    // browser-initiated request to the other site).
    const redirTab = await open(`http://a.test:${port}/plain-redir-source`);
    await cdp.evaluate(redirTab.sessionId, `location.href='/r'`);
    await until(() => cdp.evaluate(redirTab.sessionId, `location.pathname === '/plain-redirected' && document.readyState === 'complete'`).catch(() => false), 'redirected page');
    const redirected = {
      early: await cdp.evaluate(redirTab.sessionId, 'window.early'),
      later: await until(async () => { const tz = await cdp.evaluate(redirTab.sessionId, TZ); return tz === 'America/New_York' && tz; }, 'reconciled redirect target').catch(() => cdp.evaluate(redirTab.sessionId, TZ)),
      decisions: swLogs.filter(l => l.includes('debugger navigation') && (l.includes(`/r"`) || l.includes('/plain-redirected')))
    };
    results.checks.sameOriginRedirectCrossSite = redirected;
    check('sameOriginRedirectCrossSite_notRestarted', () => {
      assert.ok(redirected.decisions.length > 0, 'decision logged');
      for (const line of redirected.decisions) assert.match(line, /"restart":false/);
      assert.equal(redirected.later, 'America/New_York');
    });

    // Item: a navigation that does not commit (204) must not leave the tab on
    // the other host's override.
    const noCommit = await open(`http://a.test:${port}/plain-204-source`);
    await cdp.send('Page.navigate', {url: `http://off.test:${port}/204`}, noCommit.sessionId);
    await pause(1000);
    const after204 = await cdp.evaluate(noCommit.sessionId, `({url:location.href,timezone:${TZ}})`);
    results.checks.noCommit204 = after204;
    check('noCommit204_reconciled', () => { assert.match(after204.url, /plain-204-source/); assert.equal(after204.timezone, tokyo); });

    // bfcache: spoofed a.test -> excluded off.test -> Back.
    const bf = await open(`http://a.test:${port}/plain-bfcache`);
    await navigate(bf, `http://off.test:${port}/plain-off`);
    const offTz = await cdp.evaluate(bf.sessionId, TZ);
    const bfHistory = await cdp.send('Page.getNavigationHistory', {}, bf.sessionId);
    await cdp.send('Page.navigateToHistoryEntry', {entryId: bfHistory.entries[bfHistory.currentIndex - 1].id}, bf.sessionId);
    await until(() => cdp.evaluate(bf.sessionId, `location.pathname === '/plain-bfcache' && document.readyState === 'complete'`).catch(() => false), 'bfcache back');
    await pause(300);
    const bfBack = await cdp.evaluate(bf.sessionId, `({persisted:window.persisted===true,early:window.early,timezone:${TZ}})`);
    results.checks.bfcacheBack = {offTimezone: offTz, back: bfBack};
    check('bfcacheBack_reconciled', () => { assert.equal(offTz, systemTimezone); assert.equal(bfBack.timezone, tokyo); });

    // Ctrl+T: a real new tab page, then the user types an address.
    const ntp = await cdp.send('Target.createTarget', {url: 'chrome://newtab/'});
    const ntpSession = (await cdp.send('Target.attachToTarget', {targetId: ntp.targetId, flatten: true})).sessionId;
    await cdp.send('Runtime.enable', {}, ntpSession);
    await pause(300);
    const ntpUrl = (await cdp.send('Target.getTargetInfo', {targetId: ntp.targetId})).targetInfo.url;
    await cdp.send('Page.navigate', {url: `http://a.test:${port}/plain-newtab`}, ntpSession);
    const ntpResult = await until(async () => {
      const value = await cdp.evaluate(ntpSession, `document.readyState === 'complete' && location.pathname === '/plain-newtab' && window.early ? {early:window.early,navigationType:performance.getEntriesByType('navigation')[0].type} : false`).catch(() => false);
      return value && value.early.timezone === tokyo && value;
    }, 'new tab first page spoofed').catch(() => cdp.evaluate(ntpSession, `({early:window.early,navigationType:performance.getEntriesByType('navigation')[0]?.type})`).catch(error => ({error: error.message})));
    results.checks.newTabPage = {startUrl: ntpUrl, ...ntpResult};
    check('newTabFirstPage', () => { assert.equal(ntpResult.early.timezone, tokyo); });

    // Prerender: Chrome refuses speculation-rules prerendering while a
    // debugger is attached to the page (PrerenderingDisabledByDevTools). Open
    // the source page WITHOUT the test's own CDP session, so only the
    // extension is attached, and see whether the server ever gets a
    // prerender request (Sec-Purpose: prefetch;prerender).
    const preTarget = await cdp.send('Target.createTarget', {url: `http://a.test:${port}/plain-pre-source`});
    await pause(3000);
    const preAttached = await cdp.evaluate(options.sessionId, `chrome.debugger.getTargets().then(t=>t.filter(x=>x.url.includes('plain-pre-source')).map(x=>x.attached))`);
    results.checks.prerender = {extensionAttached: preAttached, prerenderRequests: [...prerenderRequests]};
    check('prerenderDisabledWhileAttached', () => {
      assert.deepEqual(preAttached, [true]);
      assert.equal(prerenderRequests.filter(p => p.includes('prerender')).length, 0);
    });
    await cdp.send('Target.closeTarget', {targetId: preTarget.targetId});

    // f (observation): same site, two tabs, different per-tab overrides.
    const s1 = await open(`http://a.test:${port}/same1`);
    const s2 = await open(`http://a.test:${port}/same2`);
    await message({action: 'tzc:set-tab-rule', tabId: await tabIdOf(`http://a.test:${port}/same1`), mode: 'fixed', timezone: 'UTC'});
    await message({action: 'tzc:set-tab-rule', tabId: await tabIdOf(`http://a.test:${port}/same2`), mode: 'fixed', timezone: 'America/Los_Angeles'});
    const logMark = swLogs.length;
    await reload(s1);
    await reload(s2);
    const pids = await cdp.send('SystemInfo.getProcessInfo').catch(() => null);
    const sameSite = {
      expected: {same1: 'UTC', same2: 'America/Los_Angeles'},
      same1: await cdp.evaluate(s1.sessionId, `({early:window.early,timezone:${TZ}})`),
      same2: await cdp.evaluate(s2.sessionId, `({early:window.early,timezone:${TZ}})`),
      // Original a.test tab (Tokyo site rule) shares the site, too.
      originalTab: await cdp.evaluate(tabA.sessionId, `({timezone:${TZ}})`),
      rendererCount: pids ? pids.processInfo.filter(p => p.type === 'renderer').length : null,
      // c.test OOPIFs of every open probe tab; same-site frames from different
      // tabs can share one renderer process and therefore one override.
      crossFrames: await Promise.all((await cdp.send('Target.getTargets')).targetInfos.filter(t => t.type === 'iframe' && t.url.includes('c.test')).map(async t => {
        const {sessionId} = await cdp.send('Target.attachToTarget', {targetId: t.targetId, flatten: true});
        const value = await cdp.evaluate(sessionId, `({parentPage:document.referrer,timezone:${TZ}})`).catch(error => ({error: error.message}));
        await cdp.send('Target.detachFromTarget', {sessionId}).catch(() => {});
        return value;
      })),
      extensionLogs: swLogs.slice(logMark)
    };
    results.observations.sameSiteDifferentTabOverrides = sameSite;

    // Popup reports the engine and debugger status.
    await cdp.send('Target.activateTarget', {targetId: tabA.targetId});
    const popup = await open(`chrome-extension://${id}/popup.html`);
    await cdp.send('Target.activateTarget', {targetId: tabA.targetId});
    await cdp.evaluate(popup.sessionId, 'updateUI()');
    results.checks.popup = await cdp.evaluate(popup.sessionId, '({engine:document.getElementById("current-engine")?.textContent,host:document.getElementById("current-host").textContent,message:document.getElementById("page-message").textContent,reenableHidden:document.getElementById("reenable-debugger-btn").hidden})');
    check('popup_engine', () => { assert.match(results.checks.popup.engine, /debugger/i); assert.equal(results.checks.popup.reenableHidden, true); });

    // Switching back to patch detaches every tab.
    await cdp.evaluate(options.sessionId, `chrome.storage.sync.get('settings').then(({settings})=>chrome.storage.sync.set({settings:{...settings,engine:'patch'}}))`);
    const attachedAfterPatch = await until(async () => {
      const list = await cdp.evaluate(options.sessionId, 'chrome.debugger.getTargets().then(t=>t.filter(x=>x.attached&&x.extensionId===chrome.runtime.id).length)');
      return list === 0 ? 'none' : false;
    }, 'detach on engine=patch').catch(() => 'still attached');
    await reload(tabA);
    const patched = await cdp.evaluate(tabA.sessionId, `({early:window.early,timezone:${TZ},nativeGetTimezoneOffset:Function.prototype.toString.call(Date.prototype.getTimezoneOffset).includes('[native code]')})`);
    results.checks.switchToPatch = {attachedAfterPatch, afterReload: patched};
    check('switchToPatch_detaches', () => { assert.equal(attachedAfterPatch, 'none'); assert.equal(patched.timezone, tokyo); });

    results.extensionLogs = swLogs;
    results.verdict = verdict;
    results.errors = cdp.events.filter(e => e.method === 'Runtime.exceptionThrown').map(e => e.params.exceptionDetails?.exception?.description || e.params.exceptionDetails?.text);
    const json = JSON.stringify(results, null, 2);
    fs.mkdirSync(path.join(__dirname, 'artifacts'), {recursive: true});
    fs.writeFileSync(path.join(__dirname, 'artifacts/smoke-debugger.json'), json);
    console.log(json);
    if (Object.values(verdict).some(v => v !== 'PASS')) process.exitCode = 1;
  } catch (error) {
    console.error('extension logs:', JSON.stringify(swLogs, null, 2));
    throw error;
  } finally {
    if (cdp) { await cdp.send('Browser.close').catch(() => {}); cdp.socket.close(); }
    child.kill();
    await new Promise(resolve => server.close(resolve));
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
