import React, { useCallback, useEffect, useState } from 'react';
import { Activity, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { ToastMessage } from '../types';
import { api } from '../lib/api';

interface Telemetry {
  timestamp: string;
  auditChain: { ok: boolean; entries: number; head: string | null };
}

interface SynchronizerTelemetryProps {
  addToast?: (toast: Omit<ToastMessage, 'id' | 'timestamp'>) => void;
}

const POLL_MS = 10_000;
const KEEP = 30;

/** Measured service health: round trips timed in this browser, and the tenant's verified audit chain. */
export const SynchronizerTelemetry: React.FC<SynchronizerTelemetryProps> = () => {
  const [samples, setSamples] = useState<{ at: string; ms: number }[]>([]);
  const [data, setData] = useState<Telemetry | null>(null);
  const [failed, setFailed] = useState(false);

  const check = useCallback(async () => {
    const started = performance.now();
    try {
      const next = await api.get<Telemetry>('/api/sync/telemetry');
      const ms = Math.round(performance.now() - started);
      setData(next);
      setFailed(false);
      setSamples((prev) => [...prev, { at: new Date().toLocaleTimeString(), ms }].slice(-KEEP));
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void check();
    const timer = setInterval(() => void check(), POLL_MS);
    return () => clearInterval(timer);
  }, [check]);

  const last = samples[samples.length - 1]?.ms;
  const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const peak = Math.max(...sorted, 1);
  const chain = data?.auditChain;
  const chainColor = chain?.ok === false ? 'var(--status-critical-ink)' : 'var(--status-good-ink)';

  return (
    <div className="flex-1 p-4 md:p-6 space-y-6 overflow-y-auto text-zinc-100 bg-zinc-950">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-lg font-bold flex items-center gap-2">
            <Activity className="w-5 h-5 text-cyan-400" aria-hidden="true" /> Service health
          </h2>
          <p className="text-sm text-zinc-400 mt-1">Measured from this browser every ten seconds while this page is open.</p>
        </div>
        <button
          type="button"
          onClick={() => void check()}
          className="flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-sm font-semibold cursor-pointer"
        >
          <RefreshCw className="w-4 h-4" aria-hidden="true" /> Check now
        </button>
      </div>

      {failed && (
        <p role="alert" className="p-3 rounded-xl border border-red-500/40 bg-red-950/40 text-red-200 text-sm">
          The last check did not get an answer from the server.
        </p>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        {[
          ['Last round trip', last === undefined ? 'Checking' : `${last} ms`],
          ['Median this session', median === undefined ? 'Checking' : `${median} ms`],
          ['Audit entries', chain ? chain.entries.toLocaleString() : 'Checking'],
        ].map(([label, value]) => (
          <div key={label} className="bg-zinc-900 p-5 rounded-xl border border-zinc-800">
            <div className="text-xs text-zinc-400">{label}</div>
            <div className="text-2xl font-bold mt-1 tabular-nums">{value}</div>
          </div>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <section className="bg-zinc-900 border border-zinc-800 rounded-xl p-5">
          <h3 className="text-sm font-bold mb-4">Round trips</h3>
          <div className="flex items-end gap-1 h-32" role="img" aria-label={`Last ${samples.length} round trips, slowest ${peak} milliseconds`}>
            {samples.map((s, i) => (
              <div
                key={`${s.at}-${i}`}
                title={`${s.at}: ${s.ms} ms`}
                className="flex-1 max-w-6 rounded-t bg-cyan-500"
                style={{ height: `${Math.max(4, (s.ms / peak) * 100)}%` }}
              />
            ))}
          </div>
        </section>

        <section className="bg-zinc-900 border border-zinc-800 rounded-xl p-5">
          <h3 className="text-sm font-bold mb-4">Audit chain</h3>
          {chain ? (
            <>
              <p className="flex items-center gap-2 font-semibold text-sm" style={{ color: chainColor }}>
                {chain.ok ? <ShieldCheck className="w-4 h-4" aria-hidden="true" /> : <ShieldAlert className="w-4 h-4" aria-hidden="true" />}
                {chain.ok ? 'Verified: every entry matches its hash' : 'Verification failed: an entry does not match its hash'}
              </p>
              <p className="text-xs text-zinc-400 mt-3 break-all font-mono">{chain.head ?? 'No entries yet'}</p>
            </>
          ) : (
            <p className="text-sm text-zinc-400">Checking</p>
          )}
        </section>
      </div>
    </div>
  );
};
