import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './styles/glass.css';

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
