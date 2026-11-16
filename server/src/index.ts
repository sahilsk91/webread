import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { buildDeps, registerTools } from './tools.js';
import { log } from './util.js';

/** One MCP server instance (pinned per stdio connection) with its session deps. */
export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'webread', version: '0.1.0' },
    { capabilities: { tools: {} } }
  );
  const deps = buildDeps(loadConfig());
  registerTools(server, deps);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  serveStdio(() => createServer(), {
    onerror: (e) => log('stdio error:', e.message)
  });
}
