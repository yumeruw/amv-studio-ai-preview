"""Verify and convert the author's TransNetV2 checkout for private evaluation."""

import argparse
import hashlib
from pathlib import Path
import sys

# soCzech/TransNetV2 at 85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed.
PINNED = {
    "inference-pytorch/convert_weights.py": "3572d76ddccc92e7ccca13ac3c47aaf39c86f56ce4e392d4d0d6a60da05b42fa",
    "inference-pytorch/transnetv2_pytorch.py": "f7c1d437465579a8ec28a5add19853d2cb2755248ea4a4207678210a609428e1",
    "inference/transnetv2-weights/saved_model.pb": "8ac2a52c5719690d512805b6eaf5ce12097c1d8860b3d9de245dcbbc3100f554",
    "inference/transnetv2-weights/variables/variables.data-00000-of-00001": "b8c9dc3eb807583e6215cabee9ca61737b3eb1bceff68418b43bf71459669367",
    "inference/transnetv2-weights/variables/variables.index": "8b99e28b4ad11372d9a1ad9703298c2e370df14859da4245fdbe818e92dd403f",
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkout", type=Path)
    parser.add_argument("rgb_frames", type=Path, help="Raw RGB24, 48x27, a multiple of 100 frames")
    parser.add_argument("output", type=Path, help="New file with a .safetensors suffix")
    args = parser.parse_args()
    if args.output.suffix != ".safetensors" or args.output.exists():
        parser.error("Choose a new output .safetensors file")
    for relative, expected in PINNED.items():
        if hashlib.sha256((args.checkout / relative).read_bytes()).hexdigest() != expected:
            raise ValueError(f"Unexpected SHA-256: {relative}")

    sys.path.insert(0, str((args.checkout / "inference-pytorch").resolve()))
    from convert_weights import convert_weights
    from amv_tools_cutnet import _build
    import numpy as np
    from safetensors.torch import save
    import tensorflow as tf
    import torch

    torch.set_num_threads(4)
    model, reference = convert_weights(str(args.checkout / "inference/transnetv2-weights"))
    model.eval()
    optimized = _build(torch).eval()
    optimized.load_state_dict(model.state_dict())
    windows = np.fromfile(args.rgb_frames, dtype=np.uint8).reshape(-1, 100, 27, 48, 3)
    if not len(windows):
        raise ValueError("No frames to compare")
    worst = np.zeros(2)
    for window in windows:
        batch = window[None]
        with torch.inference_mode():
            single, multi = model(torch.from_numpy(batch))
            adapted = optimized(torch.from_numpy(batch))
        tf_single, tf_multi = reference(tf.cast(batch, tf.float32))
        expected = (tf_single, tf_multi["many_hot"])
        for outputs in ((single, multi["many_hot"]), adapted):
            for i, (actual, baseline) in enumerate(zip(outputs, expected)):
                actual, baseline = actual.numpy(), baseline.numpy()
                if not np.allclose(actual, baseline, atol=5e-4, rtol=1e-5) or not np.array_equal(actual > 0, baseline > 0):
                    raise ValueError(f"TensorFlow/PyTorch mismatch in output {i}")
                worst[i] = max(worst[i], np.max(np.abs(actual - baseline)))
    weights = save({k: v.contiguous() for k, v in model.state_dict().items()})
    with args.output.open("xb") as stream:
        stream.write(weights)
    print(f"{len(windows)} windows, max absolute logit errors {worst.tolist()}")
    print(f"{len(weights)} bytes, SHA-256 {hashlib.sha256(weights).hexdigest()}")


if __name__ == "__main__":
    main()
