// MicArrayX（MicArrayX/micarrayx/online/server.py）の音源別書き起こしを、
// ブラウザのマイク入力の代わりに受け取るクライアント。
//
// サーバーは1本の SSE（/api/events）で config / frame / transcription などを流す。
// 書き起こしは**音源ごとのオプトイン**で、PATCH /api/transcription で有効にしない限り
// 何も来ない。そこでこのクライアントは frame の enhanced_sources に新しい音源
// （audio_stream_id）が現れるたびに自動で有効化する。サーバー側の上限は同時8音源。
//
// transcription イベントは差分ではなく**スナップショット**（各セッションの直近20発話）
// なので、item_id ごとに「どこまで見たか」を持ち、伸びた分を delta、final になった
// 瞬間を1回だけ final として通知する。接続時点で既に final だった発話は流さない
// （再接続のたびに過去の発話へ返事をし直さないため）。
//
// 通信は Vite の dev proxy（/arrayx → LABCHAT_ARRAYX_URL）を通す。LAN モードは HTTPS
// なので、http の MicArrayX サーバーを直接叩くと mixed content で弾かれる。

/** 1発話に付けるメタ情報。方向は書き起こし完了時点で分かっている最新の値。 */
export type ArrayXUtteranceMeta = {
  source: "arrayx";
  /** トラッカーが振った音源 ID（同じ方向から続けて話している間は同じ値） */
  sourceId: number;
  audioStreamId: string;
  sessionId: string;
  itemId: string;
  /** サーバーのストリーム ID（サーバー再起動で変わる） */
  streamId: string;
  azimuthDeg?: number;
  elevationDeg?: number;
  directionId?: number;
  /** MUSIC の検出パワー [dB]（届いていれば） */
  powerDb?: number;
  /** その音源の書き起こしセッションを始めた時刻（UNIX 秒） */
  sessionStartedAt?: number;
  /**
   * 発話の長さ [ms]。MicArrayX が送る voiced_seconds（声があった時間）。
   * それが無い旧版では、途中結果を最初に受けてから確定までの経過（途中結果が無ければ undefined）。
   */
  durationMs?: number;
};

export type ArrayXHandlers = {
  /** 書き起こし途中のテキスト（その発話の累積） */
  onPartial: (text: string, meta: ArrayXUtteranceMeta) => void;
  onFinal: (text: string, meta: ArrayXUtteranceMeta) => void;
  onStatus?: (message: string) => void;
  onError?: (message: string) => void;
};

export type ArrayXConnection = {
  close: () => void;
  /**
   * MicArrayX 側の書き起こし言語を変える（"ja" / "en" / "auto"）。サーバー全体の設定なので、
   * 同じサーバーを見ている他の画面（visualize など）にも効く。走っている書き起こしは
   * 再接続せずに切り替わる。サーバーが再起動したら、接続し直したときに送り直す。
   */
  setLanguage: (language: string) => void;
};

type SourceInfo = {
  azimuth_deg?: number;
  elevation_deg?: number;
  direction_id?: number;
  power?: number;
  power_db?: number;
};

type Session = {
  session_id: string;
  audio_stream_id: string;
  source_id: number;
  enabled: boolean;
  state: string;
  error: string | null;
  started_at?: number;
  utterances: {
    item_id: string;
    text: string;
    final: boolean;
    /** MicArrayX が送った音声の長さ（前後の余白込み）。旧版の MicArrayX には無い */
    duration_seconds?: number;
    /** そのうち声があった時間（エネルギーゲートを超えた分）＝話していた長さ */
    voiced_seconds?: number;
  }[];
};

export const ARRAYX_BASE = "/arrayx";

export function connectArrayX(
  handlers: ArrayXHandlers,
  base = ARRAYX_BASE,
  options: { language?: string } = {},
): ArrayXConnection {
  const es = new EventSource(`${base}/api/events`);
  let closed = false;
  // 書き起こし言語。サーバーは起動オプション（既定 ja）で動いているので、接続のたびに送る
  let language = options.language;
  // サーバーが現在使っている言語（config / transcription スナップショットから）
  let serverLanguage: string | null | undefined;
  let streamId: string | null = null;
  let lastRevision = -1;
  // 接続直後の最初のスナップショットか（それまでに final だった発話は流さない）
  let primed = false;
  // 音源ごとの最新の方向。発話の final は音源が消えた後に届くことが多いので、消えても残す。
  const sources = new Map<number, SourceInfo>();
  // 自動で有効化を試みた audio_stream_id（失敗しても毎フレーム叩き直さない）
  const requested = new Set<string>();
  // item_id -> 既に通知した状態
  const seen = new Map<string, { text: string; final: boolean; firstAt?: number }>();

  const enable = async (audioStreamId: string) => {
    if (requested.has(audioStreamId) || !streamId) return;
    requested.add(audioStreamId);
    try {
      const r = await fetch(`${base}/api/transcription`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stream_id: streamId, audio_stream_id: audioStreamId, enabled: true }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        // 「既に終了した音源」は普通に起こる（短い物音）。黙ってよい
        console.warn("[arrayx] 書き起こしを有効にできません:", audioStreamId, body?.error);
        return;
      }
      if (!closed) consumeTranscription(body);
    } catch (e) {
      if (!closed) console.warn("[arrayx] PATCH /api/transcription 失敗:", e);
    }
  };

  const sendLanguage = async () => {
    if (!language || !streamId || closed) return;
    const wanted = language === "auto" ? null : language;
    if (serverLanguage === wanted) return;
    try {
      const r = await fetch(`${base}/api/transcription`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stream_id: streamId, language }),
      });
      const body = await r.json().catch(() => ({}));
      if (!r.ok) {
        handlers.onError?.(`MicArrayX の書き起こし言語を ${language} にできません: ${body?.error ?? r.status}`);
        return;
      }
      if (closed) return;
      serverLanguage = body.language ?? null;
      console.log("[arrayx] 書き起こし言語:", serverLanguage ?? "auto");
      consumeTranscription(body);
    } catch (e) {
      if (!closed) console.warn("[arrayx] 書き起こし言語の変更に失敗:", e);
    }
  };

  const metaFor = (s: Session, itemId: string, durationMs?: number): ArrayXUtteranceMeta => {
    const src = sources.get(s.source_id) ?? {};
    const power = src.power_db ?? src.power;
    return {
      source: "arrayx",
      sourceId: s.source_id,
      audioStreamId: s.audio_stream_id,
      sessionId: s.session_id,
      itemId,
      streamId: streamId ?? "",
      azimuthDeg: num(src.azimuth_deg),
      elevationDeg: num(src.elevation_deg),
      directionId: num(src.direction_id),
      powerDb: num(power),
      sessionStartedAt: num(s.started_at),
      durationMs,
    };
  };

  const consumeTranscription = (snap: {
    stream_id?: string; revision?: number; language?: string | null; sessions?: Session[];
  }) => {
    if (!snap || snap.stream_id !== streamId || !Array.isArray(snap.sessions)) return;
    if (snap.language !== undefined) serverLanguage = snap.language;
    if (typeof snap.revision === "number") {
      if (snap.revision < lastRevision) return;
      lastRevision = snap.revision;
    }
    for (const s of snap.sessions) {
      if (s.state === "error" && s.error) handlers.onError?.(`音源#${s.source_id}: ${s.error}`);
      for (const u of s.utterances ?? []) {
        const prev = seen.get(u.item_id);
        if (!primed) {
          // 接続前からある発話は既読扱い（未確定のものは続きだけ流す）
          seen.set(u.item_id, { text: u.text, final: u.final });
          continue;
        }
        if (prev?.final) continue;
        const now = performance.now();
        const firstAt = prev?.firstAt ?? (u.text ? now : undefined);
        if (u.final) {
          seen.set(u.item_id, { text: u.text, final: true, firstAt });
          // 発話の長さは MicArrayX が送ってくる「声があった時間」を使う。途中結果の到着から
          // 確定までの時間で代用すると、途中結果が来ないまま確定する（ローカル ASR の短い発話）
          // と 0ms になり、MIN_UTTERANCE_MS で相づち扱いされて返答が作られなかった。
          // 旧版の MicArrayX（値なし）のときだけ従来の計り方にし、途中結果が無ければ「不明」にする。
          const durationMs = typeof u.voiced_seconds === "number"
            ? Math.round(u.voiced_seconds * 1000)
            : prev?.firstAt != null ? Math.round(now - prev.firstAt) : undefined;
          handlers.onFinal(u.text, metaFor(s, u.item_id, durationMs));
        } else if (u.text !== prev?.text) {
          seen.set(u.item_id, { text: u.text, final: false, firstAt });
          handlers.onPartial(u.text, metaFor(s, u.item_id));
        }
      }
    }
    primed = true;
    // 終わった発話の既読表を無制限に溜めない（サーバーも直近20件しか返さない）
    if (seen.size > 400) {
      for (const key of [...seen.keys()].slice(0, seen.size - 200)) seen.delete(key);
    }
  };

  // SSE の中身はサーバーの JSON。形は各ハンドラで検めながら読む
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const listen = (name: string, fn: (data: any) => void) => {
    es.addEventListener(name, (ev) => {
      if (closed) return;
      try {
        fn(JSON.parse((ev as MessageEvent).data));
      } catch (e) {
        console.error(`[arrayx] ${name} イベントの処理に失敗:`, e);
      }
    });
  };

  listen("config", (cfg) => {
    if (cfg.stream_id !== streamId) {
      // サーバーが再起動した。ID 系の状態は全部作り直す
      streamId = cfg.stream_id;
      lastRevision = -1;
      primed = false;
      requested.clear();
      sources.clear();
      seen.clear();
    }
    const t = cfg.transcription;
    if (t && t.language !== undefined) serverLanguage = t.language;
    void sendLanguage();
    if (t && t.available === false) {
      handlers.onError?.(`MicArrayX の書き起こしが使えません: ${t.reason ?? "理由不明"}`);
    } else {
      handlers.onStatus?.(`connected (${cfg.device ?? "?"}, ${cfg.channels ?? "?"}ch)`);
    }
  });
  listen("status", (st) => {
    if (st.state === "error") handlers.onError?.(`MicArrayX: ${st.error ?? "error"}`);
    else handlers.onStatus?.(st.state);
  });
  listen("frame", (frame) => {
    if (frame.stream_id !== streamId) return;
    for (const t of frame.result?.tracks ?? []) remember(t);
    for (const t of frame.result?.sources ?? []) remember(t);
    for (const t of frame.enhanced_sources ?? []) {
      remember(t);
      if (typeof t.audio_stream_id === "string") void enable(t.audio_stream_id);
    }
  });
  listen("transcription", consumeTranscription);

  function remember(t: Record<string, unknown>) {
    if (typeof t?.source_id !== "number") return;
    sources.set(t.source_id, { ...sources.get(t.source_id), ...pickSource(t) });
  }

  es.onerror = () => {
    // EventSource は自動で再接続する（サーバーは retry: 1500 を指定している）
    if (!closed) handlers.onStatus?.("reconnecting…");
  };

  return {
    close: () => {
      closed = true;
      es.close();
    },
    setLanguage: (next: string) => {
      language = next;
      void sendLanguage();
    },
  };
}

function pickSource(t: Record<string, unknown>): SourceInfo {
  const out: SourceInfo = {};
  for (const k of ["azimuth_deg", "elevation_deg", "direction_id", "power", "power_db"] as const) {
    const v = num(t[k]);
    if (v != null) out[k] = v;
  }
  return out;
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** LLM に渡すユーザー発話に添える注記（英語固定: Current time 注記と同じ扱い） */
/**
 * Azimuth convention, as seen from the AI (the avatar): 0° = straight ahead,
 * positive = to its left, negative = to its right. The note spells the side out
 * as well, so the model does not have to remember which sign is which.
 */
export function describeAzimuth(deg: number): string {
  const a = Math.round(((deg + 180) % 360 + 360) % 360 - 180);
  const side = Math.abs(a) <= 10 ? "in front of you" : Math.abs(a) >= 170 ? "behind you"
    : a > 0 ? "to your left" : "to your right";
  return `azimuth ${a > 0 ? "+" : ""}${a}° ${side}`;  // no parentheses: the subtitle regex strips "(Current time:[^)]*)"
}

export function describeArrayXMeta(m: ArrayXUtteranceMeta): string {
  const parts = [`speaker: mic-array source #${m.sourceId}`];
  if (m.azimuthDeg != null) parts.push(describeAzimuth(m.azimuthDeg));
  if (m.elevationDeg != null) parts.push(`elevation ${Math.round(m.elevationDeg)}°`);
  if (m.powerDb != null) parts.push(`power ${m.powerDb.toFixed(1)} dB`);
  return parts.join(", ");
}
