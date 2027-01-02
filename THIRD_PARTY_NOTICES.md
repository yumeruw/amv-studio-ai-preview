# Third-party notices and resources

Third-party components retain the terms of their own licenses. This inventory covers source copied or adapted in this repository, dependencies resolved from lockfiles, runtime downloads, and resources to check before distributing a binary.

## Code included in the repository

AMV Tools is MIT-licensed. Adapted code includes the music modules in `workers/music/amv_tools`, visual shot detection and Search+ modules under `workers/visual`, the SigLIP worker and device selection under `workers/semantic`, and parts of the shot-scoring logic in `src/automaticMontage.ts`. Preserve the source attributions and the complete notice in source copies and bundles. [Included license](docs/AMV_TOOLS_LICENSE.txt) · [Upstream revision and license](https://github.com/leandro-dbb/AMV-Tools/blob/700a7f009aa3da17f1a3af117fd6ce505a0eb717/LICENSE)

The frontend uses React, the Tauri JavaScript packages, and the xzdarcy timeline packages. The build uses TypeScript and Vite. Resolve their exact versions and transitive dependencies from `package-lock.json`. Its license fields include MIT, Apache-2.0, ISC, BSD-3-Clause, 0BSD and MPL-2.0. If a binary or bundle contains MPL-covered files, check the exact files and corresponding source obligations before distribution. The project’s npm postinstall script patches a pinned timeline package locally. Include the relevant license and modification information if distributed in a built frontend.

The native editor uses Tauri and dependencies resolved in `src-tauri/Cargo.lock`. For a binary distribution, inventory target-specific crates and runtime libraries from the artifact actually being shipped. Preserve their license texts and notices and provide corresponding source where required. License metadata alone does not determine the contents of a bundle.

## Runtime dependencies and models

| Component | Provenance and distribution status |
| --- | --- |
| FFmpeg and FFprobe | The app uses compatible tools on PATH, system packages on Linux, or an optional download directly from Gyan on Windows x64. Gyan’s 9.1 Essentials archive comes from its GitHub release. The app verifies the archive SHA-256 and extracts only the two executables. The app bundles do not include these executables. The exact build configuration determines the license obligations, including GPL options such as libx264 where enabled. [Gyan 9.1 build](https://github.com/GyanD/codexffmpeg/releases/tag/9.1) · [Corresponding FFmpeg revision](https://github.com/FFmpeg/FFmpeg/tree/74e4393595) · [FFmpeg licensing](https://www.ffmpeg.org/legal.html) |
| WebView and playback codecs | Windows uses the WebView2 Runtime. Linux uses WebKitGTK and GStreamer. Review the actual runtime and plugins included in each distribution, including any bundled media framework or WebView bootstrapper. |
| AppImage runtime | The preview AppImage embeds the official type-2 runtime from `20251108` and uses the Linux host's WebKitGTK, GTK and GStreamer packages. The release notices identify the runtime source, its build scripts and the exact libfuse and squashfuse sources. [Runtime and license](https://github.com/AppImage/type2-runtime/tree/dd6cebedcbddde9c82f89b011e8e1d40b6e43868) |
| CPython, uv and Python packages | Librosa and the standalone OpenCV worker use managed CPython 3.10.22. WD Tagger, SigLIP 2 and the PyTorch workers use CPython 3.11.18 for new installations. The optional module installer pins uv 0.13.9. Python dependencies are pinned in the music, visual, and semantic CPU/CUDA lockfiles. The packages include Librosa (ISC), OpenCV (Apache-2.0 upstream), NumPy (BSD-3-Clause), PyTorch (BSD-3-Clause with third-party notices), Transformers (Apache-2.0), and Pillow (HPND). Wheel distributions can contain libraries with their own obligations. Inspect the exact Python runtime, wheels, notices, and any bundled CUDA libraries before redistribution. [uv release](https://github.com/astral-sh/uv/releases/tag/0.13.9) |
| SigLIP 2 Base NaFlex | Google’s Apache-2.0 checkpoint. The application pins the revision and the downloaded files in `workers/semantic/model.json`. [Pinned checkpoint](https://huggingface.co/google/siglip2-base-patch16-naflex/tree/b53b807d3a2d5e2b3911292f2d69e5341cdc064c) |
| WD Tagger ViT v3 and EVA02 Large v3 | SmilingWolf’s Apache-2.0 checkpoints. The ONNX weights and tag catalogs are downloaded on demand and verified against `workers/visual/wd-models.json`. The white letterbox and BGR preprocessing adapt [AMV Tools under MIT](https://github.com/leandro-dbb/AMV-Tools/blob/700a7f009aa3da17f1a3af117fd6ce505a0eb717/backend/models/wd_tagger.py). [Pinned ViT](https://huggingface.co/SmilingWolf/wd-vit-tagger-v3/tree/7f6b584d0bd3f55c4531f14ba3d4761b2bccdc0f) · [Pinned EVA02](https://huggingface.co/SmilingWolf/wd-eva02-large-tagger-v3/tree/b25b82a03f7282e41aa2f257a52c7583b710bd1c) |
| ONNX Runtime for WD Tagger | The optional environment uses Microsoft’s MIT-licensed ONNX Runtime GPU 1.23.2. Dependencies and hashes are pinned in `workers/visual/wd-requirements.lock`. The CPU provider runs in the same environment. On supported NVIDIA systems, the CUDA provider uses CUDA 12.8 and cuDNN 9 from the app’s separate PyTorch CUDA runtime. [Wheel metadata and license](https://pypi.org/project/onnxruntime-gpu/1.23.2/) · [CUDA provider](https://onnxruntime.ai/docs/execution-providers/CUDA-ExecutionProvider.html) |
| Qwen3.5 9B and vision projector | The agent pins an upstream GGUF conversion and its projector in `src-tauri/src/local_agent.rs`. The conversion and base model were recorded under Apache-2.0. Review the exact files, conversion attribution and applicable notices before redistribution. [Base model](https://huggingface.co/Qwen/Qwen3.5-9B) · [Pinned conversion](https://huggingface.co/twoody/Qwen3.5-9B-GGUF/tree/b647a5938c8cf40d1c3553ddd9bf2892895f0110) |
| llama.cpp | Runtime b12757. Upstream code is MIT. The Windows CUDA archives also carry NVIDIA components whose terms must be checked separately. Review the actual binary, libraries and notices on each target. [Pinned release](https://github.com/ggml-org/llama.cpp/releases/tag/b12757) |
| Beat This! | AMV links [beat-this 1.1.0](https://docs.rs/beat-this/1.1.0/beat_this/) without default features. The CPU worker is part of the editor. It uses RTen 0.24 (MIT or Apache-2.0) and Rubato 3.0 (MIT). Users can download the two [ONNX files from the pinned Rust port](https://github.com/danigb/beat-this-rs/tree/1ae768e78f1ad83b0ed3886241dc29ffde853c40/models). The models are excluded from the application bundle. [Original code and weights](https://github.com/CPJKU/beat_this) are offered under MIT. Training data have separate terms. |
| TransNetV2 | Copyright © 2020 Tomáš Souček, MIT. The optional installer fetches the author's original checkpoint shard directly from the official repository at `85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed` and converts it locally. Neither the checkpoint nor the converted weights are bundled. The author's MIT notice accompanies the application in `licenses/TRANSNETV2_LICENSE.txt`. The 30,516,656-byte shard is pinned to SHA-256 `b8c9dc3eb807583e6215cabee9ca61737b3eb1bceff68418b43bf71459669367`, and the 30,481,608-byte Safetensors result to `e2877ef6750ccbb3f02256bb4b5f4f53035111677be641d56b9723af499f881d`. [Upstream license](https://github.com/soCzech/TransNetV2/blob/85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed/LICENSE) · [Upstream packaging](https://github.com/soCzech/TransNetV2/blob/85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed/setup.py) · [Author's checksums](https://github.com/soCzech/TransNetV2/issues/1#issuecomment-647357796) |

## Artwork and demo media

Yumeruw authorized publication of the AMV Studio AI logo, mascot, welcome background and derived native icons with this project. The project’s license reserves the rights to its marks and artwork. Demo footage, music and model weights require their own permissions.

## Beat This! and audio processing notices

The following components also use the MIT terms below.

- Rubato © 2020 Henrik Enquist
- RealFFT © 2020 Henrik Enquist and RealFFT contributors
- windowfunctions © 2025 Henrik Enquist
- audioadapter, audioadapter-sample and audioadapter-buffers © 2026 Henrik Enquist
- RustFFT and strength_reduce © 2015 The RustFFT Developers
- transpose © 2022 The transpose Developers
- primal-check © 2014 Huon Wilson

```text
MIT License

beat-this-rs is a Rust port of "Beat This!" by the Institute of Computational
Perception, JKU Linz, Austria (https://github.com/CPJKU/beat_this), which is
itself distributed under the MIT License. Both copyright notices are retained
below under the same MIT terms.

Copyright (c) 2025 danigb (Rust port)
Copyright (c) 2024 Institute of Computational Perception, JKU Linz, Austria ("Beat This!" original work)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
