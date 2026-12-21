import { Fragment, useCallback, useEffect, useState } from "react";
import ArrayXAsrRow from "./ArrayXAsrRow";
import {
  joinUrl,
  listConnections,
  reconnectMcp,
  setConnectionUrl,
  splitUrl,
  type ConnectionEntry,
  type ConnectionId,
  type ConnectionStatus,
} from "../connections";

// 接続先一覧（パネル）。各行の Host/Port を変えて「保存して再接続」すると、
// 中継先（Vite / Express）の行き先が起動中に差し替わり、その接続を使っている入力
// （ArrayX / マイク）が動いていれば張り直す。

type Props = {
  isEnglish: boolean;
  /** いま生きている音声入力 */
  inputSource: "mic" | "arrayx" | null;
  /** その入力が動いていれば止めて張り直す（App 側の stopMic → start*） */
  onRestartInput: (kind: "mic" | "arrayx") => void;
  /** 行に添える現在の状態（ArrayX の接続状況など） */
  liveNotes?: Partial<Record<ConnectionId, string>>;
};

const LABELS: Record<ConnectionId, { ja: [string, string]; en: [string, string] }> = {
  api: {
    ja: ["バックエンド", "チャット・音声合成・TODO"],
    en: ["Backend", "chat, speech synthesis, TODO"],
  },
  arrayx: {
    ja: ["MicArrayX", "マイクアレイの書き起こし"],
    en: ["MicArrayX", "mic-array transcripts"],
  },
  voicevox: {
    ja: ["TTS", "VOICEVOX/Irodori-TTS（バックエンド）経由で接続"],
    en: ["TTS", "VOICEVOX/Irodori-TTS, connected via the backend"],
  },
  mcp: {
    ja: ["文献検索 MCP", "バックエンドが起動するプロセス。初回の検索で起動"],
    en: ["Paper search MCP", "process started by the backend on the first search"],
  },
  "openai-realtime": {
    ja: ["OpenAI Realtime", "マイク入力の書き起こし。ブラウザから直接（固定）"],
    en: ["OpenAI Realtime", "mic transcription, straight from the browser (fixed)"],
  },
};

function statusView(s: ConnectionStatus | null, en: boolean): { dot: string; text: string } {
  if (!s) return { dot: "⚪", text: en ? "not checked" : "確認対象外" };
  if (s.reachable === null) return { dot: "⚪", text: s.detail ?? "" };
  if (!s.reachable) return { dot: "🔴", text: (en ? "unreachable: " : "接続できません: ") + (s.error ?? "") };
  const code = s.httpStatus;
  const extra = s.detail ? ` ${s.detail}` : "";
  if (code !== undefined && code >= 400) {
    return {
      dot: "🟡",
      text: en
        ? `responded HTTP ${code} — a different server or an old process?${extra}`
        : `応答 HTTP ${code}（別のサーバーか古いプロセス？）${extra}`,
    };
  }
  return { dot: "🟢", text: `OK${code !== undefined ? ` (HTTP ${code})` : ""}${extra}` };
}

const inputStyle = {
  padding: "3px 6px",
  borderRadius: 6,
  border: "1px solid #999",
  background: "#fff",
  color: "#111",
} as const;

function Row({
  entry,
  en,
  busy,
  liveNote,
  onSave,
  onReset,
  onReconnect,
}: {
  entry: ConnectionEntry;
  en: boolean;
  busy: boolean;
  liveNote?: string;
  onSave: (url: string) => void;
  onReset: () => void;
  onReconnect: () => void;
}) {
  const initial = splitUrl(entry.url);
  const [scheme, setScheme] = useState(initial.scheme);
  const [host, setHost] = useState(initial.host);
  const [port, setPort] = useState(initial.port);

  const next = joinUrl(scheme, host, port);
  const dirty = next !== null && next !== entry.url;
  const [title, purpose] = LABELS[entry.id][en ? "en" : "ja"];
  const st = statusView(entry.status, en);

  return (
    <div style={{ padding: "8px 0", borderBottom: "1px solid #ccc" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: 8 }}>
        <strong>{title}</strong>
        <span style={{ fontSize: 12, opacity: 0.7 }}>{purpose}</span>
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 4 }}>
        {entry.editable ? (
          <>
            <select value={scheme} onChange={(e) => setScheme(e.target.value as "http" | "https")} style={inputStyle}>
              <option value="http">http</option>
              <option value="https">https</option>
            </select>
            <span>://</span>
            <input
              value={host}
              onChange={(e) => setHost(e.target.value)}
              placeholder="host"
              aria-label={`${title} host`}
              style={{ ...inputStyle, width: 160 }}
            />
            <span>:</span>
            <input
              value={port}
              onChange={(e) => setPort(e.target.value)}
              placeholder="port"
              inputMode="numeric"
              aria-label={`${title} port`}
              style={{ ...inputStyle, width: 64 }}
            />
            <button onClick={() => next && onSave(next)} disabled={busy || next === null}>
              {dirty ? (en ? "Save & reconnect" : "保存して再接続") : en ? "Reconnect" : "再接続"}
            </button>
            <button
              onClick={onReset}
              disabled={busy || !entry.saved}
              title={entry.defaultUrl ? `${en ? "default" : "既定"}: ${entry.defaultUrl}` : undefined}
            >
              {en ? "Reset to default" : "既定に戻す"}
            </button>
            {next === null && (
              <span style={{ color: "#b00", fontSize: 12 }}>{en ? "invalid host/port" : "Host/Port が不正です"}</span>
            )}
          </>
        ) : (
          <>
            <code style={{ fontSize: 12 }}>{entry.url}</code>
            {(entry.id === "mcp" || entry.id === "openai-realtime") && (
              <button onClick={onReconnect} disabled={busy}>
                {en ? "Reconnect" : "再接続"}
              </button>
            )}
          </>
        )}
      </div>
      <div style={{ fontSize: 12, marginTop: 4 }}>
        {st.dot} {st.text}
        {entry.saved && (
          <span style={{ opacity: 0.7 }}>
            {" "}
            · {en ? "saved value (default" : "保存値（既定"} {entry.defaultUrl})
          </span>
        )}
        {liveNote && <span style={{ opacity: 0.8 }}> · {liveNote}</span>}
      </div>
    </div>
  );
}

export default function ConnectionsPanel({ isEnglish, inputSource, onRestartInput, liveNotes }: Props) {
  const [entries, setEntries] = useState<ConnectionEntry[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 書き起こし行（MicArrayX）に「取り直して」を伝える
  const [asrRefreshKey, setAsrRefreshKey] = useState(0);

  const refresh = useCallback(async () => {
    setBusy(true);
    setAsrRefreshKey((n) => n + 1);
    try {
      setEntries(await listConnections());
      setError(null);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    let alive = true;
    listConnections()
      .then((list) => alive && setEntries(list))
      .catch((e) => alive && setError(String(e?.message ?? e)));
    return () => {
      alive = false;
    };
  }, []);

  // その接続を使っている入力が動いていれば張り直す
  const restartUsers = (id: ConnectionId) => {
    if (id === "arrayx" && inputSource === "arrayx") onRestartInput("arrayx");
    // マイク入力はトークン取得に /api を使うので、/api を変えたときも張り直す
    if ((id === "openai-realtime" || id === "api") && inputSource === "mic") onRestartInput("mic");
  };

  const run = async (id: ConnectionId, action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      setError(null);
      restartUsers(id);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
    await refresh();
  };

  return (
    <section
      style={{
        marginTop: 18,
        padding: 12,
        border: "1px solid #aaa",
        borderRadius: 10,
        background: "#e4e4e4",
        color: "#111",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <h2 style={{ margin: 0, fontSize: "1rem" }}>{isEnglish ? "Connections" : "接続先"}</h2>
        <button onClick={() => void refresh()} disabled={busy}>
          {isEnglish ? "Check again" : "再確認"}
        </button>
        {busy && <span style={{ fontSize: 12, opacity: 0.7 }}>…</span>}
      </div>
      <p style={{ margin: "4px 0 6px", fontSize: 12, opacity: 0.7 }}>
        {isEnglish
          ? "Changes take effect immediately and are kept across restarts. Every browser on this LabChat shares them."
          : "変更はすぐ反映され、再起動後も保持されます。この LabChat を開いている全ブラウザで共通です。"}
      </p>
      {error && <p style={{ margin: "4px 0", color: "#b00", fontSize: 12 }}>{error}</p>}
      {entries.map((entry) => (
        // url を key に含め、サーバー側の値が変わったら（保存・既定に戻す）入力欄を作り直す
        <Fragment key={`${entry.id} ${entry.url}`}>
        <Row
          entry={entry}
          en={isEnglish}
          busy={busy}
          liveNote={liveNotes?.[entry.id]}
          onSave={(url) => void run(entry.id, () => setConnectionUrl(entry.id, url))}
          onReset={() => void run(entry.id, () => setConnectionUrl(entry.id, null))}
          onReconnect={() =>
            void run(entry.id, async () => {
              if (entry.id === "mcp") await reconnectMcp();
            })
          }
        />
        {/* MicArrayX の直後に、その書き起こしの接続先（OpenAI / ローカル ASR） */}
        {entry.id === "arrayx" && <ArrayXAsrRow en={isEnglish} refreshKey={asrRefreshKey} />}
        </Fragment>
      ))}
    </section>
  );
}
