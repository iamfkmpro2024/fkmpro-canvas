import { useEffect, useState } from 'react';
import { ReactFlowProvider } from '@xyflow/react';
import { AlertTriangle } from 'lucide-react';
import { API } from '../api.js';
import { go } from '../router.js';
import { Spinner, Empty } from '../ui.jsx';
import Editor from './Editor.jsx';

export default function CanvasPage({ id, query }) {
  const [doc, setDoc] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { API.getCanvas(id).then(setDoc).catch((e) => setError(e.message)); }, [id]);
  useEffect(() => {
    if (doc) document.title = `${doc.name} · Videowise`;
    return () => { document.title = 'Videowise · Canevas infini'; };
  }, [doc]);
  if (error) {
    return (
      <div className="center full-h">
        <Empty icon={AlertTriangle} title="Canevas introuvable">
          {error}<br />
          <button type="button" className="btn ghost" onClick={() => go('/canvases')}>Retour à mes canevas</button>
        </Empty>
      </div>
    );
  }
  if (!doc) return <div className="center full-h"><Spinner size={26} /></div>;
  return <ReactFlowProvider><Editor doc={doc} query={query} /></ReactFlowProvider>;
}
