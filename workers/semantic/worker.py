"""Local adaptation of AMV Tools backend/models/siglip2.py at 700a7f0."""
# Copyright (c) 2025 Gabriele Peris; Copyright (c) 2026 Mark-Shun/Sonicfreak1111.
# MIT. See docs/AMV_TOOLS_LICENSE.txt.

import json
import os
import sys
import time
from pathlib import Path

MODULE_STARTED = time.perf_counter()
PROFILE = "AMV_ANALYSIS_PROFILE" in os.environ
os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

import torch
from PIL import Image
from transformers import AutoTokenizer, Siglip2Model, Siglip2Processor
try:
    from transformers import Siglip2ImageProcessorPil as Siglip2ImageProcessor
except ImportError:
    # Keep existing Transformers 4 environments usable during the transition.
    from transformers import Siglip2ImageProcessor

sys.path.insert(0, str(Path(__file__).resolve().parent))
from torch_device import select_device


def embed(model, inputs, features, device, output=None):
    with torch.inference_mode():
        out = features(model, **inputs.to(device))
        feats = out.pooler_output if hasattr(out, "pooler_output") else out
        feats = feats / feats.norm(dim=-1, keepdim=True).clamp(min=1e-12)
    output = sys.stdout.buffer if output is None else output
    output.write(feats.float().cpu().numpy().astype("<f4").tobytes())
    output.flush()


def load(model_dir, backend):
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    torch.set_num_interop_threads(1)
    started = time.perf_counter()
    device = select_device(backend)
    if PROFILE:
        print(f"AMV_PROFILE SigLIP 2 · imports {started - MODULE_STARTED:.3f} s · périphérique {time.perf_counter() - started:.3f} s",
              file=sys.stderr, flush=True)
    started = time.perf_counter()
    processor = Siglip2Processor(
        image_processor=Siglip2ImageProcessor.from_pretrained(model_dir, local_files_only=True),
        tokenizer=AutoTokenizer.from_pretrained(model_dir, local_files_only=True, use_fast=True),
    )
    model = Siglip2Model.from_pretrained(
        model_dir, local_files_only=True, use_safetensors=True, attn_implementation="sdpa"
    ).eval().to(device)
    if PROFILE:
        if device.type == "cuda":
            torch.cuda.synchronize(device)
        print(f"AMV_PROFILE SigLIP 2 · chargement {time.perf_counter() - started:.3f} s", file=sys.stderr, flush=True)
    return model, processor, device


def analyze(operation, payload, model, processor, device, output=None):
    if operation == "text":
        inputs = processor(text=[payload.lower()], padding="max_length", max_length=64, return_tensors="pt")
        embed(model, inputs, Siglip2Model.get_text_features, device, output)
        return
    if operation != "images":
        raise ValueError("Invalid operation")
    read_duration = prep_duration = inference_duration = 0.0
    for start in range(0, len(payload), 4):
        if PROFILE:
            tick = time.perf_counter()
        images = []
        for name in payload[start:start + 4]:
            with Image.open(name, formats=("JPEG",)) as image:
                images.append(image.convert("RGB"))
        if PROFILE:
            prepared = time.perf_counter()
            read_duration += prepared - tick
        inputs = processor(images=images, max_num_patches=256, return_tensors="pt")
        if PROFILE:
            inferred = time.perf_counter()
            prep_duration += inferred - prepared
        embed(model, inputs, Siglip2Model.get_image_features, device, output)
        if PROFILE:
            inference_duration += time.perf_counter() - inferred
    if PROFILE:
        print(f"AMV_PROFILE SigLIP 2 · lecture JPEG {read_duration:.3f} s · préparation {prep_duration:.3f} s "
              f"· inférence avec transferts {inference_duration:.3f} s", file=sys.stderr, flush=True)


def main():
    model_dir, operation = sys.argv[1:3]
    backend = sys.argv[3] if len(sys.argv) == 4 else "cpu"
    if operation == "--serve":
        # Importing Transformers can take seconds on Windows. The WD pass may
        # start this process early, but only a verified request reserves CUDA.
        loaded = None
        from analysis_protocol import report_cuda_memory, serve

        def handle(request, output):
            nonlocal loaded
            if loaded is None:
                loaded = load(model_dir, backend)
            model, processor, device = loaded
            kind, scratch, payload = request
            if kind == "images":
                payload = [Path(scratch) / name for name in payload]
            analyze(kind, payload, model, processor, device, output)
            if PROFILE and device.type == "cuda":
                report_cuda_memory("SigLIP 2", torch, device)

        serve(handle, "AMV_ANALYSIS_PROFILE" in os.environ)
    else:
        model, processor, device = load(model_dir, backend)
        payload = json.loads(Path("request.json").read_text(encoding="utf-8"))
        analyze(operation, payload, model, processor, device)


if __name__ == "__main__":
    main()
