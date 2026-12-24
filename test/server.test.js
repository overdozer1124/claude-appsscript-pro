import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Google } from '../src/google.js';
import { createServer } from '../src/tools.js';
import { startFake } from './fake-google.js';

const CODE = `class A {
  constructor() {
    this.x = 1;
  }
}
function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
}
function hi() {
  return 'a<br>b\\\\n';
}
function doGet() { return HtmlService.createHtmlOutputFromFile('Page'); }
`;
const HTML = '<p>a<br>b</p>\n<b>&lt;tag&gt;</b>\n';
const S = { script_id: '' }; // サーバーは操作を記憶するので、テストごとに別 ID にする
let serial = 0;
const realFetch = globalThis.fetch;
let fake, st, client, backupDir;

before(async () => {
  fake = await startFake();
  st = fake.st;
  // 実際の Google には決して送らない
  globalThis.fetch = (url, init) => { const u = new URL(url); return realFetch(new URL(u.pathname + u.search, fake.url), init); };
  backupDir = await mkdtemp(path.join(tmpdir(), 'gas-'));
  const env = { GOOGLE_APP_SCRIPT_API_CLIENT_ID: 'a', GOOGLE_APP_SCRIPT_API_CLIENT_SECRET: 'b', GOOGLE_APP_SCRIPT_API_REFRESH_TOKEN: 'c' };
  const server = createServer({ google: new Google({ env, retryDelayMs: 1 }), backupDir });
  const [a, b] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 't', version: '1' });
  await Promise.all([server.connect(a), client.connect(b)]);
});
after(async () => { await client.close(); fake.close(); globalThis.fetch = realFetch; await rm(backupDir, { recursive: true }); });

const webApp = (id, access = 'MYSELF', versionNumber = 1) => ({
  deploymentId: id, updateTime: '2026-01-01T00:00:00Z',
  deploymentConfig: versionNumber ? { versionNumber } : {},
  entryPoints: [{ entryPointType: 'WEB_APP', webApp: { url: `https://x/${id}/exec`, entryPointConfig: { access, executeAs: 'USER_DEPLOYING' } } }],
});
beforeEach(() => {
  S.script_id = `X${++serial}`;
  st.files = [
    { name: 'appsscript', type: 'JSON', source: '{"timeZone":"Asia/Tokyo","webapp":{"access":"MYSELF","executeAs":"USER_DEPLOYING"}}' },
    { name: 'Main', type: 'SERVER_JS', source: CODE },
    { name: 'Page', type: 'HTML', source: HTML },
  ];
  st.deployments = [webApp('HEAD', 'MYSELF', null), webApp('PROD')];
  st.calls = []; st.created = []; st.failNext = null; st.staleList = null;
});
const src = (name) => st.files.find((f) => f.name === name)?.source;
const writes = () => st.calls.filter((c) => c.m !== 'GET');
const call = async (name, args) => { const r = await client.callTool({ name, arguments: args }); return { text: r.content[0].text, error: !!r.isError }; };
const ok = async (name, args) => { const r = await call(name, args); assert.equal(r.error, false, r.text); return r.text; };
const fails = async (name, args, pattern) => { const r = await call(name, args); assert.equal(r.error, true, r.text); assert.match(r.text, pattern); assert.deepEqual(writes(), [], 'must not write'); };

test('保存したコードと HTML は一字一句変わらない', async () => {
  await ok('write_script_files', { ...S, files: [{ name: 'New.gs', content: CODE.replace('class A', 'class B') }, { name: 'P2.html', content: HTML }] });
  assert.equal(src('New'), CODE.replace('class A', 'class B'));
  assert.equal(src('P2'), HTML);
  assert.equal(st.files.find((f) => f.name === 'P2').type, 'HTML');
  await ok('write_script_files', { ...S, overwrite: true, files: [{ name: 'Page', content: HTML + '<br>&amp;' }] });
  assert.equal(src('Page'), HTML + '<br>&amp;');
  assert.equal(st.files.find((f) => f.name === 'Page').type, 'HTML');
});
test('既存ファイルは overwrite なしで置き換えない', () => fails('write_script_files', { ...S, files: [{ name: 'Main', content: 'let a;' }] }, /overwrite/));
test('部分編集: 複数編集・$ 記号・他ファイル保持', async () => {
  await ok('edit_script_file', { ...S, file_name: 'Main.gs', edits: [{ old_text: 'this.x = 1;', new_text: "this.x = '$& $1';" }, { old_text: 'function hi()', new_text: 'function hey()' }] });
  assert.equal(src('Main'), CODE.replace('this.x = 1;', () => "this.x = '$& $1';").replace('hi()', 'hey()'));
  assert.equal(src('Page'), HTML);
});
test('不一致・曖昧な編集は失敗として返し、何も書かない', async () => {
  await fails('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'this.x = 1;', new_text: 'this.x = 2;' }, { old_text: '  return   nope', new_text: '' }] }, /edits\[1\].*見つかりません/);
  await fails('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: '    this.x = 1;\n}', new_text: '' }] }, /似た行: 3行目/);
  await fails('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'function', new_text: 'x' }] }, /3 か所/);
});
test('構文エラーは保存しない', async () => {
  await fails('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'function hi() {', new_text: 'function hi( {' }] }, /Main 9行目|Main 1\d行目/);
  await fails('write_script_files', { ...S, overwrite: true, files: [{ name: 'appsscript', content: '{' }] }, /構文エラー/);
});
test('HTML 内スクリプトの誤りは警告、テンプレートは対象外', async () => {
  assert.match(await ok('write_script_files', { ...S, files: [{ name: 'Q.html', content: '<script>let = ;</script>' }] }), /注意: Q/);
  assert.doesNotMatch(await ok('write_script_files', { ...S, files: [{ name: 'R.html', content: '<script>var a = <?= x ?>;</script>' }] }), /注意/);
});
test('並列の追加・編集で互いの変更が消えない', async () => {
  await Promise.all([1, 2, 3, 4, 5].map((n) => ok('write_script_files', { ...S, files: [{ name: `F${n}`, content: `var f${n};` }] }))
    .concat(ok('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'x = 1', new_text: 'x = 9' }] })));
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => src(`F${n}`)), [1, 2, 3, 4, 5].map((n) => `var f${n};`));
  assert.match(src('Main'), /x = 9/);
});
test('失敗の後も次の書き込みは動く', async () => {
  const [bad, good] = await Promise.all([
    call('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'zzz', new_text: '' }] }),
    call('write_script_files', { ...S, files: [{ name: 'After', content: 'var a;' }] })]);
  assert.equal(bad.error, true); assert.equal(good.error, false);
});
test('控えから元に戻せる。古い控えは20件まで', async () => {
  const text = await ok('edit_script_file', { ...S, file_name: 'Main', edits: [{ old_text: 'x = 1', new_text: 'x = 5' }] });
  const id = text.match(/控え: (\S+)/)[1];
  assert.match(await ok('restore_backup', S), new RegExp(id));
  await ok('restore_backup', { ...S, backup_id: id });
  assert.equal(src('Main'), CODE);
  for (let i = 0; i < 25; i++) await ok('edit_script_file', { ...S, file_name: 'Page', edits: [{ old_text: '<p>', new_text: `<p><!--${i}-->` }] });
  assert.equal((await readdir(path.join(backupDir, S.script_id))).length, 20);
  assert.equal((await call('restore_backup', { ...S, backup_id: '../../etc/passwd' })).error, true);
  assert.equal((await call('restore_backup', { script_id: '../x' })).error, true);
});
test('名前変更と削除', async () => {
  await fails('delete_script_file', { ...S, file_name: 'Page' }, /Main:12/);
  await fails('delete_script_file', { ...S, file_name: 'appsscript' }, /マニフェスト/);
  assert.match(await ok('rename_script_file', { ...S, old_name: 'Page', new_name: 'Index.html' }), /Page → Index[\s\S]*Main:12/);
  assert.equal(src('Index'), HTML); assert.equal(src('Page'), undefined);
  await ok('delete_script_file', { ...S, file_name: 'Index' });
  assert.equal(st.files.length, 2);
});
test('読み取り: 行範囲・検索・一覧', async () => {
  assert.equal(await ok('get_script_file_contents', { ...S, file_name: 'Main', start_line: 2, end_line: 3, include_line_numbers: true }), 'Main [SERVER_JS] 2-3/13行\n2:   constructor() {\n3:     this.x = 1;');
  assert.match(await ok('search_script_files', { ...S, query: 'createhtml' }), /^1件\nMain:12:/);
  assert.match(await ok('search_script_files', { ...S, query: '^<b>', regex: true }), /Page:2/);
  assert.match(await ok('list_script_files', S), /Main \[SERVER_JS\] 13行: esc, hi, doGet/);
  assert.deepEqual(writes(), []);
});
test('デプロイは本番 URL を変えずに更新する', async () => {
  const text = await ok('deploy_webapp', { ...S, description: 'r2' });
  assert.match(text, /URLは同じ[\s\S]*https:\/\/x\/PROD\/exec/);
  assert.equal(st.deployments.length, 2);
  assert.ok(st.deployments[1].deploymentConfig.versionNumber > 1);
  assert.equal(st.deployments[0].deploymentConfig.versionNumber, undefined);
});
test('公開範囲を黙って広げない', async () => {
  st.files[0].source = '{"timeZone":"Asia/Tokyo","webapp":{"access":"ANYONE_ANONYMOUS","executeAs":"USER_DEPLOYING"}}';
  assert.match(await ok('deploy_webapp', S), /access=MYSELF/);
  assert.equal(JSON.parse(src('appsscript')).webapp.access, 'MYSELF');
  assert.equal(JSON.parse(src('appsscript')).timeZone, 'Asia/Tokyo');
});
test('複数あるときは選ばせ、初回は公開範囲を必須にし、doGet がなければ止める', async () => {
  st.deployments.push(webApp('OLD'));
  await fails('deploy_webapp', S, /PROD[\s\S]*OLD/);
  await ok('deploy_webapp', { ...S, deployment_id: 'OLD' });
  S.script_id = `X${++serial}`; // デプロイが1件もない別のプロジェクト
  st.calls = []; st.deployments = [];
  st.files[0].source = '{}';
  await fails('deploy_webapp', S, /access/);
  assert.match(await ok('deploy_webapp', { ...S, access: 'DOMAIN' }), /新しいURL[\s\S]*access=DOMAIN/);
  st.calls = []; st.files = st.files.filter((f) => f.name !== 'Main');
  await fails('deploy_webapp', S, /doGet/);
});
test('一覧への反映が遅れても、直後の再デプロイで別の URL を作らない', async () => {
  const L = { script_id: 'LAG' };
  st.deployments = [];
  st.staleList = []; // 初回デプロイがまだ一覧に出ない
  await ok('deploy_webapp', { ...L, access: 'MYSELF' });
  const [{ deploymentId, deploymentConfig: { versionNumber: first } }] = st.deployments;
  st.staleList = structuredClone(st.staleList);
  assert.match(await ok('deploy_webapp', L), new RegExp(`URLは同じ\\): v${first} → v${first + 1}`));
  assert.equal(st.deployments.length, 1);
  assert.equal(st.deployments[0].deploymentId, deploymentId);
  // 更新が一覧に出る前でも、最新の版を表示する
  st.staleList = structuredClone(st.deployments);
  await ok('deploy_webapp', L);
  assert.match(await ok('get_deployments', L), new RegExp(`^1件\\n${deploymentId} \\| v${first + 2} `));
  // 削除したものが一覧に残っていても、更新先にしない
  st.staleList = structuredClone(st.deployments);
  await ok('delete_deployment', { ...L, deployment_id: deploymentId });
  assert.match(await ok('get_deployments', L), /^0件/);
  assert.match(await ok('deploy_webapp', L), /新しいURL/);
});
test('手元の記録より一覧が新しければ一覧に従う。別の場所で削除済みなら記録を捨てる', async () => {
  const N = { script_id: 'NEWER' };
  await ok('deploy_webapp', N);
  st.staleList = structuredClone(st.deployments);
  Object.assign(st.staleList[1], { updateTime: '2999-01-01T00:00:00Z' });
  st.staleList[1].deploymentConfig.versionNumber = 99;
  assert.match(await ok('get_deployments', N), /PROD \| v99/);
  st.deployments = []; st.staleList = [];
  assert.match((await call('deploy_webapp', N)).text, /404/);
  assert.match(await ok('deploy_webapp', N), /新しいURL/);
});
test('一覧と削除', async () => {
  assert.match(await ok('get_deployments', S), /PROD \| v1 \| https:\/\/x\/PROD\/exec access=MYSELF/);
  await ok('delete_deployment', { ...S, deployment_id: 'PROD' });
  assert.equal(st.deployments.length, 1);
});
test('新規作成: 新しいシート / 既存ファイルにバインド / 構文エラーなら何も作らない', async () => {
  await ok('create_apps_script_system', { system_name: 'Z', script_files: [{ name: 'Main', content: CODE }] });
  assert.equal(st.created[0].parentId, 'SS1');
  assert.deepEqual(st.files.map((f) => f.type), ['JSON', 'SERVER_JS']);
  assert.equal(src('Main'), CODE);
  st.calls = [];
  await ok('create_apps_script_system', { system_name: 'Z', parent_id: 'EXIST', script_files: [{ name: 'Main', content: CODE }] });
  assert.equal(st.created[1].parentId, 'EXIST');
  assert.ok(!st.calls.some((c) => c.p === '/v4/spreadsheets'));
  st.calls = [];
  await fails('create_apps_script_system', { system_name: 'Z', script_files: [{ name: 'M', content: 'function (' }] }, /何も作成していません/);
});
test('実行・履歴・接続確認', async () => {
  assert.match(await ok('execute_function', { ...S, function_name: 'main', parameters: [1, { a: 2 }] }), /"a": 2/);
  const bad = await call('execute_function', { ...S, function_name: 'bad' });
  assert.equal(bad.error, true); assert.match(bad.text, /ReferenceError: x is not defined\n\s+at bad:7/);
  assert.match(await ok('get_execution_logs', S), /main FAILED 1.5s/);
  st.calls = [];
  assert.match(await ok('test_connection', {}), /e@x[\s\S]*script\.processes/);
  assert.deepEqual(writes(), []);
});
test('一時的な障害は読み取りだけ再試行し、書き込みは二重に送らない', async () => {
  st.failNext = { status: 503, times: 2 };
  await ok('get_deployments', S);
  st.calls = []; st.failNext = { status: 503, times: 1 };
  assert.equal((await call('delete_deployment', { ...S, deployment_id: 'PROD' })).error, true);
  assert.equal(st.calls.length, 1);
  assert.match((await call('get_script_file_contents', { script_id: 'NOPE', file_name: 'a' })).text, /404[\s\S]*アクセス権/);
});
