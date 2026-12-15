import { fileURLToPath } from 'node:url';

/**
 * Zero-dependency MCP Stdio JSON-RPC 2.0 server.
 * Writes single-line JSON-RPC messages to stdout; diagnostics go strictly to stderr.
 */
export class McpServer {
  constructor({ name, version, protocolVersions = ['2025-06-18', '2025-03-26', '2024-11-05'] }) {
    this.name = name;
    this.version = version;
    this.protocolVersions = protocolVersions;
    this.tools = new Map();
    this.resourceLister = null;
    this.resourceReader = null;
    this.clientCapabilities = {};
    this._nextServerReqId = 1;
    this._pendingClientRequests = new Map();
    this._cachedHostRoots = null;
    this._buffer = Buffer.alloc(0);
    this._started = false;
  }

  registerTool(definition, handler) {
    this.tools.set(definition.name, { definition, handler });
  }

  setResourceHandlers({ list, read }) {
    this.resourceLister = list;
    this.resourceReader = read;
  }

  send(obj) {
    const line = JSON.stringify(obj) + '\n';
    process.stdout.write(line);
  }

  sendResult(id, result) {
    this.send({ jsonrpc: '2.0', id, result });
  }

  sendError(id, code, message, data = undefined) {
    const err = { code, message };
    if (data !== undefined) err.data = data;
    this.send({ jsonrpc: '2.0', id, error: err });
  }

  sendRequest(method, params = {}, timeoutMs = 3000) {
    const id = `srv_${this._nextServerReqId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pendingClientRequests.has(id)) {
          this._pendingClientRequests.delete(id);
          reject(new Error(`Client request ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      timer.unref();
      this._pendingClientRequests.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  async getHostWorkspaceRoot() {
    if (!this.clientCapabilities?.roots) {
      return null;
    }
    if (this._cachedHostRoots === null) {
      try {
        const res = await this.sendRequest('roots/list', {});
        const roots = Array.isArray(res?.roots) ? res.roots : [];
        const paths = [];
        for (const r of roots) {
          if (typeof r?.uri === 'string' && r.uri.startsWith('file://')) {
            try {
              paths.push(fileURLToPath(r.uri));
            } catch {
              // skip invalid file URI
            }
          }
        }
        this._cachedHostRoots = paths;
      } catch {
        return null;
      }
    }
    return this._cachedHostRoots[0] || null;
  }

  start() {
    if (this._started) return;
    this._started = true;

    process.stdin.on('data', (chunk) => {
      this._buffer = Buffer.concat([this._buffer, chunk]);
      this._drainBuffer();
    });

    process.stdin.on('end', () => {
      // Allow graceful exit when client closes stdin
    });
  }

  _drainBuffer() {
    while (this._buffer.length > 0) {
      // Tolerate Content-Length header framing if any client uses it
      const headPreview = this._buffer.subarray(0, Math.min(64, this._buffer.length)).toString('utf8');
      if (headPreview.startsWith('Content-Length:')) {
        const headerEnd = this._buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) return;
        const headerStr = this._buffer.subarray(0, headerEnd).toString('utf8');
        const match = headerStr.match(/Content-Length:\s*(\d+)/i);
        if (!match) {
          this._buffer = this._buffer.subarray(headerEnd + 4);
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = headerEnd + 4;
        if (this._buffer.length < bodyStart + length) return;
        const bodyStr = this._buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        this._buffer = this._buffer.subarray(bodyStart + length);
        this._handleRawMessage(bodyStr);
        continue;
      }

      const newlineIdx = this._buffer.indexOf('\n');
      if (newlineIdx === -1) return;
      const line = this._buffer.subarray(0, newlineIdx).toString('utf8').trim();
      this._buffer = this._buffer.subarray(newlineIdx + 1);
      if (!line) continue;
      this._handleRawMessage(line);
    }
  }

  _handleRawMessage(rawText) {
    let msg;
    try {
      msg = JSON.parse(rawText);
    } catch (err) {
      this.sendError(null, -32700, `Parse error: ${err.message}`);
      return;
    }

    if (Array.isArray(msg)) {
      for (const item of msg) {
        void this._dispatchMessage(item);
      }
      return;
    }
    void this._dispatchMessage(msg);
  }

  async _dispatchMessage(msg) {
    if (!msg || typeof msg !== 'object') {
      this.sendError(null, -32600, 'Invalid Request');
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    const { id, method, params } = msg;

    // Handle responses to server-initiated requests (e.g., roots/list)
    if (hasId && method === undefined) {
      const pending = this._pendingClientRequests.get(id);
      if (pending) {
        this._pendingClientRequests.delete(id);
        clearTimeout(pending.timer);
        if (msg.error) {
          pending.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (typeof method !== 'string') {
      if (hasId) this.sendError(id, -32600, 'Invalid Request: missing method');
      return;
    }

    // Notifications produce no response
    if (!hasId) {
      if (method === 'notifications/roots/list_changed') {
        this._cachedHostRoots = null;
      }
      return;
    }

    try {
      if (method === 'initialize') {
        this.clientCapabilities = params?.capabilities || {};
        this._cachedHostRoots = null;
        const clientVersion = params?.protocolVersion;
        const negotiated = this.protocolVersions.includes(clientVersion)
          ? clientVersion
          : this.protocolVersions[0];

        this.sendResult(id, {
          protocolVersion: negotiated,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: {
            name: this.name,
            version: this.version,
          },
        });
        return;
      }

      if (method === 'ping') {
        this.sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        const tools = Array.from(this.tools.values()).map((entry) => entry.definition);
        this.sendResult(id, { tools });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const args = params?.arguments ?? {};
        const entry = this.tools.get(toolName);
        if (!entry) {
          this.sendError(id, -32601, `Unknown tool: ${toolName}`);
          return;
        }
        try {
          const callMeta = {
            meta: params?._meta && typeof params._meta === 'object' ? params._meta : null,
            sessionId: typeof params?.sessionId === 'string' ? params.sessionId : null,
          };
          const result = await entry.handler(args, callMeta);
          if (result && typeof result === 'object' && result.__mcpToolResult === true) {
            const out = {
              content: Array.isArray(result.content)
                ? result.content
                : [
                    {
                      type: 'text',
                      text:
                        typeof result.text === 'string'
                          ? result.text
                          : JSON.stringify(result.structuredContent ?? {}, null, 2),
                    },
                  ],
              isError: Boolean(result.isError),
            };
            if (result.structuredContent !== undefined) {
              out.structuredContent = result.structuredContent;
            }
            this.sendResult(id, out);
          } else {
            const text = typeof result === 'string' ? result : JSON.stringify(result, null, 2);
            this.sendResult(id, {
              content: [{ type: 'text', text }],
              isError: false,
            });
          }
        } catch (toolErr) {
          this.sendResult(id, {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: toolErr.message || String(toolErr) }, null, 2),
              },
            ],
            isError: true,
          });
        }
        return;
      }

      if (method === 'resources/list') {
        const resources = this.resourceLister ? await this.resourceLister(params ?? {}) : [];
        this.sendResult(id, { resources });
        return;
      }

      if (method === 'resources/read') {
        if (!this.resourceReader) {
          this.sendError(id, -32601, 'Resources not supported');
          return;
        }
        const contents = await this.resourceReader(params?.uri);
        this.sendResult(id, { contents });
        return;
      }

      this.sendError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      process.stderr.write(`[codex-orchestrator] Dispatch error for ${method}: ${err.stack || err.message}\n`);
      this.sendError(id, -32603, err.message || 'Internal error');
    }
  }
}
