import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CallToolResultSchema, ToolListChangedNotificationSchema, type CallToolResult, type Tool } from "@modelcontextprotocol/sdk/types.js";

const TOOL_CACHE_MS = 60_000;
const MAX_TOOL_PAGES = 20;
const CLOSE_TIMEOUT_MS = 1_000;

interface McpConnection {
  client: Client;
  transport: StreamableHTTPClientTransport;
  ready: Promise<void>;
  catalog?: { tools: Tool[]; expiresAt: number };
}

export class DirectMcpClient {
  private connection?: McpConnection;
  private isClosed = false;

  constructor(private readonly config: { url: string; token?: string; timeoutMs: number }) {}

  async listTools(signal: AbortSignal, onRequest: () => void = () => {}): Promise<readonly Tool[]> {
    const connection = await this.getConnection(signal);
    if (connection.catalog && connection.catalog.expiresAt > performance.now()) return connection.catalog.tools;
    try {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        signal.throwIfAborted();
        onRequest();
        const result = await connection.client.listTools({ cursor }, { signal, timeout: this.config.timeoutMs });
        tools.push(...result.tools);
        cursor = result.nextCursor;
        if (!cursor) {
          connection.catalog = { tools, expiresAt: performance.now() + TOOL_CACHE_MS };
          return tools;
        }
      }
      throw new Error("MCP tool catalog exceeds page limit.");
    } catch (error) {
      if (!signal.aborted) await this.discard(connection);
      throw error;
    }
  }

  async callTool(
    name: string, args: Record<string, unknown>, signal: AbortSignal, beforeSend: () => void = () => {},
  ): Promise<CallToolResult> {
    const connection = await this.getConnection(signal);
    signal.throwIfAborted();
    beforeSend();
    try {
      const result = await connection.client.callTool({ name, arguments: args }, CallToolResultSchema, {
        signal, timeout: this.config.timeoutMs,
      });
      return CallToolResultSchema.parse(result);
    } catch (error) {
      // Reconnect on the next operation. The server may already have applied this one.
      if (!signal.aborted) await this.discard(connection);
      throw error;
    }
  }

  async readTextResource(uri: string, signal: AbortSignal, onRequest: () => void): Promise<string | undefined> {
    const connection = await this.getConnection(signal);
    if (!connection.client.getServerCapabilities()?.resources) return undefined;
    signal.throwIfAborted();
    onRequest();
    const { contents } = await connection.client.readResource({ uri }, { signal, timeout: this.config.timeoutMs });
    const content = contents[0];
    return contents.length === 1 && content?.uri === uri && "text" in content ? content.text : undefined;
  }

  async close(): Promise<void> {
    this.isClosed = true;
    const connection = this.connection;
    if (!connection) return;
    try {
      if (connection.transport.sessionId) await connection.transport.terminateSession();
    } catch {
      // Some transports do not support DELETE. Always release the local connection.
    } finally {
      await this.discard(connection);
    }
  }

  private async getConnection(signal: AbortSignal): Promise<McpConnection> {
    signal.throwIfAborted();
    if (this.isClosed) throw new Error("MCP client is closed.");
    const connection = this.connection ?? this.openConnection();
    await waitForMcpOperation(connection.ready, signal);
    signal.throwIfAborted();
    if (this.connection !== connection || this.isClosed) throw new Error("MCP connection is no longer available.");
    return connection;
  }

  private openConnection(): McpConnection {
    const client = new Client({ name: "hermes-live-direct-mcp", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(this.config.url), {
      requestInit: { headers: this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {} },
      fetch: async (url, init) => {
        // The SDK keeps GET streams open for notifications; bound individual POST/DELETE I/O.
        const timeout = init?.method === "DELETE" ? CLOSE_TIMEOUT_MS : this.config.timeoutMs;
        const signal = init?.method === "GET" ? init.signal : AbortSignal.any(
          [AbortSignal.timeout(timeout), ...(init?.signal ? [init.signal] : [])],
        );
        return fetch(url, { ...init, signal, redirect: "error" });
      },
    });
    const ready = client.connect(transport, { timeout: this.config.timeoutMs });
    const connection: McpConnection = { client, transport, ready };
    this.connection = connection;
    client.onclose = () => {
      if (this.connection === connection) this.connection = undefined;
    };
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { connection.catalog = undefined; });
    void ready.catch(() => this.discard(connection)).catch(() => undefined);
    return connection;
  }

  private async discard(connection: McpConnection): Promise<void> {
    if (this.connection === connection) this.connection = undefined;
    await connection.client.close();
  }
}

export async function waitForMcpOperation(ready: Promise<void>, signal: AbortSignal): Promise<void> {
  let onAbort!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    await Promise.race([ready, cancelled]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}
