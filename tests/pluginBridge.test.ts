import { describe, expect, test } from 'bun:test';
import {
  buildPluginBridgeScript,
  injectPluginBridge,
  isSameOriginPluginResource,
} from '../src/features/plugins/pluginBridge';

const API_BASE = 'https://backend.example:8317/v8/management';
const PANEL_ORIGIN = 'https://panel.example';
const MANAGEMENT_KEY = 'fixture-management-key';
const OBFUSCATED_AUTH = 'enc::v2::Zml4dHVyZQ==';

type FetchCapture = { input: unknown; init: unknown };

const runBridge = (
  overrides: {
    managementKey?: string;
    obfuscatedAuth?: string;
    apiBase?: string;
    locationHref?: string;
    locationHost?: string;
    documentBaseURI?: string;
  } = {}
) => {
  class FakeStorage {
    private readonly values = new Map<string, string>();
    getItem(key: string): string | null {
      return this.values.get(key) ?? null;
    }
    setItem(key: string, value: string): void {
      this.values.set(key, value);
    }
    seed(key: string, value: string): void {
      this.values.set(key, value);
    }
  }
  class FakeXMLHttpRequest {
    openedUrl = '';
    readonly headers = new Map<string, string>();
    sentBody: unknown;
    open(_method: string, url: string): void {
      this.openedUrl = url;
    }
    setRequestHeader(name: string, value: string): void {
      this.headers.set(name.toLowerCase(), value);
    }
    send(body: unknown): void {
      this.sentBody = body;
    }
  }

  const storage = new FakeStorage();
  storage.seed('cli-proxy-auth', 'ORIGINAL_STORED_AUTH');
  storage.seed('other-key', 'other-value');
  const calls: FetchCapture[] = [];
  const fakeWindow: Record<string, unknown> = {
    fetch: async (input: unknown, init?: unknown) => {
      calls.push({ input, init });
      return { ok: true };
    },
  };
  const location = {
    href: overrides.locationHref ?? `${PANEL_ORIGIN}/#/plugins/example/0`,
    host: overrides.locationHost ?? 'panel.example',
    origin: PANEL_ORIGIN,
  };
  const documentFake = {
    baseURI:
      overrides.documentBaseURI ??
      'https://backend.example:8317/v0/resource/plugins/example/ui',
  };
  const script = buildPluginBridgeScript({
    apiBase: overrides.apiBase ?? API_BASE,
    managementKey: overrides.managementKey ?? MANAGEMENT_KEY,
    obfuscatedAuth: overrides.obfuscatedAuth ?? OBFUSCATED_AUTH,
  });
  const inner = script.slice(script.indexOf('>') + 1, script.lastIndexOf('</script>'));
  const execute = new Function(
    'window',
    'location',
    'document',
    'Storage',
    'localStorage',
    'XMLHttpRequest',
    inner
  );
  execute(fakeWindow, location, documentFake, FakeStorage, storage, FakeXMLHttpRequest);
  const fetchImpl = fakeWindow.fetch as (input: unknown, init?: RequestInit) => Promise<unknown>;
  return { calls, storage, fetchImpl, FakeXMLHttpRequest };
};

const capturedHeaders = (capture: FetchCapture): Headers => {
  if (capture.input instanceof Request) return capture.input.headers;
  const init = capture.init as RequestInit | undefined;
  return new Headers(init?.headers as HeadersInit | undefined);
};

const capturedUrl = (capture: FetchCapture): string => {
  if (capture.input instanceof Request) return capture.input.url;
  return String(capture.input);
};

describe('kuttysoft plugin bridge', () => {
  test('rewrites relative management fetch calls to the backend with X-Management-Key', async () => {
    const { calls, fetchImpl } = runBridge();
    await fetchImpl('/v8/management/config?tab=1', {
      headers: { Authorization: 'Bearer stale-token', 'X-Other': 'kept' },
    });
    expect(calls).toHaveLength(1);
    expect(capturedUrl(calls[0]!)).toBe('https://backend.example:8317/v8/management/config?tab=1');
    const headers = capturedHeaders(calls[0]!);
    expect(headers.get('x-management-key')).toBe(MANAGEMENT_KEY);
    expect(headers.get('authorization')).toBeNull();
    expect(headers.get('x-other')).toBe('kept');
  });

  test('rewrites absolute backend and panel-origin management URLs', async () => {
    const { calls, fetchImpl } = runBridge();
    await fetchImpl('https://backend.example:8317/v8/resource/plugins/p/page');
    await fetchImpl('https://panel.example/v8/management/config');
    expect(capturedUrl(calls[0]!)).toBe('https://backend.example:8317/v8/resource/plugins/p/page');
    expect(capturedUrl(calls[1]!)).toBe('https://backend.example:8317/v8/management/config');
  });

  test('leaves other origins and non-management paths untouched', async () => {
    const { calls, fetchImpl } = runBridge();
    await fetchImpl('https://other.example/v8/management/config');
    await fetchImpl('/some/other/path');
    expect(capturedUrl(calls[0]!)).toBe('https://other.example/v8/management/config');
    expect(capturedHeaders(calls[0]!).get('x-management-key')).toBeNull();
    expect(capturedUrl(calls[1]!)).toBe('/some/other/path');
    expect(capturedHeaders(calls[1]!).get('x-management-key')).toBeNull();
  });

  test('preserves method and body for Request objects', async () => {
    const { calls, fetchImpl } = runBridge();
    const request = new Request(`${PANEL_ORIGIN}/v8/management/thing`, {
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
      headers: { Authorization: 'Bearer stale-token', 'Content-Type': 'application/json' },
    });
    await fetchImpl(request);
    expect(calls).toHaveLength(1);
    const sent = calls[0]!.input as Request;
    expect(sent).toBeInstanceOf(Request);
    expect(sent.url).toBe('https://backend.example:8317/v8/management/thing');
    expect(sent.method).toBe('POST');
    expect(sent.headers.get('authorization')).toBeNull();
    expect(sent.headers.get('x-management-key')).toBe(MANAGEMENT_KEY);
    expect(await sent.text()).toBe(JSON.stringify({ enabled: true }));
  });

  test('provides the obfuscated auth only when a management key is selected', () => {
    const withKey = runBridge();
    const stored = withKey.storage.getItem('cli-proxy-auth') ?? '';
    // Plugin pages deobfuscate with their own location.host as the salt.
    const bin = atob(stored.slice('enc::v2::'.length));
    const salt = new TextEncoder().encode('cli-proxy-api-webui::secure-storage|panel.example');
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i) ^ salt[i % salt.length];
    const decoded = JSON.parse(new TextDecoder().decode(bytes)) as {
      state: { managementKey: string };
    };
    expect(decoded.state.managementKey).toBe(MANAGEMENT_KEY);
    expect(withKey.storage.getItem('other-key')).toBe('other-value');

    const withoutKey = runBridge({ managementKey: '', obfuscatedAuth: '' });
    expect(withoutKey.storage.getItem('cli-proxy-auth')).toBe('ORIGINAL_STORED_AUTH');
  });

  test('rewrites fetches inside srcDoc (about:srcdoc href) via document.baseURI', async () => {
    const { calls, fetchImpl } = runBridge({
      apiBase: 'https://cpa.kuttysoft.com/tamilai',
      locationHref: 'about:srcdoc',
      locationHost: '',
      documentBaseURI:
        'https://cpa.kuttysoft.com/tamilai/v0/resource/plugins/cpa-request-logs/ui',
    });
    await fetchImpl('/v0/management/plugins/cpa-request-logs/entries?limit=200');
    expect(capturedUrl(calls[0]!)).toBe(
      'https://cpa.kuttysoft.com/tamilai/v0/management/plugins/cpa-request-logs/entries?limit=200'
    );
  });

  test('rewrites already-prefixed absolute management URLs idempotently', async () => {
    const { calls, fetchImpl } = runBridge({
      apiBase: 'https://cpa.kuttysoft.com/tamilai',
      documentBaseURI:
        'https://cpa.kuttysoft.com/tamilai/v0/resource/plugins/cpa-request-logs/ui',
    });
    await fetchImpl(
      'https://cpa.kuttysoft.com/tamilai/v0/management/plugins/cpa-request-logs/entries?limit=200',
      { headers: { Authorization: 'Bearer stale-token' } }
    );
    expect(capturedUrl(calls[0]!)).toBe(
      'https://cpa.kuttysoft.com/tamilai/v0/management/plugins/cpa-request-logs/entries?limit=200'
    );
    const headers = capturedHeaders(calls[0]!);
    expect(headers.get('x-management-key')).toBe(MANAGEMENT_KEY);
    expect(headers.get('authorization')).toBeNull();
  });

  test('rewrites XMLHttpRequest management calls and drops Authorization', () => {
    const { FakeXMLHttpRequest } = runBridge();
    const xhr = new FakeXMLHttpRequest();
    xhr.open('GET', '/v8/management/config');
    xhr.setRequestHeader('Authorization', 'Bearer stale-token');
    xhr.setRequestHeader('X-Custom', 'kept');
    xhr.send(null);
    expect(xhr.openedUrl).toBe('https://backend.example:8317/v8/management/config');
    expect(xhr.headers.get('authorization')).toBeUndefined();
    expect(xhr.headers.get('x-management-key')).toBe(MANAGEMENT_KEY);
    expect(xhr.headers.get('x-custom')).toBe('kept');
  });

  test('escapes script-breaking sequences in the embedded config', () => {
    const script = buildPluginBridgeScript({
      apiBase: API_BASE,
      managementKey: 'bad</script><script>alert(1)</script>',
      obfuscatedAuth: OBFUSCATED_AUTH,
    });
    expect(script.split('</script>')).toHaveLength(2);
    expect(script).not.toContain('<script>alert(1)');
  });
});

describe('plugin bridge html injection', () => {
  const bridge = '<script>bridge</script>';

  test('injects base and bridge into head', () => {
    const html = '<html><head><title>x</title></head><body></body></html>';
    const out = injectPluginBridge(html, 'https://backend.example/page', bridge);
    expect(out).toContain(
      '<head><base href="https://backend.example/page"><script>bridge</script><title>x</title>'
    );
  });

  test('injects a head element when the document has none', () => {
    const html = '<html lang="en"><body>hi</body></html>';
    const out = injectPluginBridge(html, 'https://backend.example/page', bridge);
    expect(out).toContain(
      '<html lang="en"><head><base href="https://backend.example/page"><script>bridge</script></head><body>hi</body>'
    );
  });

  test('prepends when there is no html element and escapes the base href', () => {
    const out = injectPluginBridge('<div>hi</div>', 'https://b.example/?a="1"&b=2', bridge);
    expect(out.startsWith('<base href="https://b.example/?a=&quot;1&quot;&amp;b=2">')).toBe(true);
    expect(out).toContain('<div>hi</div>');
  });
});

describe('same-origin plugin resource detection', () => {
  test('accepts absolute same-origin and relative urls', () => {
    expect(isSameOriginPluginResource('https://panel.example/v8/resource/x', PANEL_ORIGIN)).toBe(
      true
    );
    expect(isSameOriginPluginResource('/v8/resource/x', PANEL_ORIGIN)).toBe(true);
  });

  test('rejects cross-origin and invalid urls', () => {
    expect(
      isSameOriginPluginResource('https://backend.example:8317/v8/resource/x', PANEL_ORIGIN)
    ).toBe(false);
    expect(isSameOriginPluginResource('http://[invalid', PANEL_ORIGIN)).toBe(false);
  });
});
