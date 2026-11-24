import { appendFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const managementApiUrl = 'https://api.supabase.com/v1';
const recoveryStatuses = new Set(['COMING_UP', 'RESTORING']);

export type ProbeFailure = 'network' | 'authentication' | 'provider' | 'invalid_response';

export type AvailabilityClassification =
  | 'healthy'
  | 'recovered'
  | 'recovery_completed'
  | 'invalid_arguments'
  | 'invalid_configuration'
  | 'database_unavailable'
  | 'project_inactive'
  | 'management_unavailable'
  | 'project_status_unknown'
  | 'restore_failed'
  | 'restore_timeout'
  | 'verification_failed';

export type AvailabilityResult = {
  schemaVersion: 1;
  ok: boolean;
  phase: 'configuration' | 'probe' | 'status' | 'restore' | 'poll' | 'verify';
  classification: AvailabilityClassification;
  projectStatus: string | null;
  probeFailure: ProbeFailure | null;
  attempts: number;
  restored: boolean;
  durationMs: number;
};

export type AvailabilityConfig = {
  databaseUrl: string;
  publishableKey: string;
  projectRef: string;
  managementToken: string;
  probeAttempts?: number;
  retryDelayMs?: number;
  pollIntervalMs?: number;
  restoreTimeoutMs?: number;
  requestTimeoutMs?: number;
};

export type AvailabilityOptions = { restore: boolean };

type Dependencies = {
  fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
  sleep: (milliseconds: number) => Promise<void>;
  now: () => number;
};

type NormalizedConfig = Required<AvailabilityConfig>;
type ProbeResult = { ok: true } | { ok: false; failure: ProbeFailure };
type RetryResult = { ok: boolean; attempts: number; failure: ProbeFailure | null };
type ProjectStatusResult =
  | { ok: true; status: string }
  | { ok: false };

const defaultDependencies: Dependencies = {
  fetch: (input, init) => fetch(input, init),
  sleep: (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds)),
  now: () => Date.now(),
};

function positiveInteger(value: number | undefined, fallback: number): number {
  return Number.isSafeInteger(value) && (value ?? 0) > 0 ? value as number : fallback;
}

function normalizeConfig(config: AvailabilityConfig): NormalizedConfig {
  const databaseUrl = new URL(config.databaseUrl);
  if (
    databaseUrl.protocol !== 'https:' ||
    databaseUrl.username ||
    databaseUrl.password ||
    databaseUrl.search ||
    databaseUrl.hash ||
    (databaseUrl.pathname !== '/' && databaseUrl.pathname !== '') ||
    !/^[a-z0-9]{10,64}$/.test(config.projectRef) ||
    databaseUrl.hostname !== `${config.projectRef}.supabase.co` ||
    typeof config.publishableKey !== 'string' ||
    config.publishableKey.length < 20 ||
    /\s/.test(config.publishableKey) ||
    typeof config.managementToken !== 'string' ||
    config.managementToken.length < 20 ||
    /\s/.test(config.managementToken)
  ) {
    throw new Error('invalid-configuration');
  }
  return {
    databaseUrl: databaseUrl.origin,
    publishableKey: config.publishableKey,
    projectRef: config.projectRef,
    managementToken: config.managementToken,
    probeAttempts: positiveInteger(config.probeAttempts, 3),
    retryDelayMs: positiveInteger(config.retryDelayMs, 5_000),
    pollIntervalMs: positiveInteger(config.pollIntervalMs, 15_000),
    restoreTimeoutMs: positiveInteger(config.restoreTimeoutMs, 12 * 60_000),
    requestTimeoutMs: positiveInteger(config.requestTimeoutMs, 15_000),
  };
}

function requestSignal(timeoutMs: number): AbortSignal {
  return AbortSignal.timeout(timeoutMs);
}

async function probeDatabase(config: NormalizedConfig, dependencies: Dependencies): Promise<ProbeResult> {
  let response: Response;
  try {
    response = await dependencies.fetch(
      `${config.databaseUrl}/rest/v1/rpc/supabase_availability_probe`,
      {
        method: 'POST',
        headers: {
          apikey: config.publishableKey,
          'Content-Type': 'application/json',
          'Content-Profile': 'api',
          'Accept-Profile': 'api',
        },
        body: '{}',
        signal: requestSignal(config.requestTimeoutMs),
      },
    );
  } catch {
    return { ok: false, failure: 'network' };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, failure: 'authentication' };
  }
  if (!response.ok) return { ok: false, failure: 'provider' };
  try {
    const document: unknown = await response.json();
    if (
      document === null ||
      typeof document !== 'object' ||
      Array.isArray(document) ||
      (document as Record<string, unknown>).ok !== true ||
      typeof (document as Record<string, unknown>).databaseTime !== 'string'
    ) {
      return { ok: false, failure: 'invalid_response' };
    }
    return { ok: true };
  } catch {
    return { ok: false, failure: 'invalid_response' };
  }
}

async function probeWithRetries(
  config: NormalizedConfig,
  dependencies: Dependencies,
): Promise<RetryResult> {
  let failure: ProbeFailure = 'network';
  for (let attempt = 1; attempt <= config.probeAttempts; attempt += 1) {
    const result = await probeDatabase(config, dependencies);
    if (result.ok) return { ok: true, attempts: attempt, failure: null };
    failure = result.failure;
    if (attempt < config.probeAttempts) await dependencies.sleep(config.retryDelayMs);
  }
  return { ok: false, attempts: config.probeAttempts, failure };
}

function managementHeaders(config: NormalizedConfig): HeadersInit {
  return {
    Authorization: `Bearer ${config.managementToken}`,
    Accept: 'application/json',
  };
}

async function readProjectStatus(
  config: NormalizedConfig,
  dependencies: Dependencies,
): Promise<ProjectStatusResult> {
  try {
    const response = await dependencies.fetch(`${managementApiUrl}/projects`, {
      method: 'GET',
      headers: managementHeaders(config),
      signal: requestSignal(config.requestTimeoutMs),
    });
    if (!response.ok) return { ok: false };
    const document: unknown = await response.json();
    if (!Array.isArray(document)) return { ok: false };
    const matches = document.filter((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return false;
      const project = item as Record<string, unknown>;
      return project.id === config.projectRef || project.ref === config.projectRef;
    });
    if (matches.length !== 1) return { ok: false };
    const project = matches[0] as Record<string, unknown>;
    return typeof project.status === 'string' && project.status
      ? { ok: true, status: project.status }
      : { ok: false };
  } catch {
    return { ok: false };
  }
}

async function requestRestore(config: NormalizedConfig, dependencies: Dependencies): Promise<boolean> {
  try {
    const response = await dependencies.fetch(
      `${managementApiUrl}/projects/${encodeURIComponent(config.projectRef)}/restore`,
      {
        method: 'POST',
        headers: { ...managementHeaders(config), 'Content-Type': 'application/json' },
        body: '{}',
        signal: requestSignal(config.requestTimeoutMs),
      },
    );
    return response.ok;
  } catch {
    return false;
  }
}

function result(
  startedAt: number,
  dependencies: Dependencies,
  values: Omit<AvailabilityResult, 'schemaVersion' | 'durationMs'>,
): AvailabilityResult {
  return {
    schemaVersion: 1,
    ...values,
    durationMs: Math.max(0, dependencies.now() - startedAt),
  };
}

export async function monitorSupabaseAvailability(
  rawConfig: AvailabilityConfig,
  options: AvailabilityOptions,
  customDependencies: Partial<Dependencies> = {},
): Promise<AvailabilityResult> {
  const dependencies = { ...defaultDependencies, ...customDependencies };
  const startedAt = dependencies.now();
  let config: NormalizedConfig;
  try {
    config = normalizeConfig(rawConfig);
  } catch {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'configuration',
      classification: 'invalid_configuration',
      projectStatus: null,
      probeFailure: null,
      attempts: 0,
      restored: false,
    });
  }

  const initialProbe = await probeWithRetries(config, dependencies);
  if (initialProbe.ok) {
    return result(startedAt, dependencies, {
      ok: true,
      phase: 'probe',
      classification: 'healthy',
      projectStatus: 'ACTIVE_HEALTHY',
      probeFailure: null,
      attempts: initialProbe.attempts,
      restored: false,
    });
  }

  const statusResult = await readProjectStatus(config, dependencies);
  if (!statusResult.ok) {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'status',
      classification: 'management_unavailable',
      projectStatus: null,
      probeFailure: initialProbe.failure,
      attempts: initialProbe.attempts,
      restored: false,
    });
  }

  let currentStatus = statusResult.status;
  let restored = false;
  if (currentStatus === 'ACTIVE_HEALTHY') {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'probe',
      classification: 'database_unavailable',
      projectStatus: currentStatus,
      probeFailure: initialProbe.failure,
      attempts: initialProbe.attempts,
      restored,
    });
  }
  if (currentStatus === 'INACTIVE') {
    if (!options.restore) {
      return result(startedAt, dependencies, {
        ok: false,
        phase: 'restore',
        classification: 'project_inactive',
        projectStatus: currentStatus,
        probeFailure: initialProbe.failure,
        attempts: initialProbe.attempts,
        restored,
      });
    }
    restored = await requestRestore(config, dependencies);
    if (!restored) {
      return result(startedAt, dependencies, {
        ok: false,
        phase: 'restore',
        classification: 'restore_failed',
        projectStatus: currentStatus,
        probeFailure: initialProbe.failure,
        attempts: initialProbe.attempts,
        restored: false,
      });
    }
  } else if (!recoveryStatuses.has(currentStatus)) {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'status',
      classification: 'project_status_unknown',
      projectStatus: currentStatus,
      probeFailure: initialProbe.failure,
      attempts: initialProbe.attempts,
      restored,
    });
  }

  const pollStartedAt = dependencies.now();
  while (dependencies.now() - pollStartedAt < config.restoreTimeoutMs) {
    await dependencies.sleep(config.pollIntervalMs);
    const polled = await readProjectStatus(config, dependencies);
    if (!polled.ok) {
      return result(startedAt, dependencies, {
        ok: false,
        phase: 'poll',
        classification: 'management_unavailable',
        projectStatus: currentStatus,
        probeFailure: initialProbe.failure,
        attempts: initialProbe.attempts,
        restored,
      });
    }
    currentStatus = polled.status;
    if (currentStatus === 'ACTIVE_HEALTHY') break;
    if (!recoveryStatuses.has(currentStatus) && !(restored && currentStatus === 'INACTIVE')) {
      return result(startedAt, dependencies, {
        ok: false,
        phase: 'poll',
        classification: 'project_status_unknown',
        projectStatus: currentStatus,
        probeFailure: initialProbe.failure,
        attempts: initialProbe.attempts,
        restored,
      });
    }
  }
  if (currentStatus !== 'ACTIVE_HEALTHY') {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'poll',
      classification: 'restore_timeout',
      projectStatus: currentStatus,
      probeFailure: initialProbe.failure,
      attempts: initialProbe.attempts,
      restored,
    });
  }

  const verification = await probeWithRetries(config, dependencies);
  const totalAttempts = initialProbe.attempts + verification.attempts;
  if (!verification.ok) {
    return result(startedAt, dependencies, {
      ok: false,
      phase: 'verify',
      classification: 'verification_failed',
      projectStatus: currentStatus,
      probeFailure: verification.failure,
      attempts: totalAttempts,
      restored,
    });
  }
  return result(startedAt, dependencies, {
    ok: true,
    phase: 'verify',
    classification: restored ? 'recovered' : 'recovery_completed',
    projectStatus: currentStatus,
    probeFailure: null,
    attempts: totalAttempts,
    restored,
  });
}

export function availabilityExitCode(resultDocument: AvailabilityResult): number {
  if (resultDocument.ok) return 0;
  if (resultDocument.classification === 'invalid_arguments' || resultDocument.classification === 'invalid_configuration') return 2;
  if (resultDocument.classification === 'project_inactive' || resultDocument.classification === 'database_unavailable') return 3;
  if (resultDocument.classification === 'management_unavailable' || resultDocument.classification === 'project_status_unknown') return 4;
  return 5;
}

export function formatAvailabilityResult(resultDocument: AvailabilityResult, json: boolean): string {
  if (json) return JSON.stringify(resultDocument);
  const outcome = resultDocument.ok ? 'OK' : 'FALHA';
  return [
    `Supabase: ${outcome}`,
    `fase=${resultDocument.phase}`,
    `classificacao=${resultDocument.classification}`,
    `estado=${resultDocument.projectStatus ?? 'indisponivel'}`,
    `tentativas=${resultDocument.attempts}`,
    `restaurado=${resultDocument.restored ? 'sim' : 'nao'}`,
  ].join(' ');
}

function configurationFromEnvironment(environment: NodeJS.ProcessEnv): AvailabilityConfig {
  return {
    databaseUrl: environment.SUPABASE_PROD_URL ?? '',
    publishableKey: environment.SUPABASE_PROD_PUBLISHABLE_KEY ?? '',
    projectRef: environment.SUPABASE_PROD_PROJECT_REF ?? '',
    managementToken: environment.SUPABASE_PROD_MANAGEMENT_TOKEN ?? '',
  };
}

async function writeGitHubSummary(summaryPath: string | undefined, resultDocument: AvailabilityResult) {
  if (!summaryPath) return;
  const status = resultDocument.ok ? 'Sucesso' : 'Falha';
  const lines = [
    '## Disponibilidade do Supabase',
    '',
    `- Resultado: **${status}**`,
    `- Fase: \`${resultDocument.phase}\``,
    `- Classificação: \`${resultDocument.classification}\``,
    `- Estado do projeto: \`${resultDocument.projectStatus ?? 'indisponível'}\``,
    `- Tentativas de banco: \`${resultDocument.attempts}\``,
    `- Restauração solicitada: \`${resultDocument.restored ? 'sim' : 'não'}\``,
    '',
  ].join('\n');
  try {
    await appendFile(summaryPath, lines, 'utf8');
  } catch {
    // A falha ao escrever o resumo não pode ocultar o resultado principal do monitor.
  }
}

async function main() {
  let json = process.argv.includes('--json');
  let restore = false;
  let resultDocument: AvailabilityResult;
  try {
    const parsed = parseArgs({
      options: {
        json: { type: 'boolean' },
        restore: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    });
    json = parsed.values.json ?? false;
    restore = parsed.values.restore ?? false;
    resultDocument = await monitorSupabaseAvailability(
      configurationFromEnvironment(process.env),
      { restore },
    );
  } catch {
    resultDocument = {
      schemaVersion: 1,
      ok: false,
      phase: 'configuration',
      classification: 'invalid_arguments',
      projectStatus: null,
      probeFailure: null,
      attempts: 0,
      restored: false,
      durationMs: 0,
    };
  }
  await writeGitHubSummary(process.env.GITHUB_STEP_SUMMARY, resultDocument);
  const output = formatAvailabilityResult(resultDocument, json);
  if (resultDocument.ok) console.log(output);
  else console.error(output);
  process.exitCode = availabilityExitCode(resultDocument);
}

const executedPath = process.argv[1] ? pathToFileURL(resolve(process.argv[1])).href : '';
if (executedPath === import.meta.url) await main();
