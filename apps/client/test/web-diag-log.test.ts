import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WEB_DIAG_MAX_BYTES,
  WEB_DIAG_MAX_ENTRIES,
  exportRecentWebLogs,
  formatLocalIsoTimestamp,
  getWebDiagStats,
  installWebDiagLog,
  recordWebDiag,
  redactWebLog,
  uninstallWebDiagLogForTests,
} from '../src/features/settings/webDiagLog';

describe('webDiagLog redactor & ring buffer', () => {
  beforeEach(() => {
    uninstallWebDiagLogForTests();
  });

  afterEach(() => {
    uninstallWebDiagLogForTests();
  });

  it('redacts every secret class and is strictly idempotent', () => {
    const samples = [
      'WIFI:T:WPA;S:GuestNet;P:MyWifiPass123;;',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'Authorization: Basic dXNlcjpwYXNzMTIz',
      'standalone Bearer superSecretToken12345 and Basic YWJjZGVmZ2hpamts',
      'https://alice:s3cr3tPass@dav.example.org/sync/data',
      'wss://bob:hunter2@relay.example.net/ws',
      '{"password":"p1","ftp_password":"p2","webdav_password":"p3","api_key":"k1","client_secret":"cs1","access_token":"at1","refresh_token":"rt1","id_token":"it1","device_token":"dt1","pin":"1234"}',
      'x-goog-api-key: AIzaSyDemoKey1234567890abcdefg x-api-key: secret999',
      'https://relay.example.net/v1/pair?key=secretKey123&code=oauth_code_99&token=sess987654321&tok=ab',
      '{"token":"abcdef123456","tok":"xy"}',
      'standalone key AIzaSyD1234567890abcdefghijk',
    ];

    for (const raw of samples) {
      const once = redactWebLog(raw);
      const twice = redactWebLog(once);
      expect(twice).toBe(once);
    }

    expect(redactWebLog('WIFI:T:WPA;S:GuestNet;P:MyWifiPass123;;')).toBe(
      'WIFI:T:WPA;S:GuestNet;P:<redacted>;;',
    );
    expect(redactWebLog('Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc')).toBe(
      'Authorization: Bearer <redacted>',
    );
    expect(redactWebLog('wss://bob:hunter2@relay.example.net/ws')).toBe(
      'wss://bob:<redacted>@relay.example.net/ws',
    );
    expect(
      redactWebLog('https://relay.example.net/pair?key=secretKey123&code=auth999&tok=abcdef123'),
    ).toBe('https://relay.example.net/pair?key=<redacted>&code=<redacted>&tok=abcd\u2026');
    expect(redactWebLog('{"token":"abcdef123456","tok":"xy"}')).toBe(
      '{"token":"abcd\u2026","tok":"\u2026"}',
    );
    expect(redactWebLog('AIzaSyD1234567890abcdefghijk')).toBe('<redacted>');
  });

  it('redacts secrets at start of multi-line messages (raw & already-escaped) and quoted KV / dict values (B1/B2/N1)', () => {
    const now = 1_770_000_000_000;
    const rawMulti = [
      'err\npassword=nlPw',
      'err\nBearer abcdefghijkl1234',
      'err\nBasic dXNlcjpwYXNzMTIz',
      'err\ntoken=nlTok12345',
      'err\nhttps://alice:nlPass@dav.example.org/sync',
      'err\nAIzaSyDemoMultilineKey1234567890ab',
      'err\napi_key=nlApiKey999',
    ];
    for (const msg of rawMulti) {
      recordWebDiag('MULTI', msg, now);
    }
    const exported = exportRecentWebLogs(600_000, 48 * 1024, now);
    for (const secret of [
      'nlPw',
      'abcdefghijkl1234',
      'dXNlcjpwYXNzMTIz',
      'nlTok12345',
      'nlPass',
      'AIzaSyDemoMultilineKey1234567890ab',
      'nlApiKey999',
    ]) {
      expect(exported).not.toContain(secret);
    }
    expect(exported).toContain('password=<redacted>');
    expect(exported).toContain('Bearer <redacted>');
    expect(exported).toContain('Basic <redacted>');
    expect(exported).toContain('token=nlTo\u2026');
    expect(exported).toContain('https://alice:<redacted>@dav.example.org/sync');
    expect(exported).toContain('api_key=<redacted>');

    // Defense in depth: already-escaped literal \\n strings passed directly to redactWebLog
    const escapedSamples = [
      'err\\npassword=escPw',
      'err\\nBearer escBearerToken1234',
      'err\\nBasic ZXNjdXNlcjplc2NwYXNz',
      'err\\ntoken=escTok12345',
      'err\\nhttps://bob:escPass@dav.example.org/x',
      'err\\nAIzaSyEscapedKey1234567890abcdef',
      'err\\napi_key=escApiKey777',
    ];
    for (const sample of escapedSamples) {
      const once = redactWebLog(sample);
      expect(redactWebLog(once)).toBe(once);
    }
    expect(redactWebLog('err\\npassword=escPw')).toBe('err\\npassword=<redacted>');
    expect(redactWebLog('err\\nBearer escBearerToken1234')).toBe('err\\nBearer <redacted>');
    expect(redactWebLog('err\\nBasic ZXNjdXNlcjplc2NwYXNz')).toBe('err\\nBasic <redacted>');
    expect(redactWebLog('err\\ntoken=escTok12345')).toBe('err\\ntoken=escT\u2026');
    expect(redactWebLog('err\\nhttps://bob:escPass@dav.example.org/x')).toBe(
      'err\\nhttps://bob:<redacted>@dav.example.org/x',
    );
    expect(redactWebLog('err\\nAIzaSyEscapedKey1234567890abcdef')).toBe('err\\n<redacted>');
    expect(redactWebLog('err\\napi_key=escApiKey777')).toBe('err\\napi_key=<redacted>');

    // B2 + N1: double/single-quoted KV values, single-quoted dict, dotted key, hyphenated key
    const quotedSamples = [
      'password="hunter2"',
      "password='hunter2'",
      "api_key='AKEY987654'",
      "secret: 'abc123'",
      'secret: "abc123"',
      'token="tokSecret999"',
      "token='tokSecret999'",
      "token: 'tokSecret999'",
      'user.password=dotSecret',
      "{'password': 'dictSecret', 'token': 'dictTok12345'}",
      'access-token: hypSecret99',
    ];
    for (const sample of quotedSamples) {
      const once = redactWebLog(sample);
      expect(redactWebLog(once)).toBe(once);
    }
    expect(redactWebLog('password="hunter2"')).toBe('password="<redacted>"');
    expect(redactWebLog("password='hunter2'")).toBe("password='<redacted>'");
    expect(redactWebLog("api_key='AKEY987654'")).toBe("api_key='<redacted>'");
    expect(redactWebLog("secret: 'abc123'")).toBe("secret: '<redacted>'");
    expect(redactWebLog('token="tokSecret999"')).toBe('token="tokS\u2026"');
    expect(redactWebLog("token='tokSecret999'")).toBe("token='tokS\u2026'");
    expect(redactWebLog("token: 'tokSecret999'")).toBe("token: 'tokS\u2026'");
    expect(redactWebLog('user.password=dotSecret')).toBe('user.password=<redacted>');
    expect(redactWebLog("{'password': 'dictSecret', 'token': 'dictTok12345'}")).toBe(
      "{'password': '<redacted>', 'token': 'dict\u2026'}",
    );
    expect(redactWebLog('access-token: hypSecret99')).toBe('access-token: <redacted>');
  });

  it('formats local ISO-8601 timestamps with numeric UTC offset (never Z)', () => {
    const ts = formatLocalIsoTimestamp(Date.UTC(2026, 4, 10, 12, 34, 56, 789));
    expect(ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
    expect(ts.endsWith('Z')).toBe(false);
  });

  it('bounds ring buffer to 500 entries / 64 KiB, filters 10-min window, and truncates newest-preserving', () => {
    const now = 1_770_000_000_000;
    recordWebDiag('OLD', 'too-old-entry', now - 600_001);
    recordWebDiag('BOUNDARY', 'just-inside-window', now - 600_000);
    for (let i = 0; i < 650; i++) {
      recordWebDiag('STRESS', `entry-${i} ${'x'.repeat(200)}`, now - 5_000 + i);
    }

    const stats = getWebDiagStats();
    expect(stats.entries).toBeLessThanOrEqual(WEB_DIAG_MAX_ENTRIES);
    expect(stats.bytes).toBeLessThanOrEqual(WEB_DIAG_MAX_BYTES);

    const exportedAll = exportRecentWebLogs(600_000, 48 * 1024, now);
    expect(exportedAll).not.toContain('too-old-entry');
    expect(exportedAll).toContain('entry-649');

    const truncated = exportRecentWebLogs(600_000, 1024, now);
    expect(new TextEncoder().encode(truncated).byteLength).toBeLessThanOrEqual(1024);
    expect(truncated).toMatch(/^# \u2026 truncated \d+ earlier bytes \u2026\n/);
    expect(truncated).toContain('entry-649');
  });

  it('wraps console.warn and console.error idempotently and redacts captured errors', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      installWebDiagLog();
      installWebDiagLog();
      console.warn('warn with Bearer secretToken123456789');
      console.error(new Error('boom password=hunter2'));

      const out = exportRecentWebLogs();
      expect(out).toContain('[JS_WARN] warn with Bearer <redacted>');
      expect(out).toContain('[JS_ERR]');
      expect(out).toContain('password=<redacted>');
      expect(out).not.toContain('hunter2');
    } finally {
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
