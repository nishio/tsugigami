#!/usr/bin/env node
// バックアップ先の repo の直近の commit を読み、ページごとに「足された・消えた・動いた・形が変わった・色や太さが変わった」線を数える。
// iPad の実機で投げ縄で動かした線が、GitHub のファイルでも動いた後の位置になったか(PR #8)を、iPad の外から確かめるために使う。
//
//   node tools/moved-stroke-check.mjs <owner/name> [commit の数(既定 3)]
//
// gh(GitHub CLI)でサインインしてある端末で動かす。読むだけで、何も書き込まない。線の中身は表示しない(数と、動いた量だけ)。
// 合格の見方: 動かして送った後の commit に「動いた 1 本 (dx, dy)」が出る。直す前の版では、その commit 自体ができない
// (ページのファイルが変わらないので、note.json だけの commit になる)。
import { execFileSync } from 'node:child_process';

const [repo, count = '3'] = process.argv.slice(2);
if (!repo) { console.error('使い方: node tools/moved-stroke-check.mjs <owner/name> [commit の数]'); process.exit(1); }

const gh = (path, raw = false) => execFileSync('gh', ['api', ...(raw ? ['-H', 'Accept: application/vnd.github.raw'] : []), `repos/${repo}/${path}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
/** その commit の時点のページの線(id -> 線)。ファイルが無ければ空 */
const strokesAt = (path, ref) => {
  try { return new Map(JSON.parse(gh(`contents/${path}?ref=${ref}`, true)).strokes.map(s => [s.id, s])); } catch { return new Map(); }
};
const same = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) < 0.006);

for (const c of JSON.parse(gh(`commits?per_page=${Number(count)}`))) {
  const full = JSON.parse(gh(`commits/${c.sha}`)), parent = full.parents[0]?.sha;
  console.log(`\n${c.commit.committer.date}  ${c.sha.slice(0, 7)}  ${c.commit.message.split('\n')[0]}`);
  const pages = full.files.filter(f => /^notes\/[^/]+\/p\d+\.json$/.test(f.filename));
  if (!pages.length) console.log('  ページのファイルは変わっていない');
  for (const f of pages) {
    const now = f.status === 'removed' ? new Map() : strokesAt(f.filename, c.sha);
    const old = parent && f.status !== 'added' ? strokesAt(f.filename, parent) : new Map();
    let added = 0, removed = 0, reshaped = 0, restyled = 0;
    const moved = [];
    for (const [id, s] of now) {
      const o = old.get(id);
      if (!o) { added++; continue; }
      if (!same(s.pts, o.pts)) {
        const dx = s.pts[0] - o.pts[0], dy = s.pts[1] - o.pts[1];
        // 全部の点が同じだけずれていれば「動いた」。筆圧(3 つ目ごと)は変わらない
        if (s.pts.length === o.pts.length && s.pts.every((v, i) => Math.abs(v - o.pts[i] - (i % 3 === 0 ? dx : i % 3 === 1 ? dy : 0)) < 0.02)) moved.push([dx, dy]);
        else reshaped++;
      }
      if (s.color !== o.color || s.width !== o.width || s.kind !== o.kind) restyled++;
    }
    for (const id of old.keys()) if (!now.has(id)) removed++;
    const parts = [];
    if (added) parts.push(`足された ${added} 本`);
    if (removed) parts.push(`消えた ${removed} 本`);
    if (moved.length) parts.push(`動いた ${moved.length} 本 ${[...new Set(moved.map(([x, y]) => `(${x.toFixed(1)}, ${y.toFixed(1)})`))].join(' ')}`);
    if (reshaped) parts.push(`形が変わった(拡大・回転など) ${reshaped} 本`);
    if (restyled) parts.push(`色や太さが変わった ${restyled} 本`);
    console.log(`  ${f.filename.split('/').pop()}: ${parts.join('、') || '線は同じ(並びだけ)'}`);
  }
}
