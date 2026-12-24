// プロジェクトの読み書き。updateContent は全ファイルを置き換える API なので、
// 「直前に読む → 検査 → 控えを取る → 書く」を必ずこの1か所で、スクリプトごとに直列で行う。
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { syntaxError } from './code.js';

const KEEP = 20;
const clean = (files) => (files ?? []).map(({ name, type, source }) => ({ name, type, source: source ?? '' }));

export class Projects {
  #queue = new Map();

  constructor(google, backupDir) {
    this.google = google;
    this.backupDir = backupDir;
  }

  async read(id) { return clean((await this.google.getContent(id)).files); }

  /** mutate は新しいファイル一覧を返す。並列に呼ばれても互いの変更を消さない。 */
  update(id, mutate, { check = true } = {}) {
    const previous = this.#queue.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      const before = await this.read(id);
      const after = await mutate(structuredClone(before));
      const old = new Map(before.map((file) => [file.name, file.source]));
      const changed = after.filter((file) => old.get(file.name) !== file.source);
      if (!changed.length && after.length === before.length) return { before, after, changed: false };
      if (check) {
        const errors = changed.map(syntaxError).filter(Boolean);
        if (errors.length) throw new Error(`構文エラーのため保存していません。\n${errors.join('\n')}`);
      }
      const backup = await this.#backup(id, before);
      await this.google.putContent(id, after);
      return { before, after, changed: true, backup };
    });
    this.#queue.set(id, task);
    const release = () => { if (this.#queue.get(id) === task) this.#queue.delete(id); };
    task.then(release, release);
    return task;
  }

  #dir(id) {
    if (!/^[\w-]+$/.test(id)) throw new Error('script_id の形式が正しくありません。');
    return path.join(this.backupDir, id);
  }

  async #backup(id, files) {
    const dir = this.#dir(id);
    await mkdir(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let name = stamp;
    for (let n = 1; ; n++) {
      try {
        await writeFile(path.join(dir, `${name}.json`), JSON.stringify(files), { flag: 'wx' });
        break;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        name = `${stamp}-${n}`;
      }
    }
    for (const old of (await this.backups(id)).slice(KEEP)) await rm(path.join(dir, `${old}.json`), { force: true });
    return name;
  }

  /** 新しい順の控え ID。 */
  async backups(id) {
    const names = await readdir(this.#dir(id)).catch(() => []);
    return names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5)).sort().reverse();
  }

  async readBackup(id, backupId) {
    if (!(await this.backups(id)).includes(backupId)) throw new Error(`控え ${backupId} はありません。`);
    return JSON.parse(await readFile(path.join(this.#dir(id), `${backupId}.json`), 'utf8'));
  }
}
