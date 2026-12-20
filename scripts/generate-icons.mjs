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

// Crisp 1200x630 PNG social preview banner for WhatsApp, iMessage, Telegram
const iconDataUrl = `data:image/svg+xml;base64,${svgBuffer.toString('base64')}`;
const ogSvg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630" width="1200" height="630">
  <defs>
    <radialGradient id="meshBlue" cx="22%" cy="20%" r="55%">
      <stop offset="0%" stop-color="#0A84FF" stop-opacity="0.48"/>
      <stop offset="100%" stop-color="#050814" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="meshIndigo" cx="78%" cy="78%" r="58%">
      <stop offset="0%" stop-color="#5E5CE6" stop-opacity="0.46"/>
      <stop offset="100%" stop-color="#050814" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="meshGreen" cx="62%" cy="18%" r="44%">
      <stop offset="0%" stop-color="#30D158" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#050814" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="iconGlow" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#0A84FF" stop-opacity="0.55"/>
      <stop offset="55%" stop-color="#5E5CE6" stop-opacity="0.22"/>
      <stop offset="100%" stop-color="#050814" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="bgBase" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#060916"/>
      <stop offset="50%" stop-color="#0B1126"/>
      <stop offset="100%" stop-color="#050713"/>
    </linearGradient>
    <filter id="dropShadow" x="-30%" y="-30%" width="160%" height="160%">
      <feDropShadow dx="0" dy="18" stdDeviation="24" flood-color="#0A84FF" flood-opacity="0.38"/>
    </filter>
  </defs>

  <rect width="1200" height="630" fill="url(#bgBase)"/>
  <rect width="1200" height="630" fill="url(#meshBlue)"/>
  <rect width="1200" height="630" fill="url(#meshIndigo)"/>
  <rect width="1200" height="630" fill="url(#meshGreen)"/>

  <!-- Subtle sonar rings -->
  <g fill="none" stroke="#FFFFFF" transform="translate(600, 260)">
    <circle r="175" stroke-opacity="0.09" stroke-width="1.5"/>
    <circle r="275" stroke-opacity="0.065" stroke-width="1.5"/>
    <circle r="380" stroke-opacity="0.045" stroke-width="1.5"/>
    <circle r="490" stroke-opacity="0.03" stroke-width="1.5"/>
  </g>

  <!-- Soft radial glow behind icon -->
  <circle cx="600" cy="252" r="190" fill="url(#iconGlow)"/>

  <!-- Centered Liquid Glass NexaDrop Squircle Icon -->
  <g filter="url(#dropShadow)">
    <image href="${iconDataUrl}" x="488" y="140" width="224" height="224"/>
  </g>

  <!-- Clean Title -->
  <text
    x="600"
    y="448"
    text-anchor="middle"
    font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    font-size="78"
    font-weight="700"
    letter-spacing="-2"
    fill="#FFFFFF"
  >NexaDrop</text>

  <!-- Minimal Subtitle -->
  <text
    x="600"
    y="498"
    text-anchor="middle"
    font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, Helvetica, Arial, sans-serif"
    font-size="26"
    font-weight="400"
    letter-spacing="0.2"
    fill="#B8C7E8"
    fill-opacity="0.88"
  >Instant Wireless File Sharing</text>
</svg>
`;

await sharp(Buffer.from(ogSvg), { density: 144 })
  .resize(1200, 630)
  .png({ compressionLevel: 9 })
  .toFile(path.join(publicDir, 'og-image.png'));

console.log('Generated public/icon-192.png, public/icon-512.png, and public/og-image.png');
