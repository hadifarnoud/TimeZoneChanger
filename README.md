# TimeZone Changer

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Version](https://img.shields.io/badge/version-3.0-blue.svg)](#)
[![Browser](https://img.shields.io/badge/Chrome-Extension-green.svg)](#)

`TimeZone Changer` is a Chrome extension (Manifest V3) that aligns browser timezone behavior with your network/IP location, while giving full per-site and per-tab control over spoofing.

## Highlights (v3.0)

- Automatic timezone detection by IP (`ipwho.is`, `freeipapi.com`)
- Domain exclusions with wildcard support (`*.domain.com`)
- Whitelist mode support
- Per-site rules:
  - `Do not spoof`
  - `Fixed timezone`
  - `Auto by IP`
- Per-tab overrides (session-scoped)
- Tab-lifetime timezone lock in auto mode (stable behavior while tab is open)
- Two engines: JavaScript patching (default) or Chrome's native timezone
  override through the debugger API (see [Engines](#engines))
- Popup and Options UI for rule management

## Engines

Choose the engine in Options > Engine. Both engines use the same rules
(tab override, exclusions, whitelist, site rules, auto lock).

| | Patch (default) | Debugger |
|---|---|---|
| How | Injects `tzcInstallSpoof` into each frame at navigation commit and rewrites `Date`/`Intl` | `chrome.debugger` + CDP `Emulation.setTimezoneOverride`; Chrome's own timezone emulation |
| Page scripts | Patch can run after early inline scripts | Applied before the first page script for browser-initiated navigations (verified); late for navigations started by a page |
| Workers | Not spoofed | Dedicated workers spoofed (verified) |
| Iframes | Same-origin and `about:blank` through accessor hooks; cross-origin frames injected separately | All frames; out-of-process frames get their own site's rule |
| Detectable patching | `Date`/`Intl` functions are replaced | Nothing patched; functions stay `[native code]` |
| Browser UI | None | Chrome shows "TimeZone Changer started debugging this browser" |

**Debugger mode notes**

- Chrome shows the debugging infobar while the extension is attached. Start
  Chrome with `--silent-debugger-extension-api` to hide it.
- The `debugger` permission cannot be optional. Chrome shows an extra install
  warning for it ("Access the page debugger backend").
- If you click **Cancel** on the infobar, Chrome detaches every tab and
  debugger mode pauses: the extension attaches to no tab (existing, new or
  navigating) until you click **Re-enable debugger mode** in the popup or
  switch the engine. Pages use the real timezone meanwhile. If another
  debugger detaches one tab, that tab re-attaches when it navigates to a
  different top-level URL.
- Chrome does not allow debugger access to `chrome://`, extension and Chrome
  Web Store pages. Those pages are skipped.
- To apply a new timezone before page scripts, the extension aborts the paused
  top-level request and starts it again (reload, history entry or navigation
  with the same referrer). Chrome queues renderer commands during a navigation,
  so an override sent while the request is paused arrives after the first
  scripts. The restart happens only when the next document needs a different
  timezone than the tab's current one.
- **The early-script guarantee covers browser-initiated navigations only**:
  address bar, bookmarks, back/forward button, reloads of such pages and new
  tabs. A restart turns the navigation into a browser-initiated one (no
  `Sec-Fetch-Site: cross-site`, `SameSite=Strict` cookies sent), which would
  let a site bypass another site's CSRF defence, also through a same-origin
  URL that redirects cross-site. So a navigation started by any page (link,
  form, script, `window.open`, also same-origin) and every redirect hop is
  never restarted: its override is sent at once and can arrive after the
  first scripts. The initiator comes from `webRequest.onBeforeRequest` (hence
  the `webRequest` permission); when it is unknown, the navigation is not
  restarted. POST navigations are never restarted.
- After every top-level commit and failed navigation (download, 204, Stop,
  cancelled `beforeunload`, back/forward cache) the
  extension sets the override again for the current document, so a late or
  stale override is corrected after the first scripts.
- Chrome does not prerender (speculation rules) pages while a debugger is
  attached (`PrerenderingDisabledByDevTools`), so in debugger mode pages are
  not prerendered and no prerendered document can keep a wrong timezone
  (verified: the same page is prerendered without a debugger and not with
  the extension attached).
- When IP detection finds a new timezone, attached tabs that are allowed to
  change (auto mode without a confirmed lock, see Auto locks) get the new
  override at once, without a reload. Locked tabs keep their timezone.
- Switching to Patch detaches all tabs.

## Default Protected Domains

Spoofing is disabled by default on critical Google/Gemini domains to avoid breaking uploads and auth flows:

- `*.google.com`
- `gemini.google.com`
- `*.googleapis.com`
- `upload.googleapis.com`
- `*.gstatic.com`
- `accounts.google.com`

On these hosts the extension falls back to real system timezone behavior.

## Rule Priority

Rules are resolved in this order:

1. Per-tab override
2. Exclusion / whitelist decision
3. Per-site rule (most specific matching pattern)
4. Global default mode (`auto`)

A per-tab override can explicitly bypass an exclusion. A site rule cannot.
`*.example.com` matches subdomains, not the apex `example.com`; add that domain
separately if needed. Existing protected-domain defaults are unchanged.

**Auto locks:** a successfully detected timezone stays locked for the lifetime of
the tab, including reloads and navigation. Refreshing IP data does not change an
existing lock; open a new tab to use the new timezone. On first detection failure,
the system timezone is a temporary fallback and is not locked. Reload that page
after IP detection recovers to apply the newly available timezone.

**Rule editing:** `Auto by IP` is an explicit rule. `Use inherited policy` removes
the exact site rule or tab override, depending on the selected scope. A broader
wildcard site rule can still apply after removing an exact rule. `Apply and reload`
reloads the current tab after a successful save; other open tabs on that site still
need their own reload. Settings changed in Options also require page reloads.

## Storage Model

- `chrome.storage.sync`: settings, domain lists, site rules
- `chrome.storage.local`: runtime IP/timezone metadata
- `chrome.storage.session`: per-tab temporary state (lock/override)

## UI

- **Popup**
  - Current timezone/IP/location status
  - Current host + active mode
  - One quick rule editor: choose This site / This tab only, mode and optional timezone
  - Independent unsaved drafts when switching scope
  - Apply and reload the current tab after a successful save
  - All rules and exclusions opens the global Options page
  - Rules disabled on extension, Chrome internal, Chrome Web Store and other
    unsupported non-HTTP(S) pages; IP refresh and Options remain available
- **Options page**
  - Manage excluded domains
  - Manage whitelist domains
  - Manage per-site rules

## Installation

1. Clone or download this repository.
2. Open `chrome://extensions/`.
3. Enable `Developer mode`.
4. Click `Load unpacked`.
5. Select the project folder.

## Technical Notes

- Patch engine: the service worker injects `tzcInstallSpoof` (from `spoof.js`) into the page's
  MAIN world with `chrome.scripting.executeScript` on `webNavigation.onCommitted`
  (`injectImmediately`), for every frame whose URL is http(s).
- Rules are resolved per tab and frame hostname by the service worker.
- No content script, no `web_accessible_resources`, no DOM attribute and no
  global marker on `window`; pages cannot probe for the extension that way.
- Same-origin child realms (`about:blank`, `srcdoc`, same-origin frames) are
  patched when the page obtains them through `contentWindow`/`contentDocument`
  or `window.open`.
- Debugger engine (`debugger-engine.js`): attaches `chrome.debugger` (protocol
  1.3) to http(s) tabs, enables `Fetch` for `Document` requests and
  `Target.setAutoAttach` (flatten, wait for debugger) on every tab and iframe
  session. Out-of-process iframes get the timezone for their own hostname
  before they run; workers are resumed with the page's timezone. Session maps
  are rebuilt after a service worker restart.
- Maintains MV3 compatibility

## Development and verification

No build step, package manager configuration or third-party test dependency is
required. With Node.js 22 or newer:

```powershell
node --test tests/*.test.cjs
```

This runs isolated VM/Chrome-API-double regressions and native Date oracle checks
in separate timezone-configured processes. It does not replace Chrome testing.

```powershell
node tests/browser-smoke.cjs
node tests/browser-smoke-debugger.cjs
```

The optional integration probe uses installed Chrome and its DevTools protocol to
load the unpacked extension in a **new temporary headless profile**, not your
regular browser. It defaults to the standard Chrome installation on macOS and
Windows; set `CHROME_PATH` for another installation. It needs a Chrome version supporting
`Extensions.loadUnpacked` with `--enable-unsafe-extension-debugging`. Temporary
profiles are retained under the OS temp directory (`tzc-chrome-*`) for diagnosis.

`browser-smoke-debugger.cjs` runs the debugger engine against local hosts
(`*.test` mapped to 127.0.0.1, `--site-per-process`) and writes its result to
`tests/artifacts/smoke-debugger.json` (gitignored).

The patch probe checks normal/strict-CSP pages, same/cross-origin frames, popup
validation, site rules and tab disable/fixed/inherit. Chrome may canonicalize
timezone aliases (for example `Asia/Kathmandu` to `Asia/Katmandu`).

### Known limitations

**Patch engine**

- Injection happens at navigation commit. The race with early page scripts is
  much smaller than before, but commit-time `executeScript` is not guaranteed to
  run before inline page scripts. Verified in Chrome 159: a first inline
  `<script>` saw the real timezone.
- Workers are still not spoofed. `about:blank` and same-origin iframes are
  patched through accessor hooks (`window.frames[i]` / `window[i]` are not).
  This is not a comprehensive fingerprinting/privacy boundary.
- Date/Intl patching cannot be indistinguishable from native APIs. Nonstandard
  date-string parsing is engine-specific; standard ISO and common legacy forms,
  local setters and DST transitions have regression coverage, not a guarantee
  of compatibility with every exotic Date use.

**Debugger engine** (verified with `tests/browser-smoke-debugger.cjs`, Chrome 159)

- The timezone override is per renderer process, not per frame. Chrome rejects
  a second, different override in the same process with
  `Timezone override is already in effect`; the extension logs it and lets the
  page load with the override already in effect. Observed:
  - Same-origin, `about:blank` and other in-process iframes always use the top
    page's timezone, even when their own host has a different rule.
  - Cross-site iframes of one site share a process across tabs. With iframes
    from `c.test` in several tabs, all used the first one's timezone, even in
    tabs whose tab override asked for another zone.
  - Two tabs on the same site with different tab overrides got their own
    timezones (Chrome gave them separate processes). Chrome can put same-site
    tabs in one process when it reaches its process limit; then the second tab
    keeps the first tab's timezone.
- The first page of a new tab opened with Ctrl+T (or any tab that starts on
  a `chrome://` page) loads once with the real timezone: Chrome does not let
  the extension attach while `chrome://newtab` is shown, so it attaches when
  the page commits and then reloads it once (verified: the reloaded page sees
  the spoofed timezone in its first script). Form submissions are not
  reloaded. The same applies when attaching loses the race with a
  navigation; a service-worker restart does not reload.
- At most 3 navigation restarts per tab in 10 seconds; beyond that the
  override is sent without a restart and can be late.
- Navigations started by a page (also same-origin), redirect hops, POST
  navigations and navigations inside out-of-process iframes are not
  restarted; their new override can
  arrive after the first scripts (verified: a link from a.test to b.test ran
  its first script with a.test's timezone, then b.test's after commit).
- A page restored from the back/forward cache keeps the timezone it had until
  the commit handler sets it again (verified: a.test → excluded host → Back
  ends on a.test's timezone).
- Shared and service workers, the infobar Cancel flow and service worker
  restarts were not verified end to end.

**Both engines**

- Changes to settings require reload; changing an already-confirmed auto lock
  requires a new tab.

## License

MIT. See [LICENSE](LICENSE).
