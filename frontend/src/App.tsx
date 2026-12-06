import { useState, useEffect } from 'react';
import { ShieldCheck, Lock, QrCode, Layers } from 'lucide-react';
import { apiFetch, type AuthUser } from './api.ts';
import { BenchmarkChart, NormalisationChart } from './components/PortalCharts.tsx';
import { RoleWorkbench } from './components/RoleWorkbench.tsx';

export default function App() {
  const [user, setUser] = useState<AuthUser | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [qrInput, setQrInput] = useState('');
  const [qrVerifyRes, setQrVerifyRes] = useState<any>(null);
  const [overview, setOverview] = useState<any>(null);

  useEffect(() => {
    apiFetch('/api/ops/overview').then(setOverview).catch(() => {});
  }, []);

  async function verifyQr() {
    if (!qrInput.trim()) return;
    try {
      const res = await apiFetch(`/api/qr/verify/${encodeURIComponent(qrInput.trim())}`);
      setQrVerifyRes(res);
    } catch {
      setQrVerifyRes({ valid: false, status: 'ERROR', reason: 'Verification service unavailable' });
    }
  }

  return (
    <>
      <header className="slab-nav">
        <div className="container slab-nav__inner">
          <a href="#top" className="wordmark" aria-label="Saptagiri State Recruitment Board home">
            <ShieldCheck size={20} strokeWidth={1.8} />
            <span>Saptagiri State Recruitment Board</span>
          </a>
          <nav className="nav-links" aria-label="Primary navigation">
            <a href="#benchmarks">Benchmarks</a>
            <a href="#security">Security</a>
            <a href="#portal">Role portal</a>
          </nav>
        </div>
      </header>

      <main id="top">
        <section className="hero-desk">
          <div className="container hero-grid">
            <div className="hero-copy">
              <h1>One deterministic engine for nine lakh seats.</h1>
              <p className="lead">
                Isolates result lookups, verifies QR cards, and prevents double-charges at scale.
              </p>
              <div className="hero-actions">
                <a href="#portal" className="btn btn--ink">
                  Open role portal
                </a>
                <a href="#benchmarks" className="btn btn--card">
                  Inspect architecture
                </a>
              </div>
            </div>

            <div className="stock-sheet signature-slip" aria-label="Admit card cryptographic verification slip">
              <div className="slip-head">
                <div>
                  <div style={{ fontWeight: 600 }}>Admit card and QR verifier</div>
                  <div className="fig" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-muted)' }}>
                    Read-model check (zero PII exposed)
                  </div>
                </div>
                <span className={`stamp-seal ${qrVerifyRes && !qrVerifyRes.valid ? 'stamp-seal--invalid' : ''}`}>
                  {qrVerifyRes ? qrVerifyRes.status : 'READY'}
                </span>
              </div>

              <div className="input-row">
                <input
                  className="field-input fig"
                  placeholder="Paste QR token (e.g. SSRB26-100001:a1:p1...)"
                  value={qrInput}
                  onChange={(e) => setQrInput(e.target.value)}
                  aria-label="Admit card QR token"
                />
                <button type="button" className="btn btn--ink btn--sm" onClick={verifyQr}>
                  <QrCode size={16} />
                  <span>Check</span>
                </button>
              </div>

              {qrVerifyRes ? (
                <dl className="kv-list">
                  <dt>Roll number</dt>
                  <dd className="fig">{qrVerifyRes.rollNumber || 'Unknown'}</dd>
                  <dt>Verification</dt>
                  <dd>{qrVerifyRes.reason}</dd>
                </dl>
              ) : (
                <dl className="kv-list">
                  <dt>Active centres</dt>
                  <dd className="fig">{overview ? `${overview.activeCentresCount} / 450` : '30 districts'}</dd>
                  <dt>Total posts</dt>
                  <dd className="fig">3,200 across 40 depts</dd>
                </dl>
              )}
            </div>
          </div>
        </section>

        <section id="benchmarks" className="section-band">
          <div className="container">
            <div className="section-head">
              <div>
                <h2>Resilience and scoring telemetry</h2>
                <p className="lead">
                  Built from real government exam failure modes to hold twenty lakh first-hour lookups.
                </p>
              </div>
            </div>

            <div className="bento-grid">
              <div className="bento-8">
                <BenchmarkChart />
              </div>
              <div className="bento-4">
                <NormalisationChart />
              </div>
            </div>
          </div>
        </section>

        <section id="security" className="section-band--board">
          <div className="container">
            <div className="section-head">
              <div>
                <h2>Google 2027 security posture</h2>
                <p className="lead" style={{ color: 'var(--color-board-type)', opacity: 0.85 }}>
                  Phishing-resistant authentication and post-quantum-ready webhook verification built into every route.
                </p>
              </div>
            </div>

            <div className="bento-grid">
              <div className="stock-sheet bento-6">
                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)', marginBottom: 'var(--space-xs)' }}>
                  <Lock size={18} />
                  <h3>FIDO2 Passkeys and PII isolation</h3>
                </div>
                <p>
                  Eliminates credential phishing with browser WebAuthn ECDSA registration, HttpOnly SameSite cookies, strict CSP headers, and row-level candidate ownership checks.
                </p>
              </div>

              <div className="stock-sheet bento-6">
                <div style={{ display: 'flex', alignItems: 'center', gap: 'var(--space-xs)', marginBottom: 'var(--space-xs)' }}>
                  <Layers size={18} />
                  <h3>Crypto-agile 2027 verification</h3>
                </div>
                <p>
                  Dual HMAC-SHA256 and Ed25519 signatures on all 40 department webhooks, avoiding ECDSA P-256 CA distrust ahead of Chrome March 2027 deadlines.
                </p>
              </div>
            </div>
          </div>
        </section>

        <RoleWorkbench
          user={user}
          token={token}
          onAuth={(u, t) => {
            setUser(u);
            setToken(t);
          }}
          onLogout={() => {
            setUser(null);
            setToken(null);
          }}
        />
      </main>

      <footer className="colophon-footer">
        <div className="container colophon-grid">
          <div>
            <strong>Saptagiri State Recruitment Board</strong>
            <div>ParikshaHub Examination Platform with Coral Stationery Design System</div>
          </div>
          <div className="fig">
            9,00,000 applicants, 450 centres, 3 shifts, 40 departments
          </div>
        </div>
      </footer>
    </>
  );
}
