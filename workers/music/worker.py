"""AMV bridge for the pinned AMV Tools analysis. Input is verified local PCM."""
import json
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

import numpy as np
from amv_tools.analysis import analyze_signal


def main():
    rate = 22_050
    samples = np.fromfile(sys.argv[1], dtype="<f4", count=rate * 1200 + 1)
    if not rate * 2 <= len(samples) <= rate * 1200 or not np.isfinite(samples).all():
        raise ValueError("Audio invalide ou hors de la plage d’analyse (2 s à 20 min).")
    result = analyze_signal(samples, rate)
    print(json.dumps(result, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
