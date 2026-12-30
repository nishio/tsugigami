// ページの作成日時(Page.created): 付け方、古い形のノートの扱い、GitHub の履歴からの埋め戻し、日時からページを引く。
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutoBackup } from '../src/autobackup';
import { Doc, type DocSink } from '../src/doc';
import { bboxOf } from '../src/geom';
import { noteFile, notePath, pagePath } from '../src/github';
import { type Note, type Stroke, newId, newNote, pageIndexByDate, pageTop } from '../src/model';
import { Store } from '../src/store';
import { FakeGitHub } from './fakeGitHub';

(globalThis as { window?: unknown }).window ??= globalThis;

const sink: DocSink = { save: () => {}, invalidate: () => {} };
/** i ページ目(0 始まり)に上端がある短い線 */
const lineOn = (noteId: string, i: number, z = 1): Stroke => {
  const y = pageTop(i) + 100, pts = Float32Array.from([10, y, 0.5, 60, y + 5, 0.5]);
  return { id: newId(), noteId, kind: 'pen', color: '#000000', width: 2, pts, b: bboxOf(pts, 3, 1), z };
};
const at = (t: number) => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(t); };
const T0 = new Date(2026, 10, 3, 9, 0).getTime(), HOUR = 3_600_000;

afterEach(() => { vi.useRealTimers(); });

describe('ページの作成日時を付ける', () => {
  it('白紙のページに最初の線が載った時刻が付く。同じページに書き足しても変わらない', () => {
    at(T0);
    const doc = new Doc(newNote(T0), [], sink);
    expect(doc.note.pages.map(p => p.created)).toEqual([undefined, undefined]);
    at(T0 + HOUR);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 0)] });
    expect(doc.note.pages[0]).toEqual({ w: 1, created: T0 + HOUR });
    at(T0 + 2 * HOUR);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 0)] });
    expect(doc.note.pages[0].created).toBe(T0 + HOUR);
  });

  it('自動で足された白紙のページには付かず、そこに書いた時刻が付く', () => {
    at(T0);
    const doc = new Doc(newNote(T0), [], sink);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 1)] }); // 最後のページに書くと、下に 1 枚足される
    expect(doc.note.pages).toEqual([{ w: 1 }, { w: 1, created: T0 }, { w: 1 }]);
    at(T0 + HOUR);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 2)] });
    expect(doc.note.pages[2].created).toBe(T0 + HOUR);
  });

  it('作成日時の欄が無い頃に書いたページ(線があるのに日時が無い)に書き足しても、今日の日時を付けない', () => {
    const note = newNote(T0);
    const doc = new Doc(note, [lineOn(note.id, 0)], sink);
    at(T0 + HOUR);
    doc.exec({ t: 'add', s: [lineOn(note.id, 0)] });
    expect(doc.note.pages[0]).toEqual({ w: 1 });
  });

  it('線を動かして白紙のページに載せたときも付く。元のページの日時は変わらない', () => {
    at(T0);
    const doc = new Doc(newNote(T0), [], sink), a = lineOn(doc.note.id, 0);
    doc.exec({ t: 'add', s: [a] });
    at(T0 + HOUR);
    doc.exec({ t: 'swap', before: [a], after: [{ ...lineOn(doc.note.id, 1), id: a.id }] });
    expect(doc.note.pages.slice(0, 2)).toEqual([{ w: 1, created: T0 }, { w: 1, created: T0 + HOUR }]);
  });

  it('右に紙を継ぐ・取り消す・やり直すをしても、作成日時は残る(継いだ後に付いた日時も)', () => {
    at(T0);
    const doc = new Doc(newNote(T0), [], sink);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 0)] });
    const before = doc.note.pages.map(p => ({ ...p })), after = before.map((p, i) => (i === 0 ? { ...p, w: 2 } : { ...p }));
    doc.exec({ t: 'pages', before, after });
    at(T0 + HOUR);
    doc.exec({ t: 'add', s: [lineOn(doc.note.id, 1)] }); // 継いだ後に、2 ページ目に日時が付く
    doc.undo(); doc.undo(); // 線を取り消し、継いだ紙も取り消す
    expect(doc.note.pages.slice(0, 2)).toEqual([{ w: 1, created: T0 }, { w: 1, created: T0 + HOUR }]);
    doc.redo();
    expect(doc.note.pages.slice(0, 2)).toEqual([{ w: 2, created: T0 }, { w: 1, created: T0 + HOUR }]);
  });
});

describe('古い形のノート(ページに作成日時の欄が無い)', () => {
  it('開いただけでは note.json の中身が変わらない(GitHub へ送り直さない)', async () => {
    const store = await Store.open('pg1'), note: Note = { ...newNote(T0), pages: [{ w: 1 }, { w: 2 }, { w: 1 }] };
    const before = noteFile(note);
    await store.putNote(note);
    await store.saveStrokes([lineOn(note.id, 0), lineOn(note.id, 1)], []);
    const got = (await store.openNote(note.id))!;
    const doc = new Doc(got.note, got.strokes, sink);
    expect(noteFile(doc.note)).toBe(before);
  });

  it('作成日時を付けたノートは、保存して開き直しても日時が残る', async () => {
    at(T0);
    const store = await Store.open('pg2'), note = newNote(T0);
    await store.putNote(note);
    const doc = new Doc((await store.openNote(note.id))!.note, [], { save: (n, put, del) => { void store.save(n, put, del); }, invalidate: () => {} });
    doc.exec({ t: 'add', s: [lineOn(note.id, 0)] });
    await store.flush();
    expect((await store.getNote(note.id))!.pages[0]).toEqual({ w: 1, created: T0 });
  });

  it('履歴から埋めるときは、日時の無いページにだけ入れ、おおよその印を付け、更新時刻を進める', async () => {
    const store = await Store.open('pg3'), note: Note = { ...newNote(T0), pages: [{ w: 1 }, { w: 1, created: T0 }, { w: 1 }] };
    await store.putNote(note);
    const n = await store.datePages(note.id, new Map([[0, T0 - HOUR], [1, T0 - HOUR], [7, T0]]));
    const got = (await store.getNote(note.id))!;
    expect(n).toBe(1);
    expect(got.pages).toEqual([{ w: 1, created: T0 - HOUR, approx: true }, { w: 1, created: T0 }, { w: 1 }]);
    expect(got.updated).toBeGreaterThan(note.updated);
  });
});

describe('GitHub の履歴からページの作成日時を埋める', () => {
  /** main.ts と同じつなぎ方のアプリ 1 つ分 */
  async function app(name: string, gh: FakeGitHub) {
    const store = await Store.open(name);
    const auto = new AutoBackup(store, () => false, (u, i) => gh.fetch(u, i));
    store.onChange = () => auto.changed();
    auto.cfg = { repo: gh.repo, token: gh.token };
    return { store, auto };
  }
  const calls = (gh: FakeGitHub) => gh.calls.filter(c => c.startsWith('GET /commits?')).length;

  /**
   * 作成日時の欄が無い版が残した状態を作る: 1・2 ページ目はバックアップを始めた時にもう書いてあり、
   * 3 ページ目は T0+1h、4 ページ目は T0+2h に書いて送った。5 ページ目は白紙
   */
  async function legacy(name: string) {
    const gh = new FakeGitHub(), a = await app(name, gh);
    const note: Note = { ...newNote(T0 - HOUR), pages: [{ w: 1 }, { w: 1 }, { w: 1 }, { w: 1 }, { w: 1 }] };
    // 前の版は履歴から埋めないので、埋め終えたことにしておき、後で外す
    await a.store.setMeta('github:pageDates', { repo: gh.repo, notes: { [note.id]: true } });
    at(T0);
    await a.store.save(note, [lineOn(note.id, 0), lineOn(note.id, 1)], []);
    await a.auto.run();
    at(T0 + HOUR);
    await a.store.save({ ...note, updated: T0 + HOUR }, [lineOn(note.id, 2)], []);
    await a.auto.run();
    at(T0 + 2 * HOUR);
    await a.store.save({ ...note, updated: T0 + 2 * HOUR }, [lineOn(note.id, 3)], []);
    await a.auto.run();
    await a.store.setMeta('github:pageDates', null);
    await a.store.flush();
    expect(JSON.parse(gh.files().get(notePath(note.id))!).note.pages).toEqual(note.pages);
    return { gh, a, id: note.id };
  }

  it('ページのファイルが最初に送られた時刻が入る。バックアップを始めた時にもうあったページと白紙のページには入らない', async () => {
    const { gh, a, id } = await legacy('pd1');
    at(T0 + 24 * HOUR);
    await a.auto.run(); await a.store.flush();
    expect((await a.store.getNote(id))!.pages).toEqual([
      { w: 1 }, { w: 1 },
      { w: 1, created: T0 + HOUR, approx: true }, { w: 1, created: T0 + 2 * HOUR, approx: true },
      { w: 1 },
    ]);
    // 日時を入れたノートは、次の送信で GitHub の note.json にも入る。線のファイルは変わらない
    const pages = [0, 1, 2, 3].map(i => gh.files().get(pagePath(id, i)));
    await a.auto.run(); await a.store.flush();
    expect(JSON.parse(gh.files().get(notePath(id))!).note.pages[2]).toEqual({ w: 1, created: T0 + HOUR, approx: true });
    expect([0, 1, 2, 3].map(i => gh.files().get(pagePath(id, i)))).toEqual(pages);
  });

  it('調べるのはノートごとに 1 回だけ', async () => {
    const { gh, a } = await legacy('pd2');
    await a.auto.run(); await a.store.flush();
    expect(calls(gh)).toBeGreaterThan(0);
    gh.calls = [];
    await a.auto.run(); await a.auto.run();
    expect(calls(gh)).toBe(0);
  });

  it('履歴を読めなかったときは、次に送れたときにやり直す', async () => {
    const { gh, a, id } = await legacy('pd3');
    const real = gh.fetch;
    gh.fetch = async (url, init) => (url.includes('/commits?') ? new Response('{}', { status: 500 }) : real(url, init));
    await a.auto.run(); await a.store.flush();
    expect(a.auto.status.error).toBeNull(); // 送信そのものは成功として扱う
    expect((await a.store.getNote(id))!.pages[2]).toEqual({ w: 1 });
    gh.fetch = real;
    await a.auto.run(); await a.store.flush();
    expect((await a.store.getNote(id))!.pages[2].created).toBe(T0 + HOUR);
  });

  it('100 件を超える履歴でも、いちばん古い commit の時刻を使う', async () => {
    const { gh, a, id } = await legacy('pd4');
    const p = pagePath(id, 2), text = gh.files().get(p)!;
    at(T0 + 5 * HOUR);
    for (let k = 0; k < 120; k++) await gh.pushFromElsewhere(p, text.replace(/\n$/, ' '.repeat(k % 2) + '\n'));
    await a.auto.run(); await a.store.flush();
    expect((await a.store.getNote(id))!.pages[2].created).toBe(T0 + HOUR);
  });
});

describe('日時からページを引く', () => {
  const note = (...created: (number | undefined)[]): Note => ({ ...newNote(T0), pages: created.map(c => (c == null ? { w: 1 } : { w: 1, created: c })) });

  it('その時点で書いていたページ(作成日時がそれ以前で、いちばん新しいもの)', () => {
    const n = note(undefined, T0, T0 + HOUR, T0 + 5 * HOUR, undefined);
    expect(pageIndexByDate(n, T0 + HOUR)).toBe(2);
    expect(pageIndexByDate(n, T0 + 3 * HOUR)).toBe(2);
    expect(pageIndexByDate(n, T0 + 99 * HOUR)).toBe(3);
  });

  it('どの記録よりも前の日時なら、記録のあるいちばん古いページ', () => {
    expect(pageIndexByDate(note(undefined, T0, T0 + HOUR), T0 - HOUR)).toBe(1);
  });

  it('作成日時の記録が 1 つも無ければ -1', () => {
    expect(pageIndexByDate(note(undefined, undefined), T0)).toBe(-1);
  });
});
