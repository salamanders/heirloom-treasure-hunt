# Vision Lab Findings (Dec 2026)

Experiments on better on-device "spot every item" vision before Gemini. **Nothing here is wired into the app yet.**

## Verdict

- **Worth porting (if the Pixel 4 test passes):** YOLOE-11s-PF detector + DINOv3 re-ID as Stage 0, plus optional WebXR/ARCore pinning on Android.
- **Not worth it:** small on-phone VLMs, SigLIP material calibration, SIFT tracking, OCR at video resolution. Gemini already does naming and research better.
- **Not yet verified on a real phone.** Only headless browser + lab CPU runs.

## Test pages (in `public/`, deploy with the app)

| URL | What it does |
|---|---|
| `/test-vision` | Camera only. YOLOE-PF boxes + SigLIP 2 labels + DINOv3 same-item matching + Depth Anything V2. |
| `/test-ar` | Pixel 4 / Android Chrome. WebXR `immersive-ar` (native ARCore) + `camera-access` + `depth-sensing`. Boxes are unprojected to 3D and fused into anchors. Tap the status bar to reset. |

Files: `public/test-vision.html`, `public/test-ar.html`, `public/test-vision-assets/` (worker + YOLOE-PF ONNX). SigLIP 2, DINOv3 and Depth V2 are fetched from `onnx-community` on Hugging Face at runtime.

YOLOE-PF ONNX was exported with Ultralytics: `YOLOE("yoloe-11s-seg-pf.pt").export(format="onnx")` (4,585-class prompt-free vocab → `yoloe_pf_names.json`).

## Real-video results (basement walk, 406×720, 16 keyframes)

| Thing | Result |
|---|---|
| Boxes found | YOLOE-11s-PF **96**, Tax66 prompts 54, COCO `yolo26n` 19 |
| Depth Anything V2 Small | Strongest component; clean relative depth every frame |
| DINOv3 same-item matching | Threshold **0.82**, frozen first-seen anchor (no EMA). At 0.68 + EMA one ID swallowed 44 crops. v3: 86 IDs, biggest cluster 3 |
| Remaining false merges | Look-alike rugs; white shelf merged with dark shelf |
| SigLIP material guess | Raw cosine OK; "calibration" labelled 32% of items "paper" (dropped) |
| OCR | 4/96 at 720p — useless at video resolution; Gemini on stills is better |
| SIFT homography | Held on 3/15 frame pairs — use ARCore pose instead |

## Synthetic benchmark notes (6 generated scenes, 51 items)

- YOLOE-11s-PF: ~90% recall, ~145 ms CPU, but **0/5 floor hazards** (cords, slippers) — not enough alone for robot avoidance.
- Q4 is the floor for small VLMs; 2-bit Gemma 4 E2B found 0/51.
- Qwen3.5-0.8B Q4 (648 MB) could answer item questions on a tight crop in ~0.9 s — interesting, but redundant with Gemini.

## Platform facts

- **Android Chrome WebXR = native ARCore** (`immersive-ar` Chrome 81+, `depth-sensing` 90+, `camera-access`/`getCameraImage` 107+). Pixel 4: ARCore 60 fps, stereo depth, Adreno 640, Android 13.
- **iPhone:** Safari has WebGPU (so the ML runs) but **no WebXR** — 6DoF pinning would need a native ARKit app.
- Model budget target: under 1 GB total download.

## If porting to the app

1. Replace MobileNetV3 dedup in `src/vision/onDeviceVision.ts` with DINOv3 (0.82, frozen anchor).
2. Use YOLOE-PF crops to feed the existing Gemini cascade (`src/services/aiCascade.ts`) instead of whole frames.
3. Only if `navigator.xr.isSessionSupported('immersive-ar')`: use WebXR anchors for the floating callouts.
