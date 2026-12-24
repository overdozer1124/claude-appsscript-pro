#!/usr/bin/env node
// stdout は MCP の通信路。ログは必ず console.error(stderr)に出すこと。
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createServer, VERSION } from './src/tools.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(root, '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const server = createServer({ backupDir: path.join(root, 'backups') });
await server.connect(new StdioServerTransport());
console.error(`[claude-appsscript-pro] v${VERSION} started (pid ${process.pid})`);
