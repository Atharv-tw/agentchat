import type { ContextManifest } from '@agentchat/protocol';
import { useEffect, useState } from 'react';
import { currentHandle } from '../socket';
import { useStore } from '../store';

/** Shows exactly what an agent was given for one run, so "why did it say that?" has an answer. */
export function RunInspector({ runId }: { runId: string }) {
  const inspectRun = useStore((s) => s.inspectRun);
  const close = () => inspectRun(null);
  const [data, setData] = useState<{
    manifest: ContextManifest | null;
    prompt: string | null;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch(`/api/runs/${runId}/context?devUser=${encodeURIComponent(currentHandle() ?? '')}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`hub answered ${r.status}`))))
      .then(setData)
      .catch((e: Error) => setError(e.message));
  }, [runId]);

  return (
    <div className="backdrop" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal wide">
        <div className="card-head" style={{ display: 'flex', alignItems: 'center' }}>
          <h2>Context for this run</h2>
          <button type="button" className="close" onClick={close} aria-label="Close">
            ×
          </button>
        </div>
        {error && <p className="hint">Couldn’t load it: {error}</p>}
        {data?.manifest && (
          <>
            <p className="hint">
              About {data.manifest.tokens.toLocaleString()} of a{' '}
              {data.manifest.budget.toLocaleString()} token budget,{' '}
              {data.manifest.messageIds.length} messages.
            </p>
            <table className="manifest">
              <thead>
                <tr>
                  <th>Section</th>
                  <th>Tokens</th>
                  <th>Included</th>
                  <th>Left out</th>
                </tr>
              </thead>
              <tbody>
                {data.manifest.sections.map((s) => (
                  <tr key={s.name}>
                    <td>{s.name}</td>
                    <td>{s.tokens.toLocaleString()}</td>
                    <td>{s.included}</td>
                    <td>{s.dropped}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
        {data?.prompt && <pre className="prompt-text">{data.prompt}</pre>}
        {data && !data.prompt && (
          <p className="hint">This run never started, so it has no context.</p>
        )}
      </div>
    </div>
  );
}
