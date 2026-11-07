import express from "express";
import { Readable } from "node:stream";
import { registerTodoRoutes, todoTools, runTodoTool } from "./todolist.js";
import { pipeline } from "node:stream/promises";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import os from "node:os";

const app = express();
app.use(express.json());

const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
if (!OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing");
  process.exit(1);
}
const PY_TTS_BASE = process.env.PY_TTS_BASE ?? "http://localhost:5005";
const MCP_PYTHON = process.env.MCP_PYTHON ?? "python";
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_REFERENCE_SERVER =
  process.env.MCP_REFERENCE_SERVER ??
  path.resolve(__dirname, "../mcp/reference_search.py");

let mcpClientPromise = null;
async function getMcpClient() {
  if (!mcpClientPromise) {
    mcpClientPromise = (async () => {
      const client = new Client({ name: "labchat-backend", version: "1.0.0" });
      const transport = new StdioClientTransport({
        command: MCP_PYTHON,
        args: [MCP_REFERENCE_SERVER],
      });
      await client.connect(transport);
      return client;
    })();
  }
  return mcpClientPromise;
}

async function callMcpTool(name, args) {
  const client = await getMcpClient();
  const result = await client.callTool({ name, arguments: args ?? {} });
  if (result?.isError) {
    throw new Error(`MCP tool error: ${name}`);
  }
  if (Array.isArray(result?.content)) {
    for (const item of result.content) {
      if (item?.type === "json" && item.json !== undefined) return item.json;
      if (item?.type === "text" && typeof item.text === "string") {
        try {
          return JSON.parse(item.text);
        } catch {
          return item.text;
        }
      }
    }
  }
  return result;
}

const mcpTools = [
  {
    type: "function",
    function: {
      name: "search_articles",
      description:
        "外部の文献データベース（Crossref）を検索して候補を返す。"
        + "これは最後の手段。まず「利用可能な画像」一覧（当研究室自身の論文）を確認し、"
        + "そこに該当するものがあれば search_articles ではなく show_image を使うこと。"
        + "一覧に該当がない場合、またはユーザーが明示的に外部・他者の文献を探すよう求めた場合にのみ呼び出す。",
      parameters: {
        type: "object",
        properties: {
          keywords: { type: "string", description: "部分一致検索キーワード" },
          criterion: {
            type: "string",
            enum: ["year", "score", "cited_count"],
            description: "ソート基準",
          },
          nhits: { type: "integer", minimum: 1, maximum: 50, description: "表示件数" },
        },
        required: ["keywords"],
        additionalProperties: false,
      },
    },
  },
];

// ---- 画像マニフェスト ----
const IMAGES_DIR = path.resolve(__dirname, "../public/images");
const MANIFEST_PATH = path.join(IMAGES_DIR, "manifest.json");

function loadImageManifest() {
  try {
    const raw = fs.readFileSync(MANIFEST_PATH, "utf-8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function runShowImage(args) {
  const manifest = loadImageManifest();
  const { id } = args;
  const entry = manifest.find((e) => e.id === id);
  if (!entry) return { ok: false, error: "image_not_found", id };
  return {
    ok: true,
    id: entry.id,
    filename: entry.filename,
    title: entry.title,
    description: entry.description,
    // 論文などは manifest に掲載先（ref / year）・URL・QR コード画像を持つ。
    // モデルが口頭で出典やリンクを案内できるよう、ツール結果にも含めて返す。
    ref: entry.ref,
    year: entry.year,
    url: entry.url,
    qr: entry.qr,
  };
}

/**
 * 検索キーワードを manifest の論文（paper-*）に突き合わせる。
 *
 * モデルが優先順位を守らず search_articles を呼んでしまった場合の保険。
 * 手元の論文が当たっていれば外部検索をやめ、1件目をその場で画面に出す
 * （プロンプトとツール説明だけでは優先順位が守られないことがあるため）。
 * 突き合わせは書誌フィールドのみ。description は長く一般語が多いので使わない
 * （「深層学習」程度の語で全件マッチしてしまう）。
 */
// これだけが当たっても「手元の論文の話」とは見なさない汎用語。
// 例えば "deep learning" は NeurIPS 論文の英語タイトルに含まれるので、
// 無関係な深層学習の文献検索まで手元の論文で潰してしまう。
const GENERIC_TOKENS = new Set([
  "a", "an", "the", "of", "for", "with", "and", "or", "on", "in", "to", "using", "via",
  "deep", "learning", "machine", "model", "models", "network", "networks", "neural",
  "data", "dataset", "method", "methods", "approach", "paper", "papers", "study",
  "研究", "論文", "手法", "学習", "深層", "モデル", "機械学習",
]);

function findManifestMatches(keywords) {
  if (typeof keywords !== "string" || keywords.trim() === "") return [];
  // 英語は語単位、日本語は空白が無いので文字列ごと部分一致させる
  const tokens = keywords
    .toLowerCase()
    .split(/[\s,、。+/|]+/)
    .filter((t) => t.length >= 2 && !GENERIC_TOKENS.has(t));
  if (tokens.length === 0) return [];

  return loadImageManifest()
    .filter((e) => typeof e.id === "string" && e.id.startsWith("paper-"))
    .map((e) => {
      const haystack = [e.id, e.title, e.title_en, e.authors, e.ref, e.year]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const hits = tokens.filter((t) => haystack.includes(t)).length;
      return { entry: e, hits };
    })
    .filter((m) => m.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 3)
    .map(({ entry }) => ({
      id: entry.id,
      title: entry.title,
      title_en: entry.title_en,
      ref: entry.ref,
      year: entry.year,
    }));
}

const imageTools = [
  {
    type: "function",
    function: {
      name: "show_image",
      description:
        "画像を画面に表示する。ユーザーが画像・写真・グラフ・図などの表示を要求したとき、適切な id を選んで呼び出す。"
        + "呼び出すと画像が画面に表示され、description が返されるのでそれをもとにユーザーに説明する。"
        + "一覧の paper-* は当研究室自身の論文のグラフィカルアブストラクト。"
        + "研究内容・業績・論文について聞かれたら、外部検索（search_articles）より先にこのツールで紹介すること。",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            description: "表示する画像の id（manifest の id）",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
  },
];

const CHAT_MODEL = "gpt-5-nano";

/** ツール呼び出しの往復上限。これを使い切ったらツール無しで最終応答を取りに行く。 */
const MAX_TOOL_ROUNDS = 5;

/**
 * Chat Completions を1回叩く。
 * tools を渡さないときは tool_choice:"none" になり、必ずテキストが返る。
 */
async function callChatModel(messages, tools) {
  const body = { model: CHAT_MODEL, messages };
  if (tools) {
    body.tools = tools;
    // set_avatar_motion と set_avatar_expression を1回の応答でまとめて出させる。
    // 直列に出されると往復回数をそれだけで2つ消費してしまう。
    body.parallel_tool_calls = true;
  } else {
    body.tool_choice = "none";
  }
  const r = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const raw = await r.text();
  if (!r.ok) {
    // 呼び出し元が従来どおり生のレスポンスをそのまま返せるように持たせておく
    const err = new Error(`OpenAI API error: ${r.status}`);
    err.raw = raw;
    throw err;
  }
  return JSON.parse(raw);
}

// ---- アバター動作・表情ツール ----
// この2つの語彙は src/components/live2dModels.ts の AvatarMotion / AvatarExpression と
// 対応している（モデルごとのモーション/exp3 への割り当てはフロント側が持つ）。
const VALID_MOTIONS = ["neutral", "happy", "sad", "surprised", "thinking", "explaining", "greeting", "nod"];
const VALID_EXPRESSIONS = ["neutral", "joy", "anger", "sorrow", "fun", "surprised", "shy", "troubled"];

function runSetAvatarMotion(args) {
  const { motion } = args;
  console.log("motion:",motion)
  if (!VALID_MOTIONS.includes(motion)) {
    return { ok: false, error: "invalid_motion", motion, valid: VALID_MOTIONS };
  }
  return { ok: true, motion };
}

function runSetAvatarExpression(args) {
  const { expression } = args;
  console.log("expression:", expression)
  if (!VALID_EXPRESSIONS.includes(expression)) {
    return { ok: false, error: "invalid_expression", expression, valid: VALID_EXPRESSIONS };
  }
  return { ok: true, expression };
}

const avatarTools = [
  {
    type: "function",
    function: {
      name: "set_avatar_motion",
      description:
        "アバターの表情・動作を変更する。会話の内容や雰囲気に合わせて毎回必ず呼び出すこと。"
        + " 例: 挨拶→greeting、嬉しい話題→happy、悲しい話題→sad、驚き→surprised、考え中→thinking、説明→explaining、同意→nod、通常→neutral",
      parameters: {
        type: "object",
        properties: {
          motion: {
            type: "string",
            enum: VALID_MOTIONS,
            description: "アバターに設定する動作",
          },
        },
        required: ["motion"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "set_avatar_expression",
      description:
        "アバターの顔の表情を変更する。動作(set_avatar_motion)とは別のレイヤーで、話している間ずっと保持される。会話の感情に合わせて毎回必ず呼び出すこと。"
        + " 例: 通常→neutral、喜び→joy、怒り→anger、哀しみ→sorrow、楽しい→fun、驚き→surprised、照れ→shy、困り→troubled",
      parameters: {
        type: "object",
        properties: {
          expression: {
            type: "string",
            enum: VALID_EXPRESSIONS,
            description: "アバターに設定する表情",
          },
        },
        required: ["expression"],
        additionalProperties: false,
      },
    },
  },
];

registerTodoRoutes(app); //todolist.js

// 画像マニフェスト API
app.get("/api/images", (_req, res) => {
  const manifest = loadImageManifest();
  res.json({ images: manifest });
});


// 1) エフェメラルトークン発行
app.get("/api/realtime-token", async (_req, res) => {
  try {
    const r = await fetch("https://api.openai.com/v1/realtime/client_secrets", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        expires_after: { anchor: "created_at", seconds: 600 }, // 例: 10分
        session: {
          type: "transcription",
          audio: {
            input: {
              format: { type: "audio/pcm", rate: 24000 },
              transcription: {
                model: "gpt-4o-mini-transcribe",
                language: "ja",
              },
              turn_detection: {
                type: "server_vad",
                threshold: 0.5,
                prefix_padding_ms: 300,
                silence_duration_ms: 600,
              },
            },
          },
        },
      }),
    });

    if (!r.ok) {
      const t = await r.text();
      return res.status(500).json({ error: t });
    }

    const data = await r.json();
    // docs: client secret は value が `ek_...` 
    res.json({ token: data?.value, expires_at: data?.expires_at });
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// TTS用（realtime セッション）
app.post("/api/tts-stream", async (req, res) => {
  try {
    const { text } = req.body;
    console.log("TTS stream request for text:", text);
    const r = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        voice: "alloy",
        input: text ?? "",
        response_format: "mp3",
      }),
    });

    if (!r.ok) {
      return res.status(500).json({ error: await r.text() });
    }
    console.log("TTS stream response received:",r) ;
    // ストリーム転送（chunked）
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");

    // Node の Response.body(WebStream) → Node Stream に変換して pipe
    const nodeStream = Readable.fromWeb(r.body);
    nodeStream.pipe(res);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

app.post("/api/tts-stream2", async (req, res) => {
  const startedAt = Date.now();
  const { text } = req.body ?? {};
  if (!text || !String(text).trim()) return res.status(400).json({ error: "text is empty" });

  const ac = new AbortController();
  req.on("aborted", () => ac.abort("client aborted"));
  res.on("close", () => { if (!res.writableEnded) ac.abort("client disconnected"); });

  try {
    console.log("[tts] start len=", String(text).length);

    const r = await fetch(`${PY_TTS_BASE}/tts-stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, style_id: 0, bitrate: "128k" }),
      signal: ac.signal,
    });

    console.log("[tts] upstream headers received in", Date.now() - startedAt, "ms", r.status);

    if (!r.ok) return res.status(500).json({ error: await r.text() });
    if (!r.body) return res.status(500).json({ error: "No upstream stream body" });

    res.status(200);
    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Accel-Buffering", "no");
    // このプロセスが母音タイムラインの転送に対応していることを示す目印。
    // 変更前の古いプロセスが残って応答していると、これが無いのでブラウザ側から判別できる
    // （実際に EADDRINUSE で古い Express が居座り、ヘッダが付かない事例があった）。
    res.setHeader("X-Tts-Features", "vowel-timeline");
    // 口の形のための母音タイムライン（base64(JSON)）をそのまま通す。
    // 音声はストリームなので本文には載せられず、かつ音声と1対1で対応させたいのでヘッダに乗せる。
    // barge-in で中断すればタイムラインも一緒に捨てられる。
    const vowelTimeline = r.headers.get("x-vowel-timeline");
    // VOICEVOX 側も対応の目印を返す。これで「古い VOICEVOX」と
    // 「新しいがタイムライン生成に失敗」を区別できる。
    const upstreamFeatures = r.headers.get("x-tts-server-features");
    if (upstreamFeatures) res.setHeader("X-Tts-Server-Features", upstreamFeatures);
    if (vowelTimeline) {
      res.setHeader("X-Vowel-Timeline", vowelTimeline);
      console.log("[tts] vowel timeline", vowelTimeline.length, "chars (base64)");
    } else if (!upstreamFeatures) {
      console.log(
        `[tts] vowel timeline なし: VOICEVOX (${PY_TTS_BASE}) が古いプロセスです。` +
          `再起動してください。上流の応答ヘッダ: ${[...r.headers.keys()].join(", ")}`,
      );
    } else {
      console.log(
        "[tts] vowel timeline なし: VOICEVOX は対応版ですが生成に失敗しています。" +
          "VOICEVOX 側のログのトレースバックを確認してください。",
      );
    }
    // 同一オリジンなら不要だが、API を別オリジンに置いた場合でも fetch から読めるように
    res.setHeader(
      "Access-Control-Expose-Headers",
      "X-Vowel-Timeline, X-Tts-Features, X-Tts-Server-Features",
    );
    res.flushHeaders?.();

    const upstream = Readable.fromWeb(r.body);

    let first = true;
    let bytes = 0;
    let chunks = 0;

    upstream.on("data", (chunk) => {
      if (first) {
        first = false;
        console.log("[tts] first audio bytes after", Date.now() - startedAt, "ms");
      }
      chunks++;
      bytes += chunk.length;
      if (chunks % 20 === 0) console.log("[tts] streamed", chunks, "chunks", bytes, "bytes");
    });

    upstream.on("end", () => {
      console.log("[tts] upstream end after", Date.now() - startedAt, "ms", "total", bytes, "bytes");
    });

    upstream.on("error", (e) => {
      console.error("[tts] upstream error", e);
    });

    upstream.pipe(res);
  } catch (e) {
    if (ac.signal.aborted) {
      console.log("[tts] aborted:", ac.signal.reason);
      return;
    }
    console.error("[tts] error", e);
    if (!res.headersSent) res.status(500).json({ error: String(e) });
    else res.end();
  }
});


// 2) Chat（APIキーはサーバ側だけ）
app.post("/api/chat", async (req, res) => {
  try {
    const { messages, isEnglishConversation } = req.body ?? {};
    const useEnglish = Boolean(isEnglishConversation);

    // 画像マニフェストからタイトル一覧を生成してシステムプロンプトに埋め込む
    const manifest = loadImageManifest();
    const imageListText = manifest.length > 0
      ? manifest
          .map((e) => {
            // 論文は掲載先（ジャーナル/会議名と年）を添える
            const src = e.ref ? ` [${e.ref}${e.year ? ` ${e.year}` : ""}]` : "";
            // 英語タイトルも添える（英語での問い合わせを手元の論文に当てるため）
            const en = e.title_en ? ` / ${e.title_en}` : "";
            return `  - id="${e.id}": ${e.title}${en}${src}`;
          })
          .join("\n")
      : "(画像なし)";

    const system = {
      role: "system",
      content: useEnglish
        ? "You are a voice assistant that speaks naturally and concisely in English. If necessary, you can call tools (todo_*) in response to user requests."
          + " Your reply is spoken aloud and shown as a subtitle, so write it the way you would SAY it, in a conversational tone:"
          + " short turns of a few sentences, plain spoken language, contractions, and a natural follow-up or question when it fits."
          + " Never use markdown, bullet lists, numbered lists, headings, code blocks or emoji — they cannot be read aloud."
          + " If an answer would be long, give the gist in a sentence or two and offer to go deeper."
          + " IMPORTANT: the paper-* entries in the image list below are this lab's OWN papers."
          + " When the user asks about this lab's research, papers, or achievements, introduce them with show_image FIRST — do not call search_articles."
          + " Use search_articles only when nothing in the list matches, or when the user explicitly asks for other people's / external literature."
          + " due_at must be ISO8601(+09:00) or null."
          + " Use tools to list/complete/delete/change due dates."
          + " When the user asks to show an image, photo, chart, or diagram, call show_image with the appropriate id. Then explain the image using the returned description."
          + "\nAvailable images:\n" + imageListText
          + "\nIMPORTANT: Set the avatar exactly ONCE per reply, by calling set_avatar_motion and set_avatar_expression TOGETHER in the SAME message (both tool calls at once, not one after the other). Do not call them again after a tool result comes back."
          + "\n  set_avatar_motion matches the conversation mood: greeting→greeting, explaining→explaining, happy topic→happy, sad topic→sad, surprised→surprised, agreeing→nod, thinking→thinking."
          + "\n  set_avatar_expression is the facial expression, a separate layer held while you speak: joy→joy, anger→anger, sorrow→sorrow, fun→fun, surprise→surprised, embarrassed→shy, troubled→troubled, otherwise→neutral."
        : "あなたは日本語で自然に短めに話す音声アシスタントです。ユーザーの依頼に応じて必要ならツール(todo_*)を呼び出す。"
          + " 返答は音声で読み上げられ、字幕としても表示される。書き言葉ではなく、実際に声に出して話すとおりの会話調で書くこと:"
          + "敬体（です・ます）で、1回の発話は数文程度に収め、相づちや聞き返し、「〜ですね」「〜しましょうか」のような自然な話し言葉を使う。"
          + "箇条書き・番号付きリスト・見出し・Markdown記法・コードブロック・絵文字は読み上げられないので絶対に使わない。"
          + "長くなる話は要点を一言でまとめて、「詳しく話しましょうか？」のように続きを促す。"
          + " 重要: 下の画像一覧のうち paper-* は当研究室自身の論文である。"
          + "研究内容・論文・業績について聞かれたら、まず show_image で該当論文を表示して紹介する（search_articles は呼ばない）。"
          + "一覧に該当がない場合、またはユーザーが明示的に他者・外部の文献を探すよう求めた場合にのみ search_articles を使う。"
          + " due_at は必ず ISO8601(+09:00) か null。"
          + " 一覧/完了/削除/期限変更はツールを使う。"
          + " ユーザーが画像・写真・グラフ・図の表示を求めたら show_image を呼び出し、返された description をもとに説明する。"
          + "\n利用可能な画像:\n" + imageListText
          + "\n重要: アバターの設定は1回の返答につき1度だけ。set_avatar_motion と set_avatar_expression を"
          + "**同じメッセージ内で同時に**呼ぶこと（2つのツール呼び出しを一度に出す。順番に1つずつ呼ばない）。"
          + "ツールの結果が返ってきたあとに呼び直さないこと。"
          + "\n  set_avatar_motion は会話の雰囲気に合った動作。例: 挨拶→greeting、説明→explaining、楽しい→happy、悲しい→sad、驚き→surprised、同意→nod、考え中→thinking。"
          + "\n  set_avatar_expression は顔の表情。動作とは別のレイヤーで、話している間ずっと保持される。例: 喜び→joy、怒り→anger、哀しみ→sorrow、楽しい→fun、驚き→surprised、照れ→shy、困り→troubled、それ以外→neutral。",
    };

    let convo = [system, ...(messages ?? [])];
    let shownImage = null; // show_image が呼ばれた場合の画像情報
    // 手元の論文を差し込むのは1リクエストに1回だけ。2回目以降は外部検索に通す
    // （「他の人の論文も」と言われたときに同じ結果を返し続けないため）
    let localPapersOffered = false;
    let avatarMotion = null; // set_avatar_motion が呼ばれた場合の動作
    let avatarExpression = null; // set_avatar_expression が呼ばれた場合の表情

    const tools = [...todoTools, ...mcpTools, ...imageTools, ...avatarTools];

    for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
      const data = await callChatModel(convo, tools);
      const msg = data.choices?.[0]?.message;

      // no tool calls => final
      if (!msg?.tool_calls || msg.tool_calls.length === 0) {
        console.log(`[chat] 完了（ツール実行 ${i} 周）`);
        const result = { reply: msg?.content ?? "" };
        if (shownImage) result.image = shownImage;
        if (avatarMotion) result.motion = avatarMotion;
        if (avatarExpression) result.expression = avatarExpression;
        return res.json(result);
      }

      // 何周目に何を呼んだかが分からないと、上限に当たる原因を追えない
      console.log(
        `[chat] ${i + 1}/${MAX_TOOL_ROUNDS} 周目: ` +
          msg.tool_calls.map((t) => t.function?.name ?? "?").join(", "),
      );

      // add assistant message with tool_calls
      convo.push(msg);

      // execute tools and append tool results
      for (const tc of msg.tool_calls) {
        const name = tc.function?.name;

        let args = {};
        try {
          args = JSON.parse(tc.function?.arguments ?? "{}");
        } catch {
          args = {};
        }

        let out;
        if (name?.startsWith("todo_")) {
          out = runTodoTool(name, args);
        } else if (name === "search_articles") {
          // 手元の論文が当たっていれば、外部検索をかける前にそれを返す。
          // マニフェスト優先はまずツール説明とシステムプロンプトで指示しているが、
          // それでも外部検索が選ばれたときのための保険。
          const local = localPapersOffered ? [] : findManifestMatches(args?.keywords);
          if (local.length > 0) {
            localPapersOffered = true;
            console.log(`[chat] search_articles("${args?.keywords}") -> manifest 優先 ${local.map((m) => m.id).join(", ")}`);
            // 1件目はこの場で画面に出してしまう。show_image を呼び直させると
            // モデルとの往復が1周ぶん増え、ツール上限に当たりやすくなる。
            const shown = runShowImage({ id: local[0].id });
            if (shown.ok) {
              shownImage = {
                id: shown.id,
                filename: shown.filename,
                title: shown.title,
                description: shown.description,
                ref: shown.ref,
                year: shown.year,
                url: shown.url,
                qr: shown.qr,
              };
            }
            out = {
              ok: true,
              source: "local_manifest",
              note:
                "この研究室自身の論文が見つかったので、1件目を画面に表示済みです。外部検索は行っていません。"
                + "show_image を呼び直す必要はありません。displayed の description をもとに紹介してください。"
                + "別の論文を出したい場合だけ other_papers の id で show_image を呼んでください。"
                + "ユーザーがさらに他者・外部の文献を求めた場合は search_articles を呼び直せば外部検索が行われます。",
              displayed: shown.ok ? shown : null,
              other_papers: local.slice(1),
            };
          } else {
            out = await callMcpTool(name, args);
          }
        } else if (name === "show_image") {
          out = runShowImage(args);
          if (out.ok) {
            shownImage = {
              id: out.id,
              filename: out.filename,
              title: out.title,
              description: out.description,
              ref: out.ref,
              year: out.year,
              url: out.url,
              qr: out.qr,
            };
          }
        } else if (name === "set_avatar_motion") {
          out = runSetAvatarMotion(args);
          if (out.ok) {
            avatarMotion = out.motion;
          }
        } else if (name === "set_avatar_expression") {
          out = runSetAvatarExpression(args);
          if (out.ok) {
            avatarExpression = out.expression;
          }
        } else {
          out = { ok: false, error: "unknown_tool", name };
        }

        convo.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(out),
        });
      }
    }

    // 上限まで使い切った。ここまでのツール結果は convo に入っているので、定型文で
    // 打ち切らず、ツールを禁止してもう一度だけ呼び、ちゃんとした返答を作らせる。
    console.warn(`[chat] ツール上限 ${MAX_TOOL_ROUNDS} 周に到達。ツール無しで最終応答を取得します`);
    let reply = "";
    try {
      const data = await callChatModel(convo, null);
      reply = data.choices?.[0]?.message?.content ?? "";
    } catch (e) {
      console.error("[chat] 最終応答の取得に失敗", e?.raw ?? e);
    }
    if (!reply) {
      // 最後の呼び出しまで失敗したときだけ定型文に落とす
      reply = useEnglish
        ? "Too many tool calls. Please try again with a shorter request."
        : "ツール処理が多いため中断しました。もう一度短く指示してください。";
    }

    const result = { reply };
    if (shownImage) result.image = shownImage;
    if (avatarMotion) result.motion = avatarMotion;
    if (avatarExpression) result.expression = avatarExpression;
    res.json(result);
  } catch (e) {
    // callChatModel は OpenAI の生レスポンスを e.raw に載せてくる
    res.status(500).json({ error: e?.raw ?? String(e) });
  }
});
// 3) TTS（サーバ→mp3を返す）
app.post("/api/tts", async (req, res) => {
  try {
    const { text } = req.body;

    const r = await fetch("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "tts-1",
        voice: "alloy",
        input: text ?? "",
        response_format: "mp3",
      }),
    });

    if (!r.ok) {
      const t = await r.text();
      return res.status(500).json({ error: t });
    }

    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader("Content-Type", "audio/mpeg");
    res.send(buf);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// 0.0.0.0 を明示。フロントエンド (Vite) はこのサーバーへ /api を server-side でプロキシ
// するので、ブラウザが直接ここへ触るのは LAN からのデバッグ用途くらい。
app.listen(8787, "0.0.0.0", () => {
  const lanAddrs = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
  console.log("Backend listening on http://localhost:8787");
  for (const addr of lanAddrs) {
    console.log(`  (LAN)         http://${addr}:8787`);
  }
});
