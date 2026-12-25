import { useCallback, useRef, type RefObject } from 'react';
import {
  computeCoverCropRect,
  computeLaplacianSharpness,
  extractSmallGrayscale,
  sampleSourceCropToGray,
} from '../vision/frameAnalyzer';

export const TRACKER_GRID_SIZE = 64;

/**
 * Manages reusable offscreen canvases matching the visible `object-fit: cover` crop
 * so 360ms sharpness probing avoids per-tick allocations and JPEG encoding only runs
 * for the winning sharpest frame (with zero canvas aliasing).
 */
export function useFrameCapture(videoRef: RefObject<HTMLVideoElement | null>) {
  const scoreCanvas320Ref = useRef<HTMLCanvasElement | null>(null);
  const bestCanvas960Ref = useRef<HTMLCanvasElement | null>(null);
  const scoutCanvas512Ref = useRef<HTMLCanvasElement | null>(null);
  const inFlightCropCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cleanCaptureCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const getVisibleVideoCrop = useCallback(() => {
    const video = videoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return null;
    }
    const viewW = video.clientWidth || 360;
    const viewH = video.clientHeight || 480;
    return {
      video,
      crop: computeCoverCropRect(video.videoWidth, video.videoHeight, viewW, viewH),
      viewW,
      viewH,
    };
  }, [videoRef]);

  const sampleGray64FromVideo = useCallback((): Uint8Array | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;
    const { video, crop } = visible;
    return sampleSourceCropToGray(
      video,
      crop.sx,
      crop.sy,
      crop.sw,
      crop.sh,
      TRACKER_GRID_SIZE
    );
  }, [getVisibleVideoCrop]);

  const sampleSharpness320 = useCallback((): {
    sharpness: number;
    smallGray: Uint8Array;
  } | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;
    const { video, crop, viewW, viewH } = visible;
    const scale = 320 / Math.max(viewW, viewH, 1);
    const w = Math.max(64, Math.round(viewW * scale));
    const h = Math.max(64, Math.round(viewH * scale));
    if (!scoreCanvas320Ref.current) {
      scoreCanvas320Ref.current = document.createElement('canvas');
    }
    const c = scoreCanvas320Ref.current;
    if (c.width !== w || c.height !== h) {
      c.width = w;
      c.height = h;
    }
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
    let sharpness = 0;
    try {
      const imgData = ctx.getImageData(0, 0, w, h);
      sharpness = computeLaplacianSharpness(imgData.data, w, h);
    } catch {
      sharpness = 0;
    }
    return {
      sharpness,
      smallGray: extractSmallGrayscale(c),
    };
  }, [getVisibleVideoCrop]);

  const drawBestFrame960 = useCallback((): HTMLCanvasElement | null => {
    const visible = getVisibleVideoCrop();
    if (!visible) return null;
    const { video, crop, viewW, viewH } = visible;
    const scale = 960 / Math.max(viewW, viewH, 1);
    const targetW = Math.max(200, Math.round(viewW * scale));
    const targetH = Math.max(200, Math.round(viewH * scale));
    if (!bestCanvas960Ref.current) {
      bestCanvas960Ref.current = document.createElement('canvas');
    }
    const c = bestCanvas960Ref.current;
    if (c.width !== targetW || c.height !== targetH) {
      c.width = targetW;
      c.height = targetH;
    }
    const ctx = c.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
    return c;
  }, [getVisibleVideoCrop]);

  const encodeBestFrameJpeg = useCallback((): string => {
    return bestCanvas960Ref.current
      ? bestCanvas960Ref.current.toDataURL('image/jpeg', 0.84)
      : '';
  }, []);

  const buildScoutFrameAndCropFromBest = useCallback((): {
    scoutFrameUrl: string;
    cropSnapshot: HTMLCanvasElement | null;
  } => {
    const bestCanvas = bestCanvas960Ref.current;
    if (!bestCanvas || bestCanvas.width === 0 || bestCanvas.height === 0) {
      return { scoutFrameUrl: '', cropSnapshot: null };
    }

    const scale = 512 / Math.max(bestCanvas.width, bestCanvas.height, 1);
    const sw = Math.max(160, Math.round(bestCanvas.width * scale));
    const sh = Math.max(160, Math.round(bestCanvas.height * scale));
    if (!scoutCanvas512Ref.current) {
      scoutCanvas512Ref.current = document.createElement('canvas');
    }
    const scoutCanvas = scoutCanvas512Ref.current;
    if (scoutCanvas.width !== sw || scoutCanvas.height !== sh) {
      scoutCanvas.width = sw;
      scoutCanvas.height = sh;
    }
    const scoutCtx = scoutCanvas.getContext('2d');
    const scoutFrameUrl = scoutCtx
      ? (() => {
          scoutCtx.drawImage(bestCanvas, 0, 0, sw, sh);
          return scoutCanvas.toDataURL('image/jpeg', 0.76);
        })()
      : '';

    if (!inFlightCropCanvasRef.current) {
      inFlightCropCanvasRef.current = document.createElement('canvas');
    }
    const cropCanvas = inFlightCropCanvasRef.current;
    if (cropCanvas.width !== bestCanvas.width || cropCanvas.height !== bestCanvas.height) {
      cropCanvas.width = bestCanvas.width;
      cropCanvas.height = bestCanvas.height;
    }
    const cropCtx = cropCanvas.getContext('2d');
    if (cropCtx) {
      cropCtx.drawImage(bestCanvas, 0, 0);
    }

    return { scoutFrameUrl, cropSnapshot: cropCtx ? cropCanvas : null };
  }, []);

  const captureViewportCanvas = useCallback(
    (maxDim: number = 960): HTMLCanvasElement | null => {
      const visible = getVisibleVideoCrop();
      if (!visible) return null;
      const { video, crop, viewW, viewH } = visible;
      const scale = maxDim / Math.max(viewW, viewH, 1);
      const tempCanvas = document.createElement('canvas');
      tempCanvas.width = Math.max(200, Math.round(viewW * scale));
      tempCanvas.height = Math.max(200, Math.round(viewH * scale));
      const ctx = tempCanvas.getContext('2d');
      if (!ctx) return null;
      ctx.drawImage(
        video,
        crop.sx,
        crop.sy,
        crop.sw,
        crop.sh,
        0,
        0,
        tempCanvas.width,
        tempCanvas.height
      );
      return tempCanvas;
    },
    [getVisibleVideoCrop]
  );

  const captureCleanFrame = useCallback((): {
    dataUrl: string;
    sharpness: number;
    smallGray: Uint8Array;
  } => {
    const visible = getVisibleVideoCrop();
    const probe = sampleSharpness320();
    if (!visible || !probe) {
      return { dataUrl: '', sharpness: 0, smallGray: new Uint8Array(0) };
    }
    const { video, crop, viewW, viewH } = visible;
    const scale = 960 / Math.max(viewW, viewH, 1);
    const targetW = Math.max(200, Math.round(viewW * scale));
    const targetH = Math.max(200, Math.round(viewH * scale));
    if (!cleanCaptureCanvasRef.current) {
      cleanCaptureCanvasRef.current = document.createElement('canvas');
    }
    const c = cleanCaptureCanvasRef.current;
    if (c.width !== targetW || c.height !== targetH) {
      c.width = targetW;
      c.height = targetH;
    }
    const ctx = c.getContext('2d');
    if (!ctx) {
      return { dataUrl: '', sharpness: 0, smallGray: new Uint8Array(0) };
    }
    ctx.drawImage(video, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetW, targetH);
    return {
      dataUrl: c.toDataURL('image/jpeg', 0.84),
      sharpness: probe.sharpness,
      smallGray: probe.smallGray,
    };
  }, [getVisibleVideoCrop, sampleSharpness320]);

  return {
    sampleGray64FromVideo,
    sampleSharpness320,
    drawBestFrame960,
    encodeBestFrameJpeg,
    buildScoutFrameAndCropFromBest,
    captureViewportCanvas,
    captureCleanFrame,
  };
}
