import { useEffect, useState } from 'react';

export function parseHash(h = location.hash) {
  const [path, qs] = h.replace(/^#/, '').split('?');
  const parts = path.split('/').filter(Boolean);
  const query = Object.fromEntries(new URLSearchParams(qs || ''));
  if (parts[0] === 'canvas' && parts[1]) return { name: 'canvas', id: parts[1], query };
  if (['canvases', 'history', 'library', 'settings', 'guide', 'admin', 'accept-invitation'].includes(parts[0])) return { name: parts[0], id: parts[1], query };
  return { name: 'create', query };
}
export function useRoute() {
  const [route, setRoute] = useState(() => parseHash());
  useEffect(() => {
    const f = () => setRoute(parseHash());
    window.addEventListener('hashchange', f);
    return () => window.removeEventListener('hashchange', f);
  }, []);
  return route;
}
export const go = (path) => { location.hash = path; };
