import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/glass.css';

// Universal zoom lock across iPhone, Android, and Desktop
if (typeof document !== 'undefined') {
  // Block multi-finger pinch zoom on Android & iOS
  document.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false }
  );

  document.addEventListener(
    'touchmove',
    (e) => {
      if (e.touches.length > 1) e.preventDefault();
    },
    { passive: false }
  );

  // Block iOS Safari gesture zoom
  (['gesturestart', 'gesturechange', 'gestureend'] as const).forEach((evt) => {
    document.addEventListener(evt, (e) => e.preventDefault(), { passive: false });
  });

  // Block rapid double-tap zoom on all mobile browsers
  let lastTap = 0;
  document.addEventListener(
    'touchend',
    (e) => {
      const now = Date.now();
      if (now - lastTap <= 300) e.preventDefault();
      lastTap = now;
    },
    { passive: false }
  );

  // Block trackpad pinch / Ctrl + scroll zoom
  document.addEventListener(
    'wheel',
    (e) => {
      if (e.ctrlKey) e.preventDefault();
    },
    { passive: false }
  );
}

// Register PWA Service Worker for offline shell & one-click Chrome install
if ('serviceWorker' in navigator && window.location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
