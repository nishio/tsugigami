## このリポジトリの目的

nishio が iPad + Apple Pencil で毎日使う手書きノートを、Web 技術(PWA)で自作する。Notability の置き換えが当面の目標。
あわせて、開発過程で得た知見(設計判断、Safari / iPadOS の挙動、実機で測った値、失敗と後悔)を LLM が育てる wiki に蓄積する。wiki の設計思想は Karpathy の「LLM Wiki」パターン(生ソースは不変、wiki は LLM が書く、このファイルがスキーマ)に従う。

名前の由来: 継ぎ紙(つぎがみ)。A4 を縦に継ぎ足して 1 本の帳面にし、必要な箇所だけ右へ紙を継ぎ足せる、という設計をそのまま表す。

## ディレクトリ構成

```
.
├── CLAUDE.md            このファイル(スキーマ兼開発ルール)
├── README.md            利用者向けの説明
├── index.html, src/     アプリ本体(TypeScript + Vite、フレームワークなし)
├── public/              manifest、アイコン(Service Worker はビルド時に生成)
├── tests/               Vitest の単体テスト
├── tools/               アイコン生成、線の計測(wobble.py)、Mac での線の欠けの検査(cg-stroke-check)、バックアップ先の repo で動いた線を数える(moved-stroke-check.mjs)、lab への実験の送信(lab.mjs)
├── experiments/         lab(iPad 上の実験機)に送る実験スクリプト
├── spike/               本体に入る前の実験コード(書き味テストなど)。参照用に残す
├── raw/                 一次資料(不変)。nishio の発言、実機での計測結果、外部記事のクリップ
└── wiki/                LLM 管理レイヤ
    ├── index.md         全ページのカタログ
    ├── log.md           時系列の作業ログ(append-only)
    ├── overview.md      tsugigami の全体像と現在地
    ├── requirements.md  要件(nishio の発言から合成)
    ├── concepts/        概念(継ぎ紙モデル、手のひら判定、描画遅延、…)
    ├── decisions/       設計判断。1 判断 1 ページ。何を選び、何を捨て、なぜか
    ├── findings/        開発中に分かった事実。ブラウザの挙動、計測値、ハマりどころ
    └── themes/          横断的な考察(Kozaneba との関係、繰り返し出る課題、後悔)
```

## 各レイヤの責務

**raw/**
- 一次資料。LLM は追加はしてよいが、追加後は変更しない。
- nishio の要望・感想は、会話から**発言をそのまま**写して `raw/YYYY-MM-DD_<内容>.md` に置く。要約や解釈は wiki 側でやる。
- 実機での計測結果やスクリーンショットもここに置く(`raw/YYYY-MM-DD_<内容>.md`、画像は `raw/assets/`)。
- ファイル名は内容を表す名前にする。wiki から参照した後にリネームしない。

**wiki/**
- LLM がすべて書く。nishio は読んで指摘する。
- リンクは Obsidian 互換の相対パス `[表示名](../concepts/継ぎ紙モデル.md)`。コードへの参照は `../../src/xxx.ts` のような相対パス。
- ページ冒頭に YAML frontmatter:
  ```
  ---
  title: <ページタイトル>
  type: overview | requirements | concept | decision | finding | theme | meta
  created: YYYY-MM-DD
  updated: YYYY-MM-DD
  status: (decision のみ) adopted | superseded | proposed
  confidence: (finding のみ) 実機で確認 | 自動テストで確認 | 文書・仕様による | 未確認
  sources:
    - raw/...
  ---
  ```
- ページ末尾に「Sources」セクションを置き、根拠(raw/、コード、コミット、外部 URL)を列挙する。
- **確度を書き分ける。** 実機で確かめたこと、テストで確かめたこと、仕様や記憶に基づく推測を混ぜない。推測は推測と書く。iPad 実機での確認は nishio にしかできないので、未確認の主張は `confidence: 未確認` にして、確認されたら更新する。

## ワークフロー

### Develop(開発しながら記録する)
開発作業の中で次のどれかが起きたら、その作業の区切り(コミット前)で wiki に反映する:
- 設計の選択肢を比べて一つを選んだ → `decisions/` に 1 ページ。却下した案と理由も書く。後で覆したら `status: superseded` にして新しい判断ページへリンク。
- ブラウザ / OS / ライブラリの挙動で、知らなかった・予想と違ったことが分かった → `findings/`。
- 実装の中心になる考え方が固まった → `concepts/`。対応するコードへのリンクを付ける。
- 同じ種類の問題が 2 回以上出た、やり直しを後悔した → `themes/`。
- そのうえで `wiki/index.md` を更新し、`wiki/log.md` に `## [YYYY-MM-DD] develop | <主題>` で 3〜5 行を追記する。
- 「コードを読めば分かること」は wiki に書き写さない。書くのは**なぜそうしたか**と**やってみて分かったこと**。

### Ingest(一次資料の取り込み)
nishio のフィードバック(実機の感想、要望、不満)や外部資料が来たら:
1. `raw/` に保存(発言はそのまま)。
2. 要点を nishio に短く返す。
3. requirements / decisions / findings / concepts の関連ページを更新。既存の記述と食い違うときは、古い主張を消さずに、日付つきの訂正を足す(何がいつ変わったかを残す)。
4. `wiki/index.md` を更新、`wiki/log.md` に `## [YYYY-MM-DD] ingest | <ソース名>`。

### Query(問い合わせ)
1. `wiki/index.md` から関連ページを特定して読み、必要ならコードを一次参照する。
2. 回答に参照ページへのリンクを含める。
3. 価値ある合成は wiki のページにして収める(**file back**。Karpathy の "good answers can be filed back into the wiki as new pages")。会話に長い分析を返したら、提案で止めず、その答えをページにする。nishio が「file back」と言ったらこれ。
4. `wiki/log.md` に `## [YYYY-MM-DD] query | <問い>`。

### Lint
依頼されたら(照合)、wiki とコード・外の現実(issue、repo)の食い違い、古い主張、孤立ページ、未確認のまま放置された finding を洗い出し、提案で止めずに直接直して commit する。元の記述は消さず、日付つきで追記する。`## [YYYY-MM-DD] lint`。

## 開発ルール

- コマンド: `npm run dev`(開発サーバ)、`npm test`(Vitest)、`npm run build`(型検査 + ビルド)、`npm run e2e`(Playwright)。
- main へ push すると GitHub Actions が GitHub Pages(https://nishio.github.io/tsugigami/)へ公開する。
  - AI は、main に入れた後(PR の merge でも、wiki だけの push でも)、公開の実行が通ったこと(`gh run list --branch main`)と、公開先の `version.json` の commit がその commit になったことを見てから報告する。落ちたら理由を読む。2026-12-31 に、PR を入れた直後の公開が単体テストで 3 回落ち、別の push の公開も落ちたまま回し直されなかった。
- PR を出すと GitHub Actions が `npm test` を回す(`.github/workflows/test.yml`)。型検査とビルド(`npm run build`)、e2e は回さない。手元で通っても GitHub の実行環境でだけ落ちるテストがあった(`wiki/findings/偽の時計を進める回数で打ち切るテストはGitHubの実行環境で落ちる.md`)ので、AI は PR を出したら、このチェックの結果を見てから nishio に報告する。
- **書いたものを失わないことが最優先。** 保存形式を変えるときは移行処理とテストを必ず付ける。IndexedDB のスキーマバージョンを上げずに形を変えない。
  - 守りの全体像は `wiki/concepts/書いたものを守る層.md`。保存の失敗を黙って捨てない(Store の列は成功するまで再試行する)。
  - GitHub の repo にあるファイルの形(`notes/<id>/note.json`、`p0001.json`)を変えるときも、古い形を読めるようにしておく(repo の履歴が戻し先になるため)。
  - 自動バックアップで、手元に無いノートのファイルを消す変更をしない。
- GitHub のトークンをコミット・ログ・wiki に書かない。本物の GitHub での確認は `GH_REAL_REPO=nishio/tsugigami-notes GH_REAL_TOKEN=$(gh auth token) npx playwright test github-real`(確認に使ったノートは最後に消す)。
- 起動時の案内画面、勧誘、使わない機能を入れない(Notability から離れる理由そのもの)。
- 描画のホットパス(pointermove → 描画)に、フレームワーク、DOM 更新、同期的な重い処理を挟まない。
- 実機でしか分からないこと(書き味、遅延、手のひら判定)は、自動テストで確かめたふりをしない。
- iPad の Safari で確かめたいことは **lab** に頼む: nishio が iPad で `https://nishio.github.io/tsugigami/?lab=1` を開いておき、AI は `lab` を使うスクリプト(async 関数の本文。API は `src/lab/api.ts`)を `experiments/` に書いて `node tools/lab.mjs run experiments/<name>.js` で送る。結果は `lab-results/<id>/`(git に入れない。残す価値のあるものは `raw/` に写す)。詳細は `wiki/decisions/2026-10-28_iPad自身を実験機にする.md`。

## 関連

- Kozaneba の設計知識は別リポジトリ「Kozaneba の開発記録（非公開）」(Kozaneba の LLM Wiki)にある。tsugigami の知見のうち Kozaneba の設計に効くもの(1 次元と 2 次元の整理軸など)は `wiki/themes/` に書き、必要なら向こうの wiki にも反映を提案する。
