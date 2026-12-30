// 「書いたものが消えない」ことの検査のうち、画面とつないだアプリ全体で確かめるもの。単体は tests/keep.test.ts。
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { FakeGitHub } from '../tests/fakeGitHub';

test.use({ serviceWorkers: 'block' });

async function routeGitHub(ctx: BrowserContext, gh: FakeGitHub) {
  await ctx.route('https://api.github.com/**', async route => {
    const req = route.request();
    const res = await gh.fetch(req.url(), { method: req.method(), headers: await req.allHeaders(), body: req.postData() ?? undefined });
    await route.fulfill({ status: res.status, body: await res.text(), headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
  });
}

async function open(page: Page) {
  await page.goto('./');
  await page.waitForFunction(() => (window as any).tsugigami?.doc);
}

async function penLine(page: Page, y: number) {
  await page.evaluate(y => {
    const st = document.querySelector('#stage')!, r = st.getBoundingClientRect();
    const ev = (n: string, x: number, b: number) =>
      st.dispatchEvent(new PointerEvent(n, { bubbles: true, pointerId: 5, pointerType: 'pen', clientX: r.left + x, clientY: r.top + y, buttons: b, pressure: b ? 0.5 : 0 }));
    ev('pointerdown', 100, 1);
    for (let x = 120; x <= 300; x += 20) ev('pointermove', x, 1);
    ev('pointerup', 300, 0);
  }, y);
}

async function configure(page: Page, gh: FakeGitHub) {
  await page.click('#menuBtn');
  await page.fill('#ghRepo', gh.repo);
  await page.fill('#ghToken', gh.token);
  await page.click('#ghSave');
  await expect(page.locator('#toast')).toHaveText('GitHub へ送りました');
  await page.click('#scrim');
}

const inRepo = (gh: FakeGitHub, id: string) =>
  [...gh.files()].filter(([p]) => p.startsWith(`notes/${id}/p`)).flatMap(([, t]) => JSON.parse(t).strokes as { id: string; color: string; pts: number[] }[]);
const noteId = (page: Page) => page.evaluate(() => (window as any).tsugigami.doc.note.id as string);
const run = (page: Page) => page.evaluate(async () => { const T = (window as any).tsugigami; await T.auto.run(); await T.store.flush(); });

test('投げ縄で選んで色を変えた・動かした後のバックアップに、変えた後の内容が入る', async ({ context, page }) => {
  const gh = new FakeGitHub();
  await routeGitHub(context, gh);
  await open(page);
  await configure(page, gh);
  await penLine(page, 200);
  await run(page);
  const id = await noteId(page), before = inRepo(gh, id)[0];
  await page.evaluate(() => { const { c, doc } = (window as any).tsugigami; c.setTool('lasso'); c.select([...doc.strokes.values()]); });
  await page.click('#swatches button[aria-label="赤"]');
  await run(page);
  expect(inRepo(gh, id)[0].color).toBe('#da4733');
  await page.evaluate(() => { const { c } = (window as any).tsugigami; c.sel.m = [1, 0, 0, 1, 150, 0]; c.clearSelection(); });
  await run(page);
  expect(inRepo(gh, id)[0].pts[0]).toBeCloseTo(before.pts[0] + 150, 1);
});

/** ノート一覧の「今すぐ送る」を押して、送り終わるのを待つ(人が iPad でやるのと同じ操作) */
async function sendNow(page: Page) {
  // 前の「GitHub へ送りました」の文字が残っていると、送り終わる前に下の確認が通ってしまうので、先に消す
  await page.evaluate(() => { const t = document.querySelector('#toast') as HTMLElement; t.hidden = true; t.textContent = ''; });
  await page.click('#menuBtn');
  await page.click('#ghNow');
  await expect(page.locator('#toast')).toHaveText('GitHub へ送りました');
  await page.click('#scrim');
}

/** ペンを下ろし、pts(ステージ内の座標)をたどって離す */
async function pen(page: Page, pts: [number, number][]) {
  await page.evaluate(pts => {
    const st = document.querySelector('#stage')!, r = st.getBoundingClientRect();
    const ev = (n: string, [x, y]: [number, number], b: number) =>
      st.dispatchEvent(new PointerEvent(n, { bubbles: true, pointerId: 6, pointerType: 'pen', isPrimary: true, clientX: r.left + x, clientY: r.top + y, buttons: b, pressure: b ? 0.5 : 0 }));
    ev('pointerdown', pts[0], 1);
    for (const p of pts.slice(1)) ev('pointermove', p, 1);
    ev('pointerup', pts[pts.length - 1], 0);
  }, pts);
}

/** 画面(焼いた紙の層)の、ノート座標 (x, y) のまわり 7×7 画素でいちばん暗い明るさ(0〜255)。線があれば暗い */
const darkestAt = (page: Page, x: number, y: number) => page.evaluate(([x, y]) => {
  const { r } = (window as any).tsugigami;
  r.drawNow(true);
  const [sx, sy] = r.toScreen(x, y), d = r.dpr;
  const px = r.bctx.getImageData(Math.round(sx * d) - 3, Math.round(sy * d) - 3, 7, 7).data;
  let min = 255;
  for (let i = 0; i < px.length; i += 4) min = Math.min(min, (px[i] + px[i + 1] + px[i + 2]) / 3);
  return min;
}, [x, y]);

// PR #8 の「投げ縄で動かした線が、GitHub のバックアップには変える前のまま残る」を、人の操作と同じ入力で確かめる。
// 上の検査は選択と移動をプログラムから直接起こしている。ここでは、ペンで囲む・囲みの中を引きずる・道具を持ち替える・
// 「今すぐ送る」を押す、を画面に対して行い、最後に別の端末(別の保存領域)で GitHub から読み込んで、画面の絵まで見る
test('投げ縄で囲んで引きずった線が、GitHub のファイルでも、そこから読み込んだ別の端末の画面でも、動かした後の位置にある', async ({ browser, context, page }) => {
  const gh = new FakeGitHub();
  await routeGitHub(context, gh);
  await open(page);
  await configure(page, gh);
  await penLine(page, 200); // 画面の x 100〜300、y 200 に横線
  await sendNow(page);
  const id = await noteId(page), before = inRepo(gh, id);
  expect(before).toHaveLength(1);

  await page.click('[data-tool="lasso"]');
  await pen(page, [[60, 150], [340, 150], [340, 250], [60, 250], [60, 150]]); // 線を囲む
  await expect(page.locator('#selMenu')).toBeVisible();
  await pen(page, Array.from({ length: 16 }, (_, k) => [200, 200 + k * 20] as [number, number])); // 囲みの中を掴んで、下へ 300px
  await page.click('[data-tool="pen"]'); // 道具を持ち替えると、選択が外れて位置が確定する
  await sendNow(page);

  const s = await page.evaluate(() => (window as any).tsugigami.r.view.s as number);
  const mine = await page.evaluate(() => [...(window as any).tsugigami.doc.strokes.values()].map((k: any) => ({ id: k.id, pts: Array.from(k.pts as Float32Array) })));
  const after = inRepo(gh, id);
  expect(after).toHaveLength(1);
  expect(after[0].id).toBe(before[0].id);
  // GitHub のファイルの点は、画面で動かした後の点と同じ(ファイルは小数 2 桁に丸める)。動かす前からは、下へ約 300px 分ずれている
  expect(after[0].pts.length).toBe(mine[0].pts.length);
  for (let i = 0; i < mine[0].pts.length; i++) expect(Math.abs(after[0].pts[i] - mine[0].pts[i])).toBeLessThan(0.006);
  for (let i = 0; i < after[0].pts.length; i += 3) {
    expect(after[0].pts[i]).toBeCloseTo(before[0].pts[i], 1);
    expect(after[0].pts[i + 1] - before[0].pts[i + 1]).toBeGreaterThan(280 / s);
    expect(after[0].pts[i + 1] - before[0].pts[i + 1]).toBeLessThan(320 / s);
  }

  // 別の端末: 何も無い保存領域で GitHub を設定し、「GitHub から読み込む」を押す
  const ctx2 = await browser.newContext(), other = await ctx2.newPage();
  await routeGitHub(ctx2, gh);
  await open(other);
  await configure(other, gh);
  await other.click('#menuBtn');
  await other.click('#ghRestore');
  await expect(other.locator('#toast')).toContainText('GitHub から読み込みました');
  await other.evaluate(id => (window as any).tsugigami.openNote(id), id);
  const there = await other.evaluate(() => [...(window as any).tsugigami.doc.strokes.values()].map((k: any) => ({ id: k.id, pts: Array.from(k.pts as Float32Array) })));
  expect(there).toHaveLength(1);
  for (let i = 0; i < there[0].pts.length; i++) expect(Math.abs(there[0].pts[i] - mine[0].pts[i])).toBeLessThan(0.006);
  // 画面の絵: 動かした後の位置に線があり、動かす前の位置には無い(線の真ん中あたりの点で見る)
  const mid = Math.floor(before[0].pts.length / 6) * 3;
  expect(await darkestAt(other, after[0].pts[mid], after[0].pts[mid + 1])).toBeLessThan(120);
  expect(await darkestAt(other, before[0].pts[mid], before[0].pts[mid + 1])).toBeGreaterThan(200);
  await ctx2.close();
});

// 前の版(2026-12-30 より前)を使っていた端末には、「送った」と記録されているのに GitHub のページが動かす前のまま、
// という状態が残っている。更新した版を開くだけで直ることを、アプリを開き直して確かめる(単体は tests/keep.test.ts)
test('前の版が動かす前のまま送っていたページは、更新した版を開くだけで、GitHub のファイルが手元と同じになる', async ({ context, page }) => {
  const gh = new FakeGitHub();
  await routeGitHub(context, gh);
  await open(page);
  await configure(page, gh);
  await penLine(page, 200);
  await sendNow(page);
  const id = await noteId(page), path = `notes/${id}/p0001.json`, right = gh.files().get(path)!;
  // 前の版が残した状態にする: GitHub のページは線が 50 左にあった頃のまま。送信の記録には、今の版の印(v)が無い
  const stale = right.replace(/"pts":\[([\d.]+)/, (_, x) => `"pts":[${Number(x) - 50}`);
  expect(stale).not.toBe(right);
  await gh.pushFromElsewhere(path, stale);
  await page.evaluate(async () => {
    const { store } = (window as any).tsugigami, saved = await store.getMeta('github:state');
    await store.setMeta('github:state', { repo: saved.repo, notes: saved.notes });
    await store.flush();
  });
  await page.reload(); // 何も書かず、何も押さない
  await page.waitForFunction(() => (window as any).tsugigami?.doc);
  await expect.poll(() => gh.files().get(path), { timeout: 15000 }).toBe(right);
});

test('同じノートを開いた別のタブで書いた線も、バックアップに入る', async ({ context, page }) => {
  const gh = new FakeGitHub();
  await routeGitHub(context, gh);
  await open(page);
  await configure(page, gh);
  await penLine(page, 200);
  await run(page);
  const other = await context.newPage();
  await open(other);
  await penLine(other, 260);
  await other.evaluate(() => (window as any).tsugigami.store.flush());
  await run(page);
  await run(other);
  expect(inRepo(gh, await noteId(page))).toHaveLength(2);
});

test('保存のやり直しを待っている間に、ノート一覧から同じノートを開き直しても、書いた線が見えている', async ({ page }) => {
  await open(page);
  await penLine(page, 200);
  await page.evaluate(async () => {
    const { store } = (window as any).tsugigami;
    await store.flush();
    // 書き込みだけが失敗し続ける状態(読み出しはできる)
    const deny = () => {
      const db = store.db, orig = db.transaction.bind(db);
      db.transaction = (n: any, m: any, o: any) => { if (m === 'readwrite') throw new DOMException('denied', 'UnknownError'); return orig(n, m, o); };
    };
    const reopen = store.reopen.bind(store);
    store.reopen = async () => { await reopen(); deny(); };
    (window as any).allow = () => { store.reopen = reopen; };
    deny();
  });
  await penLine(page, 260);
  await expect(page.locator('#saveWarn')).toBeVisible();
  await page.click('#menuBtn');
  await page.click('#noteList .open');
  await expect(page.locator('#drawer')).toBeHidden();
  expect(await page.evaluate(() => (window as any).tsugigami.doc.strokes.size)).toBe(2);
  await page.evaluate(() => (window as any).allow());
  await page.evaluate(() => (window as any).tsugigami.store.flush());
  await page.reload();
  await page.waitForFunction(() => (window as any).tsugigami?.doc);
  expect(await page.evaluate(() => (window as any).tsugigami.doc.strokes.size)).toBe(2);
});
