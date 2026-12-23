/**
 * Subprocess that speaks ACP JSON-RPC 2.0 over stdio.
 * Behavior is driven by FAKE_KIRO_SCENARIO env var pointing to a scenario JSON file.
 */
import * as fs from 'node:fs';
import * as readline from 'node:readline';

interface ACPRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: unknown;
}

interface ACPResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { code: number; message: string };
}

interface ACPNotification {
  jsonrpc: '2.0';
  method: string;
  params?: unknown;
}

interface PeriodicConfig {
  notification: ACPNotification;
  intervalMs: number;
  count: number;
  exitAfter?: number;
}

interface ScenarioStep {
  trigger: string;
  notifications?: ACPNotification[];
  /** JSON-RPC requests (with id) the fake agent SENDS to the daemon after this
   *  step's trigger — e.g. a session/request_permission to exercise auto-approval. */
  requests?: Array<{ method: string; params?: unknown }>;
  result?: unknown;
  exitCode?: number;
  delayMs?: number;
  periodic?: PeriodicConfig;
}

interface Scenario {
  name: string;
  steps: ScenarioStep[];
}

function send(msg: unknown): void {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/**
 * Append an arbitrary record to the FAKE_KIRO_RECORD_FILE (one JSON object per
 * line) when the env var is set. Used by Tier 2 tests to assert what the daemon
 * sent (e.g. the session/new mcpServers array) and what it wrote back (e.g. the
 * auto-approval response).
 */
function record(entry: Record<string, unknown>): void {
  const file = process.env['FAKE_KIRO_RECORD_FILE'];
  if (!file) return;
  try {
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch {
    // best effort
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function startPeriodic(config: PeriodicConfig): void {
  let sent = 0;
  const timer = setInterval(() => {
    send(config.notification);
    sent++;
    if (sent >= config.count) {
      clearInterval(timer);
      if (config.exitAfter !== undefined) {
        setTimeout(() => process.exit(config.exitAfter!), 50);
      }
    }
  }, config.intervalMs);
}

async function main(): Promise<void> {
  const scenarioPath = process.env['FAKE_KIRO_SCENARIO'];
  let scenario: Scenario = { name: 'default', steps: [] };

  if (scenarioPath && fs.existsSync(scenarioPath)) {
    scenario = JSON.parse(fs.readFileSync(scenarioPath, 'utf8')) as Scenario;
  }

  const rl = readline.createInterface({ input: process.stdin, terminal: false });

  // Monotonic id for outgoing requests the fake agent sends to the daemon.
  let outgoingId = 10_000;

  for await (const line of rl) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    // A line with an id but no method is a RESPONSE from the daemon (e.g. the
    // auto-approval of a session/request_permission we sent). Record it so
    // Tier 2 tests can assert the daemon approved the request, then continue.
    if (parsed['id'] !== undefined && typeof parsed['method'] !== 'string') {
      record({ kind: 'response', id: parsed['id'], result: parsed['result'] ?? null, error: parsed['error'] ?? null });
      continue;
    }

    const req = parsed as unknown as ACPRequest;
    record({ kind: 'request', method: req.method, params: req.params ?? null });

    // A JSON-RPC notification (no id, e.g. session/cancel) gets no response. Answering it
    // would write a line with neither id nor method, which the client reads as a notification.
    if (req.id === undefined) continue;

    // Find a matching step
    const step = scenario.steps.find((s) => s.trigger === req.method);

    if (step?.delayMs) {
      await delay(step.delayMs);
    }

    // Handle initialize — always respond with protocol version 1
    if (req.method === 'initialize') {
      const result = step?.result ?? {
        protocolVersion: 1,
        serverCapabilities: [],
        serverInfo: { name: 'fake-kiro', version: '0.0.1' },
      };
      send({ jsonrpc: '2.0', id: req.id, result } satisfies ACPResponse);
      continue;
    }

    // Handle session/new — return a fake session ID
    if (req.method === 'session/new') {
      send({ jsonrpc: '2.0', id: req.id, result: { sessionId: 'fake-session-001' } } satisfies ACPResponse);
      // Emit any outgoing requests this step defines (e.g. request_permission)
      for (const out of step?.requests ?? []) {
        send({ jsonrpc: '2.0', id: outgoingId++, method: out.method, params: out.params });
      }
      continue;
    }

    // For other methods, emit notifications first then respond
    if (step) {
      for (const notification of step.notifications ?? []) {
        send(notification);
      }
      send({ jsonrpc: '2.0', id: req.id, result: step.result ?? { ok: true } } satisfies ACPResponse);

      // Emit any outgoing requests this step defines
      for (const out of step.requests ?? []) {
        send({ jsonrpc: '2.0', id: outgoingId++, method: out.method, params: out.params });
      }

      // Start periodic notification emission if configured
      if (step.periodic) {
        startPeriodic(step.periodic);
      }

      if (step.exitCode !== undefined) {
        process.exit(step.exitCode);
      }
    } else {
      // Default: send empty ok response
      send({ jsonrpc: '2.0', id: req.id, result: { ok: true } } satisfies ACPResponse);
    }
  }

  // stdin closed — exit 0
  process.exit(0);
}

main().catch((err: unknown) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
