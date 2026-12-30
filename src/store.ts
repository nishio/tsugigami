// IndexedDB への保存。ストロークは 1 本ずつ別レコードにして、書くたびに差分だけ書き込む。
//
// 書き込みはすべて 1 本の列に並べて順に実行し、失敗したら保存領域を開き直して、成功するまで再試行する。
// iPad の Safari では、アプリが裏に回ったあと IndexedDB との接続が切れ、以後の書き込みが全部失敗する
// ことがある("Connection to Indexed Database server lost")。開き直せば直るので、書いた線は列に残して待つ。
import { type Note, type Stroke, newId, nextUpdated } from './model';

const DB_NAME = 'tsugigami';
const DB_VERSION = 1;

export interface Backup {
  format: 'tsugigami-backup';
  version: 1;
  exported: number;
  notes: Note[];
  strokes: (Omit<Stroke, 'pts'> & { pts: number[] })[];
}

/** 書き込みはディスクに届いてから完了とする(Chrome の既定は relaxed。Safari は無視する) */
const STRICT = { durability: 'strict' } as IDBTransactionOptions;

const req = <T>(r: IDBRequest<T>): Promise<T> => new Promise((ok, ng) => { r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error); });
const done = (tx: IDBTransaction): Promise<void> => new Promise((ok, ng) => { tx.oncomplete = () => ok(); tx.onerror = () => ng(tx.error); tx.onabort = () => ng(tx.error); });

/** 再試行の間隔(ms)。最後の値で続ける */
const RETRY_MS = [100, 500, 2000, 5000];

export interface SaveStatus {
  /** まだ保存できていない書き込みの数 */
  pending: number;
  /** 直近の失敗(成功したら null) */
  error: string | null;
}

/** 列に並んだ書き込みの中身。保存が終わる前に読んだときに、読んだ結果へ重ねる */
interface Effect { note?: Note; put?: Stroke[]; del?: string[]; gone?: string }

export interface ImportOptions {
  /**
   * 外の写しに同じ内容がある(送り終わっている)手元のノート: id -> そのときの updated。
   * ここに無いノートを置き換えるときに、手元にしか無い線があれば、手元の内容を別のノートに残す
   */
  clean?: Map<string, number>;
  /** 手元の内容を残した別のノートを作ったとき */
  onCopy?: (copy: Note) => void;
  /** ノートを置き換えるのと同じトランザクションで、meta に書き足す */
  also?: (meta: IDBObjectStore, note: Note) => void;
}

/** 読み込む側に、同じ線が同じ見た目であるか(バックアップは座標を小数 2 桁に丸めるので、その分は見逃す) */
const sameInk = (a: Stroke, b: Stroke | undefined): boolean =>
  !!b && a.color === b.color && Math.abs(a.width - b.width) < 0.02 && a.b.every((v, i) => Math.abs(v - b.b[i]) < 0.03);

export class Store {
  /** 保存の状態が変わったとき */
  onStatus: (s: SaveStatus) => void = () => {};
  /** ノートかストロークの書き込みを受け付けたとき(自動バックアップの合図) */
  onChange: () => void = () => {};
  private queue: Promise<void> = Promise.resolve();
  private pending = 0;
  private error: string | null = null;
  private broken = false;
  /** まだ保存が終わっていない書き込みの中身(並べた順) */
  private waiting: Effect[] = [];
  /** 読み出しの最中に並んだ書き込みを受け取る、読み出しごとの控え */
  private reading = new Set<Effect[]>();
  /** 開いているノートの、画面上の内容(main.ts が入れる) */
  live: (id: string) => { note: Note; strokes: Iterable<Stroke> } | null = () => null;
  /**
   * 開いたノートの、保存領域にあるはずの更新時刻。書くたびに確かめ、違っていたら(別のタブが書いた・
   * 読み込みで置き換わった)外す。載っている間は、画面上の内容が保存領域と保存待ちを合わせたものに等しい
   */
  private sole = new Map<string, number>();

  private constructor(private db: IDBDatabase, private name: string) {
    this.watch(db);
  }

  static async open(name = DB_NAME): Promise<Store> {
    return new Store(await Store.connect(name), name);
  }

  private static connect(name: string): Promise<IDBDatabase> {
    return new Promise((ok, ng) => {
      const r = indexedDB.open(name, DB_VERSION);
      r.onupgradeneeded = () => {
        const db = r.result;
        db.createObjectStore('notes', { keyPath: 'id' });
        db.createObjectStore('strokes', { keyPath: 'id' }).createIndex('noteId', 'noteId');
        db.createObjectStore('meta');
      };
      r.onsuccess = () => ok(r.result);
      r.onerror = () => ng(r.error);
    });
  }

  private watch(db: IDBDatabase): void {
    // 異常な切断(onclose)や、別のタブが版を上げようとしたとき(onversionchange)は、次の操作の前に開き直す
    db.onclose = () => { this.broken = true; };
    db.onversionchange = () => { db.close(); this.broken = true; };
  }

  private async reopen(): Promise<void> {
    try { this.db.close(); } catch { /* すでに閉じている */ }
    this.db = await Store.connect(this.name);
    this.watch(this.db);
    this.broken = false;
  }

  close(): void { this.db.close(); }

  /** 保存できていない書き込みが残っているか */
  get status(): SaveStatus { return { pending: this.pending, error: this.error }; }

  /** 列に並んだ書き込みがすべて終わるまで待つ */
  flush(): Promise<void> { return this.queue; }

  /**
   * 書き込みを列に並べる。失敗したら開き直して成功するまで再試行する(諦めない)。
   * 戻り値は成功したときに解決する。retry=false のものは 1 回開き直して駄目なら失敗を返す(利用者の操作など)。
   * effect は書き込みの中身。保存が終わるまでの間に読まれたら、その結果に重ねる。
   */
  private write(f: (db: IDBDatabase) => Promise<void>, retry = true, effect?: Effect): Promise<void> {
    this.pending++;
    if (effect) { this.waiting.push(effect); for (const r of this.reading) r.push(effect); }
    const settled = () => { if (effect) this.waiting.splice(this.waiting.indexOf(effect), 1); };
    this.emit();
    const run = async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          if (this.broken) await this.reopen();
          await f(this.db);
          settled();
          this.pending--;
          if (this.error && !this.pending) this.error = null;
          this.emit();
          return;
        } catch (e) {
          this.broken = true;
          this.error = (e as Error)?.message ?? String(e);
          this.emit();
          if (!retry && attempt >= 1) { settled(); this.pending--; this.emit(); throw e; }
          await new Promise(ok => setTimeout(ok, RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]));
        }
      }
    };
    const p = this.queue.then(run);
    this.queue = p.catch(() => {});
    return p;
  }

  /** 読み出し。接続が切れていたら 1 回だけ開き直す */
  private async read<T>(f: (db: IDBDatabase) => Promise<T>): Promise<T> {
    try {
      if (this.broken) await this.reopen();
      return await f(this.db);
    } catch {
      await this.reopen();
      return f(this.db);
    }
  }

  /**
   * 読み出した結果に、保存待ちの書き込みを並べた順に重ねる。
   * 重ねないと、保存のやり直しを待っている間に開き直したノートから、書いたばかりの線が消えて見える。
   * 読んでいる最中に保存が終わったものも重ねるが、同じ内容を同じ順に当て直すだけなので結果は変わらない。
   */
  private async readFresh<T>(f: (db: IDBDatabase) => Promise<T>, overlay: (got: T, e: Effect) => T): Promise<T> {
    const effects = [...this.waiting];
    this.reading.add(effects);
    try {
      return effects.reduce(overlay, await this.read(f));
    } finally {
      this.reading.delete(effects);
    }
  }

  private emit(): void { this.onStatus(this.status); }

  async listNotes(): Promise<Note[]> {
    return this.readFresh(db => req(db.transaction('notes').objectStore('notes').getAll() as IDBRequest<Note[]>), (list, e) => {
      const id = e.gone ?? e.note?.id;
      if (!id) return list;
      const i = list.findIndex(n => n.id === id), next = list.slice();
      if (e.note) next.splice(i < 0 ? next.length : i, i < 0 ? 0 : 1, structuredClone(e.note));
      else if (i >= 0) next.splice(i, 1);
      return next;
    });
  }

  async getNote(id: string): Promise<Note | undefined> { return (await this.listNotes()).find(n => n.id === id); }

  /** 画面に開くために読む。ここから先、このタブだけが書いているかを見張る */
  async openNote(id: string): Promise<{ note: Note; strokes: Stroke[] } | undefined> {
    this.sole.delete(id);
    return this.loadNote(id, saved => this.sole.set(id, saved.updated));
  }

  /**
   * バックアップのために、ノートと線を同じ時点の内容で読む。長いノートの線を保存領域から読み直すのは重いので、
   * このタブだけが書いていると確かめられれば、画面上の内容を使う
   */
  async snapshot(id: string): Promise<{ note: Note; strokes: Stroke[] } | undefined> {
    if (this.live(id)) {
      const saved = await this.read(db => req(db.transaction('notes').objectStore('notes').get(id) as IDBRequest<Note | undefined>));
      const live = this.live(id);
      if (live && saved && this.sole.get(id) === saved.updated) return { note: structuredClone(live.note), strokes: [...live.strokes] };
    }
    return this.loadNote(id);
  }

  /** ノートの更新時刻だけを進める(内容は変えない) */
  async touch(id: string): Promise<void> {
    const note = this.live(id)?.note ?? await this.getNote(id);
    if (!note) return;
    note.updated = nextUpdated(note);
    await this.putNote(note);
  }

  /**
   * ページの作成日時を、まだ無いページにだけ書く(GitHub の履歴から埋めるとき。おおよその時刻として印を付ける)。
   * 書いたページの数を返す
   */
  async datePages(id: string, dates: Map<number, number>): Promise<number> {
    const note = this.live(id)?.note ?? await this.getNote(id);
    if (!note) return 0;
    let n = 0;
    for (const [i, t] of dates) {
      const p = note.pages[i];
      if (p && p.created == null) { p.created = t; p.approx = true; n++; }
    }
    if (n) { note.updated = nextUpdated(note); await this.putNote(note); }
    return n;
  }

  /** 書き込みのトランザクションの中で、ノートを書く。前の内容が、このタブの知っているものかも確かめる */
  private putChecked(ns: IDBObjectStore, note: Note): void {
    const prev = ns.get(note.id) as IDBRequest<Note | undefined>;
    prev.onsuccess = () => {
      if (this.sole.has(note.id)) {
        if (prev.result?.updated === this.sole.get(note.id) || prev.result?.updated === note.updated) this.sole.set(note.id, note.updated);
        else this.sole.delete(note.id);
      }
      ns.put(note);
    };
  }

  /** ノートと、その線を、同じ時点の内容で読む。onSaved には、保存待ちを重ねる前のノートを渡す */
  async loadNote(id: string, onSaved?: (saved: Note) => void): Promise<{ note: Note; strokes: Stroke[] } | undefined> {
    const got = await this.readFresh(async db => {
      const tx = db.transaction(['notes', 'strokes']);
      const [note, strokes] = await Promise.all([
        req(tx.objectStore('notes').get(id) as IDBRequest<Note | undefined>),
        req(tx.objectStore('strokes').index('noteId').getAll(id) as IDBRequest<Stroke[]>),
      ]);
      if (note) onSaved?.(note);
      return { note, strokes: new Map(strokes.map(s => [s.id, s])) };
    }, (g, e) => {
      if (e.gone === id) return { note: undefined, strokes: new Map() };
      if (e.note?.id === id) g.note = structuredClone(e.note);
      for (const d of e.del ?? []) g.strokes.delete(d);
      for (const s of e.put ?? []) if (s.noteId === id) g.strokes.set(s.id, s);
      return g;
    });
    return got.note && { note: got.note, strokes: [...got.strokes.values()] };
  }

  /**
   * 線の追加・削除と、それで変わったノートを、1 つのトランザクションで書く。
   * 別々に書くと、間でアプリが落ちたときに「線は増えたのに更新時刻は前のまま」のノートが残り、
   * 自動バックアップが「変わっていない」と判断して、その線を送らない。
   */
  save(note: Note, put: Stroke[], del: string[]): Promise<void> {
    const copy = structuredClone(note);
    this.onChange();
    return this.write(db => {
      const tx = db.transaction(['notes', 'strokes'], 'readwrite', STRICT), os = tx.objectStore('strokes');
      for (const id of del) os.delete(id);
      for (const s of put) os.put(s);
      this.putChecked(tx.objectStore('notes'), copy);
      return done(tx);
    }, true, { note: copy, put, del });
  }

  /** ノートの書き込み。呼んだ時点の内容を写して並べる(後で書き換わっても、並べた順の内容で保存する) */
  putNote(note: Note): Promise<void> {
    const copy = structuredClone(note);
    this.onChange();
    return this.write(db => {
      const tx = db.transaction('notes', 'readwrite', STRICT);
      this.putChecked(tx.objectStore('notes'), copy);
      return done(tx);
    }, true, { note: copy });
  }

  async strokesOf(noteId: string): Promise<Stroke[]> {
    return this.allStrokes(noteId);
  }

  /** 線だけの書き込み(アプリは save を使う)。Stroke のオブジェクトは作った後に書き換えない(変形や色替えは同じ id の別のオブジェクトになる)ので、写さずに並べる */
  saveStrokes(put: Stroke[], del: string[]): Promise<void> {
    this.onChange();
    return this.write(db => {
      const tx = db.transaction('strokes', 'readwrite', STRICT), os = tx.objectStore('strokes');
      for (const id of del) os.delete(id);
      for (const s of put) os.put(s);
      return done(tx);
    }, true, { put, del });
  }

  /** ノートとそのストロークを完全に消す */
  deleteNote(id: string): Promise<void> {
    this.onChange();
    return this.write(db => {
      const tx = db.transaction(['notes', 'strokes'], 'readwrite', STRICT);
      tx.objectStore('notes').delete(id);
      const os = tx.objectStore('strokes'), keys = os.index('noteId').getAllKeys(id);
      keys.onsuccess = () => { for (const k of keys.result) os.delete(k); };
      return done(tx);
    }, false, { gone: id });
  }

  async getMeta<T>(key: string): Promise<T | undefined> {
    return this.read(db => req(db.transaction('meta').objectStore('meta').get(key) as IDBRequest<T | undefined>));
  }

  setMeta(key: string, value: unknown): Promise<void> {
    const copy = structuredClone(value);
    return this.write(db => {
      const tx = db.transaction('meta', 'readwrite');
      tx.objectStore('meta').put(copy, key);
      return done(tx);
    });
  }

  /** すべての線。noteId を渡すと、そのノートの線だけ */
  async allStrokes(noteId?: string): Promise<Stroke[]> {
    const mine = (s: Stroke) => noteId === undefined || s.noteId === noteId;
    const got = await this.readFresh(async db => {
      const os = db.transaction('strokes').objectStore('strokes');
      const list = await req((noteId === undefined ? os.getAll() : os.index('noteId').getAll(noteId)) as IDBRequest<Stroke[]>);
      return new Map(list.map(s => [s.id, s]));
    }, (m, e) => {
      if (e.gone) for (const s of [...m.values()]) if (s.noteId === e.gone) m.delete(s.id);
      for (const d of e.del ?? []) m.delete(d);
      for (const s of e.put ?? []) if (mine(s)) m.set(s.id, s);
      return m;
    });
    return [...got.values()];
  }

  async exportAll(now = Date.now()): Promise<Backup> {
    const notes = await this.listNotes();
    const all = await this.allStrokes();
    return {
      format: 'tsugigami-backup', version: 1, exported: now, notes,
      strokes: all.map(s => ({ ...s, pts: Array.from(s.pts, v => Math.round(v * 1000) / 1000) })),
    };
  }

  /**
   * バックアップを取り込む。同じ id のノートは、バックアップ側が新しいときだけ置き換える。
   * 戻り値は置き換え・追加したノートの数。
   */
  async importAll(data: Backup, opt: ImportOptions = {}): Promise<number> {
    if (data?.format !== 'tsugigami-backup' || data.version !== 1) throw new Error('tsugigami のバックアップファイルではありません');
    const byNote = new Map<string, Stroke[]>();
    for (const s of data.strokes) {
      const list = byNote.get(s.noteId) ?? [];
      list.push({ ...s, pts: Float32Array.from(s.pts) });
      byNote.set(s.noteId, list);
    }
    let n = 0;
    for (const note of data.notes) {
      const incoming = new Map((byNote.get(note.id) ?? []).map(s => [s.id, s]));
      let copy: Note | null = null, replaced = false;
      // 手元と比べるところから書き込みまでを、1 つのトランザクションにする。
      // - 比べた後、書き込む前に手元で書いた線を、古い内容で消さない(列に並んでいる分は先に保存されている)
      // - 途中で失敗しても、手元のノートが消えたまま残らない(全部戻る)
      await this.write(db => {
        copy = null; replaced = false;
        const tx = db.transaction(['notes', 'strokes', 'meta'], 'readwrite', STRICT);
        const ns = tx.objectStore('notes'), os = tx.objectStore('strokes');
        const cur = ns.get(note.id) as IDBRequest<Note | undefined>;
        cur.onsuccess = () => {
          const mine = cur.result;
          if (mine && mine.updated >= note.updated) return;
          const old = os.index('noteId').getAll(note.id) as IDBRequest<Stroke[]>;
          old.onsuccess = () => {
            const sent = !!mine && opt.clean?.get(note.id) === mine.updated;
            if (mine && !sent && old.result.some(s => !sameInk(s, incoming.get(s.id)))) {
              copy = { ...mine, id: newId(), title: `${mine.title}(読み込む前の手元の内容)` };
              ns.put(copy);
              for (const s of old.result) os.put({ ...s, id: newId(), noteId: copy.id });
            }
            for (const s of old.result) os.delete(s.id);
            this.sole.delete(note.id);
            ns.put(note);
            for (const s of incoming.values()) os.put(s);
            opt.also?.(tx.objectStore('meta'), note);
            replaced = true;
          };
        };
        return done(tx);
      }, false);
      if (!replaced) continue;
      if (copy) opt.onCopy?.(copy);
      this.onChange();
      n++;
    }
    return n;
  }
}
