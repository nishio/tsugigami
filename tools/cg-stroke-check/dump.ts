// ペンの線を、本体の drawStroke が出す描画命令のまま 1 行 1 本で書き出す(check.swift が読む)。
import fs from 'node:fs';
import path from 'node:path';

type Rec = { c: (string | number)[] };
class RecPath implements Rec {
  c: (string | number)[] = [];
  moveTo(...a: number[]) { this.c.push('M', ...a); }
  lineTo(...a: number[]) { this.c.push('L', ...a); }
  quadraticCurveTo(...a: number[]) { this.c.push('Q', ...a); }
  stroke(p: Rec) { this.c.push(...p.c); }
}
(globalThis as any).Path2D = RecPath;
const { drawStroke } = await import('../../src/render');

for (const f of process.argv.slice(2)) {
  for (const s of JSON.parse(fs.readFileSync(f, 'utf8')).strokes) {
    if (s.kind !== 'pen') continue;
    const c = new RecPath();
    drawStroke(c as any, { ...s, pts: Float32Array.from(s.pts) });
    console.log([path.basename(f, '.json').replace(/\s/g, '_'), s.z, s.width, ...c.c].join(' '));
  }
}
