import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { logClientError } from './services/clientLogger';

window.addEventListener('error', (event) => {
  logClientError('window_error', event.error ?? event.message, {
    filename: event.filename,
    lineno: event.lineno,
    colno: event.colno,
  });
});

window.addEventListener('unhandledrejection', (event) => {
  logClientError('unhandled_rejection', event.reason);
});

window.addEventListener('vite:preloadError', (event) => {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    event.preventDefault();
    window.location.reload();
  }
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
