/**
 * Code.js
 * Gemini Voice Studio Web (GAS 完全クラウド版)
 * - スマホ対応 Web アプリケーション (iOS / Android レスポンシブ)
 * - Google Drive 内の音声・動画ファイル (.mp3, .mp4, .m4a等) を直接参照
 * - スマホからの再アップロード一切不要 (通信量0MBでクラウド間直接解析)
 * - Google Gen AI File API + Gemini 最新モデルによる超高精度文字起こし & 議事録自動作成
 * - 結果を Google Drive 内に Markdown / TXT として自動保存
 * 
 * コーディング規約準拠:
 * - var 完全禁止 / const 原則化 / let 限定使用
 * - console.log 徹底 (Logger.log 禁止)
 * - V8 モダン構文 (テンプレート文字列、アロー関数、分割代入)
 * - 末尾セミコロン必須
 */

const APP_TITLE = "Gemini Voice Studio Web";
const DEFAULT_MODEL = "gemini-3.1-pro-preview";
const FALLBACK_MODELS = [
  "gemini-3.1-pro-preview",
  "gemini-pro-latest",
  "gemini-3.8-flash",
  "gemini-flash-latest"
];
const DEFAULT_WATCH_FOLDER_PATH = "Work/voiceTranscribe/readyTranscribe";
const MAX_GAS_FILE_BYTES = 50 * 1024 * 1024;
const DIRECT_SYNC_LIMIT_BYTES = 16 * 1024 * 1024; // 16MB超はメモリ不足回避のため分割リレーへ回す
const CHUNK_SIZE_BYTES = 16 * 1024 * 1024; // 16MB (Gemini Resumable Upload 8MB倍数要件準拠)
const TRIGGER_TIME_BUDGET_MS = 190 * 1000;
const RELAY_JOB_PROP_KEY = "RELAY_JOB_STATE";

/**
 * Web アプリケーションのエントリポイント
 * @param {Object} e リクエストパラメータ
 * @returns {HtmlOutput} HTML ページ
 */
function doGet(e) {
  console.log("doGet: Web アプリケーション起動");
  const template = HtmlService.createTemplateFromFile("index");
  
  return template.evaluate()
    .setTitle(APP_TITLE)
    .addMetaTag("viewport", "width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/**
 * HTML 内で外部ファイル (CSS/JS) をインクルードするためのヘルパー
 * @param {string} filename ファイル名
 * @returns {string} ファイル内容
 */
function include(filename) {
  return HtmlService.createHtmlOutputFromFile(filename).getContent();
}

/**
 * スクリプトプロパティから API キーを取得
 * @returns {string} APIキー (未設定なら空文字)
 */
function getStoredApiKey() {
  const properties = PropertiesService.getScriptProperties();
  const apiKey = properties.getProperty("GEMINI_API_KEY") || "";
  return apiKey ? apiKey.trim() : "";
}

/**
 * API キーをスクリプトプロパティに安全に保存
 * @param {string} apiKey Gemini API キー
 * @returns {Object} 処理結果
 */
function saveApiKey(apiKey) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("APIキーが入力されていません。");
  }
  const cleanKey = apiKey.trim();
  const properties = PropertiesService.getScriptProperties();
  properties.setProperty("GEMINI_API_KEY", cleanKey);
  console.log("APIキーをスクリプトプロパティに安全に保存しました。");
  return { success: true, message: "APIキーを安全に保存しました。" };
}

/**
 * API キーの接続テスト
 * @param {string} apiKey テストする API キー (省略時は保存済みのキーを使用)
 * @returns {Object} テスト結果
 */
function testApiKey(apiKey) {
  const keyToTest = (apiKey && apiKey.trim()) ? apiKey.trim() : getStoredApiKey();
  if (!keyToTest) {
    return { success: false, message: "APIキーが設定されていません。" };
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${keyToTest}`;
  try {
    const response = UrlFetchApp.fetch(url, {
      method: "get",
      muteHttpExceptions: true
    });
    const code = response.getResponseCode();
    if (code === 200) {
      const data = JSON.parse(response.getContentText());
      const models = data.models || [];
      const geminiModels = models
        .map(m => m.name.replace("models/", ""))
        .filter(name => name.includes("gemini"));
      console.log(`APIキー接続テスト成功: 利用可能モデル ${geminiModels.length} 件`);
      return {
        success: true,
        message: `APIキー認証成功！ (Geminiモデル: ${geminiModels.length}種利用可能)`,
        models: geminiModels
      };
    } else {
      const errData = JSON.parse(response.getContentText());
      const errMsg = (errData.error && errData.error.message) ? errData.error.message : response.getContentText();
      console.warn(`APIキー接続テスト失敗 (${code}): ${errMsg}`);
      return { success: false, message: `認証エラー (${code}): ${errMsg}` };
    }
  } catch (error) {
    console.error(`接続テスト例外: ${error.message}`, error);
    return { success: false, message: `通信エラー: ${error.message}` };
  }
}

/**
 * Google Drive 内の音声・動画ファイルを検索してリスト化
 * @param {string} searchQuery 検索キーワード (ファイル名の一部)
 * @returns {Array<Object>} ファイル情報一覧
 */
function getDriveMediaFiles(searchQuery) {
  console.log(`Google Drive メディア検索開始: キーワード="${searchQuery || ""}"`);
  const mediaFiles = [];
  
  // 対象の拡張子と MIME タイプ
  const mimeQueries = [
    "mimeType contains 'audio/'",
    "mimeType contains 'video/'",
    "title contains '.mp3'",
    "title contains '.m4a'",
    "title contains '.mp4'",
    "title contains '.wav'",
    "title contains '.mov'"
  ];
  
  let q = `trashed = false and (${mimeQueries.join(" or ")})`;
  if (searchQuery && searchQuery.trim()) {
    q += ` and title contains '${searchQuery.trim().replace(/'/g, "\\'")}'`;
  }

  try {
    // 直近更新された順に最大50件取得
    const files = DriveApp.searchFiles(q);
    let count = 0;
    while (files.hasNext() && count < 50) {
      const file = files.next();
      const sizeBytes = file.getSize();
      const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);
      
      // 親フォルダ名を取得
      let folderName = "マイドライブ";
      const parents = file.getParents();
      if (parents.hasNext()) {
        folderName = parents.next().getName();
      }

      mediaFiles.push({
        id: file.getId(),
        name: file.getName(),
        size: `${sizeMb} MB`,
        sizeBytes: sizeBytes,
        mimeType: file.getMimeType(),
        folderName: folderName,
        updated: Utilities.formatDate(file.getLastUpdated(), "JST", "yyyy/MM/dd HH:mm")
      });
      count++;
    }
    console.log(`Google Drive メディア検索完了: ${mediaFiles.length} 件取得`);
  } catch (error) {
    console.error(`Drive ファイル検索エラー: ${error.message}`, error);
    throw new Error(`Google Drive の検索に失敗しました: ${error.message}`);
  }

  return mediaFiles;
}

/**
 * Google Drive 上の音声・動画を Gemini で文字起こし＆議事録作成
 * (スマホからの再アップロード不要！ クラウド間で直接 Gemini に送信)
 * @param {string} fileId Google Drive のファイル ID
 * @param {Object} options 解析オプション
 * @returns {Object} 生成結果
 */
function transcribeDriveFile(fileId, options) {
  console.log(`文字起こし処理開始: fileId=${fileId}`);
  const apiKey = getStoredApiKey();
  if (!apiKey) {
    throw new Error("Gemini APIキーが設定されていません。画面右上の「設定」から登録してください。");
  }

  const startDate = new Date();
  const driveFile = DriveApp.getFileById(fileId);
  const fileName = driveFile.getName();
  const fileUpdated = driveFile.getLastUpdated();
  const sourceUrl = driveFile.getUrl();
  const parents = driveFile.getParents();
  const outFolder = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const outFolderUrl = outFolder.getUrl();
  const blob = driveFile.getBlob();
  const mimeType = blob.getContentType() || "audio/mp3";
  const sizeBytes = blob.getBytes().length;
  console.log(`対象ファイル: ${fileName} (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB, ${mimeType})`);

  let uploadedFile = null;
  try {
    // 1. Google File API へアップロード (Resumable Upload)
    uploadedFile = uploadToGeminiFileApi(blob, fileName, mimeType, apiKey);
    console.log(`Gemini File API アップロード完了: name=${uploadedFile.name}, uri=${uploadedFile.uri}`);
    if (uploadedFile.state === "PROCESSING") {
      waitForGeminiFileActive(uploadedFile.name, apiKey);
    }

    // 2. プロンプト構築
    const prompt = buildGeminiPrompt(options);
    const modelName = options.modelName || DEFAULT_MODEL;

    // 3. コンテンツ生成リクエスト実行
    console.log(`Gemini コンテンツ生成開始: モデル=${modelName}`);
    const fullText = generateContentWithGemini(uploadedFile, prompt, modelName, apiKey);
    console.log(`Gemini コンテンツ生成完了: 出力文字数=${fullText.length}文字`);

    // 4. セクションパース
    const parsed = parseGeminiOutput(fullText);

    // 5. 結果を Google Drive 内に「日時_要約タイトル」フォルダを作成して自動保存＆元ファイル移動
    const meetingFolderUrl = saveResultsToDrive(driveFile, parsed) || outFolderUrl;

    writeSheetLog({
      fileName: fileName,
      sizeBytes: sizeBytes,
      fileDate: fileUpdated,
      startDate: startDate,
      endDate: new Date(),
      result: "成功",
      mode: "通常GAS",
      sourceUrl: sourceUrl,
      outFolderUrl: meetingFolderUrl
    });

    return {
      success: true,
      fileName: fileName,
      results: parsed
    };

  } catch (err) {
    writeSheetLog({
      fileName: fileName,
      sizeBytes: sizeBytes,
      fileDate: fileUpdated,
      startDate: startDate,
      endDate: new Date(),
      result: `エラー: ${err.message}`,
      mode: "通常GAS",
      sourceUrl: sourceUrl,
      outFolderUrl: outFolderUrl
    });
    throw err;
  } finally {
    // 6. リモートファイルの完全物理消去 (残存ゼロ・セキュリティ保護)
    if (uploadedFile && uploadedFile.name) {
      deleteGeminiFile(uploadedFile.name, apiKey);
    }
  }
}

/**
 * スマホ端末から直接アップロードされたファイルを Google Drive に保存して文字起こし
 * @param {string} base64Data Base64エンコードされたファイルデータ
 * @param {string} fileName ファイル名
 * @param {string} mimeType MIMEタイプ
 * @param {Object} options 解析オプション
 * @returns {Object} 生成結果
 */
function uploadAndTranscribe(base64Data, fileName, mimeType, options) {
  console.log(`スマホ直接アップロード開始: ${fileName} (${mimeType})`);
  const apiKey = getStoredApiKey();
  if (!apiKey) {
    throw new Error("Gemini APIキーが設定されていません。設定画面から登録してください。");
  }

  // Base64 デコード
  const decodedBytes = Utilities.base64Decode(base64Data);
  const blob = Utilities.newBlob(decodedBytes, mimeType, fileName);

  // Google Drive の「Gemini_Transcribe」フォルダに保存
  const folder = getOrCreateFolder("Gemini_Transcribe");
  const driveFile = folder.createFile(blob);
  console.log(`Google Drive 保存完了: ${driveFile.getName()} (ID: ${driveFile.getId()})`);

  // ドライブ上のファイルとして文字起こしを実行
  return transcribeDriveFile(driveFile.getId(), options);
}

/**
 * Google Gen AI File API への Resumable Upload 処理
 * @param {Blob} blob アップロードするファイル Blob
 * @param {string} displayName 表示名
 * @param {string} mimeType MIME タイプ
 * @param {string} apiKey Gemini API キー
 * @returns {Object} アップロードされたファイル情報
 */
function uploadToGeminiFileApi(blob, displayName, mimeType, apiKey) {
  const bytes = blob.getBytes();
  const contentLength = bytes.length;
  console.log(`File API アップロード準備: ${displayName} (${contentLength} bytes)`);

  // Step 1: Resumable セッションの開始
  const initUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`;
  const initHeaders = {
    "X-Goog-Upload-Protocol": "resumable",
    "X-Goog-Upload-Command": "start",
    "X-Goog-Upload-Header-Content-Length": String(contentLength),
    "X-Goog-Upload-Header-Content-Type": mimeType,
    "Content-Type": "application/json"
  };

  const initResponse = UrlFetchApp.fetch(initUrl, {
    method: "post",
    headers: initHeaders,
    payload: JSON.stringify({
      file: { display_name: displayName }
    }),
    muteHttpExceptions: true
  });

  const initCode = initResponse.getResponseCode();
  if (initCode !== 200) {
    throw new Error(`File API セッション開始エラー (${initCode}): ${initResponse.getContentText()}`);
  }

  const resHeaders = initResponse.getHeaders();
  const uploadUrl = resHeaders["X-Goog-Upload-URL"] || resHeaders["x-goog-upload-url"];
  if (!uploadUrl) {
    throw new Error("Resumable アップロード URL を取得できませんでした。");
  }

  // Step 2: 実バイトの送信 & ファイナライズ
  const uploadHeaders = {
    "X-Goog-Upload-Protocol": "resumable",
    "X-Goog-Upload-Command": "upload, finalize",
    "X-Goog-Upload-Offset": "0"
  };

  const uploadResponse = UrlFetchApp.fetch(uploadUrl, {
    method: "post",
    headers: uploadHeaders,
    payload: bytes,
    muteHttpExceptions: true
  });

  const uploadCode = uploadResponse.getResponseCode();
  if (uploadCode !== 200) {
    throw new Error(`File API アップロードエラー (${uploadCode}): ${uploadResponse.getContentText()}`);
  }

  const result = JSON.parse(uploadResponse.getContentText());
  console.log("File API アップロード成功:", result);
  return result.file;
}

/**
 * Gemini File API 上のファイルが ACTIVE 状態になるまで短時間待機する
 * @param {string} fileName "files/xxxx" 形式のファイル名
 * @param {string} apiKey Gemini API キー
 */
function waitForGeminiFileActive(fileName, apiKey) {
  const maxRetries = 15;
  for (let i = 0; i < maxRetries; i++) {
    Utilities.sleep(2000);
    const resp = UrlFetchApp.fetch(
      `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${apiKey}`,
      { method: "get", muteHttpExceptions: true }
    );
    if (resp.getResponseCode() === 200) {
      const info = JSON.parse(resp.getContentText());
      if (info.state === "ACTIVE") {
        return;
      }
      if (info.state === "FAILED") {
        throw new Error("Gemini サーバー側での音声ファイル処理が失敗しました。");
      }
    }
  }
}

/**
 * Gemini File API 上の一時ファイルを物理削除
 * @param {string} fileName "files/xxxx" 形式のファイル名
 * @param {string} apiKey Gemini API キー
 */
function deleteGeminiFile(fileName, apiKey) {
  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/${fileName}?key=${apiKey}`;
    const response = UrlFetchApp.fetch(url, {
      method: "delete",
      muteHttpExceptions: true
    });
    console.log(`Gemini File API リモートファイル削除完了: ${fileName} (${response.getResponseCode()})`);
  } catch (error) {
    console.warn(`リモートファイル削除エラー (無視可): ${error.message}`);
  }
}

/**
 * Gemini によるコンテンツ生成リクエスト (自動フォールバック付き)
 * @param {Object|null} uploadedFile アップロードされたファイル情報 (テキストのみの場合は null)
 * @param {string} prompt 解析プロンプト
 * @param {string} modelName 使用モデル名
 * @param {string} apiKey Gemini API キー
 * @returns {string} 生成された全文テキスト
 */
function generateContentWithGemini(uploadedFile, prompt, modelName, apiKey) {
  const primaryModel = (modelName || DEFAULT_MODEL).trim();
  const candidateModels = [primaryModel];
  for (const fb of FALLBACK_MODELS) {
    if (!candidateModels.includes(fb)) {
      candidateModels.push(fb);
    }
  }

  let lastError = null;

  for (const mName of candidateModels) {
    try {
      console.log(`Gemini 生成試行中: モデル=${mName}`);
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${mName}:generateContent?key=${apiKey}`;

      const parts = [];
      if (uploadedFile && uploadedFile.uri) {
        parts.push({
          file_data: {
            mime_type: uploadedFile.mimeType,
            file_uri: uploadedFile.uri
          }
        });
      }
      parts.push({ text: prompt });

      const payload = {
        contents: [{ parts: parts }],
        generationConfig: {
          temperature: 0.2
        }
      };

      const response = UrlFetchApp.fetch(url, {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify(payload),
        muteHttpExceptions: true
      });

      const code = response.getResponseCode();
      if (code === 200) {
        const data = JSON.parse(response.getContentText());
        const candidates = data.candidates || [];
        if (candidates.length > 0 && candidates[0].content && candidates[0].content.parts) {
          const text = candidates[0].content.parts.map(p => p.text || "").join("");
          if (text.trim()) {
            console.log(`モデル ${mName} で生成成功！`);
            return text;
          }
        }
      } else {
        const errText = response.getContentText();
        console.warn(`モデル ${mName} 呼び出しエラー (${code}): ${errText.substring(0, 200)}`);
        lastError = new Error(`APIエラー (${code}): ${errText}`);
      }
    } catch (err) {
      console.warn(`モデル ${mName} 例外: ${err.message}`);
      lastError = err;
    }
  }

  throw lastError || new Error("Gemini からのテキスト生成に失敗しました。");
}

/**
 * プロンプト構築
 * @param {Object} options 解析オプション
 * @returns {string} プロンプト文字列
 */
function buildGeminiPrompt(options) {
  const includeSummary = options.includeSummary !== false;
  const speakerDiarization = options.speakerDiarization !== false;
  const filterFillers = options.filterFillers !== false;
  const customInstructions = (options.customInstructions || "").trim();

  const parts = [
    "あなたは最高峰の音声認識AI兼議事録作成スペシャリストです。",
    "提供された音声・動画ファイルを隅々まで詳細に聞き取り、極めて高い精度で文字起こしおよび構造化議事録を作成してください。",
    "",
    "### 【文字起こし基本ルール】",
    "1. **文脈に基づく正確な認識**: 専門用語、業界用語、固有名詞、同音異義語を会話の流れから正確に判断し、誤字脱字のない自然な日本語に変換してください。"
  ];

  if (filterFillers) {
    parts.push("2. **フィラー・言い淀み除去**: 「えー」「あのー」「そのー」「えっと」などの不要語や言い直しは自然にカットし、端正な文章に整えてください。");
  } else {
    parts.push("2. **発話そのまま**: 発言者のフィラーも含め、発話された通りに書き起こしてください。");
  }

  if (speakerDiarization) {
    parts.push("3. **話者分離**: 声のトーンや対話構造から話者を識別し、「話者A」「話者B」または特定可能な人物名を明記してください。");
  }

  parts.push("4. **タイムスタンプ付与**: 各発言ブロックの先頭に `[HH:MM:SS]` 形式のタイムスタンプを付与してください。");

  if (customInstructions) {
    parts.push(`\n### 【特別指示・用語集】\n${customInstructions}\n`);
  }

  parts.push("");
  parts.push("### 【出力フォーマット】");
  parts.push("以下のセクション見出しを用いて正確に出力してください：");
  parts.push("");
  parts.push("<<<SECTION:TITLE>>>");
  parts.push("（この会議・音声の内容を15〜25文字程度で簡潔に要約したフォルダ名用タイトル。改行や記号 \\ / : * ? \" < > | は使用しない）");
  parts.push("<<<END_SECTION:TITLE>>>");
  parts.push("");

  if (includeSummary) {
    parts.push("<<<SECTION:MINUTES>>>");
    parts.push("# 📋 議事録 & 会議要約");
    parts.push("## 1. 全体概要・目的");
    parts.push("（この会議・対話のテーマ、参加者、背景、総括を簡潔明瞭にまとめる）");
    parts.push("## 2. 決定事項 (Decisions)");
    parts.push("（合意された事項、決定された方針を箇条書きで列挙）");
    parts.push("## 3. 主要議題・アジェンダ別の議論詳細");
    parts.push("（論点ごとに、何が議論されどのような意見が出たかを構造化してまとめる）");
    parts.push("## 4. ネクストアクション・ToDo (Action Items)");
    parts.push("（| タスク | 担当者 | 期限・備考 | のMarkdown表形式で記載）");
    parts.push("## 5. チャプター目次 (Timeline)");
    parts.push("（[HH:MM:SS] アジェンダタイトルの箇条書き形式で記載）");
    parts.push("<<<END_SECTION:MINUTES>>>");
    parts.push("");
  }

  parts.push("<<<SECTION:TRANSCRIPT>>>");
  parts.push("# 🎙️ 完全文字起こし (Full Transcript)");
  parts.push("各発言を以下のフォーマットで全て漏れなく書き起こしてください：");
  parts.push("[HH:MM:SS] 話者名: 発話内容");
  parts.push("<<<END_SECTION:TRANSCRIPT>>>");

  return parts.join("\n");
}

/**
 * Gemini 出力テキストのパース
 * @param {string} rawText AI の生出力テキスト
 * @returns {Object} 分割されたテキストオブジェクト
 */
function parseGeminiOutput(rawText) {
  const results = {
    title: "",
    minutes: "",
    transcript: "",
    cleanText: "",
    raw: rawText
  };

  // 要約タイトルセクション
  const titleMatch = rawText.match(/<<<SECTION:TITLE>>>([\s\S]*?)(?:<<<END_SECTION:TITLE>>>|<<<SECTION:|$)/);
  if (titleMatch) {
    results.title = titleMatch[1].trim().split("\n")[0].trim();
  }

  // 議事録セクション
  const minMatch = rawText.match(/<<<SECTION:MINUTES>>>([\s\S]*?)(?:<<<END_SECTION:MINUTES>>>|<<<SECTION:|$)/);
  if (minMatch && minMatch[1].trim().length > 30) {
    results.minutes = minMatch[1].trim();
  }

  // 文字起こしセクション
  const transMatch = rawText.match(/<<<SECTION:TRANSCRIPT>>>([\s\S]*?)(?:<<<END_SECTION:TRANSCRIPT>>>|<<<SECTION:|$)/);
  if (transMatch) {
    results.transcript = transMatch[1].trim();
  } else {
    results.transcript = rawText.trim();
  }

  // 整文 (タイムスタンプと話者名を除去)
  const lines = results.transcript.split("\n");
  const cleanLines = [];
  for (const line of lines) {
    const s = line.trim();
    if (!s || s.startsWith("#")) {
      continue;
    }
    const cleaned = s
      .replace(/^\[\d{2}:\d{2}(?::\d{2})?\]\s*/, "")
      .replace(/^(話者[A-Z0-9]+|Speaker\s*[A-Z0-9]+|[^:：]{1,15})[:：]\s*/, "");
    if (cleaned) {
      cleanLines.push(cleaned);
    }
  }
  results.cleanText = cleanLines.join("\n\n");

  return results;
}

/**
 * フォルダ名として安全な「日時_内容要約」文字列を生成する
 * @param {GoogleAppsScript.Drive.File} driveFile
 * @param {Object} results
 * @returns {string}
 */
function buildMeetingFolderName(driveFile, results) {
  const datePrefix = Utilities.formatDate(driveFile.getLastUpdated(), "Asia/Tokyo", "yyyyMMdd_HHmm");
  let summary = (results && results.title) ? results.title : "";

  if (!summary && results && results.minutes) {
    const lines = results.minutes.split("\n").map(l => l.trim()).filter(l => l && !l.startsWith("#") && !l.startsWith("|"));
    if (lines.length > 0) summary = lines[0];
  }
  if (!summary && results && results.cleanText) {
    summary = results.cleanText.split("\n")[0].trim();
  }
  if (!summary) {
    summary = driveFile.getName().replace(/\.[^/.]+$/, "");
  }

  const sanitized = summary
    .replace(/[\\/:*?"<>|\r\n#*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 32);

  return sanitized ? `${datePrefix}_${sanitized}` : datePrefix;
}

/**
 * 結果を「日時_要約タイトル」フォルダを作成して保存し、元ファイルもそのフォルダへ移動する
 * @param {File} driveFile 元の音声・動画ファイルオブジェクト
 * @param {Object} results 生成結果
 * @returns {string} 作成したフォルダのURL
 */
function saveResultsToDrive(driveFile, results) {
  try {
    const parents = driveFile.getParents();
    const baseFolder = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
    const folderName = buildMeetingFolderName(driveFile, results);
    const meetingFolder = getOrCreateSubFolder(baseFolder, folderName);
    const baseName = driveFile.getName().replace(/\.[^/.]+$/, "");

    // 1. 議事録 Markdown
    if (results.minutes) {
      const minName = `${baseName}_議事録.md`;
      meetingFolder.createFile(minName, results.minutes, "text/markdown");
      console.log(`議事録を保存しました: ${folderName}/${minName}`);
    }

    // 2. 完全文字起こし TXT
    if (results.transcript) {
      const transName = `${baseName}_文字起こし.txt`;
      meetingFolder.createFile(transName, results.transcript, "text/plain");
      console.log(`文字起こしを保存しました: ${folderName}/${transName}`);
    }

    // 3. 整文 TXT
    if (results.cleanText) {
      const cleanName = `${baseName}_整文.txt`;
      meetingFolder.createFile(cleanName, results.cleanText, "text/plain");
      console.log(`整文を保存しました: ${folderName}/${cleanName}`);
    }

    // 4. 元ファイルを同フォルダへ移動
    try {
      driveFile.moveTo(meetingFolder);
      console.log(`元ファイルをフォルダへ移動しました: ${folderName}/${driveFile.getName()}`);
    } catch (moveErr) {
      console.warn(`元ファイル移動警告: ${moveErr.message}`);
    }

    return meetingFolder.getUrl();
  } catch (error) {
    console.warn(`Drive 自動保存エラー (処理自体は成功): ${error.message}`);
    return "";
  }
}

/**
 * 指定名称のフォルダを取得または新規作成
 * @param {string} folderName フォルダ名
 * @returns {Folder} フォルダオブジェクト
 */
function getOrCreateFolder(folderName) {
  const folders = DriveApp.getFoldersByName(folderName);
  if (folders.hasNext()) {
    return folders.next();
  }
  return DriveApp.createFolder(folderName);
}

/**
 * 親フォルダ配下から指定名のサブフォルダを取得または作成
 * @param {GoogleAppsScript.Drive.Folder} parentFolder
 * @param {string} childName
 * @returns {GoogleAppsScript.Drive.Folder}
 */
function getOrCreateSubFolder(parentFolder, childName) {
  const iter = parentFolder.getFoldersByName(childName);
  if (iter.hasNext()) {
    return iter.next();
  }
  return parentFolder.createFolder(childName);
}

/**
 * マイドライブ配下のパス（例: "Work/voiceTranscribe/readyTranscribe"）からフォルダを取得または作成
 * @param {string} folderPath
 * @returns {GoogleAppsScript.Drive.Folder}
 */
function getOrCreateFolderByPath(folderPath) {
  const parts = String(folderPath || DEFAULT_WATCH_FOLDER_PATH)
    .split("/")
    .map(p => p.trim())
    .filter(p => p.length > 0);
  let current = DriveApp.getRootFolder();
  for (let i = 0; i < parts.length; i++) {
    current = getOrCreateSubFolder(current, parts[i]);
  }
  return current;
}

/**
 * 監視フォルダ内のファイルかどうか拡張子で判定
 * @param {string} filename
 * @returns {boolean}
 */
function isSupportedMediaFilename(filename) {
  const lower = String(filename || "").toLowerCase();
  const exts = [".mp3", ".m4a", ".wav", ".aac", ".ogg", ".flac", ".wma", ".mp4", ".mov", ".mkv", ".webm"];
  return exts.some(ext => lower.endsWith(ext));
}

/**
 * 指定出力先フォルダへ文字起こし結果（議事録・文字起こし・整文）を保存する
 * @param {GoogleAppsScript.Drive.Folder} outFolder
 * @param {string} originalFilename
 * @param {Object} results
 */
function saveResultsToTargetFolder(outFolder, originalFilename, results) {
  const baseName = String(originalFilename || "audio").replace(/\.[^/.]+$/, "");
  if (results.minutes) {
    outFolder.createFile(`${baseName}_議事録.md`, results.minutes, "text/markdown");
  }
  if (results.transcript) {
    outFolder.createFile(`${baseName}_文字起こし.txt`, results.transcript, "text/plain");
  }
  if (results.cleanText) {
    outFolder.createFile(`${baseName}_整文.txt`, results.cleanText, "text/plain");
  }
}

/**
 * Google Drive のフォルダURLまたはフォルダID文字列からフォルダIDを抽出する
 * @param {string} rawValue
 * @returns {string}
 */
function extractDriveFolderId(rawValue) {
  const text = String(rawValue || "").trim();
  if (!text) return "";
  const urlMatch = text.match(/\/folders\/([a-zA-Z0-9_-]+)/);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1];
  }
  const idParamMatch = text.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (idParamMatch && idParamMatch[1]) {
    return idParamMatch[1];
  }
  return text;
}

/**
 * 指定フォルダIDを検証して Folder オブジェクトを取得する
 * @param {string} rawValue
 * @param {string} cellLabel
 * @returns {GoogleAppsScript.Drive.Folder}
 */
function resolveFolderBySettingValue(rawValue, cellLabel) {
  const folderId = extractDriveFolderId(rawValue);
  if (!folderId) return null;
  try {
    return DriveApp.getFolderById(folderId);
  } catch (err) {
    throw new Error(`設定表 ${cellLabel} のフォルダID (${folderId}) を開けません: ${err.message}`);
  }
}

/**
 * コンテナバインドスプレッドシートの「設定表」シートから入出力フォルダ設定を取得する
 * - C1: 処理待 (Source_Folder_Id)
 * - C2: 完了 (Complete_Folder_Id)
 * - C3: エラー (Error_Folder_Id)
 * @returns {{watchFolder: GoogleAppsScript.Drive.Folder, doneFolder: GoogleAppsScript.Drive.Folder, errorFolder: GoogleAppsScript.Drive.Folder}}
 */
function getWatchFolderSettingsFromSheet() {
  const props = PropertiesService.getScriptProperties();
  let sourceRaw = "";
  let completeRaw = "";
  let errorRaw = "";

  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (ss) {
      const sheet = ss.getSheetByName("設定表");
      if (sheet) {
        const values = sheet.getRange("C1:C3").getValues();
        sourceRaw = values[0][0];
        completeRaw = values[1][0];
        errorRaw = values[2][0];
      }
    }
  } catch (sheetErr) {
    console.warn(`設定表シートの読み取り警告: ${sheetErr.message}`);
  }

  let watchFolder = resolveFolderBySettingValue(sourceRaw, "C1 (処理待)");
  if (!watchFolder) {
    const watchFolderId = (props.getProperty("WATCH_FOLDER_ID") || "").trim();
    const watchFolderPath = (props.getProperty("WATCH_FOLDER_PATH") || DEFAULT_WATCH_FOLDER_PATH).trim();
    watchFolder = watchFolderId
      ? DriveApp.getFolderById(watchFolderId)
      : getOrCreateFolderByPath(watchFolderPath);
  }

  const doneFolder = resolveFolderBySettingValue(completeRaw, "C2 (完了)")
    || getOrCreateSubFolder(watchFolder, "完了");
  const errorFolder = resolveFolderBySettingValue(errorRaw, "C3 (エラー)")
    || getOrCreateSubFolder(watchFolder, "エラー");

  if (watchFolder.getId() === doneFolder.getId() || watchFolder.getId() === errorFolder.getId()) {
    throw new Error("設定表エラー: C1 (処理待) と C2 (完了) / C3 (エラー) に同じフォルダIDは指定できません。");
  }

  return { watchFolder, doneFolder, errorFolder };
}

/**
 * 【時間主導トリガー用】設定表（C1: 処理待 / C2: 完了 / C3: エラー）を参照し、
 * 未処理の音声・動画ファイルを文字起こしして「完了」フォルダ内の日時_要約フォルダへ出力・移動する。
 */
function autoTranscribeWatchFolder() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    console.log("別トリガーが文字起こし処理中のためスキップします。");
    return;
  }

  const startMs = Date.now();
  try {
    const apiKey = getStoredApiKey();
    if (!apiKey) {
      console.error("GEMINI_API_KEY が未設定のため自動監視をスキップします。");
      return;
    }

    const props = PropertiesService.getScriptProperties();
    const { watchFolder, doneFolder, errorFolder } = getWatchFolderSettingsFromSheet();

    const modelName = (props.getProperty("AUTO_MODEL_NAME") || DEFAULT_MODEL).trim();
    const options = {
      modelName: modelName,
      speakerDiarization: true,
      includeSummary: true,
      filterFillers: true,
      customInstructions: (props.getProperty("AUTO_CUSTOM_INSTRUCTIONS") || "").trim()
    };

    const filesIter = watchFolder.getFiles();
    while (filesIter.hasNext()) {
      if ((Date.now() - startMs) > TRIGGER_TIME_BUDGET_MS) {
        console.log("GAS 実行時間安全枠に達したため、残りは次回トリガーへ持ち越します。");
        break;
      }

      const file = filesIter.next();
      const fileName = file.getName();
      if (!isSupportedMediaFilename(fileName)) {
        continue;
      }

      const sizeBytes = file.getSize();
      if (sizeBytes > DIRECT_SYNC_LIMIT_BYTES) {
        console.log(`大容量ファイル (${(sizeBytes / (1024 * 1024)).toFixed(1)} MB) を 16MB分割＋3段階ジョブリレーへ投入: ${fileName}`);
        const relayRes = startRelayJob(file.getId(), options, {
          isWatchFolderMode: true,
          outFolderId: doneFolder.getId(),
          processedFolderId: "",
          errorFolderId: errorFolder.getId()
        });
        console.log(`リレージョブ開始: jobId=${relayRes.jobId}`);
        break;
      }

      console.log(`=== 自動文字起こし開始: ${fileName} (モデル: ${modelName}) ===`);
      const fileStartDate = new Date();
      const fileUpdated = file.getLastUpdated();
      const sourceUrl = file.getUrl();
      let uploadedFile = null;
      try {
        const blob = file.getBlob();
        const mimeType = blob.getContentType() || "audio/mp3";
        uploadedFile = uploadToGeminiFileApi(blob, fileName, mimeType, apiKey);
        const prompt = buildGeminiPrompt(options);
        const fullText = generateContentWithGemini(uploadedFile, prompt, modelName, apiKey);
        const parsed = parseGeminiOutput(fullText);

        const meetingFolderName = buildMeetingFolderName(file, parsed);
        const meetingFolder = getOrCreateSubFolder(doneFolder, meetingFolderName);
        saveResultsToTargetFolder(meetingFolder, fileName, parsed);
        file.moveTo(meetingFolder);
        writeSheetLog({
          fileName: fileName,
          sizeBytes: sizeBytes,
          fileDate: fileUpdated,
          startDate: fileStartDate,
          endDate: new Date(),
          result: "成功",
          mode: "自動監視",
          sourceUrl: sourceUrl,
          outFolderUrl: meetingFolder.getUrl()
        });
        console.log(`=== 自動文字起こし完了・移動: ${fileName} ===`);
      } catch (err) {
        console.error(`自動文字起こしエラー (${fileName}): ${err.message}`, err);
        const baseName = fileName.replace(/\.[^/.]+$/, "");
        errorFolder.createFile(`${baseName}_error.txt`, `時刻: ${new Date().toISOString()}\nエラー: ${err.message}\n`, "text/plain");
        file.moveTo(errorFolder);
        writeSheetLog({
          fileName: fileName,
          sizeBytes: sizeBytes,
          fileDate: fileUpdated,
          startDate: fileStartDate,
          endDate: new Date(),
          result: `エラー: ${err.message}`,
          mode: "自動監視",
          sourceUrl: sourceUrl,
          outFolderUrl: errorFolder.getUrl()
        });
      } finally {
        if (uploadedFile && uploadedFile.name) {
          deleteGeminiFile(uploadedFile.name, apiKey);
        }
      }
    }
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {}
  }
}

/**
 * 10分おきに autoTranscribeWatchFolder を実行する時間主導トリガーを登録する
 * （Apps Script エディタから1回手動実行してください）
 */
function setupAutoTranscribeTrigger() {
  removeAutoTranscribeTriggers();
  ScriptApp.newTrigger("autoTranscribeWatchFolder")
    .timeBased()
    .everyMinutes(10)
    .create();
  console.log("10分おきの自動文字起こしトリガー (autoTranscribeWatchFolder) を登録しました。");
}

/**
 * autoTranscribeWatchFolder の既存トリガーをすべて削除する
 */
function removeAutoTranscribeTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "autoTranscribeWatchFolder") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

/**
 * ====================================================================
 * 16MB 分割アップロード ＋ 3段階ジョブリレー (50MB超 / 長尺音声対応)
 * ====================================================================
 */

/**
 * 失敗時にユーザーへ提示する原因＆Windows PC版への案内文を生成する
 * @param {string} fileName
 * @param {string} stage
 * @param {string} errMsg
 * @returns {string}
 */
function buildPcFallbackGuide(fileName, stage, errMsg) {
  return [
    `【エラー発生】ファイル「${fileName}」（段階: ${stage}）`,
    `原因: ${errMsg}`,
    "",
    "※ GAS（クラウド版）は「1回のGemini推論が6分以内」というGoogleの実行時間制限があります。",
    "長時間音声や高負荷で6分を超えた場合は、Windows PC版アプリで無制限に処理できます：",
    "",
    "【Windows PC版での対処方法】",
    "1. アプリ名: Gemini Voice Studio Pro（gemini_audio_transcriber）",
    "2. 手動実行: フォルダ内の「gemini_audio_transcriber.bat」を起動 → 「Google Drive」または「ファイル追加」から対象ファイルを選択して実行。",
    "3. 自動監視: 「gemini_auto_transcribe.bat」を実行（または readyTranscribe/エラー から1つ上の readyTranscribe へ戻して PC側定時タスクで処理）。"
  ].join("\n");
}

/**
 * 既存のジョブリレー用ワンショットトリガーを削除する
 */
function clearRelayTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  for (let i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "processRelayJob") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }
}

/**
 * 指定ミリ秒後に processRelayJob を1回実行するリレートリガーを予約する
 * @param {number} delayMs
 */
function scheduleRelayTrigger(delayMs) {
  clearRelayTriggers();
  ScriptApp.newTrigger("processRelayJob")
    .timeBased()
    .after(Math.max(delayMs || 5000, 1000))
    .create();
}

/**
 * 3段階ジョブリレーを開始し、Stage 1（分割アップロード）の1ステップ目を実行する
 * @param {string} fileId
 * @param {Object} options
 * @param {Object} [watchConfig]
 * @returns {Object}
 */
function startRelayJob(fileId, options, watchConfig) {
  const apiKey = getStoredApiKey();
  if (!apiKey) {
    throw new Error("Gemini APIキーが設定されていません。設定画面から登録してください。");
  }

  const driveFile = DriveApp.getFileById(fileId);
  const fileName = driveFile.getName();
  const totalBytes = driveFile.getSize();
  const mimeType = driveFile.getMimeType() || "audio/mp3";
  const parents = driveFile.getParents();
  const defaultFolderId = parents.hasNext() ? parents.next().getId() : DriveApp.getRootFolder().getId();

  const wCfg = watchConfig || {};
  const job = {
    jobId: `job_${Date.now()}`,
    fileId: fileId,
    fileName: fileName,
    mimeType: mimeType,
    totalBytes: totalBytes,
    fileDateIso: driveFile.getLastUpdated().toISOString(),
    startedAtIso: new Date().toISOString(),
    sourceUrl: driveFile.getUrl(),
    offset: 0,
    uploadUrl: "",
    stage: "UPLOAD",
    geminiFileName: "",
    geminiFileUri: "",
    geminiMimeType: mimeType,
    transcriptFileId: "",
    minutesFileId: "",
    cleanFileId: "",
    options: options || {
      modelName: DEFAULT_MODEL,
      includeSummary: true,
      speakerDiarization: true,
      filterFillers: true,
      customInstructions: ""
    },
    isWatchFolderMode: !!wCfg.isWatchFolderMode,
    outFolderId: wCfg.outFolderId || defaultFolderId,
    processedFolderId: wCfg.processedFolderId || "",
    errorFolderId: wCfg.errorFolderId || "",
    progressText: `Stage 1/3: 16MB分割アップロード準備中 (${(totalBytes / (1024 * 1024)).toFixed(1)} MB)...`,
    errorMessage: "",
    updatedAt: new Date().toISOString()
  };

  PropertiesService.getScriptProperties().setProperty(RELAY_JOB_PROP_KEY, JSON.stringify(job));
  scheduleRelayTrigger(3000);
  console.log(`3段階ジョブリレー登録完了: jobId=${job.jobId}, file=${fileName}, size=${totalBytes}`);

  return {
    success: true,
    jobId: job.jobId,
    stage: job.stage,
    progressText: job.progressText
  };
}

/**
 * WebアプリUIからリレージョブの現在ステータスを取得する
 * @param {string} jobId
 * @returns {Object}
 */
function getRelayJobStatus(jobId) {
  const raw = PropertiesService.getScriptProperties().getProperty(RELAY_JOB_PROP_KEY);
  if (!raw) {
    return { found: false };
  }
  const job = JSON.parse(raw);
  if (jobId && job.jobId !== jobId) {
    return { found: false };
  }

  const res = {
    found: true,
    jobId: job.jobId,
    fileName: job.fileName,
    stage: job.stage,
    progressText: job.progressText,
    errorMessage: job.errorMessage || "",
    updatedAt: job.updatedAt
  };

  if (job.stage === "DONE") {
    res.results = {
      minutes: job.minutesFileId ? DriveApp.getFileById(job.minutesFileId).getBlob().getDataAsString("UTF-8") : "",
      transcript: job.transcriptFileId ? DriveApp.getFileById(job.transcriptFileId).getBlob().getDataAsString("UTF-8") : "",
      cleanText: job.cleanFileId ? DriveApp.getFileById(job.cleanFileId).getBlob().getDataAsString("UTF-8") : ""
    };
  }
  return res;
}

/**
 * リレージョブの1ステップを実行する（トリガーから自動呼出し）
 */
function processRelayJob() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) {
    console.log("processRelayJob: 別プロセス実行中のためスキップ");
    return;
  }

  const startMs = Date.now();
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty(RELAY_JOB_PROP_KEY);
  if (!raw) {
    lock.releaseLock();
    return;
  }

  const job = JSON.parse(raw);
  const saveJob = () => {
    job.updatedAt = new Date().toISOString();
    props.setProperty(RELAY_JOB_PROP_KEY, JSON.stringify(job));
  };

  const apiKey = getStoredApiKey();
  try {
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY が未設定です。");
    }

    if (job.stage === "UPLOAD") {
      runRelayUploadStage(job, apiKey, startMs, saveJob);
    } else if (job.stage === "TRANSCRIBE") {
      runRelayTranscribeStage(job, apiKey, saveJob);
    } else if (job.stage === "SUMMARIZE") {
      runRelaySummarizeStage(job, apiKey, saveJob);
    }
  } catch (err) {
    const detailedGuide = buildPcFallbackGuide(job.fileName, job.stage, err.message);
    console.error(detailedGuide, err);
    job.stage = "ERROR";
    job.errorMessage = detailedGuide;
    job.progressText = "エラーにより停止しました。";
    saveJob();
    clearRelayTriggers();

    if (job.geminiFileName && apiKey) {
      deleteGeminiFile(job.geminiFileName, apiKey);
    }
    try {
      const baseName = job.fileName.replace(/\.[^/.]+$/, "");
      let outUrl = job.outFolderId ? DriveApp.getFolderById(job.outFolderId).getUrl() : "";
      if (job.errorFolderId) {
        const errFolder = DriveApp.getFolderById(job.errorFolderId);
        errFolder.createFile(`${baseName}_error.txt`, detailedGuide, "text/plain");
        DriveApp.getFileById(job.fileId).moveTo(errFolder);
        outUrl = errFolder.getUrl();
      }
      writeSheetLog({
        fileName: job.fileName,
        sizeBytes: job.totalBytes,
        fileDate: job.fileDateIso ? new Date(job.fileDateIso) : null,
        startDate: job.startedAtIso ? new Date(job.startedAtIso) : new Date(),
        endDate: new Date(),
        result: `エラー (${job.stage}): ${err.message}`,
        mode: "3段階リレー",
        sourceUrl: job.sourceUrl || "",
        outFolderUrl: outUrl
      });
    } catch (moveErr) {
      console.warn("エラーファイル隔離警告:", moveErr.message);
    }
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {}
  }
}

/**
 * Stage 1: Drive REST API Range + Gemini Resumable Upload (16MB分割ストリーミング)
 */
function runRelayUploadStage(job, apiKey, startMs, saveJob) {
  if (!job.uploadUrl) {
    const initUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?key=${apiKey}`;
    const initResp = UrlFetchApp.fetch(initUrl, {
      method: "post",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": "start",
        "X-Goog-Upload-Header-Content-Length": String(job.totalBytes),
        "X-Goog-Upload-Header-Content-Type": job.mimeType,
        "Content-Type": "application/json"
      },
      payload: JSON.stringify({ file: { display_name: job.fileName } }),
      muteHttpExceptions: true
    });
    if (initResp.getResponseCode() !== 200) {
      throw new Error(`Upload開始失敗 (${initResp.getResponseCode()}): ${initResp.getContentText()}`);
    }
    const headers = initResp.getHeaders();
    job.uploadUrl = headers["X-Goog-Upload-URL"] || headers["x-goog-upload-url"] || "";
    if (!job.uploadUrl) {
      throw new Error("Gemini Resumable Upload URL が取得できませんでした。");
    }
    saveJob();
  }

  const oauthToken = ScriptApp.getOAuthToken();
  while (job.offset < job.totalBytes) {
    if ((Date.now() - startMs) > TRIGGER_TIME_BUDGET_MS) {
      const mbDone = (job.offset / (1024 * 1024)).toFixed(1);
      const mbTotal = (job.totalBytes / (1024 * 1024)).toFixed(1);
      job.progressText = `Stage 1/3: 分割アップロード継続中 (${mbDone} / ${mbTotal} MB)...`;
      saveJob();
      scheduleRelayTrigger(5000);
      console.log(`Stage 1 時間枠のため次トリガーへリレー: offset=${job.offset}/${job.totalBytes}`);
      return;
    }

    const endByte = Math.min(job.offset + CHUNK_SIZE_BYTES - 1, job.totalBytes - 1);
    const isFinal = endByte === (job.totalBytes - 1);

    const driveResp = UrlFetchApp.fetch(
      `https://www.googleapis.com/drive/v3/files/${job.fileId}?alt=media`,
      {
        method: "get",
        headers: {
          Authorization: `Bearer ${oauthToken}`,
          Range: `bytes=${job.offset}-${endByte}`
        },
        muteHttpExceptions: true
      }
    );
    const dCode = driveResp.getResponseCode();
    if (dCode !== 206 && dCode !== 200) {
      throw new Error(`Driveチャンク読込失敗 (${dCode}): ${driveResp.getContentText().substring(0, 200)}`);
    }

    const chunkBytes = driveResp.getContent();
    const cmd = isFinal ? "upload, finalize" : "upload";
    const upResp = UrlFetchApp.fetch(job.uploadUrl, {
      method: "post",
      headers: {
        "X-Goog-Upload-Protocol": "resumable",
        "X-Goog-Upload-Command": cmd,
        "X-Goog-Upload-Offset": String(job.offset)
      },
      payload: chunkBytes,
      muteHttpExceptions: true
    });
    const uCode = upResp.getResponseCode();
    if (uCode !== 200) {
      throw new Error(`Geminiチャンク送信失敗 (${uCode}): ${upResp.getContentText().substring(0, 200)}`);
    }

    job.offset = endByte + 1;
    const mbDone = (job.offset / (1024 * 1024)).toFixed(1);
    const mbTotal = (job.totalBytes / (1024 * 1024)).toFixed(1);
    job.progressText = `Stage 1/3: 分割アップロード中 (${mbDone} / ${mbTotal} MB)...`;

    if (isFinal) {
      const resJson = JSON.parse(upResp.getContentText());
      const gFile = resJson.file;
      job.geminiFileName = gFile.name;
      job.geminiFileUri = gFile.uri;
      job.geminiMimeType = gFile.mimeType || job.mimeType;
      job.stage = "TRANSCRIBE";
      job.progressText = "Stage 2/3: アップロード完了 → 文字起こし推論へ移行中...";
      saveJob();
      scheduleRelayTrigger(3000);
      console.log(`Stage 1 完了 → Stage 2 (TRANSCRIBE) へリレー: ${job.geminiFileName}`);
      return;
    }
    saveJob();
  }
}

/**
 * Stage 2: Gemini 文字起こし専用推論（6分枠をフル活用）
 */
function runRelayTranscribeStage(job, apiKey, saveJob) {
  // Gemini サーバー側の PROCESSING 完了確認
  const checkResp = UrlFetchApp.fetch(
    `https://generativelanguage.googleapis.com/v1beta/${job.geminiFileName}?key=${apiKey}`,
    { method: "get", muteHttpExceptions: true }
  );
  if (checkResp.getResponseCode() === 200) {
    const fileInfo = JSON.parse(checkResp.getContentText());
    if (fileInfo.state === "PROCESSING") {
      job.progressText = "Stage 2/3: Gemini サーバー側で音声準備中（まもなく開始）...";
      saveJob();
      scheduleRelayTrigger(15000);
      return;
    }
    if (fileInfo.state === "FAILED") {
      throw new Error("Gemini サーバー側での音声ファイル処理が失敗しました。");
    }
  }

  const options = job.options || {};
  const modelName = options.modelName || DEFAULT_MODEL;
  job.progressText = `Stage 2/3: ${modelName} で文字起こし推論中（数分かかります）...`;
  saveJob();

  const transcriptOnlyOptions = {
    speakerDiarization: options.speakerDiarization !== false,
    includeSummary: false,
    filterFillers: options.filterFillers !== false,
    customInstructions: options.customInstructions || ""
  };
  const prompt = buildGeminiPrompt(transcriptOnlyOptions);
  const uploadedFileObj = {
    name: job.geminiFileName,
    uri: job.geminiFileUri,
    mimeType: job.geminiMimeType
  };

  const fullText = generateContentWithGemini(uploadedFileObj, prompt, modelName, apiKey);
  const parsed = parseGeminiOutput(fullText);

  const outFolder = DriveApp.getFolderById(job.outFolderId);
  const baseName = job.fileName.replace(/\.[^/.]+$/, "");
  if (parsed.transcript) {
    const tFile = outFolder.createFile(`${baseName}_文字起こし.txt`, parsed.transcript, "text/plain");
    job.transcriptFileId = tFile.getId();
  }
  if (parsed.cleanText) {
    const cFile = outFolder.createFile(`${baseName}_整文.txt`, parsed.cleanText, "text/plain");
    job.cleanFileId = cFile.getId();
  }

  if (options.includeSummary !== false && job.transcriptFileId) {
    job.stage = "SUMMARIZE";
    job.progressText = "Stage 3/3: 文字起こし完了 → 議事録要約へ移行中...";
    saveJob();
    scheduleRelayTrigger(3000);
    console.log("Stage 2 完了 → Stage 3 (SUMMARIZE) へリレー");
    return;
  }

  finishRelayJobCleanup(job, apiKey, saveJob);
}

/**
 * Stage 3: 文字起こし結果から議事録のみを生成し、クリーンアップを完了する
 */
function runRelaySummarizeStage(job, apiKey, saveJob) {
  const options = job.options || {};
  const modelName = options.modelName || DEFAULT_MODEL;
  job.progressText = "Stage 3/3: 議事録を生成中...";
  saveJob();

  const transcriptText = DriveApp.getFileById(job.transcriptFileId).getBlob().getDataAsString("UTF-8");
  const summaryPrompt = [
    "あなたは議事録作成スペシャリストです。",
    "以下の文字起こしテキストから、会議要約タイトルおよび構造化された議事録（Markdown形式）を作成してください。",
    "",
    "<<<SECTION:TITLE>>>",
    "（この会議内容を15〜25文字程度で簡潔に要約したフォルダ名用タイトル。改行や記号 \\ / : * ? \" < > | は使用しない）",
    "<<<END_SECTION:TITLE>>>",
    "",
    "<<<SECTION:MINUTES>>>",
    "# 📋 議事録 & 会議要約",
    "## 1. 全体概要・目的",
    "## 2. 決定事項 (Decisions)",
    "## 3. 主要議題・アジェンダ別の議論詳細",
    "## 4. ネクストアクション・ToDo (Action Items)",
    "## 5. チャプター目次 (Timeline)",
    "<<<END_SECTION:MINUTES>>>",
    "",
    "--- 文字起こし ---",
    transcriptText
  ].join("\n");

  try {
    const rawSummaryOut = generateContentWithGemini(null, summaryPrompt, modelName, apiKey).trim();
    const tMatch = rawSummaryOut.match(/<<<SECTION:TITLE>>>([\s\S]*?)(?:<<<END_SECTION:TITLE>>>|<<<SECTION:|$)/);
    if (tMatch) {
      job.summaryTitle = tMatch[1].trim().split("\n")[0].trim();
    }
    const mMatch = rawSummaryOut.match(/<<<SECTION:MINUTES>>>([\s\S]*?)(?:<<<END_SECTION:MINUTES>>>|$)/);
    const minutesText = mMatch ? mMatch[1].trim() : rawSummaryOut;
    if (minutesText) {
      const outFolder = DriveApp.getFolderById(job.outFolderId);
      const baseName = job.fileName.replace(/\.[^/.]+$/, "");
      const mFile = outFolder.createFile(`${baseName}_議事録.md`, minutesText, "text/markdown");
      job.minutesFileId = mFile.getId();
      job.minutesTextPreview = minutesText.slice(0, 300);
    }
  } catch (sumErr) {
    console.warn(`Stage 3 議事録生成スキップ: ${sumErr.message}`);
  }

  finishRelayJobCleanup(job, apiKey, saveJob);
}

/**
 * 完了時の Gemini 一時ファイル削除・日時_要約フォルダ作成＆全ファイル移動
 */
function finishRelayJobCleanup(job, apiKey, saveJob) {
  if (job.geminiFileName) {
    deleteGeminiFile(job.geminiFileName, apiKey);
  }

  let outFolderUrl = "";
  try {
    const driveFile = DriveApp.getFileById(job.fileId);
    const baseOutFolder = job.outFolderId
      ? DriveApp.getFolderById(job.outFolderId)
      : DriveApp.getRootFolder();
    const meetingFolderName = buildMeetingFolderName(driveFile, {
      title: job.summaryTitle || "",
      minutes: job.minutesTextPreview || ""
    });
    const meetingFolder = getOrCreateSubFolder(baseOutFolder, meetingFolderName);

    const fileIdsToMove = [job.transcriptFileId, job.cleanFileId, job.minutesFileId, job.fileId];
    for (let i = 0; i < fileIdsToMove.length; i++) {
      const fid = fileIdsToMove[i];
      if (!fid) continue;
      try {
        DriveApp.getFileById(fid).moveTo(meetingFolder);
      } catch (mvErr) {
        console.warn(`ファイル移動警告 (${fid}): ${mvErr.message}`);
      }
    }
    outFolderUrl = meetingFolder.getUrl();
  } catch (folderErr) {
    console.warn("成果物フォルダ整理警告:", folderErr.message);
  }

  job.stage = "DONE";
  job.progressText = "✅ すべての工程が完了しました！";
  saveJob();
  clearRelayTriggers();

  writeSheetLog({
    fileName: job.fileName,
    sizeBytes: job.totalBytes,
    fileDate: job.fileDateIso ? new Date(job.fileDateIso) : null,
    startDate: job.startedAtIso ? new Date(job.startedAtIso) : new Date(),
    endDate: new Date(),
    result: "成功",
    mode: "3段階リレー",
    sourceUrl: job.sourceUrl || "",
    outFolderUrl: outFolderUrl
  });

  console.log(`=== 3段階ジョブリレー完全終了: ${job.fileName} ===`);
}

/**
 * コンテナバインドされたスプレッドシートの「log」シートを取得または新規作成する
 * @returns {GoogleAppsScript.Spreadsheet.Sheet|null}
 */
function getOrCreateLogSheet() {
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return null;

    let sheet = ss.getSheetByName("log");
    if (!sheet) {
      sheet = ss.insertSheet("log");
      const headers = [[
        "ファイル名",
        "サイズ(MB)",
        "ファイル日時",
        "処理開始",
        "処理終了",
        "処理結果",
        "処理方式",
        "source URL",
        "成果物フォルダ URL"
      ]];
      sheet.getRange(1, 1, 1, 9).setValues(headers);
      sheet.getRange(1, 1, 1, 9).setFontWeight("bold").setBackground("#1e3a8a").setFontColor("#ffffff");
      sheet.setFrozenRows(1);
    }
    return sheet;
  } catch (err) {
    console.warn(`logシート取得エラー: ${err.message}`);
    return null;
  }
}

/**
 * スプレッドシートの「log」シートへ処理履歴を1行追記する
 * @param {Object} entry
 */
function writeSheetLog(entry) {
  try {
    const sheet = getOrCreateLogSheet();
    if (!sheet) return;

    const fmt = (d) => (d instanceof Date && !isNaN(d.getTime()))
      ? Utilities.formatDate(d, "Asia/Tokyo", "yyyy/MM/dd HH:mm:ss")
      : "";
    const sizeMb = entry.sizeBytes ? Number((entry.sizeBytes / (1024 * 1024)).toFixed(1)) : "";

    sheet.appendRow([
      entry.fileName || "",
      sizeMb,
      fmt(entry.fileDate),
      fmt(entry.startDate),
      fmt(entry.endDate),
      entry.result || "",
      entry.mode || "",
      entry.sourceUrl || "",
      entry.outFolderUrl || ""
    ]);
  } catch (err) {
    console.warn(`writeSheetLog エラー: ${err.message}`);
  }
}
