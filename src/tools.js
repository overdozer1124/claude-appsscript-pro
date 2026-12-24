import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { Google } from './google.js';
import { Deployments } from './deployments.js';
import { Projects } from './project.js';
import { MANIFEST, applyEdits, htmlReferences, htmlWarnings, normalizeFile, syntaxError } from './code.js';

export const VERSION = '4.0.1';

const SCOPES = {
  'script.projects': 'コードの読み書き',
  'script.deployments': 'デプロイ',
  'script.processes': '実行履歴(get_execution_logs)',
  spreadsheets: 'スプレッドシート作成',
  drive: 'Drive',
};
const DEFAULT_MANIFEST = {
  timeZone: 'Asia/Tokyo',
  dependencies: {},
  exceptionLogging: 'STACKDRIVER',
  runtimeVersion: 'V8',
  executionApi: { access: 'MYSELF' },
};
const READ = { readOnlyHint: true };
const WRITE = { readOnlyHint: false, destructiveHint: false };
const DESTRUCTIVE = { readOnlyHint: false, destructiveHint: true };

const script_id = z.string().min(1).describe('Apps Script project ID');
const file_name = z.string().min(1).describe('File name without extension');
const fileInput = z.object({
  name: z.string().min(1),
  content: z.string(),
  type: z.enum(['server_js', 'html']).optional().describe('Inferred from extension/content if omitted'),
});
const access = z.enum(['MYSELF', 'DOMAIN', 'ANYONE', 'ANYONE_ANONYMOUS']);
const execute_as = z.enum(['USER_ACCESSING', 'USER_DEPLOYING']);

const editorUrl = (id) => `https://script.google.com/d/${id}/edit`;
const lineCount = (source) => source.split('\n').length;
const lines = (...parts) => parts.flat().filter(Boolean).join('\n');
const pick = (files, name) => {
  const file = files.find((f) => f.name === name) ?? files.find((f) => f.name === normalizeFile({ name, content: '' }).name);
  if (!file) throw new Error(`ファイル '${name}' がありません。あるのは: ${files.map((f) => f.name).join(', ')}`);
  return file;
};
const webAppOf = (deployment) => deployment.entryPoints?.find((entry) => entry.entryPointType === 'WEB_APP')?.webApp;
const versionOf = (deployment) => deployment.deploymentConfig?.versionNumber;

export function createServer({ google = new Google(), backupDir }) {
  const projects = new Projects(google, backupDir);
  const deploys = new Deployments(google);
  const server = new McpServer(
    { name: 'claude-appsscript-pro', version: VERSION },
    {
      instructions:
        'Edits Google Apps Script projects in place. Prefer edit_script_file over rewriting whole files. ' +
        'Every write is syntax-checked and backed up (restore_backup). Saving does not change a live web app until deploy_webapp. ' +
        'For reading or editing spreadsheet cells and tabs, use the Google Sheets connector, not this server.',
    },
  );

  const tool = (name, description, inputSchema, annotations, handler) =>
    server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
      try {
        return { content: [{ type: 'text', text: await handler(args) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });

  const saved = (result, message, warnings = []) =>
    result.changed ? lines(message, `控え: ${result.backup}`, warnings.map((w) => `注意: ${w}`)) : '変更はありません(内容が同じです)。';

  tool('test_connection', 'Check OAuth, account and granted scopes. Creates nothing.', {}, READ, async () => {
    const { scopes } = await google.token();
    const { user } = await google.user().catch(() => ({ user: null }));
    const granted = new Set(scopes.map((scope) => scope.split('/auth/')[1]));
    const missing = scopes.length ? Object.entries(SCOPES).filter(([scope]) => !granted.has(scope)) : [];
    return lines(
      `v${VERSION} / Node ${process.version} / 認証OK${user ? ` / ${user.emailAddress}` : ''}`,
      missing.length ? `不足している権限: ${missing.map(([scope, use]) => `${scope}(${use})`).join(', ')}。必要なら npm run auth で再認証。` : '必要な権限はすべてあります。',
    );
  });

  tool('create_apps_script_system', 'Create a container-bound Apps Script project, with a new spreadsheet or bound to an existing Sheet/Doc/Form/Slides file.', {
    system_name: z.string().min(1),
    script_files: z.array(fileInput).min(1),
    parent_id: z.string().optional().describe('Existing container file ID. Omit to create a new spreadsheet'),
  }, WRITE, async ({ system_name, script_files, parent_id }) => {
    const files = script_files.map(normalizeFile);
    if (!files.some((file) => file.name === MANIFEST)) {
      files.unshift({ name: MANIFEST, type: 'JSON', source: JSON.stringify(DEFAULT_MANIFEST, null, 2) });
    }
    assertUnique(files);
    const errors = files.map(syntaxError).filter(Boolean);
    if (errors.length) throw new Error(`構文エラーのため何も作成していません。\n${errors.join('\n')}`);
    const parent = parent_id ?? (await google.createSpreadsheet(system_name)).spreadsheetId;
    const where = `親ファイルID: ${parent}`;
    let project;
    try { project = await google.createProject(system_name, parent); } catch (error) {
      throw new Error(`${error.message}\nスクリプトを作成できませんでした。${parent_id ? '' : '空のスプレッドシートは作成済みです。'}${where}`);
    }
    try { await google.putContent(project.scriptId, files); } catch (error) {
      throw new Error(`${error.message}\nプロジェクトは作成済みですが中身を書けませんでした。script_id: ${project.scriptId} / ${where}`);
    }
    return lines(
      `作成しました: ${system_name}`,
      `script_id: ${project.scriptId}`,
      where + (parent_id ? '' : ` https://docs.google.com/spreadsheets/d/${parent}/edit`),
      `ファイル: ${files.map((file) => file.name).join(', ')}`,
      editorUrl(project.scriptId),
      files.flatMap(htmlWarnings).map((w) => `注意: ${w}`),
    );
  });

  tool('list_script_files', 'List files (type, lines) and top-level functions of a project.', { script_id }, READ, async ({ script_id: id }) => {
    const [project, files] = await Promise.all([google.getProject(id), projects.read(id)]);
    return lines(
      `${project.title}${project.parentId ? ` (親ファイル ${project.parentId})` : ''}`,
      files.map((file) => {
        const names = file.type === 'SERVER_JS' ? [...file.source.matchAll(/^(?:async\s+)?function\s*\*?\s*([\w$]+)/gm)].map((m) => m[1]) : [];
        return `${file.name} [${file.type}] ${lineCount(file.source)}行${names.length ? `: ${names.join(', ')}` : ''}`;
      }),
      editorUrl(id),
    );
  });

  tool('get_script_file_contents', 'Read a file, optionally only a line range.', {
    script_id, file_name,
    start_line: z.number().int().min(1).optional(),
    end_line: z.number().int().min(1).optional(),
    include_line_numbers: z.boolean().default(false),
  }, READ, async (args) => {
    const { source, name, type } = pick(await projects.read(args.script_id), args.file_name);
    const all = source.split('\n');
    const start = args.start_line ?? 1;
    const end = Math.min(args.end_line ?? all.length, all.length);
    if (start > end) throw new Error(`行の範囲が不正です(全${all.length}行)。`);
    const body = all.slice(start - 1, end).map((line, i) => (args.include_line_numbers ? `${start + i}: ${line}` : line));
    return `${name} [${type}] ${start}-${end}/${all.length}行\n${body.join('\n')}`;
  });

  tool('search_script_files', 'Find text or a regex across all files of a project.', {
    script_id,
    query: z.string().min(1),
    regex: z.boolean().default(false),
    max_results: z.number().int().min(1).max(500).default(50),
  }, READ, async ({ script_id: id, query, regex, max_results }) => {
    const pattern = regex ? new RegExp(query, 'i') : null;
    const needle = query.toLowerCase();
    const hits = (await projects.read(id)).flatMap((file) => file.source.split('\n').flatMap((line, i) =>
      ((pattern ? pattern.test(line) : line.toLowerCase().includes(needle)) ? [`${file.name}:${i + 1}: ${line.trim().slice(0, 200)}`] : [])));
    return lines(`${hits.length}件`, hits.slice(0, max_results), hits.length > max_results && `ほか${hits.length - max_results}件は省略`);
  });

  tool('write_script_files', 'Add one or more files, or replace them entirely with overwrite: true. All files are saved in one operation. For partial changes use edit_script_file.', {
    script_id,
    files: z.array(fileInput).min(1),
    overwrite: z.boolean().default(false),
  }, DESTRUCTIVE, async ({ script_id: id, files, overwrite }) => {
    const incoming = files.map(normalizeFile);
    assertUnique(incoming);
    const result = await projects.update(id, (current) => {
      const byName = new Map(current.map((file) => [file.name, file]));
      const clash = incoming.filter((file) => byName.has(file.name)).map((file) => file.name);
      if (clash.length && !overwrite) throw new Error(`既にあります: ${clash.join(', ')}。全文を置き換えるなら overwrite: true を指定してください。`);
      for (const file of incoming) byName.set(file.name, { ...file, type: byName.get(file.name)?.type ?? file.type });
      return [...byName.values()];
    });
    const names = new Set(incoming.map((file) => file.name));
    return saved(result, `保存しました: ${[...names].join(', ')}`, result.after.filter((file) => names.has(file.name)).flatMap(htmlWarnings));
  });

  tool('edit_script_file', 'Edit part of a file by exact text replacement. Edits apply in order and all-or-nothing; each old_text must match exactly once unless replace_all.', {
    script_id, file_name,
    edits: z.array(z.object({
      old_text: z.string().min(1),
      new_text: z.string(),
      replace_all: z.boolean().optional(),
    })).min(1),
  }, WRITE, async ({ script_id: id, file_name: name, edits }) => {
    let edited;
    const result = await projects.update(id, (files) => {
      edited = pick(files, name);
      edited.source = applyEdits(edited.source, edits);
      return files;
    });
    return saved(result, `${edited.name} を更新しました(${edits.length}件の編集、全${lineCount(edited.source)}行)。`, htmlWarnings(edited));
  });

  tool('rename_script_file', 'Rename a file.', { script_id, old_name: file_name, new_name: file_name }, WRITE, async ({ script_id: id, old_name, new_name }) => {
    const target = normalizeFile({ name: new_name, content: '' }).name;
    let from;
    const result = await projects.update(id, (files) => {
      const file = pick(files, old_name);
      if (file.name === MANIFEST || target === MANIFEST) throw new Error('appsscript(マニフェスト)の名前は変更できません。');
      if (file.name === target) throw new Error('新旧の名前が同じです。');
      if (files.some((other) => other.name === target)) throw new Error(`'${target}' は既にあります。`);
      from = file.name;
      file.name = target;
      return files;
    });
    const refs = htmlReferences(result.after, from);
    return saved(result, `${from} → ${target}`, refs.length ? [`旧名 '${from}' を参照している可能性: ${refs.join(', ')}`] : []);
  });

  tool('delete_script_file', 'Delete a file. Refuses if another file refers to it by quoted name, unless force.', {
    script_id, file_name, force: z.boolean().default(false),
  }, DESTRUCTIVE, async ({ script_id: id, file_name: name, force }) => {
    const result = await projects.update(id, (files) => {
      const file = pick(files, name);
      if (file.name === MANIFEST) throw new Error('appsscript(マニフェスト)は削除できません。');
      const refs = htmlReferences(files, file.name);
      if (refs.length && !force) throw new Error(`'${file.name}' は参照されている可能性があります: ${refs.join(', ')}。それでも消すなら force: true。`);
      return files.filter((other) => other !== file);
    });
    return saved(result, `削除しました: ${name}`);
  });

  tool('restore_backup', 'List automatic backups, or restore the whole project to one (backup_id). The current state is backed up first.', {
    script_id, backup_id: z.string().optional(),
  }, DESTRUCTIVE, async ({ script_id: id, backup_id }) => {
    if (!backup_id) {
      const list = await projects.backups(id);
      return list.length ? lines('書き込み直前の状態(新しい順、日時はUTC):', list) : '控えはまだありません。';
    }
    const files = await projects.readBackup(id, backup_id);
    return saved(await projects.update(id, () => files, { check: false }), `${backup_id} の状態に戻しました。`);
  });

  tool('get_deployments', 'List deployments with version, web app URL and access.', { script_id }, READ, async ({ script_id: id }) => {
    const deployments = await deploys.list(id);
    return lines(`${deployments.length}件`, deployments.map((deployment) => {
      const app = webAppOf(deployment);
      const { access: who, executeAs } = app?.entryPointConfig ?? {};
      return [
        deployment.deploymentId,
        versionOf(deployment) ? `v${versionOf(deployment)}` : '@HEAD(テスト用)',
        app ? `${app.url} access=${who} executeAs=${executeAs}` : 'ウェブアプリではない',
        deployment.updateTime,
        deployment.deploymentConfig?.description,
      ].filter(Boolean).join(' | ');
    }));
  });

  tool('deploy_webapp', 'Publish the current code as a web app. Updates the existing deployment in place so its URL stays the same; creates one only if none exists or create_new.', {
    script_id,
    description: z.string().optional(),
    deployment_id: z.string().optional().describe('Required only when several web app deployments exist'),
    create_new: z.boolean().default(false).describe('Issue a separate new URL'),
    access: access.optional().describe('Who can open it. Required for the first deployment; otherwise kept'),
    execute_as: execute_as.optional(),
  }, DESTRUCTIVE, async (args) => {
    const id = args.script_id;
    const files = await projects.read(id);
    if (!files.some((file) => file.type === 'SERVER_JS' && /\bdo(Get|Post)\b/.test(file.source))) {
      throw new Error('doGet または doPost がないため、ウェブアプリとして公開できません。');
    }
    const live = (await deploys.list(id)).filter((deployment) => versionOf(deployment) && webAppOf(deployment));
    let target;
    if (args.deployment_id) {
      target = live.find((deployment) => deployment.deploymentId === args.deployment_id);
      if (!target) throw new Error('その deployment_id のウェブアプリはありません。get_deployments で確認してください。');
    } else if (!args.create_new && live.length > 1) {
      throw new Error(lines('ウェブアプリが複数あります。利用者に配っている URL のものを deployment_id で指定してください。',
        live.map((deployment) => `${deployment.deploymentId} v${versionOf(deployment)} ${webAppOf(deployment).url} ${deployment.updateTime ?? ''}`)));
    } else if (!args.create_new) {
      [target] = live;
    }

    const manifest = JSON.parse(pick(files, MANIFEST).source);
    const current = target ? webAppOf(target).entryPointConfig ?? {} : {};
    const desired = {
      access: args.access ?? current.access ?? manifest.webapp?.access,
      executeAs: args.execute_as ?? current.executeAs ?? manifest.webapp?.executeAs ?? 'USER_DEPLOYING',
    };
    if (!desired.access) throw new Error('公開範囲を access で指定してください: MYSELF / DOMAIN(組織内) / ANYONE(Googleログイン必須) / ANYONE_ANONYMOUS(誰でも)。');
    // 公開範囲はマニフェストで決まる。稼働中の設定と食い違っていたら、黙って広げずに合わせる
    if (manifest.webapp?.access !== desired.access || manifest.webapp?.executeAs !== desired.executeAs) {
      await projects.update(id, (latest) => {
        const file = pick(latest, MANIFEST);
        file.source = JSON.stringify({ ...JSON.parse(file.source), webapp: desired }, null, 2);
        return latest;
      });
    }
    const description = args.description ?? `Deployed ${new Date().toISOString()}`;
    const { versionNumber } = await google.createVersion(id, description);
    const config = { versionNumber, manifestFileName: MANIFEST, description };
    const deployed = target
      ? await deploys.update(id, target, { scriptId: id, ...config })
      : await deploys.create(id, config);
    const app = webAppOf(deployed);
    return lines(
      target ? `更新しました(URLは同じ): v${versionOf(target)} → v${versionNumber}` : `新しいURLで公開しました: v${versionNumber}`,
      app?.url ?? '注意: ウェブアプリのURLが返りませんでした。get_deployments で確認してください。',
      `access=${desired.access} executeAs=${desired.executeAs}`,
      `deployment_id: ${deployed.deploymentId}`,
    );
  });

  tool('delete_deployment', 'Delete a deployment. Its URL stops working permanently.', {
    script_id, deployment_id: z.string().min(1),
  }, DESTRUCTIVE, async ({ script_id: id, deployment_id }) => {
    await deploys.delete(id, deployment_id);
    return `削除しました: ${deployment_id}(このURLはもう使えません)`;
  });

  tool('execute_function', 'Run a function and return its result. Needs an API-executable deployment and a Cloud project shared with the OAuth client.', {
    script_id,
    function_name: z.string().min(1),
    parameters: z.array(z.any()).default([]),
    dev_mode: z.boolean().default(true).describe('true: latest saved code (owner only). false: deployed version'),
  }, DESTRUCTIVE, async ({ script_id: id, function_name, parameters, dev_mode }) => {
    let result;
    try {
      result = await google.run(id, { function: function_name, parameters, devMode: dev_mode });
    } catch (error) {
      if (error.status !== 403 && error.status !== 404) throw error;
      throw new Error(lines(error.message, '実行には次の両方が必要です: (1)「API 実行可能ファイル」としてデプロイ (2) スクリプトの GCP プロジェクトを OAuth クライアントと同じものに変更。', editorUrl(id)));
    }
    if (result.error) {
      const detail = result.error.details?.[0] ?? {};
      const trace = (detail.scriptStackTraceElements ?? []).map((frame) => `  at ${frame.function}:${frame.lineNumber}`);
      throw new Error(lines(`${function_name} でエラー: ${detail.errorMessage ?? result.error.message}`, trace));
    }
    const value = result.response?.result;
    return value === undefined ? '実行完了(戻り値なし)' : JSON.stringify(value, null, 2);
  });

  tool('get_execution_logs', 'Recent executions: function, status, start, duration. console.log output is not available through this API.', {
    script_id,
    function_name: z.string().optional(),
    limit: z.number().int().min(1).max(50).default(20),
  }, READ, async ({ script_id: id, function_name, limit }) => {
    const { processes = [] } = await google.processes(id, { pageSize: limit, functionName: function_name });
    return lines(
      processes.length ? processes.map((p) => `${p.startTime} ${p.functionName} ${p.processStatus} ${p.duration ?? ''} [${p.processType}]`) : '実行履歴はありません。',
      `ログ本文: https://script.google.com/home/projects/${id}/executions`,
    );
  });

  return server;
}

function assertUnique(files) {
  const names = files.map((file) => file.name);
  const duplicate = names.find((name, i) => names.indexOf(name) !== i);
  if (duplicate) throw new Error(`ファイル名が重複しています: ${duplicate}`);
}
