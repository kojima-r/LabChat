#!/usr/bin/env python3
"""
Irodori-TTS を使った TTS サーバ。voicevox/tts_server.py と同じ API を持つので、
:5005 で VOICEVOX の代わりに立てれば Express (`/api/tts-stream2`) からそのまま使える。

  POST /tts-stream            {"text", "style_id", "bitrate"} -> audio/mpeg (chunked)
  GET  /health
  POST /user-dict/reload
  POST /audio-query-timeline  （Irodori にはモーラ情報が無いので 501）

声は IRODORI_REF_WAV（既定 ./kojima.wav）を参照音声にしたボイスクローン。

VOICEVOX 版との違い:
  - **母音タイムライン（X-Vowel-Timeline）は返さない。** Irodori-TTS は Flow Matching で
    波形の潜在表現を直接作るので、モーラごとの尺という中間表現がそもそも無い。
    フロントは音量のみのリップシンクにフォールバックする。
    X-Tts-Server-Features は "irodori" で、"vowel-timeline" は含まない。
  - style_id は受け取るが使わない（声は参照音声で決まる）。
  - ユーザー辞書は Open JTalk ではなく**テキスト置換**で効かせる
    （voicevox/user_dict.json をそのまま読み、表記をカタカナ読みに置き換えてから合成する）。

起動は run.sh から（作業ディレクトリ irodori/ 前提。相対パスを使っている）。
"""
import json
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from pathlib import Path
from typing import Iterator

HERE = Path(__file__).resolve().parent
IRODORI_DIR = Path(os.environ.get("IRODORI_DIR", HERE / "Irodori-TTS"))
# irodori_tts は venv にパッケージとして入っていない（リポジトリ直下のモジュール）
sys.path.insert(0, str(IRODORI_DIR))

import numpy as np  # noqa: E402
import torch  # noqa: E402
from fastapi import Body, FastAPI  # noqa: E402
from fastapi.responses import JSONResponse, StreamingResponse  # noqa: E402
from irodori_tts.inference_runtime import (  # noqa: E402
    InferenceRuntime,
    RuntimeKey,
    SamplingRequest,
    download_hf_checkpoint,
)

app = FastAPI()

# このプロセスの目印。vowel-timeline は含まない（モーラ情報が無いため）。
SERVER_FEATURES = "irodori"


def log(*args) -> None:
    """標準出力へ即座に流す（uvicorn 経由だとバッファされて見えないことがある）。"""
    print("[irodori_tts]", *args, flush=True)


def _env_float(name: str) -> float | None:
    v = os.environ.get(name, "").strip()
    return float(v) if v else None


def _env_int(name: str) -> int | None:
    v = os.environ.get(name, "").strip()
    return int(v) if v else None


# ---- 設定（環境変数で渡せるように） ----
#
# 既定は CPU で実用になる組み合わせ（実測、16コア CPU、6.56秒の音声）:
#   v5-Small (RF 40step) + 標準デコーダ      : 28.3 秒
#   v5-Small-MF (4step)  + Fast-Decoder(24kHz): 2.46 秒  ← 既定
# GPU があるなら IRODORI_CHECKPOINT=Aratako/Irodori-TTS-v5-Small と標準コーデックでもよい。
CHECKPOINT = os.environ.get("IRODORI_CHECKPOINT", "Aratako/Irodori-TTS-v5-Small-MF")
CODEC_REPO = os.environ.get("IRODORI_CODEC_REPO", "Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder")
DEVICE = os.environ.get("IRODORI_DEVICE") or ("cuda" if torch.cuda.is_available() else "cpu")
PRECISION = os.environ.get("IRODORI_PRECISION", "fp32")  # fp32 / bf16（GPU 向け）
REF_WAV = Path(os.environ.get("IRODORI_REF_WAV", "./kojima.wav")).resolve()
# 声の雰囲気を言葉で足したいとき（例: "穏やかに、落ち着いて話す"）。空なら使わない
STYLE_CAPTION = os.environ.get("IRODORI_STYLE_CAPTION", "").strip() or None
NUM_STEPS = _env_int("IRODORI_NUM_STEPS")  # 空ならチェックポイントの既定（MF は 4）
SEED = _env_int("IRODORI_SEED")  # 空なら毎回ランダム
DURATION_SCALE = _env_float("IRODORI_DURATION_SCALE") or 1.0  # >1 でゆっくり
USER_DICT_PATH = Path(os.environ.get("IRODORI_USER_DICT", "../voicevox/user_dict.json"))


# ---- ユーザー辞書（テキスト置換） ----
#
# VOICEVOX 版は Open JTalk のユーザー辞書に登録していたが、Irodori-TTS はテキストを
# そのまま ModernBERT に入れるので、合成前に表記をカタカナ読みへ置き換える。
# 同じ user_dict.json を読む。
#   - variants が true（既定）なら大文字小文字を無視して照合する
#   - 長い表記から先に当てる（"Open Reaction Database" を "Reaction" より先に）
#   - 英数字の語の途中では当てない（"ICML" が "ICMLX" の一部に当たらないように）
#   - accent_type / priority は意味を持たないので無視する

def load_user_dict(path: Path):
    """戻り値: (置換規則のリスト[(正規表現, 読み, 表記)], 失敗のリスト)"""
    rules: list[tuple[re.Pattern, str, str]] = []
    failures: list[dict] = []
    if not path.exists():
        return rules, [{"surface": None, "error": f"{path} がありません"}]
    try:
        entries = json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:  # noqa: BLE001
        return rules, [{"surface": None, "error": f"{path} を読めません: {e}"}]
    if not isinstance(entries, list):
        return rules, [{"surface": None, "error": f"{path} は配列である必要があります"}]

    for entry in entries:
        if not isinstance(entry, dict):
            failures.append({"surface": None, "error": f"配列の要素が辞書ではありません: {entry!r}"})
            continue
        surface = entry.get("surface")
        pronunciation = entry.get("pronunciation")
        if surface is None and pronunciation is None:
            continue  # 先頭のフォーマット説明ブロック
        if not surface or not pronunciation:
            failures.append({"surface": surface, "error": "surface と pronunciation は必須です"})
            continue
        flags = re.IGNORECASE if entry.get("variants", True) else 0
        pattern = re.compile(
            r"(?<![A-Za-z0-9])" + re.escape(surface) + r"(?![A-Za-z0-9])", flags
        )
        rules.append((pattern, pronunciation, surface))

    rules.sort(key=lambda r: len(r[2]), reverse=True)
    return rules, failures


def apply_user_dict() -> dict:
    global user_dict_rules
    user_dict_rules, failures = load_user_dict(USER_DICT_PATH)
    return {"path": str(USER_DICT_PATH), "registered": len(user_dict_rules), "failures": failures}


def normalize_text(text: str) -> str:
    """合成前のテキスト整形。"""
    for pattern, pronunciation, _ in user_dict_rules:
        text = pattern.sub(pronunciation, text)
    # Irodori-TTS は [..] を自由記述タグ、<..> をスコープタグとして解釈する。
    # LLM の返答に偶然含まれた括弧が演出指示として読まれないよう、全角に逃がす。
    text = text.replace("[", "［").replace("]", "］").replace("<", "＜").replace(">", "＞")
    return text


# ---- 初期化（起動時にロードして、参照音声のエンコードも済ませておく） ----
log(f"起動中… features={SERVER_FEATURES}")
if not REF_WAV.exists():
    raise SystemExit(f"[irodori_tts] 参照音声がありません: {REF_WAV}")

_t = time.time()
_ckpt_path = (
    CHECKPOINT if Path(CHECKPOINT).exists() else download_hf_checkpoint(CHECKPOINT)
)
runtime = InferenceRuntime.from_key(
    RuntimeKey(
        checkpoint=str(_ckpt_path),
        model_device=DEVICE,
        model_precision=PRECISION,
        codec_repo=CODEC_REPO,
        codec_device=DEVICE,
    )
)
log(f"モデル読み込み {time.time() - _t:.1f}秒 meanflow={runtime.is_meanflow}")

user_dict_rules: list = []
user_dict_status = apply_user_dict()


def make_request(text: str) -> SamplingRequest:
    kwargs = dict(
        text=text,
        ref_wav=str(REF_WAV),
        style_caption=STYLE_CAPTION,
        seed=SEED,
        duration_scale=DURATION_SCALE,
    )
    if NUM_STEPS is not None:
        kwargs["num_steps"] = NUM_STEPS
    return SamplingRequest(**kwargs)


def synthesize_pcm(text: str) -> tuple[int, bytes, float]:
    """1文を合成して (サンプリングレート, モノラル s16le PCM, 所要秒) を返す。"""
    t = time.time()
    result = runtime.synthesize(make_request(text))
    audio = result.audio.detach().float().cpu()
    if audio.ndim > 1:
        audio = audio.mean(dim=0)  # (ch, n) -> (n,)
    # Fast-Decoder は 1.0 を超えることがある（リミッタ無し）のでクリップしてから 16bit へ
    pcm = (audio.clamp(-1.0, 1.0).numpy() * 32767.0).astype(np.int16).tobytes()
    return result.sample_rate, pcm, time.time() - t


# 起動時に1回合成しておく。参照音声のエンコード（CPU で 3.5〜5 秒）が
# ランタイム内でキャッシュされるので、最初のリクエストが遅くならない。
_t = time.time()
SAMPLE_RATE, _, _ = synthesize_pcm("こんにちは。")
log(f"ウォームアップ {time.time() - _t:.1f}秒 sample_rate={SAMPLE_RATE}")

log("=" * 60)
log(f"起動完了  features={SERVER_FEATURES}  device={DEVICE} precision={PRECISION}")
log(f"  checkpoint : {CHECKPOINT}")
log(f"  codec      : {CODEC_REPO}  ({SAMPLE_RATE}Hz)")
log(f"  reference  : {REF_WAV}")
log(f"  style      : {STYLE_CAPTION or '(なし)'}  steps={NUM_STEPS or '既定'}"
    f"  seed={SEED if SEED is not None else 'ランダム'}  duration_scale={DURATION_SCALE}")
log(f"  辞書       : {USER_DICT_PATH} 置換 {user_dict_status['registered']} 語")
for f in user_dict_status["failures"]:
    log(f"  辞書! 読めませんでした: {f['surface']} … {f['error']}")
log("  母音タイムラインは返しません（音量のみのリップシンクになります）")
log("  確認: ss -lptn 'sport = :5005'  /  curl -s localhost:5005/health")
log("=" * 60)


@app.get("/health")
def health():
    return {
        "ok": True,
        "engine": "irodori-tts",
        "device": DEVICE,
        "checkpoint": CHECKPOINT,
        "codec": CODEC_REPO,
        "sample_rate": SAMPLE_RATE,
        "reference": str(REF_WAV),
        "features": [SERVER_FEATURES],
        "user_dict": user_dict_status,
    }


@app.post("/user-dict/reload")
def user_dict_reload():
    """user_dict.json を読み直す（サーバの再起動は不要）。"""
    global user_dict_status
    user_dict_status = apply_user_dict()
    log(f"ユーザー辞書を再読み込み: 置換 {user_dict_status['registered']} 語")
    for f in user_dict_status["failures"]:
        log(f"  辞書! 読めませんでした: {f['surface']} … {f['error']}")
    return user_dict_status


# ---- 文ごとに合成して、出来た先頭から流す ----
# Irodori-TTS も1回の合成が終わるまで何も返さない（CPU では音声長の 0.4 倍程度かかる）。
# 長い返答を一度に合成すると最初の音まで数秒黙るので、文単位に切って先頭から流す。
# 文の分割規則は voicevox/tts_server.py と同じ。

SENTENCE_ENDERS = "。．！？!?\n"
SENTENCE_CLOSERS = "」』）)】〉》”’\"'"
SENTENCE_OPEN_BRACKETS = "「『（(【〈《"
SENTENCE_CLOSE_BRACKETS = "」』）)】〉》"
SPLIT_MIN_TOTAL_CHARS = 40
MERGE_UNDER_CHARS = 8
# 文と文の間に挟む無音（秒）。trim_tail で各文の末尾無音は削られるので、
# ここで足さないと文がくっついて聞こえる。
SENTENCE_GAP_SECONDS = 0.35


def split_sentences(text: str) -> list[str]:
    """句点で文に切る。読点では切らない（1文の抑揚を壊さないため）。"""
    stripped = text.strip()
    if len(stripped) <= SPLIT_MIN_TOTAL_CHARS:
        return [stripped]

    parts: list[str] = []
    buf = ""
    depth = 0
    i = 0
    while i < len(stripped):
        ch = stripped[i]
        buf += ch
        i += 1
        if ch in SENTENCE_OPEN_BRACKETS:
            depth += 1
        elif ch in SENTENCE_CLOSE_BRACKETS:
            depth = max(0, depth - 1)
        elif ch in SENTENCE_ENDERS and depth == 0:
            while i < len(stripped) and stripped[i] in SENTENCE_CLOSERS:
                buf += stripped[i]
                i += 1
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())

    merged: list[str] = []
    for part in parts:
        if merged and len(part) < MERGE_UNDER_CHARS:
            merged[-1] += part
        else:
            merged.append(part)
    if len(merged) > 1 and len(merged[0]) < MERGE_UNDER_CHARS:
        merged[1] = merged[0] + merged[1]
        del merged[0]
    return merged or [stripped]


def synthesize_mp3_stream(sentences: list[str], bitrate: str = "128k") -> Iterator[bytes]:
    """文ごとに合成しながら、**1本の** ffmpeg で連続した mp3 にして流す generator。

    文ごとに mp3 を作って連結すると、境目ごとにエンコーダ遅延とパディングが入る。
    エンコーダを1つにすれば、出力は切れ目のない1本の mp3 になる。
    合成は書き込みスレッドで行い、ffmpeg の stdout はこの generator が読む。
    """
    proc = subprocess.Popen(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-f", "s16le", "-ar", str(SAMPLE_RATE), "-ac", "1",
            "-i", "pipe:0",
            "-vn", "-acodec", "libmp3lame", "-b:a", bitrate,
            "-f", "mp3", "pipe:1",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        bufsize=0,
    )
    assert proc.stdin is not None and proc.stdout is not None

    failure: list[BaseException] = []
    cancelled = threading.Event()
    gap = b"\x00\x00" * int(SAMPLE_RATE * SENTENCE_GAP_SECONDS)

    def _write(buf: bytes) -> None:
        mv = memoryview(buf)
        step = 64 * 1024
        for i in range(0, len(mv), step):
            proc.stdin.write(mv[i : i + step])

    def _writer():
        try:
            for n, sentence in enumerate(sentences, start=1):
                if cancelled.is_set():
                    break  # 聞き手が切った（barge-in）。残りの文は合成しない
                rate, pcm, took = synthesize_pcm(sentence)
                if rate != SAMPLE_RATE:
                    raise RuntimeError(f"サンプリングレートが変わりました: {rate} != {SAMPLE_RATE}")
                if n > 1:
                    _write(gap)
                _write(pcm)
                secs = len(pcm) / 2 / SAMPLE_RATE
                log(f"  {n}/{len(sentences)}文目 合成完了: {secs:.2f}秒の音声を {took:.2f}秒で")
        except BrokenPipeError:
            pass
        except BaseException as e:  # noqa: BLE001 - 原因を名指しでログに残す
            failure.append(e)
            log(f"  合成が途中で失敗しました: {type(e).__name__}: {e}")
            traceback.print_exc(file=sys.stdout)
            sys.stdout.flush()
        finally:
            try:
                proc.stdin.close()
            except Exception:  # noqa: BLE001
                pass

    threading.Thread(target=_writer, daemon=True).start()

    try:
        while True:
            chunk = proc.stdout.read(64 * 1024)
            if not chunk:
                break
            yield chunk
        rc = proc.wait(timeout=300)
        if failure:
            raise failure[0]
        if rc != 0:
            raise RuntimeError(f"ffmpeg failed: returncode={rc}")
    finally:
        cancelled.set()
        try:
            proc.kill()
        except Exception:  # noqa: BLE001
            pass


@app.post("/tts-stream")
def tts_stream(
    text: str = Body(..., embed=True),
    style_id: int = Body(0, embed=True),
    bitrate: str = Body("128k", embed=True),
):
    """
    入力: { "text": "...", "style_id": 0, "bitrate":"128k" }   （style_id は無視）
    出力: audio/mpeg を chunked でストリーム
    """
    if not text or not text.strip():
        return JSONResponse({"error": "text is empty"}, status_code=400)

    normalized = normalize_text(text)
    sentences = split_sentences(normalized)
    log(f"/tts-stream text={len(text)}文字 {len(sentences)}文 bitrate={bitrate}")
    if normalized != text:
        log(f"  置換後: {normalized[:120]}{'…' if len(normalized) > 120 else ''}")

    headers = {"X-Tts-Server-Features": SERVER_FEATURES}
    gen = synthesize_mp3_stream(sentences, bitrate=bitrate)
    return StreamingResponse(gen, media_type="audio/mpeg", headers=headers)


@app.post("/audio-query-timeline")
def audio_query_timeline(
    text: str = Body(..., embed=True),
    style_id: int = Body(0, embed=True),
):
    """VOICEVOX 版との互換のために置いてあるだけ。Irodori-TTS にはモーラ情報が無い。"""
    return JSONResponse(
        {"error": "Irodori-TTS はモーラ情報を持たないため、母音タイムラインは作れません"},
        status_code=501,
    )
