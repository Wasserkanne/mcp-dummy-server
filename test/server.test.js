// test/server.test.js — Integrationstests für den Dummy-MCP-Server (startet server.js als Kindprozess)
// Aufruf: node --test  (oder npm test)
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const path = require('node:path');
const readline = require('node:readline');

const SERVER = path.join(__dirname, '..', 'server.js');
const STATELESS_META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };

function startServer() {
    const child = spawn(process.execPath, [SERVER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, MCP_DUMMY_DEBUG: '' },
    });
    const rl = readline.createInterface({ input: child.stdout });
    const received = [];
    const waiters = [];
    let stderr = '';
    let nextId = 1;

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });

    rl.on('line', line => {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            assert.fail(`Server schrieb ungültiges JSON: ${line}`);
        }
        received.push(msg);
        for (let i = 0; i < waiters.length; i++) {
            if (waiters[i].pred(msg)) {
                const waiter = waiters.splice(i, 1)[0];
                clearTimeout(waiter.timer);
                waiter.resolve(msg);
                return;
            }
        }
    });

    function waitFor(pred, label, timeoutMs = 3000) {
        return new Promise((resolve, reject) => {
            const waiter = { pred, resolve, timer: null };
            waiter.timer = setTimeout(() => {
                const idx = waiters.indexOf(waiter);
                if (idx >= 0) waiters.splice(idx, 1);
                reject(new Error(`Timeout beim Warten auf ${label}; empfangen: ${JSON.stringify(received)}; stderr: ${stderr}`));
            }, timeoutMs);
            waiters.push(waiter);
        });
    }

    return {
        child,
        received,
        get stderr() { return stderr; },
        waitFor,

        request(method, params, meta) {
            const id = nextId++;
            const message = { jsonrpc: '2.0', id, method };
            if (params !== undefined || meta !== undefined) {
                message.params = { ...(params || {}) };
                if (meta !== undefined) message.params._meta = meta;
            }
            child.stdin.write(JSON.stringify(message) + '\n');
            return waitFor(m => m.id === id, `${method} (id ${id})`);
        },

        notify(method, params) {
            const message = { jsonrpc: '2.0', method };
            if (params !== undefined) message.params = params;
            child.stdin.write(JSON.stringify(message) + '\n');
        },

        raw(text) {
            child.stdin.write(text);
        },

        async close() {
            for (const waiter of waiters.splice(0)) {
                clearTimeout(waiter.timer);
            }
            child.stdin.end();
            await new Promise(resolve => {
                if (child.exitCode !== null) return resolve();
                const timer = setTimeout(() => {
                    child.kill();
                    resolve();
                }, 2000);
                child.once('exit', () => {
                    clearTimeout(timer);
                    resolve();
                });
            });
        },
    };
}

test('Legacy-Handshake (2025-06-18): initialize, Tools, Ressourcen, Prompts', async (t) => {
    const client = startServer();
    t.after(() => client.close());

    const init = await client.request('initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '0.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'mcp-dummy-server');
    assert.equal(init.result.serverInfo.version, require('../package.json').version);
    assert.equal(typeof init.result.capabilities.tools, 'object');
    assert.equal('resultType' in init.result, false);
    assert.match(init.result.instructions, /Dummy-MCP-Server/);

    client.notify('notifications/initialized');

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    assert.deepEqual(list.result.tools.map(tool => tool.name), ['echo', 'add', 'roll_dice', 'current_time']);
    assert.equal('ttlMs' in list.result, false);

    // Unbekannte Protokollversion -> Fallback auf die neueste Legacy-Version
    const initOld = await client.request('initialize', { protocolVersion: '1999-01-01', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(initOld.result.protocolVersion, '2025-11-25');

    // Tools
    const echo = await client.request('tools/call', { name: 'echo', arguments: { text: 'hallo', uppercase: true } });
    assert.equal(echo.result.isError, undefined);
    assert.equal(echo.result.content[0].text, 'HALLO');
    assert.deepEqual(echo.result.structuredContent, { text: 'HALLO' });

    const add = await client.request('tools/call', { name: 'add', arguments: { a: 7, b: 5 } });
    assert.equal(add.result.content[0].text, '7 + 5 = 12');
    assert.deepEqual(add.result.structuredContent, { sum: 12 });

    const invalid = await client.request('tools/call', { name: 'add', arguments: { a: '7', b: 5 } });
    assert.equal(invalid.result.isError, true);
    assert.match(invalid.result.content[0].text, /"a"/);

    const dice = await client.request('tools/call', { name: 'roll_dice', arguments: { sides: 20, count: 5 } });
    const { rolls, sum } = dice.result.structuredContent;
    assert.equal(rolls.length, 5);
    assert.ok(rolls.every(n => Number.isInteger(n) && n >= 1 && n <= 20));
    assert.equal(sum, rolls.reduce((acc, n) => acc + n, 0));

    const time = await client.request('tools/call', { name: 'current_time', arguments: {} });
    assert.match(time.result.structuredContent.iso, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(typeof time.result.structuredContent.unix, 'number');

    const unknownTool = await client.request('tools/call', { name: 'gibt_es_nicht', arguments: {} });
    assert.equal(unknownTool.error.code, -32602);

    // Ressourcen
    const resources = await client.request('resources/list');
    assert.deepEqual(resources.result.resources.map(r => r.uri), ['dummy://info', 'dummy://greeting']);

    const templates = await client.request('resources/templates/list');
    assert.deepEqual(templates.result.resourceTemplates.map(r => r.uriTemplate), ['dummy://items/{id}']);

    const info = await client.request('resources/read', { uri: 'dummy://info' });
    const infoJson = JSON.parse(info.result.contents[0].text);
    assert.equal(infoJson.server.name, 'mcp-dummy-server');

    const greeting = await client.request('resources/read', { uri: 'dummy://greeting' });
    assert.equal(greeting.result.contents[0].text, 'Hallo vom Dummy-MCP-Server!');

    const item = await client.request('resources/read', { uri: 'dummy://items/42' });
    assert.deepEqual(JSON.parse(item.result.contents[0].text), { id: 42, name: 'Dummy-Eintrag 42', dummy: true });

    const missingResource = await client.request('resources/read', { uri: 'dummy://gibt-es-nicht' });
    assert.equal(missingResource.error.code, -32002);

    // Prompts
    const prompts = await client.request('prompts/list');
    assert.deepEqual(prompts.result.prompts.map(p => p.name), ['greet']);

    const prompt = await client.request('prompts/get', { name: 'greet', arguments: { name: 'Nina' } });
    assert.equal(prompt.result.messages[0].role, 'user');
    assert.match(prompt.result.messages[0].content.text, /Hallo Nina!/);

    const badPrompt = await client.request('prompts/get', { name: 'greet', arguments: {} });
    assert.equal(badPrompt.error.code, -32602);
});

test('Stateless-Protokoll 2026-07-28: server/discover und _meta', async (t) => {
    const client = startServer();
    t.after(() => client.close());

    const discover = await client.request('server/discover');
    assert.equal(discover.result.resultType, 'complete');
    assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
    assert.equal(discover.result._meta['io.modelcontextprotocol/serverInfo'].name, 'mcp-dummy-server');
    assert.equal(discover.result.cacheScope, 'public');
    assert.equal(typeof discover.result.ttlMs, 'number');
    assert.equal(typeof discover.result.capabilities.tools, 'object');
    assert.match(discover.result.instructions, /Dummy-MCP-Server/);

    const list = await client.request('tools/list', {}, STATELESS_META);
    assert.equal(list.result.resultType, 'complete');
    assert.equal(list.result.ttlMs, 60000);
    assert.equal(list.result.cacheScope, 'public');
    assert.equal(list.result._meta['io.modelcontextprotocol/serverInfo'].version, require('../package.json').version);
    assert.equal(list.result.tools.length, 4);

    const add = await client.request('tools/call', { name: 'add', arguments: { a: 2, b: 3 } }, STATELESS_META);
    assert.equal(add.result.resultType, 'complete');
    assert.equal(add.result._meta['io.modelcontextprotocol/serverInfo'].name, 'mcp-dummy-server');
    assert.deepEqual(add.result.structuredContent, { sum: 5 });
    assert.equal('ttlMs' in add.result, false);

    const prompt = await client.request('prompts/get', { name: 'greet', arguments: { name: 'Test' } }, STATELESS_META);
    assert.equal(prompt.result.resultType, 'complete');
    assert.equal('ttlMs' in prompt.result, false);

    const resource = await client.request('resources/read', { uri: 'dummy://greeting' }, STATELESS_META);
    assert.equal(resource.result.resultType, 'complete');
    assert.equal(resource.result.ttlMs, 60000);

    const missing = await client.request('resources/read', { uri: 'dummy://nope' }, STATELESS_META);
    assert.equal(missing.error.code, -32602);

    const unsupported = await client.request('tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': '1999-01-01' });
    assert.equal(unsupported.error.code, -32022);
    assert.deepEqual(unsupported.error.data, { supported: ['2026-07-28'], requested: '1999-01-01' });
});

test('Fehlerfälle und Benachrichtigungen', async (t) => {
    const client = startServer();
    t.after(() => client.close());

    const unknownMethod = await client.request('gibt/es/nicht');
    assert.equal(unknownMethod.error.code, -32601);

    const badMeta = await client.request('tools/list', {}, { 'io.modelcontextprotocol/protocolVersion': 123 });
    assert.equal(badMeta.error.code, -32602);

    // Parse-Fehler: Antwort mit id null, danach funktioniert der Server weiter
    client.raw('{kein json\n');
    const parseError = await client.waitFor(m => m.id === null && m.error, 'Parse-Fehler');
    assert.equal(parseError.error.code, -32700);

    // Batches werden nicht unterstützt
    client.raw('[1,2,3]\n');
    const invalidRequest = await client.waitFor(m => m.id === null && m.error && m.error.code === -32600, 'Invalid Request');
    assert.equal(invalidRequest.error.code, -32600);

    // Benachrichtigungen erhalten keine Antwort
    const before = client.received.length;
    client.notify('notifications/initialized');
    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});
    assert.equal(client.received.length, before + 1);
});

test('CLI: --version und --help', () => {
    const version = execFileSync(process.execPath, [SERVER, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(version, require('../package.json').version);

    const help = execFileSync(process.execPath, [SERVER, '--help'], { encoding: 'utf8' });
    assert.match(help, /Dummy-MCP-Server/);
    assert.match(help, /--debug/);
});
