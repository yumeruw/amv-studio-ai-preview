"""Adapt AMV Tools' one-pass grayscale decode to AMV's source timestamps."""

import json
import os
from pathlib import Path
import subprocess
import sys
import time
from collections import deque
from uuid import uuid4

PROFILE = "AMV_ANALYSIS_PROFILE" in os.environ
sys.path.insert(0, str(Path(__file__).resolve().parent))
opencv_site = os.environ.get("AMV_CUTS_OPENCV_SITE")
if opencv_site:
    sys.path.append(opencv_site)
import cv2
from amv_tools_shotdetect import H, W, ShotDetector
from worker import FrameStatsAccumulator, np, prepare_runtime, summarize


def emit(*event):
    print(json.dumps(event, allow_nan=False, separators=(",", ":")), flush=True)


class ShortReturns:
    """Keep ambiguous A-B-A returns out of the parent shot's boundaries.

    Check actual pixels before grouping, not just average brightness. Hold a
    single reference only between large changes. Past the review limit leave
    the detector's decisions alone, so no additional evidence is lost.
    """
    lookahead = 8

    def __init__(self):
        self.edge = None
        self.previous_change = 0
        self.count = 0
        self.excluded = set()

    def push(self, index, pts, gray, previous, change, send):
        if self.count >= 256:
            return
        prior = self.previous_change
        self.previous_change = change
        if self.edge:
            first, start, before = self.edge
            if index - first > self.lookahead or pts - start > 350_000:
                self.edge = None
            elif change >= 24 and pts > start and cv2.norm(before, gray, cv2.NORM_L1) / gray.size <= 3:
                self.edge = None
                self.excluded.update((first, index))
                self.count += 1
                send("return", start, pts)
                return
            elif change > 6:
                self.edge = None
        if change >= 24 and prior <= 6 and previous is not None and pts >= 0:
            self.edge = index, pts, previous


def decode_threads(backend):
    # NVDEC owns its surfaces. For software codecs leave at least half the
    # logical CPUs free for Search+, TransNet and playback on larger machines.
    if backend == "nvdec":
        return "2"
    return str(min(8, max(2, (os.cpu_count() or 2) // 2)))


def frames(source, backend, input_options, surface_format, color):
    # Use the same resize after CPU decode and NVDEC. The upstream scale_cuda
    # resize changed cut decisions on Sintel, so keep a common image input.
    # With passthrough, each decoded frame keeps its original timestamp.
    resize = f"scale={W}:{H}:flags=area"
    if backend == "nvdec":
        decode = ["-hwaccel", "cuda", "-hwaccel_output_format", "cuda"]
        source_filter = f"hwdownload,format={surface_format},"
    else:
        decode = []
        source_filter = f"format={surface_format}," if surface_format else ""
    if color:
        # A shared scaler can negotiate gray before the split and erase chroma for both branches.
        graph = (f"split=2[g][c];[g]{resize},format=gray,format=rgb24[gray];"
                 f"[c]{resize},format=rgb24[rgb];[gray][rgb]vstack=inputs=2")
    else:
        graph = f"{resize},format=gray"
    frame_bytes = W * H * (6 if color else 1)
    timestamps = Path(f"timestamps-{uuid4().hex}.txt")
    timestamps.touch(exist_ok=False)
    command = [
        os.environ.get("AMV_CUTS_FFMPEG", "ffmpeg"),
        "-nostdin", "-v", "error", "-xerror", "-copyts", "-threads", decode_threads(backend),
        *input_options, *decode, "-i", source,
        "-map", "0:V:0", "-an", "-sn", "-dn", "-filter_threads", "1",
        "-vf", f"{source_filter}{graph},settb=AVTB,metadata=add:key=amv.frame:value=1,"
               f"metadata=print:key=amv.frame:file={timestamps.name}:direct=1",
        "-fps_mode", "passthrough", "-pix_fmt", "rgb24" if color else "gray", "-c:v", "rawvideo",
        "-threads", "1", "-f", "rawvideo", "pipe:1",
    ]
    try:
        yield from decode_frames(command, timestamps, frame_bytes, color, backend)
    finally:
        timestamps.unlink(missing_ok=True)


class DecoderStartupError(RuntimeError):
    pass


def decode_frames(command, timestamps, frame_bytes, color, backend):
    received_frame = False
    with timestamps.open(encoding="ascii") as pts_file, subprocess.Popen(
        command, stdout=subprocess.PIPE, stdin=subprocess.DEVNULL,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
    ) as decoder:
        try:
            while raw := decoder.stdout.read(frame_bytes):
                header = pts_file.readline()
                metadata = pts_file.readline()
                if len(raw) != frame_bytes or not header.startswith("frame:") or metadata.strip() != "amv.frame=1":
                    raise ValueError("Image incomplète ou timestamp vidéo manquant.")
                pts = int(header.split("pts:", 1)[1].split()[0])
                received_frame = True
                image = np.frombuffer(raw, dtype=np.uint8)
                if color:
                    stacked = image.reshape(2 * H, W, 3)
                    yield pts, np.ascontiguousarray(stacked[:H, :, 0]), stacked[H:]
                else:
                    yield pts, image.reshape(H, W), None
            if decoder.wait():
                error = RuntimeError if received_frame else DecoderStartupError
                raise error(f"Le décodage FFmpeg ({backend}) a échoué.")
            if pts_file.read(1):
                raise ValueError("Timestamp sans image vidéo.")
        finally:
            if decoder.poll() is None:
                decoder.kill()


def load_network(backend):
    started = time.perf_counter()
    import torch
    from safetensors.torch import load_file
    from amv_tools_cutnet import _build
    from torch_device import select_device

    imports = time.perf_counter() - started
    started = time.perf_counter()
    device = select_device("cuda" if backend == "nvdec" else "cpu")
    init = time.perf_counter() - started
    started = time.perf_counter()
    if device.type == "cuda":
        torch.backends.cudnn.allow_tf32 = False
    torch.set_num_threads(min(4, os.cpu_count() or 1))
    model = _build(torch)
    model.load_state_dict(load_file("transnetv2.safetensors"))
    model = model.eval().to(device)
    if PROFILE:
        if device.type == "cuda":
            torch.cuda.synchronize(device)
        print(f"AMV_PROFILE TransNetV2 · imports {imports:.3f} s · périphérique {init:.3f} s · chargement {time.perf_counter() - started:.3f} s",
              file=sys.stderr, flush=True)
    return model, device.type


def scan(source, backend, input_options, origin, end, threshold, visual, surface_format,
         network=None, emit=emit):
    detector = ShotDetector(threshold / 100, net=network)
    pending = deque()
    boundaries = set()
    returns = ShortReturns()
    first = last = start = last_sample = None
    scene = FrameStatsAccumulator()
    contrast = 0.0
    first_color = None
    with_palette = visual and network is not None
    palette_device = network[1] if with_palette else None
    queued = []
    signals = []
    previous_gray = None

    def emit_pending_palettes():
        if not queued:
            return
        from amv_tools_analysis import palette
        colors = [item[3] for item in queued]
        values = None
        if palette_device == "cuda":
            from amv_tools_palette_gpu import palettes
            values = palettes(colors, device=str(next(network[0].parameters()).device))
        device = "cuda" if values is not None else "cpu"
        if values is None:
            values = [palette(color) for color in colors]
        for (scene_start, scene_end, metrics, _), colors in zip(queued, values):
            metrics["palette"] = colors
            metrics["palette_device"] = device
            metrics["palette_preserves_color"] = True
            emit("scene", scene_start, scene_end, metrics)
        queued.clear()

    def emit_scene(cut):
        nonlocal scene, contrast, start, first_color
        metrics = summarize(scene, cut - start, contrast)
        if metrics is not None and first_color is not None:
            queued.append((start, cut, metrics, first_color))
            if len(queued) >= 64:
                emit_pending_palettes()
        else:
            emit_pending_palettes()
            emit("scene", start, cut, metrics)
        start = cut
        scene = FrameStatsAccumulator()
        contrast = 0.0
        first_color = None

    def finalize_frames(up_to):
        nonlocal start, contrast, first_color
        while pending and pending[0][0] <= up_to:
            index, pts, sample, color = pending.popleft()
            cut = index in boundaries and index not in returns.excluded
            boundaries.discard(index)
            returns.excluded.discard(index)
            if start is None:
                start = max(0, pts)
            elif cut and pts > start:
                emit_scene(pts)
            if sample is not None and pts >= start:
                scene.add((pts - start) // 1000, sample)
                contrast += float(sample.std()) / 255.0
                if first_color is None:
                    first_color = color

    last_report = time.perf_counter()
    decode_duration = cuts_duration = search_duration = 0.0
    before_decode = last_report
    with_frames = frames(source, backend, input_options, surface_format, detector.wants_color)
    try:
        for index, (pts, gray, color) in enumerate(with_frames):
            if PROFILE:
                tick = time.perf_counter()
                decode_duration += tick - before_decode
            pts -= origin
            if (last is not None and pts < last) or pts >= end:
                raise ValueError("Horodatage vidéo incohérent avec la durée du flux.")
            if first is None:
                first = pts
            last = pts
            # Keep review evidence independent of accepted cuts. Use decoded
            # frames directly and send compact batches, not image pixels.
            delta = 0 if previous_gray is None else cv2.norm(gray, previous_gray, cv2.NORM_L1) / gray.size
            returns.push(index, pts, gray, previous_gray, delta, emit)
            signals.append((pts, round(cv2.mean(gray)[0]), round(delta)))
            previous_gray = gray
            if len(signals) == 64:
                emit("signals", signals)
                signals = []
            # The same frame and sampling interval drive the existing Search+
            # motion accumulator. Delay assignment until the cut is confirmed.
            sample = None
            if visual and pts >= 0 and (last_sample is None or pts - last_sample >= 159999):
                sample, last_sample = gray, pts
            pending.append((index, pts, sample, color if with_palette and sample is not None else None))
            if PROFILE:
                before_cuts = time.perf_counter()
                search_duration += before_cuts - tick
            boundaries.update(detector.push(gray, color))
            if PROFILE:
                before_search = time.perf_counter()
                cuts_duration += before_search - before_cuts
            finalize_frames(index - max(detector.lookahead, returns.lookahead))
            now = time.perf_counter()
            if PROFILE:
                search_duration += now - before_search
            if now - last_report >= 0.25:
                emit("progress", max(0, pts))
                last_report = now
            if PROFILE:
                before_decode = time.perf_counter()
    finally:
        with_frames.close()
    if first is None:
        raise ValueError("Aucune image vidéo analysée.")
    if PROFILE:
        before_cuts = time.perf_counter()
        decode_duration += before_cuts - before_decode
    boundaries.update(detector.finish())
    if signals:
        emit("signals", signals)
    if PROFILE:
        before_search = time.perf_counter()
        cuts_duration += before_search - before_cuts
    finalize_frames(index)
    emit_scene(end)
    emit_pending_palettes()
    if PROFILE:
        search_duration += time.perf_counter() - before_search
        print(f"AMV_PROFILE Dérushage {backend} · lancement, décodage et transfert {decode_duration:.3f} s "
              f"· détecteur {cuts_duration:.3f} s · attribution et Search+ {search_duration:.3f} s",
              file=sys.stderr, flush=True)
    emit("timing", first, last)


def scan_with_decode_fallback(request, network, send):
    # Older callers send eight fields. Auto can choose CPU decoding for a
    # short clip while keeping TransNet and its palette on the CUDA worker.
    if len(request) == 8:
        request = (*request, False)
    source, backend, options, origin, end, threshold, visual, surface, cpu_decode = request
    if not isinstance(cpu_decode, bool):
        raise ValueError("Invalid decoder flag")
    if backend == "nvdec" and not cpu_decode:
        if surface:
            try:
                scan(*request[:8], network=network, emit=send)
                return
            except DecoderStartupError as error:
                print(error, file=sys.stderr, flush=True)
        send("fallback", 0)
    scan(source, "cpu", options, origin, end, threshold, visual, surface,
         network=network, emit=send)


def main():
    prepare_runtime()
    if len(sys.argv) > 1 and sys.argv[1] == "--serve":
        from analysis_protocol import report_cuda_memory, serve
        backend = sys.argv[2]
        network = load_network(backend) if opencv_site else None

        def handle(request, output):
            if request[1] != backend:
                raise ValueError("Le mode de décodage a changé.")

            def send(*event):
                line = json.dumps(event, allow_nan=False, separators=(",", ":")) + "\n"
                output.write(line.encode("utf-8"))
                output.flush()

            scan_with_decode_fallback(request, network, send)
            if PROFILE and network is not None and network[1] == "cuda":
                import torch
                report_cuda_memory("TransNetV2 + Search+", torch, next(network[0].parameters()).device)

        serve(handle, "AMV_ANALYSIS_PROFILE" in os.environ)
    else:
        with open("cuts.json", encoding="utf-8") as config:
            request = json.load(config)
        scan_with_decode_fallback(request, load_network(request[1]) if opencv_site else None, emit)


if __name__ == "__main__":
    main()
