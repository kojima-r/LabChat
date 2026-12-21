// LabChat が繋いでいる先の一覧と、その行き先の変更。
//
// 行き先を持っている場所が3つあるので、それぞれに問い合わせて1つの一覧にまとめる。
//   - Vite の中継（/api → Express、/arrayx → MicArrayX）: GET/PUT /__labchat/connections
//     （vite.config.ts の connectionsPlugin）。/api を誤った先に向けても直せるよう Vite 側にある。
//   - Express が自分で繋ぐ先（VOICEVOX、MCP の子プロセス）: GET/PUT /api/connections
//   - ブラウザが直接繋ぐ先（OpenAI Realtime）: 固定なのでここで書く。

export type ConnectionId = "api" | "arrayx" | "voicevox" | "mcp" | "openai-realtime";

export type ConnectionStatus = {
  /** null は「まだ繋いでいないだけ」（MCP の未起動など） */
  reachable: boolean | null;
  httpStatus?: number;
  error?: string;
  detail?: string;
};

export type ConnectionEntry = {
  id: ConnectionId;
  url: string;
  defaultUrl?: string;
  /** パネルで保存した値が効いている（既定値ではない） */
  saved?: boolean;
  /** Host/Port を変えられるか */
  editable: boolean;
  status: ConnectionStatus | null;
};

const VITE_BASE = "/__labchat/connections";
const EXPRESS_BASE = "/api/connections";

const EDITABLE: ConnectionId[] = ["api", "arrayx", "voicevox"];

async function getJson(url: string, init?: RequestInit) {
  const r = await fetch(url, { cache: "no-store", ...init });
  const text = await r.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`${url}: HTTP ${r.status} ${text.slice(0, 120)}`);
  }
  if (!r.ok) {
    const msg = (body as { error?: string } | null)?.error ?? `HTTP ${r.status}`;
    throw new Error(`${url}: ${msg}`);
  }
  return body;
}

function asEntries(body: unknown): ConnectionEntry[] {
  const list = (body as { connections?: Omit<ConnectionEntry, "editable">[] } | null)?.connections ?? [];
  return list.map((c) => ({ ...c, editable: EDITABLE.includes(c.id) }));
}

/**
 * 一覧を取る。片方に届かなくても（/api の行き先を誤った等）もう片方は出したいので、
 * 失敗した側は status にエラーを入れた行として返す。
 */
export async function listConnections(): Promise<ConnectionEntry[]> {
  const [vite, express] = await Promise.allSettled([getJson(VITE_BASE), getJson(EXPRESS_BASE)]);
  const out: ConnectionEntry[] = [];
  if (vite.status === "fulfilled") out.push(...asEntries(vite.value));
  else {
    // Vite のプラグインが無い＝dev サーバーが古いか、npm run build の静的配信
    const error = `接続先の設定を取得できません（${String((vite.reason as Error)?.message ?? vite.reason)}）`;
    out.push({ id: "api", url: "?", editable: false, status: { reachable: false, error } });
    out.push({ id: "arrayx", url: "?", editable: false, status: { reachable: false, error } });
  }
  if (express.status === "fulfilled") out.push(...asEntries(express.value));
  else {
    const error = `バックエンドに届きません（${String((express.reason as Error)?.message ?? express.reason)}）`;
    out.push({ id: "voicevox", url: "?", editable: false, status: { reachable: false, error } });
    out.push({ id: "mcp", url: "?", editable: false, status: { reachable: false, error } });
  }
  out.push({
    id: "openai-realtime",
    url: "wss://api.openai.com/v1/realtime",
    editable: false,
    status: null,
  });
  return out;
}

/** 行き先を変える。url に null を渡すと既定値に戻す。 */
export async function setConnectionUrl(id: ConnectionId, url: string | null): Promise<ConnectionEntry> {
  const base = id === "voicevox" ? EXPRESS_BASE : VITE_BASE;
  if (!EDITABLE.includes(id)) throw new Error(`${id} は変更できません`);
  const body = await getJson(`${base}/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }),
  });
  return { ...(body as Omit<ConnectionEntry, "editable">), editable: true };
}

export async function reconnectMcp(): Promise<void> {
  await getJson(`${EXPRESS_BASE}/mcp/reconnect`, { method: "POST" });
}

/** "http://host:port" を入力欄用に分解する。 */
export function splitUrl(url: string): { scheme: "http" | "https"; host: string; port: string } {
  try {
    const u = new URL(url);
    return {
      scheme: u.protocol === "https:" ? "https" : "http",
      host: u.hostname,
      port: u.port,
    };
  } catch {
    return { scheme: "http", host: "", port: "" };
  }
}

/** 入力欄から URL を組み立てる。不正なら null。IPv6 は角括弧を補う。 */
export function joinUrl(scheme: string, host: string, port: string): string | null {
  let h = host.trim();
  const p = port.trim();
  if (!h) return null;
  if (h.includes(":") && !h.startsWith("[")) h = `[${h}]`;
  if (p && !/^\d{1,5}$/.test(p)) return null;
  if (p && Number(p) > 65535) return null;
  try {
    const u = new URL(`${scheme}://${h}${p ? `:${p}` : ""}`);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

// ---- MicArrayX の書き起こしエンジン（OpenAI / ローカル ASR）----
// MicArrayX の GET/PATCH /api/transcription（/arrayx 経由）。設定は MicArrayX 全体で1つで、
// visualize や他の LabChat と共通。

export type LocalAsrStatus = {
  backend: string | null;
  /** stopped / starting（モデル読み込み中）/ ready / error */
  state: string;
  /** MicArrayX が起動したプロセスか（false は手で起動済みのものを使っている） */
  managed: boolean;
  model: string | null;
  error: string | null;
  /** MicArrayX から見たローカル ASR の Host/Port */
  host: string;
  port: number;
};

export type ArrayXEngineInfo = {
  stream_id: string;
  engine: "openai" | "local";
  engines: string[];
  local_backend: string;
  local_backends: string[];
  url: string;
  model: string | null;
  local: LocalAsrStatus | null;
  available: boolean;
  reason: string | null;
};

const ARRAYX_TRANSCRIPTION = "/arrayx/api/transcription";

export async function getArrayXEngine(): Promise<ArrayXEngineInfo> {
  const body = (await getJson(ARRAYX_TRANSCRIPTION)) as Partial<ArrayXEngineInfo> | null;
  if (!body || typeof body.engine !== "string") {
    throw new Error("この MicArrayX は書き起こしエンジンの切り替えに対応していません（古いバージョン）");
  }
  return body as ArrayXEngineInfo;
}

export async function setArrayXEngine(
  streamId: string,
  change: {
    engine?: string;
    local_backend?: string;
    local_host?: string;
    local_port?: number;
    restart?: boolean;
  },
): Promise<ArrayXEngineInfo> {
  return (await getJson(ARRAYX_TRANSCRIPTION, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ stream_id: streamId, ...change }),
  })) as ArrayXEngineInfo;
}
