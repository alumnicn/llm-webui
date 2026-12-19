# Local speech-to-text fallback for the Strata webui.
# Usage: python stt.py <audio-file> [lang|auto]   -> prints JSON {text, language}
# Uses faster-whisper (small model, CPU int8). The model is cached under ./models.
import sys, json, os

# Windows console default (cp936) would mangle Chinese; force UTF-8 stdout.
try: sys.stdout.reconfigure(encoding="utf-8")
except Exception: pass

path = sys.argv[1]
lang = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] != "auto" else None
root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models")

from faster_whisper import WhisperModel
model = WhisperModel("small", device="cpu", compute_type="int8", download_root=root)
segments, info = model.transcribe(path, language=lang, vad_filter=True)
text = "".join(s.text for s in segments).strip()
print(json.dumps({"text": text, "language": info.language}, ensure_ascii=False))