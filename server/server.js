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
// VOICEVOX の接続先。パネル（PUT /api/connections/voicevox）から起動中に変えられるので let。
// 保存先は .labchat/server-targets.json（.gitignore 済み）。既定値に戻すとキーごと消す。
const PY_TTS_DEFAULT = process.env.PY_TTS_BASE ?? "http://localhost:5005";
const SERVER_TARGETS_STORE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../.labchat/server-targets.json",
);
function normalizeTargetUrl(value) {
  try {
    const u = new URL(String(value).trim());
    if ((u.protocol !== "http:" && u.protocol !== "https:") || !u.hostname) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}
const savedServerTargets = (() => {
  try {
    const raw = JSON.parse(fs.readFileSync(SERVER_TARGETS_STORE, "utf8"));
    const v = normalizeTargetUrl(raw?.voicevox ?? "");
    return v ? { voicevox: v } : {};
  } catch {
    return {};
  }
})();
let PY_TTS_BASE = savedServerTargets.voicevox ?? PY_TTS_DEFAULT;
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
        "外部の文献データベース（Crossref）の検索を**依頼する**。"
        + "結果はその場では返らない。検索はバックグラウンドで走り、終わり次第こちらから改めて報告する。"
        + "ユーザーが外部・他者の文献を求めたら、**必ずこのツールを呼ぶ**こと。"
        + "呼ばずに「探しますね」と答えても検索は始まらない。受付の返事はシステムが用意するので、"
        + "このターンの文章を自分で書く必要はない。"
        + "keywords は必ず英語にすること（日本語では1件も当たらない）。"
        + "これは最後の手段。まず「当研究室の論文」一覧を確認し、そこに該当するものがあれば"
        + "検索せずに一覧の説明文をもとに答えること（図は自動的に画面に出る）。"
        + "一覧に該当がない場合、またはユーザーが明示的に外部・他者の文献を探すよう求めた場合にのみ呼び出す。",
      parameters: {
        type: "object",
        properties: {
          keywords: {
            type: "string",
            // Crossref が持っているのは英語のタイトル。日本語を渡すと必ず0件になる（実測）。
            description: "検索キーワード。Crossref は英語の書誌を検索するので、必ず英語で指定する",
          },
          external_only: {
            type: "boolean",
            description:
              "ユーザーが「外部の」「他の研究者の」「うちの研究室以外の」文献を明示的に求めているなら true。"
              + "単にそのテーマについて調べたいだけなら false。"
              + "true のときは当研究室の論文への差し替えを行わず、必ず外部を検索する。",
          },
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
    // 画像を出した瞬間にアバターをどの形態へ変えるか（riken の形態キー）。
    // モデルが決めるのではなく manifest が決める値なので、ツール説明にも
    // システムプロンプトにも載せない。フロントへ素通しするだけ。
    avatar_category: entry.avatar_category,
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
 * 手元の論文が当たっていれば外部検索をやめる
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

/** 手元の論文へ差し替えるのに必要な一致語数。1語の偶然では差し替えない。 */
const MANIFEST_MATCH_MIN_HITS = 2;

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
      // id を名指しされたら1語でも確実にその論文（"supgcl" など固有の略称）
      const idHit = tokens.some((t) => String(e.id).toLowerCase().includes(t));
      return { entry: e, hits, idHit };
    })
    // 1語だけの一致では差し替えない。説明文をプロンプトに入れて以降、R が
    // search_articles を呼ぶのは「外部の文献が欲しい」と判断したときだけなので、
    // そこで手元の論文に差し替えるのはたいてい誤りになる。実測では
    // 「他の研究者が書いたグラフニューラルネットワークの論文」が *graph* 1語で
    // SupGCL の英語タイトルに当たり、外部検索されないまま
    // 「外部の論文は見つかりませんでした」と嘘をついた。
    .filter((m) => m.idHit || m.hits >= MANIFEST_MATCH_MIN_HITS)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 3)
    .map(({ entry }) => ({
      id: entry.id,
      title: entry.title,
      title_en: entry.title_en,
      ref: entry.ref,
      year: entry.year,
      // 返答を書くのに必要なのは説明文。これが無いと show_image 相当の往復が要る。
      description: entry.description,
    }));
}

/**
 * 画面に画像を出すツール。**舞台指示モデル(T)にだけ**渡す。
 *
 * id は manifest の実 id の enum にする。存在しない id が構造的に出せなくなり、
 * runShowImage の検証は保険だけになる。
 */
function showImageTool(manifest) {
  return {
    type: "function",
    function: {
      name: "show_image",
      description:
        "いま画面に出しておくべき画像を指定する。アシスタントの返答が説明している内容に"
        + "対応する画像を選ぶ。まだ出ていない画像でも、返答がその内容を説明しているなら出すこと。"
        + "**すでに同じ画像が出ていて話題が続いている場合も、毎回呼び直すこと**"
        + "（呼ばなければ画面の画像は閉じられる）。対応する画像が無いときだけ呼ばない。",
      parameters: {
        type: "object",
        properties: {
          id: {
            type: "string",
            enum: manifest.map((e) => e.id).filter((id) => typeof id === "string"),
            description: "表示する画像の id",
          },
        },
        required: ["id"],
        additionalProperties: false,
      },
    },
  };
}

const CHAT_MODEL = "gpt-6-luna";

/**
 * 返答モデル(R)のツール往復上限。これを使い切ったらツール無しで最終応答を取りに行く。
 *
 * 2 で足りる: R が持つツールは todo の書き込み系（結果を読まないと文章が書けない）と
 * search_articles（結果はその場では返らない受付）だけで、parallel_tool_calls により
 * それらは1メッセージにまとめて出る。1周目でツール実行、2周目で散文、で終わる。
 * 受付しかしなかった周はその2周目すら要らないので、定型文で打ち切る。
 * アバター・画像は舞台指示モデル(T)が別途1回で決めるので、ここの予算を食わない。
 */
const MAX_TOOL_ROUNDS = 2;

/**
 * Chat Completions を1回叩く。
 * tools を渡さないときは tools 自体を送らない（必ずテキストが返る）。
 * ここで tool_choice:"none" を足してはいけない: tools の無いリクエストに
 * tool_choice を付けると API に弾かれる（"only allowed when 'tools' are specified"）。
 */
/**
 * どの API でモデルを呼ぶか（環境変数 LABCHAT_OPENAI_API で切り替え）。
 *
 *   "responses"（既定）… /v1/responses。reasoning_effort は呼び出し側の値（low）のまま。
 *   "chat"            … 従来の /v1/chat/completions。reasoning_effort は常に "none" に
 *                        上書きする。gpt-6-luna はこの API で「function tools +
 *                        reasoning_effort」を受け付けず、許されるのは none だけだから。
 *
 * chat は速いが考えずに答える。T の判断は effort に敏感で（minimal で 16/16 → 7/16 を
 * 実測済み）、none ではさらに崩れうる。既定を responses にしているのはそのため。
 */
const OPENAI_API_MODE = (() => {
  const v = (process.env.LABCHAT_OPENAI_API ?? "responses").trim().toLowerCase();
  if (v === "responses" || v === "chat") return v;
  console.warn(`[llm] LABCHAT_OPENAI_API="${v}" は不明な値なので "responses" を使います（responses | chat）`);
  return "responses";
})();

async function postChatCompletions(body, signal) {
  const useChat = OPENAI_API_MODE === "chat";
  // gpt-6-luna は /v1/chat/completions では「function tools + reasoning_effort」を
  // 受け付けない（"use /v1/responses or set reasoning_effort to 'none'"）。
  // responses モードでは送り先を Responses API に替え、入出力をここで Chat Completions の
  // 形に相互変換する。呼び出し側（R のループ、T、検索報告）は従来の形のまま読み書きできる。
  const url = useChat
    ? "https://api.openai.com/v1/chat/completions"
    : "https://api.openai.com/v1/responses";
  const payload = useChat
    ? { ...body, reasoning_effort: "none" }
    : chatBodyToResponses(body);
  const r = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    signal,
  });
  const raw = await r.text();
  if (!r.ok) {
    // 呼び出し元が従来どおり生のレスポンスをそのまま返せるように持たせておく
    const err = new Error(`OpenAI API error: ${r.status}`);
    err.raw = raw;
    throw err;
  }
  return useChat ? JSON.parse(raw) : responsesToChatCompletion(JSON.parse(raw));
}

/** Chat Completions 形式のリクエストを Responses API 形式に変換する。 */
function chatBodyToResponses(body) {
  const input = [];
  for (const m of body.messages ?? []) {
    if (m.role === "tool") {
      input.push({ type: "function_call_output", call_id: m.tool_call_id, output: String(m.content ?? "") });
      continue;
    }
    if (m.role === "assistant") {
      if (m.content) input.push({ role: "assistant", content: m.content });
      for (const tc of m.tool_calls ?? []) {
        input.push({
          type: "function_call",
          call_id: tc.id,
          name: tc.function?.name,
          arguments: tc.function?.arguments ?? "{}",
        });
      }
      continue;
    }
    input.push({ role: m.role, content: m.content ?? "" });
  }

  const out = { model: body.model, input, store: false };
  if (body.reasoning_effort) out.reasoning = { effort: body.reasoning_effort };
  if (body.tools) {
    // Responses の function tool は入れ子にならない。strict の既定値も Chat と違う
    // （Responses は true）ので、明示されていなければ Chat と同じ false に揃える。
    out.tools = body.tools.map((t) =>
      t.type === "function" && t.function
        ? {
            type: "function",
            name: t.function.name,
            description: t.function.description,
            parameters: t.function.parameters,
            strict: t.function.strict ?? false,
          }
        : t,
    );
  }
  if (body.tool_choice !== undefined) {
    const tc = body.tool_choice;
    out.tool_choice = typeof tc === "object" && tc?.function
      ? { type: "function", name: tc.function.name }
      : tc;
  }
  if (body.parallel_tool_calls !== undefined) out.parallel_tool_calls = body.parallel_tool_calls;
  return out;
}

/** Responses API の応答を Chat Completions の `choices[0].message` 形に戻す。 */
function responsesToChatCompletion(resp) {
  let content = "";
  const toolCalls = [];
  for (const item of resp.output ?? []) {
    if (item.type === "message") {
      for (const c of item.content ?? []) {
        if (c.type === "output_text") content += c.text ?? "";
      }
    } else if (item.type === "function_call") {
      toolCalls.push({
        id: item.call_id,
        type: "function",
        function: { name: item.name, arguments: item.arguments ?? "{}" },
      });
    }
    // reasoning アイテムは捨てる（store:false で持ち回らない）
  }
  const message = { role: "assistant", content: content || null };
  if (toolCalls.length) message.tool_calls = toolCalls;
  return { choices: [{ message }], usage: resp.usage, raw_response: resp };
}

/**
 * 返答モデル(R)の reasoning_effort。
 * 画像の説明文と TODO 一覧をプロンプトに入れたぶん読む量が増え、既定のままだと
 * 1回の返答に 14 秒かかっていた。返答を書くだけなら "low" で足りる。
 */
const REPLY_REASONING_EFFORT = "low";

async function callChatModel(messages, tools) {
  const body = { model: CHAT_MODEL, messages, reasoning_effort: REPLY_REASONING_EFFORT };
  if (tools) {
    body.tools = tools;
    // 複数のツールを1回の応答でまとめて出させる（直列に出されると往復をそのぶん消費する）。
    // 検索の受付と todo の書き込みが同じターンに来ても、1周で両方さばける。
    body.parallel_tool_calls = true;
  }
  return postChatCompletions(body);
}

// ---- 文献検索の非同期実行（R を待たせない） ----
//
// 外部検索(MCP/Crossref)は数秒〜十数秒かかり、その間 R の往復が止まる。しかも
// 結果を待つ必然性が無い: ユーザーは「探しておいて」と言っているだけで、返事は
// 後からでいい。そこで search_articles は「実行」ではなく「受付」にした。
//
//   1. TODO に「文献検索: <keywords>」を積む（進行中の仕事としてユーザーにも見える）
//   2. R は「ちょっとこれから探しますね」とだけ言ってターンを終える
//   3. 検索はバックグラウンドで走り、終わったら結果を読んだ報告文をもう一度作る
//   4. フロントが手の空いたときに /api/chat/pending を拾いに来て、普通のターンと
//      同じ形（reply + 舞台指示）で受け取る
//
// ジョブはプロセス内の Map に持つだけで永続化しない。1画面1アバターの用途なので
// セッションの区別もしていない（複数ブラウザから同時に使うなら要見直し）。
const searchJobs = new Map();
let searchJobSeq = 0;

/**
 * 検索そのものの打ち切り。MCP が応答を返さないまま固まると、ジョブが永久に
 * "running" のままになり、フロントは結果を待ってポーリングし続ける。
 */
const SEARCH_TIMEOUT_MS = 60_000;

/**
 * 出来上がった報告を誰も取りに来なかったときの賞味期限。
 * ブラウザを閉じた・リロードしたなどで引き取り手がいないジョブを溜めない。
 */
const SEARCH_RESULT_TTL_MS = 10 * 60_000;

function sweepSearchJobs() {
  const now = Date.now();
  for (const job of [...searchJobs.values()]) {
    if (job.status !== "done") continue;
    if (now - job.finishedAt < SEARCH_RESULT_TTL_MS) continue;
    console.warn(`[search] ${job.id} は誰も取りに来なかったので捨てる`);
    searchJobs.delete(job.id);
    if (job.todoId) runTodoTool("todo_remove", { id: job.todoId });
  }
}

// R に書かせず定型文で返す。ユーザーが指定した文言そのものを出したいこと、
// そして「受け付けただけ」の往復をもう1周ぶん節約できることの両方から。
const QUEUED_REPLY_JA = "ちょっとこれから探しますね。";
const QUEUED_REPLY_EN = "Let me go and look that up — I will get back to you in a moment.";

function countPendingSearches() {
  sweepSearchJobs();
  return searchJobs.size;
}

function enqueueSearchJob({ args, useEnglish }) {
  const keywords = String(args?.keywords ?? "").trim() || "(キーワードなし)";
  const id = `search-${++searchJobSeq}`;
  // 進行中であることがユーザーにも見えるように TODO へ積む。
  // 検索完了で done にし、報告を渡した時点で消す（内部の進捗表示であって用事ではない）。
  // TODO 欄は狭いので、長いキーワード列（モデルが OR で並べることがある）は丸める
  const label = keywords.length > 40 ? `${keywords.slice(0, 40)}…` : keywords;
  const todo = runTodoTool("todo_add", { text: `文献検索: ${label}`, due_at: null });
  const job = {
    id,
    keywords,
    useEnglish,
    status: "running",
    todoId: todo?.id ?? null,
    startedAt: Date.now(),
    reply: "",
  };
  // 検索の実行と「このターンの会話の確定」は並行する。convo が入るのは R の返答が
  // 固まったあとなので、ジョブ側は Promise で待つ。
  job.convoReady = new Promise((resolve) => {
    job.setConvo = resolve;
  });
  searchJobs.set(id, job);
  // MCP に渡すのはツールが知っている引数だけ。external_only はこちら側の判断材料で、
  // そのまま転送すると FastMCP が unexpected_keyword_argument で弾く（実測）。
  const mcpArgs = { keywords };
  if (args?.criterion) mcpArgs.criterion = args.criterion;
  if (args?.nhits) mcpArgs.nhits = args.nhits;
  void runSearchJob(job, mcpArgs);
  console.log(`[search] ${id} 受付: "${keywords}"`);
  return job;
}

async function runSearchJob(job, args) {
  let result;
  try {
    result = await Promise.race([
      callMcpTool("search_articles", args),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`${SEARCH_TIMEOUT_MS}ms でタイムアウト`)), SEARCH_TIMEOUT_MS),
      ),
    ]);
  } catch (e) {
    // MCP の起動失敗（python に crossref が無い等）。ここで throw しても拾う人がいない。
    // 原因はログに残すが、モデルには渡さない。渡すと "MCP error -32000: Connection closed"
    // をそのまま読み上げてしまう（この返答は音声になる）。
    console.error(`[search] ${job.id} 検索に失敗:`, e?.message ?? e);
    result = {
      ok: false,
      error: "external_search_failed",
      note: "外部データベースに接続できませんでした。技術的な原因は伝えず、"
        + "「検索できませんでした」とだけ一言で詫びること。",
    };
  }
  const searchMs = Date.now() - job.startedAt;
  if (job.todoId) runTodoTool("todo_complete", { id: job.todoId });

  // 受付ターンの会話をそのまま続きとして使う。何を聞かれて何と答えたかを踏まえた
  // 報告文になるし、システムプロンプト（口調・長さの制約）もそのまま効く。
  const convo = await job.convoReady;
  try {
    const data = await callChatModel([
      ...convo,
      {
        role: "system",
        content: job.useEnglish
          ? `The literature search you asked for ("${job.keywords}") has finished.`
            + ` Results (JSON): ${JSON.stringify(result)}\n`
            + "Report back out loud, now: at most three of them, in two or three spoken sentences."
            + " The records hold a title, a journal and a year and no author list, so say the journal and year"
            + " and do not claim or apologise for the authors. Never read a DOI or a URL aloud."
            + " No markdown, no lists, no line breaks. If the search failed or found nothing, say so plainly and briefly."
          : `先ほど受け付けた文献検索（キーワード: ${job.keywords}）が終わりました。`
            + `結果(JSON): ${JSON.stringify(result)}\n`
            + "この結果をいま口頭で報告してください。多くても3件まで、2〜3文で。"
            + "結果には題名・掲載誌・年しか無い（著者名は含まれない）ので、掲載誌と年を添えて話し、"
            + "著者については何も言わない。DOI や URL は読み上げない。"
            + "**英語の題名をそのまま読み上げてはいけない**（音声合成が一文字ずつ読んでしまう）。"
            + "題名は日本語に訳すか、どういう内容かを一言で言い換えること。"
            + "箇条書き・改行・Markdown は使わない。"
            + "検索に失敗した場合や0件だった場合は、その旨を正直に短く伝えること（結果を作らない）。",
      },
    ], null);
    job.reply = (data.choices?.[0]?.message?.content ?? "").trim();
  } catch (e) {
    console.error(`[search] ${job.id} 報告文の作成に失敗:`, e?.raw ?? e);
    job.reply = "";
  }
  if (!job.reply) {
    job.reply = job.useEnglish
      ? `Sorry — the search for ${job.keywords} did not work out.`
      : `すみません、「${job.keywords}」の文献検索はうまくいきませんでした。`;
  }
  job.status = "done";
  job.finishedAt = Date.now();
  console.log(
    `[search] ${job.id} 完了（検索 ${searchMs}ms, 受付から ${job.finishedAt - job.startedAt}ms, ${job.reply.length}文字）`,
  );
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

// 舞台指示モデル(T)にだけ渡すツール。返答モデル(R)には渡さない。
// R に渡すと「呼ぶ→{ok:true}→もう一度呼んで文章を書かせる」で必ず2往復になる。
const avatarTools = [
  {
    type: "function",
    function: {
      name: "set_avatar_motion",
      description:
        "アバターの動作を決める。アシスタントの返答の内容と雰囲気に合わせて毎回必ず呼び出すこと。"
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
        "アバターの顔の表情を決める。動作(set_avatar_motion)とは別のレイヤーで、話している間ずっと保持される。アシスタントの返答の感情に合わせて毎回必ず呼び出すこと。"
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

// ---- プロンプトに埋め込む一覧 ----
// 返答モデル(R)が「ツールの結果を待たずに」答えられるようにするための作り置き。
// 画像の説明文と TODO 全件を最初から渡してしまえば、show_image / todo_list を
// 呼んで結果を読む往復が丸ごと要らなくなる（全6件で 2,234 文字）。

function buildImageListText(manifest) {
  if (manifest.length === 0) return "(画像なし)";
  return manifest
    .map((e) => {
      // 論文は掲載先（ジャーナル/会議名と年）を添える
      const src = e.ref ? ` [${e.ref}${e.year ? ` ${e.year}` : ""}]` : "";
      // 英語タイトルも添える（英語での問い合わせを手元の論文に当てるため）
      const en = e.title_en ? ` / ${e.title_en}` : "";
      const desc = e.description ? `\n    ${e.description}` : "";
      return `  - id="${e.id}": ${e.title}${en}${src}${desc}`;
    })
    .join("\n");
}

/** ISO8601 を JST の年月日時分に割る（タイムゾーン名に頼らず +9h して UTC として読む） */
function jstParts(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return {
    y: d.getUTCFullYear(),
    m: d.getUTCMonth() + 1,
    d: d.getUTCDate(),
    h: d.getUTCHours(),
    mi: d.getUTCMinutes(),
  };
}

/**
 * 期限を「声に出して言う形」にする。
 *
 * プロンプトに ISO をそのまま載せると、モデルはそのまま読み上げる
 * （実測: 「期限:2026-12-04T06:00:00.000Z です」）。この返答は音声になるので、
 * 読める形に直したものを渡し、ISO はそもそも見せない。
 */
function formatDueForSpeech(iso, useEnglish) {
  const ms = Date.parse(iso ?? "");
  if (!Number.isFinite(ms)) return null;
  const due = jstParts(ms);
  const now = jstParts(Date.now());
  const diff = Math.round(
    (Date.UTC(due.y, due.m - 1, due.d) - Date.UTC(now.y, now.m - 1, now.d)) / 86_400_000,
  );
  const hhmm = `${due.h}:${String(due.mi).padStart(2, "0")}`;
  if (useEnglish) {
    const day = { 0: "today", 1: "tomorrow", 2: "the day after tomorrow", [-1]: "yesterday" }[diff]
      ?? `${due.m}/${due.d}`;
    return `${day} at ${hhmm}`;
  }
  const day = { 0: "今日", 1: "明日", 2: "明後日", [-1]: "昨日" }[diff] ?? `${due.m}月${due.d}日`;
  const time = due.mi === 0 ? `${due.h}時` : `${due.h}時${due.mi}分`;
  return `${day}の${time}`;
}

function buildTodoListText(useEnglish) {
  const items = runTodoTool("todo_list", {});
  if (!Array.isArray(items) || items.length === 0) return useEnglish ? "(none)" : "(なし)";
  return items
    .map((t, i) => {
      const due = formatDueForSpeech(t.due_at, useEnglish);
      const state = t.done ? (useEnglish ? "[done]" : "[完了]") : (useEnglish ? "[open]" : "[未完]");
      const dueText = due ? (useEnglish ? ` (due ${due})` : `（期限: ${due}）`) : "";
      // id は載せない。「内部用id=…」と添えて「読み上げるな」と書いても、
      // 「内部用IDは c50e11c9-… です」と読み上げた（実測）。
      // 見せなければ読みようがない。ツールへは番号か文言で指せるようにしてある。
      return `  ${i + 1}. ${state} ${t.text}${dueText}`;
    })
    .join("\n");
}

/**
 * todo_* ツールの id を解決する。
 *
 * プロンプトの一覧には UUID を載せていない（読み上げてしまうため）ので、モデルが
 * 渡してくるのは一覧の番号か TODO の文言になる。どちらも受けて実 id に直す。
 * 解決できなければそのまま通し、todo 側の not_found に任せる。
 */
function resolveTodoId(raw) {
  const items = runTodoTool("todo_list", {});
  if (!Array.isArray(items) || items.length === 0) return raw;
  const key = String(raw ?? "").trim();
  if (!key) return raw;
  if (items.some((t) => t.id === key)) return key;

  const n = Number(key.replace(/[.．番目]/g, ""));
  if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1].id;

  const exact = items.find((t) => t.text === key);
  if (exact) return exact.id;

  // 部分一致は1件に絞れるときだけ（複数当たるなら取り違えるより not_found の方がよい）
  const partial = items.filter((t) => t.text.includes(key) || key.includes(t.text));
  if (partial.length === 1) return partial[0].id;
  return raw;
}

// ---- 舞台指示モデル (T) ----
//
// 返答(R)とは別に、アバターの動作・表情・画像の出し入れだけを決めるモデルを1回呼ぶ。
// R のツールに混ぜないのは往復の数が理由: set_avatar_* はモデル自身が結果を読む必要が
// 無いのに、ツールにすると「呼ぶ → {ok:true} が返る → もう一度呼んで文章を書かせる」で
// 必ず2往復になる。しかも毎ターン必須にしているので、雑談ターンまで2往復していた。
//
// **ここにループは無い**: tool_calls を読み取ったら終わりで、role:"tool" を積み返さない。
// parallel_tool_calls で必要なツールが1メッセージに全部並ぶので、1回で確定する
// （実測5ケース: motion/expression/show_image または hide_image が常に同一メッセージ内）。
//
// T は R の返答を読む。これが肝で、
//   - 従来は round 1 で set_avatar_motion、round 2 で本文、という順序だった。
//     つまり何を言うか決まる前に動作を選んでいた。これが逆転して正しくなる。
//   - 画像は発話だけでは決まらない（「研究室の研究について教えて」では選べず、
//     返答が化学反応の話だと分かって初めて paper-reaction-t5 に決まる）。
// その代わり T は R の後に走るが、その時点で TTS はもう喋り始めているので
// 体感の待ち時間は増えない。

/**
 * T の制限時間。超えたらアバターはそのままにして、喋り出しは待たせない。
 * 実測の分布は 2.4〜4.3 秒なので、4 秒では上端を切ってしまう（実際に切れた）。
 */
const STAGE_TIMEOUT_MS = 8000;

/**
 * reasoning_effort は "low"。
 * "minimal" は 1 秒ほどで速いが、画像選択と hide_image の判定を外す（実測）。
 * "low" なら 2〜4 秒で、試した5ケースすべて正しく選べた。
 */
const STAGE_REASONING_EFFORT = "low";

/**
 * 画面に出せる画像は **paper-* だけ**。
 *
 * lab-photo / sample-chart のような汎用の画像は、返答の言葉尻に引かれて選ばれる
 * （実測: 研究紹介の返答に「棒グラフ」の語が出ただけで sample-chart、CRISPR の
 * 外部文献の報告で lab-photo）。プロンプトで「本当にその物が話題のときだけ」と
 * 書いても取りこぼす。
 *
 * R のプロンプトに載せる一覧も同じこれを使う。T が出せないものを R の一覧にだけ
 * 載せると、R が「研究室の写真をお見せします」と言ったのに何も出ない、という
 * ちぐはぐが起きる（実測）。出せるようにしたければこの filter を消す。
 */
function displayableImages(manifest) {
  return manifest.filter((e) => typeof e.id === "string" && e.id.startsWith("paper-"));
}

function stageTools(manifest) {
  const candidates = displayableImages(manifest);
  return [
    ...avatarTools,
    ...(candidates.length > 0 ? [showImageTool(candidates)] : []),
  ];
}

function stageSystemPrompt(imageListText, displayedEntry) {
  return (
    "あなたはアバターの舞台指示だけを決める係です。文章は一切書かない。"
    + "与えられた「ユーザーの発話」と「アシスタントの返答」を読み、"
    + "必要なツールを**すべて同じメッセージ内で同時に**呼ぶこと。\n"
    + `\n現在表示中の画像: ${displayedEntry ? `id="${displayedEntry.id}"（${displayedEntry.title}）` : "なし"}\n`
    + "\n判断:\n"
    + "- set_avatar_motion と set_avatar_expression は毎回必ず呼ぶ。\n"
    + "- show_image: アシスタントの返答が説明している内容に対応する画像が一覧にあれば呼ぶ。"
    + "判断するのは**返答の中身**であって、ユーザー発話の言葉づかいではない。"
    + "「研究室の〜」と聞かれていても、返答が特定の論文の内容を説明しているならその論文の図を選ぶ。"
    + "lab-photo や sample-chart のような一般的な画像は、返答が本当にその物を話題にしているときだけ選ぶ。\n"
    + "  表示中の画像についての説明や質疑が続いているなら、**同じ画像でも show_image を呼び直す**。"
    + "返答がその画像に直接触れていなくても、相づちへの受け答えや「詳しく話しましょうか」のような"
    + "問い返しで、その画像の話題がまだ続いているなら呼び直すこと。"
    + "話題が明確に別のもの（予定・天気・別の論文・雑談）に移ったときだけ呼ばない"
    + "（呼ばなければ表示中の画像は自動的に閉じられる）。\n"
    + "\n画像一覧:\n" + imageListText
  );
}

/**
 * 舞台指示を1回で決める。失敗しても例外は投げない（返答は既に出来ているので、
 * アバターが動かないだけで会話は成立する。ここで throw すると返答ごと落ちる）。
 */
async function callStageModel({ reply, userText, manifest, displayedEntry }) {
  if (!reply) return {};
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), STAGE_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    // 履歴は渡さない。直前の往復だけで足りる（実測）し、そのぶん速くて安い。
    // 2つを1通の「資料」として渡す。assistant ロールで返答を渡すと会話の続きとして
    // 読まれてしまい、返答の中身ではなくユーザー発話の言葉尻で画像を選ぶことがある。
    const messages = [
      // T に見せる一覧は候補（paper-*）と同じもの。載っているのに enum に無い id を
      // 見せると、選べない画像を選ぼうとして毎回弾かれる。
      {
        role: "system",
        content: stageSystemPrompt(buildImageListText(displayableImages(manifest)), displayedEntry),
      },
      {
        role: "user",
        content:
          `ユーザーの発話:\n${userText || "(なし)"}\n\nアシスタントの返答:\n${reply}\n\n`
          + "この返答に合う舞台指示をツールで出してください。",
      },
    ];

    const data = await postChatCompletions({
      model: CHAT_MODEL,
      messages,
      tools: stageTools(manifest),
      parallel_tool_calls: true,
      // 散文で返されても使い道が無い。必ずツールを呼ばせる。
      tool_choice: "required",
      reasoning_effort: STAGE_REASONING_EFFORT,
    }, ac.signal);

    const calls = data.choices?.[0]?.message?.tool_calls ?? [];
    const out = {};
    for (const tc of calls) {
      const name = tc.function?.name;
      let args = {};
      try {
        args = JSON.parse(tc.function?.arguments ?? "{}");
      } catch {
        args = {};
      }
      // enum で縛ってあるので普通は通る。弾いたら名指しでログに出す
      if (name === "set_avatar_motion") {
        const r = runSetAvatarMotion(args);
        if (r.ok) out.motion = r.motion;
        else console.warn("[stage] 不正な motion:", args?.motion);
      } else if (name === "set_avatar_expression") {
        const r = runSetAvatarExpression(args);
        if (r.ok) out.expression = r.expression;
        else console.warn("[stage] 不正な expression:", args?.expression);
      } else if (name === "show_image") {
        const r = runShowImage(args);
        if (r.ok) out.image = r;
        else console.warn("[stage] 不明な画像 id:", args?.id);
      } else {
        console.warn("[stage] 知らないツール:", name);
      }
    }
    // 「出しておくべき画像」を毎ターン名指しさせ、名指しが無ければ閉じる。
    //
    // 「閉じるべきか」を直接訊くのは一度やってやめた: reasoning_effort="low" では
    // hide_image の呼び忘れが多く（実測、天気の話に移っても呼ばない）、"medium" に上げると
    // 10〜16秒かかって喋り出しに間に合わない。「出すべき画像」の判断は low でも安定して
    // 当たるので、裏返して「名指しが無い＝閉じる」にすれば同じ結果が安く手に入る。
    // 呼び忘れの向きも安全側に倒れる（出しっぱなしではなく閉じる）。
    if (!out.image && displayedEntry) out.hideImage = true;
    console.log(
      `[stage] ${Date.now() - startedAt}ms ${calls.length}件: `
        + `${calls.map((c) => c.function?.name ?? "?").join(", ") || "なし"}`
        + ` -> motion=${out.motion ?? "-"} expression=${out.expression ?? "-"}`
        + ` image=${out.image?.id ?? "-"} hide=${out.hideImage ? "yes" : "no"}`,
    );
    return out;
  } catch (e) {
    // タイムアウトも API エラーもここに来る。返答は既に出来ているので黙って諦める
    const why = e?.name === "AbortError" ? `${STAGE_TIMEOUT_MS}ms でタイムアウト` : String(e?.raw ?? e);
    console.warn(`[stage] 失敗（アバターはそのまま）: ${why}`);
    return {};
  } finally {
    clearTimeout(timer);
  }
}

// ---- 舞台指示の受け渡し（T を喋り出しの前からどけるため） ----
//
// T は R の返答を読む必要があるので R の後にしか走らせられないが、**待つ**必要はない。
// /api/chat は T を走らせたまま返答だけ返し、フロントはそれをすぐ TTS に流す。
// 舞台指示は TTS の裏で /api/stage/:id から受け取り、届いた時点で適用する。
//
// 実測: R 2760ms / T 2468ms。この分離で喋り出しまでが 5.2 秒から 2.8 秒になる。
// 代わりにアバターの動作・表情・図は発話の 2〜3 秒後に出る（返答は10〜25秒あるので
// たいてい最初の一文の途中）。
const stagePickups = new Map();
let stageSeq = 0;

/** 取りに来なかった舞台指示を溜めない（barge-in で捨てられたターンの分） */
const STAGE_PICKUP_TTL_MS = 60_000;

function sweepStagePickups() {
  const now = Date.now();
  for (const [id, entry] of stagePickups) {
    if (now - entry.createdAt > STAGE_PICKUP_TTL_MS) stagePickups.delete(id);
  }
}

function startStage(args) {
  sweepStagePickups();
  const id = `stage-${++stageSeq}`;
  // ここで await しないことがこの設計のすべて。callStageModel は例外を投げない
  // 約束だが、握りつぶしても舞台指示が出ないだけなので念のため catch しておく。
  const promise = callStageModel(args).catch((e) => {
    console.warn("[stage] 失敗:", e);
    return {};
  });
  stagePickups.set(id, { promise, createdAt: Date.now() });
  return id;
}

// フロントは返答を喋り出してからここを取りに来る。すでに終わっていれば即返るし、
// まだなら await で待つ（T 自身が STAGE_TIMEOUT_MS で打ち切られる）。
app.get("/api/stage/:id", async (req, res) => {
  const entry = stagePickups.get(req.params.id);
  if (!entry) return res.status(404).json({ error: "stage_not_found" });
  stagePickups.delete(req.params.id);
  try {
    res.json(await entry.promise);
  } catch (e) {
    console.warn("[stage] 引き渡しに失敗:", e);
    res.json({});
  }
});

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


/**
 * 返答モデル(R)のシステムメッセージと、そこに使った文脈を組み立てる。
 *
 * ルート本体から切り出してあるのは、同じプロンプトを別の設計（R と T を1回に
 * まとめる案など）でも組み立てて比べられるようにするため。中身は素の抽出で、
 * 挙動は変えていない。
 */
function buildReplyContext({ useEnglish, displayedImageId }) {
  const manifest = loadImageManifest();
  // フロントがいま画面に出している画像。T が「その話題が続いているか」を判断するのに使い、
  // R にも文脈として渡す（「この図の左側が」のように話を続けられるように）。
  const displayedEntry = displayedImageId
    ? manifest.find((e) => e.id === displayedImageId) ?? null
    : null;
  const imageListText = buildImageListText(displayableImages(manifest));
  const todoListText = buildTodoListText(useEnglish);

  const displayedNoteEn = displayedEntry
    ? `\nCURRENTLY ON SCREEN: id="${displayedEntry.id}" (${displayedEntry.title}).`
      + " The user can see it right now."
    : "";
  const displayedNoteJa = displayedEntry
    ? `\n現在画面に表示中の画像: id="${displayedEntry.id}"（${displayedEntry.title}）。`
      + "ユーザーにはいまこれが見えている。"
    : "";

  const system = {
    role: "system",
    content: useEnglish
      ? "You are a voice assistant that speaks naturally and concisely in English. If necessary, you can call tools (todo_*) in response to user requests."
        + " The parenthesised note at the end of a user message (current time, and for the microphone array"
        + " \"speaker: mic-array source #N, azimuth …, elevation …, power …\") is added by the system, not said by the user."
        + " Never read it out or mention it. A different source number or direction may mean a different person is speaking."
        + " The azimuth is seen from you (the avatar): 0° is straight ahead of you, positive angles are to your left,"
        + " negative angles to your right (+90° = your left side, -90° = your right side)."
        + " Your reply is spoken aloud and shown as a subtitle, so write it the way you would SAY it, in a conversational tone:"
        + " short turns of a few sentences, plain spoken language, contractions, and a natural follow-up or question when it fits."
        + " Never use markdown, bullet lists, numbered lists, headings, code blocks or emoji — they cannot be read aloud."
        + " If an answer would be long, give the gist in a sentence or two and offer to go deeper."
        + " IMPORTANT: the paper-* entries below are this lab's OWN papers."
        + " When the user asks about this lab's research, papers, or achievements, pick the ONE that fits best and"
        + " give only the gist of it in three or four sentences, from the description below — do not call search_articles."
        + " Go straight into the content: no preamble about choosing or narrowing down, and no line breaks."
        + " No formulas, variables or symbols (x, f(x) and so on) — they cannot be read aloud, so put them in words."
        + " Keep the whole reply under 400 characters. Save the details until they ask."
        + " The matching figure is put on screen automatically while you talk about it, so you may refer to it"
        + " (\"on the left of this figure…\"). You do not have a tool for that and must not ask for one."
        + " Only the paper figures listed below can go on screen. Anything else (a photo of the lab, a chart of"
        + " results) cannot, so never say you will show it — say plainly that you cannot and describe it in words."
        + " Use search_articles only when nothing below matches, or when the user explicitly asks for other people's / external literature."
        + " search_articles only REQUESTS a search: it returns no results to you. The search runs in the background and is"
        + " reported back later on its own. If the user wants outside literature you MUST call it — merely saying you will"
        + " look it up starts no search. Never invent what the search might find."
        + " The TODO list below is the complete current list — answer questions about it directly, no tool needed."
        + " Do not read the list numbers out; say a due time the way it is written there"
        + " (\"tomorrow at 15:00\"), never as a timestamp."
        + " To complete, remove or re-schedule one, pass its list number (\"1\") or its text as the tool's id."
        + " Call todo_* only to add, complete, remove or change a due date. due_at must be ISO8601(+09:00) or null."
        + "\nThis lab's papers (the figure of whichever one you talk about appears on screen):\n" + imageListText
        + "\nCurrent TODOs:\n" + todoListText
        + displayedNoteEn
      : "あなたは日本語で自然に短めに話す音声アシスタントです。ユーザーの依頼に応じて必要ならツールを呼び出す。"
        + " ユーザー発話の末尾の括弧書き（現在時刻、マイクアレイの話者情報 speaker: 音源番号・方位・仰角・パワー）は"
        + "システムが付けた注記で、ユーザーが言った言葉ではない。読み上げず、話題にもしない。"
        + "音源番号や方位が前の発話と違えば、別の人が話している可能性がある。"
        + "方位（azimuth）はあなた（アバター）から見た角度で、正面が0°、左側が正、右側が負"
        + "（+90°はあなたの左真横、-90°は右真横）。"
        + " 返答は音声で読み上げられ、字幕としても表示される。書き言葉ではなく、実際に声に出して話すとおりの会話調で書くこと:"
        + "敬体（です・ます）で、1回の発話は数文程度に収め、相づちや聞き返し、「〜ですね」「〜しましょうか」のような自然な話し言葉を使う。"
        + "箇条書き・番号付きリスト・見出し・Markdown記法・コードブロック・絵文字は読み上げられないので絶対に使わない。"
        + "長くなる話は要点を一言でまとめて、「詳しく話しましょうか？」のように続きを促す。"
        + " 重要: 下の一覧のうち paper-* は当研究室自身の論文である。"
        + "研究内容・論文・業績について聞かれたら、一覧から最も合うものを1つ選び、その説明文をもとに3〜4文で要点だけ話す（search_articles は呼ばない）。"
        + "「1件に絞ってご紹介します」のような前置きは言わず、いきなり内容から話す。詳しい話は聞かれてから。"
        + "改行は入れず、ひと続きの文章で書く。数式・変数・記号（x, f(x) など）は読み上げられないので使わず、言葉で言い換える。"
        + "返答全体で200文字以内に収めること。"
        + "話している内容に対応する図は自動的に画面に出るので、「この図の左側が」のように触れてよい。"
        + "ただし図の見た目（棒グラフ・折れ線・色・左右など）は、一覧の説明文に書かれていないかぎり"
        + "口にしない。実際に何が描かれているかは見えていない。"
        + "図を出すツールは持っていないし、出してほしいと頼む必要もない。"
        + "画面に出せるのは**下の一覧にある論文の図だけ**。一覧に無いもの（研究室の写真、実験結果の"
        + "グラフなど）は出せないので、「お見せします」「表示します」と言ってはいけない。"
        + "頼まれたら、出せないことを正直に伝えて言葉で説明する。"
        + "表示の仕組みそのもの（「図が画面に出ます」「一覧の図だけ表示されます」など）は、"
        + "出せるかどうかを聞かれたとき以外、自分から言わない。"
        + "一覧に該当がない場合、またはユーザーが明示的に他者・外部の文献を探すよう求めた場合にのみ search_articles を使う。"
        + "search_articles は検索の**受付**であって、その場で結果は返らない。検索はバックグラウンドで走り、"
        + "終わり次第こちらから改めて報告される。"
        + "外部の文献を頼まれたら必ず search_articles を呼ぶこと。"
        + "ツールを呼ばずに「探しますね」とだけ答えてはいけない（呼ばない限り検索は始まらない）。"
        + "検索結果を推測して書いてはいけない。"
        + " 下の TODO 一覧が現在の全件。一覧・件数・期限を聞かれたらこれをそのまま答える（ツールは不要）。"
        + "一覧の番号は内部用なので読み上げない。"
        + "期限は一覧に書いてあるとおり（「明日の15時」）に言い、日時の記号列は読まない。"
        + "完了・削除・期限変更のときは、todo_* の id に一覧の番号（\"1\" など）か"
        + "TODO の文言をそのまま渡せばよい。"
        + "追加・完了・削除・期限変更のときだけ todo_* ツールを呼ぶ。due_at は必ず ISO8601(+09:00) か null。"
        + "\n当研究室の論文（話題にしたものの図が画面に出る）:\n" + imageListText
        + "\n現在の TODO:\n" + todoListText
        + displayedNoteJa,
  };
  return { manifest, displayedEntry, imageListText, todoListText, system };
}

// 2) Chat（APIキーはサーバ側だけ）
// 会話の1ターン。
//
// 2本の呼び出しに分かれている:
//   R（ここ）     … 返答の文章だけを作る。ツールは todo の書き込み系（結果を読まないと
//                   文章が書けない）と search_articles（検索の受付。結果は後便）だけ。
//   T（callStageModel）… アバターの動作・表情・画像の出し入れだけを1回で決める。
//                   R の返答を読んでから走るのでループが無い。
//
// レスポンスの形は分割前と同じ { reply, image?, hideImage?, motion?, expression? }。
// フロントは変更しなくてよい。
app.post("/api/chat", async (req, res) => {
  // このターンで受け付けた文献検索。返答が固まったら会話を渡す（下の finally 代わり）。
  const queuedJobs = [];
  try {
    const { messages, isEnglishConversation, displayedImageId } = req.body ?? {};
    const useEnglish = Boolean(isEnglishConversation);

    const { manifest, displayedEntry, system } = buildReplyContext({
      useEnglish,
      displayedImageId,
    });

    const convo = [system, ...(messages ?? [])];
    // 手元の論文を差し込むのは1リクエストに1回だけ。2回目以降は外部検索に通す
    // （「他の人の論文も」と言われたときに同じ結果を返し続けないため）
    let localPapersOffered = false;

    // R のツールは「結果を読まないと文章が書けないもの」だけ。
    // todo_list は一覧をプロンプトに埋め込んだので渡さない。
    const tools = [
      ...todoTools.filter((t) => t.function?.name !== "todo_list"),
      ...mcpTools,
    ];

    let reply = null;
    const replyStartedAt = Date.now();
    for (let i = 0; i < MAX_TOOL_ROUNDS; i++) {
      const data = await callChatModel(convo, tools);
      const msg = data.choices?.[0]?.message;

      // ツール呼び出しが無い = 返答が出来た
      if (!msg?.tool_calls || msg.tool_calls.length === 0) {
        console.log(`[chat] 返答確定（ツール実行 ${i} 周, ${Date.now() - replyStartedAt}ms, ${(msg?.content ?? "").length}文字）`);
        reply = msg?.content ?? "";
        break;
      }

      // 何周目に何を呼んだかが分からないと、上限に当たる原因を追えない
      console.log(
        `[chat] ${i + 1}/${MAX_TOOL_ROUNDS} 周目: ` +
          msg.tool_calls.map((t) => t.function?.name ?? "?").join(", "),
      );

      convo.push(msg);

      // この周で「検索の受付」だけをしたのか、結果を読む必要のあるツールも呼んだのか。
      // 受付だけなら、もう1周かけて散文を書かせる必要がない（定型文で返す）。
      let queuedSearchThisRound = false;
      let otherToolThisRound = false;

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
          otherToolThisRound = true;
          if (args && args.id !== undefined) args.id = resolveTodoId(args.id);
          out = runTodoTool(name, args);
        } else if (name === "search_articles") {
          // 手元の論文が当たっていれば、外部検索をかける前にそれを返す。
          // 優先順位はまずツール説明とシステムプロンプトで指示しているが、
          // それでも外部検索が選ばれたときのための保険。
          // external_only はモデルの意味判断。キーワードの一致だけでは
          // 「反応予測の論文」と「*他の研究者の*反応予測の論文」を区別できず、
          // 後者まで手元の論文に差し替えてしまう（実測）。
          const skipLocal = localPapersOffered || args?.external_only === true;
          const local = skipLocal ? [] : findManifestMatches(args?.keywords);
          if (local.length > 0) {
            // 手元の論文は即座に返せるので、これは従来どおり同期。もう1周で文章になる。
            otherToolThisRound = true;
            localPapersOffered = true;
            console.log(`[chat] search_articles("${args?.keywords}") -> manifest 優先 ${local.map((m) => m.id).join(", ")}`);
            // 画像を出すのは舞台指示モデル(T)の仕事なので、ここでは表示まではしない。
            // 画像の持ち主を1箇所に寄せておかないと、R と T が別々の図を選びうる。
            out = {
              ok: true,
              source: "local_manifest",
              note:
                "検索キーワードが当研究室自身の論文に当たったので、外部検索は行っていません。"
                + "**これは外部データベースの検索結果ではない**ので、「外部の論文」「他の研究者の論文」"
                + "として紹介してはいけない。当研究室の論文として紹介すること。"
                + "papers の description をもとに1件に絞って紹介してください。対応する図は自動的に画面に出ます。"
                + "ユーザーが求めているのが外部・他者の文献なら、その旨を伝えたうえで"
                + "search_articles をもう一度呼べば外部検索が行われます。",
              papers: local,
            };
          } else {
            // ここで待たない。受け付けて TODO に積み、結果は別便で届ける。
            const job = enqueueSearchJob({ args, useEnglish });
            queuedJobs.push(job);
            queuedSearchThisRound = true;
            out = {
              ok: true,
              status: "queued",
              todo: `文献検索: ${job.keywords}`,
              note:
                "外部検索をバックグラウンドで開始し、TODO に積みました。結果はこのターンには間に合いません。"
                + "ここでは「ちょっとこれから探しますね」とだけ短く答えて終えること。"
                + "検索結果を推測して書いてはいけない。結果が出たら改めて報告されます。",
            };
          }
        } else {
          otherToolThisRound = true;
          out = { ok: false, error: "unknown_tool", name };
        }

        convo.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(out),
        });
      }

      // 検索を受け付けただけの周。ここでもう一度モデルを呼んでも「探しますね」と
      // 書かせるだけなので、往復を1つ節約して定型文で返す。
      if (queuedSearchThisRound && !otherToolThisRound) {
        reply = useEnglish ? QUEUED_REPLY_EN : QUEUED_REPLY_JA;
        console.log(`[chat] 返答確定（検索を受付, ${Date.now() - replyStartedAt}ms）`);
        break;
      }
    }

    if (reply === null) {
      // 上限まで使い切った。ここまでのツール結果は convo に入っているので、定型文で
      // 打ち切らず、ツールを禁止してもう一度だけ呼び、ちゃんとした返答を作らせる。
      console.warn(`[chat] ツール上限 ${MAX_TOOL_ROUNDS} 周に到達。ツール無しで最終応答を取得します`);
      try {
        const data = await callChatModel(convo, null);
        reply = data.choices?.[0]?.message?.content ?? "";
      } catch (e) {
        console.error("[chat] 最終応答の取得に失敗", e?.raw ?? e);
        reply = "";
      }
    }
    if (!reply) {
      // 最後の呼び出しまで失敗したときだけ定型文に落とす
      reply = useEnglish
        ? "Too many tool calls. Please try again with a shorter request."
        : "ツール処理が多いため中断しました。もう一度短く指示してください。";
    }

    // 受け付けた検索ジョブに、このターンの会話を渡す。渡さないとジョブ側が
    // convoReady で待ち続け、報告が永久に出てこない（下の catch でも必ず渡す）。
    for (const job of queuedJobs) job.setConvo([...convo, { role: "assistant", content: reply }]);

    // 舞台指示を**走らせて、待たずに**返す。フロントは reply をすぐ TTS に流し、
    // その裏で /api/stage/${stageId} を取りに来る。
    const lastUserText = [...(messages ?? [])].reverse().find((m) => m?.role === "user")?.content ?? "";
    const stageId = startStage({
      reply,
      userText: lastUserText,
      manifest,
      displayedEntry,
    });

    // pendingSearch > 0 のあいだ、フロントは /api/chat/pending を見に来る。
    res.json({ reply, stageId, pendingSearch: countPendingSearches() });
  } catch (e) {
    // 途中で落ちても、受け付けた検索は宙に浮かせない
    for (const job of queuedJobs) {
      job.setConvo([{ role: "user", content: `${job.keywords} に関する文献を探して。` }]);
    }
    // callChatModel は OpenAI の生レスポンスを e.raw に載せてくる
    res.status(500).json({ error: e?.raw ?? String(e) });
  }
});

// 2b) バックグラウンドで走らせた文献検索の結果を取りに来る口。
//
// フロントは「考えても喋ってもいない」ときだけここを叩く。返す形は /api/chat と同じ
// { reply, image?, hideImage?, motion?, expression? } なので、受け取ったあとの処理
// （画像・アバター・TTS）は普通のターンとまったく同じ経路に乗る。
app.get("/api/chat/pending", async (req, res) => {
  try {
    const ready = [...searchJobs.values()].find((j) => j.status === "done");
    if (!ready) return res.json({ reply: null, pending: countPendingSearches() });

    // 取り出しは await の前に確定させる。ポーリングが重なっても二重に喋らせない。
    searchJobs.delete(ready.id);
    if (ready.todoId) runTodoTool("todo_remove", { id: ready.todoId });

    const manifest = loadImageManifest();
    const displayedImageId =
      typeof req.query.displayedImageId === "string" && req.query.displayedImageId
        ? req.query.displayedImageId
        : null;
    const displayedEntry = displayedImageId
      ? manifest.find((e) => e.id === displayedImageId) ?? null
      : null;
    // 舞台指示は引き渡しの瞬間に走らせる。検索が終わった時点ではなく、ここなのは
    // 「いま画面に何が出ているか」が分かるのがこの瞬間だけだから。ここでも待たない。
    const stageId = startStage({
      reply: ready.reply,
      userText: `（${ready.keywords} の文献検索を頼んでいた）`,
      manifest,
      displayedEntry,
    });
    console.log(`[search] ${ready.id} 引き渡し（受付から ${Date.now() - ready.startedAt}ms）`);
    res.json({ reply: ready.reply, stageId, searchId: ready.id, pending: countPendingSearches() });
  } catch (e) {
    console.error("[search] 引き渡しに失敗", e?.raw ?? e);
    res.status(500).json({ error: String(e?.raw ?? e) });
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

// ---- 接続先一覧（パネル用） ----
// Express が自分で繋ぎに行く先だけをここで扱う。/api と /arrayx の行き先は Vite の
// 中継なので vite.config.ts の /__labchat/connections 側にある。
async function probeUrl(url) {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1500) });
    let detail;
    try {
      const j = await r.json();
      if (j && typeof j === "object" && j.features) detail = `features=${[].concat(j.features).join(",")}`;
    } catch {}
    return { reachable: true, httpStatus: r.status, ...(detail ? { detail } : {}) };
  } catch (e) {
    const error = e?.name === "TimeoutError" ? "timeout" : (e?.cause?.code ?? e?.message ?? String(e));
    return { reachable: false, error };
  }
}

async function describeVoicevox() {
  return {
    id: "voicevox",
    url: PY_TTS_BASE,
    defaultUrl: PY_TTS_DEFAULT,
    saved: savedServerTargets.voicevox !== undefined,
    status: await probeUrl(`${PY_TTS_BASE}/health`),
  };
}

function describeMcp() {
  return {
    id: "mcp",
    url: `stdio: ${MCP_PYTHON} ${path.relative(path.resolve(__dirname, ".."), MCP_REFERENCE_SERVER)}`,
    // 子プロセスは初回の文献検索で起動する（getMcpClient）。未起動は異常ではない。
    status: mcpClientPromise ? { reachable: true, detail: "started" } : { reachable: null, detail: "not started" },
  };
}

app.get("/api/connections", async (_req, res) => {
  res.json({ connections: [await describeVoicevox(), describeMcp()] });
});

app.put("/api/connections/voicevox", async (req, res) => {
  const raw = req.body?.url;
  let next = PY_TTS_DEFAULT;
  if (raw != null) {
    next = normalizeTargetUrl(raw);
    if (!next) return res.status(400).json({ error: `invalid url: ${raw}` });
  }
  PY_TTS_BASE = next;
  if (next === PY_TTS_DEFAULT) delete savedServerTargets.voicevox;
  else savedServerTargets.voicevox = next;
  try {
    fs.mkdirSync(path.dirname(SERVER_TARGETS_STORE), { recursive: true });
    fs.writeFileSync(SERVER_TARGETS_STORE, JSON.stringify(savedServerTargets, null, 2) + "\n");
  } catch (e) {
    console.warn("[connections] 保存に失敗:", e);
  }
  console.log(`[connections] VOICEVOX -> ${PY_TTS_BASE}`);
  res.json(await describeVoicevox());
});

// MCP の子プロセスを作り直す。次の文献検索で新しく spawn されるので、
// reference_search.py を編集したときに Express ごと再起動しなくて済む。
app.post("/api/connections/mcp/reconnect", async (_req, res) => {
  const old = mcpClientPromise;
  mcpClientPromise = null;
  if (old) {
    try {
      await (await old).close();
    } catch (e) {
      console.warn("[connections] MCP の終了でエラー:", e?.message ?? e);
    }
  }
  console.log("[connections] MCP クライアントを破棄（次の検索で再起動）");
  res.json(describeMcp());
});

// 0.0.0.0 を明示。フロントエンド (Vite) はこのサーバーへ /api を server-side でプロキシ
// するので、ブラウザが直接ここへ触るのは LAN からのデバッグ用途くらい。
app.listen(8787, "0.0.0.0", () => {
  const lanAddrs = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => i.address);
  console.log("Backend listening on http://localhost:8787");
  console.log(
    `  LLM: ${CHAT_MODEL} via ${OPENAI_API_MODE === "chat"
      ? "/v1/chat/completions (reasoning_effort=none)"
      : `/v1/responses (reasoning_effort R=${REPLY_REASONING_EFFORT}, T=${STAGE_REASONING_EFFORT})`}  [LABCHAT_OPENAI_API=${OPENAI_API_MODE}]`,
  );
  for (const addr of lanAddrs) {
    console.log(`  (LAN)         http://${addr}:8787`);
  }
});
