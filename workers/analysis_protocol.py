"""Bounded response frames for local analysis workers."""

import json
import struct
import sys
import time
from pathlib import Path


class FramedOutput:
    def write(self, payload):
        sys.stdout.buffer.write(struct.pack("<I", len(payload)))
        sys.stdout.buffer.write(payload)

    def flush(self):
        sys.stdout.buffer.flush()


def serve(handle, profile=False):
    output = FramedOutput()
    while sys.stdin.buffer.read(1) == b"R":
        started = time.monotonic()
        request = json.loads(Path("worker-request.json").read_text(encoding="utf-8"))
        handle(request, output)
        output.write(b"")
        output.flush()
        if profile:
            print(f"AMV_PROFILE Python · requête {time.monotonic() - started:.3f} s", file=sys.stderr, flush=True)


def report_cuda_memory(name, torch, device):
    mib = 1024 * 1024
    allocated = torch.cuda.max_memory_allocated(device) / mib
    reserved = torch.cuda.max_memory_reserved(device) / mib
    print(f"AMV_PROFILE {name} CUDA: {allocated:.1f} MiB allocated, {reserved:.1f} MiB reserved",
          file=sys.stderr, flush=True)
