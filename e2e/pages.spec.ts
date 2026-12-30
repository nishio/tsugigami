// ページ番号と作成日時: 縮小して見ている間の札、紙の左のメニュー、ページを指定して移動。
// nishio「どれが11ページかわからない、縮小表示をした時にページ番号(と作成日時)が出るべきと思う、
// またページ番号指定/作成日時指定でジャンプできるべき」(raw/2026-12-30_ページ番号と作成日時_無人でテスト.md)
import { type Page, expect, test } from '@playwright/test';

const PITCH = 1123 + 16; // ページの上端から次のページの上端まで(model.ts の PAGE_H + PAGE_GAP)

/** 開いているノートの 1〜n ページ目に、短い線を 1 本ずつ足す(Doc を通すので、本物と同じに作成日時が付く) */
const inkPages = (page: Page, n: number) => page.evaluate(({ n, PITCH }) => {
  const { doc } = (window as any).tsugigami;
  for (let i = 0; i < n; i++) {
    const y = i * PITCH + 100, pts = Float32Array.from([100, y, 0.5, 300, y + 5, 0.5]);
    doc.exec({ t: 'add', s: [{ id: crypto.randomUUID(), noteId: doc.note.id, kind: 'pen', color: '#000000', width: 2.2, pts, b: [98, y - 2, 302, y + 7], z: doc.nextZ() }] });
  }
}, { n, PITCH });

/** k ページ目(1 始まり)の作成日時を 2026-11-k 09:30 にする。approx は「頃」を付けるページ(1 始まり) */
const datePages = (page: Page, n: number, approx: number[] = []) => page.evaluate(async ({ n, approx }) => {
  const { doc, store, r } = (window as any).tsugigami;
  for (let i = 0; i < n; i++) {
    doc.note.pages[i].created = new Date(2026, 10, i + 1, 9, 30).getTime();
    if (approx.includes(i + 1)) doc.note.pages[i].approx = true;
  }
  await store.putNote(doc.note);
  r.request();
}, { n, approx });

/** 2 本指を近づけて縮小する(fit が外れる) */
const pinchOut = (page: Page) => page.evaluate(() => {
  const st = document.querySelector('#stage')!, b = st.getBoundingClientRect();
  const ev = (n: string, id: number, x: number, buttons: number) =>
    st.dispatchEvent(new PointerEvent(n, { bubbles: true, pointerId: 70 + id, pointerType: 'touch', clientX: b.left + x, clientY: b.top + 500, buttons }));
  ev('pointerdown', 0, 150, 1); ev('pointerdown', 1, 700, 1);
  for (let k = 1; k <= 20; k++) { ev('pointermove', 0, 150 + k * 9, 1); ev('pointermove', 1, 700 - k * 9, 1); }
  ev('pointerup', 0, 330, 0); ev('pointerup', 1, 520, 0);
});

const labels = (page: Page) => page.locator('.page-label:visible');
/** 画面の上端に来ているノートの y */
const topY = (page: Page) => page.evaluate(() => (window as any).tsugigami.r.toWorld(0, 0)[1] as number);
const openJump = async (page: Page, pageNo = 1) => {
  await page.locator(`.page-handle[data-page="${pageNo - 1}"]`).click();
  await page.locator('#pageMenu [data-act="jump"]').click();
  await expect(page.locator('#jump')).toBeVisible();
};

test.beforeEach(async ({ page }) => {
  await page.goto('./');
  await page.waitForFunction(() => (window as any).tsugigami?.doc);
});

test('fit の間は札を出さない。ピンチで縮小すると、見えている各ページにページ番号と作成日時が出る', async ({ page }, info) => {
  await inkPages(page, 12);
  await datePages(page, 12, [3]);
  await expect(labels(page)).toHaveCount(0);
  await pinchOut(page);
  await page.waitForTimeout(300);
  const v = await page.evaluate(() => { const { r } = (window as any).tsugigami; return { fit: r.fit, s: r.view.s, fitS: r.fitScale() }; });
  expect(v.fit).toBe(false);
  expect(v.s).toBeLessThan(v.fitS * 0.5);
  // 見えているページの数だけ札があり、どの札もそのページの縦の範囲の中にある
  const got = await page.evaluate(PITCH => {
    const { r } = (window as any).tsugigami, top = document.querySelector('#stage')!.getBoundingClientRect().top;
    return [...document.querySelectorAll<HTMLElement>('.page-label')].filter(e => !e.hidden).map(e => {
      const i = Number(e.dataset.page), b = e.getBoundingClientRect();
      const y0 = r.toScreen(0, i * PITCH)[1] + top, y1 = r.toScreen(0, i * PITCH + 1123)[1] + top, x1 = r.toScreen(794, 0)[0];
      return { i, text: e.innerText.replace(/\s+/g, ' ').trim(), inPage: b.top >= y0 - 1 && b.bottom <= y1 + 1, onDesk: b.left >= x1 };
    });
  }, PITCH);
  expect(got.length).toBeGreaterThanOrEqual(3);
  expect(got.map(g => g.i)).toEqual(got.map((_, k) => k)); // 1 ページ目から順に
  expect(got.every(g => g.inPage)).toBe(true);
  expect(got.every(g => g.onDesk)).toBe(true); // 紙の右に机が見えているので、線に重ねない
  expect(got[0].text).toBe('1 ページ 2026-11-01 09:30');
  expect(got[1].text).toBe('2 ページ 2026-11-02 09:30');
  expect(got[2].text).toBe('3 ページ 2026-11-03 09:30 頃'); // 履歴から埋めた、おおよその日時
  await page.screenshot({ path: `test-results/pages-zoomed-out-${info.project.name}.png` });
  // fit に戻すと消える
  await page.locator('.page-handle[data-page="0"]').click();
  await page.locator('#pageMenu [data-act="fit"]').click();
  await expect(labels(page)).toHaveCount(0);
});

test('少しだけ縮小したとき(紙の右に机がほとんど無い)は、札を紙の右上の角に重ねる', async ({ page }) => {
  await inkPages(page, 3);
  await page.evaluate(() => { const { r } = (window as any).tsugigami; r.fit = false; r.view.s = r.fitScale() * 0.8; r.clampView(); r.settle(); });
  await expect(labels(page).first()).toBeVisible();
  const box = (await labels(page).first().boundingBox())!;
  const x1 = await page.evaluate(() => (window as any).tsugigami.r.toScreen(794, 0)[0] as number);
  expect(box.x + box.width).toBeLessThanOrEqual(x1);
  expect(box.x).toBeGreaterThan(x1 - 200);
});

test('札は触っても反応しない(札の下にペンで書ける)', async ({ page }) => {
  await inkPages(page, 1);
  await page.evaluate(() => { const { r } = (window as any).tsugigami; r.fit = false; r.view.s = r.fitScale() * 0.8; r.clampView(); r.settle(); });
  const box = (await labels(page).first().boundingBox())!;
  const hit = await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.className, [box.x + box.width / 2, box.y + box.height / 2]);
  expect(hit).not.toContain('page-label');
});

test('紙の左のメニューに、そのページの番号と作成日時が出る', async ({ page }) => {
  await inkPages(page, 3);
  await datePages(page, 3);
  await page.locator('.page-handle[data-page="0"]').click();
  await expect(page.locator('#pageInfo')).toHaveText('1 / 4 ページ · 2026-11-01 09:30');
});

test('ページ番号を指定して移動すると、そのページの上端が画面の上端に来て、札が数秒出る', async ({ page }, info) => {
  await inkPages(page, 12);
  await datePages(page, 12);
  await openJump(page);
  await expect(page.locator('#jumpNoRange')).toHaveText('(1〜13)');
  await page.screenshot({ path: `test-results/pages-jump-dialog-${info.project.name}.png` });
  await page.fill('#jumpNo', '11');
  await page.click('#jumpNoGo');
  await expect(page.locator('#jump')).toBeHidden();
  const y = await topY(page);
  expect(y).toBeGreaterThan(10 * PITCH - 20);
  expect(y).toBeLessThanOrEqual(10 * PITCH);
  expect(await page.evaluate(() => (window as any).tsugigami.r.fit)).toBe(true); // 倍率は変えない
  await expect(page.locator('#toast')).toHaveText('11 / 13 ページ · 2026-11-11 09:30');
  await expect(page.locator('.page-label[data-page="10"]')).toBeVisible();
  await expect(page.locator('.page-label[data-page="10"]')).toContainText('11 ページ');
  await page.screenshot({ path: `test-results/pages-jumped-${info.project.name}.png` });
  await expect(labels(page)).toHaveCount(0, { timeout: 6000 }); // fit の間は、数秒で消える
});

test('ページ番号の欄で Enter を押しても移動する。範囲の外の番号では移動しない', async ({ page }) => {
  await inkPages(page, 5);
  await openJump(page);
  await page.fill('#jumpNo', '7');
  await page.press('#jumpNo', 'Enter');
  await expect(page.locator('#toast')).toHaveText('1 から 6 の番号を入れてください');
  await expect(page.locator('#jump')).toBeVisible();
  expect(await topY(page)).toBeLessThan(100);
  await page.fill('#jumpNo', '4');
  await page.press('#jumpNo', 'Enter');
  await expect(page.locator('#jump')).toBeHidden();
  expect(Math.abs((await topY(page)) - 3 * PITCH)).toBeLessThan(20);
});

test('作成日時を指定して移動すると、その日時に書いていたページへ行く', async ({ page }) => {
  await inkPages(page, 12);
  await datePages(page, 12);
  await openJump(page, 1);
  await expect(page.locator('#jumpDate')).toHaveValue('2026-11-01T09:30'); // 開いたページの作成日時が入っている
  await expect(page.locator('#jumpDateInfo')).toContainText('作成日時の記録があるのは 12 ページ(2026-11-01 09:30 〜 2026-11-12 09:30)');
  await page.fill('#jumpDate', '2026-11-05T12:00'); // 5 ページ目を 11-05 09:30 に書き始め、6 ページ目は 11-06 から
  await page.click('#jumpDateGo');
  await expect(page.locator('#toast')).toHaveText('5 / 13 ページ · 2026-11-05 09:30');
  expect(Math.abs((await topY(page)) - 4 * PITCH)).toBeLessThan(20);
  // どの記録よりも前の日時なら、記録のあるいちばん古いページ
  await openJump(page, 5);
  await page.fill('#jumpDate', '2026-01-01T00:00');
  await page.click('#jumpDateGo');
  await expect(page.locator('#toast')).toHaveText('1 / 13 ページ · 2026-11-01 09:30');
  expect(await topY(page)).toBeLessThan(100);
});

test('作成日時の記録が無いノート(欄を足す前に書いたもの)では、札は番号だけ。日時では移動できないと知らせる', async ({ page }) => {
  // 前の版が保存した形: ページに作成日時が無く、線はある
  await page.evaluate(async PITCH => {
    const T = (window as any).tsugigami, id = crypto.randomUUID();
    await T.store.putNote({ id, title: '前の版のノート', created: 1, updated: 2, paper: 'grid', pages: [{ w: 1 }, { w: 1 }, { w: 1 }, { w: 1 }] });
    await T.store.saveStrokes([0, 1, 2].map((i, z) => {
      const y = i * PITCH + 100, pts = Float32Array.from([100, y, 0.5, 300, y + 5, 0.5]);
      return { id: crypto.randomUUID(), noteId: id, kind: 'pen', color: '#000000', width: 2.2, pts, b: [98, y - 2, 302, y + 7], z };
    }), []);
    await T.openNote(id);
  }, PITCH);
  // 書き足しても、今日の日時は付かない
  await page.evaluate(() => {
    const st = document.querySelector('#stage')!, r = st.getBoundingClientRect();
    const ev = (n: string, x: number, b: number) =>
      st.dispatchEvent(new PointerEvent(n, { bubbles: true, pointerId: 5, pointerType: 'pen', clientX: r.left + x, clientY: r.top + 400, buttons: b, pressure: b ? 0.5 : 0 }));
    ev('pointerdown', 100, 1);
    for (let x = 120; x <= 300; x += 20) ev('pointermove', x, 1);
    ev('pointerup', 300, 0);
  });
  expect(await page.evaluate(() => (window as any).tsugigami.doc.note.pages)).toEqual([{ w: 1 }, { w: 1 }, { w: 1 }, { w: 1 }]);
  await page.locator('.page-handle[data-page="0"]').click();
  await expect(page.locator('#pageInfo')).toHaveText('1 / 4 ページ');
  await page.locator('#pageMenu [data-act="jump"]').click();
  await expect(page.locator('#jumpDateInfo')).toHaveText('このノートには、作成日時の記録があるページがまだありません');
  await page.fill('#jumpDate', '2026-11-05T12:00');
  await page.click('#jumpDateGo');
  await expect(page.locator('#toast')).toHaveText('このノートには、作成日時の記録があるページがまだありません');
  await page.click('#jumpClose');
  await page.waitForTimeout(600); // ペンの直後の指は手のひらとして無視されるので、間を空ける
  await pinchOut(page);
  await expect(labels(page).first()).toBeVisible();
  expect((await labels(page).first().innerText()).trim()).toBe('1 ページ');
});

test('ペンで書くと、そのページに作成日時が付き、再読み込みしても残る', async ({ page }) => {
  const t0 = Date.now();
  await page.evaluate(() => {
    const st = document.querySelector('#stage')!, r = st.getBoundingClientRect();
    const ev = (n: string, x: number, b: number) =>
      st.dispatchEvent(new PointerEvent(n, { bubbles: true, pointerId: 5, pointerType: 'pen', clientX: r.left + x, clientY: r.top + 300, buttons: b, pressure: b ? 0.5 : 0 }));
    ev('pointerdown', 100, 1);
    for (let x = 120; x <= 300; x += 20) ev('pointermove', x, 1);
    ev('pointerup', 300, 0);
  });
  const pages = () => page.evaluate(() => (window as any).tsugigami.doc.note.pages as { w: number; created?: number }[]);
  const first = (await pages())[0].created!;
  expect(first).toBeGreaterThanOrEqual(t0 - 1000);
  expect(first).toBeLessThanOrEqual(Date.now() + 1000);
  expect((await pages())[1].created).toBeUndefined(); // 白紙の 2 ページ目には付かない
  await page.evaluate(() => (window as any).tsugigami.store.flush());
  await page.reload();
  await page.waitForFunction(() => (window as any).tsugigami?.doc);
  expect((await pages())[0].created).toBe(first);
});

test('ダイアログは、外に触れるか「閉じる」で閉じる', async ({ page }) => {
  await openJump(page);
  await page.click('#jumpClose');
  await expect(page.locator('#jump')).toBeHidden();
  await openJump(page);
  await page.evaluate(() => document.querySelector('#stage')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: 400, clientY: 900, buttons: 1 })));
  await expect(page.locator('#jump')).toBeHidden();
});
