---
title: 合成した PointerEvent でペン入力をテストする
type: finding
confidence: 自動テストで確認
created: 2026-10-27
updated: 2026-12-30
sources:
  - e2e/app.spec.ts
---

# 合成した PointerEvent でペン入力をテストする

Playwright のマウス・タッチ操作では `pointerType: 'pen'` を出せないので、`new PointerEvent('pointerdown', { pointerType: 'pen', pressure, ... })` をステージに直接 `dispatchEvent` して書く操作を再現している([e2e/app.spec.ts](../../e2e/app.spec.ts))。

分かったこと:

- WebKit(Playwright 同梱の WebKit 27.2)と Chromium の両方で、合成した pen / touch の PointerEvent がアプリの処理に届く。描く・消す・投げ縄・変形・手のひら判定・指スクロールが自動テストで回る。
- 合成イベントでは `getCoalescedEvents()` が空を返す前提でコードを書いた(空なら元のイベントだけを使う)。`setPointerCapture` は実在しないポインタ id で例外になりうるので try で包んだ。
- **これで確かめられるのはロジックだけ。** 書き味、遅延、本物の Pencil の筆圧・ホバー、手のひらの実際の触れ方は分からない([実機でしか分からないこと](../themes/実機でしか分からないこと.md))。
- iPad 相当の画面(834 × 1194、画素比 2)で撮ったスクリーンショットで、紙・方眼・マーカーがインクの下に来ること・選択枠とメニューを目視で確認した。

## テストを書くときの落とし穴(2026-12-30 追記)

- **`toHaveText` は、隠れている要素の文字にも一致する。** 画面下の知らせ(`#toast`)は、消えても文字が残る。「GitHub へ送りました」を 2 回待つテストで、2 回目が、送り終わる前に 1 回目の文字で通っていた。WebKit では遅さで偶然通り、Chromium で落ちて分かった。2 回目を待つ前に文字を消す(`e2e/keep.spec.ts` の `sendNow`)。
- **ペンの直後の指は、手のひらとして無視される(500ms)。** ペンで書いた直後にピンチを流すテストは、間を空けないと何も起きない。アプリの仕様どおりで、テストの側の間違い。

## Sources

- [e2e/app.spec.ts](../../e2e/app.spec.ts), [playwright.config.ts](../../playwright.config.ts)
