"""AMV bridge for the pinned AMV Tools analysis. Input is verified local PCM."""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))


def main():
    # Report pack failures separately from decoding and analysis failures.
    # Only the former allow an automatic switch to the built-in engine.
    try:
        import numpy as np
        import librosa
        from amv_tools.analysis import analyze_signal
    except (ImportError, OSError):
        print(json.dumps({"error": "librosaUnavailable"}))
        return
    if sys.version_info[:2] != (3, 10) or librosa.__version__ != "0.11.0":
        print(json.dumps({"error": "librosaUnavailable"}))
        return
    rate = 22_050
    samples = np.fromfile(sys.argv[1], dtype="<f4", count=rate * 1200 + 1)
    if not rate * 2 <= len(samples) <= rate * 1200 or not np.isfinite(samples).all():
        raise ValueError("Audio invalide ou hors de la plage d’analyse (2 s à 20 min).")
    result = analyze_signal(samples, rate)
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
