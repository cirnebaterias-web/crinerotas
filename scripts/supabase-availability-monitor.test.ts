import { describe, expect, it, vi } from 'vitest';
import {
  availabilityExitCode,
  formatAvailabilityResult,
  monitorSupabaseAvailability,
  type AvailabilityConfig,
} from './supabase-availability-monitor';

const projectRef = 'abcdefghijklmnopqrst';
const config: AvailabilityConfig = {
  databaseUrl: `https://${projectRef}.supabase.co`,
  publishableKey: 'sb_publishable_test_value_123456789',
  projectRef,
  managementToken: 'sbp_test_management_value_123456789',
  retryDelayMs: 1,
  pollIntervalMs: 1,
  restoreTimeoutMs: 5,
  requestTimeoutMs: 100,
};

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function project(status: string) {
  return jsonResponse([{ id: projectRef, status }]);
}

function probeOk() {
  return jsonResponse({ ok: true, databaseTime: '2026-11-24T16:00:00.000Z' });
}

function scenario(responses: Array<Response | Error>) {
  let currentTime = 0;
  const fetchMock = vi.fn<(input: string | URL, init?: RequestInit) => Promise<Response>>(async () => {
    const next = responses.shift();
    if (!next) throw new Error('unexpected-fetch');
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    fetchMock,
    dependencies: {
      fetch: fetchMock,
      sleep: vi.fn(async (milliseconds: number) => { currentTime += milliseconds; }),
      now: () => currentTime,
    },
  };
}

describe('Supabase availability monitor', () => {
  it('finishes after a healthy real database probe without using the management API', async () => {
    const setup = scenario([probeOk()]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({
      ok: true,
      phase: 'probe',
      classification: 'healthy',
      attempts: 1,
      restored: false,
    });
    expect(setup.fetchMock).toHaveBeenCalledOnce();
    expect(String(setup.fetchMock.mock.calls[0]?.[0])).toContain('/rest/v1/rpc/supabase_availability_probe');
  });

  it('recovers a transient database failure inside the bounded retry loop', async () => {
    const setup = scenario([new Error('dns'), jsonResponse({}, 503), probeOk()]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({ ok: true, classification: 'healthy', attempts: 3 });
    expect(setup.dependencies.sleep).toHaveBeenCalledTimes(2);
    expect(setup.fetchMock).toHaveBeenCalledTimes(3);
  });

  it('restores only an exactly INACTIVE project and verifies the database afterwards', async () => {
    const setup = scenario([
      jsonResponse({}, 503), jsonResponse({}, 503), jsonResponse({}, 503),
      project('INACTIVE'),
      jsonResponse({ message: 'accepted' }),
      project('RESTORING'),
      project('ACTIVE_HEALTHY'),
      probeOk(),
    ]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({
      ok: true,
      phase: 'verify',
      classification: 'recovered',
      projectStatus: 'ACTIVE_HEALTHY',
      attempts: 4,
      restored: true,
    });
    const restoreCalls = setup.fetchMock.mock.calls.filter(([input, init]) =>
      String(input).endsWith('/restore') && init?.method === 'POST');
    expect(restoreCalls).toHaveLength(1);
  });

  it('waits for an existing recovery without sending a duplicate restore request', async () => {
    const setup = scenario([
      jsonResponse({}, 503), jsonResponse({}, 503), jsonResponse({}, 503),
      project('COMING_UP'),
      project('ACTIVE_HEALTHY'),
      probeOk(),
    ]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({
      ok: true,
      classification: 'recovery_completed',
      restored: false,
    });
    expect(setup.fetchMock.mock.calls.some(([input]) => String(input).endsWith('/restore'))).toBe(false);
  });

  it('fails closed for an unknown project status without restoring', async () => {
    const setup = scenario([
      jsonResponse({}, 503), jsonResponse({}, 503), jsonResponse({}, 503),
      project('PAUSED_BY_ADMIN'),
    ]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({
      ok: false,
      phase: 'status',
      classification: 'project_status_unknown',
      projectStatus: 'PAUSED_BY_ADMIN',
      restored: false,
    });
    expect(setup.fetchMock.mock.calls.some(([input]) => String(input).endsWith('/restore'))).toBe(false);
  });

  it('does not restore an ACTIVE_HEALTHY project whose database probe still fails', async () => {
    const setup = scenario([
      new Error('network'), new Error('network'), new Error('network'),
      project('ACTIVE_HEALTHY'),
    ]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);

    expect(result).toMatchObject({
      ok: false,
      phase: 'probe',
      classification: 'database_unavailable',
      projectStatus: 'ACTIVE_HEALTHY',
      probeFailure: 'network',
    });
    expect(availabilityExitCode(result)).toBe(3);
  });

  it('stops a recovery at the configured timeout', async () => {
    const setup = scenario([
      jsonResponse({}, 503), jsonResponse({}, 503), jsonResponse({}, 503),
      project('INACTIVE'),
      jsonResponse({ message: 'accepted' }),
      project('RESTORING'),
      project('RESTORING'),
    ]);
    const result = await monitorSupabaseAvailability(
      { ...config, restoreTimeoutMs: 2 },
      { restore: true },
      setup.dependencies,
    );

    expect(result).toMatchObject({
      ok: false,
      phase: 'poll',
      classification: 'restore_timeout',
      projectStatus: 'RESTORING',
      restored: true,
    });
    expect(availabilityExitCode(result)).toBe(5);
  });

  it('keeps both credentials out of results and sends each only to its intended host', async () => {
    const setup = scenario([
      jsonResponse({}, 401), jsonResponse({}, 401), jsonResponse({}, 401),
      jsonResponse({ message: 'unauthorized' }, 401),
    ]);
    const result = await monitorSupabaseAvailability(config, { restore: true }, setup.dependencies);
    const serialized = `${JSON.stringify(result)} ${formatAvailabilityResult(result, false)}`;

    expect(serialized).not.toContain(config.publishableKey);
    expect(serialized).not.toContain(config.managementToken);
    expect(result).toMatchObject({
      ok: false,
      classification: 'management_unavailable',
      probeFailure: 'authentication',
    });

    for (const [input, init] of setup.fetchMock.mock.calls) {
      const url = new URL(String(input));
      const headers = new Headers(init?.headers);
      if (url.hostname === `${projectRef}.supabase.co`) {
        expect(headers.get('apikey')).toBe(config.publishableKey);
        expect(headers.get('authorization')).toBeNull();
      } else {
        expect(url.hostname).toBe('api.supabase.com');
        expect(headers.get('authorization')).toBe(`Bearer ${config.managementToken}`);
        expect(headers.get('apikey')).toBeNull();
      }
    }
  });

  it('rejects mismatched configuration before any network request', async () => {
    const setup = scenario([]);
    const result = await monitorSupabaseAvailability(
      { ...config, databaseUrl: 'https://other-project.supabase.co' },
      { restore: true },
      setup.dependencies,
    );

    expect(result).toMatchObject({
      ok: false,
      phase: 'configuration',
      classification: 'invalid_configuration',
      attempts: 0,
    });
    expect(availabilityExitCode(result)).toBe(2);
    expect(setup.fetchMock).not.toHaveBeenCalled();
  });
});
