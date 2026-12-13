// Exercise the packaged first-install guard and startup-sensitive messages.
// Run by verify-mv3-package.mjs for each built package.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';

const pkgDir = path.resolve(process.argv[2] || 'dist/build/uBlock0.chromium-mv3');
const linked = spawnSync(process.execPath, [
    '--experimental-vm-modules', '--input-type=module', '-e', `
        import fs from 'node:fs';
        import path from 'node:path';
        import vm from 'node:vm';
        const modules = new Map();
        const load = filename => {
            if ( modules.has(filename) ) { return modules.get(filename); }
            const module = new vm.SourceTextModule(fs.readFileSync(filename, 'utf8'), {
                identifier: filename,
            });
            modules.set(filename, module);
            return module;
        };
        await load(path.join(process.argv[1], 'js/sw.js')).link((specifier, parent) =>
            load(path.resolve(path.dirname(parent.identifier), specifier))
        );
    `, pkgDir,
], { encoding: 'utf8', timeout: 30000 });
assert.equal(linked.status, 0, linked.error?.message || linked.stderr);
console.log('Service worker module imports and exports link successfully.');

const networkPath = path.join(pkgDir, 'js/vapi-network.js');
if ( fs.existsSync(networkPath) ) {
    const shims = fs.readFileSync(path.join(pkgDir, 'js/mv3-shims.js'), 'utf8');
    const begin = shims.indexOf('let asyncBlockingAvailable;');
    const end = shims.indexOf('/******************************************************************************/',
        shims.indexOf("Object.defineProperty(self.vAPI, 'Net'", begin));
    assert.ok(begin !== -1 && end > begin, 'network suspension shim exists');
    const withoutImports = text => text.replace(/^import .*;\r?$/gm, '');
    const base = withoutImports(fs.readFileSync(networkPath, 'utf8'));
    const ext = withoutImports(fs.readFileSync(path.join(pkgDir, 'js/vapi-background-ext.js'), 'utf8'));
    const start = ext.indexOf('vAPI.net.start();');
    assert.ok(start !== -1, 'network listener starts during module evaluation');
    const network = () => {
        let listener;
        let decideInstall;
        let suspensions = 0;
        const reloaded = [];
        const badges = [];
        const vAPI = {
            getURL: value => `chrome-extension://test${value}`,
            setDefaultIcon: (...args) => badges.push(args),
            tabs: { reload: tabId => reloaded.push(tabId) },
        };
        const context = vm.createContext({
            URL, self: { vAPI }, vAPI,
            console: { info() {} },
            frameManager: { TAB_ID_NONE: -1, addFrame() {}, getTopURL: () => 'https://example.test/' },
            chrome: {
                management: { getSelf: () => new Promise(resolve => { decideInstall = resolve; }) },
                permissions: { contains: async () => true },
                runtime: { onMessage: { addListener() {} } },
                webRequest: {
                    ResourceType: { main_frame: 'main_frame', script: 'script' },
                    onBeforeRequest: { addListener: fn => { listener = fn; } },
                },
            },
        });
        vm.runInContext(shims.slice(begin, end).replace(/^export \{.*\};\r?$/gm, ''), context);
        vm.runInContext(base, context);
        const baseSuspend = vAPI.Net.prototype.suspend;
        vAPI.Net.prototype.suspend = function(...args) {
            suspensions += 1;
            return baseSuspend.apply(this, args);
        };
        vm.runInContext(ext.slice(0, start + 'vAPI.net.start();'.length), context);
        assert.equal(suspensions, 1, 'patching the base and subclass suspends exactly once');
        return {
            net: vAPI.net, reloaded, badges,
            request: (details = {}) => listener({ tabId: 1, type: 'script', url: 'https://example.test/file.js', ...details }),
            startFiltering: (listener, details = {}) => {
                if ( typeof vAPI.net.setBeforeRequestListener === 'function' ) {
                    vAPI.net.setBeforeRequestListener(listener, details);
                } else {
                    vAPI.net.setSuspendableListener(listener);
                    vAPI.net.unsuspend({ all: true, ...details });
                }
            },
            install: async installType => {
                decideInstall({ installType });
                await new Promise(resolve => setImmediate(resolve));
            },
        };
    };
    const admin = network();
    assert.equal(admin.request({ tabId: -1 }), undefined, 'background requests are never parked');
    const early = admin.request();
    assert.equal(typeof early?.then, 'function', 'park requests before install detection completes');
    let settled = false;
    early.then(() => { settled = true; });
    await admin.install('admin');
    assert.equal(settled, false, 'policy requests wait for filter readiness');
    const filtered = [];
    const otherTab = admin.request({ tabId: 2 });
    admin.startFiltering(details => { filtered.push(details.tabId); return { cancel: true }; });
    assert.equal((await early).cancel, true);
    assert.equal((await otherTab).cancel, true);
    assert.deepEqual(filtered, [ 1, 2 ], 'each tab filters its parked request exactly once');
    assert.deepEqual(admin.reloaded, [], 'held policy requests never trigger fallback reloads');
    assert.equal(admin.request({ tabId: 3 }).cancel, true, 'ready requests filter immediately');
    assert.deepEqual(filtered, [ 1, 2, 3 ]);

    const normal = network();
    const optimistic = normal.request();
    await normal.install('normal');
    assert.equal(await optimistic, undefined, 'unsupported async blocking releases optimistic requests');
    assert.equal(normal.net.hasUnprocessedRequest(1), true, 'released requests remain in upstream accounting');
    assert.ok(normal.badges.some(([, text]) => text === '!'), 'degraded startup keeps its warning badge');
    assert.equal(normal.request().cancel, true, 'non-policy installs fall back to cancellation');
    assert.equal(normal.request({ type: 'main_frame' }), undefined, 'fallback preserves main-frame exemption');
    normal.startFiltering(() => { throw new Error('fallback must not filter completed requests'); });
    assert.deepEqual(normal.reloaded, [ 1 ], 'fallback reloads the affected tab once');

    const disabled = network();
    await disabled.install('admin');
    const discarded = disabled.request();
    disabled.net.unsuspend({ all: true, discard: true, clear: false });
    assert.equal(await discarded, undefined, 'disabling suspension releases parked requests');
    assert.equal(disabled.request(), undefined, 'disabled suspension does not park later requests');
    disabled.startFiltering(() => { throw new Error('discarded requests must not be filtered'); }, { discard: true });
    assert.deepEqual(disabled.reloaded, []);

    const failed = network();
    await failed.install('admin');
    const pending = failed.request();
    failed.startFiltering(() => { throw new Error('filter failed'); });
    assert.equal(await pending, undefined, 'filter errors never leave a request parked forever');

    const ready = network();
    const completed = ready.request();
    ready.startFiltering(() => ({ cancel: true }));
    assert.equal((await completed).cancel, true);
    await ready.install('normal');
    assert.equal(ready.net.hasUnprocessedRequest(1), false, 'late install detection never requeues filtered requests');
    assert.deepEqual(ready.reloaded, []);
    console.log('Network runtime checks passed: early suspension, per-tab release, fallback, opt-out and filter errors.');
}
const source = fs.readFileSync(path.join(pkgDir, 'js/start.js'), 'utf8');

// Check the packaged loader independently of upstream's copy script. A
// missing trie module would otherwise silently fall back to JS at startup.
if ( /^\s*(?:µb\.)?staticNetFilteringEngine\.enableWASM\s*\(/m.test(source) ) {
    for ( const name of [ 'hntrie', 'biditrie' ] ) {
        const file = `js/wasm/${name}.wasm`;
        const bytes = fs.readFileSync(path.join(pkgDir, file));
        assert.ok(WebAssembly.validate(bytes), `startup requires a valid ${file}`);
    }
}

const match = /^([ \t]*)\/\/ https:\/\/github\.com\/uBlockOrigin\/uBlock-issues\/issues\/1547\r?\n\1if \( lastVersionInt === 0 && vAPI\.webextFlavor\.soup\.has\('chromium'\) \) \{\r?\n[\s\S]*?^\1\}/m.exec(source);
assert.ok(match, 'packaged first-install restart guard exists');

async function boot({ bin = {}, lastVersionInt = 0, chromium = true, writeFails = false } = {}) {
    const events = [];
    let saved;
    let finishWrite;
    const write = new Promise(resolve => { finishWrite = resolve; });
    const context = vm.createContext({
        lastVersionInt,
        vAPI: {
            app: { version: '1.75.1.16', restart: () => events.push('restart') },
            webextFlavor: { soup: new Set(chromium ? [ 'chromium' ] : []) },
            storage: { get: async () => bin },
        },
        chrome: { storage: { local: { set: async data => {
            events.push('write');
            if ( writeFails ) { throw new Error('storage unavailable'); }
            await write;
            saved = data;
            events.push('persisted');
        } } } },
        console: { error: () => events.push('error') },
    });
    const pending = vm.runInContext(`(async () => { ${match[0]}\nreturn 'continued'; })()`, context);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(events.includes('restart'), false, 'never restart before the durable write completes');
    finishWrite();
    const result = await pending;
    return { events, saved, result };
}

const first = await boot();
assert.deepEqual(first.events, [ 'write', 'persisted', 'restart' ]);
assert.equal(first.result, undefined, 'restart ends this startup');
assert.equal(first.saved.version, '1.75.1.16');
assert.equal(first.saved.mv3FirstInstallRestarted, true);
assert.equal(typeof first.saved.versionUpdateTime, 'number');

for ( const options of [
    { bin: first.saved },
    { bin: null },
    { lastVersionInt: 1750016 },
    { chromium: false },
] ) {
    const result = await boot(options);
    assert.deepEqual(result.events, [], 'existing marker, failed read, upgrade or non-Chromium boot never restarts');
    assert.equal(result.result, 'continued');
}
const failed = await boot({ writeFails: true });
assert.deepEqual(failed.events, [ 'write', 'error' ]);
assert.equal(failed.result, 'continued', 'failed persistence continues startup without a reload loop');
console.log('Startup runtime checks passed: durable write, once-only restart, storage failures and normal boot.');

const messaging = fs.readFileSync(path.join(pkgDir, 'js/messaging.js'), 'utf8').replace(/\r\n/g, '\n');
const background = fs.readFileSync(path.join(pkgDir, 'js/vapi-background.js'), 'utf8').replace(/\r\n/g, '\n');
const promiseMessaging = background.includes('async onDispatch(request, sender) {');
const helper = /^const whenReady = \(\( \) => \{[\s\S]*?^\}\)\(\);/m.exec(messaging)?.[0];
assert.ok(helper, 'packaged message readiness guard exists');
const handlerSource = channel => {
    const start = messaging.indexOf(`//      ${channel}\n`);
    assert.ok(start !== -1, `${channel} channel exists`);
    const end = messaging.indexOf('// <<<<< end of local scope', start);
    assert.ok(end > start, `${channel} scope exists`);
    const region = messaging.slice(start, end);
    const handler = /^(?:async function onMessage|const onMessage = function)\(/m.exec(region);
    assert.ok(handler, `${channel} handler exists`);
    return region.slice(handler.index);
};
const flush = () => new Promise(resolve => setImmediate(resolve));

async function messageDuringStartup(channel, what, state, workFails = false) {
    let ready;
    let fail;
    let timeout;
    let listener;
    let calls = 0;
    let mutations = 0;
    const replies = [];
    const data = { tabId: 1, available: { test: true }, cache: {} };
    const work = () => {
        calls += 1;
        if ( workFails ) { throw new Error('operation failed'); }
        return data;
    };
    const mutate = () => { mutations += 1; return work(); };
    const rules = { copyRules: mutate };
    const context = vm.createContext({
        vAPI: {
            defer: { once: () => new Promise(resolve => { timeout = resolve; }) },
            messaging: { listen: details => {
                assert.equal(details.name, channel);
                assert.equal(details.privileged, true, 'startup guard preserves privileged channels');
                listener = details.listener;
            } },
        },
        µb: {
            isReadyPromise: new Promise((resolve, reject) => { ready = resolve; fail = reject; }),
            pageStoreFromTabId: () => ({ toggleTrustedStatus: mutate }),
            openNewTab: mutate,
            savePermanentFirewallRules: mutate,
            saveHostnameSwitches: mutate,
            toggleHostnameSwitch: mutate,
            toggleFirewallRule: mutate,
            updateToolbarIcon() {},
        },
        popupDataFromRequest: async () => work(),
        popupDataFromTabId: work,
        launchReporter: async () => { work(); return 'https://example.test/report'; },
        getLists: async callback => { const value = work(); callback?.(value); return value; },
        getElementCount: async () => 42,
        sessionFirewall: rules, permanentFirewall: rules,
        sessionSwitches: rules, permanentSwitches: rules,
        cosmeticFilteringEngine: { removeFromSelectorCache() {} },
    });
    vm.runInContext(`${helper}\n${handlerSource(channel)}`, context);
    const send = request => new Promise((resolve, reject) => {
        const receive = value => { replies.push(value); resolve(value); };
        const result = listener(request, {}, receive);
        if ( promiseMessaging ) { Promise.resolve(result).then(receive, reject); }
    });
    if ( channel === 'popupPanel' ) {
        assert.equal(await send({ what: 'getScriptCount', tabId: 1 }), 42,
            'unrelated popup commands do not wait for startup');
        replies.length = 0;
    }
    const pending = send({ what, tabId: 1, desHostnames: {} });
    await flush();
    assert.equal(calls, 0, `${what}: no work before readiness`);
    assert.equal(replies.length, 0, `${what}: no premature reply`);
    if ( state === 'ready' ) { ready(); }
    if ( state === 'failed' ) { fail(new Error('startup failed')); }
    if ( state === 'timeout' ) { timeout(); }
    const response = await pending;
    if ( state === 'ready' && workFails === false ) {
        assert.ok(calls > 0, `${what}: performs work after readiness`);
    } else if ( what === 'getLists' ) {
        assert.deepEqual(JSON.parse(JSON.stringify(response)), { available: {}, cache: {} });
    } else if ( what === 'getPopupData' && workFails ) {
        assert.deepEqual(JSON.parse(JSON.stringify(response)), {});
    }
    if ( state !== 'ready' ) {
        assert.equal(mutations, 0, `${what}: failed startup never mutates state`);
        const beforeLateReadiness = calls;
        ready();
        await flush();
        assert.equal(calls, beforeLateReadiness, `${what}: late readiness never replays a timed-out command`);
    }
    timeout();
    await flush();
    assert.equal(replies.length, 1, `${what}: answers exactly once`);
}

for ( const state of [ 'ready', 'failed', 'timeout' ] ) {
    for ( const what of [
        'getPopupData', 'launchReporter', 'revertFirewallRules', 'saveFirewallRules',
        'toggleHostnameSwitch', 'toggleFirewallRule', 'toggleTrustedStatus',
    ] ) {
        await messageDuringStartup('popupPanel', what, state);
    }
    await messageDuringStartup('dashboard', 'getLists', state);
}
for ( const [ channel, what ] of [
    [ 'popupPanel', 'getPopupData' ], [ 'popupPanel', 'launchReporter' ],
    [ 'dashboard', 'getLists' ],
] ) {
    await messageDuringStartup(channel, what, 'ready', true);
}

const post = fs.readFileSync(path.join(pkgDir, 'js/mv3-post.js'), 'utf8').replace(/\r\n/g, '\n');
const auditSource = /^ {4}const auditBoot = async \( \) => \{[\s\S]*?^ {4}\};/m.exec(post)?.[0];
assert.ok(auditSource, 'packaged boot audit exists');
for ( const current of [ true, false ] ) {
    const engine = { getFilterCount: () => 1 };
    const ubo = { readyToFilter: true };
    if ( current ) { ubo.staticNetFilteringEngine = engine; }
    const context = vm.createContext({
        µb: ubo,
        staticNetFiltering: current ? {} : { default: engine },
        vAPI: { storage: { get: async () => ({ selectedFilterLists: [ 'test' ] }) } },
    });
    const audit = vm.runInContext(`${auditSource}\nauditBoot`, context);
    assert.equal(await audit(), null, 'a populated engine passes the boot audit');
    const empty = { getFilterCount: () => 0 };
    if ( current ) { ubo.staticNetFilteringEngine = empty; }
    else { context.staticNetFiltering.default = empty; }
    assert.equal(await audit(), 'no compiled net-filtering data despite a non-empty filter-list selection',
        'the audit reads the active engine after replacement');
    context.vAPI.storage.get = async () => ({ selectedFilterLists: [] });
    assert.equal(await audit(), null, 'an empty selection permits an empty engine');
    context.vAPI.storage.get = async () => null;
    assert.equal(await audit(), 'storage read failed');
    ubo.readyToFilter = false;
    assert.equal(await audit(), 'boot did not reach readyToFilter');
}
console.log('Boot audit runtime checks passed: current and legacy engines, replacement, empty selection and failures.');

const wrapper = /\{\n {4}const origHandler = vAPI\.messaging\.defaultHandler;[\s\S]*?\n\}/.exec(post)?.[0];
assert.ok(wrapper, 'packaged userSettings response wrapper exists');
for ( const callbacks of [ true, false ] ) {
    for ( const supported of [ true, false ] ) {
        const response = { cloudStorageEnabled: true, otherSetting: true };
        const context = vm.createContext({
            Object,
            µb: { cloudStorageSupported: supported },
            vAPI: { messaging: { defaultHandler: callbacks
                ? (request, sender, callback) => callback(response)
                : async () => response,
            } },
        });
        vm.runInContext(wrapper, context);
        const send = what => new Promise(resolve => {
            const result = context.vAPI.messaging.defaultHandler({ what }, {}, callbacks ? resolve : undefined);
            if ( callbacks === false ) { Promise.resolve(result).then(resolve); }
        });
        assert.equal(await send('otherCommand'), response, 'unrelated responses pass through');
        assert.equal(response.cloudStorageEnabled, true);
        assert.equal(await send('userSettings'), response);
        assert.equal(response.cloudStorageEnabled, supported ? true : undefined);
        assert.equal(response.otherSetting, true, 'unrelated settings are preserved');
    }
}
if ( promiseMessaging ) {
    const start = background.indexOf('vAPI.messaging = {');
    const end = background.indexOf('\n};', start);
    assert.ok(start !== -1 && end > start, 'upstream messaging transport exists');
    const context = vm.createContext({
        vAPI: { getURL: () => 'chrome-extension://test/' },
        ubolog() {},
    });
    const origin = /^const EXTENSION_ORIGIN = .*;\r?$/m.exec(background)?.[0] || '';
    vm.runInContext(`${origin}\n${background.slice(start, end + 3)}`, context);
    const transport = context.vAPI.messaging;
    const sender = { origin: 'chrome-extension://test', url: 'chrome-extension://test/popup.html' };
    let calls = 0;
    transport.listen({ name: 'probe', privileged: true, listener: request => {
        calls += 1;
        return request.what;
    } });
    transport.setup(() => { calls += 1; });
    for ( const what of [ 'mv3ForkStatus', 'mv3ShimsKeepalive' ] ) {
        const replies = [];
        assert.equal(transport.onMessage({ what }, sender, response => replies.push(response)), undefined,
            `${what}: upstream leaves raw fork messages to their own listener`);
        await flush();
        assert.equal(replies.length, 0, `${what}: upstream never wins the response race`);
    }
    for ( const origin of [ 'chrome-extension://test', 'https://example.test' ] ) {
        const response = await new Promise(resolve => {
            assert.equal(transport.onMessage({ channel: 'probe', msg: { what: 'reply' } },
                { ...sender, origin }, resolve), true, 'upstream keeps its async response channel open');
        });
        assert.equal(response, origin === sender.origin ? 'reply' : undefined);
    }
    assert.equal(calls, 1, 'unprivileged and raw messages never reach privileged handlers');
}
console.log(`Messaging runtime checks passed (${promiseMessaging ? 'promises' : 'callbacks'}): readiness, timeout, failures, once-only replies, settings and dispatch.`);
