// 1 冊のノートを、iPad のタブ 2 つ（t1, t2。保存領域 "pad" を共有）と、別の端末のタブ 1 つ
// （t3。保存領域 "mac"）で開き、同じ GitHub の repo へ送る・読み込む。
// 直しごとに切り替え（Fix）を持ち、全部 false が直す前、全部 true が直した後。1 つだけ false が変異。
// 線は id * 10 + 版 の整数。移動・色替えは id を変えず版だけ上げる（controller.ts の commitTransform / setColor）。
// note.json の中身は updated だけで表す（編集のたびに一意に増える時計なので、sha の一致と updated の一致は同じ）。
module save {
  type Fix = {
    atomic: bool,   // 線とノートを 1 つのトランザクションで書く
    overlay: bool,  // 読み出しに、保存待ちの書き込みを重ねる
    fromStore: bool,// バックアップは、画面の内容でなく保存領域の内容を送る
    byContent: bool,// ページの覚え書きを、線の id でなく中身で引く
    noStale: bool,  // 前に送った・読み込んだときから変えていないノートで、repo の新しい内容を上書きしない
    inTx: bool,     // 読み込みの「手元のほうが新しいか」を、書き込むトランザクションの中で見る
    snap: bool,     // バックアップは、ノートと線を 1 つのトランザクションで一緒に読む
    noWait: bool,   // 手元の保存が終わらないときは、保存待ちの分も含めて送る
    keepCopy: bool  // 読み込みで消える、まだ送っていない線があれば、手元の内容を別のノートに残す
  }
  type W = { kind: str, puts: Set[int], dels: Set[int], upd: int, st: int }
  type Disk = { upd: int, items: Set[int], st: int }
  type DocT = { open: bool, upd: int, items: Set[int] }
  type Bk = { stage: str, prev: int, ver: int, hupd: int, upd: int, items: Set[int] }
  type Im = { stage: str, upd: int, items: Set[int] }
  type Head = { ver: int, upd: int, items: Set[int] }
  type Model = {
    f: Fix, disk: str -> Disk, doc: str -> DocT, q: str -> List[W], bk: str -> Bk, im: str -> Im,
    cache: str -> Set[int], head: Head, hist: Set[int], copies: Set[int],
    clock: int, nextId: int, nEdit: int, nCrash: int, nFail: int,
    landed: Set[int], erased: Set[int], ghost: bool, stale: bool, older: bool, last: str
  }
  var s: Model

  pure val TABS = Set("t1", "t2", "t3")
  pure val DISKS = Set("pad", "mac")
  pure val MAX_EDIT = 5
  pure val MAX_CRASH = 2
  pure val MAX_FAIL = 2
  pure def dk(t: str): str = if (t == "t3") "mac" else "pad"
  pure def tabsOf(d: str): Set[str] = if (d == "mac") Set("t3") else Set("t1", "t2")
  pure def ids(x: Set[int]): Set[int] = x.map(e => e / 10)
  pure def upsert(x: Set[int], puts: Set[int], dels: Set[int]): Set[int] =
    x.filter(e => not(ids(puts).union(ids(dels)).contains(e / 10))).union(puts)

  pure val noW: W = { kind: "edit", puts: Set(), dels: Set(), upd: 0, st: -1 }
  pure val noDoc: DocT = { open: false, upd: 0, items: Set() }
  pure val noBk: Bk = { stage: "idle", prev: -1, ver: 0, hupd: 0, upd: 0, items: Set() }
  pure val noIm: Im = { stage: "idle", upd: 0, items: Set() }

  // 列の書き込みを 1 つ、保存領域に反映する。読み込み（import）はノートを丸ごと置き換える
  pure def applyW(f: Fix, d: Disk, w: W): Disk =
    if (w.kind == "import")
      if (f.inTx and d.upd >= w.upd) d
      else { upd: w.upd, items: w.puts, st: if (f.noStale) w.upd else d.st }
    else { upd: if (w.upd > 0) w.upd else d.upd, items: upsert(d.items, w.puts, w.dels), st: if (w.st >= 0) w.st else d.st }

  pure def pendingView(m: Model, t: str): Disk = m.q.get(t).foldl(m.disk.get(dk(t)), (d, w) => applyW(m.f, d, w))
  // アプリが保存領域を読んだときに見えるもの
  pure def view(m: Model, t: str): Disk = if (m.f.overlay) pendingView(m, t) else m.disk.get(dk(t))

  pure def enqEdit(m: Model, t: str, puts: Set[int], dels: Set[int], upd: int): List[W] =
    if (m.f.atomic) m.q.get(t).append({ ...noW, puts: puts, dels: dels, upd: upd })
    else m.q.get(t).append({ ...noW, puts: puts, dels: dels }).append({ ...noW, upd: upd })

  pure def edited(m: Model, t: str, puts: Set[int], dels: Set[int], gone: Set[int], name: str): Model = {
    val u = m.clock + 1
    { ...m, clock: u, nEdit: m.nEdit + 1, erased: m.erased.union(ids(gone)),
      doc: m.doc.set(t, { open: true, upd: u, items: upsert(m.doc.get(t).items, puts, dels) }),
      q: m.q.set(t, enqEdit(m, t, puts, dels, u)), last: name }
  }

  // ---- 利用者 ----
  action write(t: str): bool = all {
    s.doc.get(t).open, s.nEdit < MAX_EDIT,
    s' = { ...edited(s, t, Set(s.nextId * 10), Set(), Set(), "write"), nextId: s.nextId + 1 }
  }
  action move(t: str): bool = {
    nondet e = oneOf(s.doc.get(t).items)
    all { s.doc.get(t).open, s.nEdit < MAX_EDIT, e % 10 < 3, s' = edited(s, t, Set(e + 1), Set(e), Set(), "move") }
  }
  action erase(t: str): bool = {
    nondet e = oneOf(s.doc.get(t).items)
    all { s.doc.get(t).open, s.nEdit < MAX_EDIT, s' = edited(s, t, Set(), Set(e), Set(e), "erase") }
  }
  // ノートを開く（起動、別のノートから戻る、読み込みの後の開き直し）
  action open(t: str): bool = {
    val v = view(s, t)
    val truth = pendingView(s, t)
    all { v.upd > 0,
      // 同じ内容を開き直すだけの手は省く
      not(s.doc.get(t).open) or s.doc.get(t).items != truth.items or s.doc.get(t).upd != truth.upd or v != truth,
      s' = { ...s, doc: s.doc.set(t, { open: true, upd: v.upd, items: v.items }),
             ghost: s.ghost or v.items != truth.items, last: "open" } }
  }
  action crash(t: str): bool = all {
    s.nCrash < MAX_CRASH, s.doc.get(t).open or s.q.get(t).length() > 0,
    s' = { ...s, nCrash: s.nCrash + 1, doc: s.doc.set(t, noDoc), q: s.q.set(t, List()),
           bk: s.bk.set(t, noBk), im: s.im.set(t, noIm), cache: s.cache.set(t, Set()), last: "crash" }
  }

  // ---- 保存の列（store.ts の write）。失敗と再試行は「まだ反映されない」で表す ----
  action land(t: str): bool = all {
    s.q.get(t).length() > 0,
    val w = s.q.get(t).head()
    val d = s.disk.get(dk(t))
    val n = applyW(s.f, d, w)
    val replaced = w.kind == "import" and n.upd == w.upd and not(s.f.inTx and d.upd >= w.upd)
    val lost = if (replaced) d.items.exclude(w.puts) else Set()
    val copy = s.f.keepCopy and replaced and d.upd != d.st and lost.size() > 0
    s' = { ...s, disk: s.disk.set(dk(t), n), q: s.q.set(t, s.q.get(t).tail()),
           older: s.older or (replaced and d.upd >= w.upd), landed: s.landed.union(n.items), copies: if (copy) s.copies.union(d.items) else s.copies, last: "land" }
  }

  // ---- バックアップ（autobackup.ts の run、github.ts の backupOnce）----
  // 保存の列が空になるのを待ち（noWait なら待ち切れずに先へ進むこともある）、前回の状態と repo の先頭を読む
  action bkStart(t: str): bool = all {
    s.bk.get(t).stage == "idle", s.q.get(t).length() == 0 or s.f.noWait, s.disk.get(dk(t)).upd > 0,
    // 何も起きない回は省く
    s.disk.get(dk(t)).st != view(s, t).upd or s.head.upd != view(s, t).upd,
    s' = { ...s, bk: s.bk.set(t, { ...noBk, stage: "head", prev: s.disk.get(dk(t)).st, ver: s.head.ver, hupd: s.head.upd }), last: "bkStart" }
  }
  // listNotes。変わっていなければ飛ばす
  action bkList(t: str): bool = {
    val b = s.bk.get(t)
    val v = view(s, t)
    val same = b.prev == v.upd and b.hupd == v.upd
    val old = s.f.noStale and b.prev == v.upd and b.hupd > v.upd
    all { b.stage == "head",
      s' = if (same or old) { ...s, bk: s.bk.set(t, noBk), last: "bkSkip" }
           else { ...s, bk: s.bk.set(t, { ...b, stage: "listed", upd: v.upd }), last: "bkList" } }
  }
  // strokesOf と、ページの覚え書き
  action bkRead(t: str): bool = {
    val b = s.bk.get(t)
    val src = if (s.doc.get(t).open and not(s.f.fromStore)) s.doc.get(t).items else view(s, t).items
    val hit = not(s.f.byContent) and ids(src) == ids(s.cache.get(t)) and src.size() > 0
    val items = if (hit) s.cache.get(t) else src
    all { b.stage == "listed",
      // 一緒に読むなら、note.json もこのときの内容になる
      s' = { ...s, bk: s.bk.set(t, { ...b, stage: "ready", items: items, upd: if (s.f.snap) view(s, t).upd else b.upd }), cache: s.cache.set(t, items), last: "bkRead" } }
  }
  // 先頭を進める。ほかの端末が先に進めていたら最初から
  action bkPush(t: str): bool = {
    val b = s.bk.get(t)
    all { b.stage == "ready",
      s' = if (s.head.ver != b.ver) { ...s, bk: s.bk.set(t, { ...b, stage: "head", ver: s.head.ver, hupd: s.head.upd }), last: "bkRetry" }
           else { ...s, head: { ver: s.head.ver + 1, upd: b.upd, items: b.items }, hist: s.hist.union(b.items),
                  q: s.q.set(t, s.q.get(t).append({ ...noW, st: b.upd })), bk: s.bk.set(t, noBk),
                  stale: s.stale or (b.prev == b.upd and b.hupd > b.upd), last: "bkPush" } }
  }
  // オフライン・トークン切れ: 途中で失敗して終わる
  action bkFail(t: str): bool = all {
    s.bk.get(t).stage != "idle", s.nFail < MAX_FAIL, s' = { ...s, nFail: s.nFail + 1, bk: s.bk.set(t, noBk), last: "bkFail" }
  }

  // ---- GitHub から読み込む（autobackup.ts の restore、store.ts の importAll）----
  action imGet(t: str): bool = all {
    s.im.get(t).stage == "idle", s.q.get(t).length() == 0, s.head.upd > s.disk.get(dk(t)).upd,
    s' = { ...s, im: s.im.set(t, { stage: "got", upd: s.head.upd, items: s.head.items }), last: "imGet" }
  }
  action imCheck(t: str): bool = {
    val i = s.im.get(t)
    all { i.stage == "got",
      s' = if (view(s, t).upd >= i.upd) { ...s, im: s.im.set(t, noIm), last: "imSkip" }
           else { ...s, im: s.im.set(t, { ...i, stage: "go" }), last: "imCheck" } }
  }
  action imWrite(t: str): bool = {
    val i = s.im.get(t)
    all { i.stage == "go",
      s' = { ...s, im: s.im.set(t, noIm), last: "imWrite",
             q: s.q.set(t, s.q.get(t).append({ ...noW, kind: "import", puts: i.items, upd: i.upd })) } }
  }

  action act(t: str): bool = any {
    write(t), move(t), erase(t), open(t), crash(t), land(t), land(t),
    bkStart(t), bkList(t), bkRead(t), bkPush(t), bkFail(t), imGet(t), imCheck(t), imWrite(t)
  }
  action step = { nondet t = oneOf(TABS) act(t) }
  // iPad のタブ 1 つだけ（ふだんの使い方）
  action stepOne = act("t1")
  // 端末 2 つ、それぞれタブ 1 つ
  action stepTwoDevices = { nondet t = oneOf(Set("t1", "t3")) act(t) }

  // ---------- 性質 ----------
  pure def places(m: Model): Set[int] =
    DISKS.map(d => m.disk.get(d).items).flatten()
      .union(TABS.map(t => m.doc.get(t).items).flatten())
      .union(TABS.map(t => m.q.get(t).foldl(Set(), (a, w) => a.union(w.puts))).flatten())
      .union(m.hist).union(m.copies)
  // K1: 一度手元に保存され、人が消していない線は、どこかに残っている
  val keptSomewhere = s.landed.filter(e => not(s.erased.contains(e / 10))).forall(e => ids(places(s)).contains(e / 10))
  // K1v: しかも、動かした・色を変えた後の版が残っている（同じ線を 2 つのタブで変えたときは後が勝つので、その構成では見ない）
  val latestKept = s.landed.filter(e => not(s.erased.contains(e / 10))).forall(e => places(s).exists(p => p / 10 == e / 10 and p >= e))
  // K2: 開いたノートの画面に、保存待ちの線・消しゴムも反映されている
  val screenIsTrue = not(s.ghost)
  // K3: 送り終わっていて、もう送るものが無いと判断する状態なら、repo の中身は手元の中身と同じ
  val sentIsSent = DISKS.forall(d => {
    val k = s.disk.get(d)
    val quiet = tabsOf(d).forall(t => s.q.get(t).length() == 0 and s.bk.get(t).stage == "idle")
    (quiet and k.upd > 0 and k.st == k.upd and s.head.upd == k.upd) implies k.items == s.head.items
  })
  // K4: 何も書いていない端末が、repo の新しい内容を古い内容で置き換えない
  val headNotReverted = not(s.stale)

  // K5: 読み込みが、手元の新しい内容を古い内容で置き換えない
  val importNotOlder = not(s.older)

  // 到達の確認（検査が空回りしていないか）: 2 回以上送れた、読み込みが終わった
  val pushedOnce = s.head.ver < 2
  val neverImported = s.disk.get("mac").upd == 0

  pure def start(f: Fix): Model = {
    f: f,
    disk: DISKS.mapBy(d => if (d == "pad") { upd: 1, items: Set(), st: -1 } else { upd: 0, items: Set(), st: -1 }),
    doc: TABS.mapBy(t => if (t == "t1") { open: true, upd: 1, items: Set() } else noDoc),
    q: TABS.mapBy(_ => List()), bk: TABS.mapBy(_ => noBk), im: TABS.mapBy(_ => noIm), cache: TABS.mapBy(_ => Set()),
    head: { ver: 0, upd: 0, items: Set() }, hist: Set(), copies: Set(),
    clock: 1, nextId: 1, nEdit: 0, nCrash: 0, nFail: 0, landed: Set(), erased: Set(), ghost: false, stale: false, older: false, last: "init"
  }
  pure val ALL: Fix = { atomic: true, overlay: true, fromStore: true, byContent: true, noStale: true, inTx: true, snap: true, noWait: true, keepCopy: true }
  pure val NONE: Fix = { atomic: false, overlay: false, fromStore: false, byContent: false, noStale: false, inTx: false, snap: false, noWait: false, keepCopy: false }
  action initBefore = s' = start(NONE)
  action initAfter = s' = start(ALL)
  action mutAtomic = s' = start({ ...ALL, atomic: false })
  action mutOverlay = s' = start({ ...ALL, overlay: false })
  action mutFromStore = s' = start({ ...ALL, fromStore: false })
  action mutByContent = s' = start({ ...ALL, byContent: false })
  action mutNoStale = s' = start({ ...ALL, noStale: false })
  action mutInTx = s' = start({ ...ALL, inTx: false })
  action mutSnap = s' = start({ ...ALL, snap: false })
  action mutKeepCopy = s' = start({ ...ALL, keepCopy: false })
}
