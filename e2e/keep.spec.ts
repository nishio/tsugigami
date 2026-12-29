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
