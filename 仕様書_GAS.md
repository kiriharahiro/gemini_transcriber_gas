# 📋 Gemini Voice Studio Web (GAS版) システム仕様書

本ドキュメントは、Google Apps Script (GAS) 上で稼働する完全クラウド型 文字起こし＆議事録自動生成システム **`gemini_transcriber_gas`** のシステム構成、機能仕様、データ定義、およびセキュリティ仕様をまとめたものです。

---

## 1. 基本情報

| 項目 | 内容 |
| :--- | :--- |
| **システム名称** | Gemini Voice Studio Web (`gemini_transcriber_gas`) |
| **実行基盤** | Google Apps Script (V8 ランタイム / Asia/Tokyo) |
| **既定 AI モデル** | `gemini-3.1-pro-preview`（設定・選択により変更可能） |
| **構成ファイル** | [`Code.js`](Code.js) / [`index.html`](index.html) / [`appsscript.json`](appsscript.json) |
| **アクセス制御** | `executeAs: "USER_ACCESSING"` / `access: "MYSELF"`（プライベート運用） |
| **OAuth スコープ** | `https://www.googleapis.com/auth/drive`<br>`https://www.googleapis.com/auth/script.external_request` |

---

## 2. システムアーキテクチャ ＆ 処理フロー

本システムは、**① スマホ／PC向け Web アプリモード** と **② Google Drive 待機フォルダ定時監視モード** の2つの実行経路を持ち、ファイルサイズに応じて処理方式を自動で切り替えます。

```mermaid
flowchart TD
    A[音声・動画ファイル入力<br>Webアプリ選択 / readyTranscribe配置] --> B{サイズ判定<br>16MB超か?}
    B -->|16MB以下| C[通常一括アップロード<br>uploadToGeminiFileApi]
    B -->|16MB超| D[16MB分割＋3段階ジョブリレー<br>startRelayJob]
    D --> D1[Stage 1: UPLOAD<br>Drive REST Range取得 → 16MB分割送信]
    D1 --> D2[Stage 2: TRANSCRIBE<br>文字起こし・整文生成]
    D2 --> D3[Stage 3: SUMMARIZE<br>議事録・要約タイトル生成]
    C --> E[Gemini 文字起こし＆議事録生成]
    D3 --> F[完了処理<br>日時_要約フォルダへ整理・元ファイル移動]
    E --> F
    F --> G[スプレッドシート log シートへ記録]
    F --> H[Gemini 一時ファイル削除]
```

---

## 3. 主要機能仕様

### 3.1 定数・しきい値仕様（[`Code.js`](Code.js#L17-L24)）

| 定数名 | 設定値 | 役割 |
| :--- | :--- | :--- |
| `DEFAULT_MODEL` | `gemini-3.1-pro-preview` | 既定の Gemini モデル |
| `FALLBACK_MODELS` | `gemini-3.1-pro-preview` → `gemini-pro-latest` → `gemini-3.8-flash` → `gemini-flash-latest` | 推論・要約エラー時の自動フォールバック順 |
| `DEFAULT_WATCH_FOLDER_PATH` | `Work/voiceTranscribe/readyTranscribe` | 自動監視時の既定フォルダパス |
| `MAX_GAS_FILE_BYTES` | `50 * 1024 * 1024` (50MB) | GAS 上限目安定数 |
| `DIRECT_SYNC_LIMIT_BYTES` | `16 * 1024 * 1024` (16MB) | 通常一括送信の上限（超過時は分割リレーへ自動切替） |
| `CHUNK_SIZE_BYTES` | `16 * 1024 * 1024` (16MB) | Drive REST Range 読込および Gemini Resumable Upload のチャンク単位 |
| `TRIGGER_TIME_BUDGET_MS` | `190 * 1000` (190秒) | GAS 6分実行制限に対する安全時間枠（超過前に次トリガーへ持ち越し） |
| `RELAY_JOB_PROP_KEY` | `RELAY_JOB_STATE` | リレージョブ状態を保持するスクリプトプロパティキー |

### 3.2 待機フォルダ自動監視（時間主導トリガー）
* **監視関数**: `autoTranscribeWatchFolder()`
* **登録 / 解除関数**: `setupAutoTranscribeTrigger()`（重複削除後に **10分おき** トリガーを登録）/ `removeAutoTranscribeTriggers()`（既存トリガー全削除）
* **排他制御**: `LockService.getScriptLock()`（`tryLock(1000)`）により多重実行を防止。
* **対象メディア判定**: `isSupportedMediaFilename()` で音声・動画ファイルを判定。
* **フォルダ整理**:
  * 完了時：`完了` フォルダ配下に **`日時_内容要約`** フォルダを作成し、成果物と元ファイルを移動。
  * エラー時：`エラー` フォルダへ `<ベース名>_error.txt` と元ファイルを隔離移動。

### 3.3 16MB 分割アップロード ＋ 3段階ジョブリレー（16MB超対応）
* **目的**: GAS のメモリ制限（`blob.getBytes()` によるメモリ不足）および 6分実行時間制限を回避するため、16MB を超えるファイルを3段階に分けて一時トリガー（`processRelayJob`）でリレー実行します。
* **Stage 1 (`UPLOAD`)**: `ScriptApp.getOAuthToken()` と Drive REST API（`Range` ヘッダ）を用いて 16MB 単位で読み込み、Gemini Resumable Upload へ分割送信。時間予算（190秒）に近づいた場合は状態を `RELAY_JOB_STATE` に保存し、`scheduleRelayTrigger()` で後続トリガーを自動予約。
* **Stage 2 (`TRANSCRIBE`)**: Gemini 側ファイル状態が `ACTIVE` になるまで待機（`PROCESSING` の場合は15秒後に再トリガー）後、文字起こし・整文を実行し Drive へ保存。通常フローでも `PROCESSING` 時は `waitForGeminiFileActive()` で最大30秒待機。
* **Stage 3 (`SUMMARIZE`)**: 文字起こしテキストから要約タイトルと Markdown 議事録を生成（`generateContentWithGemini()` による自動フォールバック対応）し、`finishRelayJobCleanup()` で成果物整理・Gemini 一時ファイル削除・`log` シート記録を実施。
* **失敗時の PC 版案内**: エラー発生時は `buildPcFallbackGuide()` により原因と Windows PC 版（`gemini_audio_transcriber`）へのフォールバック案内を出力。

### 3.4 出力ファイル仕様
処理完了時、`日時_内容要約` フォルダ内に以下のファイルが保存・移動されます：
* **`<元ファイル名>_議事録.md`**: 要約・決定事項・主要議題・ToDo・チャプター目次
* **`<元ファイル名>_文字起こし.txt`**: タイムスタンプ・話者付きの全文
* **`<元ファイル名>_整文.txt`**: フィラー除去・整形済みテキスト
* **元音声・動画ファイル**: 処理完了後に同フォルダへ移動

---

## 4. データ定義（`PropertiesService` ＆ スプレッドシート `log` シート）

### 4.1 スクリプトプロパティ一覧
| プロパティキー | 必須 | 用途・既定値 |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | 必須 | Gemini API キー（Web UI またはスクリプトプロパティから登録） |
| `WATCH_FOLDER_ID` | 任意 | 監視対象フォルダの Google Drive ID（指定時は `WATCH_FOLDER_PATH` より優先） |
| `WATCH_FOLDER_PATH` | 任意 | 監視対象フォルダのパス（未設定時は `Work/voiceTranscribe/readyTranscribe`） |
| `AUTO_MODEL_NAME` | 任意 | 自動監視時の使用モデル（未設定時は `gemini-3.1-pro-preview`） |
| `AUTO_CUSTOM_INSTRUCTIONS` | 任意 | 自動監視時のカスタム指示（専門用語・固有名詞等） |
| `RELAY_JOB_STATE` | 自動管理 | 3段階ジョブリレーの進捗状態（JSON） |

### 4.2 スプレッドシート `log` シート `fieldList`
コンテナバインドされたスプレッドシートが存在する場合、`getOrCreateLogSheet()` / `writeSheetLog()` により `log` シートを自動作成して履歴を追記します。

| No | column | 列名 | 説明 |
| :---: | :---: | :--- | :--- |
| 1 | A | ファイル名 | 処理対象の音声・動画ファイル名 |
| 2 | B | サイズ(MB) | ファイルサイズ（MB、小数第1位） |
| 3 | C | ファイル日時 | 元ファイルの最終更新日時（`yyyy/MM/dd HH:mm:ss`） |
| 4 | D | 処理開始 | 処理開始日時（JST） |
| 5 | E | 処理終了 | 処理終了日時（JST） |
| 6 | F | 処理結果 | `成功` または `エラー: ...` |
| 7 | G | 処理方式 | `自動監視` / `3段階リレー` 等 |
| 8 | H | source URL | 元ファイルの Google Drive URL |
| 9 | I | 成果物フォルダ URL | 出力先フォルダ（またはエラーフォルダ）の URL |

---

## 5. セキュリティ ＆ 堅牢性仕様
* **秘密情報の分離**: API キーおよびフォルダ ID 等はコード内に一切ハードコードせず、`PropertiesService.getScriptProperties()` で管理。Web UI の入力欄は `type="password"` で伏字化。
* **アクセス制限**: `appsscript.json` にて `executeAs: "USER_ACCESSING"`・`access: "MYSELF"` を指定し、所有者本人以外からの実行を遮断。
* **排他制御**: `autoTranscribeWatchFolder` および `processRelayJob` の双方で `LockService.getScriptLock()` によるロックを取得し、トリガー重複実行による二重処理・データ競合を防止。
* **一時データのクリーンアップ**: 処理完了時およびエラー時に `deleteGeminiFile()` を呼び出し、Gemini サーバー側の一時ファイルを削除。
