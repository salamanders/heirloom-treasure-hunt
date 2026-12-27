import { computeLaplacianSharpness } from '../vision/frameAnalyzer';
import { PlainEnglishError } from './plainErrors';

export interface PreparedUploadedPhoto {
  index: number;
  fileName: string;
  fullDataUrl: string;
  previewDataUrl: string;
  sharpness: number;
}

async function decodeImageSource(
  file: File
): Promise<{ source: CanvasImageSource; width: number; height: number; cleanup: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Fall through to HTMLImageElement loader
    }
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Image load failed'));
      el.src = objectUrl;
    });
    const width = img.naturalWidth || img.width;
    const height = img.naturalHeight || img.height;
    if (!width || !height) {
      URL.revokeObjectURL(objectUrl);
      throw new Error('Empty image dimensions');
    }
    return {
      source: img,
      width,
      height,
      cleanup: () => URL.revokeObjectURL(objectUrl),
    };
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    throw err;
  }
}

function renderScaledCanvas(
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  maxDim: number,
  willReadFrequently = false
): { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D } {
  const scale = Math.min(1, maxDim / Math.max(srcW, srcH, 1));
  const targetW = Math.max(1, Math.round(srcW * scale));
  const targetH = Math.max(1, Math.round(srcH * scale));
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', willReadFrequently ? { willReadFrequently: true } : undefined);
  if (!ctx) {
    throw new Error('Canvas 2D context unavailable');
  }
  ctx.fillStyle = '#FFFDF8';
  ctx.fillRect(0, 0, targetW, targetH);
  ctx.drawImage(source, 0, 0, targetW, targetH);
  return { canvas, ctx };
}

/**
 * Decodes a single uploaded image file, renders a 1280px JPEG for Stage 3 research
 * and Cloud Storage (stripping raw EXIF metadata), a compact 512px JPEG for fast
 * multi-photo AI bucketing, and computes Laplacian sharpness.
 */
export async function prepareUploadedPhoto(
  file: File,
  index: number
): Promise<PreparedUploadedPhoto> {
  let decoded: Awaited<ReturnType<typeof decodeImageSource>>;
  try {
    decoded = await decodeImageSource(file);
  } catch {
    throw new PlainEnglishError(
      `Could not open photo ${index + 1} (${file.name || 'selected file'}). Please choose standard phone or camera photos.`
    );
  }

  try {
    const { canvas: fullCanvas } = renderScaledCanvas(
      decoded.source,
      decoded.width,
      decoded.height,
      1280
    );
    const { canvas: previewCanvas } = renderScaledCanvas(
      decoded.source,
      decoded.width,
      decoded.height,
      512
    );
    const { canvas: scoreCanvas, ctx: scoreCtx } = renderScaledCanvas(
      decoded.source,
      decoded.width,
      decoded.height,
      320,
      true
    );

    let sharpness = 60;
    try {
      const imgData = scoreCtx.getImageData(0, 0, scoreCanvas.width, scoreCanvas.height);
      sharpness = computeLaplacianSharpness(imgData.data, scoreCanvas.width, scoreCanvas.height);
    } catch {
      sharpness = 60;
    }

    return {
      index,
      fileName: file.name || `Photo ${index + 1}`,
      fullDataUrl: fullCanvas.toDataURL('image/jpeg', 0.86),
      previewDataUrl: previewCanvas.toDataURL('image/jpeg', 0.76),
      sharpness,
    };
  } finally {
    decoded.cleanup();
  }
}
