"""CPU/CUDA device selection for AMV's PyTorch workers.

Adapted from AMV Tools backend/models/device.py. MIT.
Copyright (c) 2025 Gabriele Peris; Copyright (c) 2026 Mark-Shun/Sonicfreak1111.
See docs/AMV_TOOLS_LICENSE.txt.
"""

import torch


def select_device(backend):
    if backend == "cpu":
        return torch.device("cpu")
    if backend != "cuda":
        raise ValueError(f"Unknown PyTorch backend: {backend}")
    if torch.__version__ not in ("2.8.0+cu128", "2.11.0+cu128") or torch.version.cuda != "12.8" or not torch.cuda.is_available():
        raise RuntimeError("CUDA 12.8 indisponible dans le runtime installé. Vérifiez le pilote NVIDIA.")

    # Use the largest available memory budget reported by the installed runtime.
    # Do not silently replace an explicitly requested CUDA run with CPU.
    candidates = []
    failures = []
    for index in range(torch.cuda.device_count()):
        device = torch.device("cuda", index)
        try:
            free_bytes, _ = torch.cuda.mem_get_info(device)
            candidates.append((free_bytes, index))
        except RuntimeError as exc:
            failures.append(str(exc))
    for _, index in sorted(candidates, key=lambda candidate: (-candidate[0], candidate[1])):
        device = torch.device("cuda", index)
        try:
            with torch.inference_mode():
                sample = torch.ones((32, 32), device=device, dtype=torch.float32)
                if (sample @ sample).sum().item() == 32768:
                    return device
            failures.append(f"CUDA {index}: résultat du test incorrect.")
        except RuntimeError as exc:
            failures.append(str(exc))
    raise RuntimeError("Aucun GPU n’a réussi le test CUDA. " + "; ".join(failures))
