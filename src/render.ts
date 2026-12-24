// 描画。書き終わった線はタイル(ノート座標の正方形)ごとにビットマップへ焼いてキャッシュし、
// スクロールやズームではタイルを貼り直すだけにする。書いている最中の線は別レイヤー(controller 側)。
import type { Doc } from './doc';
import { type Mat, grow, overlaps } from './geom';
import { type Box, GRID, type Note, PAGE_GAP, PAGE_W, type Stroke, noteBounds, pageRect, pageTop, penWidth } from './model';
import { INK_MARGIN, renderPts } from './smooth';

export const DESK = '#e6e4de';
export const PAPER = '#fdfcf8';
const PAGE_EDGE = '#d3cfc4';
const GRID_LINE = '#e3dfd3';
/**
 * マーカーは不透明な色を「乗算」で重ねる(Notability と同じ見え方。白い紙の上ではその色、
 * 別の色のマーカーや方眼の上では掛け合わせた濃さになる)。
 * 半透明(α 0.38)で塗っていた頃の色は、白地で同じに見える不透明色に読み替える。
 */
const LEGACY_MARKER: Record<string, string> = { '#f4cf2a': '#fbedae', '#ff8fb8': '#ffd4e4', '#7cc8f2': '#cdeafa' };
export const markerColor = (c: string): string => LEGACY_MARKER[c] ?? c;

export interface View { x: number; y: number; s: number }

/** 描くのに要る最小限(書いている途中の線は pts が普通の配列) */
export interface Ink { pts: ArrayLike<number>; width: number; color: string }

// ---- ストロークの描き方(タイルとライブ描画で共用) ----

/** 折り返しの 2 次曲線を割る数 */
const SHARP_STEPS = 8;

/**
 * a から制御点 c を通って b への 2 次曲線を足す。向きが 90° より大きく変わる所は、短い折れ線に割る。
 * 行って戻る線では 2 次曲線の途中に尖りができ、CoreGraphics(Mac と iPad の Safari が使う描画)が
 * そこの線の太さや丸い端を描き落とす(issue #4「描き初めが欠ける」)。折れ線の角は丸い継ぎ目で描かれる。
 */
function curveTo(p: Path2D | CanvasRenderingContext2D, ax: number, ay: number, cx: number, cy: number, bx: number, by: number): void {
  if ((cx - ax) * (bx - cx) + (cy - ay) * (by - cy) >= 0) { p.quadraticCurveTo(cx, cy, bx, by); return; }
  for (let h = 1; h < SHARP_STEPS; h++) {
    const t = h / SHARP_STEPS, u = 1 - t;
    p.lineTo(u * u * ax + 2 * u * t * cx + t * t * bx, u * u * ay + 2 * u * t * cy + t * t * by);
  }
  p.lineTo(bx, by);
}

/**
 * 書いているペンの、最後の中点までのパス。追加された点だけを曲線へ変換する。
 * 描くときはキャンバスを消して、このパス全体を 1 回 stroke する。
 * 区間ごとの足し描きでは丸い端の半透明画素が重なり、イベント数で線の縁が濃くなる(issue #2)。
 */
export class LivePenPath {
  private path = new Path2D();
  private count = 0;

  get pointCount(): number { return this.count; }

  append(P: ArrayLike<number>): Path2D {
    const n = P.length / 3;
    if (!this.count && n) this.path.moveTo(P[0], P[1]);
    for (let i = Math.max(1, this.count); i < n; i++) {
      const j = i * 3, mx = (P[j - 3] + P[j]) / 2, my = (P[j - 2] + P[j + 1]) / 2;
      if (i === 1) this.path.lineTo(mx, my);
      else curveTo(this.path, (P[j - 6] + P[j - 3]) / 2, (P[j - 5] + P[j - 2]) / 2, P[j - 3], P[j - 2], mx, my);
    }
    this.count = n;
    return this.path;
  }

  draw(ctx: CanvasRenderingContext2D, s: Ink): void {
    ctx.strokeStyle = s.color; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    // 筆圧なし。確定した線と同じ太さを使い、1/8 刻みには丸めない。
    ctx.lineWidth = penWidth(s.width, 1);
    ctx.stroke(this.append(s.pts));
  }
}

/** 描画済みの中点からペン先まで。次の表示フレームを待っている区間と予測点も含む。 */
export function drawPenTail(ctx: CanvasRenderingContext2D, s: Ink, pred?: number[][], drawn = s.pts.length / 3): void {
  const P = s.pts, n = P.length / 3, j = (n - 1) * 3;
  ctx.strokeStyle = ctx.fillStyle = s.color; ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  const w = penWidth(s.width, P[j + 2]);
  if (n === 1 && !pred?.length) {
    ctx.beginPath(); ctx.arc(P[0], P[1], w / 2, 0, Math.PI * 2); ctx.fill();
    return;
  }
  ctx.lineWidth = w;
  ctx.beginPath();
  const from = Math.max(1, Math.min(drawn, n)), start = (from - 1) * 3;
  if (from === 1) ctx.moveTo(P[0], P[1]);
  else ctx.moveTo((P[start - 3] + P[start]) / 2, (P[start - 2] + P[start + 1]) / 2);
  for (let i = from; i < n; i++) {
    const k = i * 3, mx = (P[k - 3] + P[k]) / 2, my = (P[k - 2] + P[k + 1]) / 2;
    if (i === 1) ctx.lineTo(mx, my);
    else curveTo(ctx, (P[k - 6] + P[k - 3]) / 2, (P[k - 5] + P[k - 2]) / 2, P[k - 3], P[k - 2], mx, my);
  }
  ctx.lineTo(P[j], P[j + 1]);
  if (pred) for (const q of pred) ctx.lineTo(q[0], q[1]);
  ctx.stroke();
}

/** マーカーは 1 本を 1 つのパスで塗る(自分自身との重なりが濃くならない) */
export function drawMarker(ctx: CanvasRenderingContext2D, s: Ink): void {
  const P = s.pts, n = P.length / 3;
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  ctx.strokeStyle = ctx.fillStyle = markerColor(s.color); ctx.lineCap = 'round'; ctx.lineJoin = 'round'; ctx.lineWidth = s.width;
  ctx.beginPath();
  if (n === 1) { ctx.arc(P[0], P[1], s.width / 2, 0, Math.PI * 2); ctx.fill(); ctx.restore(); return; }
  ctx.moveTo(P[0], P[1]);
  for (let j = 3; j < P.length; j += 3) ctx.lineTo(P[j], P[j + 1]);
  ctx.stroke();
  ctx.restore();
}

/**
 * 書き終わった線のパス。点の列は変わらないので、ストロークごとに 1 回だけ作って使い回す。
 * 太さが一定なので 1 本を 1 つのパスで描く。ペンは書いている最中と同じ「中点から中点への二次曲線」
 * (+ 最後の中点からペン先までの直線)にする。
 * (筆圧で太さを変えていた頃は、輪郭の多角形を塗っていた。git 履歴と wiki 参照)
 * 点列は、書いたときの画素の格子に揃った座標を平滑化してから使う(smooth.ts)。書いている最中は平滑化しないが、
 * 確定した瞬間に動いて見えるかは実機での確認が必要。
 */
interface StrokePaths { line: Path2D; lw: number }
const pathCache = new WeakMap<Stroke, StrokePaths>();

function strokePaths(s: Stroke): StrokePaths {
  let c = pathCache.get(s);
  if (c) return c;
  const P = renderPts(s.pts), n = P.length / 3;
  const line = s.kind === 'pen' ? new LivePenPath().append(P) : new Path2D();
  if (s.kind === 'marker') {
    line.moveTo(P[0], P[1]);
    for (let j = 3; j < P.length; j += 3) line.lineTo(P[j], P[j + 1]);
  }
  if (n === 1) line.lineTo(P[0] + 0.01, P[1]);
  else if (s.kind === 'pen') line.lineTo(P[(n - 1) * 3], P[(n - 1) * 3 + 1]);
  c = { line, lw: s.kind === 'marker' ? s.width : penWidth(s.width, 1) };
  pathCache.set(s, c);
  return c;
}

export function drawStroke(ctx: CanvasRenderingContext2D, s: Stroke): void {
  const c = strokePaths(s);
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  ctx.lineWidth = c.lw;
  if (s.kind === 'marker') {
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.strokeStyle = markerColor(s.color);
    ctx.stroke(c.line);
    ctx.restore();
    return;
  }
  ctx.strokeStyle = s.color;
  ctx.stroke(c.line);
}

/** マーカーを下、ペンを上。それぞれ書いた順 */
export function paintOrder(list: Stroke[]): Stroke[] {
  return list.sort((a, b) => (a.kind === b.kind ? a.z - b.z : a.kind === 'marker' ? -1 : 1));
}

/**
 * i ページ目の紙として塗る範囲。下に次のページがあれば、ページの間(PAGE_GAP)も紙で埋めて、
 * 次のページの上端まで伸ばす。縦に継いだ紙を 1 本の帳面として隙間なく見せるため
 * (nishio「ページの継ぎ目に隙間が入ってるけど隙間がない方がいいね」2026-11-09)。
 * 座標(pageTop)は変えない。描き方だけの話なので、保存してある線の位置はそのまま。
 */
export function sheetRect(note: Note, i: number): Box {
  const r = pageRect(note, i);
  if (i + 1 < note.pages.length) r[3] = pageTop(i + 1);
  return r;
}

/** ページの紙と方眼(ノート座標で描く。ctx にはノート→画面の変換が入っている前提) */
export function drawPaper(ctx: CanvasRenderingContext2D, note: Note, area: Box, px: number): void {
  const n = note.pages.length, wOf = (i: number) => (i >= 0 && i < n ? PAGE_W * note.pages[i].w : 0);
  const seam = (x0: number, y0: number, x1: number, y1: number, dashed: boolean) => {
    if (x0 >= x1 && y0 >= y1) return;
    ctx.strokeStyle = PAGE_EDGE; ctx.lineWidth = px; ctx.setLineDash(dashed ? [6 * px, 6 * px] : []);
    ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(x1, y1); ctx.stroke();
  };
  for (let i = 0; i < n; i++) {
    const r = sheetRect(note, i);
    if (!overlaps(r, area)) continue;
    ctx.fillStyle = PAPER;
    ctx.fillRect(r[0], r[1], r[2] - r[0], r[3] - r[1]);
    if (note.paper === 'grid') {
      ctx.strokeStyle = GRID_LINE; ctx.lineWidth = px;
      ctx.beginPath();
      const x0 = Math.max(r[0], area[0]), x1 = Math.min(r[2], area[2]);
      const y0 = Math.max(r[1], area[1]), y1 = Math.min(r[3], area[3]);
      // 方眼はページの上端から数える(これまでと同じ位置)。次のページの上端(継ぎ目)に近すぎる横線は引かない
      const yEnd = i + 1 < n ? Math.min(y1, r[3] - GRID / 2) : y1;
      for (let x = r[0] + Math.ceil((x0 - r[0]) / GRID) * GRID; x <= x1; x += GRID) { ctx.moveTo(x, y0); ctx.lineTo(x, y1); }
      for (let y = r[1] + Math.ceil((y0 - r[1]) / GRID) * GRID; y <= yEnd; y += GRID) { ctx.moveTo(x0, y); ctx.lineTo(x1, y); }
      ctx.stroke();
    }
    // 右へ継いだ紙の継ぎ目
    for (let k = 1; k < note.pages[i].w; k++) seam(PAGE_W * k, r[1], PAGE_W * k, r[3], true);
    // 縁: 上のページと接する所は破線の継ぎ目、はみ出した所は実線。下のページと接しない所の下端も実線
    const w = r[2], up = Math.min(w, wOf(i - 1)), down = Math.min(w, wOf(i + 1));
    seam(0, r[1], up, r[1], true);
    seam(up, r[1], w, r[1], false);
    seam(down, r[3], w, r[3], false);
    seam(0, r[1], 0, r[3], false);
    seam(w, r[1], w, r[3], false);
  }
  ctx.setLineDash([]);
}

// ---- タイル ----

const TILE = 256;
const TILE_PX_MAX = 1024;
const CACHE_BYTES = 120 * 1024 * 1024;
const FRAME_BUDGET_MS = 10;

interface Tile { c: HTMLCanvasElement; rs: number; dirty: boolean; used: number; bytes: number }

/** 描画倍率 rs でタイルの画素数が上限を超えないよう、タイルの一辺を 2^-k に縮める */
const levelFor = (rs: number, dpr: number) => Math.max(0, Math.ceil(Math.log2((TILE * rs * dpr) / TILE_PX_MAX)));

export class Renderer {
  readonly base: HTMLCanvasElement;
  readonly live: HTMLCanvasElement;
  readonly wet: HTMLCanvasElement;
  readonly bctx: CanvasRenderingContext2D;
  readonly lctx: CanvasRenderingContext2D;
  readonly wctx: CanvasRenderingContext2D;
  view: View = { x: 0, y: 0, s: 1 };
  /**
   * fit: 1 枚目の紙(A4)の横幅を画面幅に合わせた、通常の表示。この間は倍率と横の位置を固定し、
   * 縦にだけ動かす(nishio「通常時はそれ、この状態では縦スクロールで横にずれないこと」2026-11-06)。
   * ピンチで倍率を変えると外れ、fitView で戻る。
   */
  fit = true;
  /** タイルを焼く倍率。ズーム中は据え置き、指を離したら view.s に合わせる */
  rs = 1;
  dpr = 1;
  W = 0;
  H = 0;
  doc: Doc | null = null;
  /** 合成のたびに呼ばれる(選択中の線や操作つまみを描き直す) */
  onOverlay: () => void = () => {};
  onViewChange: () => void = () => {};
  private tiles = new Map<string, Tile>();
  private bytes = 0;
  private frame = 0;
  private clock = 0;
  private prefetchTimer = 0;
  private held = false;
  private deferred = false;

  constructor(private stage: HTMLElement) {
    const mk = () => { const c = document.createElement('canvas'); c.className = 'layer'; stage.append(c); return c; };
    this.base = mk(); this.live = mk(); this.wet = mk();
    this.bctx = this.base.getContext('2d', { alpha: false })!;
    // 書いている最中の線は低遅延モードで描く(対応していないブラウザでは無視される)
    this.lctx = this.live.getContext('2d', { desynchronized: true })!;
    this.wctx = this.wet.getContext('2d', { desynchronized: true })!;
    this.liveBlend('pen');
  }

  /**
   * ライブ層の重ね方。マーカーや選択中の線(マーカーを含みうる)は乗算で下の紙と掛け合わせ、
   * 書き終わってタイルに焼いたときと同じ見え方にする。ペンは普通に重ねる(確定時と同じ色)。
   */
  liveBlend(tool: string): void {
    this.live.style.mixBlendMode = tool === 'pen' ? 'normal' : 'multiply';
  }

  get lowLatency(): boolean {
    const a = this.lctx.getContextAttributes?.() as (CanvasRenderingContext2DSettings | undefined);
    return !!a?.desynchronized;
  }

  resize(): void {
    const oldW = this.W;
    const [, top] = this.toWorld(0, 0);
    this.dpr = window.devicePixelRatio || 1;
    this.W = this.stage.clientWidth; this.H = this.stage.clientHeight;
    for (const c of [this.base, this.live, this.wet]) {
      c.width = Math.round(this.W * this.dpr); c.height = Math.round(this.H * this.dpr);
      c.style.width = this.W + 'px'; c.style.height = this.H + 'px';
    }
    // 回転や Split View で幅が変わったとき、fit なら合わせ直す(見ていた位置は保つ)
    if (this.fit && oldW > 0 && oldW !== this.W) {
      const s = this.fitScale();
      this.view = { s, x: 0, y: -top * s };
    }
    this.clampView();
    this.settle();
  }

  setDoc(doc: Doc | null): void {
    this.doc = doc;
    this.dropTiles();
    this.request();
  }

  dropTiles(): void {
    for (const t of this.tiles.values()) t.c.width = t.c.height = 0; // Safari にメモリを返す
    this.tiles.clear(); this.bytes = 0;
  }

  /**
   * box の範囲のタイルを汚す(次の合成で必ず焼き直す)。
   * null は全体: 古い絵を見せたまま、時間の許す範囲で順に焼き直す(紙の種類の切り替えなど)。
   */
  invalidate(box: Box | null): void {
    for (const [key, t] of this.tiles) {
      if (!box) { t.rs = -1; continue; }
      const [k, tx, ty] = key.split(':').map(Number), tw = TILE / 2 ** k;
      // 描く線は保存した外接矩形から INK_MARGIN まで出るので、その分広く汚す(renderTile と揃える)
      if (overlaps(grow(box, INK_MARGIN), [tx * tw, ty * tw, (tx + 1) * tw, (ty + 1) * tw])) t.dirty = true;
    }
    this.request();
  }

  toWorld(sx: number, sy: number): [number, number] {
    const v = this.view;
    return [(sx - v.x) / v.s, (sy - v.y) / v.s];
  }

  toScreen(x: number, y: number): [number, number] {
    const v = this.view;
    return [x * v.s + v.x, y * v.s + v.y];
  }

  /** ノート→画面の変換を ctx に入れる */
  setWorld(ctx: CanvasRenderingContext2D, m?: Mat): void {
    const v = this.view, d = this.dpr;
    ctx.setTransform(d * v.s, 0, 0, d * v.s, d * v.x, d * v.y);
    if (m) ctx.transform(m[0], m[1], m[2], m[3], m[4], m[5]);
  }

  clear(ctx: CanvasRenderingContext2D): void {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
  }

  /** 1 枚目の紙(A4)の幅を画面幅に合わせる倍率。右へ継いだ紙は画面の右へはみ出す */
  fitScale(): number {
    return Math.min(8, Math.max(0.25, this.W / PAGE_W));
  }

  /** fit にする。top は画面の上端に来るノートの y(省略時はノートの先頭) */
  fitView(top?: number): void {
    const s = this.fitScale();
    this.fit = true;
    this.view = { s, x: 0, y: top == null ? 12 : -top * s };
    this.clampView();
    this.settle();
  }

  /** ノートの外へ行き過ぎないように表示位置を制限する */
  clampView(): void {
    const doc = this.doc;
    if (!doc) return;
    const v = this.view, b = noteBounds(doc.note), m = 40;
    const cw = (b[2] - b[0]) * v.s, ch = (b[3] - b[1]) * v.s;
    // fit の間、横の位置は 1 枚目の紙が画面幅に収まる位置に固定(settle で倍率を画素に揃えた端数は左右に振り分ける)
    if (this.fit) v.x = Math.round(((this.W - PAGE_W * v.s) / 2) * this.dpr) / this.dpr;
    else if (cw + 2 * m <= this.W) v.x = (this.W - cw) / 2;
    else v.x = Math.min(m, Math.max(this.W - cw - m, v.x));
    v.y = Math.min(m + PAGE_GAP, Math.max(Math.min(m, this.H - ch - m), v.y));
  }

  /** ズームが落ち着いたら、タイルを焼く倍率を表示倍率に揃え、画素の境目に位置を合わせる */
  settle(): void {
    const v = this.view, d = this.dpr, k = levelFor(v.s, d), tw = TILE / 2 ** k;
    // fit の間は切り捨てて、紙が画面幅からはみ出さないようにする
    const rs = (this.fit ? Math.floor(tw * v.s * d + 1e-6) : Math.round(tw * v.s * d)) / (tw * d), f = rs / v.s, cx = this.W / 2, cy = this.H / 2;
    v.x = cx - (cx - v.x) * f; v.y = cy - (cy - v.y) * f;
    v.s = rs; this.rs = rs;
    this.clampView();
    v.x = Math.round(v.x * d) / d; v.y = Math.round(v.y * d) / d;
    this.request();
  }

  request(): void {
    if (this.held) { this.deferred = true; return; }
    if (!this.frame) this.frame = requestAnimationFrame(() => { this.frame = 0; this.draw(); });
  }

  /**
   * ペンで書いている間は、画面全体の合成(先読みや焼き直し)を保留する。
   * 書いている線の描画だけにメインスレッドを使わせるため。
   */
  hold(on: boolean): void {
    this.held = on;
    if (!on && this.deferred) { this.deferred = false; this.request(); }
  }

  /**
   * 今すぐ合成する。force なら、見えているタイルは時間の予算を無視して全部焼く
   * (書き終わりの確定で、焼けていないタイルの上の線が一瞬消えないように)
   */
  drawNow(force = false): void {
    if (this.frame) { cancelAnimationFrame(this.frame); this.frame = 0; }
    this.draw(force);
  }

  private draw(force = false): void {
    const doc = this.doc, ctx = this.bctx, v = this.view, d = this.dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = DESK; ctx.fillRect(0, 0, this.base.width, this.base.height);
    if (!doc) return;
    const k = levelFor(this.rs, d), tw = TILE / 2 ** k;
    const [wx0, wy0] = this.toWorld(0, 0), [wx1, wy1] = this.toWorld(this.W, this.H);
    // 表示位置はノートの近くに制限している(clampView)ので、その外のタイルは作らない
    const nb = noteBounds(doc.note), content: Box = [nb[0] - 800, nb[1] - 800, nb[2] + 800, nb[3] + 800];
    const tx0 = Math.floor(Math.max(wx0, content[0]) / tw), tx1 = Math.floor(Math.min(wx1, content[2]) / tw);
    const ty0 = Math.floor(Math.max(wy0, content[1]) / tw), ty1 = Math.floor(Math.min(wy1, content[3]) / tw);
    const t0 = performance.now(), now = ++this.clock;
    let pending = false;
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
      const key = k + ':' + tx + ':' + ty;
      let t = this.tiles.get(key);
      const stale = !t || t.dirty || t.rs !== this.rs;
      // 編集された(dirty)タイルは必ず焼き直す。新規・倍率違いは時間の許す範囲で
      if (stale && (force || t?.dirty || performance.now() - t0 < FRAME_BUDGET_MS)) t = this.renderTile(key, k, tx, ty, t);
      else if (stale) pending = true;
      const sx = Math.round((tx * tw * v.s + v.x) * d), ex = Math.round(((tx + 1) * tw * v.s + v.x) * d);
      const sy = Math.round((ty * tw * v.s + v.y) * d), ey = Math.round(((ty + 1) * tw * v.s + v.y) * d);
      if (t) { t.used = now; ctx.drawImage(t.c, sx, sy, ex - sx, ey - sy); }
      else this.paperDirect(tx * tw, ty * tw, tw);
    }
    // 見えている分が済んだら、上下半画面ぶんを先に焼いておく(スクロールで白紙が見えないように)
    if (!pending && !this.prefetchTimer) {
      const half = Math.ceil((wy1 - wy0) / 2 / tw), rows: number[] = [];
      for (let i = 1; i <= half; i++) rows.push(ty1 + i, ty0 - i);
      let more = false;
      outer: for (const ty of rows) {
        if (ty * tw > content[3] || (ty + 1) * tw < content[1]) continue;
        for (let tx = tx0; tx <= tx1; tx++) {
          const key = k + ':' + tx + ':' + ty;
          let t = this.tiles.get(key);
          if (!t || t.dirty || t.rs !== this.rs) {
            if (performance.now() - t0 >= FRAME_BUDGET_MS) { more = true; break outer; }
            t = this.renderTile(key, k, tx, ty, t);
          }
          t.used = now;
        }
      }
      if (more) this.prefetchTimer = window.setTimeout(() => { this.prefetchTimer = 0; this.request(); }, 40);
    }
    this.evict(now);
    this.onOverlay();
    this.onViewChange();
    if (pending) this.request();
  }

  /** タイルが間に合わないとき、紙だけ直接描いておく */
  private paperDirect(x: number, y: number, tw: number): void {
    const ctx = this.bctx;
    ctx.save();
    this.setWorld(ctx);
    ctx.beginPath(); ctx.rect(x, y, tw, tw); ctx.clip();
    drawPaper(ctx, this.doc!.note, [x, y, x + tw, y + tw], 1 / (this.view.s * this.dpr));
    ctx.restore();
  }

  private renderTile(key: string, k: number, tx: number, ty: number, t?: Tile): Tile {
    const d = this.dpr, tw = TILE / 2 ** k, px = Math.round(tw * this.rs * d);
    if (!t || t.c.width !== px) {
      if (t) this.bytes -= t.bytes;
      const c = t?.c ?? document.createElement('canvas');
      c.width = c.height = px;
      t = { c, rs: this.rs, dirty: false, used: 0, bytes: px * px * 4 };
      this.bytes += t.bytes;
      this.tiles.set(key, t);
    }
    t.rs = this.rs; t.dirty = false;
    const ctx = t.c.getContext('2d', { alpha: false })!, f = px / tw;
    const area: Box = [tx * tw, ty * tw, (tx + 1) * tw, (ty + 1) * tw];
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = DESK; ctx.fillRect(0, 0, px, px);
    ctx.setTransform(f, 0, 0, f, -area[0] * f, -area[1] * f);
    const doc = this.doc!;
    drawPaper(ctx, doc.note, area, 1 / f);
    // 平滑化した線の丸い端は保存した外接矩形から少し出る。隣のタイルの線も拾わないと、境目で四角く切れる(issue #4)
    const list = paintOrder(doc.query(grow(area, INK_MARGIN)).filter(s => !doc.hidden.has(s.id)));
    for (const s of list) drawStroke(ctx, s);
    return t;
  }

  private evict(now: number): void {
    if (this.bytes <= CACHE_BYTES) return;
    const old = [...this.tiles].filter(([, t]) => t.used !== now).sort((a, b) => a[1].used - b[1].used);
    for (const [key, t] of old) {
      if (this.bytes <= CACHE_BYTES * 0.8) break;
      this.tiles.delete(key); this.bytes -= t.bytes;
      t.c.width = t.c.height = 0; // Safari はキャンバスのメモリを解放させるのに幅 0 が要る
    }
  }
}
