// Google REST API の最小クライアント。googleapis(100MB超)の代わりに fetch だけで呼ぶ。
const SCRIPT = 'https://script.googleapis.com/v1';
const SHEETS = 'https://sheets.googleapis.com/v4';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const TOKEN = 'https://oauth2.googleapis.com/token';
const PREFIX = 'GOOGLE_APP_SCRIPT_API_';
const TIMEOUT_MS = 60_000;
const RUN_TIMEOUT_MS = 6.5 * 60_000; // Apps Script の実行上限 6 分より少し長く待つ

export class GoogleError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hint(status, message) {
  if (status === 401) return 'アクセストークンが無効です。`npm run auth` で再認証してください。';
  if (status === 403 && /scope/i.test(message)) return 'OAuth の権限(スコープ)が不足しています。`npm run auth` で再認証してください。';
  if (status === 403 && /has not enabled the Apps Script API/i.test(message)) return 'https://script.google.com/home/usersettings で Google Apps Script API をオンにしてください。';
  if (status === 404) return 'ID が正しいか、このアカウントにアクセス権があるかを確認してください。';
  if (status === 429) return '呼び出し回数の上限です。少し待って再実行してください。';
  return '';
}

export class Google {
  #token = null;
  #refreshing = null;

  constructor({ env = process.env, retryDelayMs = 800 } = {}) {
    this.env = env;
    this.retryDelayMs = retryDelayMs;
  }

  async #refresh() {
    const get = (name) => this.env[PREFIX + name];
    const missing = ['CLIENT_ID', 'CLIENT_SECRET', 'REFRESH_TOKEN'].filter((name) => !get(name));
    if (missing.length) throw new GoogleError(`.env に ${missing.map((name) => PREFIX + name).join(', ')} がありません。`);
    const res = await fetch(TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: get('CLIENT_ID'),
        client_secret: get('CLIENT_SECRET'),
        refresh_token: get('REFRESH_TOKEN'),
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const expired = data.error === 'invalid_grant';
      throw new GoogleError(
        `OAuth 認証に失敗しました: ${data.error_description || data.error || res.status}` +
          (expired ? '\nリフレッシュトークンが失効しています。`npm run auth` で再認証してください。' : ''),
        res.status,
      );
    }
    this.#token = {
      value: data.access_token,
      expires: Date.now() + (data.expires_in - 60) * 1000,
      scopes: (data.scope || '').split(' ').filter(Boolean),
    };
    return this.#token;
  }

  async token() {
    if (this.#token && Date.now() < this.#token.expires) return this.#token;
    this.#refreshing ??= this.#refresh().finally(() => { this.#refreshing = null; });
    return this.#refreshing;
  }

  async request(method, url, { query, body, timeout = TIMEOUT_MS } = {}) {
    const target = new URL(url);
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) target.searchParams.set(key, value);
    for (let attempt = 0; ; attempt++) {
      const { value } = await this.token();
      const res = await fetch(target, {
        method,
        headers: { authorization: `Bearer ${value}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
      });
      if (res.ok) return res.status === 204 ? {} : res.json();
      const text = await res.text();
      if (res.status === 401 && attempt === 0) { this.#token = null; continue; }
      // 書き込みは二重実行になりうるので、未処理が確実な 429 のときだけ再試行する
      const retryable = res.status === 429 || (method === 'GET' && res.status >= 500);
      if (retryable && attempt < 3) { await sleep(this.retryDelayMs * 2 ** attempt); continue; }
      let message = text.slice(0, 500);
      try { message = JSON.parse(text).error.message ?? message; } catch { /* JSON 以外はそのまま */ }
      const advice = hint(res.status, message);
      throw new GoogleError(`Google API ${res.status}: ${message}${advice ? `\n${advice}` : ''}`, res.status);
    }
  }

  #project(id, rest = '') { return `${SCRIPT}/projects/${encodeURIComponent(id)}${rest}`; }

  user() { return this.request('GET', `${DRIVE}/about`, { query: { fields: 'user(displayName,emailAddress)' } }); }
  createSpreadsheet(title) {
    return this.request('POST', `${SHEETS}/spreadsheets`, { body: { properties: { title, locale: 'ja_JP', timeZone: 'Asia/Tokyo' } } });
  }
  createProject(title, parentId) { return this.request('POST', `${SCRIPT}/projects`, { body: { title, parentId } }); }
  getProject(id) { return this.request('GET', this.#project(id)); }
  getContent(id) { return this.request('GET', this.#project(id, '/content')); }
  putContent(id, files) { return this.request('PUT', this.#project(id, '/content'), { body: { files } }); }
  createVersion(id, description) { return this.request('POST', this.#project(id, '/versions'), { body: { description } }); }
  async listDeployments(id) {
    const all = [];
    let pageToken;
    do {
      const page = await this.request('GET', this.#project(id, '/deployments'), { query: { pageSize: 50, pageToken } });
      all.push(...(page.deployments ?? []));
      pageToken = page.nextPageToken;
    } while (pageToken);
    return all;
  }
  createDeployment(id, config) { return this.request('POST', this.#project(id, '/deployments'), { body: config }); }
  updateDeployment(id, deploymentId, deploymentConfig) {
    return this.request('PUT', this.#project(id, `/deployments/${encodeURIComponent(deploymentId)}`), { body: { deploymentConfig } });
  }
  deleteDeployment(id, deploymentId) { return this.request('DELETE', this.#project(id, `/deployments/${encodeURIComponent(deploymentId)}`)); }
  run(id, body) { return this.request('POST', `${SCRIPT}/scripts/${encodeURIComponent(id)}:run`, { body, timeout: RUN_TIMEOUT_MS }); }
  processes(scriptId, { pageSize, functionName }) {
    return this.request('GET', `${SCRIPT}/processes:listScriptProcesses`, {
      query: { scriptId, pageSize, 'scriptProcessFilter.functionName': functionName },
    });
  }
}
