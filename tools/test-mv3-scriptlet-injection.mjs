// Exercise the packaged upstream engine and MV3 adapter together. Browser I/O
// is stubbed; filter lookup, compilation, globals and per-frame selection are
// the actual shipped code. Run by verify-mv3-package.mjs on every build.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const pkgDir = path.resolve(process.argv[2] || 'dist/build/uBlock0.chromium-mv3');
const read = name => fs.readFileSync(path.join(pkgDir, `js/${name}.js`), 'utf8');
const makeScriptlets = await import(pathToFileURL(path.join(pkgDir, 'js/make-scriptlets.js')));
const { default: DynamicHostRuleFiltering } = await import(pathToFileURL(path.join(pkgDir, 'js/dynamic-net-filtering.js')));
const plain = value => JSON.parse(JSON.stringify(value));
const withoutImports = src => src.replace(/^import\b[\s\S]*?;\r?$/gm, '').replace(/^export /gm, '');
const broadcasts = [];
const injections = [];
const contentScripts = [];
const openTabs = [
    { id: 1 },
    { id: 2 }, // content script already present
    { id: 3, discarded: true },
    { id: 4, status: 'unloaded' },
    { id: 5 }, // tab closes before the checker runs
];
const manifest = { content_scripts: [ {
    js: [ 'js/vapi.js', 'js/contentscript.js' ],
    all_frames: true,
    run_at: 'document_start',
} ] };
const storage = {};
let secret = 0;
let warSecret = 0;
const activeWarSecrets = new Set();
const sessionFirewall = new DynamicHostRuleFiltering();
let trusted = false;
const main = { name: 'main-probe.js', fn: function mainProbe() {}, world: 'MAIN' };
const isolated = { name: 'isolated-probe.js', fn: function isolatedProbe() {}, world: 'ISOLATED' };
const resources = new Map([ main, isolated ].map(entry => [ entry.name, {
    js: entry.fn.toString(), world: entry.world, priority: 0,
} ]));
const frames = new Map([
    [ 0, { rawURL: 'https://example.com/page', parentId: -1 } ],
    [ 1, { rawURL: 'about:blank', parentId: 0 } ],
    [ 2, { rawURL: 'data:text/html,test', parentId: 1 } ],
    [ 3, { rawURL: 'blob:https://example.com/id', parentId: 2 } ],
    [ 4, { rawURL: 'about:srcdoc', parentId: 99 } ],
    [ 5, { rawURL: 'about:blank', parentId: 6 } ],
    [ 6, { rawURL: 'about:blank', parentId: 5 } ],
    [ 7, { rawURL: 'https://other.test/frame', parentId: 0 } ],
    [ 8, { rawURL: 'data:text/html,test', parentId: 7 } ],
    [ 9, { rawURL: 'about:blank', parentId: -1 } ],
    [ 10, { rawURL: 'https://parent.test/frame', parentId: 0 } ],
    [ 11, { rawURL: 'https://example.com/frame', parentId: 10 } ],
]);
for ( const frame of frames.values() ) {
    frame.hostname = /^https?:/.test(frame.rawURL) ? new URL(frame.rawURL).hostname : '';
    frame.domain = frame.hostname;
}
const pageStore = {
    tabHostname: 'example.com',
    isTrusted: () => trusted,
    getFrameStore: frameId => frames.get(frameId) || null,
    setFrameURL: frame => frames.set(frame.frameId, {
        rawURL: frame.url, parentId: frame.parentFrameId,
    }),
};
const ubo = {
    readyToFilter: false,
    hiddenSettings: {},
    userSettings: { advancedUserEnabled: true },
    trustedSites: { getMatcher: () => ({ match() {}, data: new Map() }) },
    pageStoreFromTabId: tabId => tabId === 1 ? pageStore : null,
};
const context = vm.createContext({
    URL, console, structuredClone,
    chrome: { runtime: { getManifest: () => manifest } },
    self: { crypto: webcrypto },
    makeScriptlets,
    builtinScriptlets: [ main, isolated ],
    hostnameFromURI: url => new URL(url).hostname,
    domainFromHostname: hostname => hostname.split('.').slice(-2).join('.'),
    entityFromHostname: (hostname, domain) => hostname.slice(0, -domain.split('.').at(-1).length) + '*',
    vAPI: {
        getURL: value => `chrome-extension://test${value}`,
        warSecret: { long: previous => {
            activeWarSecrets.delete(previous);
            const value = `war-secret-${++warSecret}`;
            activeWarSecrets.add(value);
            return value;
        } },
        generateSecret: () => `logger-${++secret}`,
        webextFlavor: { soup: new Set() },
        defer: { create: () => ({ off() {}, onidle() {}, ongoing: () => false }) },
        tabs: {
            onCommittedHandler: details => pageStore.setFrameURL(details),
            query: async () => openTabs,
            executeScript: async (tabId, details) => {
                contentScripts.push({ tabId, ...details });
                if ( tabId === 5 ) { return []; }
                return [ tabId === 1 ];
            },
        },
    },
    logger: { enabled: true },
    onBroadcast: fn => { broadcasts.push(fn); return {}; },
    sessionFirewall,
    redirectEngine: { resources: new Map(), contentFromName: name => resources.get(name) },
    cacheStorage: {
        get: async () => storage,
        set: async data => Object.assign(storage, data),
        remove: key => { delete storage[key]; },
    },
    fetch: async url => ({ text: async () => fs.readFileSync(path.join(pkgDir, url.slice(1)), 'utf8') }),
    µb: ubo,
    scriptletShards: {
        main: { fns: { mainProbe: 'main.js' } },
        isolated: { fns: { isolatedProbe: 'isolated.js' } },
    },
    mv3InjectScriptlets: details => { injections.push(details); return details; },
});
const run = src => vm.runInContext(src, context);
const hasFrameManager = /export const tabDict =/.test(read('vapi-contexts'));
context.browser = { tabs: { TAB_ID_NONE: -1 } };
const frameManager = hasFrameManager
    ? run(withoutImports(read('vapi-contexts')) +
        '\n({ tabDict, addFrame, addListener, commit: onCommitted });')
    : {};
context.frameManager = frameManager;
if ( hasFrameManager ) {
    frameManager.tabDict.set(1, { frameDict: new Map([ ...frames ].map(([ id, frame ]) =>
        [ id, { url: frame.rawURL, parentId: frame.parentId } ]
    )) });
}
const scripting = run(withoutImports(read('vapi-scripting')) + '\n' +
    '({ registerContentScripts, unregisterContentScripts, onGetContentScripts, start, reset, mv3RegisteredScriptletGlobals });');
context.scripting = scripting;
context.mv3RegisteredScriptletGlobals = scripting.mv3RegisteredScriptletGlobals;
run(withoutImports(read('static-ext-filtering-db')));
run(withoutImports(read('scriptlet-filtering-core')));
const engineSource = read('scriptlet-filtering');
// Run the actual injected relay with browser I/O stubbed. Checking globals
// alone does not show which page messages reach the extension's handlers.
const prepareSource = /^const prepareScriptletInjection = \([\s\S]*?^\};/m.exec(read('mv3-shims'));
assert.ok(prepareSource, 'packaged scriptlet preparation function exists');
const upstreamRelaySource = /^function initCommChannel\(name\) \{[\s\S]*?^\}/m.exec(engineSource);
assert.ok(upstreamRelaySource, 'upstream scriptlet logger relay exists');
const makeRelay = (source, functionName, messagingState = 'ready') => {
    const channels = [];
    const forwarded = [];
    const logged = [];
    const self = {
        BroadcastChannel: class {
            constructor(name) {
                this.name = name;
                this.sent = [];
                channels.push(this);
            }
            postMessage(message) { this.sent.push(message); }
        },
    };
    if ( messagingState !== 'no-vapi' ) {
        self.vAPI = {};
        if ( messagingState === 'ready' ) {
            self.vAPI.messaging = { send: (channel, message) => {
                forwarded.push([ channel, plain(message) ]);
            } };
        }
    }
    const relayContext = vm.createContext({
        self,
        document: { location: { hostname: 'example.com' } },
        console: { log: message => logged.push(message) },
    });
    const install = vm.runInContext(`${source}\n${functionName};`, relayContext);
    return {
        channels, forwarded, logged,
        install: (name = 'logger-probe') => install(name, 'example.com', [], [], {}, []),
        receive: data => channels[0].onmessage({ data }),
    };
};
for ( const messagingState of [ 'ready', 'no-vapi', 'no-messaging' ] ) {
    const relay = makeRelay(prepareSource[0], 'prepareScriptletInjection', messagingState);
    const upstreamRelay = makeRelay(upstreamRelaySource[0], 'initCommChannel', messagingState);
    for ( const candidate of [ relay, upstreamRelay ] ) {
        candidate.install();
        assert.equal(candidate.channels[0].name, 'logger-probe', 'use the registered logger secret');
        assert.deepEqual(candidate.channels[0].sent, [ 'iamready!' ], 'announce readiness when installed');
        candidate.receive('areyouready?');
        assert.deepEqual(candidate.channels[0].sent, [ 'iamready!', 'iamready!' ], 'answer a late payload handshake');
        candidate.receive('unrecognized-handshake');
        assert.equal(candidate.channels[0].sent.length, 2, 'ignore unrelated string messages');
        candidate.receive({ what: 'messageToLogger', type: 'info', text: 'scriptlet probe' });
        candidate.install();
        assert.equal(candidate.channels.length, 1, 'repeated injection keeps one logger relay');
    }
    assert.deepEqual(relay.forwarded, upstreamRelay.forwarded, 'logger forwarding agrees with upstream');
    assert.deepEqual(relay.logged, upstreamRelay.logged, 'console fallback agrees with upstream');
    if ( messagingState === 'ready' ) {
        assert.deepEqual(relay.forwarded, [ [ 'contentscript', {
            what: 'messageToLogger', type: 'info', text: 'scriptlet probe',
        } ] ], 'only the contentscript channel receives logger messages');
        assert.deepEqual(relay.logged, []);
    } else {
        assert.deepEqual(relay.forwarded, []);
        assert.deepEqual(relay.logged, [ '[uBO][info]scriptlet probe' ], 'missing messaging falls back to the console');
    }
    const beforeUnrelated = plain([ relay.forwarded, relay.logged ]);
    for ( const message of [
        { what: 'getScriptletList' },
        { what: 'getScriptletList', type: 'info', text: 'not a logger message' },
        {}, [], null, 1, true, undefined,
    ] ) {
        relay.receive(message);
    }
    assert.deepEqual(plain([ relay.forwarded, relay.logged ]), beforeUnrelated,
        'unrelated and malformed page messages never reach extension handlers or the console');
}
const disabledRelay = makeRelay(prepareSource[0], 'prepareScriptletInjection');
disabledRelay.install('');
assert.equal(disabledRelay.channels.length, 0, 'a disabled logger opens no channel');

const perHostname = /scripting\.(?:onGetContentScripts|start)\(/.test(engineSource);
// Upstream 73ef1b23f stopped exposing the unused resource origin/secret to
// scriptlets. Older releases still need valid values and secret rotation.
const exposesResourceGlobals = /warOrigin: this\.warOrigin,\s*warSecret: this\.warSecret,/.test(engineSource);
const assertResourceGlobals = (globals, label) => {
    if ( exposesResourceGlobals ) {
        assert.equal(globals.warOrigin, 'chrome-extension://test/web_accessible_resources',
            `${label}: resource origin matches the extension`);
        assert.ok(activeWarSecrets.has(globals.warSecret), `${label}: resource secret is valid`);
        return;
    }
    assert.equal(Object.hasOwn(globals, 'warOrigin'), false, `${label}: resource origin is not exposed`);
    assert.equal(Object.hasOwn(globals, 'warSecret'), false, `${label}: resource secret is not exposed`);
};
const engine = run(withoutImports(engineSource).replace(/^default scriptletFilteringEngine;\r?$/m, 'scriptletFilteringEngine;'));

if ( perHostname ) {
    assert.deepEqual(plain(run('[ templateBegin, templateCore, templateEnd ]')),
        [ 'scriptlet-begin.template', 'scriptlet.template', 'scriptlet-end.template' ].map(read),
        'embedded templates must match the bundled files byte for byte');
}

const post = read('mv3-post');
// Source checkouts may use CRLF; locate the same delimiter after normalizing.
const normalizedPost = post.replace(/\r\n/g, '\n');
const regionStart = normalizedPost.indexOf('const reNetworkDocumentURL =');
const regionEnd = normalizedPost.indexOf('\n{\n    const onCommitted =', regionStart);
assert.ok(regionStart !== -1 && regionEnd > regionStart, 'per-frame injection region exists');
const inject = run(normalizedPost.slice(regionStart, regionEnd) + '\ninjectFrameScriptlets;');
const add = (hostname, name, arg = hostname, exception = false) =>
    engine.scriptletDB.store(hostname, `${exception ? '-' : '+'}${JSON.stringify([ name, arg ])}`);
const details = { tabId: 1, frameId: 0, url: 'https://example.com/page', documentId: 'doc-1' };
const calls = result => [ ...result.mainCalls, ...result.isolatedCalls ].map(([ name, indices ]) =>
    [ name, indices.map(i => result.args[i]) ]);
const refresh = async what => {
    for ( const fn of broadcasts ) { fn({ what }); }
    // The preceding registration API restores globals from async cache storage.
    await new Promise(resolve => setImmediate(resolve));
};

add('example.com', 'main-probe', 'specific');
add('example.*', 'isolated-probe', 'entity');
add('example.com/special', 'main-probe', 'path');
add('parent.test>>', 'main-probe', 'ancestor');
add('other.test', 'main-probe', 'other');
await engine.freeze();
assert.equal(inject(details), undefined, 'do not prepare scripts before the engine is ready');
ubo.readyToFilter = true;
if ( typeof engine.start === 'function' ) {
    await engine.start();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(contentScripts, [
        ...[ 1, 2, 5 ].map(tabId => ({ tabId, file: 'js/scriptlets/should-inject-contentscript.js' })),
        ...manifest.content_scripts[0].js.map(file => ({ tabId: 1, file, allFrames: true, runAt: 'document_start' })),
    ], 'startup injects missing declarative scripts and skips injected, discarded, unloaded and closed tabs');
    const injectionCount = contentScripts.length;
    await engine.start();
    assert.equal(contentScripts.length, injectionCount, 'repeated startup does not repeat the launch sweep');
}
let result = inject(details);
assert.deepEqual(plain(result.target), { tabId: 1, documentIds: [ 'doc-1' ] });
assert.deepEqual(plain(calls(result)).sort(), [
    [ 'mainProbe', [ 'specific' ] ], [ 'isolatedProbe', [ 'entity' ] ],
].sort(), 'a top-level document matches hostname/entity rules without ancestors');
assertResourceGlobals(result.globals, 'first injection');
assert.equal(result.globals.logLevel, 1);
const firstGlobals = result.globals;
const firstCalls = plain(calls(result)).sort();
assert.equal(inject(details).globals, firstGlobals, 'reuse globals for the hostname');
result = inject({ ...details, url: 'https://example.com/special' });
assert.ok(calls(result).some(([, args]) => args[0] === 'path'), 'path matching is per frame, even with cached globals');
const descendant = inject({ ...details, frameId: 11, url: frames.get(11).rawURL });
assert.ok(calls(descendant).some(([, args]) => args[0] === 'ancestor'), 'real frame ancestry selects >> rules');
for ( const frameId of [ 1, 2, 3 ] ) {
    const inherited = inject({ ...details, frameId, url: frames.get(frameId).rawURL });
    assert.equal(inherited?.hostname, 'example.com', 'non-network subframes inherit the nearest HTTP(S) ancestor');
    assert.deepEqual(plain(calls(inherited)).sort(), firstCalls, 'inherited URL selects the same scriptlets');
}
for ( const frameId of [ 4, 5, 9, 99 ] ) {
    assert.equal(inject({ ...details, frameId, url: 'about:blank' }), undefined, 'missing or cyclic frame ancestry does not inject');
}
assert.equal(inject({ ...details, url: 'about:blank' }), undefined, 'top-level non-network documents do not inherit a URL');
assert.equal(inject({ ...details, url: 'data:text/html,test' }), undefined);
assert.equal(inject({ ...details, tabId: -1 }), undefined);
trusted = true;
assert.equal(inject(details), undefined, 'trusted sites bypass injection');
trusted = false;

sessionFirewall.setCell('example.com', 'example.com', '*', 2);
const exactFirstPartyRules = typeof sessionFirewall.export1stPartyRules()[0] === 'string';
await refresh('filteringBehaviorChanged');
assert.equal(inject(details), undefined, 'firewall allow changes invalidate the snapshot');
assert.equal(inject({ ...details, frameId: 8, url: frames.get(8).rawURL }), undefined,
    'a top-level allow rule suppresses scriptlets in cross-origin child frames');
sessionFirewall.reset();
await refresh('filteringBehaviorChanged');
assert.ok(inject(details), 'removing the allow rule restores injection');
for ( const [ label, rules, bypass ] of [
    [ 'parent hostname allow', [ [ 'com', 'com', 2 ] ], !exactFirstPartyRules ],
    [ 'global wildcard allow', [ [ '*', '*', 2 ] ], !exactFirstPartyRules ],
    [ 'destination wildcard allow', [ [ 'example.com', '*', 2 ] ], !exactFirstPartyRules ],
    [ 'source wildcard allow', [ [ '*', 'example.com', 2 ] ], false ],
    [ 'exact block overrides parent allow', [ [ 'com', 'com', 2 ], [ 'example.com', 'example.com', 1 ] ], false ],
    [ 'exact noop overrides parent allow', [ [ 'com', 'com', 2 ], [ 'example.com', 'example.com', 3 ] ], false ],
    [ 'child hostname allow', [ [ 'other.test', 'other.test', 2 ] ], false ],
] ) {
    sessionFirewall.reset();
    for ( const [ src, des, action ] of rules ) {
        sessionFirewall.setCell(src, des, '*', action);
    }
    await refresh('filteringBehaviorChanged');
    assert.equal(inject(details) === undefined, bypass, label);
    assert.equal(inject({ ...details, frameId: 8, url: frames.get(8).rawURL }) === undefined,
        bypass, `${label}: child frames use the top-level hostname`);
}
sessionFirewall.reset();
await refresh('filteringBehaviorChanged');
context.logger.enabled = false;
await refresh('loggerDisabled');
assert.equal(inject(details).bcSecret, '', 'logger disable clears its secret');
context.logger.enabled = true;
await refresh('loggerEnabled');
assert.notEqual(inject(details).globals.bcSecret, firstGlobals.bcSecret, 'logger restart gets a fresh secret');
assertResourceGlobals(inject(details).globals, 'refreshed globals');
const nested = inject({ ...details, frameId: 8, url: frames.get(8).rawURL });
assert.equal(nested?.hostname, 'other.test', 'resolve the nearest HTTP(S) ancestor, even when the top-level hostname differs');
assert.deepEqual(plain(calls(nested)), [ [ 'mainProbe', [ 'other' ] ] ]);

const hookEnd = normalizedPost.indexOf('// Preserve the once-per-launch sweep', regionEnd);
assert.ok(hookEnd > regionEnd, 'committed-frame hook exists');
run(normalizedPost.slice(regionEnd, hookEnd));
const beforeCommit = injections.length;
const committed = { ...details, frameId: 12, parentFrameId: 10, url: 'about:blank' };
if ( hasFrameManager ) {
    frameManager.commit(committed);
} else {
    context.vAPI.tabs.onCommittedHandler(committed);
}
assert.equal(injections.length, beforeCommit + 1, 'a committed frame injects once after its parent link is recorded');
assert.equal(injections.at(-1).hostname, 'parent.test');
assert.ok(calls(injections.at(-1)).some(([, args]) => args[0] === 'ancestor'), 'committed-frame injection sees its ancestor filters');

const sweepEnd = normalizedPost.indexOf('/******************************************************************************/', hookEnd);
assert.ok(sweepEnd > hookEnd, 'open-tab scriptlet sweep exists');
const sweepState = run('({})');
let sweepReads = 0;
context.chrome.storage = { session: {
    get: async () => sweepState,
    set: async data => Object.assign(sweepState, data),
} };
context.chrome.webNavigation = { getAllFrames: async ({ tabId }) => {
    assert.equal(tabId, 1, 'skip discarded, unloaded and missing page stores');
    sweepReads += 1;
    return [
        { frameId: 13, parentFrameId: 10, url: 'about:blank', documentId: 'doc-open' },
        { frameId: 0, parentFrameId: -1, url: details.url },
    ];
} };
ubo.isReadyPromise = Promise.resolve();
run(normalizedPost.slice(hookEnd, sweepEnd));
await new Promise(resolve => setImmediate(resolve));
const swept = injections.find(entry => entry.target.documentIds?.includes('doc-open'));
assert.equal(swept?.hostname, 'parent.test', 'open-tab sweep records new frames before injection');
assert.ok(calls(swept).some(([, args]) => args[0] === 'ancestor'), 'open-tab sweep retains existing ancestors');
run(normalizedPost.slice(hookEnd, sweepEnd));
await new Promise(resolve => setImmediate(resolve));
assert.equal(sweepReads, 1, 'worker restarts do not repeat the scriptlet sweep');

add('example.com', 'main-probe', 'specific', true);
assert.equal(calls(inject(details)).some(([, args]) => args[0] === 'specific'), false, 'scriptlet exception wins');
engine.scriptletDB.store('example.com', '-[]');
assert.equal(inject(details), undefined, 'blanket exception suppresses every scriptlet');
// Upstream 150df125f rotates the resource secret on engine reset, rather than
// while preparing globals after logger or hostname changes. Both lifecycles
// must supply a fresh, valid secret and revoke the previous one after reload
// when the upstream version still exposes it to scriptlets.
const preReloadWarSecret = nested.globals.warSecret;
assertResourceGlobals(nested.globals, 'before reload');
await engine.reset();
assert.equal(inject(details), undefined, 'engine reset clears all injections');
add('example.com', 'main-probe', 'after-reload');
await engine.freeze();
const selfie = structuredClone(engine.toSelfie());
result = inject(details);
assert.ok(result, 'filter reload rearms injection');
assertResourceGlobals(result.globals, 'filter reload');
if ( exposesResourceGlobals ) {
    assert.notEqual(result.globals.warSecret, preReloadWarSecret, 'filter reload rotates the resource secret');
    assert.equal(activeWarSecrets.has(preReloadWarSecret), false, 'filter reload revokes the old resource secret');
}
// Restore into an empty DB, as happens on worker startup. Old registration
// builds also need their persisted compiled program, which reset removes.
const savedStorage = { ...storage };
await engine.reset();
Object.assign(storage, savedStorage);
assert.equal(await engine.fromSelfie(selfie), true);
assert.deepEqual(plain(calls(inject(details))), [ [ 'mainProbe', [ 'after-reload' ] ] ], 'selfie restore rearms injection');

if ( perHostname ) {
    const beforeEviction = scripting.mv3RegisteredScriptletGlobals(details.url);
    for ( let i = 0; i < 130; i++ ) {
        scripting.mv3RegisteredScriptletGlobals(`https://host${i}.test/`);
    }
    assert.notEqual(scripting.mv3RegisteredScriptletGlobals(details.url), beforeEviction, 'hostname cache is bounded');
}
assert.ok(injections.length > 0);
console.log('Scriptlet runtime checks passed: startup, templates, selection, exceptions, frames, firewall, logger, reload and selfie.');
