#!/bin/sh
# Lädt ONNX-Modelle nach /models/<org>/<name>/ – alles läuft später im Browser.
#   Whisper (Spracherkennung): Pflicht q8 (WASM), optional fp32-Encoder + fp16-/q4-Decoder (WebGPU).
#   whisper-large-*:           nur fp16 (läuft ausschließlich mit WebGPU) – ca. 1,6 GB.
#   Textmodelle (Schwarm-KI):  Pflicht q8 (WASM), optional q4f16 (WebGPU).
set -eu

BASE="${HF_BASE:-https://huggingface.co}"
WHISPER_REQUIRED="config.json generation_config.json preprocessor_config.json tokenizer.json tokenizer_config.json
onnx/encoder_model_quantized.onnx onnx/decoder_model_merged_quantized.onnx"
WHISPER_OPTIONAL="onnx/encoder_model.onnx onnx/decoder_model_merged_fp16.onnx onnx/decoder_model_merged_q4.onnx"
WHISPER_LARGE="config.json generation_config.json preprocessor_config.json tokenizer.json tokenizer_config.json
onnx/encoder_model_fp16.onnx onnx/decoder_model_merged_fp16.onnx"
LLM_REQUIRED="config.json generation_config.json tokenizer.json tokenizer_config.json onnx/model_quantized.onnx"
LLM_OPTIONAL="special_tokens_map.json added_tokens.json onnx/model_q4f16.onnx"

fetch() {
  repo="$1"; file="$2"; required="$3"
  dest="/models/$repo/$file"
  if [ -s "$dest" ]; then echo "  vorhanden  $file"; return 0; fi
  mkdir -p "$(dirname "$dest")"
  echo "  lade       $file"
  if curl -fL --retry 3 --silent --show-error -o "$dest.part" "$BASE/$repo/resolve/main/$file"; then
    mv "$dest.part" "$dest"
  else
    rm -f "$dest.part"
    if [ "$required" = 1 ]; then echo "FEHLER: $repo/$file fehlt" >&2; return 1; fi
    echo "  (optional, nicht verfügbar)"
  fi
}

[ "$#" -gt 0 ] || { echo "Aufruf: fetch-models.sh <org/modell> ..." >&2; exit 2; }
for repo in "$@"; do
  echo "$repo"
  case "$repo" in
    *whisper-large*) req="$WHISPER_LARGE"; opt="" ;;
    *whisper*) req="$WHISPER_REQUIRED"; opt="$WHISPER_OPTIONAL" ;;
    *) req="$LLM_REQUIRED"; opt="$LLM_OPTIONAL" ;;
  esac
  for f in $req; do fetch "$repo" "$f" 1; done
  for f in $opt; do fetch "$repo" "$f" 0; done
done
echo "Fertig."
