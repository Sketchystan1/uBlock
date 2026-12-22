#!/usr/bin/env node
/*******************************************************************************

    uBlock Origin - a comprehensive, efficient content blocker
    Copyright (C) 2014-present Raymond Hill

    This program is free software: you can redistribute it and/or modify
    it under the terms of the GNU General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.

    This program is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU General Public License for more details.

    You should have received a copy of the GNU General Public License
    along with this program.  If not, see {http://www.gnu.org/licenses/}.

    Home: https://github.com/gorhill/uBlock
*/

/*******************************************************************************

    Verify a built Chromium MV3 package, and verify that the assumptions this
    port makes about upstream still hold.

    Two distinct jobs, deliberately in one tool so that both the CI build and
    the release build run the exact same checks:

    1. PACKAGE checks -- is the thing we are about to ship shaped like a valid
       MV3 extension? These used to live inline in .github/workflows/build.yml,
       which meant the one build that actually shipped (release.yml) was the
       least checked.

    2. DRIFT checks -- the port adds files and modifies none, so an unattended
       merge from upstream can never conflict. The flip side is that a merge can
       silently invalidate an assumption instead. Every hard-coded upstream
       string, file list and manifest shape this port depends on is asserted
       here, so a breaking upstream change fails the build with a message that
       names the fix.

    Usage:
      node tools/verify-mv3-package.mjs [--dir <package-dir>] [--repo <root>]

    Defaults: --dir dist/build/uBlock0.chromium-mv3, --repo the parent of this
    script's directory. Exits 0 when everything passes, 1 otherwise. Under
    GitHub Actions it also emits ::error:: / ::warning:: annotations.

**/

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

/******************************************************************************/

const args = new Map();
for ( let i = 2; i < process.argv.length; i += 2 ) {
    args.set(process.argv[i].replace(/^--/, ''), process.argv[i+1]);
}

const repoDir = path.resolve(
    args.get('repo') || path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(?=[A-Za-z]:)/, '')), '..')
);
const pkgDir = path.resolve(
    args.get('dir') || path.join(repoDir, 'dist/build/uBlock0.chromium-mv3')
);

const inActions = process.env.GITHUB_ACTIONS === 'true';

/******************************************************************************/

let failures = 0;
let warnings = 0;
const checked = [];

function fail(check, message, remedy) {
    failures += 1;
    const text = remedy ? `${message}\n    FIX: ${remedy}` : message;
    if ( inActions ) {
        // Annotations are single-line; keep the remedy on the same line there.
        console.log(`::error title=${check}::${text.replace(/\n\s*/g, ' -- ')}`);
    }
    console.log(`  FAIL  ${check}`);
    console.log(`        ${text.split('\n').join('\n        ')}`);
}

function warn(check, message) {
    warnings += 1;
    if ( inActions ) {
        console.log(`::warning title=${check}::${message.replace(/\n\s*/g, ' -- ')}`);
    }
    console.log(`  WARN  ${check}`);
    console.log(`        ${message}`);
}

function pass(check) {
    checked.push(check);
    console.log(`  ok    ${check}`);
}

function readPkg(rel) {
    return fs.readFileSync(path.join(pkgDir, rel), 'utf8');
}

function readRepo(rel) {
    return fs.readFileSync(path.join(repoDir, rel), 'utf8');
}

function existsPkg(rel) {
    return fs.existsSync(path.join(pkgDir, rel));
}

function section(title) {
    console.log(`\n--- ${title} ---`);
}

/******************************************************************************/

if ( fs.existsSync(pkgDir) === false ) {
    fail('package-exists', `No package at ${pkgDir}`,
        'Run: bash tools/make-chromium-mv3.sh');
    process.exit(1);
}

console.log(`*** verify-mv3-package`);
console.log(`    package ${pkgDir}`);
console.log(`    repo    ${repoDir}`);

/******************************************************************************/

section('package contents');

// Files without which the port simply does not run. `js/sw.js` and
// `js/mv3-shims.js` come from platform/chromium-mv3/, the rest are upstream
// files the shims stand in front of -- if a build stops producing one of them,
// tools/make-chromium-mv3.sh or tools/copy-common-files.sh has drifted. The
// two scriptlet libraries are the exception: they are generated by
// tools/patch-mv3-modules.mjs out of js/resources/scriptlets.js.
const copyCommonFiles = readRepo('tools/copy-common-files.sh');

const REQUIRED_FILES = [
    'manifest.json',
    'offscreen.html',
    'js/sw.js',
    'js/mv3-shims.js',
    'js/mv3-post.js',
    'js/mv3-popup-banner.js',
    'js/mv3-scriptlet-shards.js',
    'js/vapi-scripting.js',
    'js/mv3-scriptlet-shared.js',
    'js/mv3-scriptlet-launch.js',
    'js/mv3-mainworld-shared-core.js',
    'js/mv3-mainworld-shared-heavy.js',
    'js/mv3-mainworld-launch.js',
    'js/offscreen.js',
    'js/start.js',
    'js/webext.js',
    'js/vapi.js',
    'js/vapi-background.js',
    'js/vapi-background-ext.js',
    'js/contentscript.js',
    'js/diff-updater.js',
    'js/reverselookup-worker.js',
    'js/resources/scriptlets.js',
    'lib/lz4/lz4-block-codec-js.js',
    // The shim imports both LZ4 codecs so older release trees can still use
    // their WASM fast path, while current upstream explicitly drops the
    // binary modules after switching the runtime to the JS implementation.
    'lib/lz4/lz4-block-codec-wasm.js',
];

// Current upstream deliberately removes the optional WASM binaries from the
// package. Older pinned release trees still copy them, so keep requiring the
// files when the selected copy step does not remove them.
if ( copyCommonFiles.includes('rm $DES/lib/lz4/*.wasm') === false ) {
    REQUIRED_FILES.push('lib/lz4/lz4-block-codec.wasm');
}
if ( copyCommonFiles.includes('rm $DES/lib/publicsuffixlist/wasm/*.wasm') === false ) {
    REQUIRED_FILES.push('lib/publicsuffixlist/wasm/publicsuffixlist.wasm');
}

// Upstream stopped shipping the trie modules in 1.77.5rc0 but kept their
// sources for other builds. Check the copy step in the selected release tree
// so a missing file (or an entire missing directory) still fails older builds.
if ( /^\s*cp\s+.*\bsrc\/js\/wasm\b/m.test(copyCommonFiles) ) {
    REQUIRED_FILES.push('js/wasm/hntrie.wasm', 'js/wasm/biditrie.wasm');
}

for ( const rel of REQUIRED_FILES ) {
    if ( existsPkg(rel) ) { continue; }
    fail('required-file', `missing from package: ${rel}`,
        'check tools/make-chromium-mv3.sh and tools/copy-common-files.sh');
}
if ( failures === 0 ) {
    pass(`${REQUIRED_FILES.length} required files present`);
} else {
    // Several later checks read specific package files directly (readPkg) and
    // would throw ENOENT mid-run if one were absent -- losing every check
    // after it, and the summary. A missing required file has already been
    // reported above, so stop cleanly here rather than crashing downstream.
    console.log('\n*** verify-mv3-package: FAILED');
    process.exit(1);
}

// MV3 has no background page. Shipping one would leave a second, unreferenced
// copy of uBO's background loadable by URL.
for ( const rel of [ 'background.html', 'manifest.overlay.json' ] ) {
    if ( existsPkg(rel) === false ) { continue; }
    fail('unwanted-file', `${rel} must not be packaged`,
        rel === 'background.html'
            ? 'tools/make-chromium-mv3.sh removes it after copy-common-files.sh'
            : 'the overlay is build input, not a shipped file');
}
pass('no background page or overlay in package');

/******************************************************************************/

section('manifest');

let manifest;
try {
    manifest = JSON.parse(readPkg('manifest.json'));
} catch ( ex ) {
    fail('manifest-parse', `manifest.json is not valid JSON: ${ex.message}`,
        'check tools/make-chromium-mv3-meta.py');
    manifest = {};
}

const manifestChecks = [
    [ 'manifest-version',
      ( ) => manifest.manifest_version === 3,
      'manifest_version is not 3' ],
    [ 'browser-action-renamed',
      ( ) => manifest.browser_action === undefined && manifest.action !== undefined,
      'browser_action survived the transform, or action is missing' ],
    [ 'service-worker',
      ( ) => manifest.background?.service_worker === 'js/sw.js',
      'service worker not wired up to js/sw.js' ],
    [ 'service-worker-module',
      ( ) => manifest.background?.type === 'module',
      'service worker is not type "module" -- sw.js uses static imports' ],
    [ 'no-background-page',
      ( ) => manifest.background?.page === undefined && manifest.background?.scripts === undefined,
      'an MV2-style background page/scripts key survived' ],
    [ 'host-permissions-split',
      ( ) => Array.isArray(manifest.host_permissions) && manifest.host_permissions.length !== 0,
      'host_permissions is empty -- the permissions split did not happen' ],
    [ 'no-host-patterns-in-permissions',
      ( ) => Array.isArray(manifest.permissions) &&
             manifest.permissions.some(p => p.includes('://') || p === '<all_urls>') === false,
      'host patterns left in permissions' ],
    [ 'csp-object-form',
      ( ) => typeof manifest.content_security_policy?.extension_pages === 'string',
      'content_security_policy is not in MV3 object form' ],
    [ 'war-object-form',
      ( ) => Array.isArray(manifest.web_accessible_resources) &&
             manifest.web_accessible_resources[0] instanceof Object &&
             Array.isArray(manifest.web_accessible_resources[0].resources),
      'web_accessible_resources is not in MV3 object form' ],
    [ 'devbuild-version-name',
      ( ) => {
          const m = /^\d+\.\d+\.\d+\.(\d+)$/.exec(manifest.version || '');
          if ( m === null ) { return true; }
          // A fork STABLE build (4th component >= 500) must carry NO
          // version_name: Chrome then shows the clean four-component version,
          // and the devbuild probe is neutralised for the service worker in
          // mv3-shims.js (getManifest injects a synthetic non-matching
          // version_name). An upstream beta remap (4th < 500) must carry a
          // version_name that DOES match uBO's devbuild regex, as upstream
          // intends. See tools/make-chromium-mv3-meta.py.
          if ( Number(m[1]) >= 500 ) {
              return manifest.version_name === undefined;
          }
          return typeof manifest.version_name === 'string' &&
                 /^\d+\.\d+\.\d+\D/.test(manifest.version_name);
      },
      'a 4-part version: a fork stable build (4th >=500) must carry NO version_name (Chrome shows the clean version; mv3-shims.js dodges the devbuild probe for the SW); an upstream beta (4th <500) must carry a version_name matching /^\\d+\\.\\d+\\.\\d+\\D/' ],
];

for ( const [ name, test, message ] of manifestChecks ) {
    if ( test() ) { pass(name); continue; }
    fail(name, message, 'see tools/make-chromium-mv3-meta.py');
}

// Every permission the port's own code paths depend on.
const REQUIRED_PERMISSIONS = [
    'alarms',               // mv3-shims.js keepalive watchdog
    'offscreen',            // Worker host + keepalive pings
    'scripting',            // executeScript/insertCSS/removeCSS shims, incl. scriptlets
    'storage',
    'tabs',
    'webNavigation',
    'webRequest',
    'webRequestBlocking',   // policy-installed only, but must be declared
];
const missingPerms = REQUIRED_PERMISSIONS.filter(
    p => Array.isArray(manifest.permissions) === false || manifest.permissions.includes(p) === false
);
if ( missingPerms.length !== 0 ) {
    fail('required-permissions', `missing permission(s): ${missingPerms.join(', ')}`,
        'API permissions come from platform/chromium/manifest.json plus platform/chromium-mv3/manifest.overlay.json');
} else {
    pass(`${REQUIRED_PERMISSIONS.length} required permissions declared`);
}

// `userScripts` was removed along with the code-string injection path that
// needed it: scriptlets are now carried as data and inserted through
// `chrome.scripting` (see the scriptlet checks below). The permission drags
// the per-extension "Allow user scripts" toggle behind it, which nothing can
// pre-grant -- re-adding it would resurrect a silent off-by-default state.
if ( Array.isArray(manifest.permissions) && manifest.permissions.includes('userScripts') ) {
    fail('userScripts-permission',
        'manifest declares the "userScripts" permission, but nothing uses it',
        'remove it from platform/chromium-mv3/manifest.overlay.json -- the scriptlet path runs on chrome.scripting only');
} else {
    pass('no vestigial "userScripts" permission');
}

// A version Chrome will accept: one to four dot-separated integers, each
// 0-65535. This is what update.xml advertises and what Chrome compares.
if ( /^\d+(\.\d+){0,3}$/.test(manifest.version || '') === false ) {
    fail('version-shape', `manifest version is not a legal Chrome version: ${manifest.version}`,
        'it comes verbatim from dist/version -- a release must be built from a tree whose dist/version is a release version');
} else if ( (manifest.version || '').split('.').some(n => Number(n) > 65535) ) {
    fail('version-range', `a version component exceeds 65535: ${manifest.version}`);
} else {
    pass(`version ${manifest.version}`);
}

/******************************************************************************/

section('manifest-referenced assets');

// Chrome refuses to LOAD the extension when a file named by certain manifest
// keys is missing (managed_schema, the default-locale messages), and silently
// drops a feature when others are (a missing content script disables all
// injection). REQUIRED_FILES above is a hand-curated floor; this instead
// follows the manifest itself, so a key that begins pointing somewhere new is
// covered without editing a list.
const referenced = new Map(); // package-relative path -> manifest key that named it

function refer(rel, whence) {
    if ( typeof rel !== 'string' || rel === '' ) { return; }
    // Manifest paths may be root-absolute ("/js/x.js") or relative ("js/x.js");
    // both resolve against the package root.
    referenced.set(rel.replace(/^\//, ''), whence);
}

refer(manifest.storage?.managed_schema, 'storage.managed_schema');
if ( typeof manifest.default_locale === 'string' ) {
    refer(`_locales/${manifest.default_locale}/messages.json`, 'default_locale');
}
for ( const cs of manifest.content_scripts || [] ) {
    for ( const js of cs.js || [] ) { refer(js, 'content_scripts[].js'); }
    for ( const css of cs.css || [] ) { refer(css, 'content_scripts[].css'); }
}
refer(manifest.action?.default_popup, 'action.default_popup');
refer(manifest.options_ui?.page, 'options_ui.page');
for ( const p of Object.values(manifest.action?.default_icon || {}) ) { refer(p, 'action.default_icon'); }
for ( const p of Object.values(manifest.icons || {}) ) { refer(p, 'icons'); }
refer(manifest.background?.service_worker, 'background.service_worker');

const missingRefs = [];
for ( const [ rel, whence ] of referenced ) {
    if ( existsPkg(rel) === false ) { missingRefs.push(`${rel} (${whence})`); }
}
if ( missingRefs.length !== 0 ) {
    fail('manifest-referenced-files',
        `manifest names ${missingRefs.length} file(s) absent from the package:\n  ${missingRefs.join('\n  ')}`,
        'Chrome refuses to load when managed_schema or the default-locale messages are missing, and silently drops injection when a content script is; check tools/copy-common-files.sh and tools/make-assets.sh');
} else {
    pass(`${referenced.size} manifest-referenced file(s) present`);
}

// web_accessible_resources are globs ("/web_accessible_resources/*"); assert the
// directory each glob roots at exists rather than trying to expand the glob.
for ( const entry of manifest.web_accessible_resources || [] ) {
    for ( const res of entry.resources || [] ) {
        const dir = res.replace(/^\//, '').replace(/\/?\*+.*$/, '');
        if ( dir === '' || existsPkg(dir) ) { continue; }
        warn('war-dir', `web_accessible_resources glob "${res}" roots at "${dir}", which is absent from the package`);
    }
}

// minimum_chrome_version is kept at 138 as a conservative floor: the port is
// only ever exercised against current Chrome, and 138 was the last value with
// a hard feature dependency (the userScripts "Allow user scripts" toggle of
// the old scriptlet path, since removed). With userScripts gone the true
// floor is lower -- `chrome.scripting` MAIN-world injection is Chrome 95+ --
// so if a lower floor is ever wanted, re-derive it from the APIs the shims
// actually call rather than lowering this number on its own.
const MIN_CHROME = 138;
const mcv = parseInt((manifest.minimum_chrome_version || '').split('.')[0], 10);
if ( Number.isNaN(mcv) ) {
    fail('minimum-chrome-version', 'minimum_chrome_version is missing or unparseable',
        `set it to at least ${MIN_CHROME} in platform/chromium-mv3/manifest.overlay.json`);
} else if ( mcv < MIN_CHROME ) {
    fail('minimum-chrome-version', `minimum_chrome_version ${manifest.minimum_chrome_version} is below ${MIN_CHROME}`,
        `raise it in platform/chromium-mv3/manifest.overlay.json`);
} else {
    pass(`minimum_chrome_version ${manifest.minimum_chrome_version}`);
}

/******************************************************************************/

section('service worker module graph');

// Walk every static import reachable from js/sw.js. Anything unresolved would
// abort service worker startup, and the extension would be completely dead.
const reStaticImport =
    /(?:^|\n)[ \t]*(?:import|export)[^;\n]*?from[ \t]+["']([^"']+)["']|(?:^|\n)[ \t]*import[ \t]+["']([^"']+)["']/g;

const swReachable = new Set();
{
    const missing = [];
    const stack = [ 'js/sw.js' ];
    while ( stack.length !== 0 ) {
        const rel = stack.pop();
        if ( swReachable.has(rel) ) { continue; }
        swReachable.add(rel);
        let src;
        try {
            src = readPkg(rel);
        } catch {
            continue;
        }
        reStaticImport.lastIndex = 0;
        let match;
        while ( (match = reStaticImport.exec(src)) !== null ) {
            const spec = match[1] || match[2];
            if ( spec.startsWith('.') === false ) { continue; }
            const next = path.posix.normalize(
                path.posix.join(path.posix.dirname(rel), spec)
            );
            if ( existsPkg(next) ) {
                stack.push(next);
            } else {
                missing.push(`${rel} -> ${spec}`);
            }
        }
    }
    for ( const entry of missing ) {
        fail('unresolved-import', `unresolved import: ${entry}`,
            'the build flattens src/js, platform/common, platform/chromium and platform/chromium-mv3 into js/ -- a new upstream subdirectory would break this');
    }
    if ( missing.length === 0 ) {
        pass(`${swReachable.size} modules reachable from js/sw.js, all resolvable`);
    }
}

// The shims must be in place before any uBO module evaluates.
{
    const sw = readPkg('js/sw.js');
    const shims = sw.indexOf('./mv3-shims.js');
    const start = sw.indexOf('./start.js');
    if ( shims === -1 || start === -1 || shims > start ) {
        fail('shim-ordering', 'js/sw.js must import ./mv3-shims.js before ./start.js',
            'module dependencies evaluate in import order; the shims install globals uBO reads at module scope');
    } else {
        pass('mv3-shims.js imported before start.js');
    }
}

// Dynamic import() is unconditionally forbidden in a ServiceWorkerGlobalScope
// (Blink: WorkerModulatorImpl::IsDynamicImportForbidden). Any reachable call
// site rejects at runtime, and uBO swallows those rejections.
// tools/patch-mv3-modules.mjs rewrites upstream's call sites at build time; this
// asserts that none survived, so a new one added upstream fails the build
// instead of regressing silently.
{
    // The port's own modules are skipped for the same reason the patcher skips
    // them: this scan is not comment- or string-aware, and those files discuss
    // the construct in prose and quote it in an error message.
    const PORT_OWN_MODULES = new Set([
        'js/sw.js',
        'js/mv3-shims.js',
        'js/mv3-post.js',
    ]);
    const offenders = [];
    for ( const rel of swReachable ) {
        if ( PORT_OWN_MODULES.has(rel) ) { continue; }
        let src;
        try {
            src = readPkg(rel);
        } catch {
            continue;
        }
        const lines = src.split('\n');
        for ( let i = 0; i < lines.length; i++ ) {
            const line = lines[i];
            if ( /(?:^|[^.\w$])import\s*\(/.test(line) === false ) { continue; }
            if ( /^\s*(?:\/\/|\*|\/\*)/.test(line) ) { continue; }
            offenders.push(`${rel}:${i+1}: ${line.trim()}`);
        }
    }
    if ( offenders.length !== 0 ) {
        fail('dynamic-import',
            `dynamic import() is forbidden in a service worker; ${offenders.length} surviving call site(s):\n` +
            offenders.map(o => `  ${o}`).join('\n'),
            'tools/patch-mv3-modules.mjs should have rewritten these -- check that its pattern still matches, and register the module in platform/chromium-mv3/mv3-post.js');
    } else {
        pass('no dynamic import() reachable from the service worker');
    }
}

// Top-level await is disallowed in a service worker as well: a module graph
// containing one fails registration outright, so the extension is dead. The
// scan is not parser-based. uBO indents function bodies, so a module-scope
// statement starts at column 0 -- except inside a column-0 async IIFE (the
// shape of start.js's launch sequence), whose body is skipped.
{
    const offenders = [];
    for ( const rel of swReachable ) {
        let src;
        try {
            src = readPkg(rel);
        } catch {
            continue;
        }
        const lines = src.split('\n');
        let inAsyncIIFE = false;
        for ( let i = 0; i < lines.length; i++ ) {
            const line = lines[i];
            if ( inAsyncIIFE ) {
                if ( /^\}\)\(\);?\s*$/.test(line) ) { inAsyncIIFE = false; }
                continue;
            }
            if ( /^\(async\b.*=>\s*\{\s*$/.test(line) ) {
                inAsyncIIFE = true;
                continue;
            }
            if ( /^[^\s/*]/.test(line) === false ) { continue; }
            if ( /\bawait\b/.test(line) === false ) { continue; }
            offenders.push(`${rel}:${i+1}: ${line.trim()}`);
        }
    }
    if ( offenders.length !== 0 ) {
        fail('top-level-await',
            `top-level await is forbidden in a service worker; ${offenders.length} module-scope use(s):\n` +
            offenders.map(o => `  ${o}`).join('\n'),
            'resolve it at build time in tools/patch-mv3-modules.mjs (see its js/publicsuffix.js transform); if the line is not really at module scope, refine this scan');
    } else {
        pass('no top-level await reachable from the service worker');
    }
}

// The rewrite is only useful if the substitute exists and is populated.
{
    const shims = readPkg('js/mv3-shims.js');
    const post = readPkg('js/mv3-post.js');
    const sw = readPkg('js/sw.js');
    if ( shims.includes('uBO_dynamicImport') === false ) {
        fail('dynamic-import-shim', 'js/mv3-shims.js does not define uBO_dynamicImport',
            'the patched call sites would throw "not a function"');
    } else if ( post.includes('uBO_registerStaticModules') === false ) {
        fail('dynamic-import-shim', 'js/mv3-post.js does not register any static module',
            'uBO_dynamicImport awaits registration and would hang forever');
    } else if ( sw.indexOf('./mv3-post.js') < sw.indexOf('./start.js') ) {
        fail('dynamic-import-shim', 'js/sw.js must import ./mv3-post.js after ./start.js',
            'mv3-post.js patches what uBO defines during its own evaluation');
    } else {
        pass('uBO_dynamicImport defined, populated, and ordered after start.js');
    }
}

/******************************************************************************/

section('upstream drift');

// mv3-shims.js fakes document.title so that src/js/i18n.js's background-process
// detection matches. If upstream changes that <title>, i18n.js takes the page
// branch, calls document.body.setAttribute() at module scope, and the service
// worker dies during evaluation -- a total failure, far from its cause.
{
    const backgroundHtml = readRepo('src/background.html');
    const shims = readRepo('platform/chromium-mv3/mv3-shims.js');
    const titleMatch = /<title>([^<]*)<\/title>/.exec(backgroundHtml);
    const title = titleMatch && titleMatch[1];
    if ( title === null ) {
        fail('background-title', 'no <title> found in src/background.html',
            'mv3-shims.js sets document.title to match it');
    } else if ( shims.includes(`'${title}'`) === false ) {
        fail('background-title',
            `src/background.html <title> is "${title}", which mv3-shims.js does not set`,
            'update the document.title value in platform/chromium-mv3/mv3-shims.js to match, and check src/js/i18n.js\'s isBackgroundProcess test');
    } else {
        pass(`background page title "${title}" matches the shim`);
    }

    // src/background.html is what sw.js replaces. It currently loads three
    // scripts; sw.js covers them via mv3-shims.js (lz4 + vapi) and start.js.
    // A fourth script added upstream would be silently dropped.
    const scripts = [ ...backgroundHtml.matchAll(/<script[^>]*\bsrc="([^"]+)"/g) ].map(m => m[1]);
    const KNOWN_BACKGROUND_SCRIPTS = [
        'lib/lz4/lz4-block-codec-any.js',
        'js/vapi.js',
        'js/start.js',
    ];
    const unexpected = scripts.filter(s => KNOWN_BACKGROUND_SCRIPTS.includes(s) === false);
    if ( unexpected.length !== 0 ) {
        fail('background-scripts',
            `src/background.html loads script(s) the service worker does not: ${unexpected.join(', ')}`,
            'teach platform/chromium-mv3/sw.js or mv3-shims.js about them, then add them to KNOWN_BACKGROUND_SCRIPTS here');
    } else {
        pass(`src/background.html loads only the ${scripts.length} known scripts`);
    }
}

// tools/make-chromium-mv3-meta.py transforms a known set of manifest keys. A
// new key upstream would pass through untransformed -- harmless for some,
// invalid or wrong under MV3 for others (background.scripts, a DNR ruleset,
// side_panel, ...).
{
    const mv2 = JSON.parse(readRepo('platform/chromium/manifest.json'));
    const KNOWN_MV2_KEYS = [
        'author', 'background', 'browser_action', 'commands', 'content_scripts',
        'content_security_policy', 'default_locale', 'description', 'icons',
        'incognito', 'manifest_version', 'minimum_chrome_version', 'name',
        'options_ui', 'permissions', 'short_name', 'storage', 'version',
        'web_accessible_resources',
    ];
    const unknown = Object.keys(mv2).filter(k => KNOWN_MV2_KEYS.includes(k) === false);
    if ( unknown.length !== 0 ) {
        fail('manifest-keys',
            `platform/chromium/manifest.json has key(s) the MV3 generator does not know about: ${unknown.join(', ')}`,
            'decide how each behaves under MV3 in tools/make-chromium-mv3-meta.py, then add it to KNOWN_MV2_KEYS here');
    } else {
        pass(`all ${Object.keys(mv2).length} upstream manifest keys are accounted for`);
    }

    // The whole reason this port exists: uBO's filtering needs blocking
    // webRequest, which MV3 grants only to policy-installed extensions.
    if ( (mv2.permissions || []).includes('webRequestBlocking') === false ) {
        fail('upstream-webrequestblocking',
            'platform/chromium/manifest.json no longer requests webRequestBlocking',
            'upstream may have moved to declarativeNetRequest; this port\'s premise needs re-examining');
    } else {
        pass('upstream still requests webRequestBlocking');
    }
}

// Scriptlet helper files all run in the `ISOLATED` world (`chrome.scripting`
// files), alongside `contentscript.js`. The cross-world state some of them
// read is written there by the injection func in mv3-shims.js:
// `self.uBO_bcSecret` by the scriptlet->logger relay (read by
// `scriptlet-loglevel-*.js`), and `self.vapiScripting` by the
// once-per-document guard, as upstream's Chromium `vapi-scripting.js` wrapper
// does. The scriptlets themselves run through the two generated libraries:
// the isolated-world set from a stash at `self.uBO_mv3IsolatedLaunch`, and the
// main-world set from a launch record the func hands over through a
// synchronous CustomEvent handshake -- a fixed-name 'uBOmv3MainReady' event
// whose answer (carrying the record as a structured-cloned detail on an
// unguessable event id) is the only state that crosses from the isolated world
// into the page. Both libraries are file-class injections, which run
// CSP-exempt in their worlds; no `<script>` element is ever created, because
// every world MV3 offers governs element creation with some CSP (the page's
// from MAIN, the extension's own from ISOLATED) -- MV2's element exemption
// died with tabs.executeScript.
//
// This check pins that whole shape: the relay, guard, launch-record handshake
// and stash all live inside the single `prepareScriptletInjection` func;
// mv3-shims.js contains exactly one `world:'MAIN'` occurrence (the mainworld
// library file call) and no `createElement` at all; mv3-post.js drives it per
// committed frame; both libraries exist, carry their halves of the protocol,
// and define the dependency every scriptlet shares; and no
// `chrome.userScripts` call survived anywhere -- the permission is no longer
// declared, so any surviving call would throw.
{
    const shims = readRepo('platform/chromium-mv3/mv3-shims.js');
    const post = readRepo('platform/chromium-mv3/mv3-post.js');
    const problems = [];
    // The single injection func: everything from its declaration to
    // `injectScriptlets` is its region, and every world-touching piece must be
    // in it.
    const funcRegion = /const prepareScriptletInjection = \([\s\S]*?\nconst injectScriptlets/.exec(shims);
    if ( funcRegion === null ) {
        problems.push('mv3-shims.js: cannot locate the prepareScriptletInjection func');
    } else {
        const region = funcRegion[0];
        const inFunc = [
            [ /new self\.BroadcastChannel\(name\)/, 'the scriptlet->logger relay' ],
            [ /if \( self\.vapiScripting \) \{ return false; \}/, 'the once-per-document guard' ],
            [ /self\.vapiScripting = true;/, 'the once-per-document marker' ],
            [ /addEventListener\('uBOmv3MainReady'/, 'the CustomEvent ready-listener for the MAIN-world library' ],
            [ /new CustomEvent\(dataId, \{ detail: record \}\)/, 'the MAIN-world launch-record data event' ],
            [ /self\.uBO_mv3IsolatedLaunch\s*=\s*\{ globals, args, calls \}/, 'the isolated-world call stash' ],
        ];
        for ( const [ re, what ] of inFunc ) {
            if ( re.test(region) ) { continue; }
            problems.push(`mv3-shims.js: ${what} is no longer inside the ISOLATED-world injection func`);
        }
    }
    // Line-anchored so the design comment's prose mentions do not count:
    // the one real occurrence is the library file call's `world:` property.
    if ( (shims.match(/^\s*world:\s*'MAIN',/gm) || []).length !== 1 ) {
        problems.push("mv3-shims.js must contain exactly one world:'MAIN' injection -- the MAIN-world library files call, which runs CSP-exempt in the page");
    }
    if ( /scriptletShards/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer imports the scriptlet shard manifest');
    }
    if ( /libraryFilesFor/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer computes a per-navigation shard file set (libraryFilesFor)');
    }
    // The library injection must bind to the prepared DOCUMENT (documentId),
    // not the frame -- a frame can navigate between the two chrome.scripting
    // round trips, and a frameId would then target the new page. This is a
    // wiring check: it pins the code shape, not the runtime behavior.
    if ( /documentIds/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer targets the scriptlet library injection by documentIds: a frame navigating between the prepare and library round trips could receive the injection into the wrong document');
    }
    if ( /createElement\('script'\)/.test(shims) ) {
        problems.push("mv3-shims.js creates a <script> element: element creation is CSP-governed in every MV3 world, and MV2's element exemption died with tabs.executeScript -- launch the libraries through DOM data instead");
    }
    if ( /isolatedWorld/.test(shims) ) {
        problems.push('mv3-shims.js references isolatedWorld: the isolated-world payload must be executed in the ISOLATED world through the library, never embedded in the MAIN-world launch record');
    }
    if ( /chrome\.userScripts\./.test(shims) ) {
        problems.push('mv3-shims.js still calls chrome.userScripts, but the permission is no longer declared');
    }
    if ( /chrome\.userScripts\./.test(post) ) {
        problems.push('mv3-post.js still calls chrome.userScripts, but the permission is no longer declared');
    }
    if ( existsPkg('js/mv3-scriptlet-shards.js') === false ) {
        problems.push('js/mv3-scriptlet-shards.js (the shard manifest) is missing from the package');
    }
    if ( /export \{ injectScriptlets as mv3InjectScriptlets \}/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer exports the structured injector mv3-post.js calls');
    }
    if ( /mv3InjectScriptlets\(\{/.test(post) === false ) {
        problems.push('mv3-post.js no longer injects through mv3InjectScriptlets()');
    }
    if ( /frameManager\.addListener\(/.test(post) === false ||
         /tabs\.onCommittedHandler = function/.test(post) === false ) {
        problems.push('mv3-post.js no longer supports both frame-manager and legacy committed-frame triggers');
    }
    if ( problems.length !== 0 ) {
        fail('scriptlet-bridge', problems.join('\n'),
            'reconcile platform/chromium-mv3/mv3-shims.js, mv3-post.js and tools/patch-mv3-modules.mjs with the scriptlet injection design in docs/mv3-deployment.md');
    } else {
        pass('scriptlet bridge intact: relay, guards, launch records and the sharded libraries wired, one MAIN-world injection call, no element creation');
    }
}

// The sharded scriptlet libraries: manifest consistency, the cross-file
// protocol, the core/heavy shared split, and the byte budgets. The manifest
// is generated data, so it cannot be pinned to fixed content -- instead
// every invariant the injection protocol depends on is re-derived here,
// independently of the generator:
//
// - every function of each world's closure is mapped to exactly one file,
//   and that file actually declares it;
// - the shared and launch files exist for both worlds and carry their
//   halves of the protocol (launch-record parse/consume, registry
//   install/delete, interned-argument resolution);
// - no shard references a function that is defined neither in itself nor
//   in one of its world's shared files: scriptlet sources call
//   dependencies by bare name, nothing is a global, so such a reference
//   would throw ReferenceError at call time (references out of the shared
//   files themselves resolve through the registry destructure, which the
//   check accounts for);
// - the main-world shared split: the manifest's heavy.neededBy list is
//   re-derived from the resource table (each root's dependency tree) and
//   must match exactly -- too small and a navigation injects shards that
//   reference functions nobody registered; too large and the optimization
//   silently stops saving bytes;
// - every generated file is an IIFE, so no declaration leaks into the
//   injected world;
// - byte budgets: the audit target is that a typical 1-3-scriptlet
//   navigation injects well under 40 KB per world, so the core shared file
//   plus the largest shard plus the launcher must stay under it, with the
//   heavy shared file (paid only by the navigations that need it) and each
//   single file under their own ceilings.
{
    const problems = [];
    let shardsModule;
    let resources;
    try {
        shardsModule = await import(pathToFileURL(
            path.join(pkgDir, 'js/mv3-scriptlet-shards.js')
        ).href);
    } catch (ex) {
        problems.push(`cannot import js/mv3-scriptlet-shards.js: ${ex.message}`);
    }
    try {
        resources = await import(pathToFileURL(
            path.join(pkgDir, 'js/resources/scriptlets.js')
        ).href);
    } catch (ex) {
        problems.push(`cannot import js/resources/scriptlets.js: ${ex.message}`);
    }
    if ( shardsModule?.scriptletShards !== undefined && Array.isArray(resources?.builtinScriptlets) ) {
        const manifest = shardsModule.scriptletShards;
        const byName = new Map(resources.builtinScriptlets.map(e => [ e.name, e ]));
        const closureOf = world => {
            const closure = [], seen = new Set();
            const visit = name => {
                if ( seen.has(name) ) { return; }
                seen.add(name);
                const entry = byName.get(name);
                if ( entry === undefined || typeof entry.fn !== 'function' ) { return; }
                closure.push(entry);
                for ( const dep of entry.dependencies || [] ) { visit(dep); }
            };
            for ( const entry of resources.builtinScriptlets ) {
                if ( typeof entry.fn !== 'function' ) { continue; }
                if ( world === 'ISOLATED' ? entry.world !== 'ISOLATED' : entry.world === 'ISOLATED' ) {
                    continue;
                }
                visit(entry.name);
            }
            return closure;
        };
        const SHARD_LIB_BUDGET = 40 * 1024;   // core shared + largest shard + launch
        const SHARD_FILE_BUDGET = 48 * 1024;  // any single shard or launch file
        const SHARED_FILE_BUDGET = 16 * 1024; // the always-injected (core) shared file
        const HEAVY_FILE_BUDGET = 64 * 1024;  // the needed-when-called shared file
        const WORLD_FILE_BUDGET = 384 * 1024; // all of a world's files (worst case)
        for ( const [ world, section, key ] of [
            [ 'ISOLATED', manifest.isolated, 'isolated' ],
            [ 'MAIN', manifest.main, 'main' ],
        ] ) {
            const label = world === 'ISOLATED' ? 'isolated-world' : 'main-world';
            if ( section instanceof Object === false ) {
                problems.push(`the shard manifest has no "${key}" section`);
                continue;
            }
            const closure = closureOf(world);
            const fnNames = new Set(closure.map(e => e.fn.name));
            const manifestNames = new Set(Object.keys(section.fns || {}));
            for ( const name of fnNames ) {
                if ( manifestNames.has(name) ) { continue; }
                problems.push(`${label}: function ${name} is in the world's closure but not in the shard manifest`);
            }
            for ( const name of manifestNames ) {
                if ( fnNames.has(name) ) { continue; }
                problems.push(`${label}: function ${name} is in the shard manifest but not in the world's closure`);
            }
            // Gather the world's files once; verify each declared function
            // is declared by the file the manifest points at.
            const contents = new Map(); // file -> source
            const readFile = file => {
                if ( contents.has(file) === false ) {
                    contents.set(file, existsPkg(file) ? readPkg(file) : '');
                }
                return contents.get(file);
            };
            const heavyFile = section.heavy instanceof Object &&
                typeof section.heavy.file === 'string'
                ? section.heavy.file
                : undefined;
            if ( section.heavy instanceof Object && heavyFile === undefined ) {
                problems.push(`${label}: the manifest has a heavy section with no file`);
            }
            for ( const file of [
                section.shared, section.launch,
                ...(heavyFile !== undefined ? [ heavyFile ] : []),
                ...Object.values(section.fns || {}),
            ] ) {
                if ( typeof file !== 'string' || file === '' ) {
                    problems.push(`${label}: the manifest names a non-file: ${file}`);
                    continue;
                }
                if ( existsPkg(file) === false ) {
                    problems.push(`${label}: the manifest names a missing file: ${file}`);
                    continue;
                }
                readFile(file);
                if ( /^\(function\(\) \{/m.test(contents.get(file)) === false ) {
                    problems.push(`${label}: ${file} is not wrapped in an IIFE -- its declarations would leak into the injected world`);
                }
            }
            // What each file actually declares, plus the names it
            // destructures out of the registry (those resolve through the
            // file's own closure, so a bare-name reference to them is
            // sound). Cross-shard functions below the sharing threshold
            // are deliberately duplicated, so a name can be declared by
            // several shard files; the manifest maps each name to one of
            // them, and any one suffices for dispatch.
            const reDeclOf = name => new RegExp(
                `^(?:async\\s+function|function)\\s+${name}\\s*\\(` +
                `|^class\\s+${name}(?:\\s|\\{|extends)` +
                `|^(?:const|let|var)\\s+${name}\\s*=\\s*(?:async\\s+)?` +
                `(?:function\\b|\\(|[A-Za-z_$][\\w$]*\\s*=>)`, 'm'
            );
            const declaredOf = new Map(); // file -> Set<fnName>
            for ( const [ file, source ] of contents ) {
                const declared = new Set();
                for ( const name of fnNames ) {
                    if ( reDeclOf(name).test(source) ) { declared.add(name); }
                }
                for ( const match of source.matchAll(/const \{ ([\w$, ]+) \} = self\.uBO_mv3Lib/g) ) {
                    for ( const name of match[1].split(',') ) {
                        declared.add(name.trim());
                    }
                }
                declaredOf.set(file, declared);
            }
            for ( const [ fnName, file ] of Object.entries(section.fns || {}) ) {
                if ( (declaredOf.get(file) || new Set()).has(fnName) ) { continue; }
                problems.push(`${label}: the manifest maps ${fnName} to ${file}, which does not declare it`);
            }
            // The cross-file protocol: a bare-name reference out of a
            // shard must resolve in the same file or in a shared file
            // (core or heavy); a bare-name reference out of the heavy file
            // must resolve in itself or the core file. The launcher
            // dispatches through the registry and references nothing by
            // bare name.
            const sharedDeclared = new Set([
                ...(declaredOf.get(section.shared) || new Set()),
                ...(heavyFile !== undefined ? (declaredOf.get(heavyFile) || new Set()) : new Set()),
            ]);
            for ( const [ file, source ] of contents ) {
                if ( file === section.launch || file === section.shared ) { continue; }
                const declared = declaredOf.get(file) || new Set();
                const pool = file === heavyFile
                    ? new Set([ ...declared, ...(declaredOf.get(section.shared) || new Set()) ])
                    : new Set([ ...declared, ...sharedDeclared ]);
                for ( const name of fnNames ) {
                    if ( pool.has(name) ) { continue; }
                    if ( new RegExp(`\\b${name}\\b`).test(source) === false ) { continue; }
                    problems.push(`${label}: ${file} references ${name}, which resolves in neither it nor the shared files -- the call would throw ReferenceError`);
                }
            }
            // The protocol halves.
            const launchSrc = contents.get(section.launch) || '';
            const sharedSrc = contents.get(section.shared) || '';
            if ( /argIndices\.map\(i => args\[i\]\)/.test(launchSrc) === false ) {
                problems.push(`${label}: the launcher no longer resolves the interned-argument indices (must stay in lockstep with internScriptletArgs in mv3-post.js)`);
            }
            if ( launchSrc.includes('delete self.uBO_mv3Lib;') === false ) {
                problems.push(`${label}: the launcher no longer deletes the transient registry`);
            }
            if ( sharedSrc.includes('self.uBO_mv3Lib.launch = ') === false ) {
                problems.push(`${label}: the shared file no longer parses the launch record onto the registry`);
            }
            if ( sharedSrc.includes('const scriptletGlobals = ') === false ) {
                problems.push(`${label}: the shared file no longer declares the per-document scriptletGlobals closure variable`);
            }
            if ( world === 'MAIN' ) {
                if ( /safeDispatchEvent\.call\(self, new SafeCustomEvent\('uBOmv3MainReady'/.test(sharedSrc) === false ) {
                    problems.push('main-world: the shared file no longer initiates the launch-record handshake through pristine event globals');
                }
                if ( /self\.uBO_mv3Lib\.launch = ev\.detail;/.test(sharedSrc) === false ) {
                    problems.push('main-world: the shared file no longer receives the launch record as a CustomEvent detail');
                }
                if ( /SafeCustomEvent = CustomEvent;/.test(sharedSrc) === false ) {
                    problems.push('main-world: the shared file no longer captures the event globals from the pristine prototypes before page scripts can poison them');
                }
                if ( /dataset\.uBOmv3Main/.test(sharedSrc + launchSrc) === true ) {
                    problems.push('main-world: the DOM dataset launch record survived; the CustomEvent channel replaced it');
                }
            } else {
                if ( launchSrc.includes('self.uBO_mv3IsolatedLaunch = undefined;') === false ) {
                    problems.push('isolated-world: the launcher no longer consumes the uBO_mv3IsolatedLaunch stash');
                }
                if ( sharedSrc.includes('self.uBO_mv3IsolatedLaunch') === false ) {
                    problems.push('isolated-world: the shared file no longer reads the uBO_mv3IsolatedLaunch stash');
                }
            }
            // The core/heavy split, re-derived from the resource table: the
            // roots of this world (its callable scriptlets), each root's
            // dependency tree (declared dependencies plus bare-name
            // references, transitively -- the same over-approximation the
            // generator uses), and the heavy membership from the manifest.
            // heavy.neededBy must be exactly the roots whose trees touch
            // the heavy half.
            if ( heavyFile !== undefined ) {
                const rootEntries = closure
                    .filter(e => world === 'ISOLATED' ? e.world === 'ISOLATED' : e.world !== 'ISOLATED');
                const entryOfFn = new Map(closure.map(e => [ e.fn.name, e ]));
                const srcOfFn = new Map(closure.map(e => [ e.fn.name, e.fn.toString() ]));
                const reAnyFn = new RegExp(`\\b(${[ ...fnNames ].join('|')})\\b`, 'g');
                const refsOf = new Map(); // fnName -> Set<fnName>
                for ( const fnName of fnNames ) {
                    const out = new Set();
                    let match;
                    reAnyFn.lastIndex = 0;
                    while ( (match = reAnyFn.exec(srcOfFn.get(fnName))) !== null ) {
                        if ( match[1] !== fnName ) { out.add(match[1]); }
                    }
                    refsOf.set(fnName, out);
                }
                const treeOfFn = fnName => {
                    const tree = new Set();
                    const stack = [ fnName ];
                    while ( stack.length !== 0 ) {
                        const name = stack.pop();
                        if ( tree.has(name) ) { continue; }
                        tree.add(name);
                        const entry = entryOfFn.get(name);
                        if ( entry === undefined ) { continue; }
                        for ( const dep of entry.dependencies || [] ) {
                            const depEntry = byName.get(dep);
                            if ( depEntry !== undefined ) { stack.push(depEntry.fn.name); }
                        }
                        for ( const ref of refsOf.get(name) || [] ) { stack.push(ref); }
                    }
                    return tree;
                };
                const heavyFns = new Set(
                    Object.entries(section.fns || {})
                        .filter(([ , file ]) => file === heavyFile)
                        .map(([ fnName ]) => fnName)
                );
                if ( heavyFns.size === 0 ) {
                    problems.push(`${label}: the manifest names a heavy file but maps no function to it`);
                }
                const expected = rootEntries
                    .map(e => e.fn.name)
                    .filter(fnName => {
                        const tree = treeOfFn(fnName);
                        return [ ...heavyFns ].some(h => tree.has(h));
                    })
                    .sort();
                const actual = Array.isArray(section.heavy.neededBy)
                    ? [ ...section.heavy.neededBy ].sort()
                    : [];
                if ( JSON.stringify(expected) !== JSON.stringify(actual) ) {
                    problems.push(`${label}: heavy.neededBy does not match the dependency trees re-derived from the resource table (${actual.length} listed, ${expected.length} expected) -- too small and shards reference unregistered functions, too large and the split saves nothing`);
                }
                // The core half must be closed: it may not reference
                // anything from the heavy half (it is injected without it).
                for ( const fnName of heavyFns ) {
                    if ( new RegExp(`\\b${fnName}\\b`).test(sharedSrc) === false ) { continue; }
                    problems.push(`${label}: the core shared file references ${fnName}, which lives in the heavy half it is injected without`);
                }
                const heavySrc = contents.get(heavyFile) || '';
                if ( /Object\.assign\(self\.uBO_mv3Lib/.test(heavySrc) === false ) {
                    problems.push(`${label}: the heavy shared file does not register its functions on the transient registry`);
                }
                if ( heavySrc.includes('const scriptletGlobals = ') === false ) {
                    problems.push(`${label}: the heavy shared file no longer declares the per-document scriptletGlobals closure variable`);
                }
            }
            // Byte budgets.
            const sizeOf = file => typeof file === 'string' && existsPkg(file)
                ? fs.statSync(path.join(pkgDir, file)).size
                : 0;
            const shardFiles = [ ...contents.keys() ]
                .filter(file => file !== section.shared && file !== section.launch && file !== heavyFile);
            const sharedBytes = sizeOf(section.shared);
            const heavyBytes = heavyFile !== undefined ? sizeOf(heavyFile) : 0;
            const launchBytes = sizeOf(section.launch);
            const largestShard = shardFiles.reduce(
                (max, file) => Math.max(max, sizeOf(file)), 0
            );
            const worldBytes = [ ...contents.keys() ].reduce(
                (sum, file) => sum + sizeOf(file), 0
            );
            if ( sharedBytes + largestShard + launchBytes > SHARD_LIB_BUDGET ) {
                problems.push(`${label}: core shared (${sharedBytes}) + largest shard (${largestShard}) + launch (${launchBytes}) exceeds the ${SHARD_LIB_BUDGET}-byte typical-navigation budget -- retune SCRIPTLET_SHARDING in tools/patch-mv3-modules.mjs`);
            }
            if ( sharedBytes > SHARED_FILE_BUDGET ) {
                problems.push(`${label}: the (core) shared file is ${sharedBytes} bytes (max ${SHARED_FILE_BUDGET})`);
            }
            if ( heavyBytes > HEAVY_FILE_BUDGET ) {
                problems.push(`${label}: the heavy shared file is ${heavyBytes} bytes (max ${HEAVY_FILE_BUDGET})`);
            }
            for ( const file of [ ...contents.keys() ] ) {
                if ( file === section.shared || file === heavyFile ) { continue; }
                if ( sizeOf(file) <= SHARD_FILE_BUDGET ) { continue; }
                problems.push(`${label}: ${file} is ${sizeOf(file)} bytes (max ${SHARD_FILE_BUDGET})`);
            }
            if ( worldBytes > WORLD_FILE_BUDGET ) {
                problems.push(`${label}: all library files total ${worldBytes} bytes (max ${WORLD_FILE_BUDGET} for the worst-case navigation)`);
            }
            // Shard naming: the shims sort the files array by name, so the
            // two-digit suffix must stay zero-padded and unique.
            for ( const file of shardFiles ) {
                if ( /^js\/mv3-(scriptlet|mainworld)-library-\d{2}\.js$/.test(file) === false ) {
                    problems.push(`${label}: unexpected shard file name: ${file}`);
                }
            }
        }
    } else {
        // The imports above succeeded but an expected export is absent or
        // not the expected type: that is exactly the drift this check exists
        // to catch, so report it rather than falling through to a pass. (A
        // failed import was already recorded above; guard against
        // double-reporting it here.)
        if ( shardsModule !== undefined && shardsModule.scriptletShards === undefined ) {
            problems.push('js/mv3-scriptlet-shards.js no longer exports scriptletShards');
        }
        if ( resources !== undefined && Array.isArray(resources.builtinScriptlets) === false ) {
            problems.push('js/resources/scriptlets.js no longer exports builtinScriptlets as an array');
        }
    }
    if ( problems.length !== 0 ) {
        fail('scriptlet-shards', problems.join('\n'),
            'see the sharded-library generator in tools/patch-mv3-modules.mjs and libraryFilesFor() in platform/chromium-mv3/mv3-shims.js');
    } else {
        pass('scriptlet shards: manifest consistent, cross-file references resolve, protocol halves intact, byte budgets met');
    }
}

// The scriptlet injection (upstream's registration -> platform/chromium-mv3/
// vapi-scripting.js -> mv3-post.js per committed frame -> mv3-shims.js -> the
// ISOLATED + MAIN libraries) rests on a handful of upstream shapes. Each is
// cheap to assert and expensive to debug: break one and every `+js()` filter
// silently does nothing, injects where upstream would not (or the reverse),
// or its log lines stop reaching the logger.
{
    const engine = readRepo('src/js/scriptlet-filtering.js');
    const explicitStart = /await scripting\.start\(/.test(engine);
    const perHostname = explicitStart || /scripting\.onGetContentScripts\(/.test(engine);
    const separateGlobals = /const scriptletGlobals = \{/.test(engine);
    const exactFirstPartyRules = /topFrameRulesMatcher\(new Set\(/.test(engine);
    const hasFrameManager = /import \* as frameManager from '\.\/vapi-contexts\.js';/.test(readRepo('platform/chromium/vapi-scripting.js'));
    const checks = [
        // The registration API this port's vapi-scripting.js stands in for,
        // and what it reads out of the registration.
        [ 'src/js/scriptlet-filtering.js', /import \* as scripting from '\.\/vapi-scripting\.js';/,
          'scriptlet-filtering.js no longer registers through vapi-scripting.js, which platform/chromium-mv3/vapi-scripting.js replaces' ],
        ...(perHostname ? [
            ...(explicitStart ? [
                [ 'src/js/scriptlet-filtering.js', /await scripting\.start\(\(\.\.\.args\) =>\s*this\.getContentScripts\(\.\.\.args\)\s*\);\s*this\.#startListening\(\);/,
                  'scriptlet startup no longer registers its provider and change listeners' ],
                [ 'src/js/start.js', /await scriptletFilteringEngine\.start\(\);/,
                  'startup no longer starts the scriptlet engine' ],
            ] : [
                [ 'src/js/scriptlet-filtering.js', /scripting\.onGetContentScripts\(\s*scriptletFilteringEngine\.getContentScripts\.bind\(scriptletFilteringEngine\)\s*\);/,
                  'the per-hostname scriptlet provider changed' ],
            ]),
            [ 'src/js/scriptlet-filtering.js', separateGlobals
                ? /getContentScripts\(url, options = \{\}\) \{[\s\S]*?return out;\s*\}/
                : /getContentScripts\(url\) \{[\s\S]*?return options;\s*\}/,
              'the per-hostname provider no longer returns its options' ],
            [ 'src/js/scriptlet-filtering.js', /case 'filteringBehaviorChanged':\s*scripting\.reset\(\);/,
              'filteringBehaviorChanged no longer invalidates cached scriptlet globals' ],
            [ 'platform/chromium/vapi-scripting.js', hasFrameManager
                ? /frameManager\.addListener\(\(type, details\) => \{\s*if \( type !== 'frame-committed' \) \{ return; \}\s*onCommitted\(details\);/
                : /browser\.webNavigation\.onCommitted\.addListener\(onCommitted\);/,
              'the per-hostname Chromium injector no longer runs on committed frames' ],
            [ 'platform/chromium/vapi-scripting.js', hasFrameManager
                ? /if \( frameId !== 0 && frameManager\.isHTTP\(url\) === false \) \{\s*url = frameManager\.getEffectiveURL\(tabId, frameId\);/
                : /if \( frameId !== 0 && (?:url\.startsWith\('about:'\)|reIsHTTP\.test\(url\) === false) \) \{\s*url = getEffectiveURL\(tabId, frameId\);/,
              'the per-hostname Chromium injector changed non-network frame resolution' ],
            [ 'platform/chromium/vapi-scripting.js', /const hostname = hostnameFromURI\(url\);\s*if \( hostname === '' \) \{ return; \}/,
              'the per-hostname Chromium injector changed its hostname guard' ],
        ] : [
            [ 'src/js/scriptlet-filtering.js', /return scripting\.registerContentScripts\(options\);/,
              'scriptlet-filtering.js no longer hands its registration to scripting.registerContentScripts(options)' ],
            [ 'src/js/scriptlet-filtering.js', /case 'filteringBehaviorChanged':\s*this\.registerContentScripts\(\);/,
              'filteringBehaviorChanged no longer re-registers scriptlets' ],
            [ 'platform/chromium/vapi-scripting.js', /browser\.webNavigation\.onCommitted\.addListener\(details => \{\s*if \( \/\^https\?:\|\^about:\/\.test\(details\.url\) === false \) \{ return; \}/,
              'the Chromium injector changed its committed-frame trigger' ],
            [ 'platform/chromium/vapi-scripting.js', /const tabs = await vAPI\.tabs\.query\(\{ url: '<all_urls>' \}\);/,
              'the Chromium injector changed its launch sweep' ],
        ]),
        // Upstream 73ef1b23f removed the unused resource origin/secret from
        // globals. Keep accepting the legacy pair, but do not require the
        // adapter to restore values upstream deliberately stopped exposing.
        [ 'src/js/scriptlet-filtering.js', separateGlobals
            ? /const scriptletGlobals = \{\s*(?:warOrigin: this\.warOrigin,\s*warSecret: this\.warSecret,\s*)?\};[\s\S]*?const out = \{ hostname, scriptletGlobals \};/
            : /scriptletGlobals: \{\s*warOrigin: this\.warOrigin,\s*warSecret: this\.warSecret,\s*\},/,
          'the registration no longer carries the supported scriptletGlobals object, which vapi-scripting.js keeps for the injection' ],
        [ 'src/js/scriptlet-filtering.js', separateGlobals
            ? /scriptletGlobals\.bcSecret = vAPI\.generateSecret\(3\);/
            : /options\.scriptletGlobals\.bcSecret = vAPI\.generateSecret\(3\);/,
          'the logger secret is no longer carried in scriptletGlobals, so mv3-post.js can no longer hand it to the relay' ],
        // Upstream's early bailouts, which mv3-post.js re-applies: exactly
        // isTrustedContext (+ the matcher it is handed) and
        // topFrameRulesMatcher. A third one appearing is a new bailout the
        // port does not apply.
        [ 'src/js/scriptlet-filtering.js', /const earlyBailoutCode = \[\s*isTrustedContext\.toString\(\),[^\]]*?trustedSiteMatcher\.match\.toString\(\)/,
          'the trusted-site early bailout changed shape; reconcile injectFrameScriptlets() in mv3-post.js' ],
        [ 'src/js/scriptlet-filtering.js', /export1stPartyRules\(\)\.filter\(a =>\s*a\[1\] !== 'behind-the-scene'\s*\)/,
          'the first-party firewall-rule snapshot changed; reconcile topFrameRulesBailout() in mv3-post.js' ],
        [ 'src/js/dynamic-net-filtering.js', exactFirstPartyRules
            ? /export1stPartyRules\(\) \{[\s\S]*?if \( value !== 0b10 \) \{ continue; \}[\s\S]*?if \( src === '\*' \|\| src !== des \) \{ continue; \}\s*out\.push\(src\);/
            : /export1stPartyRules\(\) \{[\s\S]*?if \( match\[1\] !== match\[2\] && match\[2\] !== '\*' \) \{ continue; \}[\s\S]*?out\.push\(\[ match\[1\], value === 2 \]\);/,
          'the first-party firewall-rule export changed; reconcile topFrameRulesBailout() in mv3-post.js' ],
        [ 'src/js/scriptlet-filtering.js', exactFirstPartyRules
            ? /return rules\.has\(topurl\.hostname\);[\s\S]*?topFrameRulesMatcher\(new Set\(/
            : /if \( typeof value === 'boolean' \) \{ return value; \}[\s\S]*?return rules\.get\('\*'\) === true;[\s\S]*?topFrameRulesMatcher\(new Map\(/,
          'topFrameRulesMatcher changed its matching rules; reconcile topFrameRulesBailout() in mv3-post.js' ],
        // Upstream 97889a567 uses optional chaining and permits only logger
        // messages. Accept the equivalent legacy probe for stable releases;
        // test-mv3-scriptlet-injection.mjs checks the MV3 relay's message guard.
        [ 'src/js/scriptlet-filtering.js', /if \( (?:self\.vAPI\?\.messaging|self\.vAPI\s*&&\s*self\.vAPI\.messaging) \) \{/,
          'the scriptlet->logger relay no longer probes self.vAPI.messaging, which the ISOLATED-world relay in mv3-shims.js mirrors' ],
        [ 'src/js/scriptlet-filtering.js', /vAPI\.messaging\.send\(\s*'contentscript'/,
          'the relay no longer sends on the "contentscript" channel, which the ISOLATED-world relay in mv3-shims.js forwards to' ],
        [ 'src/js/scriptlet-filtering.js', /bcSecret\.postMessage\('iamready!'\)/,
          'the relay handshake changed; the order-proof buffering the ISOLATED-world relay relies on may no longer hold' ],
        [ 'src/js/messaging.js', /name:\s*'contentscript',\s*listener:/,
          'the "contentscript" message channel is gone or renamed' ],
        // How upstream's Chromium flavor decides where and when to inject,
        // which mv3-post.js reproduces.
        [ 'platform/chromium/vapi-scripting.js', /if \( self\.vapiScripting \) \{ return 0; \}/,
          'the Chromium injector no longer guards on self.vapiScripting, which prepareScriptletInjection in mv3-shims.js mirrors' ],
        // What the per-frame resolution in mv3-post.js reads.
        [ 'src/js/redirect-engine.js', /js: entry\.toContent\(\),\s*world: entry\.world,\s*dependencies: entry\.dependencies\.slice\(\),\s*priority: entry\.priority \?\? 0,/,
          'redirectEngine.contentFromName() no longer returns { js, world, dependencies, priority }, which scriptletCallsFromTokens() in mv3-post.js reads' ],
        [ 'src/js/scriptlet-filtering-core.js', /this\.scriptletDB = new StaticExtFilteringHostnameDB\(\);/,
          'the core engine no longer keeps its filters in scriptletDB, which collectScriptletTokens() in mv3-post.js queries' ],
        ...(hasFrameManager ? [
            [ 'platform/common/vapi-contexts.js', /function onCommitted\(details\) \{[\s\S]*?addFrame\(details\);\s*for \( const listener of listeners \) \{\s*listener\('frame-committed', details\);/,
              'the frame manager no longer records committed frames before notifying listeners' ],
            [ 'platform/common/vapi-contexts.js', /frameDict\.set\(frameId, \{\s*frameId,\s*parentId: details\.parentFrameId \?\? -1,\s*url,/,
              'the frame manager changed its frame URL/parent records' ],
            [ 'platform/common/vapi-contexts.js', /export const tabDict = new Map\(\);/,
              'the frame manager no longer exports its tab/frame dictionary' ],
            [ 'src/js/tab.js', /case 'frame-committed': \{\s*if \( details\.frameId !== 0 \) \{ break; \}\s*(?:const pageStore = )?µb\.bindTabToPageStore\(tabId, 'tabCommitted', details\);/,
              'committed top-level frames no longer create their page store' ],
        ] : [
            [ 'platform/common/vapi-background.js', /onCommittedHandler\(details\) \{\s*details\.url = this\.sanitizeURL\(details\.url\);\s*this\.onNavigation\(details\);/,
              'vAPI.Tabs.onCommittedHandler no longer forwards to onNavigation, so the frame is not in its page store when mv3-post.js injects' ],
            [ 'src/js/tab.js', /pageStore\.setFrameURL\(details\);\s*\}/,
              'tab.js onNavigation no longer records the committed frame in its page store, which ancestor (>>) scriptlet filters need' ],
            [ 'src/js/pagestore.js', /getFrameStore\(frameId\) \{\s*return this\.frames\.get\(frameId\) \|\| null;/,
              'PageStore.getFrameStore() no longer returns the frame or null' ],
            [ 'src/js/pagestore.js', /this\.rawURL = url;/,
              'FrameStore no longer records rawURL for non-network frame resolution' ],
            [ 'src/js/pagestore.js', /this\.parentId = parentId;/,
              'FrameStore no longer records parentId for non-network frame resolution' ],
        ]),
        [ 'src/js/pagestore.js', /isTrusted\(\) \{/,
          'PageStore.isTrusted() is gone' ],
        [ 'src/js/pagestore.js', hasFrameManager
            ? /const topURL = frameManager\.getTopURL\(tabId\);\s*const topHostname = hostnameFromURI\(topURL\);[\s\S]*?this\.tabHostname = topHostname;/
            : /this\.tabHostname = tabContext\.rootHostname;/,
          'PageStore.tabHostname no longer holds the top-level hostname topFrameRulesBailout() matches' ],
    ];
    let broken = 0;
    for ( const [ rel, re, message ] of checks ) {
        if ( re.test(readRepo(rel)) ) { continue; }
        broken += 1;
        fail('scriptlet-upstream', `${rel}: ${message}`,
            'reconcile platform/chromium-mv3/vapi-scripting.js, mv3-post.js and mv3-shims.js with the new upstream shape');
    }
    // collectScriptletTokens() in mv3-post.js is a copy of the core engine's
    // retrieve() minus its final decompile step. Pin the upstream body
    // byte-for-byte: any change must be reflected in the copy, after which
    // the hash below is updated.
    {
        // 5a550f43f only corrected the blanket-exception logger result from
        // { filters: [...] } to an array. Both still suppress all injections;
        // collectScriptletTokens() returns no tokens for either version.
        const RETRIEVE_SHA256 = [ 'cc49a95ac55c65b6', '18ec68a2258be937' ];
        const core = readRepo('src/js/scriptlet-filtering-core.js').replace(/\r\n/g, '\n');
        const match = /^ {4}retrieve\(request\) \{\n[\s\S]*?\n {4}\}\n/m.exec(core);
        const digest = match !== null
            ? createHash('sha256').update(match[0]).digest('hex').slice(0, 16)
            : '';
        if ( RETRIEVE_SHA256.includes(digest) === false ) {
            broken += 1;
            fail('scriptlet-upstream',
                `src/js/scriptlet-filtering-core.js: ScriptletFilteringEngine.retrieve() changed (sha256 ${digest || 'n/a'}, pinned ${RETRIEVE_SHA256.join(', ')})`,
                'reconcile collectScriptletTokens() in platform/chromium-mv3/mv3-post.js with it, then update RETRIEVE_SHA256 here');
        }
    }
    // The package must carry this port's vapi-scripting.js, exporting every
    // function upstream's Chromium flavor exports -- and nothing upstream
    // calls that it lacks.
    {
        const exportsOf = src => new Set(
            [ ...src.matchAll(/^export (?:async )?function (\w+)\(/gm) ].map(m => m[1])
        );
        const upstream = exportsOf(readRepo('platform/chromium/vapi-scripting.js'));
        const pkg = existsPkg('js/vapi-scripting.js') ? readPkg('js/vapi-scripting.js') : '';
        const ours = exportsOf(pkg);
        const problems = [];
        if ( pkg.includes('mv3RegisteredScriptletGlobals') === false ) {
            problems.push('js/vapi-scripting.js is not platform/chromium-mv3/vapi-scripting.js: upstream\'s code-string injector was packaged');
        }
        for ( const name of upstream ) {
            if ( ours.has(name) ) { continue; }
            problems.push(`js/vapi-scripting.js does not export ${name}(), which upstream's Chromium flavor does`);
        }
        for ( const rel of [ 'src/js/scriptlet-filtering.js', 'src/js/messaging.js' ] ) {
            for ( const m of readRepo(rel).matchAll(/\bscripting\.(\w+)\(/g) ) {
                if ( ours.has(m[1]) ) { continue; }
                problems.push(`${rel} calls scripting.${m[1]}(), which js/vapi-scripting.js does not export`);
            }
        }
        if ( problems.length !== 0 ) {
            broken += 1;
            fail('scriptlet-upstream', problems.join('\n'),
                'reconcile platform/chromium-mv3/vapi-scripting.js with platform/chromium/vapi-scripting.js');
        }
    }
    if ( broken === 0 ) {
        pass(`${checks.length + 2} scriptlet-injection upstream assumptions hold`);
    }
}

// Exercise the upstream engine and this fork's adapter together; export and
// source-shape checks alone cannot detect stale globals or a reset that leaves
// injection permanently disarmed.
for ( const [ script, label ] of [
    [ 'test-mv3-scriptlet-injection.mjs', 'scriptlet runtime: startup, selection, exceptions, frames, firewall, logger, reload and selfie' ],
    [ 'test-mv3-startup.mjs', 'startup runtime: durable restart, message readiness, failures, timeouts and settings' ],
] ) {
    const result = spawnSync(process.execPath, [
        path.join(repoDir, 'tools', script), pkgDir,
    ], { encoding: 'utf8', timeout: 30000 });
    if ( result.status === 0 ) {
        pass(label);
    } else {
        fail(label, result.error?.message || result.stderr || result.stdout,
            `run node tools/${script} with the package directory`);
    }
}

// mv3-shims.js patches `vAPI.Net` on assignment so that `canSuspend()` is true
// and suspended requests are parked as promises rather than cancelled. Four
// upstream shapes have to hold for that to land where it is aimed.
{
    const background = readRepo('src/js/background.js');
    const ext = readRepo('platform/chromium/vapi-background-ext.js');
    const batchSuspension = /import '\.\/vapi-network\.js'/.test(ext);
    const vapi = readRepo(batchSuspension
        ? 'platform/common/vapi-network.js'
        : 'platform/common/vapi-background.js');
    const start = readRepo('src/js/start.js');

    // The setter has to see both assignments: the base class and the Chromium
    // subclass which is the one actually instantiated.
    const assigns = /^\s*vAPI\.Net\s*=\s*class/m;

    // `traffic.js` reads canSuspend() to decide whether to suspend at module
    // scope, and `background.js` derives the user setting default from it. Both
    // happen after vapi-background-ext.js evaluates only because start.js
    // imports it first.
    const extImport = start.indexOf(`'./vapi-background-ext.js'`);
    const trafficImport = start.indexOf(`'./traffic.js'`);

    if ( /suspendUntilListsAreLoaded:\s*vAPI\.Net\.canSuspend\(\)/.test(background) === false ) {
        fail('suspend-default',
            'src/js/background.js no longer defaults suspendUntilListsAreLoaded from vAPI.Net.canSuspend()',
            'the MV3 cold-start window is closed by making canSuspend() true; check platform/chromium-mv3/mv3-shims.js');
    } else if ( assigns.test(vapi) === false || assigns.test(ext) === false ) {
        fail('suspend-default',
            'vAPI.Net is no longer assigned as `vAPI.Net = class` in the base network module and/or chromium/vapi-background-ext.js',
            'the setter in platform/chromium-mv3/mv3-shims.js patches on assignment and would never fire');
    } else if ( extImport === -1 || trafficImport === -1 || extImport > trafficImport ) {
        fail('suspend-default',
            'src/js/start.js no longer imports ./vapi-background-ext.js before ./traffic.js',
            'canSuspend() would be read before mv3-shims.js has patched it, reopening the cold-start window');
    } else if ( (batchSuspension
        ? /suspendOneRequest\(defer, details\)/.test(ext) && /unsuspendManyRequests\(tabId, entries, discard/.test(ext)
        : /suspendOneRequest\(details\)/.test(ext) && /unsuspendAllRequests\(discard/.test(ext)) === false ) {
        fail('suspend-default',
            'platform/chromium/vapi-background-ext.js no longer defines the expected suspension methods',
            'mv3-shims.js captures both as the fallback used when the extension is not policy-installed');
    } else {
        pass('vAPI.Net async-suspension patch still lands where it is aimed');
    }

    // The onHeadersReceived listener must request 'extraHeaders' on Chromium:
    // without it the Cookie/Referer class of request-derived headers is hidden
    // from the response-header view and header-dependent filtering silently
    // misses. tools/patch-mv3-modules.mjs injects it into the built traffic.js
    // (upstream registers 'blocking', 'responseHeaders' only); this pins the
    // injected shape so an upstream registration change fails the build
    // instead of quietly shipping the narrower listener.
    {
        const trafficPkg = readPkg('js/traffic.js');
        if ( /\[ 'blocking', 'responseHeaders', \/\* \[uBO MV3 onHeadersReceived extraHeaders\] \*\/ 'extraHeaders' \]/.test(trafficPkg) === false ) {
            fail('onheadersreceived-extraheaders',
                'the built js/traffic.js registers onHeadersReceived without extraHeaders',
                'reconcile the transform in tools/patch-mv3-modules.mjs with the new upstream listener registration (src/js/traffic.js, webRequest.start)');
        } else {
            pass('onHeadersReceived requests extraHeaders (Cookie/Referer-class headers visible to header filtering)');
        }
    }
}

// The worker relay's watchdog and failure synthesis, and the session-state
// restore, rest on upstream shapes in the two worker protocols and the
// page store. Each is cheap to assert and expensive to debug: break one and
// a stalled diff updater waits forever again, or a restored page store
// throws on dispose.
{
    const checks = [
        [ 'src/js/diff-updater.js', /what: 'broken'/,
          'the diff updater no longer reports fatal errors as { what: "broken" }, which the watchdog synthesis in mv3-shims.js feeds to assets.js to unwind a stalled cycle' ],
        [ 'src/js/diff-updater.js', /self\.postMessage\(\{ what: 'ready' \}\)/,
          'the diff updater no longer announces itself with { what: "ready" }, which the watchdog treats as a non-reply' ],
        [ 'src/js/assets.js', /assetDetails\.what = 'update'/,
          'assets.js no longer marks diff-update requests with what: "update", which the watchdog uses to open per-assetKey round trips' ],
        [ 'src/js/assets.js', /data\.what === 'broken'/,
          'assets.js no longer unwinds the diff-updater cycle on { what: "broken" }, the message the watchdog synthesizes on final failure' ],
        [ 'src/js/reverselookup-worker.js', /\{ id: details\.id, response \}/,
          'the reverse lookup worker no longer replies with { id, response }, the shape the watchdog synthesizes to resolve pending lookups' ],
        [ 'src/js/reverselookup.js', /pendingResponses\.get\(msg\.id\)/,
          'reverselookup.js no longer correlates worker replies by numeric id, which the watchdog uses to track open round trips' ],
        [ 'src/js/reverselookup.js', /workerTTLTimer/,
          'the reverse lookup worker no longer has an in-service-worker TTL, which bounds how long a lookup can hang if the relay is down entirely' ],
        [ 'src/js/traffic.js', /strictBlockBypasser\.bypass\(hostname\)/,
          'the strictBlockBypass tail of the webRequest object changed; tools/patch-mv3-modules.mjs and mv3-post.js must be reconciled' ],
        [ 'src/js/pagestore.js', /item\.dispose\(\)/,
          'hostnameDetailsMap.dispose() no longer calls dispose() on each entry, so restored entries (which carry a no-op dispose) may now be missing something it does' ],
        [ 'src/js/contextmenu.js', /vAPI\.contextMenu\.setEntries\(/,
          'contextmenu.js no longer registers its click handler through vAPI.contextMenu.setEntries, where mv3-post.js replays buffered cold-wake clicks' ],
    ];
    let broken = 0;
    for ( const [ rel, re, message ] of checks ) {
        if ( re.test(readRepo(rel)) ) { continue; }
        broken += 1;
        fail('worker-relay-upstream', `${rel}: ${message}`,
            'reconcile platform/chromium-mv3/mv3-shims.js, mv3-post.js and tools/patch-mv3-modules.mjs with the new upstream shape');
    }
    // start.js must call contextMenu.update() and register
    // runtime.onUpdateAvailable after tab initialization but before
    // readiness resolves: the replay of buffered cold-wake events and the
    // session-state restore both hang off that exact window.
    {
        const start = readRepo('src/js/start.js');
        const p1 = /await (?:initializeTabs|frameManager\.start)\(\)/.exec(start)?.index ?? -1;
        const p2 = start.indexOf('contextMenu.update()');
        const p3 = start.indexOf('onUpdateAvailable.addListener');
        // New upstream assigns the whole async startup to isReadyPromise;
        // the preceding implementation resolved it explicitly near the end.
        const asyncStart = /^µb\.isReadyPromise = \(async function start\(\) \{/m.exec(start);
        const asyncEnd = /^\}\)\(\);\s*$/m.exec(asyncStart === null ? '' : start.slice(asyncStart.index));
        const p4 = asyncEnd === null
            ? start.indexOf('isReadyResolve()')
            : asyncStart.index + asyncEnd.index;
        if ( p1 === -1 || p2 === -1 || p3 === -1 || p4 === -1 ||
             p1 > p2 || p2 > p3 || p3 > p4 ||
             (asyncStart !== null && asyncStart.index > p1) ) {
            broken += 1;
            fail('worker-relay-upstream',
                'src/js/start.js no longer initializes tabs -> contextMenu.update() -> onUpdateAvailable before readiness resolves',
                'the cold-wake replay and the session-state restore in platform/chromium-mv3/mv3-post.js are wired to this exact sequence');
        }
    }
    if ( broken === 0 ) {
        pass(`${checks.length} worker-relay/session-state upstream assumptions hold`);
    }
}

/******************************************************************************/

section('port self-checks');

// Older releases use the WASM opt-in. Even though current upstream selects JS
// for LZ4 and removes the binary modules, the shim statically imports the WASM
// codec so its service-worker path rewrite remains required for older release
// trees.
{
    const problems = [];
    const csp = manifest.content_security_policy?.extension_pages || '';
    if ( csp.includes("'wasm-unsafe-eval'") === false ) {
        problems.push("the extension_pages CSP does not include 'wasm-unsafe-eval', so vAPI.canWASM is false and every WASM fast path stays disabled");
    }
    const shims = readPkg('js/mv3-shims.js');
    if ( shims.includes('lz4-block-codec-wasm.js') === false ) {
        problems.push('js/mv3-shims.js no longer imports the WASM LZ4 codec, so selfie decompression cannot use it');
    }
    if ( shims.includes('LZ4BlockWASM') === false ) {
        problems.push('js/mv3-shims.js no longer instantiates the WASM LZ4 flavor');
    }
    const pkgWasm = readPkg('lib/lz4/lz4-block-codec-wasm.js');
    if ( pkgWasm.includes("const wd = 'lib/lz4/';") === false ) {
        problems.push('the packaged lib/lz4/lz4-block-codec-wasm.js does not carry the service-worker wasm-path rewrite (tools/patch-mv3-modules.mjs)');
    }
    const repoWasm = readRepo('src/lib/lz4/lz4-block-codec-wasm.js');
    if ( repoWasm.includes('document.currentScript.src') === false ) {
        problems.push('src/lib/lz4/lz4-block-codec-wasm.js no longer locates its module through document.currentScript -- the patcher anchor and this check must be reconciled');
    }
    if ( problems.length !== 0 ) {
        fail('wasm-opt-in', problems.join('\n'),
            'see platform/chromium-mv3/manifest.overlay.json, the lz4 shim in platform/chromium-mv3/mv3-shims.js, and the lz4 transform in tools/patch-mv3-modules.mjs');
    } else {
        pass("WASM compatibility intact: CSP carries 'wasm-unsafe-eval', codecs and wasm-path rewrite are in place");
    }
}

// Parse every module the port owns.
//
// A service worker whose entry module fails to parse is not a degraded
// extension, it is an absent one -- and nothing else in this build pipeline
// parses these files. `npm run lint` would, but it is not a gate here and does
// not run as part of the build. The bug that motivated this: a `*` followed by a
// `/` inside a prose comment, which closed the comment block early and turned the
// rest of the file into garbage. Invisible on inspection, fatal at load.
//
// Each file is copied to a temp file whose extension declares its module kind,
// rather than piped to `node --check --input-type=...`. `.js` in the package
// would otherwise be parsed as CommonJS and rejected for using `import`, and
// the extension is understood identically by every Node version we might run on.
{
    const PORT_MODULES = [
        [ 'js/sw.js', 'mjs' ],
        [ 'js/mv3-shims.js', 'mjs' ],
        [ 'js/mv3-post.js', 'mjs' ],
        [ 'js/mv3-popup-banner.js', 'mjs' ],
        [ 'js/vapi-scripting.js', 'mjs' ],
        // Generated: the shard manifest (an ES module) and the fixed
        // library files. The shard files are discovered through the
        // directory scan below, so a shard that fails to parse fails here
        // rather than at injection time.
        [ 'js/mv3-scriptlet-shards.js', 'mjs' ],
        [ 'js/mv3-scriptlet-shared.js', 'cjs' ],
        [ 'js/mv3-scriptlet-launch.js', 'cjs' ],
        [ 'js/mv3-mainworld-shared-core.js', 'cjs' ],
        [ 'js/mv3-mainworld-shared-heavy.js', 'cjs' ],
        [ 'js/mv3-mainworld-launch.js', 'cjs' ],
        // Loaded as a classic script by offscreen.html.
        [ 'js/offscreen.js', 'cjs' ],
    ];
    const broken = [];
    {
        // Every shard file in the package: the manifest is authoritative
        // for what ships (checked in the scriptlet-shards section), this
        // scan is authoritative for what parses.
        const shardFiles = fs.readdirSync(path.join(pkgDir, 'js'))
            .filter(name => /^mv3-(scriptlet|mainworld)-library-\d{2}\.js$/.test(name))
            .sort();
        if ( shardFiles.length === 0 ) {
            broken.push('js/: no mv3-*-library-NN.js shard files found');
        }
        for ( const name of shardFiles ) {
            PORT_MODULES.push([ `js/${name}`, 'cjs' ]);
        }
    }
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ubo-mv3-parse-'));
    try {
        for ( const [ rel, ext ] of PORT_MODULES ) {
            if ( existsPkg(rel) === false ) {
                broken.push(`${rel}: missing from package`);
                continue;
            }
            const tmpFile = path.join(
                tmpDir,
                `${path.basename(rel, '.js')}.${ext}`
            );
            fs.writeFileSync(tmpFile, readPkg(rel));
            const r = spawnSync(
                process.execPath,
                [ '--check', tmpFile ],
                { encoding: 'utf8' }
            );
            if ( r.status === 0 ) { continue; }
            const detail = (r.stderr || `exit ${r.status}`).split('\n')
                .filter(line => line.trim() !== '')
                .slice(0, 4)
                .join('\n');
            broken.push(`${rel}:\n${detail}`);
        }
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    if ( broken.length !== 0 ) {
        fail('port-modules-parse', broken.join('\n'),
            'a parse error here means the service worker never starts');
    } else {
        pass(`${PORT_MODULES.length} port-owned modules parse`);
    }
}

// The scriptlet->logger bridge is MV2's again, rebuilt from func+args: the
// payload (in the page's MAIN world) posts to the `uBO_bcSecret`
// BroadcastChannel, and a relay injected into the ISOLATED world -- beside
// contentscript.js, where `vAPI.messaging` lives -- forwards to the
// "contentscript" channel. The USER_SCRIPT-world machinery this replaces
// (configureWorld messaging, the vAPI.messaging preamble, the
// onUserScriptMessage forwarder) must not come back: none of it is reachable
// without the "Allow user scripts" toggle, and the permission is no longer
// declared.
{
    const shims = readPkg('js/mv3-shims.js');
    const post = readPkg('js/mv3-post.js');
    const dead = [
        [ shims, 'configureWorld', 'js/mv3-shims.js still configures a userScripts world' ],
        [ post, 'onUserScriptMessage', 'js/mv3-post.js still listens on runtime.onUserScriptMessage' ],
    ];
    const problems = [];
    for ( const [ src, needle, message ] of dead ) {
        if ( src.includes(needle) === false ) { continue; }
        problems.push(message);
    }
    if ( /prepareScriptletInjection/.test(shims) === false ) {
        problems.push('js/mv3-shims.js no longer injects the ISOLATED-world relay + guard func');
    } else if ( /BroadcastChannel\(name\)/.test(shims) === false ) {
        problems.push('the relay in js/mv3-shims.js no longer opens the bcSecret BroadcastChannel');
    }
    if ( problems.length !== 0 ) {
        fail('scriptlet-logger-bridge', problems.join('\n'),
            'scriptlet log lines would stop reaching the logger; see the scriptlet-injection section of platform/chromium-mv3/mv3-shims.js');
    } else {
        pass('scriptlet->logger bridge runs in ISOLATED on the bcSecret BroadcastChannel');
    }
}

// The one-shot boot-recovery (uBOL's goodStart, adapted) rests on a handful
// of shapes both in this port's own code and upstream. Each is cheap to
// assert and expensive to debug: break one and a failed boot either stays
// half-up forever (the failure class this exists to fix) or, worse, the
// once-guard fails and a persistently broken install reloads in a loop.
{
    const post = readRepo('platform/chromium-mv3/mv3-post.js');
    // The recovery block, isolated from the rest of the module (bounded by
    // the next banner divider).
    const region = /One-shot recovery from a failed boot[\s\S]*?\n\/\*{6,}\//.exec(post);
    const problems = [];
    if ( region === null ) {
        problems.push('cannot locate the boot-recovery block in mv3-post.js');
    } else {
        const block = region[0];
        const pins = [
            [ /µb\.readyToFilter !== true/, 'the readyToFilter audit signal' ],
            [ /vAPI\.storage\.get\('selectedFilterLists'\)/, 'the storage-health audit probe' ],
            [ /\(µb\.staticNetFilteringEngine \?\? staticNetFiltering\.default\)\.getFilterCount\(\) === 0/, 'the active engine-data audit signal' ],
            [ /bin\[RETRY_MARKER\] === true/, 'the once-guard (a used retry marker must suppress the reload)' ],
            [ /await chrome\.storage\.local\.set\(\{ \[RETRY_MARKER\]: true \}\);/, 'the marker write before the reload' ],
            [ /chrome\.runtime\.reload\(\);/, 'the reload call site' ],
            [ /chrome\.storage\.local\.remove\(RETRY_MARKER\)/, 'the clear-on-success' ],
            [ /µb\.isReadyPromise/, 'the boot-completion trigger' ],
        ];
        for ( const [ re, what ] of pins ) {
            if ( re.test(block) ) { continue; }
            problems.push(`mv3-post.js boot-recovery: ${what} is gone`);
        }
        // The recovery must reload directly: vAPI.app.restart clears the
        // session-state snapshots, which is restore/reset semantics, not
        // boot-retry semantics.
        if ( /vAPI\.app\.restart/.test(block) ) {
            problems.push('boot-recovery routes through vAPI.app.restart, which clears the session snapshots -- a boot retry must reload via chrome.runtime.reload() directly');
        }
        // The marker must NOT live in storage.session: the storage docs are
        // explicit that session storage is cleared when the extension is
        // reloaded, so a session-scoped marker cannot survive the reload it
        // is supposed to gate (infinite-loop hazard).
        if ( /sessionStorage|storage\.session/.test(block) ) {
            problems.push('boot-recovery uses session storage for the retry marker -- it is cleared by runtime.reload() itself and cannot gate the reload');
        }
    }
    // Upstream anchors the audit reads.
    const drift = [
        [ 'src/js/static-net-filtering.js', /getFilterCount(?: = function\(\)|\(\) \{)/,
          'the net-filtering engine no longer exposes getFilterCount(), which the boot audit reads' ],
        [ 'src/js/start.js', /µb\.readyToFilter = true;/,
          'start.js no longer sets readyToFilter, which the boot audit reads' ],
        [ 'src/js/background.js', /readyToFilter: false,/,
          'background.js no longer initializes readyToFilter' ],
    ];
    for ( const [ rel, re, message ] of drift ) {
        if ( re.test(readRepo(rel)) ) { continue; }
        problems.push(`${rel}: ${message}`);
    }
    // vAPI.storage.get's null-on-failure fulfillment is a build-time
    // transform (tools/patch-mv3-modules.mjs, transform 6) applied to the
    // packaged copy -- the source tree is upstream's again -- so this pin
    // reads the package, not the repo.
    if ( /bin instanceof Object \? bin : null/.test(readPkg('js/vapi-background.js')) === false ) {
        problems.push('js/vapi-background.js: vAPI.storage.get no longer fulfills with null on failure, which the boot audit uses as its storage-health signal');
    }
    if ( problems.length !== 0 ) {
        fail('boot-recovery', problems.join('\n'),
            'reconcile platform/chromium-mv3/mv3-post.js (and its upstream anchors) with the goodStart design in docs/mv3-deployment.md');
    } else {
        pass('one-shot boot recovery intact: audit signals, once-guard, reload and clear-on-success pinned');
    }
}

// The first-install restart guard (patch-mv3-modules.mjs, js/start.js entry)
// makes uBO's #1547 first-install self-restart durable and once-only. Without
// it, a fresh install whose fire-and-forget version write loses the race with
// the reload reads `lastVersionInt === 0` on every boot and reloads forever
// ("This extension reloaded itself too frequently").
{
    const problems = [];
    const pkg = readPkg('js/start.js');
    const pins = [
        [ 'mv3FirstInstallRestarted', 'the first-install once-marker' ],
        [ 'await chrome.storage.local.set({', 'the awaited durable version write' ],
        [ 'const alreadyRestarted =', 'the once-guard' ],
    ];
    for ( const [ needle, what ] of pins ) {
        if ( pkg.includes(needle) ) { continue; }
        problems.push(`js/start.js first-install restart guard: ${what} is gone`);
    }
    // The unguarded upstream restart -- a bare restart right after the block
    // open -- must not survive into the package: that is the reload-loop hazard.
    if ( /soup\.has\('chromium'\) \) \{\s*vAPI\.app\.restart\(\);/.test(pkg) ) {
        problems.push('js/start.js still has the unguarded #1547 first-install restart in the package');
    }
    // Upstream anchor the transform rewrites.
    if ( readRepo('src/js/start.js').includes('if ( lastVersionInt === 0 && vAPI.webextFlavor.soup.has(\'chromium\') ) {') === false ) {
        problems.push('src/js/start.js no longer has the #1547 first-install restart block the guard transform rewrites');
    }
    if ( problems.length !== 0 ) {
        fail('first-install restart guard', problems.join('\n'),
            'reconcile tools/patch-mv3-modules.mjs (js/start.js entry) with the upstream #1547 restart shape');
    } else {
        pass('first-install restart guard intact: once-marker, awaited durable write, no unguarded restart in package');
    }
}

// The durable settings storage (mv3-post.js) backs vAPI.storage with a
// dedicated IndexedDB store, because chrome.storage.local does not persist
// across a browser restart for this install type (same finding as the
// first-install restart guard above). Lose it and every dashboard tab except
// "My filters" -- which is durable only because it rides cacheStorage's own
// IndexedDB -- reverts to defaults on the next launch, and backup restore
// "doesn't fully work". Pin the write-through/read-fallback wrapper and the
// restart flush that keeps backup-restore from racing the reload.
{
    const problems = [];
    const pkg = readPkg('js/mv3-post.js');
    const pins = [
        [ 'const DB_NAME = \'uBlock0Settings\';', 'the dedicated durable settings database (must not be cacheStorage\'s)' ],
        [ 'vAPI.storage.get = async function', 'the read-fallback get wrapper' ],
        [ 'vAPI.storage.set = function', 'the write-through set wrapper' ],
        [ 'vAPI.storage.remove = function', 'the write-through remove wrapper' ],
        [ 'vAPI.storage.clear = function', 'the write-through clear wrapper' ],
        [ 'flushDurableSettingsWrites', 'the pending-write flush hook' ],
        [ 'Promise.resolve(flushDurableSettingsWrites())', 'the restart flush that lets backup-restore writes reach IndexedDB before the reload' ],
    ];
    for ( const [ needle, what ] of pins ) {
        if ( pkg.includes(needle) ) { continue; }
        problems.push(`js/mv3-post.js durable settings storage: ${what} is gone`);
    }
    if ( problems.length !== 0 ) {
        fail('durable settings storage', problems.join('\n'),
            'reconcile the durable-storage block in platform/chromium-mv3/mv3-post.js with docs/mv3-deployment.md');
    } else {
        pass('durable settings storage intact: IndexedDB-backed vAPI.storage, write-through, restart flush');
    }
}

// Cloud storage is greyed out on this build (mv3-post.js sets
// `µb.cloudStorageSupported = false`), because native chrome.storage.sync cannot
// sync cross-device for a force-installed off-store extension (IsSyncable:
// policy location + non-gallery update URL). The checkbox is greyed + unchecked
// the SAME way as "Uncloak canonical names": a `cloudStorageEnabled = undefined`
// reply makes settings.js take its generic disabled+unchecked path.
//
// Rather than patching upstream src/js/messaging.js (which reopens the
// merge-conflict surface), mv3-post.js wraps vAPI.messaging.defaultHandler after
// messaging.js registers it, intercepting `userSettings` replies and zeroing
// cloudStorageEnabled when cloudStorageSupported is false. Pin the override,
// the wrapper, and the settings.js greying path so the state cannot silently
// regress. The Google-Drive re-enable plan lives in docs/mv3-sync.md.
{
    const problems = [];
    const pkg = readPkg('js/mv3-post.js');
    if ( pkg.includes('µb.cloudStorageSupported = false;') === false ) {
        problems.push('js/mv3-post.js no longer forces µb.cloudStorageSupported = false; the non-functional cloud-storage toggle would be enabled again');
    }
    if ( pkg.includes('vAPI.messaging.defaultHandler') === false ) {
        problems.push('js/mv3-post.js no longer wraps vAPI.messaging.defaultHandler to grey out the cloud-storage checkbox; the patch must live here, not in src/js/messaging.js');
    }
    if ( pkg.includes('response.cloudStorageEnabled = undefined;') === false ) {
        problems.push('js/mv3-post.js defaultHandler wrapper no longer zeros cloudStorageEnabled; the cloud checkbox would not grey out like "Uncloak canonical names"');
    }
    // Assert that messaging.js is unmodified: the greying is now done by the
    // wrapper above. If the old patch reappears in messaging.js, the two paths
    // would double-apply (harmless but confusing) and the "port modifies no
    // upstream file" invariant would be violated again.
    const messaging = readRepo('src/js/messaging.js');
    if (
        messaging.includes('Grey out + uncheck "Enable cloud storage support"') ||
        (messaging.includes('cloudStorageEnabled = undefined') &&
         messaging.includes('cloudStorageSupported !== true'))
    ) {
        problems.push('src/js/messaging.js still contains the old cloud-storage greying patch; remove it -- the wrapper in mv3-post.js handles this now (upstream file must be unmodified)');
    }
    // The generic disabled+unchecked path settings.js applies to an
    // undefined-valued bool setting -- the same one that greys "Uncloak
    // canonical names". If it drifts, the undefined value no longer greys.
    if ( readRepo('src/js/settings.js').includes("dom.attr(checkbox.closest('.checkbox'), 'disabled', '')") === false ) {
        problems.push('src/js/settings.js no longer disables the .checkbox wrapper for undefined-valued bool settings; the cloud checkbox would not visually grey out');
    }
    if ( problems.length !== 0 ) {
        fail('cloud storage greyed out', problems.join('\n'),
            'reconcile the cloudStorageSupported override and defaultHandler wrapper in platform/chromium-mv3/mv3-post.js with docs/mv3-sync.md');
    } else {
        pass('cloud storage greyed out: cloudStorageSupported=false pinned, defaultHandler wrapper in mv3-post.js zeros cloudStorageEnabled, settings.js generic greying path intact');
    }
}

// The user-filter staleness fix (mv3-post.js) wraps `µb.saveUserFilters` so a
// raw-asset change also rebuilds the engines. The fix, plus the upstream
// shapes it leans on, are pinned here: lose it and removed filters -- `+js()`
// included -- keep applying across reloads from a selfie that snapshotted
// stale engines.
{
    const post = readRepo('platform/chromium-mv3/mv3-post.js');
    const region = /Make user-filter changes take effect[\s\S]*?\n\/\*{6,}\//.exec(post);
    const problems = [];
    if ( region === null ) {
        problems.push('cannot locate the user-filter staleness fix in mv3-post.js');
    } else {
        const block = region[0];
        const pins = [
            [ /µb\.saveUserFilters = function/, 'the saveUserFilters wrap' ],
            [ /io\.remove\(`compiled\/\$\{ubo\.userFiltersPath\}`\)/, 'the awaited compiled-entry re-removal through io (the removal helper itself returns nothing -- see the round-7 root cause)' ],
            [ /ubo\.loadFilterLists\(\)/, 'the engine rebuild trigger' ],
            [ /if \( ubo\.readyToFilter === true \) \{ return rebuildEngines\(ubo\); \}/, 'the ready-now rebuild fast path' ],
            [ /Promise\.resolve\(ubo\.isReadyPromise\)\.then\(\( \) => rebuildEngines\(ubo\)\)/, 'the boot-time deferral onto isReadyPromise (a save before readyToFilter must not be dropped -- live-reproduced 2026-09-16: filters added during boot never reached the engines for the worker\'s life)' ],
        ];
        for ( const [ re, what ] of pins ) {
            if ( re.test(block) ) { continue; }
            problems.push(`mv3-post.js user-filter fix: ${what} is gone`);
        }
        // Round-7 root cause, pinned so it can never come back: the chain
        // must not call anything that returns undefined and then chain
        // promises off it -- the TypeError is swallowed by the outer catch
        // and the rebuild silently never happens.
        if ( /this\.removeCompiledFilterList\([^)]*\)\s*\n\s*\.catch/.test(block) ) {
            problems.push('the fix chains .catch() off removeCompiledFilterList(), which returns undefined -- that is the round-7 root cause (silent TypeError, rebuild never runs)');
        }
    }
    const drift = [
        [ 'src/js/storage.js', /µb\.saveUserFilters = function\(content\) \{[\s\S]*?removeCompiledFilterList\(this\.userFiltersPath\);[\s\S]*?return io\.put\(this\.userFiltersPath, content\);/,
          'saveUserFilters no longer removes the compiled entry before writing the raw asset -- the wrap in mv3-post.js leans on both' ],
        [ 'src/js/storage.js', /µb\.removeCompiledFilterList = function\(assetKey\) \{\s*\n\s*io\.remove\(`compiled\/\$\{assetKey\}`\);\s*\n\};/,
          'removeCompiledFilterList no longer returns nothing -- if it now returns io.remove()\'s promise, the wrap in mv3-post.js could await it directly instead of calling io.remove() itself' ],
        [ 'src/js/storage.js', /µb\.loadFilterLists = function\(\) \{\s*\n\s*if \( loadingPromise instanceof Promise \)|µb\.loadFilterLists = async function loadFilterLists\(\) \{\s*ubolog\([^\n]*\);\s*const \{ promise, resolve \} = Promise\.withResolvers\(\);\s*const \{ pendingPromise \} = loadFilterLists;\s*loadFilterLists\.pendingPromise = promise;\s*await pendingPromise;[\s\S]*?\r?\n {4}resolve\(\);\r?\n\};/,
          'loadFilterLists no longer coalesces or serializes concurrent calls -- the wrap triggers it on every save' ],
    ];
    for ( const [ rel, re, message ] of drift ) {
        if ( re.test(readRepo(rel)) ) { continue; }
        problems.push(`${rel}: ${message}`);
    }
    if ( problems.length !== 0 ) {
        fail('user-filter-staleness', problems.join('\n'),
            'reconcile platform/chromium-mv3/mv3-post.js with the new upstream shape; removed filters must stop applying in this worker\'s life AND across reloads');
    } else {
        pass('user-filter staleness fix intact: engine rebuild pinned');
    }
}

// Extension pages have no equivalent of mv3-shims.js. `webext.js` reads
// `chrome.browserAction` at module-evaluation time, which MV3 leaves undefined
// (the key is now `action`), so the read throws and aborts the module graph of
// every page importing webext.js -- Filter lists, My filters, Support, the
// logger. tools/patch-mv3-modules.mjs prepends an alias to the packaged webext.js
// to close this; assert it survived. A blank dashboard pane over a healthy
// service worker is exactly the kind of failure this port asserts away.
{
    const rel = 'js/webext.js';
    if ( existsPkg(rel) === false ) {
        // The required-files check already fails on this; don't double-report.
    } else if ( /chrome\.browserAction\s*=\s*chrome\.action/.test(readPkg(rel)) ) {
        pass('webext.js has the page-context chrome.browserAction alias');
    } else {
        fail('page-browseraction-alias',
            'js/webext.js is missing the page-context chrome.browserAction alias',
            'tools/patch-mv3-modules.mjs must prepend `chrome.browserAction = chrome.action` so pages importing webext.js do not throw at load');
    }
}

// The worker relay is epoch-namespaced end to end, and its watchdog can
// retry and then fail loudly. These are shape-critical invariants: an
// offscreen document that ignores epochs reintroduces the id collision
// that silently killed filter list updates, and a watchdog that cannot
// synthesize the consumers' give-up messages leaves a stall hanging.
{
    const offscreen = readPkg('js/offscreen.js');
    const shims = readPkg('js/mv3-shims.js');
    const problems = [];
    if ( /adoptWorkerEpoch/.test(offscreen) === false ) {
        problems.push('offscreen.js no longer adopts per-lifetime worker epochs');
    }
    if ( /retiredEpochs/.test(offscreen) === false ) {
        problems.push('offscreen.js no longer ignores retired epochs (stragglers from a replaced service worker)');
    }
    if ( /epoch: workerEpoch/.test(offscreen) === false ) {
        problems.push('offscreen.js no longer stamps worker replies with the epoch');
    }
    if ( /const workerEpoch = crypto\.randomUUID/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer mints a per-lifetime worker epoch');
    }
    if ( /msg\.epoch !== workerEpoch/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer drops replies from a foreign worker epoch');
    }
    if ( /replaceHostedWorker/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer retries a stalled worker on a fresh id');
    }
    if ( /giveUp\(/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer fails loudly and synthesizes the consumers\' give-up messages');
    }
    if ( /offscreenEvidenceAt/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer caches offscreen-document evidence, so the keepalive alarm would IPC chrome.runtime.getContexts on every 30s tick');
    }
    if ( problems.length !== 0 ) {
        fail('worker-relay', problems.join('\n'),
            'see the worker relay section of platform/chromium-mv3/mv3-shims.js and offscreen.js');
    } else {
        pass('worker relay: epoch namespacing, replacement and watchdog intact');
    }
}

// Cold-wake events. Chrome dispatches the event which woke a terminated
// service worker only to listeners registered synchronously during initial
// evaluation; uBO registers the context menu and update listeners at the
// end of its async boot. mv3-shims.js buffers the first event of each at
// module scope and mv3-post.js replays them -- both halves must exist.
{
    const shims = readPkg('js/mv3-shims.js');
    const post = readPkg('js/mv3-post.js');
    const problems = [];
    if ( /chrome\.contextMenus\.onClicked\.addListener/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer registers an early contextMenus.onClicked buffer');
    }
    if ( /chrome\.runtime\.onUpdateAvailable\.addListener/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer registers an early runtime.onUpdateAvailable buffer');
    }
    if ( /chrome\.runtime\.onStartup\.addListener/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer registers a runtime.onStartup listener, so the service worker no longer boots at browser start and the engine load lands on the first navigation');
    }
    if ( /export const mv3EarlyEvents/.test(shims) === false ) {
        problems.push('mv3-shims.js no longer exports the early-event buffers');
    }
    if ( /replayContextMenuClick/.test(post) === false ) {
        problems.push('mv3-post.js no longer replays buffered context-menu clicks');
    }
    if ( /consumeUpdateAvailable/.test(post) === false ) {
        problems.push('mv3-post.js no longer replays a buffered update-available event');
    }
    if ( problems.length !== 0 ) {
        fail('cold-wake-events', problems.join('\n'),
            'a click on a persistent context menu item, or an update notification, waking a cold service worker would be dropped again');
    } else {
        pass('cold-wake context-menu and update events are buffered and replayed');
    }
}

// Session state a service worker death would otherwise revert -- session
// dynamic rules, per-tab page stores, strict-block bypasses -- is persisted
// to storage.session and restored from a webRequest.start() wrap, before
// readiness resolves. The strict-block half additionally needs the
// strictBlockBypassMap exposure the patcher adds to js/traffic.js.
{
    const post = readPkg('js/mv3-post.js');
    const problems = [];
    // js/traffic.js is an upstream file the patcher rewrites, not one of the
    // port's own files, so it is not in REQUIRED_FILES; guard the read so an
    // absent one is recorded as a failure rather than throwing ENOENT and
    // aborting the run before the summary.
    if ( existsPkg('js/traffic.js') === false ) {
        problems.push('js/traffic.js is missing from the package (check tools/copy-common-files.sh)');
    } else if ( /strictBlockBypassMap/.test(readPkg('js/traffic.js')) === false ) {
        problems.push('js/traffic.js does not expose webRequest.strictBlockBypassMap (tools/patch-mv3-modules.mjs transform 4)');
    }
    if ( /strictBlockBypassMap/.test(post) === false ) {
        problems.push('mv3-post.js no longer persists/restores the strict-block bypass map');
    }
    if ( /sessionFirewall\.fromString\(snapshot\.firewall\)/.test(post) === false ) {
        problems.push('mv3-post.js no longer restores the session firewall from storage.session');
    }
    if ( /uBOMv3PS:/.test(post) === false ) {
        problems.push('mv3-post.js no longer persists per-tab page-store snapshots');
    }
    if ( /applyBootState/.test(post) === false ) {
        problems.push('mv3-post.js no longer drives the session-state restore');
    }
    if ( /webRequest\.start = function/.test(post) === false ) {
        problems.push('mv3-post.js no longer wraps webRequest.start, the one hook that runs after onFirstFetchReady() and before readiness resolves');
    }
    if ( /'\/js\/benchmarks\.js': benchmarks/.test(post) === false ) {
        problems.push('mv3-post.js no longer registers /js/benchmarks.js, so the devtools benchmark buttons hang');
    }
    if ( /SESSION_BUDGET_BYTES/.test(post) === false ) {
        problems.push('mv3-post.js no longer budgets page-store snapshots against the storage.session quota, so past-quota writes fail silently again');
    }
    if ( /getBytesInUse/.test(post) === false ) {
        problems.push('mv3-post.js no longer measures storage.session usage before writing page-store snapshots');
    }
    // Pin the SHAPE of the correctness fixes so a regression trips the build.
    // These are wiring checks: they prove the fix is present in the shipped
    // code, not that its runtime behavior is correct.
    if ( /enforcementReady/.test(post) === false ) {
        problems.push('mv3-post.js no longer gates request release on the enforcement-restore promise: a cold-start request could be decided against startup rules instead of the restored session rules');
    }
    if ( /isKnown/.test(post) === false ) {
        problems.push('mv3-post.js snapshot-flush admission no longer exempts already-known tabs from the tab cap: at the cap, updating a live tab would delete its snapshot');
    }
    if ( /allowLargeMediaElementsRegex[\s\S]{0,80}source/.test(post) === false ) {
        problems.push('mv3-post.js no longer serializes allowLargeMediaElementsRegex as { source, flags }: a RegExp does not survive storage.session, so the exemption would be silently lost on restore');
    }
    if ( problems.length !== 0 ) {
        fail('session-state', problems.join('\n'),
            'see the session-state section of platform/chromium-mv3/mv3-post.js');
    } else {
        // Honest scope: this proves the persistence machinery is WIRED UP (the
        // symbols and code shapes are present), NOT that state actually
        // survives a worker death -- a structural grep can pass while the logic
        // is wrong.
        pass('session-state persistence is wired up (rules, page stores, strict-block bypasses); this is a structural check, not a behavioral guarantee');
    }
}

// Degraded-state UI. When network filtering is inert -- webRequest blocking
// not working (not policy-installed) or async blocking off (installType !=
// admin) -- the fork surfaces it visibly instead of only in the console: the
// service worker answers a `mv3ForkStatus` message, the popup banner script
// queries it and prepends a warning, and mv3-post.js sets an error badge. Break
// one and a non-filtering install fails silently again.
{
    const problems = [];
    const banner = existsPkg('js/mv3-popup-banner.js')
        ? readPkg('js/mv3-popup-banner.js')
        : '';
    const shims = readPkg('js/mv3-shims.js');
    const post = readPkg('js/mv3-post.js');
    const popup = existsPkg('popup-fenix.html') ? readPkg('popup-fenix.html') : '';
    if ( banner === '' ) {
        problems.push('js/mv3-popup-banner.js is missing from the package');
    } else if ( banner.includes('mv3ForkStatus') === false ) {
        problems.push('js/mv3-popup-banner.js no longer queries the mv3ForkStatus channel');
    }
    if ( popup === '' ) {
        problems.push('popup-fenix.html is missing from the package');
    } else if ( /<script[^>]+src="js\/mv3-popup-banner\.js"/.test(popup) === false ) {
        problems.push('popup-fenix.html does not load js/mv3-popup-banner.js (tools/patch-mv3-modules.mjs must inject it)');
    }
    if ( shims.includes('mv3ForkStatus') === false ) {
        problems.push('js/mv3-shims.js no longer answers the mv3ForkStatus message, so the popup banner cannot learn the blocking status');
    }
    if ( /setBadgeText/.test(post) === false ) {
        problems.push('js/mv3-post.js no longer sets the degraded-state error badge');
    }
    if ( problems.length !== 0 ) {
        fail('degraded-state-ui', problems.join('\n'),
            'reconcile platform/chromium-mv3/mv3-popup-banner.js, mv3-shims.js and mv3-post.js with the popup transform in tools/patch-mv3-modules.mjs');
    } else {
        pass('degraded-state UI: status channel, popup banner injection and error badge wired');
    }
}

// Fork stable builds ship NO version_name (so Chrome shows the clean
// four-component version), which would otherwise match uBO's devbuild probe.
// mv3-shims.js neutralises that for the service worker by injecting a synthetic
// version_name into getManifest(). Pin both halves so a future edit cannot
// silently re-enable devbuild behaviour, and so an upstream move of the probe
// regex fails the build here instead of regressing quietly.
{
    const problems = [];
    const shims = readPkg('js/mv3-shims.js');
    const vapicommon = readRepo('platform/common/vapi-common.js');
    if ( shims.includes("manifest.version_name = 'stable'") === false ) {
        problems.push('js/mv3-shims.js getManifest() no longer injects a synthetic version_name for fork stable builds -- a 4-component stable version would be flagged devbuild');
    }
    if ( vapicommon.includes('/^\\d+\\.\\d+\\.\\d+\\D/') === false ) {
        problems.push('platform/common/vapi-common.js no longer uses the /^\\d+\\.\\d+\\.\\d+\\D/ devbuild probe -- reconcile the version_name handling in tools/make-chromium-mv3-meta.py and mv3-shims.js');
    }
    if ( problems.length !== 0 ) {
        fail('stable-devbuild-dodge', problems.join('\n'),
            'reconcile platform/chromium-mv3/mv3-shims.js and tools/make-chromium-mv3-meta.py with src/js/vapi-common.js');
    } else {
        pass('fork-stable devbuild dodge intact: no shipped version_name, SW getManifest injects a synthetic one');
    }
}

/******************************************************************************/

section('summary');

console.log(`    ${checked.length} checks passed, ${warnings} warning(s), ${failures} failure(s)`);

if ( failures !== 0 ) {
    console.log('\n*** verify-mv3-package: FAILED');
    process.exit(1);
}
console.log('\n*** verify-mv3-package: OK');
