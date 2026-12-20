/**
 * Compresses & center-crops a selected photo File onto an offscreen 180×180 canvas
 * and exports it as a lightweight JPEG data URL (quality 0.82, ~15–25 KB).
 * Designed to be fast and reliable on iOS Safari and mobile Chrome.
 */
export function compressImageFileTo180Jpeg(file: File, size = 180, quality = 0.82): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read image file.'));
    reader.onload = () => {
      const dataSrc = String(reader.result || '');
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = size;
          canvas.height = size;
          const ctx = canvas.getContext('2d');
          if (!ctx) return reject(new Error('Canvas context unavailable.'));

          // White backdrop in case source image has transparency (e.g. PNG)
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, size, size);

          const natW = img.naturalWidth || img.width;
          const natH = img.naturalHeight || img.height;
          const side = Math.min(natW, natH);
          const sx = Math.max(0, (natW - side) / 2);
          const sy = Math.max(0, (natH - side) / 2);

          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);

          const jpegDataUrl = canvas.toDataURL('image/jpeg', quality);
          resolve(jpegDataUrl);
        } catch (err) {
          reject(err);
        }
      };
      img.onerror = () => reject(new Error('Could not decode selected image.'));
      img.src = dataSrc;
    };
    reader.readAsDataURL(file);
  });
}

export function dataUrlToBlob(dataUrl: string): Blob | null {
  try {
    const parts = dataUrl.split(',');
    const mimeMatch = parts[0].match(/:(.*?);/);
    const mime = mimeMatch ? mimeMatch[1] : 'image/jpeg';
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
