#!/bin/bash
# Irodori-TTS サーバ（voicevox/tts_server.py と同じ API、:5005）。
# VOICEVOX と同じポートなので、どちらか一方だけを起動する（PORT で変更可）。
# 相対パス（./kojima.wav, ../voicevox/user_dict.json）を使うので irodori/ で動かす。
cd "$(dirname "$0")"

# 設定（未指定なら tts_server.py の既定）
# export IRODORI_CHECKPOINT=Aratako/Irodori-TTS-v5-Small-MF
# export IRODORI_CODEC_REPO=Aratako/Semantic-DACVAE-Japanese-32dim-Fast-Decoder
# export IRODORI_DEVICE=cpu
# export IRODORI_REF_WAV=./kojima.wav
# export IRODORI_STYLE_CAPTION="穏やかに、落ち着いて話す"
# export IRODORI_SEED=0

exec ./Irodori-TTS/.venv/bin/python -m uvicorn tts_server:app --host 0.0.0.0 --port "${PORT:-5005}"
