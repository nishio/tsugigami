// GitHub への自動バックアップの段取り: いつ走らせるか、前回の状態、失敗したときの再試行。
// 書き終わって少し手が止まったら(IDLE_MS)、書き続けていても一定時間ごとに(MAX_WAIT_MS)、
// アプリが裏に回るとき、起動したとき、通信が戻ったときに走らせる。
import { GitHubBackup, type GitHubConfig, gitBlobSha, noteFile } from './github';
import type { Note } from './model';
import type { Store } from './store';

const IDLE_MS = 20_000;
const MAX_WAIT_MS = 180_000;
const RETRY_MS = 60_000;
/** 手元への保存が終わるのを待つ上限。容量不足などで終わらないときも、外の写しは進める */
const FLUSH_WAIT_MS = 10_000;

export interface AutoStatus {
  configured: boolean;
  running: boolean;
  /** 最後に成功した時刻 */
  lastOk: number | null;
  /** 直近の失敗(成功したら null) */
  error: string | null;
  /** まだ GitHub に送っていない変更がある */
  dirty: boolean;
}

/**
 * v が無いのは 2026-12-30 より前の版が残したもの。その版は、動かした・色を変えた線を古いまま送ることがあったので、
 * 最初の 1 回だけ、変わっていないはずのノートも repo と比べ直す
 */
interface Saved { v?: 2; repo: string; notes: Record<string, string> }

/** ページの作成日時を GitHub の履歴から埋め終えたノート(repo が変わったら数え直す) */
interface Dated { repo: string; notes: Record<string, true> }

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export class AutoBackup {
  onStatus: (s: AutoStatus) => void = () => {};
  cfg: GitHubConfig | null = null;
  private lastOk: number | null = null;
  private error: string | null = null;
  private dirty = false;
  private changes = 0;
  /** 前に送り始めた後の、最初の変更の時刻(無ければ 0) */
  private firstDirty = 0;
  private timer = 0;
  private running: Promise<void> | null = null;
  private again = false;

  /**
   * @param busy ペンで書いている最中なら true(その間は送る準備の重い処理を始めない)
   */
  constructor(private store: Store, private busy: () => boolean = () => false, private fetchImpl?: Fetch) {}

  get status(): AutoStatus {
    return { configured: !!this.cfg, running: !!this.running, lastOk: this.lastOk, error: this.error, dirty: this.dirty };
  }

  async load(): Promise<void> {
    this.cfg = (await this.store.getMeta<GitHubConfig>('github')) ?? null;
    this.lastOk = (await this.store.getMeta<number>('github:lastOk')) ?? null;
    this.dirty = (await this.store.getMeta<boolean>('github:dirty')) ?? false;
    this.emit();
  }

  /** 設定を確かめて保存する。repo が変わったら前回の状態は捨てる(全部送り直す) */
  async configure(cfg: GitHubConfig | null): Promise<void> {
    if (cfg) await new GitHubBackup(cfg, this.fetchImpl).check();
    const old = this.cfg;
    this.cfg = cfg;
    await this.store.setMeta('github', cfg);
    if (!cfg || old?.repo !== cfg.repo) {
      await this.store.setMeta('github:state', null);
      this.lastOk = null;
      await this.store.setMeta('github:lastOk', null);
    }
    this.error = null;
    this.emit();
    if (cfg) await this.run();
  }

  /** ノートに変更があった(書いた・消した・改名した…) */
  changed(): void {
    this.changes++;
    if (!this.firstDirty) this.firstDirty = Date.now();
    if (!this.dirty) {
      this.dirty = true;
      this.store.setMeta('github:dirty', true).catch(() => {});
      this.emit();
    }
    this.schedule(IDLE_MS);
  }

  /** ノートを完全に削除した。repo からも消す */
  async noteDeleted(id: string): Promise<void> {
    const list = (await this.store.getMeta<string[]>('github:removed')) ?? [];
    if (!list.includes(id)) list.push(id);
    await this.store.setMeta('github:removed', list);
    this.changed();
  }

  /** 裏に回るときなど、待たずに送りたいとき */
  soon(): void {
    if (this.dirty || this.error) this.schedule(0);
  }

  private schedule(ms: number): void {
    if (!this.cfg) return;
    clearTimeout(this.timer);
    if (this.firstDirty && Date.now() - this.firstDirty > MAX_WAIT_MS) ms = 0;
    this.timer = window.setTimeout(() => {
      if (this.busy()) { this.schedule(2000); return; }
      this.run().catch(() => {});
    }, ms);
  }

  /** いま送る。走っている最中なら、終わった後にもう一度走らせる */
  run(): Promise<void> {
    if (!this.cfg) return Promise.resolve();
    if (this.running) { this.again = true; return this.running; }
    clearTimeout(this.timer);
    const cfg = this.cfg;
    this.running = (async () => {
      this.emit();
      const seen = this.changes;
      // 3 分の上限は、ここから先の変更で数え直す。数え直さないと、失敗した後の再試行まで待ち時間が 0 になる
      this.firstDirty = 0;
      try {
        // 手元への保存が済んだものを送る。保存が失敗し続けているときは、保存待ちの分も含めて先に送る
        const saved = await this.flushed();
        const prev = await this.store.getMeta<Saved>('github:state');
        const removed = (await this.store.getMeta<string[]>('github:removed')) ?? [];
        // 比べ直しでは更新時刻を保存するので、手元の保存が止まっている間はしない
        const recheck = prev?.v !== 2 && saved;
        const r = await new GitHubBackup(cfg, this.fetchImpl).backup(this.store, prev?.repo === cfg.repo ? prev.notes : {}, removed, Date.now(), recheck);
        if (this.cfg !== cfg) return; // 途中で設定が変わった
        // 手元の保存が止まっていると終わらないので、覚え書きの保存は待たない(線より後に並ぶので、線より先には残らない)
        const keep = (key: string, value: unknown) => { this.store.setMeta(key, value).catch(() => {}); };
        keep('github:state', { ...(prev?.v === 2 || saved ? { v: 2 as const } : {}), repo: cfg.repo, notes: r.state } satisfies Saved);
        const rest = ((await this.store.getMeta<string[]>('github:removed')) ?? []).filter(id => !removed.includes(id));
        keep('github:removed', rest);
        this.lastOk = Date.now();
        keep('github:lastOk', this.lastOk);
        this.error = null;
        if (this.changes === seen) {
          this.dirty = false;
          keep('github:dirty', false);
        }
        // 送れた後で、作成日時の無いページに履歴から日時を入れる。失敗しても送信の成否には数えず、次に送れたときにやり直す
        if (saved) await this.fillPageDates(cfg).catch(() => {});
      } catch (e) {
        this.error = (e as Error)?.message ?? String(e);
        this.schedule(RETRY_MS);
      } finally {
        this.running = null;
        this.emit();
        const now = this.again;
        this.again = false;
        if (now || (this.dirty && this.changes !== seen)) this.schedule(now ? 0 : IDLE_MS);
      }
    })();
    return this.running;
  }

  /**
   * 作成日時の欄(Page.created)が無い頃に書いたページに、GitHub の履歴から日時を入れる。
   * ノートごとに 1 回だけ調べる(それより後に書くページには Doc が付ける)。入れた日時はおおよそ(approx)。
   * ノートが変わるので、もう一度送ることになる
   */
  private async fillPageDates(cfg: GitHubConfig): Promise<void> {
    const key = 'github:pageDates', got = await this.store.getMeta<Dated>(key);
    const done: Dated = got?.repo === cfg.repo ? got : { repo: cfg.repo, notes: {} };
    const gh = new GitHubBackup(cfg, this.fetchImpl);
    for (const n of await this.store.listNotes()) {
      if (n.trashed || done.notes[n.id]) continue;
      const blank = n.pages.flatMap((p, i) => (p.created == null ? [i] : []));
      const dates = blank.length ? await gh.pageDates(n.id, blank) : new Map<number, number>();
      if (this.cfg !== cfg) return;
      if (dates.size) await this.store.datePages(n.id, dates);
      done.notes[n.id] = true;
      await this.store.setMeta(key, done);
    }
  }

  /**
   * GitHub の内容を読み出して、手元より新しいノートだけ取り込む。
   * まだ送っていない線があるノートを置き換えるときは、手元の内容を別のノートに残す(onCopy で知らせる)。
   */
  async restore(onCopy?: (copy: Note) => void): Promise<number> {
    const cfg = this.cfg;
    if (!cfg) throw new Error('GitHub の設定がありません');
    while (this.running) await this.running;
    const job = this.restoreFrom(cfg, onCopy);
    // 取り込んでいる間は送らない。その間に頼まれた送信は、終わってから行う
    this.running = job.then(() => {}, () => {});
    this.emit();
    try {
      return await job;
    } finally {
      this.running = null;
      this.emit();
      const now = this.again;
      this.again = false;
      if (now) this.schedule(0);
    }
  }

  private async restoreFrom(cfg: GitHubConfig, onCopy?: (copy: Note) => void): Promise<number> {
    if (!(await this.flushed())) throw new Error('この iPad への保存が終わっていません。保存できるようになってから、もう一度試してください');
    const data = await new GitHubBackup(cfg, this.fetchImpl).restore();
    const saved = await this.store.getMeta<Saved>('github:state'), sent = saved?.repo === cfg.repo ? saved.notes : {};
    const clean = new Map<string, number>();
    for (const n of await this.store.listNotes()) if (sent[n.id] === await gitBlobSha(noteFile(n))) clean.set(n.id, n.updated);
    const shas = new Map<string, string>();
    for (const n of data.notes) shas.set(n.id, await gitBlobSha(noteFile(n)));
    return this.store.importAll(data, {
      clean, onCopy,
      // 取り込んだ内容は repo と同じだと、同じトランザクションで覚える。
      // 覚えていないと、次に起動したときに「まだ送っていない」とみなして、repo の新しい内容を上書きする
      also: (meta, note) => {
        const r = meta.get('github:state') as IDBRequest<Saved | null | undefined>;
        r.onsuccess = () => meta.put({ ...(r.result?.v ? { v: r.result.v } : {}), repo: cfg.repo, notes: { ...(r.result?.repo === cfg.repo ? r.result.notes : {}), [note.id]: shas.get(note.id)! } } satisfies Saved, 'github:state');
      },
    });
  }

  /** 手元への保存が終わるのを、上限の時間まで待つ。終わったら true */
  private flushed(): Promise<boolean> {
    return new Promise(ok => {
      const timer = setTimeout(() => ok(false), FLUSH_WAIT_MS);
      void this.store.flush().then(() => { clearTimeout(timer); ok(true); });
    });
  }

  private emit(): void { this.onStatus(this.status); }
}
