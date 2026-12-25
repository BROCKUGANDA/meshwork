import { createRoot, hydrateRoot } from 'react-dom/client';
import App from './App.tsx';
import type { CapabilityCategory, PublicMetrics } from './domain/types';
import './index.css';

interface SsrLandingData {
  metrics: PublicMetrics;
  categories: CapabilityCategory[];
}

/**
 * Mount entry. Marketing pages that the server pre-rendered (SSR shell) carry
 * server-rendered children inside #root plus their serialized props; hydrate
 * them so React reuses the DOM instead of re-rendering from scratch (no white
 * flash / full re-render). Every SPA-only path keeps the plain createRoot mount.
 */
const rootEl = document.getElementById('root');
const hasSsrContent = rootEl !== null && rootEl.childNodes.length > 0;
const ssrData =
  hasSsrContent && typeof window !== 'undefined'
    ? ((window as { __MESHWORK_SSR__?: SsrLandingData | null }).__MESHWORK_SSR__ ?? null)
    : null;

if (rootEl === null) {
  throw new Error('MESHWORK mount: #root is missing from the document.');
}

if (hasSsrContent && ssrData) {
  hydrateRoot(rootEl, <App ssrLanding={ssrData} />);
} else {
  createRoot(rootEl).render(<App />);
}
