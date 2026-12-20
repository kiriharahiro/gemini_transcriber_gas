# 🛡️ Gemini Voice Studio Web (GAS版) セキュリティ監査チェックリスト ＆ 監査ログ

本ドキュメントは、[`gemini_transcriber_gas`](README.md) における秘密情報保護・アクセス制御・排他制御・データ保護を確認するためのセキュリティ監査チェックリスト、および実施済み監査ログです。

---

## 📋 セキュリティ監査チェックリスト

### 1. 機密情報・ハードコードの分離
- [ ] コード内（`Code.js` / `index.html` / `appsscript.json`）に Gemini API キー（`AIza...` 等）がハードコードされていないこと
- [ ] 本番スプレッドシート ID や特定の Google Drive フォルダ ID、個人メールアドレス等がハードコードされていないこと
- [ ] API キーは `PropertiesService.getScriptProperties()`（キー：`GEMINI_API_KEY`）経由で保存・取得していること
- [ ] 画面上の API キー入力欄が伏字（`<input type="password">`）になっており、保存済みキーの平文表示・再露出をしないこと

### 2. アクセス権限・公開範囲の制御
- [ ] `appsscript.json` の `webapp.access` が `"MYSELF"`（自分のみ）に設定されていること
- [ ] `appsscript.json` の `webapp.executeAs` が `"USER_ACCESSING"` に設定されていること
- [ ] `oauthScopes` が必要最小限のスコープ（`drive` / `script.external_request`）に限定されていること

### 3. 排他制御・リレー状態の保全
- [ ] 定時監視関数 `autoTranscribeWatchFolder()` に `LockService.getScriptLock()` が実装され、トリガー重複実行を防止していること
- [ ] リレー処理関数 `processRelayJob()` に `LockService.getScriptLock()` が実装され、同時書き込み・二重処理を防いでいること
- [ ] 長時間・大容量ジョブの進捗状態が `PropertiesService`（`RELAY_JOB_STATE`）に永続化され、途中中断や時間枠持ち越し時も状態を失わないこと

### 4. 一時データ・プライバシー保護
- [ ] 処理完了後およびエラー発生時に `deleteGeminiFile()` が呼ばれ、Gemini File API 上の一時音声ファイルが削除されること
- [ ] サンプルデータやコメント内に、実在の個人情報・会議参加者名・顧客データが含まれていないこと

---

## 📝 監査実施ログ

## [2026-11-24 09:52] セキュリティ監査ログ（初期構築・16MB閾値改修後）
- **監査対象**: `Code.js`, `index.html`, `appsscript.json`
- **監査結果**: ✅ 合格
- [x] **機密情報・ハードコードの分離**: 確認完了（`AIza` は `index.html` L718 の `placeholder="AIzaSy..."` のみ。API キー・フォルダ ID・`RELAY_JOB_STATE` はすべて `PropertiesService.getScriptProperties()` で管理、メールアドレスやスプレッドシート ID のハードコードなし）
- [x] **伏字入力・露出防止**: 確認完了（`index.html` L718 で `type="password"` を使用）
- [x] **アクセス権限の制限**: 確認完了（`appsscript.json` にて `"executeAs": "USER_ACCESSING"`, `"access": "MYSELF"` を確認）
- [x] **排他制御の実装**: 確認完了（`Code.js` L737 `autoTranscribeWatchFolder` および L1038 `processRelayJob` の双方で `LockService.getScriptLock()` を実装済み）
- [x] **ジョブ状態保全・一時ファイル削除**: 確認完了（`RELAY_JOB_STATE` による状態永続化および `deleteGeminiFile()` によるクリーンアップを確認）
- **監査担当**: AI Antigravity / **確認者**: kiri

## [2026-12-20 18:30] セキュリティ監査ログ（Geminiモデル適合調整・5段階テスト・.gitignore整備後）
- **監査対象**: `Code.js`, `index.html`, `appsscript.json`, `.gitignore`, `仕様書_GAS.md`
- **監査結果**: ✅ 合格（5段階テスト全合格）
- [x] **機密情報・ハードコードの分離**: 確認完了（`AIza` は `index.html` の `placeholder="AIzaSy..."` のみ。APIキー・フォルダID・`RELAY_JOB_STATE` はすべて `PropertiesService.getScriptProperties()` で管理、実スプレッドシートID・メールアドレスのハードコードなし）
- [x] **伏字入力・露出防止**: 確認完了（`index.html` で `type="password" id="inputApiKey"` を使用）
- [x] **アクセス権限・スコープ最小化**: 確認完了（`appsscript.json` にて `"executeAs": "USER_ACCESSING"`, `"access": "MYSELF"`, 最小OAuthスコープを確認）
- [x] **排他制御の実装**: 確認完了（`autoTranscribeWatchFolder()` および `processRelayJob()` の双方で `LockService.getScriptLock()` を実装済み）
- [x] **ジョブ状態保全・一時ファイル削除**: 確認完了（`RELAY_JOB_STATE` による状態永続化および `deleteGeminiFile()` によるクリーンアップを確認）
- [x] **`.gitignore` による漏洩防止**: 確認完了（`.clasp.json`, `.env`, `*.csv`, `.agents/`, `brain/` 等の除外設定を追加）
- [x] **Gemini モデル適合・フォールバック**: 確認完了（`gemini-3.1-pro-preview`, `gemini-pro-latest`, `gemini-3.8-flash`, `gemini-flash-latest` の統一および Stage 3 自動フォールバック対応）
- **監査担当**: AI Antigravity / **確認者**: kiri
