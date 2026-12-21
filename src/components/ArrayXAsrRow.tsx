import { useCallback, useEffect, useState } from "react";
import { getArrayXEngine, setArrayXEngine, type ArrayXEngineInfo } from "../connections";

// 接続先パネルの「書き起こし（MicArrayX）」行。MicArrayX が音声認識に使う先
// （OpenAI Realtime / ローカル ASR）と、ローカルのモデル（faster-whisper / Qwen3-ASR）を切り替える。
// 切り替えると MicArrayX が書き起こし中のセッションを新しい先へ張り直す。ローカルは
// MicArrayX がサーバーを起動するので、モデルの読み込みが終わるまで（CPU だと数十秒〜）
// 「起動中」になる。その間は数秒ごとに状態を取り直す。

const BACKEND_LABELS: Record<string, string> = {
  "faster-whisper": "faster-whisper",
  "qwen3-asr": "Qwen3-ASR",
};

const selectStyle = {
  padding: "3px 6px",
  borderRadius: 6,
  border: "1px solid #999",
  background: "#fff",
  color: "#111",
} as const;

type Props = {
  en: boolean;
  /** パネルの「再確認」で増える。変わったら取り直す */
  refreshKey: number;
};

function statusLine(info: ArrayXEngineInfo, en: boolean): { dot: string; text: string } {
  if (info.engine === "openai") {
    return info.available
      ? { dot: "🟢", text: `OpenAI Realtime (${info.model ?? ""})` }
      : { dot: "🔴", text: info.reason ?? "" };
  }
  const local = info.local;
  const model = local?.model ?? "";
  const byHand = local && !local.managed && local.state === "ready"
    ? (en ? " — using a server started by hand" : "（手動で起動済みのサーバーを使用）")
    : "";
  switch (local?.state) {
    case "ready":
      return { dot: "🟢", text: `${model}${byHand}` };
    case "starting":
      return {
        dot: "🟡",
        text: en
          ? `starting ${BACKEND_LABELS[info.local_backend] ?? info.local_backend} (loading the model)…`
          : `${BACKEND_LABELS[info.local_backend] ?? info.local_backend} を起動中（モデル読み込み中）…`,
      };
    case "error":
      return { dot: "🔴", text: local.error ?? "error" };
    default:
      return { dot: "⚪", text: info.reason ?? (en ? "stopped" : "停止中") };
  }
}

export default function ArrayXAsrRow({ en, refreshKey }: Props) {
  const [info, setInfo] = useState<ArrayXEngineInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // 選択中（未適用）の値。null は「サーバーの現在値のまま」
  const [engine, setEngine] = useState<string | null>(null);
  const [backend, setBackend] = useState<string | null>(null);
  const [host, setHost] = useState<string | null>(null);
  const [port, setPort] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInfo(await getArrayXEngine());
      setError(null);
    } catch (e) {
      setInfo(null);
      setError(String((e as Error)?.message ?? e));
    }
  }, []);

  useEffect(() => {
    let alive = true;
    getArrayXEngine()
      .then((next) => {
        if (!alive) return;
        setInfo(next);
        setError(null);
      })
      .catch((e) => {
        if (!alive) return;
        setInfo(null);
        setError(String(e?.message ?? e));
      });
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  // ローカル ASR の起動待ちの間だけ取り直す
  const starting = info?.engine === "local" && info.local?.state === "starting";
  useEffect(() => {
    if (!starting) return;
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [starting, load]);

  const apply = async (restart: boolean) => {
    if (!info) return;
    setBusy(true);
    try {
      const next = await setArrayXEngine(info.stream_id, {
        engine: engine ?? info.engine,
        local_backend: backend ?? info.local_backend,
        ...(addressDirty && address ? { local_host: address.host, local_port: address.port } : {}),
        ...(restart ? { restart: true } : {}),
      });
      setInfo(next);
      setEngine(null);
      setBackend(null);
      setHost(null);
      setPort(null);
      setError(null);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    } finally {
      setBusy(false);
    }
  };

  const title = en ? "Transcription (MicArrayX)" : "書き起こし（MicArrayX）";
  const purpose = en
    ? "where MicArrayX sends audio for speech recognition"
    : "MicArrayX が音声認識に使う先";
  const currentEngine = engine ?? info?.engine ?? "openai";
  const currentBackend = backend ?? info?.local_backend ?? "faster-whisper";
  // ローカル ASR の Host/Port（MicArrayX から見た先。既定は MicArrayX と同じマシンの 8765）
  const currentHost = host ?? info?.local?.host ?? "127.0.0.1";
  const currentPort = port ?? String(info?.local?.port ?? 8765);
  const address = /^\d{1,5}$/.test(currentPort.trim()) && Number(currentPort) >= 1
    && Number(currentPort) <= 65535 && /^[A-Za-z0-9.\-:[\]]+$/.test(currentHost.trim())
    ? { host: currentHost.trim(), port: Number(currentPort) }
    : null;
  const addressDirty = !!info?.local && !!address
    && (address.host !== info.local.host || address.port !== info.local.port);
  const dirty = !!info && (currentEngine !== info.engine
    || (currentEngine === "local" && (currentBackend !== info.local_backend || addressDirty)));
  const st = info ? statusLine(info, en) : null;

  return (
    <div style={{ padding: "8px 0", borderBottom: "1px solid #ccc" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: 8 }}>
        <strong>{title}</strong>
        <span style={{ fontSize: 12, opacity: 0.7 }}>{purpose}</span>
      </div>
      {info && (
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6, marginTop: 4 }}>
          <select
            value={currentEngine}
            onChange={(e) => setEngine(e.target.value)}
            aria-label={en ? "transcription engine" : "書き起こしの接続先"}
            style={selectStyle}
          >
            <option value="openai">OpenAI Realtime</option>
            <option value="local">{en ? "Local ASR" : "ローカル ASR"}</option>
          </select>
          <select
            value={currentBackend}
            onChange={(e) => setBackend(e.target.value)}
            disabled={currentEngine !== "local"}
            aria-label={en ? "local ASR model" : "ローカル ASR のモデル"}
            style={selectStyle}
          >
            {(info.local_backends ?? Object.keys(BACKEND_LABELS)).map((b) => (
              <option key={b} value={b}>
                {BACKEND_LABELS[b] ?? b}
              </option>
            ))}
          </select>
          {currentEngine === "local" && info.local && (
            <>
              <input
                value={currentHost}
                onChange={(e) => setHost(e.target.value)}
                placeholder="host"
                aria-label={en ? "local ASR host" : "ローカル ASR の host"}
                style={{ ...selectStyle, width: 130 }}
              />
              <span>:</span>
              <input
                value={currentPort}
                onChange={(e) => setPort(e.target.value)}
                placeholder="port"
                inputMode="numeric"
                aria-label={en ? "local ASR port" : "ローカル ASR の port"}
                style={{ ...selectStyle, width: 64 }}
              />
            </>
          )}
          <button onClick={() => void apply(!dirty)} disabled={busy || (currentEngine === "local" && !address)}>
            {dirty ? (en ? "Apply & reconnect" : "適用して再接続") : en ? "Reconnect" : "再接続"}
          </button>
          {currentEngine === "local" && !address && (
            <span style={{ color: "#b00", fontSize: 12 }}>{en ? "invalid host/port" : "Host/Port が不正です"}</span>
          )}
          <code style={{ fontSize: 12, opacity: 0.7 }}>{info.url}</code>
        </div>
      )}
      <div style={{ fontSize: 12, marginTop: 4 }}>
        {st && (
          <>
            {st.dot} {st.text}
          </>
        )}
        {error && (
          <span style={{ color: "#b00" }}>
            🔴 {en ? "Cannot reach MicArrayX: " : "MicArrayX に接続できません: "}
            {error}
          </span>
        )}
      </div>
      {info && !dirty && (
        <div style={{ fontSize: 11, opacity: 0.6, marginTop: 2 }}>
          {en
            ? "Reconnect re-opens the running transcriptions (and restarts the local ASR server)."
            : "再接続は書き起こし中のセッションを張り直します（ローカル ASR はサーバーも再起動）。"}
          {info.engine === "local" && (en
            ? " A local ASR on this machine is started by MicArrayX at that address; on another machine it must already be running."
            : " ローカル ASR は、MicArrayX と同じマシンならその Host/Port で MicArrayX が起動し、別のマシンなら起動済みのものに接続します。")}
        </div>
      )}
    </div>
  );
}
