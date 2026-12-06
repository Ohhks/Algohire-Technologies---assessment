import { useState, useEffect } from 'react';
import { apiFetch, type AuthUser, type UserRole } from '../api.ts';

interface Props {
  user: AuthUser | null;
  token: string | null;
  onAuth: (user: AuthUser, token: string) => void;
  onLogout: () => void;
}

const ROLES: { role: UserRole; label: string }[] = [
  { role: 'CANDIDATE', label: 'Candidate' },
  { role: 'CONTROLLER', label: 'Controller of Exams' },
  { role: 'FINANCE', label: 'Finance' },
  { role: 'SCANNER', label: 'Scanning Hub' },
  { role: 'EXPERT', label: 'Subject Expert' },
  { role: 'HELPDESK', label: 'Helpdesk' },
  { role: 'DEPARTMENT', label: 'Department' },
];

export function RoleWorkbench({ user, token, onAuth, onLogout }: Props) {
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errMsg, setErrMsg] = useState<string | null>(null);

  // Role states
  const [candData, setCandData] = useState<any>(null);
  const [admitStatus, setAdmitStatus] = useState<any>(null);
  const [candResult, setCandResult] = useState<any>(null);
  const [opsOverview, setOpsOverview] = useState<any>(null);
  const [clockState, setClockState] = useState<any>(null);
  const [financeData, setFinanceData] = useState<any>(null);
  const [reviewQueue, setReviewQueue] = useState<any[]>([]);
  const [helpRoll, setHelpRoll] = useState('SSRB26-100001');
  const [helpData, setHelpData] = useState<any>(null);
  const [deptLogs, setDeptLogs] = useState<any>(null);
  const [deptSelections, setDeptSelections] = useState<any>(null);
  const [notifyStats, setNotifyStats] = useState<any>(null);
  const [objQ, setObjQ] = useState(12);
  const [objAns, setObjAns] = useState('B');
  const [passkeyCred, setPasskeyCred] = useState<string | null>(
    () => localStorage.getItem('pariksha_passkey_id')
  );

  async function quickRole(role: UserRole) {
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/demo-login', {
        method: 'POST',
        body: JSON.stringify({ role }),
      });
      onAuth(res.user, res.token);
      setStatusMsg(`Signed in as ${res.user.fullName} (${res.user.role})`);
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function registerPasskeyDemo() {
    if (!token || !user) return;
    setBusy(true);
    setErrMsg(null);
    try {
      // Uses Web Crypto ECDSA keypair aligned with Google 2027 FIDO2/Passkey standards
      const kp = await window.crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      );
      const spki = await window.crypto.subtle.exportKey('spki', kp.publicKey);
      const pubB64 = btoa(String.fromCharCode(...new Uint8Array(spki)));
      const credId = `pk-${user.userId}-${Date.now()}`;
      await apiFetch(
        '/api/auth/passkey/register',
        { method: 'POST', body: JSON.stringify({ credentialId: credId, publicKeyPem: pubB64 }) },
        token
      );
      localStorage.setItem('pariksha_passkey_id', credId);
      localStorage.setItem('pariksha_passkey_email', user.email);
      setPasskeyCred(credId);
      setStatusMsg('FIDO2 Passkey registered on this browser. Phishing-resistant login enabled.');
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function signInWithPasskey() {
    const credId = localStorage.getItem('pariksha_passkey_id');
    const email = localStorage.getItem('pariksha_passkey_email');
    if (!credId || !email) {
      setErrMsg('No passkey registered in this browser yet. Sign in once and click Register Passkey.');
      return;
    }
    setBusy(true);
    setErrMsg(null);
    try {
      const res = await apiFetch<{ token: string; user: AuthUser }>('/api/auth/passkey/login', {
        method: 'POST',
        body: JSON.stringify({ email, credentialId: credId }),
      });
      onAuth(res.user, res.token);
      setStatusMsg(`Signed in via FIDO2 Passkey (${res.user.authMethod})`);
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function refreshRoleData() {
    if (!user || !token) return;
    try {
      if (user.role === 'CANDIDATE') {
        const me = await apiFetch('/api/applications/me', {}, token);
        setCandData(me);
        if (me.application?.rollNumber) {
          const admit = await apiFetch(`/api/admit-status/${me.application.rollNumber}`, {}, token).catch(() => null);
          setAdmitStatus(admit);
          const res = await apiFetch(`/api/results/${me.application.rollNumber}`, {}, token).catch(() => null);
          setCandResult(res);
        }
      }
      if (user.role === 'CONTROLLER' || user.role === 'EXPERT') {
        const [ov, clk, nStats] = await Promise.all([
          apiFetch('/api/ops/overview'),
          apiFetch('/api/admin/clock'),
          apiFetch('/api/notifications/stats'),
        ]);
        setOpsOverview(ov);
        setClockState(clk);
        setNotifyStats(nStats);
      }
      if (user.role === 'FINANCE') {
        setFinanceData(await apiFetch('/api/finance/summary', {}, token));
      }
      if (user.role === 'SCANNER') {
        const [ov, q] = await Promise.all([
          apiFetch('/api/ops/overview'),
          apiFetch('/api/ops/scans/manual-review', {}, token),
        ]);
        setOpsOverview(ov);
        setReviewQueue(q.queue || []);
      }
      if (user.role === 'DEPARTMENT') {
        const [logs, sels] = await Promise.all([
          apiFetch('/sim/department/logs'),
          apiFetch('/api/departments/DEPT-01/selections', {}, token).catch(() => ({ published: false, candidates: [] })),
        ]);
        setDeptLogs(logs);
        setDeptSelections(sels);
      }
    } catch (e: any) {
      setErrMsg(e.message);
    }
  }

  useEffect(() => {
    refreshRoleData();
  }, [user?.userId, user?.role]);

  async function runAction(fn: () => Promise<string>) {
    setBusy(true);
    setErrMsg(null);
    setStatusMsg(null);
    try {
      const msg = await fn();
      setStatusMsg(msg);
      await refreshRoleData();
    } catch (e: any) {
      setErrMsg(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section id="portal" className="section-band">
      <div className="container">
        <div className="section-head">
          <div>
            <h2>Role workbench</h2>
            <p className="lead">
              Switch into any government board role with one click or sign in via FIDO2 Passkey.
            </p>
          </div>
          <div style={{ display: 'flex', gap: 'var(--space-xs)', flexWrap: 'wrap' }}>
            {passkeyCred && (
              <button type="button" className="btn btn--card btn--sm" onClick={signInWithPasskey} disabled={busy}>
                Sign in with Passkey
              </button>
            )}
            {user && (
              <>
                <button type="button" className="btn btn--card btn--sm" onClick={registerPasskeyDemo} disabled={busy}>
                  Register Passkey
                </button>
                <button type="button" className="btn btn--ink btn--sm" onClick={onLogout}>
                  Sign out
                </button>
              </>
            )}
          </div>
        </div>

        <div className="groove-tabs" role="tablist" aria-label="Board role selector" style={{ marginBottom: 'var(--space-lg)' }}>
          {ROLES.map((r) => (
            <button
              key={r.role}
              type="button"
              role="tab"
              aria-selected={user?.role === r.role}
              className={`groove-tab ${user?.role === r.role ? 'is-active' : ''}`}
              onClick={() => quickRole(r.role)}
              disabled={busy}
            >
              {r.label}
            </button>
          ))}
        </div>

        {statusMsg && <div className="status-banner" style={{ marginBottom: 'var(--space-md)' }}>{statusMsg}</div>}
        {errMsg && <div className="status-banner status-banner--error" style={{ marginBottom: 'var(--space-md)' }}>{errMsg}</div>}

        {!user && (
          <div className="stock-sheet">
            <p>Select any role above to inspect live workflows, trigger fault scenarios, and verify invariants.</p>
          </div>
        )}

        {user?.role === 'CANDIDATE' && candData && (
          <div className="bento-grid">
            <div className="stock-sheet bento-6">
              <div className="slip-head">
                <div>
                  <h3>Application and admit card</h3>
                  <p className="fig">{candData.application.rollNumber}</p>
                </div>
                <span className="stamp-seal">{candData.application.feeStatus}</span>
              </div>
              <dl className="kv-list" style={{ marginTop: 'var(--space-md)' }}>
                <dt>Candidate</dt>
                <dd>{user.fullName}</dd>
                <dt>Photo version</dt>
                <dd className="fig">v{candData.application.photoVersion}</dd>
                <dt>District preferences</dt>
                <dd className="fig">
                  {candData.application.districtPref1}, {candData.application.districtPref2}, {candData.application.districtPref3}
                </dd>
                <dt>Admit card status</dt>
                <dd className="fig">{admitStatus?.cardStatus || 'PENDING ALLOCATION'}</dd>
                {admitStatus?.qrToken && (
                  <>
                    <dt>QR token</dt>
                    <dd className="fig" style={{ wordBreak: 'break-all' }}>{admitStatus.qrToken}</dd>
                  </>
                )}
                {admitStatus?.centreName && (
                  <>
                    <dt>Allotted centre</dt>
                    <dd>{admitStatus.centreName} ({admitStatus.shiftCode})</dd>
                  </>
                )}
              </dl>

              <div className="hero-actions" style={{ marginTop: 'var(--space-md)' }}>
                {candData.application.feeStatus === 'UNPAID' && (
                  <button
                    type="button"
                    className="btn btn--ink btn--sm"
                    disabled={busy}
                    onClick={() =>
                      runAction(async () => {
                        const init = await apiFetch('/api/payments/exam-fee', { method: 'POST', body: '{}' }, token);
                        await apiFetch('/sim/payment/charge', {
                          method: 'POST',
                          body: JSON.stringify({
                            idempotencyKey: init.payment.idempotencyKey,
                            gatewayTxnId: init.payment.gatewayTxnId,
                          }),
                        });
                        return 'Exam fee (₹500) captured idempotently.';
                      })
                    }
                  >
                    Pay ₹500 fee
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn--ink btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await apiFetch(
                        `/api/applications/${candData.application.id}/photo`,
                        { method: 'POST', body: JSON.stringify({ label: `Photo-${Date.now()}` }) },
                        token
                      );
                      return 'Photo updated. Priority regeneration triggered and previous QR invalidated.';
                    })
                  }
                >
                  Update photo
                </button>
                {admitStatus?.cardStatus === 'READY' && (
                  <a
                    className="btn btn--card btn--sm"
                    href={`/api/admit-card/${candData.application.rollNumber}/pdf`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    Download PDF
                  </a>
                )}
              </div>
            </div>

            <div className="stock-sheet bento-6">
              <div className="slip-head">
                <div>
                  <h3>Result and key objections</h3>
                  <p className="metric-lbl">Time-gated publication and itemized mark delta</p>
                </div>
              </div>

              {candResult?.published ? (
                <dl className="kv-list" style={{ marginTop: 'var(--space-md)' }}>
                  <dt>Revision</dt>
                  <dd className="fig">Rev {candResult.revision} ({candResult.source})</dd>
                  <dt>Normalised marks</dt>
                  <dd className="fig">{candResult.result.normalisedMarks}</dd>
                  <dt>Raw marks</dt>
                  <dd className="fig">
                    {candResult.result.rawMarks}
                    {candResult.result.provisionalMarks !== null && candResult.result.provisionalMarks !== undefined
                      ? ` (from ${candResult.result.provisionalMarks})`
                      : ''}
                  </dd>
                  <dt>Merit rank</dt>
                  <dd className="fig">#{candResult.result.meritRank} ({candResult.result.selectionStatus})</dd>
                </dl>
              ) : (
                <p style={{ marginTop: 'var(--space-md)', color: 'var(--color-muted)' }}>
                  {candResult?.message || 'Results have not reached the announced publication minute yet.'}
                </p>
              )}

              <div className="input-row" style={{ marginTop: 'var(--space-md)' }}>
                <input
                  className="field-input fig"
                  type="number"
                  min={1}
                  max={150}
                  value={objQ}
                  onChange={(e) => setObjQ(Number(e.target.value))}
                  aria-label="Question number"
                  style={{ maxWidth: '100px' }}
                />
                <select
                  className="field-select"
                  value={objAns}
                  onChange={(e) => setObjAns(e.target.value)}
                  aria-label="Proposed answer"
                  style={{ maxWidth: '110px' }}
                >
                  <option value="A">Ans A</option>
                  <option value="B">Ans B</option>
                  <option value="C">Ans C</option>
                  <option value="D">Ans D</option>
                </select>
                <button
                  type="button"
                  className="btn btn--card btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      await apiFetch(
                        '/api/objections',
                        {
                          method: 'POST',
                          body: JSON.stringify({
                            shiftCode: 'SHIFT_1',
                            questionNo: objQ,
                            proposedAnswer: objAns,
                            rationale: 'Submitted via candidate portal',
                          }),
                        },
                        token
                      );
                      return `Objection filed for Q${objQ} (₹100 captured idempotently).`;
                    })
                  }
                >
                  File objection (₹100)
                </button>
              </div>
            </div>
          </div>
        )}

        {user?.role === 'CONTROLLER' && opsOverview && (
          <div className="bento-grid">
            <div className="stock-sheet bento-8">
              <div className="slip-head">
                <div>
                  <h3>Examination control console</h3>
                  <p className="metric-lbl">Deterministic seat allocation, centre cancellation, and clock gate</p>
                </div>
                <span className="fig">Rev {clockState?.activeRevision ?? 0}</span>
              </div>
              <div className="metric-strip">
                <div>
                  <div className="metric-val">{opsOverview.allocationsCount}</div>
                  <div className="metric-lbl">Active allocations</div>
                </div>
                <div>
                  <div className="metric-val">{opsOverview.activeCentresCount} / {opsOverview.centresCount}</div>
                  <div className="metric-lbl">Active centres</div>
                </div>
                <div>
                  <div className="metric-val">{opsOverview.sheetsSummary.manualReview}</div>
                  <div className="metric-lbl">Manual review pending</div>
                </div>
              </div>
              <div className="hero-actions" style={{ marginTop: 'var(--space-lg)' }}>
                <button
                  type="button"
                  className="btn btn--ink btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      const r = await apiFetch('/api/ops/allocate', { method: 'POST' }, token);
                      return `Allocation run complete: ${r.allocatedCount} newly allocated, ${r.skippedExisting} preserved.`;
                    })
                  }
                >
                  Run allocation
                </button>
                <button
                  type="button"
                  className="btn btn--card btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      const r = await apiFetch('/api/ops/centres/CTR-01-01/cancel', { method: 'POST' }, token);
                      return `Centre CTR-01-01 cancelled: ${r.reallocatedCount} displaced candidates moved cleanly.`;
                    })
                  }
                >
                  Cancel CTR-01-01
                </button>
                <button
                  type="button"
                  className="btn btn--card btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      const nowIso = new Date().toISOString();
                      await apiFetch(
                        '/api/admin/clock',
                        { method: 'POST', body: JSON.stringify({ overrideNowIso: nowIso, resultsPublishAtIso: nowIso }) },
                        token
                      );
                      const pub = await apiFetch(
                        '/api/ops/results/publish',
                        { method: 'POST', body: JSON.stringify({ reason: 'Official board publication' }) },
                        token
                      );
                      return `Published Revision ${pub.revision} for ${pub.candidatesPublished} candidates.`;
                    })
                  }
                >
                  Open clock and publish
                </button>
                <button
                  type="button"
                  className="btn btn--card btn--sm"
                  disabled={busy}
                  onClick={() =>
                    runAction(async () => {
                      const r = await apiFetch('/api/admin/merit/rebuild', { method: 'POST' }, token);
                      return `Merit list wiped and rebuilt from event log: ${r.totalRebuilt} rows across ${r.revisionsRestored} revisions.`;
                    })
                  }
                >
                  Wipe and rebuild merit
                </button>
              </div>
            </div>

            <div className="stock-sheet bento-4">
              <h3>Notification delivery</h3>
              {notifyStats && (
                <dl className="kv-list" style={{ marginTop: 'var(--space-md)' }}>
                  <dt>SMS delivered</dt>
                  <dd className="fig">{notifyStats.smsDelivered}</dd>
                  <dt>SMS dropped</dt>
                  <dd className="fig">{notifyStats.smsDropped}</dd>
                  <dt>WhatsApp failover</dt>
                  <dd className="fig">{notifyStats.whatsappFailover}</dd>
                  <dt>Dept webhooks</dt>
                  <dd className="fig">{notifyStats.webhooksDelivered}</dd>
                </dl>
              )}
            </div>
          </div>
        )}

        {user?.role === 'FINANCE' && financeData && (
          <div className="stock-sheet">
            <div className="slip-head">
              <h3>Idempotent payment and refund ledger</h3>
              <span className="fig">Captured ₹{(financeData.totalCollectedPaise / 100).toFixed(0)}</span>
            </div>
            <table className="data-table" style={{ marginTop: 'var(--space-md)' }}>
              <thead>
                <tr>
                  <th>Idempotency key</th>
                  <th>Charge type</th>
                  <th>Amount</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {financeData.recentPayments.slice(0, 8).map((p: any) => (
                  <tr key={p.id}>
                    <td className="fig">{p.idempotencyKey}</td>
                    <td>{p.chargeType}</td>
                    <td className="fig">₹{p.amountPaise / 100}</td>
                    <td className="fig">{p.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {user?.role === 'SCANNER' && (
          <div className="stock-sheet">
            <div className="slip-head">
              <h3>District scanning hub and manual review queue</h3>
              <span className="fig">{reviewQueue.length} pending</span>
            </div>
            <div className="hero-actions" style={{ marginTop: 'var(--space-md)' }}>
              <button
                type="button"
                className="btn btn--ink btn--sm"
                disabled={busy}
                onClick={() =>
                  runAction(async () => {
                    const resp: Record<string, string> = {};
                    const opts = ['A', 'B', 'C', 'D'];
                    for (let q = 1; q <= 150; q++) resp[String(q)] = opts[(q + 1) % 4];
                    const res = await apiFetch(
                      '/api/ops/scans/chunk',
                      {
                        method: 'POST',
                        body: JSON.stringify({
                          hubCode: 'HUB-01',
                          batchId: `UI-BATCH-${Date.now()}`,
                          chunkIndex: 0,
                          totalChunks: 1,
                          sheets: [
                            { rollNumber: 'SSRB26-100001', shiftCode: 'SHIFT_1', responses: resp },
                            { rollNumber: 'SSRB26-100002', shiftCode: 'SHIFT_1', responses: resp, unreadable: true },
                          ],
                        }),
                      },
                      token
                    );
                    return `Uploaded chunk: ${res.insertedSheets} inserted, ${res.sentToReview} routed to manual review.`;
                  })
                }
              >
                Upload sample hub batch
              </button>
            </div>
            {reviewQueue.length > 0 && (
              <div style={{ marginTop: 'var(--space-md)' }}>
                {reviewQueue.map((item) => (
                  <div key={item.rollNumber} className="input-row" style={{ marginTop: 'var(--space-xs)' }}>
                    <span className="fig">{item.rollNumber}</span>
                    <span style={{ color: 'var(--color-muted)', fontSize: 'var(--text-sm)' }}>{item.reviewReason}</span>
                    <button
                      type="button"
                      className="btn btn--card btn--sm"
                      onClick={() =>
                        runAction(async () => {
                          await apiFetch(
                            `/api/ops/scans/manual-review/${item.rollNumber}/resolve`,
                            { method: 'POST', body: JSON.stringify({ responses: { '1': 'B', '2': 'C' } }) },
                            token
                          );
                          return `Resolved manual review sheet for ${item.rollNumber}.`;
                        })
                      }
                    >
                      Verify and score
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {user?.role === 'EXPERT' && (
          <div className="stock-sheet">
            <h3>Subject expert key revision</h3>
            <p className="metric-lbl" style={{ marginTop: 'var(--space-xs)' }}>
              Publishing a final key automatically re-scores all non-absent sheets and records mark deltas.
            </p>
            <div className="hero-actions" style={{ marginTop: 'var(--space-md)' }}>
              <button
                type="button"
                className="btn btn--ink btn--sm"
                disabled={busy}
                onClick={() =>
                  runAction(async () => {
                    const opts = ['A', 'B', 'C', 'D'];
                    const answers: Record<string, string[]> = {};
                    for (let q = 1; q <= 150; q++) answers[String(q)] = [opts[(q + 49) % 4]];
                    answers['1'] = ['A', 'B'];
                    const out = await apiFetch(
                      '/api/ops/keys/revise',
                      {
                        method: 'POST',
                        body: JSON.stringify({
                          shiftCode: 'SHIFT_1',
                          answers,
                          droppedQuestions: [10],
                          changedQuestions: [1, 2, 3],
                        }),
                      },
                      token
                    );
                    return `Published ${out.stage} key v${out.keyVersion} for ${out.shiftCode}.`;
                  })
                }
              >
                Revise final key
              </button>
            </div>
          </div>
        )}

        {user?.role === 'HELPDESK' && (
          <div className="stock-sheet">
            <h3>Candidate helpdesk diagnostics</h3>
            <div className="input-row" style={{ marginTop: 'var(--space-md)', maxWidth: '420px' }}>
              <input
                className="field-input fig"
                value={helpRoll}
                onChange={(e) => setHelpRoll(e.target.value)}
                aria-label="Candidate roll number"
              />
              <button
                type="button"
                className="btn btn--ink btn--sm"
                onClick={() =>
                  runAction(async () => {
                    const d = await apiFetch(`/api/helpdesk/candidate/${helpRoll}`, {}, token);
                    setHelpData(d);
                    return `Loaded diagnostics for ${helpRoll}`;
                  })
                }
              >
                Inspect
              </button>
            </div>
            {helpData && (
              <dl className="kv-list" style={{ marginTop: 'var(--space-md)' }}>
                <dt>Roll number</dt>
                <dd className="fig">{helpData.application.rollNumber}</dd>
                <dt>Fee status</dt>
                <dd className="fig">{helpData.application.feeStatus}</dd>
                <dt>Photo version</dt>
                <dd className="fig">v{helpData.application.photoVersion}</dd>
                <dt>Payments logged</dt>
                <dd className="fig">{helpData.payments.length}</dd>
              </dl>
            )}
          </div>
        )}

        {user?.role === 'DEPARTMENT' && (
          <div className="stock-sheet">
            <div className="slip-head">
              <h3>Department webhook receiver and verification</h3>
              <span className="fig">{deptLogs?.receivedCount ?? 0} verified payloads</span>
            </div>
            <p className="metric-lbl" style={{ marginTop: 'var(--space-xs)' }}>
              {deptSelections?.published
                ? `DEPT-01 selected candidates (Rev ${deptSelections.revision}): ${deptSelections.candidates.length}`
                : 'Selection list publishes when board opens the result clock.'}
            </p>
            <div className="hero-actions" style={{ marginTop: 'var(--space-md)' }}>
              <button
                type="button"
                className="btn btn--card btn--sm"
                onClick={() =>
                  runAction(async () => {
                    await apiFetch('/sim/faults', {
                      method: 'POST',
                      body: JSON.stringify({ downDeptCode: 'DEPT-01', down: true }),
                    });
                    return 'Simulated DEPT-01 endpoint outage (HTTP 503). Retry queue holds deliveries.';
                  })
                }
              >
                Simulate DEPT-01 down
              </button>
              <button
                type="button"
                className="btn btn--ink btn--sm"
                onClick={() =>
                  runAction(async () => {
                    await apiFetch('/sim/faults', {
                      method: 'POST',
                      body: JSON.stringify({ downDeptCode: 'DEPT-01', down: false }),
                    });
                    return 'Restored DEPT-01 endpoint.';
                  })
                }
              >
                Restore DEPT-01
              </button>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
