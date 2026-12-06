/**
 * Scaled-down Result-Day Lookup Load Test (PDF Page 7):
 * Simulates progressive concurrency bursts against `results-service` `/api/merit` & `/api/results/:roll`
 * to measure throughput (RPS), p50/p95/p99 latency, and identify saturation points.
 *
 * Usage:
 *   npm run load-test
 */
import { config } from '../src/shared/config.js';

async function runStage(concurrency: number, requestsPerWorker: number, token: string) {
  const latencies: number[] = [];
  let errors = 0;
  const start = performance.now();

  const worker = async () => {
    for (let i = 0; i < requestsPerWorker; i++) {
      const t0 = performance.now();
      try {
        const res = await fetch(`${config.urls.results}/api/results/SSRB26-100001`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) errors++;
        await res.arrayBuffer();
      } catch {
        errors++;
      }
      latencies.push(performance.now() - t0);
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - start) / 1000;
  latencies.sort((a, b) => a - b);

  const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] || 0;
  return {
    concurrency,
    totalRequests: concurrency * requestsPerWorker,
    rps: Math.round((concurrency * requestsPerWorker) / elapsedSec),
    p50Ms: Number(pct(0.5).toFixed(2)),
    p95Ms: Number(pct(0.95).toFixed(2)),
    p99Ms: Number(pct(0.99).toFixed(2)),
    errors,
  };
}

async function main() {
  const login = await fetch(`${config.urls.gateway}/api/auth/demo-login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'CANDIDATE' }),
  });
  const { token } = (await login.json()) as { token: string };

  console.log('\n=== ParikshaHub Scaled Result-Lookup Load Test ===');
  const stages = [10, 25, 50, 100, 150];
  for (const c of stages) {
    const res = await runStage(c, 15, token);
    console.log(
      `Concurrency=${String(res.concurrency).padEnd(3)} | Total=${String(res.totalRequests).padEnd(4)} | RPS=${String(res.rps).padEnd(5)} | p50=${res.p50Ms}ms | p95=${res.p95Ms}ms | p99=${res.p99Ms}ms | Errors=${res.errors}`
    );
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
