import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Stroke } from '../src/model';
import { LivePenPath, drawPenTail, drawStroke } from '../src/render';

type Cmd = [string, ...number[]];
/** 描画命令を記録するだけの Path2D / キャンバス */
class Rec {
  cmds: Cmd[] = [];
  moveTo(...a: number[]) { this.cmds.push(['M', ...a]); }
  lineTo(...a: number[]) { this.cmds.push(['L', ...a]); }
  quadraticCurveTo(...a: number[]) { this.cmds.push(['Q', ...a]); }
  beginPath() {}
  stroke(p?: Rec) { if (p) this.cmds.push(...p.cmds); }
}
/** 向きが 90° より大きく変わる 2 次曲線の数 */
function sharpQuads(cmds: Cmd[]): number {
  let x = 0, y = 0, n = 0;
  for (const [op, ...a] of cmds) {
    if (op === 'Q' && (a[0] - x) * (a[2] - a[0]) + (a[1] - y) * (a[3] - a[1]) < 0) n++;
    [x, y] = a.slice(-2);
  }
  return n;
}

// 描き始めで少し下がってから上へ折り返す線(issue #4 と同じ形の合成データ)
const hook = [100, 50, 0.1, 100, 50.25, 0.1, 100, 50.5, 0.1, 100, 50.2, 0.1, 100, 49.5, 0.1, 100.2, 48, 0.1, 100.5, 46, 0.1];
const smooth = Array.from({ length: 12 }, (_, i) => [i * 2, Math.sin(i / 4) * 5, 0.1]).flat();
const ctx = () => new Rec() as unknown as CanvasRenderingContext2D & Rec;

describe('折り返しで尖った 2 次曲線を描かない(CoreGraphics が丸い端を描き落とす。issue #4)', () => {
  beforeEach(() => { vi.stubGlobal('Path2D', Rec); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('確定した線、書いている胴、ペン先のどれでも', () => {
    const done = ctx(), live = ctx(), tail = ctx(), ink = { pts: hook, width: 2.2, color: '#000' };
    drawStroke(done, { ...ink, id: 'a', noteId: 'n', kind: 'pen', pts: Float32Array.from(hook), b: [0, 0, 0, 0], z: 1 } as Stroke);
    new LivePenPath().draw(live, ink);
    drawPenTail(tail, ink, undefined, 1);
    for (const c of [done, live, tail]) {
      expect(c.cmds.length).toBeGreaterThan(5);
      expect(sharpQuads(c.cmds)).toBe(0);
    }
  });

  it('割った折れ線は、元と同じ中点を通って終わる', () => {
    const p = new LivePenPath().append(hook) as unknown as Rec;
    expect(p.cmds.at(-1)!.slice(-2)).toEqual([100.35, 47]);
  });

  it('なだらかな線は曲線のまま', () => {
    const p = new LivePenPath().append(smooth) as unknown as Rec;
    expect(p.cmds.filter(c => c[0] === 'Q')).toHaveLength(10);
  });
});
