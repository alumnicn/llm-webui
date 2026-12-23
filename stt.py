# Local speech-to-text for the Strata webui.
# Usage:
#   python stt.py <audio-file> [lang|auto]   -> one-shot, prints JSON {text, language}
#   python stt.py --serve                    -> resident worker: reads JSON lines
#                                               {"file","lang"} from stdin, writes
#                                               {"text","language"} or {"error"} per line.
# Uses faster-whisper; model cached under ./models. GPU (cuda/float16) when
# available, otherwise CPU int8. STT_MODEL env overrides the model name.
import sys, json, os

# Windows console default (cp936) would mangle Chinese; force UTF-8 stdout.
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:
    pass

root = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models")


def load_model():
    import ctranslate2
    from faster_whisper import WhisperModel
    name = os.environ.get("STT_MODEL", "small")
    if ctranslate2.get_cuda_device_count() > 0 and os.environ.get("STT_NO_CUDA") != "1":
        try:
            return WhisperModel(name, device="cuda", compute_type="float16", download_root=root)
        except Exception:
            pass  # CUDA runtime missing/broken -> fall back to CPU
    return WhisperModel(name, device="cpu", compute_type="int8", download_root=root)


def transcribe(model, path, lang):
    segments, info = model.transcribe(path, language=lang, vad_filter=True)
    return {"text": "".join(s.text for s in segments).strip(), "language": info.language}


def main():
    if len(sys.argv) >= 2 and sys.argv[1] == "--serve":
        model = load_model()
        print(json.dumps({"ready": True}), flush=True)
        for line in sys.stdin:
            line = line.strip()
            if not line:
                continue
            try:
                req = json.loads(line)
                out = transcribe(model, req["file"], req.get("lang") or None)
            except Exception as e:
                out = {"error": f"{type(e).__name__}: {e}"}
            sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        return
    path = sys.argv[1]
    lang = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] != "auto" else None
    model = load_model()
    print(json.dumps(transcribe(model, path, lang), ensure_ascii=False))


if __name__ == "__main__":
    main()