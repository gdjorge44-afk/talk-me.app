import os
import sys
import json
import signal
import argparse
import ctranslate2
import sentencepiece as spm

# Asegurar UTF-8 incondicional en Windows/POSIX para evitar corrupción en pipes
sys.stdin.reconfigure(encoding='utf-8')
sys.stdout.reconfigure(encoding='utf-8')
sys.stderr.reconfigure(encoding='utf-8')

_STOP_REQUESTED = False

def _handle_stop_signal(signum, frame):
    global _STOP_REQUESTED
    _STOP_REQUESTED = True
    # Salir limpiamente si no estamos bloqueados dentro de C++
    raise SystemExit(0)

signal.signal(signal.SIGINT, _handle_stop_signal)
if hasattr(signal, 'SIGTERM'):
    signal.signal(signal.SIGTERM, _handle_stop_signal)


def compute_dynamic_max_len(num_in_tokens, min_len, max_len):
    return min(max_len, max(min_len, int(num_in_tokens * 2.5) + 8))


def main():
    parser = argparse.ArgumentParser(description="MADLAD-400 CTranslate2 Standalone Daemon for Talk.me (Fase 3)")
    parser.add_argument("--model_dir", type=str, required=True, help="Path to CT2 model directory")
    parser.add_argument("--threads", type=int, default=2, help="Number of intra-op threads")
    parser.add_argument("--beam_size", type=int, default=1, help="Beam size for translation (default: 1)")
    parser.add_argument("--max_decoding_length", type=int, default=96, help="Ceiling max output tokens (default: 96)")
    parser.add_argument("--min_decoding_length", type=int, default=24, help="Floor for dynamic max output tokens (default: 24)")
    parser.add_argument("--repetition_penalty", type=float, default=1.20, help="Repetition penalty (default: 1.20)")
    parser.add_argument("--no_repeat_ngram_size", type=int, default=0, help="No-repeat n-gram size (default: 0)")
    parser.add_argument("--disable_dynamic_max_len", action="store_true", help="Disable dynamic max_decoding_length formula")
    args = parser.parse_args()

    model_dir = args.model_dir
    sp_model_path = os.path.join(model_dir, "spm.model")
    if not os.path.exists(sp_model_path):
        sp_model_path = os.path.join(model_dir, "spiece.model")

    if not os.path.exists(model_dir):
        sys.stderr.write(f"FATAL: model_dir not found: {model_dir}\n")
        sys.stderr.flush()
        sys.exit(1)

    if not os.path.exists(sp_model_path):
        sys.stderr.write(f"FATAL: sentencepiece model not found in {model_dir}\n")
        sys.stderr.flush()
        sys.exit(1)

    sp = spm.SentencePieceProcessor()
    sp.load(sp_model_path)

    # Murphy: en CPUs x64 antiguas sin AVX2/VNNI int8 puede fallar; degradar a auto
    try:
        translator = ctranslate2.Translator(
            model_dir,
            device="cpu",
            compute_type="int8",
            intra_threads=args.threads,
            inter_threads=1
        )
    except Exception as e:
        sys.stderr.write(f"WARN: compute_type=int8 failed ({e}), falling back to compute_type=auto\n")
        sys.stderr.flush()
        translator = ctranslate2.Translator(
            model_dir,
            device="cpu",
            compute_type="auto",
            intra_threads=args.threads,
            inter_threads=1
        )

    sys.stdout.write("READY\n")
    sys.stdout.flush()

    try:
        for line in sys.stdin:
            if _STOP_REQUESTED:
                break
            line = line.strip()
            if not line:
                continue

            if line == "PING":
                sys.stdout.write("PONG\n")
                sys.stdout.flush()
                continue

            if line == "QUIT":
                break

            req = None
            try:
                # Protocolo retrocompatible: {"id":"123","target":"<2en>","text":"Hola"}
                # + overrides opcionales: repetition_penalty, no_repeat_ngram_size, max_decoding_length, beam_size
                req = json.loads(line)
                if not isinstance(req, dict):
                    raise ValueError("Payload JSON debe ser un objeto")

                req_id = req.get("id", "")
                target_prefix = req.get("target", "<2es>")
                raw_text = req.get("text", "")

                full_input = f"{target_prefix} {raw_text}"
                tokens = sp.encode(full_input, out_type=str)

                eff_beam = int(req["beam_size"]) if "beam_size" in req and req["beam_size"] is not None else args.beam_size
                eff_rp = float(req["repetition_penalty"]) if "repetition_penalty" in req and req["repetition_penalty"] is not None else args.repetition_penalty
                eff_ngram = int(req["no_repeat_ngram_size"]) if "no_repeat_ngram_size" in req and req["no_repeat_ngram_size"] is not None else args.no_repeat_ngram_size

                if "max_decoding_length" in req and req["max_decoding_length"] is not None:
                    eff_max_len = max(1, min(256, int(req["max_decoding_length"])))
                elif args.disable_dynamic_max_len:
                    eff_max_len = args.max_decoding_length
                else:
                    eff_max_len = compute_dynamic_max_len(len(tokens), args.min_decoding_length, args.max_decoding_length)

                results = translator.translate_batch(
                    [tokens],
                    beam_size=eff_beam,
                    max_decoding_length=eff_max_len,
                    repetition_penalty=eff_rp,
                    no_repeat_ngram_size=eff_ngram,
                    sampling_temperature=0.0
                )

                out_tokens = results[0].hypotheses[0]
                cleaned_tokens = [t for t in out_tokens if not t.startswith("<2") and t != "<unk>"]
                translated_text = sp.decode(cleaned_tokens)

                res = {
                    "id": req_id,
                    "status": "ok",
                    "result": translated_text.strip()
                }
                sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
                sys.stdout.flush()

            except Exception as e:
                res = {
                    "id": req.get("id", "") if isinstance(req, dict) else "",
                    "status": "error",
                    "error": str(e),
                    "fallback": req.get("text", "") if isinstance(req, dict) else ""
                }
                sys.stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
                sys.stdout.flush()
    except SystemExit:
        pass


if __name__ == "__main__":
    main()
