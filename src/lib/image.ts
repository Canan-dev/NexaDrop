/**
 * Compresses & crops a profile photo to 256×256 WebP (with JPEG fallback).
 */
export function compressProfilePhoto(
  img: HTMLImageElement,
  crop: { zoom: number; offsetX: number; offsetY: number } = { zoom: 1, offsetX: 0, offsetY: 0 },
  size = 256
): { dataUrl: string; blob: Promise<Blob | null> } {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return { dataUrl: '', blob: Promise.resolve(null) };
  }

  ctx.clearRect(0, 0, size, size);

  const naturalW = img.naturalWidth || img.width;
  const naturalH = img.naturalHeight || img.height;
  const baseScale = Math.max(size / naturalW, size / naturalH);
  const scale = baseScale * Math.max(1, crop.zoom);
  const drawW = naturalW * scale;
  const drawH = naturalH * scale;
  const dx = (size - drawW) / 2 + crop.offsetX;
  const dy = (size - drawH) / 2 + crop.offsetY;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, dx, dy, drawW, drawH);

  let dataUrl = canvas.toDataURL('image/webp', 0.84);
  if (!dataUrl.startsWith('data:image/webp')) {
    dataUrl = canvas.toDataURL('image/jpeg', 0.82);
  }

  const blob = new Promise<Blob | null>((resolve) => {
    canvas.toBlob(
      (b) => resolve(b),
      dataUrl.startsWith('data:image/webp') ? 'image/webp' : 'image/jpeg',
      0.84
    );
  });

  return { dataUrl, blob };
}

export function dataUrlToBlob(dataUrl: string): Blob | null {
  try {
    const parts = dataUrl.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/webp';
    const bstr = atob(parts[1]);
    let n = bstr.length;
    const u8arr = new Uint8Array(n);
    while (n--) {
      u8arr[n] = bstr.charCodeAt(n);
    }
    return new Blob([u8arr], { type: mime });
  } catch {
    return null;
  }
}

export function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
