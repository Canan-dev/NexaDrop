import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';

const publicDir = path.resolve(process.cwd(), 'public');
const svgPath = path.join(publicDir, 'icon.svg');
const svgBuffer = fs.readFileSync(svgPath);

await sharp(svgBuffer, { density: 300 })
  .resize(192, 192)
  .png()
  .toFile(path.join(publicDir, 'icon-192.png'));

await sharp(svgBuffer, { density: 300 })
  .resize(512, 512)
  .png()
  .toFile(path.join(publicDir, 'icon-512.png'));

console.log('Generated public/icon-192.png and public/icon-512.png from public/icon.svg');
