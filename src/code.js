// ソースコードを扱う純粋関数。渡されたコードを「自動修正」しない。書いたものがそのまま保存される。
import vm from 'node:vm';

export const MANIFEST = 'appsscript';

/** 'Main.gs' や 'Page.html' を Apps Script の名前と種類に直す。 */
export function normalizeFile({ name, content, type }) {
  const match = name.match(/^(.*)\.(gs|js|html|json)$/i);
  const base = match ? match[1] : name;
  const ext = match?.[2].toLowerCase();
  const detected =
    base === MANIFEST ? 'JSON'
      : type === 'html' || (!type && ext === 'html') ? 'HTML'
        : !type && !ext && /^\s*<(!doctype|[a-z!?])/i.test(content) ? 'HTML'
          : 'SERVER_JS';
  return { name: base, type: detected, source: content };
}

/** 保存を止めるべき構文エラーがあれば説明文を、なければ null を返す。 */
export function syntaxError({ name, type, source }) {
  try {
    if (type === 'JSON') JSON.parse(source);
    if (type === 'SERVER_JS') new vm.Script(source, { filename: `${name}.gs` });
    return null;
  } catch (error) {
    const line = String(error.stack).match(/\.gs:(\d+)/)?.[1];
    return `${name}${line ? ` ${line}行目` : ''}: ${error.message}`;
  }
}

/** HTML 内の <script> の構文を調べる。テンプレート(<? ?>)入りは判定できないので対象外。 */
export function htmlWarnings({ name, type, source }) {
  if (type !== 'HTML') return [];
  const warnings = [];
  for (const [, attrs, code] of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const kind = attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i)?.[1];
    if (/\bsrc\s*=/i.test(attrs) || code.includes('<?') || (kind && !/^(text|application)\/javascript$/i.test(kind))) continue;
    try { new vm.Script(code); } catch (error) { warnings.push(`${name} の <script>: ${error.message}`); }
  }
  return warnings;
}

const lineOf = (source, index) => source.slice(0, index).split('\n').length;

function indexesOf(source, text) {
  const found = [];
  for (let i = source.indexOf(text); i !== -1; i = source.indexOf(text, i + text.length)) found.push(i);
  return found;
}

/** 完全一致の置換を順に適用する。1つでも曖昧・不一致なら例外にして何も変えない。 */
export function applyEdits(source, edits) {
  const crlf = source.includes('\r\n');
  const fit = (text) => (crlf ? text.replace(/\r?\n/g, '\r\n') : text.replace(/\r\n/g, '\n'));
  let result = source;
  edits.forEach(({ old_text, new_text, replace_all = false }, i) => {
    const from = fit(old_text);
    const to = fit(new_text);
    const hits = indexesOf(result, from);
    if (!hits.length) {
      const probe = old_text.split('\n').map((line) => line.trim()).find((line) => line.length > 3);
      const near = probe ? result.split('\n').flatMap((line, n) => (line.includes(probe) ? [n + 1] : [])).slice(0, 5) : [];
      throw new Error(
        `edits[${i}]: old_text が見つかりません。空白や改行も含めて完全一致が必要です。` +
          (near.length ? ` 似た行: ${near.join(', ')}行目。get_script_file_contents で確認してください。` : ''),
      );
    }
    if (hits.length > 1 && !replace_all) {
      const lines = hits.slice(0, 10).map((at) => lineOf(result, at)).join(', ');
      throw new Error(`edits[${i}]: old_text が ${hits.length} か所(${lines}行目)にあります。前後の行を足して1か所に絞るか、replace_all: true を指定してください。`);
    }
    result = result.split(from).join(to);
  });
  return result;
}

/** HTML ファイル名は createHtmlOutputFromFile('Page') や include('Page') のように文字列で参照される。 */
export function htmlReferences(files, target) {
  const quoted = [`'${target}'`, `"${target}"`, `\`${target}\``];
  return files.filter((file) => file.name !== target).flatMap((file) =>
    file.source.split('\n').flatMap((line, i) => (quoted.some((q) => line.includes(q)) ? [`${file.name}:${i + 1}`] : [])));
}
