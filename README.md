# mcp-dummy-server

Abhängigkeitsfreier **Dummy-MCP-Server** über stdio (JSON-RPC 2.0, zeilengetrennt) zum Testen von
MCP-Clients wie OpenCode, Claude Desktop oder dem MCP Inspector.

Der Server beantwortet den klassischen `initialize`-Handshake (Protokollversionen 2024-11-05 bis
2025-11-25) **und** die zustandslose Revision 2026-07-28 (`server/discover`, `resultType`,
`_meta`-Versionierung). Er nutzt ausschließlich eingebaute Node-Module – kein `npm install` nötig.

## Voraussetzungen

- Node.js ab Version 18 (getestet mit Node 26)

## Start

Clients starten den Server selbst:

```
node server.js
```

Direkt aufgerufen liest der Server JSON-RPC-Nachrichten von `stdin` (eine JSON-Zeile pro Nachricht)
und antwortet auf `stdout`. Zum Ausprobieren in PowerShell:

```powershell
'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"test","version":"0.1.0"}}}' | node server.js
```

Weitere Optionen:

```
node server.js --debug     Debug-Ausgaben auf stderr
node server.js --version   Version ausgeben
node server.js --help      Hilfe anzeigen
```

Alternativ per Umgebungsvariable `MCP_DUMMY_DEBUG=1`.

## Einbindung in OpenCode

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "dummy": {
        "type": "local",
        "command": ["node", "Z:\\work\\GITHUB\\mcp-dummy-server\\server.js"]
      }
    }
  }
}
```

OpenCode probiert standardmäßig zuerst die Revision 2026-07-28 (`server/discover`) und fällt
ansonsten auf den Legacy-Handshake zurück – beides unterstützt dieser Server.

## Einbindung in Claude Desktop / generische MCP-Clients

```json
{
  "mcpServers": {
    "dummy": {
      "command": "node",
      "args": ["C:\\Pfad\\zu\\mcp-dummy-server\\server.js"]
    }
  }
}
```

## Funktionen

### Tools

| Tool | Argumente | Rückgabe (`structuredContent`) |
|---|---|---|
| `echo` | `text` (String, Pflicht), `uppercase` (Boolean, optional) | `{ text }` |
| `add` | `a`, `b` (Zahlen, Pflicht) | `{ sum }` |
| `roll_dice` | `sides` (2–1000, Standard 6), `count` (1–100, Standard 1) | `{ rolls, sum }` |
| `current_time` | – | `{ iso, unix }` |

Jedes Tool liefert zusätzlich einen Textinhalt; alle Tools haben ein `outputSchema`.
Ungültige Argumente führen zu einem Tool-Ergebnis mit `isError: true`, unbekannte Tools zu einem
Protokollfehler (`-32602`).

### Ressourcen

| URI | Typ | Inhalt |
|---|---|---|
| `dummy://info` | statisch | Server-Info, Protokollversionen, Übersicht aller Tools/Ressourcen/Prompts (JSON) |
| `dummy://greeting` | statisch | Begrüßungstext |
| `dummy://items/{id}` | Template | Dummy-Eintrag zur numerischen ID (JSON) |

### Prompts

| Prompt | Argumente | Inhalt |
|---|---|---|
| `greet` | `name` (Pflicht) | Einfache Begrüßungsnachricht als User-Message |

## Protokoll

- **Transport:** stdio, ein JSON-RPC-2.0-Objekt pro Zeile (keine `Content-Length`-Header, keine Batches)
- **Legacy-Handshake:** `initialize` (Versionen `2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`),
  `notifications/initialized`, `ping`, `tools/*`, `resources/*`, `prompts/*`
- **Revision 2026-07-28:** `server/discover`, `_meta["io.modelcontextprotocol/protocolVersion"]`,
  `resultType: "complete"`, `_meta["io.modelcontextprotocol/serverInfo"]`, `ttlMs`/`cacheScope` bei
  cachebaren Ergebnissen; nicht unterstützte Versionen → Fehler `-32022` mit `supported`/`requested`
- **Fehlercodes:** `-32700` Parse error, `-32600` Invalid Request, `-32601` Method not found,
  `-32602` Invalid params, `-32603` Internal error; unbekannte Ressource `-32002` (Legacy) bzw.
  `-32602` (2026-07-28)
- **Benachrichtigungen** (Nachrichten ohne `id`) werden still ignoriert

## Test

```
npm test
```

bzw. ohne npm:

```
node --test
```

Die Tests in `test/server.test.js` starten `server.js` als Kindprozess und prüfen Legacy-Handshake,
Tools, Ressourcen, Prompts, den Stateless-Modus 2026-07-28, Fehlerfälle und die CLI-Optionen.

## Projektstruktur

| Datei | Zweck |
|---|---|
| `server.js` | kompletter MCP-Server (stdio, JSON-RPC, Tools/Ressourcen/Prompts) |
| `package.json` | Metadaten, `bin`-Eintrag, Start- und Testskripte |
| `test/server.test.js` | Integrationstests mit `node:test` |
| `LICENSE` | MIT-Lizenz |

## Lizenz

MIT – siehe [LICENSE](LICENSE).
