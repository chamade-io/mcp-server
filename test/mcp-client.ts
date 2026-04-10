/**
 * Test MCP client — spawns the MCP server as a child process,
 * sends JSON-RPC over stdin, reads responses from stdout.
 */

import { spawn, ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export class McpTestClient {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private notifications: any[] = [];
  private rl: ReturnType<typeof createInterface> | null = null;

  async start(env: Record<string, string> = {}) {
    this.proc = spawn("node", ["dist/index.js"], {
      cwd: new URL("..", import.meta.url).pathname,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });

    this.rl = createInterface({ input: this.proc.stdout! });
    this.rl.on("line", (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) {
            p.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`));
          } else {
            p.resolve(msg.result);
          }
        } else if (msg.method) {
          // Server notification
          this.notifications.push(msg);
        }
      } catch {
        // non-JSON line, ignore
      }
    });

    // Capture stderr for debugging
    this.proc.stderr!.on("data", () => {});

    // Initialize MCP handshake
    const initResult = await this.request("initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "test-client", version: "0.1.0" },
    });

    // Send initialized notification
    this.notify("notifications/initialized", {});

    return initResult;
  }

  async request(method: string, params: any = {}): Promise<any> {
    const id = this.nextId++;
    const msg = JSON.stringify({ jsonrpc: "2.0", id, method, params });

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc!.stdin!.write(msg + "\n");

      // Timeout after 5s
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`Timeout waiting for response to ${method} (id=${id})`));
        }
      }, 5000);
    });
  }

  notify(method: string, params: any = {}) {
    const msg = JSON.stringify({ jsonrpc: "2.0", method, params });
    this.proc!.stdin!.write(msg + "\n");
  }

  getNotifications() {
    return [...this.notifications];
  }

  /** Get only channel push notifications (notifications/claude/channel). */
  getChannelNotifications(): Array<{ method: string; params: { content: string; meta?: Record<string, string> } }> {
    return this.notifications.filter(
      (n: any) => n.method === "notifications/claude/channel"
    );
  }

  clearNotifications() {
    this.notifications = [];
  }

  async stop() {
    if (this.rl) this.rl.close();
    if (this.proc) {
      this.proc.stdin!.end();
      this.proc.kill();
      this.proc = null;
    }
  }
}
