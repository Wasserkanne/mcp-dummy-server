#!/usr/bin/env node
// server.js — Dummy-MCP-Server über stdio (JSON-RPC 2.0, zeilengetrennt)
// Unterstützt den klassischen Handshake (2024-11-05 bis 2025-11-25) sowie
// die zustandslose Protokollversion 2026-07-28 (server/discover, resultType).
// Nutzt ausschließlich eingebaute Node-Module. Start: node server.js
'use strict';

const readline = require('node:readline');
const crypto = require('node:crypto');
const pkg = require('./package.json');

const SERVER_INFO = {
    name: 'mcp-dummy-server',
    title: 'Dummy MCP Server',
    version: pkg.version,
    description: pkg.description,
};

const STATELESS_VERSION = '2026-07-28';
const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SUPPORTED_VERSIONS = [STATELESS_VERSION, ...LEGACY_VERSIONS];

const CAPABILITIES = {
    tools: { listChanged: false },
    resources: { subscribe: false, listChanged: false },
    prompts: { listChanged: false },
};

const INSTRUCTIONS =
    'Dummy-MCP-Server zum Testen von MCP-Clients. ' +
    'Bietet die Tools echo, add, roll_dice und current_time, ' +
    'die Ressourcen dummy://info und dummy://greeting ' +
    'sowie den Prompt greet.';

const CACHE_TTL_MS = 60000;

const ERR = {
    parse: -32700,
    invalidRequest: -32600,
    methodNotFound: -32601,
    invalidParams: -32602,
    internal: -32603,
    unsupportedVersion: -32022,
    resourceNotFoundLegacy: -32002,
};

const DEBUG = process.env.MCP_DUMMY_DEBUG === '1' || process.argv.includes('--debug');

// ============================================
// Tool-, Ressourcen- und Prompt-Definitionen
// ============================================
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

const TOOLS = [
    {
        name: 'echo',
        title: 'Echo',
        description: 'Gibt den übergebenen Text zurück (optional in Großbuchstaben).',
        inputSchema: {
            type: 'object',
            properties: {
                text: { type: 'string', description: 'Text, der zurückgegeben werden soll.' },
                uppercase: { type: 'boolean', description: 'Text in Großbuchstaben zurückgeben.', default: false },
            },
            required: ['text'],
            additionalProperties: false,
        },
        outputSchema: {
            type: 'object',
            properties: { text: { type: 'string' } },
            required: ['text'],
            additionalProperties: false,
        },
        annotations: { ...READ_ONLY, idempotentHint: true },
    },
    {
        name: 'add',
        title: 'Addieren',
        description: 'Addiert zwei Zahlen.',
        inputSchema: {
            type: 'object',
            properties: {
                a: { type: 'number', description: 'Erste Zahl.' },
                b: { type: 'number', description: 'Zweite Zahl.' },
            },
            required: ['a', 'b'],
            additionalProperties: false,
        },
        outputSchema: {
            type: 'object',
            properties: { sum: { type: 'number' } },
            required: ['sum'],
            additionalProperties: false,
        },
        annotations: { ...READ_ONLY, idempotentHint: true },
    },
    {
        name: 'roll_dice',
        title: 'Würfeln',
        description: 'Würfelt mit einem virtuellen Würfel (Standard: 1 W6).',
        inputSchema: {
            type: 'object',
            properties: {
                sides: { type: 'integer', minimum: 2, maximum: 1000, default: 6, description: 'Anzahl der Seiten (2–1000).' },
                count: { type: 'integer', minimum: 1, maximum: 100, default: 1, description: 'Anzahl der Würfe (1–100).' },
            },
            additionalProperties: false,
        },
        outputSchema: {
            type: 'object',
            properties: {
                rolls: { type: 'array', items: { type: 'integer' }, description: 'Einzelergebnisse.' },
                sum: { type: 'integer', description: 'Summe der Ergebnisse.' },
            },
            required: ['rolls', 'sum'],
            additionalProperties: false,
        },
        annotations: { ...READ_ONLY, idempotentHint: false },
    },
    {
        name: 'current_time',
        title: 'Aktuelle Zeit',
        description: 'Liefert die aktuelle Serverzeit als ISO-8601-String und Unix-Zeitstempel.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        outputSchema: {
            type: 'object',
            properties: {
                iso: { type: 'string', description: 'ISO-8601-Zeitstempel (UTC).' },
                unix: { type: 'integer', description: 'Unix-Zeitstempel in Sekunden.' },
            },
            required: ['iso', 'unix'],
            additionalProperties: false,
        },
        annotations: { ...READ_ONLY, idempotentHint: false },
    },
];

const RESOURCES = [
    {
        uri: 'dummy://info',
        name: 'info',
        title: 'Server-Info',
        description: 'Name, Version, unterstützte Protokollversionen und eine Übersicht aller Tools, Ressourcen und Prompts.',
        mimeType: 'application/json',
    },
    {
        uri: 'dummy://greeting',
        name: 'greeting',
        title: 'Begrüßung',
        description: 'Statischer Begrüßungstext.',
        mimeType: 'text/plain',
    },
];

const RESOURCE_TEMPLATES = [
    {
        uriTemplate: 'dummy://items/{id}',
        name: 'dummy_item',
        title: 'Dummy-Eintrag',
        description: 'Liefert einen Dummy-Eintrag zu einer numerischen ID.',
        mimeType: 'application/json',
    },
];

const PROMPTS = [
    {
        name: 'greet',
        title: 'Begrüßung',
        description: 'Erzeugt eine einfache Begrüßungsnachricht.',
        arguments: [
            { name: 'name', description: 'Name der Person, die begrüßt werden soll.', required: true },
        ],
    },
];

// ============================================
// Fehler & Helfer
// ============================================
class McpError extends Error {
    constructor(code, message, data) {
        super(message);
        this.code = code;
        this.data = data;
    }
}

function log(message) {
    process.stderr.write(`[mcp-dummy-server] ${message}\n`);
}

function invalidParams(message) {
    return new McpError(ERR.invalidParams, message);
}

function requireObject(value, name) {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
        throw invalidParams(`${name} muss ein Objekt sein`);
    }
    return value;
}

function requireString(value, name) {
    if (typeof value !== 'string') {
        throw invalidParams(`${name} muss ein String sein`);
    }
    return value;
}

function structured(text, data) {
    return { content: [{ type: 'text', text }], structuredContent: data };
}

function toolError(message) {
    return { content: [{ type: 'text', text: message }], isError: true };
}

// ============================================
// Tool-Logik
// ============================================
const TOOL_HANDLERS = {
    echo(args) {
        if (typeof args.text !== 'string') {
            return toolError('Argument "text" (String) fehlt.');
        }
        if (args.uppercase !== undefined && typeof args.uppercase !== 'boolean') {
            return toolError('Argument "uppercase" muss ein Boolean sein.');
        }
        const text = args.uppercase ? args.text.toUpperCase() : args.text;
        return structured(text, { text });
    },

    add(args) {
        if (typeof args.a !== 'number' || !Number.isFinite(args.a)) {
            return toolError('Argument "a" muss eine endliche Zahl sein.');
        }
        if (typeof args.b !== 'number' || !Number.isFinite(args.b)) {
            return toolError('Argument "b" muss eine endliche Zahl sein.');
        }
        const sum = args.a + args.b;
        return structured(`${args.a} + ${args.b} = ${sum}`, { sum });
    },

    roll_dice(args) {
        const sides = args.sides === undefined ? 6 : args.sides;
        const count = args.count === undefined ? 1 : args.count;
        if (!Number.isInteger(sides) || sides < 2 || sides > 1000) {
            return toolError('Argument "sides" muss eine ganze Zahl zwischen 2 und 1000 sein.');
        }
        if (!Number.isInteger(count) || count < 1 || count > 100) {
            return toolError('Argument "count" muss eine ganze Zahl zwischen 1 und 100 sein.');
        }
        const rolls = Array.from({ length: count }, () => crypto.randomInt(1, sides + 1));
        const sum = rolls.reduce((acc, n) => acc + n, 0);
        return structured(`Würfel (${sides} Seiten, ${count}x): ${rolls.join(', ')} (Summe ${sum})`, { rolls, sum });
    },

    current_time() {
        const now = new Date();
        const data = { iso: now.toISOString(), unix: Math.floor(now.getTime() / 1000) };
        return structured(data.iso, data);
    },
};

function handleToolCall(params) {
    const name = requireString(params.name, 'name');
    const args = params.arguments === undefined ? {} : requireObject(params.arguments, 'arguments');
    const handler = Object.prototype.hasOwnProperty.call(TOOL_HANDLERS, name) ? TOOL_HANDLERS[name] : null;
    if (!handler) {
        throw invalidParams(`Unbekanntes Tool: ${name}`);
    }
    return handler(args);
}

// ============================================
// Ressourcen- & Prompt-Logik
// ============================================
function handleResourceRead(params, ctx) {
    const uri = requireString(params.uri, 'uri');

    if (uri === 'dummy://info') {
        const text = JSON.stringify({
            server: SERVER_INFO,
            supportedVersions: SUPPORTED_VERSIONS,
            tools: TOOLS.map(t => t.name),
            resources: RESOURCES.map(r => r.uri),
            prompts: PROMPTS.map(p => p.name),
        }, null, 2);
        return { contents: [{ uri, mimeType: 'application/json', text }] };
    }

    if (uri === 'dummy://greeting') {
        return { contents: [{ uri, mimeType: 'text/plain', text: 'Hallo vom Dummy-MCP-Server!' }] };
    }

    const match = /^dummy:\/\/items\/(\d+)$/.exec(uri);
    if (match) {
        const id = Number(match[1]);
        const text = JSON.stringify({ id, name: `Dummy-Eintrag ${id}`, dummy: true }, null, 2);
        return { contents: [{ uri, mimeType: 'application/json', text }] };
    }

    // 2026-07-28 nutzt -32602 statt des früheren -32002
    const code = ctx.stateless ? ERR.invalidParams : ERR.resourceNotFoundLegacy;
    throw new McpError(code, `Unbekannte Ressource: ${uri}`);
}

function handlePromptGet(params) {
    const name = requireString(params.name, 'name');
    if (name !== 'greet') {
        throw invalidParams(`Unbekannter Prompt: ${name}`);
    }
    const args = params.arguments === undefined ? {} : requireObject(params.arguments, 'arguments');
    const person = requireString(args.name, 'arguments.name');
    if (!person.trim()) {
        throw invalidParams('arguments.name darf nicht leer sein');
    }
    return {
        description: 'Begrüßung',
        messages: [
            {
                role: 'user',
                content: { type: 'text', text: `Hallo ${person}! Dies ist eine Dummy-Nachricht vom MCP-Server.` },
            },
        ],
    };
}

// ============================================
// Handshake / Discovery
// ============================================
function handleInitialize(params) {
    const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
    const protocolVersion = LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0];
    return {
        protocolVersion,
        capabilities: CAPABILITIES,
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
    };
}

function handleDiscover() {
    return {
        supportedVersions: [STATELESS_VERSION],
        capabilities: CAPABILITIES,
        instructions: INSTRUCTIONS,
    };
}

// ============================================
// Methoden-Tabelle
// ============================================
const HANDLERS = {
    initialize: (params) => handleInitialize(params),
    ping: () => ({}),
    'server/discover': () => handleDiscover(),
    'tools/list': () => ({ tools: TOOLS }),
    'tools/call': (params) => handleToolCall(params),
    'resources/list': () => ({ resources: RESOURCES }),
    'resources/templates/list': () => ({ resourceTemplates: RESOURCE_TEMPLATES }),
    'resources/read': (params, ctx) => handleResourceRead(params, ctx),
    'prompts/list': () => ({ prompts: PROMPTS }),
    'prompts/get': (params) => handlePromptGet(params),
};

const CACHEABLE_METHODS = new Set([
    'server/discover',
    'tools/list',
    'resources/list',
    'resources/templates/list',
    'resources/read',
    'prompts/list',
]);

// ============================================
// JSON-RPC-Verarbeitung
// ============================================
function send(payload) {
    process.stdout.write(JSON.stringify(payload) + '\n');
}

function sendResult(id, result) {
    send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    send({ jsonrpc: '2.0', id: id === undefined ? null : id, error });
}

function buildContext(method, params) {
    const meta = params._meta;
    if (meta === undefined) {
        return { stateless: method === 'server/discover' };
    }
    requireObject(meta, '_meta');
    const requested = meta['io.modelcontextprotocol/protocolVersion'];
    if (requested === undefined) {
        return { stateless: method === 'server/discover' };
    }
    if (typeof requested !== 'string') {
        throw invalidParams('_meta["io.modelcontextprotocol/protocolVersion"] muss ein String sein');
    }
    if (method === 'server/discover') {
        return { stateless: true };
    }
    if (requested !== STATELESS_VERSION) {
        throw new McpError(ERR.unsupportedVersion, 'Unsupported protocol version', {
            supported: [STATELESS_VERSION],
            requested,
        });
    }
    return { stateless: true, requestedVersion: requested };
}

function finalizeResult(method, result, ctx) {
    if (!ctx.stateless) {
        return result;
    }
    const out = result && typeof result === 'object' ? { ...result } : {};
    const meta = out._meta && typeof out._meta === 'object' ? { ...out._meta } : {};
    meta['io.modelcontextprotocol/serverInfo'] = SERVER_INFO;
    out._meta = meta;
    out.resultType = 'complete';
    if (CACHEABLE_METHODS.has(method)) {
        out.ttlMs = CACHE_TTL_MS;
        out.cacheScope = 'public';
    }
    return out;
}

function handleMessage(msg) {
    if (msg === null || typeof msg !== 'object' || Array.isArray(msg)) {
        sendError(null, ERR.invalidRequest, 'Invalid Request');
        return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id');
    const id = hasId ? msg.id : undefined;

    if (msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
        if (hasId) sendError(id, ERR.invalidRequest, 'Invalid Request');
        return;
    }

    if (!hasId) {
        // Benachrichtigung (z. B. notifications/initialized): keine Antwort senden
        if (DEBUG) log(`Benachrichtigung ignoriert: ${msg.method}`);
        return;
    }

    try {
        if (msg.params !== undefined && (msg.params === null || typeof msg.params !== 'object' || Array.isArray(msg.params))) {
            throw invalidParams('params muss ein Objekt sein');
        }
        const params = msg.params === undefined ? {} : msg.params;
        const handler = Object.prototype.hasOwnProperty.call(HANDLERS, msg.method) ? HANDLERS[msg.method] : null;
        if (!handler) {
            throw new McpError(ERR.methodNotFound, `Method not found: ${msg.method}`);
        }
        const ctx = buildContext(msg.method, params);
        const rawResult = handler(params, ctx);
        sendResult(id, finalizeResult(msg.method, rawResult, ctx));
    } catch (err) {
        if (err instanceof McpError) {
            sendError(id, err.code, err.message, err.data);
        } else {
            if (DEBUG) log(err.stack || String(err));
            sendError(id, ERR.internal, 'Internal error');
        }
    }
}

function processLine(line) {
    const text = line.trim();
    if (!text) return;

    let msg;
    try {
        msg = JSON.parse(text);
    } catch (err) {
        if (DEBUG) log(`Parse-Fehler: ${err.message}`);
        sendError(null, ERR.parse, 'Parse error');
        return;
    }
    handleMessage(msg);
}

// ============================================
// Start & CLI
// ============================================
function startServer() {
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
    rl.on('line', processLine);
    rl.on('close', () => {
        if (DEBUG) log('stdin geschlossen, Server beendet.');
    });
    process.stdout.on('error', (err) => {
        if (err.code === 'EPIPE') process.exit(0);
    });
    if (DEBUG) log(`mcp-dummy-server ${pkg.version} bereit (stdio).`);
}

function printHelp() {
    console.log(`mcp-dummy-server ${pkg.version}

Abhängigkeitsfreier Dummy-MCP-Server über stdio (JSON-RPC 2.0, zeilengetrennt).

Aufruf:
  node server.js            Server starten (spricht MCP über stdin/stdout)
  node server.js --debug    Debug-Ausgaben auf stderr
  node server.js --version  Version ausgeben
  node server.js --help     Diese Hilfe anzeigen

Umgebungsvariablen:
  MCP_DUMMY_DEBUG=1         Debug-Ausgaben auf stderr aktivieren
`);
}

function main() {
    const args = process.argv.slice(2);
    if (args.includes('--help') || args.includes('-h')) {
        printHelp();
        return;
    }
    if (args.includes('--version') || args.includes('-V')) {
        console.log(pkg.version);
        return;
    }
    startServer();
}

if (require.main === module) {
    main();
}

module.exports = { SERVER_INFO, SUPPORTED_VERSIONS, TOOLS, RESOURCES, RESOURCE_TEMPLATES, PROMPTS, processLine };
