// 「書いたものが消えない」ことの検査。verification/quint-save-backup のモデルで見つけた手順を、実物の Store・Doc・AutoBackup で再現する。
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoBackup } from '../src/autobackup';
import { Doc, type DocSink } from '../src/doc';
import { bboxOf, transformStroke, translate } from '../src/geom';
import { notePath, pagePath } from '../src/github';
import { type Note, type Stroke, newId, newNote, noteBounds, pageTop } from '../src/model';
import { Store } from '../src/store';
import { FakeGitHub } from './fakeGitHub';

(globalThis as { window?: unknown }).window ??= globalThis;

const line = (doc: Doc, y = 100): Stroke => {
  const pts = Float32Array.from([10, y, 0.5, 60, y + 5, 0.7]);
  return { id: newId(), noteId: doc.note.id, kind: 'pen', color: '#000000', width: 2, pts, b: bboxOf(pts, 3, 1), z: doc.nextZ() };
};
const ids = (l: { id: string }[]) => l.map(s => s.id).sort();

/** アプリ 1 つ分(main.ts と同じつなぎ方)。name が同じなら、同じ保存領域を使う別のタブ */
async function app(name: string, gh?: FakeGitHub) {
  const store = await Store.open(name);
  let doc: Doc | null = null;
  const auto = new AutoBackup(store, () => false, gh ? (u, i) => gh.fetch(u, i) : undefined);
  store.live = id => (doc?.note.id === id ? { note: doc.note, strokes: doc.strokes.values() } : null);
  store.onChange = () => auto.changed();
  if (gh) auto.cfg = { repo: gh.repo, token: gh.token };
  const sink: DocSink = { save: (note, put, del) => { void store.save(note, put, del); }, invalidate: () => {} };
  return {
    store, auto,
    get doc() { return doc!; },
    async open(id: string) { const got = (await store.openNote(id))!; doc = new Doc(got.note, got.strokes, sink); return doc; },
    write(y?: number) { const s = line(doc!, y); doc!.exec({ t: 'add', s: [s] }); return s; },
    /** アプリが落ちた: 列に残っている書き込みは、もう保存領域に届かない */
    kill() {
      auto.cfg = null;
      const s = store as unknown as { db: IDBDatabase; reopen: () => Promise<void> };
      s.reopen = () => new Promise(() => {});
      s.db.close();
    },
  };
}

const head = (gh: FakeGitHub, id: string) => {
  const files = gh.files();
  const strokes = [...files].filter(([p]) => p.startsWith(`notes/${id}/p`)).flatMap(([, t]) => JSON.parse(t).strokes as Stroke[]);
  return { note: JSON.parse(files.get(notePath(id))!).note as Note, strokes };
};
const tick = (ms = 3) => new Promise(ok => setTimeout(ok, ms));

afterEach(() => { vi.useRealTimers(); });

describe('GitHub の写しが、手元と同じになる', () => {
  it('線を動かした・色を変えた後のバックアップに、変えた後の内容が入る', async () => {
    const gh = new FakeGitHub(), a = await app('k1', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    const s = a.write();
    await a.auto.run();
    await tick();
    const moved = transformStroke(s, translate(200, 0));
    a.doc.exec({ t: 'swap', before: [s], after: [moved] });
    await a.auto.run();
    expect(head(gh, n.id).strokes[0].pts[0]).toBe(210);
    await tick();
    a.doc.exec({ t: 'swap', before: [moved], after: [{ ...moved, color: '#da4733' }] });
    await a.auto.run();
    expect(head(gh, n.id).strokes[0].color).toBe('#da4733');
  });

  it('線だけ保存されてノートの更新が保存される前に落ちても、次の起動でその線を送る', async () => {
    const gh = new FakeGitHub(), a = await app('k2', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100);
    await a.auto.run(); await a.store.flush();
    await tick();
    // 線の書き込みが終わった直後に落ちる
    const db = (a.store as unknown as { db: IDBDatabase }).db, orig = db.transaction.bind(db);
    db.transaction = ((names: string | string[], ...rest: []) => {
      const tx = orig(names, ...rest);
      if ([names].flat().includes('strokes')) tx.addEventListener('complete', () => a.kill());
      return tx;
    }) as typeof db.transaction;
    const s = a.write(200);
    await tick(30);
    const b = await app('k2', gh);
    await b.open(n.id);
    expect(ids([...b.doc.strokes.values()])).toContain(s.id); // iPad には残っている
    await b.auto.run();
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
  });

  it('別のタブで書いた線も、バックアップに入る', async () => {
    const gh = new FakeGitHub(), a = await app('k3', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.store.flush();
    const b = await app('k3', gh); await b.open(n.id);
    await tick();
    const s = b.write(200); await b.store.flush();
    await a.auto.run(); await a.store.flush();
    await b.auto.run();
    expect(ids(head(gh, n.id).strokes)).toEqual(ids(await a.store.strokesOf(n.id)));
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
    // 別のタブが書いた後に、自分も書いてから送っても同じ
    await tick();
    const t = b.write(300); await b.store.flush();
    await tick();
    a.write(400); await a.store.flush();
    await a.auto.run();
    expect(ids(head(gh, n.id).strokes)).toEqual(ids(await a.store.strokesOf(n.id)));
    expect(ids(head(gh, n.id).strokes)).toContain(t.id);
  });

  it('別のタブが書いていなければ、送るたびに線を保存領域から読み直さない', async () => {
    const gh = new FakeGitHub(), a = await app('k3b', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.auto.run(); await a.store.flush();
    await tick();
    const s = a.write(200);
    const spy = vi.spyOn(IDBIndex.prototype, 'getAll');
    await a.auto.run();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
  });

  it('送る準備の途中で書き足しても、note.json とページは同じ時点の内容になる', async () => {
    const gh = new FakeGitHub(), a = await app('k4', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100);
    await a.store.flush();
    await tick();
    const list = a.store.listNotes.bind(a.store);
    let once = true;
    a.store.listNotes = async () => { const r = await list(); if (once) { once = false; a.write(200); } return r; };
    const updates: number[] = [a.doc.note.updated];
    await a.auto.run();
    updates.push(a.doc.note.updated);
    const h = head(gh, n.id);
    expect(h.strokes.length).toBe(h.note.updated === updates[1] ? 2 : 1);
  });

  it('前の版が古い内容を送っていたノートは、更新後の最初の 1 回で送り直す', async () => {
    const gh = new FakeGitHub(), a = await app('k15', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.auto.run(); await a.store.flush();
    // 前の版が残した状態: note.json は合っているのに、ページは動かす前のまま
    const right = gh.files().get(pagePath(n.id, 0))!;
    await gh.pushFromElsewhere(pagePath(n.id, 0), right.replace('60', '61'));
    const saved = (await a.store.getMeta<{ repo: string; notes: object }>('github:state'))!;
    await a.store.setMeta('github:state', { repo: saved.repo, notes: saved.notes });
    const b = await app('k15', gh);
    await b.auto.run(); await b.store.flush();
    expect(gh.files().get(pagePath(n.id, 0))).toBe(right);
    const commits = gh.commits.size;
    await b.auto.run();
    expect(gh.commits.size).toBe(commits); // 2 回目からは比べ直さない
  });

  it('その送り直しを、前の版で古い内容を読み込んでいた別の端末が、後から元に戻さない', async () => {
    for (const first of ['right', 'stale']) {
      const gh = new FakeGitHub(), a = await app('k16a' + first, gh), n = newNote(1);
      await a.store.putNote(n); await a.open(n.id);
      a.write(100); await a.auto.run(); await a.store.flush();
      const right = gh.files().get(pagePath(n.id, 0))!;
      await gh.pushFromElsewhere(pagePath(n.id, 0), right.replace('60', '61'));
      const mac = await app('k16b' + first, gh);
      await mac.auto.restore();
      // どちらも前の版が残した状態にする
      for (const x of [a, mac]) {
        const s = (await x.store.getMeta<{ repo: string; notes: object }>('github:state'))!;
        await x.store.setMeta('github:state', { repo: s.repo, notes: s.notes });
      }
      for (const x of first === 'right' ? [a, mac, a] : [mac, a, mac]) { await x.auto.run(); await x.store.flush(); }
      expect(gh.files().get(pagePath(n.id, 0))).toBe(right);
      // 古い内容を読み込んでいた端末も、読み込み直せば正しい内容になる
      expect(await mac.auto.restore()).toBe(1);
    }
  });

  it('何も書いていない端末が起動しただけで、repo の新しい内容を古い内容に戻さない', async () => {
    const gh = new FakeGitHub(), pad = await app('k5-pad', gh), n = newNote(1);
    await pad.store.putNote(n); await pad.open(n.id);
    pad.write(100);
    await pad.auto.run();
    const mac = await app('k5-mac', gh);
    expect(await mac.auto.restore()).toBe(1);
    await mac.auto.run(); await mac.store.flush();
    await tick();
    const s = pad.write(200);
    await pad.auto.run();
    // 後日、mac で開いただけ
    const mac2 = await app('k5-mac', gh);
    await mac2.auto.run();
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
    expect(await mac2.auto.restore()).toBe(1);
    expect(ids(await mac2.store.strokesOf(n.id))).toContain(s.id);
  });

  it('読み込んだ直後に閉じた端末でも、起動しただけで古い内容に戻さない', async () => {
    const gh = new FakeGitHub(), pad = await app('k6-pad', gh), n = newNote(1);
    await pad.store.putNote(n); await pad.open(n.id);
    pad.write(100);
    await pad.auto.run();
    const mac = await app('k6-mac', gh);
    await mac.auto.restore(); await mac.store.flush();
    mac.kill();
    await tick();
    const s = pad.write(200);
    await pad.auto.run();
    await (await app('k6-mac', gh)).auto.run();
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
  });
});

describe('保存待ちの線が、画面から消えない', () => {
  it('保存のやり直しを待っている間にノートを開き直しても、書いた線がある・消した線が戻らない', async () => {
    const a = await app('k7'), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    const s1 = a.write(100); await a.store.flush();
    (a.store as unknown as { db: IDBDatabase }).db.close(); // Safari で裏に回った後の接続切れ
    const s2 = a.write(200);
    a.doc.exec({ t: 'del', s: [s1] });
    await tick(10); // 1 回目の失敗の後、やり直しを待っている
    await a.open(n.id);
    expect(ids([...a.doc.strokes.values()])).toEqual([s2.id]);
    await a.store.flush();
    expect(ids(await a.store.strokesOf(n.id))).toEqual([s2.id]);
  });

  it('線があるのにページの数が足りないノートを開いても、線のあるページまで見える', async () => {
    const a = await app('k8'), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(pageTop(4) + 100); await a.store.flush();
    await a.store.putNote({ ...a.doc.note, pages: [{ w: 1 }, { w: 1 }] }); // 別のタブが古いページ数で上書きした
    await a.open(n.id);
    expect(noteBounds(a.doc.note)[3]).toBeGreaterThan(pageTop(4) + 105);
  });
});

describe('読み込みで、手元の線が消えない', () => {
  it('読み込みの途中に書いた線を、古い内容で消さない', async () => {
    const a = await app('k9'), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.store.flush();
    const data = JSON.parse(JSON.stringify(await a.store.exportAll()));
    data.notes[0].updated += 1; // 手元より少しだけ新しい
    await tick(5);
    (a.store as unknown as { db: IDBDatabase }).db.close();
    const s = a.write(200); // さらに新しい線。まだ保存待ち
    await tick(10);
    await a.store.importAll(data);
    expect(ids(await a.store.strokesOf(n.id))).toContain(s.id);
  });

  it('まだ送っていない線があるノートを、別の端末の新しい内容で置き換えるときは、手元の線を別のノートに残す', async () => {
    const gh = new FakeGitHub(), pad = await app('k10-pad', gh), mac = await app('k10-mac', gh), n = newNote(1);
    await pad.store.putNote(n); await pad.open(n.id);
    pad.write(100);
    await pad.auto.run();
    await mac.auto.restore(); await mac.auto.run();
    await tick();
    const s = pad.write(200); await pad.store.flush(); // iPad はオフラインで書いた
    await tick();
    await mac.open(n.id); const m = mac.write(300); await mac.auto.run();
    await pad.auto.restore();
    expect(ids(await pad.store.strokesOf(n.id))).toContain(m.id);
    const all = await pad.store.allStrokes();
    expect(all.some(x => Math.abs(x.pts[1] - s.pts[1]) < 0.01)).toBe(true);
  });

  it('送り終わっているノートなら、読み込みで控えのノートを増やさない', async () => {
    const gh = new FakeGitHub(), pad = await app('k11-pad', gh), mac = await app('k11-mac', gh), n = newNote(1);
    await pad.store.putNote(n); await pad.open(n.id);
    const s = pad.write(100);
    await pad.auto.run();
    await mac.auto.restore(); await mac.auto.run(); await mac.store.flush();
    await tick();
    pad.doc.exec({ t: 'del', s: [s] });
    await pad.auto.run();
    expect(await mac.auto.restore()).toBe(1);
    expect(await mac.store.listNotes()).toHaveLength(1);
    expect(await mac.store.strokesOf(n.id)).toEqual([]);
  });

  it('時計が進んだ端末のノートに書き足しても、更新の時刻は戻らない', async () => {
    const a = await app('k12'), n = { ...newNote(1), updated: Date.now() + 3_600_000 };
    await a.store.putNote(n); await a.open(n.id);
    a.write(100);
    expect(a.doc.note.updated).toBeGreaterThan(n.updated);
  });
});

describe('自動バックアップの間隔と、手元の保存の失敗', () => {
  it('オフラインが 3 分を超えても、1 分に何度も送り直さない', async () => {
    const gh = new FakeGitHub(), a = await app('k13', gh), n = newNote(1);
    let calls = 0;
    gh.fetch = async () => { calls++; throw new TypeError('offline'); };
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.store.flush();
    (a.auto as unknown as { firstDirty: number }).firstDirty = Date.now() - 200_000; // 3 分以上前から送れていない
    await a.auto.run();
    await tick(300);
    a.auto.cfg = null;
    expect(calls).toBeLessThanOrEqual(2);
  });

  it('手元の保存がずっと失敗していても(容量不足など)、GitHub へは送る', async () => {
    const gh = new FakeGitHub(), a = await app('k14', gh), n = newNote(1);
    await a.store.putNote(n); await a.open(n.id);
    a.write(100); await a.auto.run(); await a.store.flush();
    await tick();
    const st = a.store as unknown as { db: IDBDatabase; reopen: () => Promise<void> };
    const full = (db: IDBDatabase) => {
      const orig = db.transaction.bind(db);
      db.transaction = ((x: string, mode?: IDBTransactionMode, o?: IDBTransactionOptions) => {
        if (mode === 'readwrite') throw new DOMException('full', 'QuotaExceededError');
        return orig(x, mode, o);
      }) as typeof db.transaction;
    };
    full(st.db);
    const reopen = st.reopen.bind(a.store);
    st.reopen = async () => { await reopen(); full(st.db); };
    const s = a.write(200);
    const real = setTimeout;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let ended = false;
    const run = a.auto.run().then(() => { ended = true; });
    // 偽の時計を進めるたびに、本物の時間も待つ。送信の途中には本物の時間がかかる処理(保存領域の読み出し、sha の計算)があり、
    // 回数だけで打ち切ると、ほかのテストと並んで走って遅いときに、送信が終わる前に回数を使い切る(GitHub Actions で落ちた)
    const until = Date.now() + 3_000;
    while (!ended && Date.now() < until) { await vi.advanceTimersByTimeAsync(200); await new Promise(ok => real(ok, 1)); }
    vi.useRealTimers();
    expect(ended).toBe(true);
    await run;
    expect(ids(head(gh, n.id).strokes)).toContain(s.id);
    a.kill();
  });
});
