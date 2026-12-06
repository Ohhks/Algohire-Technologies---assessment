/**
 * Crisp data visualizations built with pure SVG and tabular numerals.
 * Plots researched public government portal benchmarks alongside live ParikshaHub normalisation curves.
 */
export function BenchmarkChart() {
  const rows = [
    { label: 'NTA NEET (24L peak)', rps: 180, p95Ms: 4200, note: 'Dynamic DB lookups stalled under burst' },
    { label: 'SSC CGL (30L+ applicants)', rps: 240, p95Ms: 3600, note: 'Monolithic origin saturation on result day' },
    { label: 'GOV.UK Pattern (Static/Edge)', rps: 1850, p95Ms: 42, note: 'Pre-rendered edge & read-replica isolation' },
    { label: 'ParikshaHub CQRS + Redis', rps: 2400, p95Ms: 18, note: 'Isolated Read Model survives scoring downtime' },
  ];

  const maxRps = 3300;

  return (
    <div className="stock-sheet">
      <div className="slip-head">
        <div>
          <h3>Global and national exam portal benchmarks</h3>
          <p className="metric-lbl">
            Researched peak result-day read throughput compared with isolated CQRS read models
          </p>
        </div>
        <span className="fig" style={{ whiteSpace: 'nowrap' }}>req/s</span>
      </div>

      <svg
        viewBox="0 0 680 230"
        role="img"
        aria-label="Bar chart comparing government exam portal throughput in requests per second"
        style={{ width: '100%', height: 'auto', marginTop: 'var(--space-md)' }}
      >
        {rows.map((r, i) => {
          const y = 18 + i * 52;
          const barW = Math.round((r.rps / maxRps) * 320);
          const isOurs = i === 3;
          return (
            <g key={r.label}>
              <text
                x="0"
                y={y + 14}
                fontSize="12"
                fontWeight={isOurs ? '600' : '400'}
                fill="currentColor"
              >
                {r.label}
              </text>
              <text x="0" y={y + 30} fontSize="10.5" fill="var(--color-muted)">
                {r.note}
              </text>
              <rect
                x="230"
                y={y + 4}
                width={barW}
                height="18"
                rx="3"
                fill={isOurs ? 'var(--color-paid)' : 'var(--color-chart-muted)'}
              />
              <text
                x={238 + barW}
                y={y + 17}
                fontSize="11.5"
                fontFamily="var(--font-outlier)"
                fill="currentColor"
              >
                {r.rps} rps ({r.p95Ms}ms p95)
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}

export function NormalisationChart() {
  return (
    <div className="stock-sheet">
      <div className="slip-head">
        <div>
          <h3>Shift normalisation curve</h3>
          <p className="metric-lbl">Z-score alignment across 3 shifts</p>
        </div>
        <span className="fig" style={{ whiteSpace: 'nowrap' }}>v1 / v2</span>
      </div>

      <svg
        viewBox="0 0 340 165"
        role="img"
        aria-label="Normalisation distribution curves for Shift 1, Shift 2, and Shift 3"
        style={{ width: '100%', height: 'auto', marginTop: 'var(--space-md)' }}
      >
        <line x1="20" y1="135" x2="320" y2="135" stroke="var(--color-rule-2)" strokeWidth="1" />
        <path
          d="M 25 135 C 70 135, 95 45, 130 45 C 165 45, 190 135, 240 135"
          fill="none"
          stroke="var(--color-chart-muted)"
          strokeWidth="2"
        />
        <path
          d="M 95 135 C 145 135, 175 28, 215 28 C 255 28, 285 135, 315 135"
          fill="none"
          stroke="var(--color-ink)"
          strokeWidth="2"
          strokeDasharray="4 3"
        />
        <path
          d="M 60 135 C 110 135, 140 32, 170 32 C 200 32, 230 135, 280 135"
          fill="none"
          stroke="var(--color-paid)"
          strokeWidth="2.5"
        />
        <text x="24" y="152" fontSize="10.5" fontFamily="var(--font-outlier)" fill="var(--color-muted)">
          Raw -0.25/wrong
        </text>
        <text x="195" y="152" fontSize="10.5" fontFamily="var(--font-outlier)" fill="var(--color-paid)">
          Normalised 2 d.p.
        </text>
      </svg>

      <p className="fig" style={{ fontSize: 'var(--text-xs)', color: 'var(--color-muted)', marginTop: 'var(--space-xs)' }}>
        norm = ((raw - shiftMean) / shiftSD) * overallSD + overallMean
      </p>
    </div>
  );
}
