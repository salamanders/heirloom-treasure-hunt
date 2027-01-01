// WebGPU / WASM ONNX Runtime Worker for /test-vision.html
// Follows Modern Web Guidance: dedicated module worker, on-demand Cache API loading,
// shader-f16 capability check, explicit WebGPU -> WASM session fallback.
import * as ort from 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/ort.webgpu.min.mjs';

ort.env.wasm.wasmPaths = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/';
ort.env.wasm.numThreads = 1; // Works cleanly without COOP/COEP headers!

const CACHE_NAME = 'vision-core-models-v1';

const HF = {
  siglip2_q4f16: 'https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/main/onnx/vision_model_q4f16.onnx',
  siglip2_q4:    'https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/main/onnx/vision_model_q4.onnx',
  siglip2_int8:  'https://huggingface.co/onnx-community/siglip2-base-patch16-224-ONNX/resolve/main/onnx/vision_model_int8.onnx',
  dinov3_q4_m:   'https://huggingface.co/onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX/resolve/main/onnx/model_q4.onnx',
  dinov3_q4_d:   'https://huggingface.co/onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX/resolve/main/onnx/model_q4.onnx_data',
  dinov3_q8_m:   'https://huggingface.co/onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX/resolve/main/onnx/model_quantized.onnx',
  dinov3_q8_d:   'https://huggingface.co/onnx-community/dinov3-vits16-pretrain-lvd1689m-ONNX/resolve/main/onnx/model_quantized.onnx_data',
  depth_q4f16:   'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_q4f16.onnx',
  depth_q4:      'https://huggingface.co/onnx-community/depth-anything-v2-small/resolve/main/onnx/model_q4.onnx',
};

const LOCAL = {
  yoloe_tax: '/test-vision-assets/models/yoloe11s_tax.onnx',
  yoloe_tax_names: '/test-vision-assets/models/yoloe_tax_names.json',
  yoloe_pf: '/test-vision-assets/models/yoloe11s_pf.onnx',
  yoloe_pf_names: '/test-vision-assets/models/yoloe_pf_names.json',
  siglip2_prompts: '/test-vision-assets/models/siglip2_prompts.json?v=3',
};

const state = {
  hasWebGPU: false,
  hasF16: false,
  detectorMode: 'pf',
  sessions: { det: null, detMode: null, siglip2: null, dinov3: null, depth: null },
  backends: { det: null, siglip2: null, dinov3: null, depth: null },
  detNames: null,
  prompts: null, // { dim, items, E_items, materials, E_mats, mat_mean, mat_std, logit_scale, logit_bias }
  gallery: [],   // [{ id, emb: Float32Array(384), name, mat, lastSeen, count, thumb }]
  nextObjId: 1,
};

function post(msg, transfer = []) {
  self.postMessage(msg, transfer);
}

async function detectCapabilities() {
  let hasWebGPU = false, hasF16 = false, adapterName = 'None';
  if ('gpu' in navigator) {
    try {
      const adapter = await navigator.gpu.requestAdapter();
      if (adapter) {
        hasWebGPU = true;
        hasF16 = adapter.features.has('shader-f16');
        const info = adapter.info || {};
        adapterName = [info.vendor, info.architecture, info.description].filter(Boolean).join(' ') || 'WebGPU Adapter';
      }
    } catch {}
  }
  state.hasWebGPU = hasWebGPU;
  state.hasF16 = hasF16;
  return { hasWebGPU, hasF16, adapterName };
}

async function fetchCachedBytes(url, label) {
  let cache = null;
  try { cache = await caches.open(CACHE_NAME); } catch {}
  if (cache) {
    const hit = await cache.match(url);
    if (hit) {
      const buf = new Uint8Array(await hit.arrayBuffer());
      post({ type: 'progress', label, loaded: buf.byteLength, total: buf.byteLength, cached: true });
      return buf;
    }
  }
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status} loading ${label}`);
  const total = Number(resp.headers.get('content-length') || 0);
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastPost = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const now = performance.now();
    if (now - lastPost > 120 || done) {
      lastPost = now;
      post({ type: 'progress', label, loaded, total, cached: false });
    }
  }
  const merged = new Uint8Array(loaded);
  let off = 0;
  for (const c of chunks) { merged.set(c, off); off += c.byteLength; }
  post({ type: 'progress', label, loaded, total: total || loaded, cached: false });
  if (cache) {
    try {
      await cache.put(url, new Response(merged, { headers: { 'Content-Type': 'application/octet-stream' } }));
    } catch {}
  }
  return merged;
}

async function createSessionWithFallback(label, modelBytes, externalData = null, preferWebGPU = true) {
  const tryOrder = (preferWebGPU && state.hasWebGPU) ? ['webgpu', 'wasm'] : ['wasm'];
  let lastErr = null;
  for (const ep of tryOrder) {
    try {
      post({ type: 'status', text: `Initializing ${label} (${ep.toUpperCase()})...` });
      const opts = { executionProviders: [ep], graphOptimizationLevel: 'all' };
      if (externalData) opts.externalData = externalData;
      const sess = await ort.InferenceSession.create(modelBytes, opts);
      return { sess, ep };
    } catch (e) {
      lastErr = e;
      console.warn(`${label} ${ep} init failed, trying fallback:`, e);
    }
  }
  throw lastErr || new Error(`Failed to initialize ${label}`);
}

function f16BitsToF32(bits) {
  const s = (bits & 0x8000) >> 15;
  const e = (bits & 0x7C00) >> 10;
  const f = bits & 0x03FF;
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024);
  if (e === 31) return f ? NaN : ((s ? -1 : 1) * Infinity);
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024);
}

function decodeF16B64(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const u16 = new Uint16Array(bytes.buffer);
  const out = new Float32Array(u16.length);
  for (let i = 0; i < u16.length; i++) out[i] = f16BitsToF32(u16[i]);
  return out;
}

function l2norm(vec) {
  let s = 0;
  for (let i = 0; i < vec.length; i++) s += vec[i] * vec[i];
  const inv = s > 0 ? 1 / Math.sqrt(s) : 0;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] * inv;
  return out;
}

function dot(a, b, bOffset = 0) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[bOffset + i];
  return s;
}

async function ensureDetector(mode) {
  if (state.sessions.det && state.sessions.detMode === mode) return;
  if (state.sessions.det) { try { await state.sessions.det.release(); } catch {} }
  const modelUrl = mode === 'pf' ? LOCAL.yoloe_pf : LOCAL.yoloe_tax;
  const namesUrl = mode === 'pf' ? LOCAL.yoloe_pf_names : LOCAL.yoloe_tax_names;
  const label = mode === 'pf' ? 'YOLOE-11s-PF (45 MB)' : 'YOLOE-11s-Tax (39 MB)';
  const [bytes, names] = await Promise.all([
    fetchCachedBytes(modelUrl, label),
    fetch(namesUrl).then(r => r.json()),
  ]);
  const { sess, ep } = await createSessionWithFallback(label, bytes);
  state.sessions.det = sess;
  state.sessions.detMode = mode;
  state.backends.det = ep;
  state.detNames = names;
  post({ type: 'modelReady', key: 'det', mode, ep, classes: names.length });
}

async function ensureSiglip2() {
  if (state.sessions.siglip2) return;
  const url = state.hasWebGPU
    ? (state.hasF16 ? HF.siglip2_q4f16 : HF.siglip2_q4)
    : HF.siglip2_int8;
  const lbl = state.hasWebGPU
    ? (state.hasF16 ? 'SigLIP 2 Base q4f16 (52 MB)' : 'SigLIP 2 Base q4 (60 MB)')
    : 'SigLIP 2 Base int8 (90 MB)';
  const [bytes, pj] = await Promise.all([
    fetchCachedBytes(url, lbl),
    fetch(LOCAL.siglip2_prompts).then(r => r.json()),
  ]);
  state.prompts = {
    dim: pj.dim,
    items: pj.items,
    E_items: decodeF16B64(pj.items_f16_b64),
    materials: pj.materials,
    E_mats: decodeF16B64(pj.materials_f16_b64),
    mat_mean: pj.mat_mean,
    mat_std: pj.mat_std,
    logit_scale: pj.logit_scale,
    logit_bias: pj.logit_bias,
  };
  const { sess, ep } = await createSessionWithFallback(lbl, bytes);
  state.sessions.siglip2 = sess;
  state.backends.siglip2 = ep;
  post({ type: 'modelReady', key: 'siglip2', ep });
}

async function ensureDinov3() {
  if (state.sessions.dinov3) return;
  const useQ4 = state.hasWebGPU;
  const mUrl = useQ4 ? HF.dinov3_q4_m : HF.dinov3_q8_m;
  const dUrl = useQ4 ? HF.dinov3_q4_d : HF.dinov3_q8_d;
  const dPath = useQ4 ? 'model_q4.onnx_data' : 'model_quantized.onnx_data';
  const lbl = useQ4 ? 'DINOv3-Small q4 (14 MB)' : 'DINOv3-Small q8 (21 MB)';
  const [mBytes, dBytes] = await Promise.all([
    fetchCachedBytes(mUrl, lbl + ' graph'),
    fetchCachedBytes(dUrl, lbl + ' weights'),
  ]);
  const { sess, ep } = await createSessionWithFallback(lbl, mBytes, [{ path: dPath, data: dBytes }]);
  state.sessions.dinov3 = sess;
  state.backends.dinov3 = ep;
  post({ type: 'modelReady', key: 'dinov3', ep });
}

async function ensureDepth() {
  if (state.sessions.depth) return;
  const url = (state.hasWebGPU && state.hasF16) ? HF.depth_q4f16 : HF.depth_q4;
  const lbl = (state.hasWebGPU && state.hasF16) ? 'Depth Anything V2 q4f16 (18 MB)' : 'Depth Anything V2 q4 (26 MB)';
  const bytes = await fetchCachedBytes(url, lbl);
  const { sess, ep } = await createSessionWithFallback(lbl, bytes);
  state.sessions.depth = sess;
  state.backends.depth = ep;
  post({ type: 'modelReady', key: 'depth', ep });
}

function makeCanvas(w, h) {
  return new OffscreenCanvas(w, h);
}

function imageDataToNCHW(imgData, w, h, mean, std) {
  const src = imgData.data;
  const plane = w * h;
  const out = new Float32Array(3 * plane);
  for (let i = 0; i < plane; i++) {
    const j = i * 4;
    out[i] = (src[j] / 255 - mean[0]) / std[0];
    out[plane + i] = (src[j + 1] / 255 - mean[1]) / std[1];
    out[2 * plane + i] = (src[j + 2] / 255 - mean[2]) / std[2];
  }
  return out;
}

function iou(a, b) {
  const x1 = Math.max(a[0], b[0]), y1 = Math.max(a[1], b[1]);
  const x2 = Math.min(a[2], b[2]), y2 = Math.min(a[3], b[3]);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  if (inter <= 0) return 0;
  const aa = (a[2] - a[0]) * (a[3] - a[1]);
  const bb = (b[2] - b[0]) * (b[3] - b[1]);
  return inter / (aa + bb - inter);
}

function nms(boxes, iouThr = 0.45, maxOut = 30) {
  boxes.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const b of boxes) {
    let drop = false;
    for (const k of keep) {
      if (iou(b.box, k.box) > iouThr) { drop = true; break; }
    }
    if (!drop) {
      keep.push(b);
      if (keep.length >= maxOut) break;
    }
  }
  return keep;
}

async function runDetector(bitmap, confThr) {
  const t0 = performance.now();
  const iw = bitmap.width, ih = bitmap.height;
  const S = 640;
  const scale = Math.min(S / iw, S / ih);
  const nw = Math.round(iw * scale), nh = Math.round(ih * scale);
  const padX = Math.floor((S - nw) / 2), padY = Math.floor((S - nh) / 2);

  const c = makeCanvas(S, S);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = 'rgb(114,114,114)';
  ctx.fillRect(0, 0, S, S);
  ctx.drawImage(bitmap, padX, padY, nw, nh);
  const nchw = imageDataToNCHW(ctx.getImageData(0, 0, S, S), S, S, [0, 0, 0], [1, 1, 1]);

  const tensor = new ort.Tensor('float32', nchw, [1, 3, S, S]);
  const outs = await state.sessions.det.run({ images: tensor });
  const out0 = outs.output0 || Object.values(outs)[0];
  const data = out0.data;
  const numRows = out0.dims[1];
  const numAnchors = out0.dims[2];
  const numClasses = state.detNames.length;

  const raw = [];
  for (let a = 0; a < numAnchors; a++) {
    let bestC = 0, bestS = 0;
    for (let k = 0; k < numClasses; k++) {
      const sc = data[(4 + k) * numAnchors + a];
      if (sc > bestS) { bestS = sc; bestC = k; }
    }
    if (bestS < confThr) continue;
    const cx = data[a];
    const cy = data[numAnchors + a];
    const bw = data[2 * numAnchors + a];
    const bh = data[3 * numAnchors + a];
    const x1 = Math.max(0, Math.min(1, (cx - bw / 2 - padX) / nw));
    const y1 = Math.max(0, Math.min(1, (cy - bh / 2 - padY) / nh));
    const x2 = Math.max(0, Math.min(1, (cx + bw / 2 - padX) / nw));
    const y2 = Math.max(0, Math.min(1, (cy + bh / 2 - padY) / nh));
    if (x2 - x1 < 0.02 || y2 - y1 < 0.02) continue;
    // Skip giant wall/floor background slabs
    if ((x2 - x1) * (y2 - y1) > 0.72) continue;
    raw.push({
      box: [x1, y1, x2, y2],
      detLabel: state.detNames[bestC],
      score: bestS,
    });
  }
  const dets = nms(raw, 0.45, 25);
  return { dets, ms: performance.now() - t0 };
}

function cropCanvas(bitmap, box, outW, outH, pad = 0.06) {
  const iw = bitmap.width, ih = bitmap.height;
  const bw = box[2] - box[0], bh = box[3] - box[1];
  const sx = Math.max(0, (box[0] - bw * pad) * iw);
  const sy = Math.max(0, (box[1] - bh * pad) * ih);
  const sw = Math.min(iw - sx, (bw * (1 + 2 * pad)) * iw);
  const sh = Math.min(ih - sy, (bh * (1 + 2 * pad)) * ih);
  const c = makeCanvas(outW, outH);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, sx, sy, Math.max(1, sw), Math.max(1, sh), 0, 0, outW, outH);
  return ctx.getImageData(0, 0, outW, outH);
}

async function runSiglip2OnCrop(imgData) {
  const nchw = imageDataToNCHW(imgData, 224, 224, [0.5, 0.5, 0.5], [0.5, 0.5, 0.5]);
  const tensor = new ort.Tensor('float32', nchw, [1, 3, 224, 224]);
  const outs = await state.sessions.siglip2.run({ pixel_values: tensor });
  const feat = l2norm(outs.pooler_output.data);
  const P = state.prompts;

  // Top-3 item names
  const itemScores = [];
  for (let i = 0; i < P.items.length; i++) {
    itemScores.push({ label: P.items[i], sim: dot(feat, P.E_items, i * P.dim) });
  }
  itemScores.sort((a, b) => b.sim - a.sim);

  // Rank materials by raw SigLIP 2 cosine similarity (synthetic SPARC stats skewed real items toward 'paper')
  const matScores = [];
  for (let i = 0; i < P.materials.length; i++) {
    const raw = dot(feat, P.E_mats, i * P.dim);
    matScores.push({ mat: P.materials[i], raw });
  }
  matScores.sort((a, b) => b.raw - a.raw);
  return {
    topNames: itemScores.slice(0, 3),
    topMats: matScores.slice(0, 2),
  };
}

async function runDinov3OnCrop(imgData) {
  const nchw = imageDataToNCHW(imgData, 224, 224, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]);
  const tensor = new ort.Tensor('float32', nchw, [1, 3, 224, 224]);
  const outs = await state.sessions.dinov3.run({ pixel_values: tensor });
  return l2norm(outs.pooler_output.data);
}

function matchGallery(emb, det) {
  let best = null, bestSim = 0;
  for (const g of state.gallery) {
    const s = dot(emb, g.emb);
    if (s > bestSim) { bestSim = s; best = g; }
  }
  const MATCH_THR = 0.82;
  if (best && bestSim >= MATCH_THR) {
    best.count += 1;
    best.lastSeen = Date.now();
    // Keep frozen anchor embedding (no EMA) so one cluster cannot drift and swallow unrelated objects
    return { trackId: best.id, reidSim: bestSim, isNew: false };
  }
  const id = `OBJ-${String(state.nextObjId++).padStart(2, '0')}`;
  state.gallery.push({
    id,
    emb: new Float32Array(emb),
    name: det.siglipName || det.detLabel,
    mat: det.siglipMat || '',
    count: 1,
    lastSeen: Date.now(),
  });
  return { trackId: id, reidSim: bestSim, isNew: true };
}

async function runDepth(bitmap) {
  const t0 = performance.now();
  const W = 448, H = 336; // Exact 14x multiples for 4:3
  const c = makeCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, W, H);
  const nchw = imageDataToNCHW(ctx.getImageData(0, 0, W, H), W, H, [0.485, 0.456, 0.406], [0.229, 0.224, 0.225]);
  const tensor = new ort.Tensor('float32', nchw, [1, 3, H, W]);
  const outs = await state.sessions.depth.run({ pixel_values: tensor });
  const d = outs.predicted_depth.data;
  let mn = Infinity, mx = -Infinity;
  for (let i = 0; i < d.length; i++) {
    if (d[i] < mn) mn = d[i];
    if (d[i] > mx) mx = d[i];
  }
  const span = Math.max(1e-6, mx - mn);
  // Build compact RGBA depth heatmap (inferno-ish) for instant canvas overlay
  const rgba = new Uint8ClampedArray(W * H * 4);
  const norm = new Float32Array(d.length);
  for (let i = 0; i < d.length; i++) {
    const v = (d[i] - mn) / span; // higher = closer
    norm[i] = v;
    const j = i * 4;
    // Perceptual plasma ramp
    rgba[j]     = Math.min(255, Math.round(255 * Math.pow(v, 0.65)));
    rgba[j + 1] = Math.min(255, Math.round(255 * Math.max(0, 1.4 * v - 0.35) * (1 - 0.25 * v)));
    rgba[j + 2] = Math.min(255, Math.round(255 * (0.18 + 0.82 * Math.pow(1 - v, 1.25))));
    rgba[j + 3] = 170;
  }
  return { W, H, norm, rgba, ms: performance.now() - t0 };
}

function medianBoxDepth(depth, box) {
  const { W, H, norm } = depth;
  const x1 = Math.max(0, Math.floor(box[0] * W));
  const y1 = Math.max(0, Math.floor(box[1] * H));
  const x2 = Math.min(W - 1, Math.ceil(box[2] * W));
  const y2 = Math.min(H - 1, Math.ceil(box[3] * H));
  const vals = [];
  const stepX = Math.max(1, Math.floor((x2 - x1) / 10));
  const stepY = Math.max(1, Math.floor((y2 - y1) / 10));
  for (let y = y1; y <= y2; y += stepY) {
    for (let x = x1; x <= x2; x += stepX) vals.push(norm[y * W + x]);
  }
  if (!vals.length) return 0.5;
  vals.sort((a, b) => a - b);
  return vals[Math.floor(vals.length / 2)];
}

self.addEventListener('message', async ({ data }) => {
  try {
    if (data.type === 'init') {
      const caps = await detectCapabilities();
      post({ type: 'caps', ...caps });
      return;
    }
    if (data.type === 'clearGallery') {
      state.gallery = [];
      state.nextObjId = 1;
      post({ type: 'galleryCleared' });
      return;
    }
    if (data.type === 'load') {
      await ensureDetector(data.detMode || 'pf');
      if (data.useSiglip2) await ensureSiglip2();
      if (data.useDinov3) await ensureDinov3();
      if (data.useDepth) await ensureDepth();
      post({ type: 'ready', backends: state.backends });
      return;
    }
    if (data.type === 'scan') {
      const tTotal = performance.now();
      const bitmap = data.bitmap;
      await ensureDetector(data.detMode || 'pf');
      if (data.useSiglip2) await ensureSiglip2();
      if (data.useDinov3) await ensureDinov3();
      if (data.useDepth) await ensureDepth();

      const { dets, ms: detMs } = await runDetector(bitmap, data.confThr ?? 0.25);

      // Emit fast boxes immediately so live camera boxes feel responsive
      post({
        type: 'boxes',
        dets,
        detMs: Math.round(detMs),
        detEp: state.backends.det,
      });

      let depthRes = null;
      if (data.useDepth) {
        depthRes = await runDepth(bitmap);
        for (const d of dets) {
          d.depth = medianBoxDepth(depthRes, d.box);
        }
      }

      let sigMs = 0, dinoMs = 0;
      const maxEnrich = data.maxEnrich || 8;
      const cropCount = (data.useSiglip2 || data.useDinov3) ? Math.min(dets.length, maxEnrich) : 0;
      for (let i = 0; i < cropCount; i++) {
        const d = dets[i];
        const crop = cropCanvas(bitmap, d.box, 224, 224, 0.06);
        if (data.useSiglip2) {
          const ts = performance.now();
          const sr = await runSiglip2OnCrop(crop);
          sigMs += performance.now() - ts;
          d.siglipName = sr.topNames[0].label;
          d.siglipTop = sr.topNames;
          d.siglipMat = sr.topMats[0].mat;
          d.siglipMats = sr.topMats;
        }
        if (data.useDinov3) {
          const td = performance.now();
          const emb = await runDinov3OnCrop(crop);
          dinoMs += performance.now() - td;
          const m = matchGallery(emb, d);
          d.trackId = m.trackId;
          d.reidSim = m.reidSim;
          d.isNew = m.isNew;
          if (data.returnEmb) d.emb = Array.from(emb);
        }
      }
      bitmap.close();

      const timings = {
        detMs: Math.round(detMs),
        sigMs: cropCount ? Math.round(sigMs / cropCount) : 0,
        sigTotalMs: Math.round(sigMs),
        dinoMs: cropCount ? Math.round(dinoMs / cropCount) : 0,
        depthMs: depthRes ? Math.round(depthRes.ms) : 0,
        totalMs: Math.round(performance.now() - tTotal),
      };
      const transfer = depthRes ? [depthRes.rgba.buffer] : [];
      post({
        type: 'result',
        dets,
        timings,
        backends: state.backends,
        gallerySize: state.gallery.length,
        depth: depthRes ? { W: depthRes.W, H: depthRes.H, rgba: depthRes.rgba } : null,
      }, transfer);
    }
  } catch (err) {
    post({ type: 'error', message: err && err.message ? err.message : String(err) });
  }
});
