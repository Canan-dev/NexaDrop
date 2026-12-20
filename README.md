# NexaDrop — by Nexa Tech

A hybrid Apple AirDrop clone with an **iOS Liquid Glass UI** that runs both as a **native desktop app (Electron + Node.js)** AND as a **zero-install Google Chrome web app / PWA**.

## Features

- **Liquid Glass Visual Identity**: Translucent frosted glass panels (`backdrop-filter: blur(24px)`), crisp 1px specular borders, soft ambient animated gradient mesh background, spring micro-animations, and the custom NexaDrop icon (`public/icon.svg`, `icon-192.png`, `icon-512.png`).
- **Persistent User Profile (Zero Login Required)**: Tap your badge at the bottom center of the radar to upload & crop a Profile Photo (auto-compressed to 256×256 WebP/JPEG), set your Display Name, and add your Phone Number. Persisted automatically in `IndexedDB` + `localStorage` (and Electron `userData`).
- **One-Tap Profile Sync (QR / 6-Digit PIN)**: Mirror your Name, Phone Number, and Photo to any guest browser in seconds via QR code or 6-digit PIN.
- **Strict Accept / Decline Consent Gate**: Sending files transmits *only* lightweight metadata (`senderName`, `senderPhone`, `senderPhoto`, file names/sizes, total size, and image thumbnail preview). Zero bytes transfer until the receiver clicks **Accept**. Includes a Settings toggle for **Always ask before receiving** (ON by default) vs **Auto-accept from my synced devices**.
- **Dual-Mode High-Speed Transfer Engine**:
  - **Desktop App (Electron + Node.js)**: Raw TCP disk-to-disk streaming (`fs.createReadStream` / `fs.createWriteStream` on port `55443`) for 1 KB to 100+ GB files with zero RAM lag, plus Windows Firewall rule helper, Windows Mobile Hotspot / Wi-Fi Direct control, and graceful BLE radar module.
  - **Zero-Install Chrome Web / PWA**: HTTP/WebSocket signaling + WebRTC DataChannels (64 KB chunked streaming) with service worker offline shell caching and one-click PWA install.
- **Authentic AirDrop Radar UX**: Animated concentric sonar rings at the bottom center, floating circular Profile Photo avatars with Name & Phone labels, drag-and-drop onto any avatar, and live circular SVG progress rings with percentage and MB/s speed.

## Quick Start

### 1. Install Dependencies
```bash
npm install
```

### 2. Generate Icons (already included in `public/`)
```bash
npm run icons
```

### 3. Run the Web / PWA Server
```bash
npm run build
npm run server
```
Open `http://localhost:3000` (or the LAN URL printed in the terminal from any phone/PC in Google Chrome).

### 4. Run the Native Desktop App (Electron)
```bash
npm run build
npm run electron
```

### 5. Build Windows Installer
```bash
npm run electron:build
```

## Architecture

```
NexaDrop/
├── public/
│   ├── icon.svg             # Master app icon
│   ├── icon-192.png         # PWA icon (192x192)
│   ├── icon-512.png         # PWA / Electron icon (512x512)
│   ├── manifest.json        # PWA manifest
│   └── sw.js                # Service Worker
├── server/
│   └── index.js             # Express + WebSocket signaling, static host, QR/PIN sync API
├── electron/
│   ├── main.cjs             # Electron main process + embedded server + userData profile
│   ├── preload.cjs          # Secure contextBridge API
│   ├── tcp-transfer.cjs     # Raw TCP port 55443 disk-to-disk streaming engine
│   ├── windows-helpers.cjs  # Firewall rule & Wi-Fi Direct / Mobile Hotspot helpers
│   └── ble-radar.cjs        # Optional BLE proximity radar module
├── scripts/
│   └── generate-icons.mjs   # Generates 192x192 & 512x512 PNGs from icon.svg
└── src/
    ├── App.tsx              # AirDrop radar, WebSocket client, consent gate orchestrator
    ├── lib/
    │   ├── storage.ts       # IndexedDB + localStorage + Electron userData persistence
    │   ├── image.ts         # 256x256 WebP/JPEG profile photo cropper & compressor
    │   ├── webrtc.ts        # 64KB chunked WebRTC DataChannel transfer engine
    │   └── format.ts        # Sizes, speeds, thumbnails, subtle Web Audio chimes
    ├── components/          # Liquid Glass UI modals & drawers
    └── styles/glass.css     # iOS Liquid Glass theme & sonar radar animations
```

---
Built with ❤️ by **Nexa Tech**
