#!/usr/bin/env node
// ブラウザで許可すると、.env の REFRESH_TOKEN だけを書き換える。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const REDIRECT = 'http://localhost:3001/oauth/callback';
const SCOPES = ['script.projects', 'script.deployments', 'script.processes', 'spreadsheets', 'drive'];
const envFile = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(envFile)) process.loadEnvFile(envFile);
const id = process.env.GOOGLE_APP_SCRIPT_API_CLIENT_ID;
const secret = process.env.GOOGLE_APP_SCRIPT_API_CLIENT_SECRET;
if (!id || !secret) {
  console.error('.env に CLIENT_ID と CLIENT_SECRET を書いてから実行してください(.env.example 参照)。');
  process.exit(1);
}

const state = randomBytes(16).toString('hex');
const verifier = randomBytes(32).toString('base64url');
const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
url.search = new URLSearchParams({
  client_id: id,
  redirect_uri: REDIRECT,
  response_type: 'code',
  access_type: 'offline',
  prompt: 'consent',
  scope: SCOPES.map((scope) => `https://www.googleapis.com/auth/${scope}`).join(' '),
  state,
  code_challenge: createHash('sha256').update(verifier).digest('base64url'),
  code_challenge_method: 'S256',
});

const server = http.createServer(async (req, res) => {
  const got = new URL(req.url, REDIRECT);
  if (got.pathname !== '/oauth/callback') { res.writeHead(404).end(); return; }
  const finish = (ok, message) => {
    res.writeHead(ok ? 200 : 400, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' }).end(message);
    console.log(message);
    process.exitCode = ok ? 0 : 1;
    server.close();
  };
  try {
    if (got.searchParams.get('state') !== state) return finish(false, '認証の照合に失敗しました。もう一度 npm run auth を実行してください。');
    if (!got.searchParams.get('code')) return finish(false, `許可されませんでした: ${got.searchParams.get('error')}`);
    const reply = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({
        code: got.searchParams.get('code'), client_id: id, client_secret: secret,
        redirect_uri: REDIRECT, grant_type: 'authorization_code', code_verifier: verifier,
      }),
    });
    const token = await reply.json();
    if (!token.refresh_token) return finish(false, `トークンを取得できませんでした: ${token.error_description ?? token.error ?? reply.status}`);
    const key = 'GOOGLE_APP_SCRIPT_API_REFRESH_TOKEN';
    const text = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    const entry = `${key}=${token.refresh_token}`;
    const pattern = new RegExp(`^${key}=.*$`, 'm');
    writeFileSync(envFile, pattern.test(text) ? text.replace(pattern, () => entry) : `${text.replace(/\n?$/, '\n')}${entry}\n`, { mode: 0o600 });
    finish(true, '認証が完了しました。Claude Desktop を再起動してください。');
  } catch (error) {
    finish(false, `認証に失敗しました: ${error.message}`);
  }
});
server.listen(3001, 'localhost', () => console.log(`次の URL をブラウザで開いて許可してください:\n\n${url}\n`));
