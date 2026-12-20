# 📱 Gemini Voice Studio Web (`gemini_transcriber_gas` / GAS 完全クラウド版)

**Google Apps Script (GAS) 上で24時間動く、PC電源不要の完全クラウド型文字起こし＆議事録アプリです。**  
スマホ・Chromebook からの操作や、Google Drive の `readyTranscribe` フォルダへの `.mp3` アップロードをトリガーにした自動文字起こしに特化しています（既定モデル：`gemini-3.1-pro-preview`）。

---

## 🔄 姉妹アプリ（`gemini_audio_transcriber`）との違い

| 項目 | 本アプリ：`gemini_transcriber_gas` (GASクラウド版) | `gemini_audio_transcriber` (PC版) |
| :--- | :--- | :--- |
| **動作環境** | **Google クラウド**（PC電源不要・スマホ/Chromebook可） | **Windows PC**（Python + FFmpeg） |
| **得意な用途** | **外出先スマホの `.mp3`・1時間以内程度の音声** | **数GBの動画（.mp4/.mkv）・超長尺録音（1〜4時間）** |
| **実行時間制限** | **1推論あたり6分制限**（16MB分割＋3段階リレー対応） | **なし**（何時間かかっても完了まで待機） |
| **主な機能** | スマホWebUI / 10分定時監視 (`autoTranscribeWatchFolder`) / **`log`シート記録** / **`日時_要約`フォルダ自動整理** | GUI / Web版 / 定時監視 (`watch_transcribe.py`) / **SRT字幕生成** |

👉 **迷ったときの使い分け**：外出先のスマホ録音（`.mp3`）や軽量音声は本アプリ（`gemini_transcriber_gas`）、大容量動画や超長尺で GAS が6分制限になった場合は PC版（`gemini_audio_transcriber`）をお使いください。

---

## 🌟 特徴・メリット

1. **PCの電源不要・スマホだけで完結**
   - Google のクラウド上で稼働するため、外出先からスマホで `.mp3` を Google Drive に上げるだけで自動処理されます。
2. **50MB超対応「16MB分割アップロード ＋ 3段階ジョブリレー」**
   - 16MB超のファイルは Drive API から 16MB ずつ分割ストリーミングし、アップロード → 文字起こし → 議事録生成をトリガーでリレー実行します。
3. **`日時_内容要約` フォルダへの自動整理 ＆ `log` シート記録**
   - 完了時は `20241112_1327_〇〇会議` のようなフォルダを自動作成して、議事録・文字起こし・整文・元ファイルのすべてを格納・移動し、スプレッドシートの `log` シートへ履歴を記録します。
4. **Google Drive 内ファイルは通信量 0MB**
   - ドライブ内のファイルをクラウド間で直接 Gemini API へ渡すため、スマホの通信量を消費しません。

---

## ⚙️ 自動監視・トリガー仕様

| 項目 | 仕様・設定内容 |
| :--- | :--- |
| **監視用関数** | `autoTranscribeWatchFolder`（既定 10分おき実行） |
| **トリガー登録 / 解除** | `setupAutoTranscribeTrigger` で既存重複を削除して 10分おきトリガーを登録 / `removeAutoTranscribeTriggers` で解除 |
| **監視フォルダ** | 既定パス `Work/voiceTranscribe/readyTranscribe`（スクリプトプロパティ `WATCH_FOLDER_ID` / `WATCH_FOLDER_PATH` で上書き可能） |
| **必須前提条件** | スクリプトプロパティ `GEMINI_API_KEY` が設定されていること（未設定時は安全にスキップ） |
| **大容量リレートリガー** | `processRelayJob` は処理中に `scheduleRelayTrigger` が一時トリガーを自動予約するため、**手動設定不要** |

---

## 📁 ファイル構成

```text
gemini_transcriber_gas/
├── Code.js                              # バックエンド GAS スクリプト (Google Drive & Gemini 連携)
├── index.html                           # モバイル最適化 フロントエンド UI (HTML/CSS/JS)
├── appsscript.json                      # GAS マニフェスト設定
├── 仕様書_GAS.md                        # システム仕様書・fieldList・リレー処理仕様
├── 操作手順書_GAS.md                    # 3分で導入できるセットアップ＆操作マニュアル
├── セキュリティ監査チェックリスト_GAS.md # セキュリティ監査チェックリスト ＆ 監査ログ
└── README.md                            # 本ドキュメント
```
