#!/usr/bin/env python3
import base64
import json
import os
import multiprocessing
import sys
import traceback
from pathlib import Path
from typing import Optional, Iterator

from fastapi import FastAPI, Body
from fastapi.responses import StreamingResponse, JSONResponse

#from voicevox_core import AccelerationMode, UserDictWord
from voicevox_core import UserDictWord
from voicevox_core.blocking import Onnxruntime, OpenJtalk, Synthesizer, UserDict, VoiceModelFile

import subprocess

app = FastAPI()

# このプロセスが母音タイムラインに対応していることの目印。
# 古いプロセスがポートを掴んだまま（uvicorn が Address already in use で
# 起動に失敗したケース）だと、この文字列も下のバナーも出ない。
SERVER_FEATURES = "vowel-timeline"


def log(*args) -> None:
    """標準出力へ即座に流す（uvicorn 経由だとバッファされて見えないことがある）。"""
    print("[tts_server]", *args, flush=True)


log(f"起動中… features={SERVER_FEATURES}")

# ---- 設定（環境変数で渡せるように） ----
VVM_PATH = Path(os.environ.get("VOICEVOX_VVM", "./model.vvm"))
DICT_DIR = Path(os.environ.get("OPENJTALK_DICT_DIR", "./open_jtalk_dic_utf_8-1.11"))
ONNXRUNTIME_PATH = os.environ.get(
    "ONNXRUNTIME_LIB",
    #f"./voicevox_core/example/python/onnxruntime/lib/{Onnxruntime.LIB_VERSIONED_FILENAME}",
    f"./voicevox_core/example/python/onnxruntime/lib/{Onnxruntime.LIB_RECOMMENDED_VERSIONED_FILENAME}",
)
MODE = os.environ.get("VOICEVOX_MODE", "AUTO")  # AUTO / CPU / GPU
USER_DICT_PATH = Path(os.environ.get("VOICEVOX_USER_DICT", "./user_dict.json"))


# ---- ユーザー辞書 ----
#
# Open JTalk は知らない英単語を1文字ずつアルファベット読みする
# （ReactionT5 → アアルイイエエシイティイアイオオエヌティイゴ）。
# 固有名詞はここでカタカナ読みを与える。
#
# voicevox_core 0.16.4 の実測で分かっている制約:
#   - surface は **大文字小文字を区別する**（ReactionT5 は効くが reactiont5 は効かない）
#     → variants で大文字版・小文字版も自動登録して吸収する
#   - pronunciation は **全角カタカナのみ**。ひらがな・ローマ字は InvalidWordError
#   - accent_type は 0〜モーラ数。外れると登録が例外になるので既定は 0（平板）
#   - priority は 0〜10
#   - add_word しただけでは反映されない。**use_user_dict を呼び直す**必要がある
#   - 別の UserDict を渡すと置き換わる（累積しない）
#   - Synthesizer を作ったあとでも適用できる → 再起動なしで差し替えられる

DEFAULT_ACCENT_TYPE = 0
DEFAULT_PRIORITY = 8


def _case_variants(surface: str) -> list[str]:
    """surface と、その大文字版・小文字版。重複は除く（順序は維持）。"""
    out = []
    for v in (surface, surface.upper(), surface.lower()):
        if v not in out:
            out.append(v)
    return out


def load_user_dict(path: Path):
    """
    user_dict.json から UserDict を組み立てる。

    1語の誤記で辞書全体が無効になるのが一番困るので、失敗した語は捨てて続行し、
    理由を呼び出し元へ返す（/user-dict/reload のレスポンスと起動ログに出す）。
    戻り値: (UserDict, 登録した表層のリスト, 失敗のリスト)
    """
    user_dict = UserDict()
    registered: list[str] = []
    failures: list[dict] = []

    if not path.exists():
        return user_dict, registered, [{"surface": None, "error": f"{path} がありません"}]

    try:
        entries = json.loads(path.read_text(encoding="utf-8"))
    except Exception as e:
        return user_dict, registered, [{"surface": None, "error": f"{path} を読めません: {e}"}]
    if not isinstance(entries, list):
        return user_dict, registered, [{"surface": None, "error": f"{path} は配列である必要があります"}]

    for entry in entries:
        if not isinstance(entry, dict):
            failures.append({"surface": None, "error": f"配列の要素が辞書ではありません: {entry!r}"})
            continue
        surface = entry.get("surface")
        pronunciation = entry.get("pronunciation")
        # 先頭のフォーマット説明ブロックなど、surface を持たないものは黙って飛ばす
        if surface is None and pronunciation is None:
            continue
        if not surface or not pronunciation:
            failures.append({"surface": surface, "error": "surface と pronunciation は必須です"})
            continue

        accent_type = entry.get("accent_type", DEFAULT_ACCENT_TYPE)
        priority = entry.get("priority", DEFAULT_PRIORITY)
        surfaces = _case_variants(surface) if entry.get("variants", True) else [surface]

        for s in surfaces:
            try:
                user_dict.add_word(
                    UserDictWord(
                        surface=s,
                        pronunciation=pronunciation,
                        accent_type=accent_type,
                        word_type="PROPER_NOUN",
                        priority=priority,
                    )
                )
                registered.append(s)
            except Exception as e:
                failures.append({"surface": s, "error": f"{type(e).__name__}: {e}"})

    return user_dict, registered, failures


def apply_user_dict():
    """辞書を読み直して Open JTalk に適用する。戻り値はそのまま API レスポンスに使う。"""
    global user_dict
    user_dict, registered, failures = load_user_dict(USER_DICT_PATH)
    # add_word しただけでは効かない。ここで初めて反映される
    open_jtalk.use_user_dict(user_dict)
    return {"path": str(USER_DICT_PATH), "registered": len(registered), "failures": failures}


# ---- 初期化（起動時にロードして高速化） ----
onnxruntime = Onnxruntime.load_once(filename=ONNXRUNTIME_PATH)
# use_user_dict を後から呼べるよう、OpenJtalk は変数に持っておく
# （Synthesizer の引数に直書きすると Python 側に参照が残らない）
open_jtalk = OpenJtalk(DICT_DIR)
synthesizer = Synthesizer(
    onnxruntime,
    open_jtalk,
    acceleration_mode=MODE,
    cpu_num_threads=max(multiprocessing.cpu_count(), 2),
)

with VoiceModelFile.open(VVM_PATH) as model:
    synthesizer.load_voice_model(model)

user_dict = UserDict()
user_dict_status = apply_user_dict()

log("=" * 60)
log(f"起動完了  features={SERVER_FEATURES}  mode={MODE}")
log(f"  vvm  : {VVM_PATH}")
log(f"  dict : {DICT_DIR}")
log(f"  辞書 : {USER_DICT_PATH} 登録 {user_dict_status['registered']} 語")
for f in user_dict_status["failures"]:
    log(f"  辞書! 登録できませんでした: {f['surface']} … {f['error']}")
log("  このバナーが出ていないプロセスが :5005 を掴んでいる場合は古いプロセスです。")
log("  確認: ss -lptn 'sport = :5005'  /  curl -s localhost:5005/health")
log("=" * 60)

@app.get("/health")
def health():
    return {
        "ok": True,
        "mode": MODE,
        "vvm": str(VVM_PATH),
        # これが無ければ古いプロセス。curl localhost:5005/health で確認できる
        "features": [SERVER_FEATURES],
        # 「辞書を足したのに読みが変わらない」が、古いプロセスなのか語の書き間違いなのかを
        # 切り分けられるように、登録語数と失敗を出す
        "user_dict": user_dict_status,
    }


@app.post("/user-dict/reload")
def user_dict_reload():
    """user_dict.json を読み直して適用する（サーバの再起動は不要）。"""
    global user_dict_status
    user_dict_status = apply_user_dict()
    log(f"ユーザー辞書を再読み込み: 登録 {user_dict_status['registered']} 語")
    for f in user_dict_status["failures"]:
        log(f"  辞書! 登録できませんでした: {f['surface']} … {f['error']}")
    return user_dict_status

import subprocess
import threading
from typing import Iterator

# ---- 文ごとに合成して、出来た先頭から流す ----
# voicevox_core の synthesis() は渡したテキストを**全部**合成し終えるまで1バイトも
# 返さない。論文の説明のような長い返答だと最初の音が出るまで数秒かかる
# （実測: 4文 128文字で 2.38秒、先頭1文だけなら 0.46秒）。画像を出した瞬間に
# アバターは形態遷移を始めるので、その間ずっと黙っていることになる。
# そこで文単位に切り、1文合成できたところから mp3 を流し始める。
# create_audio_query は全文でも 13ms なので、母音タイムライン（ヘッダ）は
# 従来どおり合成の前に全文ぶんまとめて作れる。

SENTENCE_ENDERS = "。．！？!?\n"
# 句点の直後に続くときは前の文に付ける閉じ記号
SENTENCE_CLOSERS = "」』）)】〉》”’\"'"
# 括弧の中では切らない（「これは有効である。」と述べた → 1文のまま）。
# 引用符は開きと閉じが同じ字で数えられないので入れない。
SENTENCE_OPEN_BRACKETS = "「『（(【〈《"
SENTENCE_CLOSE_BRACKETS = "」』）)】〉》"
# これ以下の長さなら切っても得がないので一度に合成する
SPLIT_MIN_TOTAL_CHARS = 40
# 切れ端がこれより短ければ前の文にくっつける（「はい。」だけで1回合成しない）
MERGE_UNDER_CHARS = 8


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
            # 「…です。」と述べた。 の閉じ括弧は前の文に付ける
            while i < len(stripped) and stripped[i] in SENTENCE_CLOSERS:
                buf += stripped[i]
                i += 1
            if buf.strip():
                parts.append(buf.strip())
            buf = ""
    if buf.strip():
        parts.append(buf.strip())

    # 短い切れ端は隣にくっつける（先頭だけは後ろへ）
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


# WAV のビット深度 -> ffmpeg の生 PCM フォーマット名
_PCM_FORMATS = {8: "u8", 16: "s16le", 24: "s24le", 32: "s32le"}


def parse_wav(wav: bytes) -> tuple[int, int, int, bytes]:
    """WAV(bytes) -> (サンプリングレート, チャンネル数, ビット深度, PCM本体)。

    1文ずつ合成したものをつなぐので、WAV ヘッダを捨てて生 PCM にしてから
    1つの ffmpeg に流す。WAV ファイルをそのまま連結しても ffmpeg は先頭の
    ヘッダしか読まず、2文目以降は捨てられる。
    """
    if len(wav) < 12 or wav[0:4] != b"RIFF" or wav[8:12] != b"WAVE":
        raise RuntimeError("VOICEVOX の出力が WAV ではありません")
    fmt: bytes | None = None
    data: bytes | None = None
    pos = 12
    while pos + 8 <= len(wav):
        chunk_id = wav[pos : pos + 4]
        size = int.from_bytes(wav[pos + 4 : pos + 8], "little")
        body = wav[pos + 8 : pos + 8 + size]
        if chunk_id == b"fmt ":
            fmt = body
        elif chunk_id == b"data":
            data = body
        pos += 8 + size + (size & 1)  # チャンクは偶数境界
    if fmt is None or len(fmt) < 16 or data is None:
        raise RuntimeError("WAV に fmt / data チャンクがありません")
    channels = int.from_bytes(fmt[2:4], "little")
    rate = int.from_bytes(fmt[4:8], "little")
    bits = int.from_bytes(fmt[14:16], "little")
    return rate, channels, bits, data


def synthesize_mp3_stream(queries: list, style_id: int, bitrate: str = "128k") -> Iterator[bytes]:
    """文ごとに合成しながら、**1本の** ffmpeg で連続した mp3 にして流す generator。

    文ごとに mp3 を作って連結してはいけない。mp3 は1ファイルごとにエンコーダ遅延と
    パディングが入るので、境目のたびに尺が伸びて母音タイムラインと口がずれていく。
    エンコーダを1つにすれば、出力は切れ目のない1本の mp3 になる。

    合成は書き込みスレッド側で行う。ffmpeg の stdout を読むのは呼び出し側
    （この generator）なので、どちらかのパイプが詰まってももう一方は進める。
    """
    first_wav = synthesizer.synthesis(queries[0], style_id)
    rate, channels, bits, first_pcm = parse_wav(first_wav)
    pcm_format = _PCM_FORMATS.get(bits)
    if pcm_format is None:
        raise RuntimeError(f"未対応のビット深度です: {bits}bit")
    log(f"  1/{len(queries)}文目 合成完了: wav {len(first_wav)}バイト"
        f" ({rate}Hz {channels}ch {bits}bit)")

    proc = subprocess.Popen(
        [
            "ffmpeg",
            "-hide_banner",
            "-loglevel", "error",
            "-f", pcm_format,
            "-ar", str(rate),
            "-ac", str(channels),
            "-i", "pipe:0",
            "-vn",
            "-acodec", "libmp3lame",
            "-b:a", bitrate,
            "-f", "mp3",
            "pipe:1",
        ],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,   # ★詰まり回避
        bufsize=0,
    )
    assert proc.stdin is not None
    assert proc.stdout is not None

    failure: list[BaseException] = []

    def _write(buf: bytes) -> None:
        mv = memoryview(buf)
        step = 64 * 1024
        for i in range(0, len(mv), step):
            proc.stdin.write(mv[i : i + step])

    def _writer():
        try:
            _write(first_pcm)
            for n, query in enumerate(queries[1:], start=2):
                wav = synthesizer.synthesis(query, style_id)
                _, _, _, pcm = parse_wav(wav)
                _write(pcm)
                log(f"  {n}/{len(queries)}文目 合成完了: wav {len(wav)}バイト")
        except BrokenPipeError:
            pass  # 聞き手が切った（barge-in）。残りの文は合成しない
        except BaseException as e:  # noqa: BLE001 - 原因を名指しでログに残す
            failure.append(e)
            log(f"  合成が途中で失敗しました: {type(e).__name__}: {e}")
            traceback.print_exc(file=sys.stdout)
            sys.stdout.flush()
        finally:
            try:
                proc.stdin.close()
            except Exception:
                pass

    threading.Thread(target=_writer, daemon=True).start()

    try:
        while True:
            chunk = proc.stdout.read(64 * 1024)
            if not chunk:
                break
            yield chunk

        rc = proc.wait(timeout=120)
        if failure:
            raise failure[0]
        if rc != 0:
            raise RuntimeError(f"ffmpeg failed: returncode={rc}")
    finally:
        try:
            proc.kill()
        except Exception:
            pass
# ---- 口の形のための母音タイムライン ----
# riken_live2d_controller/src/audio/vowelMouth.ts の buildVowelTimeline と同じ組み立て。
# 各モーラの子音時間は母音のスパンへ畳み込む（口は子音の間も母音の形を保つ）。
# pause_mora は "pau" として並べる。フロント側で母音表に無い音素は「休み」の形になる。
#
# 音声本体はストリームで返すので、タイムラインはレスポンスヘッダ
# X-Vowel-Timeline に base64(JSON) で載せる。こうすると音声と必ず1対1で対応し、
# barge-in で中断するときも音声と一緒に捨てられる。
#
# JSON は次の詰めた形。d は各モーラの尺（秒）で、フロントで積算して開始/終了時刻にする:
#   {"t0": 前の無音, "v": "a,i,pau,u", "d": [0.12, 0.09, 0.2, 0.1]}

def _field(obj, name, default=None):
    """
    voicevox_core のオブジェクトからフィールドを読む。

    0.16.4 のバインディングには非一貫がある: AccentPhrase.moras の要素は Mora
    オブジェクトなのに、AccentPhrase.pause_mora は**素の dict** で返ってくる。
    （実測: {'text': '、', 'consonant': None, 'consonant_length': None,
             'vowel': 'pau', 'vowel_length': 0.32, 'pitch': 0.0}）
    読点を含む文で必ず AttributeError になるので、どちらの形でも読めるようにする。
    """
    if isinstance(obj, dict):
        return obj.get(name, default)
    value = getattr(obj, name, default)
    return default if value is None else value


def build_vowel_timeline(query) -> dict:
    speed = _field(query, "speed_scale", 1.0) or 1.0
    if speed <= 0:
        speed = 1.0
    vowels: list[str] = []
    durations: list[float] = []

    def push(mora) -> None:
        length = (_field(mora, "consonant_length", 0.0) or 0.0) + (
            _field(mora, "vowel_length", 0.0) or 0.0
        )
        vowels.append(str(_field(mora, "vowel", "pau")))
        durations.append(round(length / speed, 4))

    for phrase in _field(query, "accent_phrases", []):
        for mora in _field(phrase, "moras", []):
            push(mora)
        pause = _field(phrase, "pause_mora")
        if pause is not None:
            push(pause)

    return {
        "t0": round((_field(query, "pre_phoneme_length", 0.0) or 0.0) / speed, 4),
        "v": ",".join(vowels),
        "d": durations,
    }


def encode_vowel_timeline(timeline: dict) -> str:
    raw = json.dumps(timeline, separators=(",", ":")).encode("utf-8")
    return base64.b64encode(raw).decode("ascii")


# 文と文の間に入れる無音（秒、speed_scale をかける前の値）。
# 全文を一度に合成したときの文間ポーズは実測 0.38〜0.48 秒あるのに、
# 文ごとに分けると各文の前後無音（既定 0.1 秒ずつ）しか入らず、続けて喋って
# いるように詰まって聞こえる。2文目以降の pre_phoneme_length を伸ばして補う。
SENTENCE_GAP_SECONDS = 0.45


def space_out_queries(queries: list) -> None:
    """2文目以降の前無音を伸ばし、文間を全文合成と同じくらいのポーズにする。"""
    for i in range(1, len(queries)):
        post = _field(queries[i - 1], "post_phoneme_length", 0.0) or 0.0
        try:
            queries[i].pre_phoneme_length = max(0.0, SENTENCE_GAP_SECONDS - post)
        except Exception:  # noqa: BLE001 - 間が詰まるだけなので合成は続ける
            log("  前無音を設定できませんでした（文間が詰まって聞こえます）")
            return


def concat_vowel_timelines(queries: list) -> dict:
    """文ごとの audio_query を、つないだ音声1本ぶんのタイムラインにする。

    つないだ音声は「1文目の前無音 → 1文目 → (1文目の後無音 + 2文目の前無音) → …」
    なので、文の切れ目の無音を pau として明示的に並べる。ここを省くと以降の
    モーラが全部早まり、口が音より先に動く。
    """
    vowels: list[str] = []
    durations: list[float] = []
    t0 = 0.0
    for i, query in enumerate(queries):
        timeline = build_vowel_timeline(query)
        if i == 0:
            t0 = timeline["t0"]
        else:
            speed = _field(queries[i - 1], "speed_scale", 1.0) or 1.0
            if speed <= 0:
                speed = 1.0
            prev_post = (_field(queries[i - 1], "post_phoneme_length", 0.0) or 0.0) / speed
            vowels.append("pau")
            durations.append(round(prev_post + timeline["t0"], 4))
        if timeline["v"]:
            vowels.extend(timeline["v"].split(","))
            durations.extend(timeline["d"])
    return {"t0": t0, "v": ",".join(vowels), "d": durations}


@app.post("/tts-stream")
def tts_stream(
    text: str = Body(..., embed=True),
    style_id: int = Body(0, embed=True),
    bitrate: str = Body("128k", embed=True),
):
    """
    入力: { "text": "...", "style_id": 0, "bitrate":"128k" }
    出力: audio/mpeg を chunked でストリーム
          ヘッダ X-Vowel-Timeline に base64(JSON) の母音タイムライン
    """
    if not text or not text.strip():
        return JSONResponse({"error": "text is empty"}, status_code=400)

    log(f"/tts-stream text={len(text)}文字 style_id={style_id} bitrate={bitrate}")

    # VOICEVOX: text -> audio_query -> wav(bytes)
    # 合成は文ごとに行い、出来た先頭から流す（synthesize_mp3_stream のコメント参照）。
    # audio_query だけは全文ぶんここで作る（実測 13ms）。母音タイムラインが
    # これで決まるので、音の1バイト目より先にヘッダへ載せられる。
    parts = split_sentences(text)
    audio_queries = [synthesizer.create_audio_query(part, style_id) for part in parts]
    if len(audio_queries) > 1:
        space_out_queries(audio_queries)
    log(f"  audio_query: {len(parts)}文"
        f" アクセント句 {sum(len(_field(q, 'accent_phrases', [])) for q in audio_queries)}件"
        f" speed_scale={getattr(audio_queries[0], 'speed_scale', '?')}"
        f" pre_phoneme_length={getattr(audio_queries[0], 'pre_phoneme_length', '?')}")

    # 母音タイムラインは synthesis の前に作れる（合成を待たせない）。
    # 口の形が無くても音声は返したいので、失敗しても例外は外へ出さない。
    # 常に付ける目印で「古いプロセス」と「タイムライン生成が落ちた」を区別できるようにする。
    headers = {"X-Tts-Server-Features": SERVER_FEATURES}
    try:
        timeline = concat_vowel_timelines(audio_queries)
        encoded = encode_vowel_timeline(timeline)
        headers["X-Vowel-Timeline"] = encoded
        log(f"  母音タイムライン: {len(timeline['d'])}モーラ"
            f" t0={timeline['t0']}秒 全長={round(timeline['t0'] + sum(timeline['d']), 3)}秒"
            f" ヘッダ={len(encoded)}文字")
        log(f"  母音列: {timeline['v'][:120]}{'…' if len(timeline['v']) > 120 else ''}")
    except Exception:  # noqa: BLE001 - 口の形は無くても音声は返したい
        log("  母音タイムラインの生成に失敗しました（音量のみのリップシンクになります）:")
        traceback.print_exc(file=sys.stdout)
        sys.stdout.flush()

    # ここではまだ合成しない。generator なので、ヘッダを送り終えてから
    # 1文目の合成が始まる。
    gen = synthesize_mp3_stream(audio_queries, style_id, bitrate=bitrate)
    log(f"  ストリーム開始 (返すヘッダ: {', '.join(headers)})")

    return StreamingResponse(gen, media_type="audio/mpeg", headers=headers)


@app.post("/audio-query-timeline")
def audio_query_timeline(
    text: str = Body(..., embed=True),
    style_id: int = Body(0, embed=True),
):
    """合成せずに母音タイムラインだけ返す（動作確認・デバッグ用）。"""
    if not text or not text.strip():
        return JSONResponse({"error": "text is empty"}, status_code=400)
    query = synthesizer.create_audio_query(text, style_id)
    try:
        timeline = build_vowel_timeline(query)
    except Exception:
        # ここは切り分け用なので、500 で終わらせず原因をそのまま返す
        tb = traceback.format_exc()
        log("/audio-query-timeline: 生成に失敗:")
        print(tb, flush=True)
        return JSONResponse(
            {"error": "build_vowel_timeline failed", "traceback": tb.splitlines()[-6:]},
            status_code=500,
        )
    log(f"/audio-query-timeline: {len(timeline['d'])}モーラ v={timeline['v'][:80]}")
    return JSONResponse(timeline)

