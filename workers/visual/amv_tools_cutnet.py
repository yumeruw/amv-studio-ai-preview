# Adapted from AMV Tools backend/indexing/cutnet.py, 700a7f009aa3da17f1a3af117fd6ce505a0eb717.
# Copyright (c) 2025 Gabriele Peris; Copyright (c) 2026 Mark-Shun/Sonicfreak1111.
# MIT. See docs/AMV_TOOLS_LICENSE.txt.

from __future__ import annotations

import logging
import os
import threading
from typing import Optional

import numpy as np

log = logging.getLogger(__name__)
IN_W, IN_H = 48, 27
WINDOW, STEP, PAD = 100, 50, 25
BATCH = {"cuda": 4, "cpu": 1}

class Stream:
    """Feed 27×48×3 uint8 frames in order (one numpy frame with
    :meth:`push`, or a block — numpy or a tensor already on the network's
    device — with :meth:`push_many`); ``single``/``many`` grow with the
    probabilities of the frames whose window has run.

    Forward passes run on a worker thread (``asynchronous``, the default
    off the CPU) so decoding and the per-frame measures go on meanwhile; one
    pass at most is in flight, so the probabilities come at most one more
    batch of windows late (``lag``) and the results do not depend on timing.
    """

    def __init__(self, model_dev, asynchronous: Optional[bool] = None):
        self.model, self.dev = model_dev
        self.batch = BATCH.get(self.dev, 1)
        self.chunks: list = []        # frames not yet dropped, global index self.base on
        self.base = 0
        self.n = 0
        self.next_win = 0             # padded-stream start of the next window
        self.single: list[float] = []
        self.many: list[float] = []
        if asynchronous is None and os.environ.get("AMV_CUTNET_ASYNC") in ("0", "1"):   # measurements
            asynchronous = os.environ["AMV_CUTNET_ASYNC"] == "1"
        self.asynchronous = (self.dev != "cpu") if asynchronous is None else asynchronous
        self.lag = self.batch * STEP if self.asynchronous else 0
        self._pending = None          # (thread, box) of the pass in flight

    def push(self, f: np.ndarray) -> None:
        self.push_many(np.asarray(f, dtype=np.uint8)[None])

    def push_many(self, frames) -> None:
        if len(frames) == 0:
            return
        self.chunks.append(frames)
        self.n += len(frames)
        if self._pending is not None and not self._pending[0].is_alive():
            self._collect()
        self._run(final=False)

    def finish(self) -> None:
        if self.n:
            self._run(final=True)
        self._collect()

    def _frames(self):
        """All kept frames as one array / tensor (concatenated once)."""
        if len(self.chunks) > 1:
            if isinstance(self.chunks[0], np.ndarray):
                self.chunks = [np.concatenate(self.chunks)]
            else:
                import torch
                self.chunks = [torch.cat([c if not isinstance(c, np.ndarray) else torch.from_numpy(c).to(self.dev)
                                          for c in self.chunks])]
        return self.chunks[0]

    def _run(self, final: bool) -> None:
        # the padded stream ends so that its length minus PAD is a multiple of STEP
        total = PAD + self.n + PAD + (STEP - self.n % STEP if self.n % STEP else 0) if final else None
        wins = []
        while True:
            s = self.next_win
            if final:
                if s + WINDOW > total:
                    break
            elif s + WINDOW > PAD + self.n:
                break
            wins.append(s)
            self.next_win += STEP
            if not final and len(wins) == self.batch:
                self._forward(wins, final)
                wins = []
        if wins:
            if final:
                self._forward(wins, final)
            else:
                # wait for a full batch (one launch, and the CUDA graph)
                self.next_win -= STEP * len(wins)
        # drop frames no future window needs
        keep_from = min(max(0, self.next_win - PAD - 1), self.n - 1)
        if keep_from > self.base:
            arr = self._frames()
            self.chunks = [arr[keep_from - self.base:]]
            self.base = keep_from

    def _forward(self, wins: list[int], final: bool) -> None:
        """Gather the windows (25 copies of the first frame before the
        stream, copies of the last one after it) and run them."""
        arr = self._frames()
        idx = np.clip(np.array(wins)[:, None] + np.arange(WINDOW)[None] - PAD, 0, self.n - 1) - self.base
        # (the windows that start before the stream come while frame 0 is
        # still kept: base is 0 then)
        ready = None
        if isinstance(arr, np.ndarray):
            x = arr[idx]
        else:
            import torch
            x = arr[torch.from_numpy(idx).to(arr.device)]
            if x.is_cuda:
                # the network's stream waits for the frames' own stream
                ready = torch.cuda.Event()
                ready.record()
        room = self.n if final else None
        if self.asynchronous:
            self._collect()
            box: dict = {"ready": ready}
            th = threading.Thread(target=self._infer, args=(x, box), daemon=True, name="cutnet")
            th.start()
            self._pending = (th, box, room)
        else:
            box = {"ready": ready}
            self._infer(x, box)
            self._store(box, room)

    def _infer(self, x, box: dict) -> None:
        import torch
        try:
            with torch.inference_mode():
                if self.dev == "cuda":
                    torch.cuda.set_device(next(self.model.parameters()).device)
                    stream = _cuda_stream(torch)
                    with torch.cuda.stream(stream):
                        if box.get("ready") is not None:
                            stream.wait_event(box["ready"])
                        if not isinstance(x, torch.Tensor):
                            x = torch.from_numpy(np.ascontiguousarray(x)).to("cuda")
                        graph = _graph(torch, self, tuple(x.shape))
                        if graph is not None:
                            # one launch instead of ~300 kernels launched
                            # from Python (they hold the GIL the decode
                            # thread needs); same kernels, same numbers
                            graph["in"].copy_(x)
                            graph["g"].replay()
                            single, many = graph["out"]
                        else:
                            single, many = self._model(x)
                        ev = torch.cuda.Event(blocking=True)
                        ev.record(stream)
                    ev.synchronize()     # the thread sleeps (no spinning core)
                else:
                    single, many = self._model(x)
                box["single"] = single.float().cpu().numpy()
                box["many"] = many.float().cpu().numpy()
        except BaseException as exc:      # surfaced by _collect
            box["error"] = exc

    def _model(self, x):
        import torch
        if not isinstance(x, torch.Tensor):
            x = torch.from_numpy(np.ascontiguousarray(x))
        x = x.to(self.dev, non_blocking=True)
        if self.dev == "cuda" and _HALF:
            # half-precision convolutions: 1.75x faster on an RTX 3090, as
            # close to the float32 reference as the TF32 default (≤ 7e-4
            # on the probabilities; docs/reports/coupes.md, Performances)
            with torch.autocast("cuda", dtype=torch.float16, cache_enabled=False):
                single, many = self.model(x)
        else:
            single, many = self.model(x)
        return (torch.sigmoid(single[:, PAD:PAD + STEP, 0].float()),
                torch.sigmoid(many[:, PAD:PAD + STEP, 0].float()))

    def _collect(self) -> None:
        if self._pending is None:
            return
        th, box, room = self._pending
        self._pending = None
        th.join()
        self._store(box, room)

    def _store(self, box: dict, room) -> None:
        if "error" in box:
            raise box["error"]
        for a, b in zip(box["single"], box["many"]):
            r = (room - len(self.single)) if room is not None else len(a)
            self.single += a[:max(r, 0)].tolist()
            self.many += b[:max(r, 0)].tolist()


_HALF = False  # FP32 until parity of reduced precision is validated.
_streams: dict = {}


def _graph(torch, st: "Stream", shape: tuple):
    """The network's forward pass for full batches of windows captured as a
    CUDA graph (``AMV_CUTNET_GRAPH=0``: eager), built once per process on
    the network's stream; None for other shapes (last windows) or when
    capture fails."""
    if os.environ.get("AMV_CUTNET_GRAPH", "1") == "0" or shape != (st.batch, WINDOW, IN_H, IN_W, 3):
        return None
    key = ("graph", shape)
    if key in _streams:
        return _streams[key]
    g = None
    try:
        static = torch.zeros(shape, dtype=torch.uint8, device="cuda")
        for _ in range(2):                       # warm-up (cuDNN plans, autocast)
            st._model(static)
        torch.cuda.current_stream().synchronize()
        graph = torch.cuda.CUDAGraph()
        # thread_local: the decoder's thread keeps using CUDA meanwhile
        with torch.cuda.graph(graph, stream=torch.cuda.current_stream(), capture_error_mode="thread_local"):
            out = st._model(static)
        g = {"g": graph, "in": static, "out": out}
    except Exception as exc:
        log.info("cut network: no CUDA graph (%s); eager passes", exc)
    _streams[key] = g
    return g


def _cuda_stream(torch):
    """The network's own CUDA stream, at the lowest priority: decoding and
    downsizing (high-priority streams) go first, the network fills the gaps."""
    if "s" not in _streams:
        _streams["s"] = torch.cuda.Stream(priority=0)
    return _streams["s"]


def _build(torch):
    nn = torch.nn
    F = torch.nn.functional

    class Conv3DConfigurable(nn.Module):
        def __init__(self, in_filters, filters, dilation_rate, use_bias=True):
            super().__init__()
            # (2+1)D convolution
            self.layers = nn.ModuleList([
                nn.Conv3d(in_filters, 2 * filters, kernel_size=(1, 3, 3), padding=(0, 1, 1), bias=False),
                nn.Conv3d(2 * filters, filters, kernel_size=(3, 1, 1), dilation=(dilation_rate, 1, 1),
                          padding=(dilation_rate, 0, 0), bias=use_bias),
            ])

        def forward(self, x):
            for layer in self.layers:
                x = layer(x)
            return x

    class DilatedDCNNV2(nn.Module):
        def __init__(self, in_filters, filters, activation=None):
            super().__init__()
            self.Conv3D_1 = Conv3DConfigurable(in_filters, filters, 1, use_bias=False)
            self.Conv3D_2 = Conv3DConfigurable(in_filters, filters, 2, use_bias=False)
            self.Conv3D_4 = Conv3DConfigurable(in_filters, filters, 4, use_bias=False)
            self.Conv3D_8 = Conv3DConfigurable(in_filters, filters, 8, use_bias=False)
            self.bn = nn.BatchNorm3d(filters * 4, eps=1e-3)
            self.activation = activation

        def forward(self, x):
            x = torch.cat([self.Conv3D_1(x), self.Conv3D_2(x), self.Conv3D_4(x), self.Conv3D_8(x)], dim=1)
            x = self.bn(x)
            return self.activation(x) if self.activation is not None else x

    class StackedDDCNNV2(nn.Module):
        def __init__(self, in_filters, n_blocks, filters):
            super().__init__()
            self.DDCNN = nn.ModuleList([
                DilatedDCNNV2(in_filters if i == 1 else filters * 4, filters,
                              activation=F.relu if i != n_blocks else None) for i in range(1, n_blocks + 1)])
            self.pool = nn.AvgPool3d(kernel_size=(1, 2, 2))

        def forward(self, x):
            shortcut = None
            for block in self.DDCNN:
                x = block(x)
                if shortcut is None:
                    shortcut = x
            x = F.relu(x)
            x = x + shortcut
            return self.pool(x)

    def lookup(sim, window):
        b, t = sim.shape[0], sim.shape[1]
        sim = F.pad(sim, [(window - 1) // 2, (window - 1) // 2])
        bi = torch.arange(b, device=sim.device).view(b, 1, 1).repeat(1, t, window)
        ti = torch.arange(t, device=sim.device).view(1, t, 1).repeat(b, 1, window)
        li = torch.arange(window, device=sim.device).view(1, 1, window).repeat(b, t, 1) + ti
        return sim[bi, ti, li]

    class FrameSimilarity(nn.Module):
        def __init__(self, in_filters, similarity_dim=128, lookup_window=101, output_dim=128):
            super().__init__()
            self.projection = nn.Linear(in_filters, similarity_dim, bias=True)
            self.fc = nn.Linear(lookup_window, output_dim)
            self.lookup_window = lookup_window

        def forward(self, inputs):
            x = torch.cat([torch.mean(x, dim=[3, 4]) for x in inputs], dim=1).transpose(1, 2)
            x = F.normalize(self.projection(x), p=2, dim=2)
            return F.relu(self.fc(lookup(torch.bmm(x, x.transpose(1, 2)), self.lookup_window)))

    class ColorHistograms(nn.Module):
        def __init__(self, lookup_window=101, output_dim=128):
            super().__init__()
            self.fc = nn.Linear(lookup_window, output_dim)
            self.lookup_window = lookup_window

        def forward(self, frames):
            b, t, h, w, _ = frames.shape
            f = frames.int().view(b * t, h * w, 3)
            bins = ((f[:, :, 0] >> 5) << 6) + ((f[:, :, 1] >> 5) << 3) + (f[:, :, 2] >> 5)
            bins = (bins + (torch.arange(b * t, device=frames.device) << 9).view(-1, 1)).view(-1)
            hist = torch.zeros(b * t * 512, dtype=torch.int32, device=frames.device)
            hist.scatter_add_(0, bins, torch.ones(len(bins), dtype=torch.int32, device=frames.device))
            x = F.normalize(hist.view(b, t, 512).float(), p=2, dim=2)
            return F.relu(self.fc(lookup(torch.bmm(x, x.transpose(1, 2)), self.lookup_window)))

    class TransNetV2(nn.Module):
        def __init__(self, Fi=16, L=3, S=2, D=1024):
            super().__init__()
            self.SDDCNN = nn.ModuleList(
                [StackedDDCNNV2(3, S, Fi)] +
                [StackedDDCNNV2((Fi * 2 ** (i - 1)) * 4, S, Fi * 2 ** i) for i in range(1, L)])
            self.frame_sim_layer = FrameSimilarity(sum((Fi * 2 ** i) * 4 for i in range(L)))
            self.color_hist_layer = ColorHistograms()
            self.dropout = nn.Dropout(0.5)
            self.fc1 = nn.Linear(((Fi * 2 ** (L - 1)) * 4) * 3 * 6 + 256, D)
            self.cls_layer1 = nn.Linear(D, 1)
            self.cls_layer2 = nn.Linear(D, 1)

        def forward(self, inputs):
            # uint8 [B, T, 27, 48, 3] -> float [B, 3, T, 27, 48]
            x = inputs.permute([0, 4, 1, 2, 3]).float().div_(255.0)
            feats = []
            for block in self.SDDCNN:
                x = block(x)
                feats.append(x)
            x = x.permute(0, 2, 3, 4, 1)
            x = x.reshape(x.shape[0], x.shape[1], -1)
            x = torch.cat([self.frame_sim_layer(feats), x], 2)
            x = torch.cat([self.color_hist_layer(inputs), x], 2)
            x = self.dropout(F.relu(self.fc1(x)))
            return self.cls_layer1(x), self.cls_layer2(x)

    net = TransNetV2()
    net.lookup = lookup
    return net
