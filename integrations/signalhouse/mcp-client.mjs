// A small Model Context Protocol client for a remote server over Streamable HTTP.
// Written for https://mcp.signalhouse.io/mcp, but nothing in it is specific to one server.
// No dependencies. Node 18+.
//
// The key is read by the caller from the environment and passed in. It is never logged,
// never written to disk and never put into an error message.

export const SIGNALHOUSE_MCP_URL = "https://mcp.signalhouse.io/mcp";
export const SIGNALHOUSE_RESOURCE_METADATA =
  "https://mcp.signalhouse.io/.well-known/oauth-protected-resource";

const PROTOCOL_VERSION = "2025-06-18";

export class McpError extends Error {
  constructor(message, { status, code, hint } = {}) {
    super(message);
    this.name = "McpError";
    this.status = status;
    this.code = code;
    this.hint = hint;
  }
}

export class McpClient {
  /**
   * @param {{ url?: string, token: string, fetchImpl?: typeof fetch, clientName?: string, timeoutMs?: number }} opts
   */
  constructor({ url = SIGNALHOUSE_MCP_URL, token, fetchImpl, clientName = "nextier-integrations", timeoutMs = 30000 } = {}) {
    if (!token) throw new McpError("no key: set the tenant's key variable in the environment", { code: "NO_KEY" });
    this.url = url;
    this.#token = token;
    this.fetch = fetchImpl ?? globalThis.fetch;
    this.clientName = clientName;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.negotiated = null;
    this.nextId = 1;
  }

  #token;

  async #post(body) {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${this.#token}`,
    };
    if (this.sessionId) headers["Mcp-Session-Id"] = this.sessionId;
    if (this.negotiated) headers["MCP-Protocol-Version"] = this.negotiated;

    let res;
    try {
      res = await this.fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      throw new McpError(`could not reach ${this.url}: ${err?.name ?? "error"}`, { code: "UNREACHABLE" });
    }

    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;

    if (res.status === 401 || res.status === 403) {
      throw new McpError(`the server refused the key (HTTP ${res.status})`, {
        status: res.status,
        code: "UNAUTHORIZED",
        hint: res.headers.get("www-authenticate") ?? undefined,
      });
    }
    if (res.status === 202 || res.status === 204) return null; // a notification was accepted
    const text = await res.text();
    if (!res.ok) {
      throw new McpError(`HTTP ${res.status} from the server`, { status: res.status, code: "HTTP_ERROR", hint: text.slice(0, 300) });
    }
    const type = res.headers.get("content-type") ?? "";
    return type.includes("text/event-stream") ? parseSse(text, body.id) : safeJson(text);
  }

  async rpc(method, params) {
    const id = this.nextId++;
    const msg = await this.#post({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) });
    if (!msg) throw new McpError(`no answer to ${method}`, { code: "EMPTY" });
    if (msg.error) {
      throw new McpError(`${method}: ${msg.error.message ?? "error"}`, { code: msg.error.code });
    }
    return msg.result;
  }

  async notify(method, params) {
    await this.#post({ jsonrpc: "2.0", method, ...(params ? { params } : {}) });
  }

  async init() {
    const result = await this.rpc("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: this.clientName, version: "1.0.0" },
    });
    this.negotiated = result?.protocolVersion ?? PROTOCOL_VERSION;
    await this.notify("notifications/initialized");
    return result;
  }

  /** Every tool, following the server's paging. */
  async listTools() {
    const tools = [];
    let cursor;
    do {
      const page = await this.rpc("tools/list", cursor ? { cursor } : undefined);
      tools.push(...(page?.tools ?? []));
      cursor = page?.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(name, args = {}) {
    const result = await this.rpc("tools/call", { name, arguments: args });
    return {
      isError: Boolean(result?.isError),
      text: (result?.content ?? [])
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n"),
      structured: result?.structuredContent ?? null,
      raw: result,
    };
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new McpError("the server answered with something that is not JSON", { code: "BAD_JSON", hint: text.slice(0, 200) });
  }
}

/** Pick the JSON-RPC answer with our id out of a server-sent event stream. */
export function parseSse(text, id) {
  let last = null;
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) continue;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      continue;
    }
    if (msg && msg.id === id) return msg;
    if (msg && (msg.result || msg.error)) last = msg;
  }
  return last;
}

/** Public, needs no key: where a client that signs in with OAuth finds the authorization server. */
export async function discover({ fetchImpl = globalThis.fetch, metadataUrl = SIGNALHOUSE_RESOURCE_METADATA } = {}) {
  const res = await fetchImpl(metadataUrl, { signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new McpError(`HTTP ${res.status} reading ${metadataUrl}`, { status: res.status });
  const resource = await res.json();
  const servers = [];
  for (const base of resource.authorization_servers ?? []) {
    const url = `${String(base).replace(/\/$/, "")}/.well-known/oauth-authorization-server`;
    try {
      const r = await fetchImpl(url, { signal: AbortSignal.timeout(20000) });
      servers.push(r.ok ? await r.json() : { issuer: base, error: `HTTP ${r.status}` });
    } catch {
      servers.push({ issuer: base, error: "unreachable" });
    }
  }
  return { resource, servers };
}
