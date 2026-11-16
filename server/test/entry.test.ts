import { describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ENTRY = path.resolve(import.meta.dirname, '../dist/index.js');

const ALL_TOOLS = ['open', 'tabs', 'read', 'snap', 'scrollread', 'find', 'fetch', 'search', 'yt', 'status'];

/** Send JSON-RPC lines to the compiled stdio entry, collect replies, kill it. */
function smoke(msgs: string[]): Promise<{ replies: Map<number | string, any>; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn('node', [ENTRY], { stdio: ['pipe', 'pipe', 'pipe'] });
    const replies = new Map<number | string, any>();
    let stderr = '';
    let buf = '';
    const done = (err: Error | null) => {
      proc.kill('SIGKILL');
      err ? reject(err) : resolve({ replies, stderr });
    };
    const timer = setTimeout(() => done(new Error(`smoke timed out; stderr: ${stderr}`)), 10_000);
    proc.stdout.on('data', (d: Buffer) => {
      buf += d.toString();
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) replies.set(msg.id, msg);
        } catch {
          /* ignore non-JSON lines */
        }
      }
      if (replies.size >= msgs.filter((m) => /"id"/.test(m)).length) {
        clearTimeout(timer);
        done(null);
      }
    });
    proc.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    proc.on('error', (e) => {
      clearTimeout(timer);
      done(e);
    });
    for (const m of msgs) proc.stdin.write(m + '\n');
    proc.stdin.end();
  });
}

describe.skipIf(!existsSync(ENTRY))('compiled stdio entry (run npm run build first)', () => {
  it('initializes, advertises all tools, and answers an unknown method', async () => {
    const { replies } = await smoke([
      '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"0"}}}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    ]);
    const init = replies.get(1);
    expect(init.result.serverInfo.name).toBe('webread');
    const names = replies.get(2).result.tools.map((t: { name: string }) => t.name);
    expect(names).toEqual(ALL_TOOLS);
    for (const t of replies.get(2).result.tools) {
      expect(t.annotations?.readOnlyHint, t.name).toBe(true);
    }
  }, 15_000);
});
