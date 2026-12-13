/**
 * Kuttysoft bridge for first-party plugin resource pages.
 *
 * The panel at cpa.kuttysoft.com sits behind site Basic auth, so the browser
 * owns the Authorization header for the panel origin. Plugin pages served
 * from the panel origin therefore cannot use Authorization: Bearer for the
 * management key. This bridge rewrites management/resource requests to the
 * selected backend with X-Management-Key instead, and supplies the stored
 * auth snapshot plugins expect from localStorage. The backend accepts
 * X-Management-Key as an alternative to the Bearer token.
 */

export interface PluginBridgeConfig {
  apiBase: string;
  managementKey: string;
  obfuscatedAuth: string;
}

const PLUGIN_BRIDGE_BODY = String.raw`(() => {
  try {
    const config = __CONFIG__;
    const base = config.apiBase.replace(/\/v[08]\/management\/?$/, '').replace(/\/+$/, '');
    let apiOrigin = '';
    try { apiOrigin = base ? new URL(base).origin : ''; } catch (e) {}
    const panelOrigin = location.origin || '';
    const isManagementPath = (pathname) =>
      /^\/v(?:0|8)\/(?:management|resource)(?:\/|$)/.test(pathname);
    const resolveTarget = (raw) => {
      const text = String(raw || '');
      if (!text) return null;
      // In a srcDoc iframe location.href is 'about:srcdoc', which cannot
      // resolve relative URLs. document.baseURI (our injected <base>) can.
      let url = null;
      const bases = [
        typeof document !== 'undefined' ? document.baseURI : '',
        location.href,
        base ? base + '/' : ''
      ];
      for (let i = 0; i < bases.length && !url; i++) {
        try { url = new URL(text, bases[i]); } catch (e) {}
      }
      if (!url) return null;
      // The backend may sit behind a path prefix (e.g. /tamilai/v0/management
      // on the panel origin), so match the management segment anywhere and
      // re-root it on the selected apiBase (which carries the prefix).
      const segment = url.pathname.match(/\/(v(?:0|8)\/(?:management|resource)(?:\/|$))/);
      if (!segment || segment.index === undefined) return null;
      const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(text);
      if (isAbsolute && apiOrigin && url.origin !== apiOrigin && url.origin !== panelOrigin) {
        return null;
      }
      if (!base) return null;
      return base + '/' + segment[1] + url.pathname.slice(segment.index + segment[0].length) + url.search + url.hash;
    };
    const applyAuthHeaders = (headers) => {
      headers.delete('Authorization');
      if (config.managementKey) headers.set('X-Management-Key', config.managementKey);
    };
    if (config.managementKey && typeof Storage !== 'undefined') {
      // Recompute the stored-auth snapshot with this document's host: in a
      // srcDoc iframe location.host differs from the panel host, and plugin
      // pages deobfuscate with their own host as the salt.
      let authValue = config.obfuscatedAuth || '';
      try {
        const salt = new TextEncoder().encode(
          'cli-proxy-api-webui::secure-storage|' + location.host
        );
        const data = new TextEncoder().encode(
          JSON.stringify({ state: { managementKey: config.managementKey } })
        );
        let binary = '';
        for (let i = 0; i < data.length; i++) {
          binary += String.fromCharCode(data[i] ^ salt[i % salt.length]);
        }
        authValue = 'enc::v2::' + btoa(binary);
      } catch (e) {}
      if (authValue) {
        const originalGetItem = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          if (key === 'cli-proxy-auth') return authValue;
          return originalGetItem.call(this, key);
        };
      }
    }
    if (typeof window.fetch === 'function') {
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const raw =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input && input.url;
        const target = raw ? resolveTarget(raw) : null;
        if (!target) return originalFetch(input, init);
        if (typeof Request !== 'undefined' && input instanceof Request) {
          const headers = new Headers((init && init.headers) || input.headers);
          applyAuthHeaders(headers);
          const method = (init && init.method) || input.method;
          let body = init && init.body !== undefined ? init.body : null;
          if (body === null && input.body && method !== 'GET' && method !== 'HEAD') {
            body = input.body;
          }
          try {
            const nextRequest = new Request(target, {
              method: method,
              body: body,
              headers: headers,
              credentials: (init && init.credentials) || input.credentials || 'same-origin',
              mode: (init && init.mode) || input.mode,
              redirect: (init && init.redirect) || input.redirect,
              referrer: (init && init.referrer) || input.referrer,
              cache: (init && init.cache) || input.cache,
              integrity: (init && init.integrity) || input.integrity,
              signal: (init && init.signal) || input.signal
            });
            return originalFetch(nextRequest);
          } catch (e) {
            const textBody = await input.clone().text();
            return originalFetch(target, {
              method: method,
              body: textBody || null,
              headers: headers,
              credentials: (init && init.credentials) || 'same-origin',
              signal: (init && init.signal) || input.signal
            });
          }
        }
        const headers = new Headers(init && init.headers);
        applyAuthHeaders(headers);
        const nextInit = Object.assign({}, init || {}, {
          headers: headers,
          credentials: (init && init.credentials) || 'same-origin'
        });
        return originalFetch(target, nextInit);
      };
    }
    if (typeof XMLHttpRequest !== 'undefined') {
      const proto = XMLHttpRequest.prototype;
      const originalOpen = proto.open;
      const originalSetRequestHeader = proto.setRequestHeader;
      const originalSend = proto.send;
      const targets = new WeakMap();
      proto.open = function (method, url) {
        const target = resolveTarget(String(url));
        targets.set(this, target);
        const rest = Array.prototype.slice.call(arguments, 2);
        return originalOpen.apply(this, [method, target || url].concat(rest));
      };
      proto.setRequestHeader = function (name, value) {
        if (targets.get(this) && String(name).toLowerCase() === 'authorization') return;
        return originalSetRequestHeader.call(this, name, value);
      };
      proto.send = function (body) {
        if (targets.get(this) && config.managementKey) {
          try {
            originalSetRequestHeader.call(this, 'X-Management-Key', config.managementKey);
          } catch (e) {}
        }
        return originalSend.call(this, body);
      };
    }
  } catch (e) {}
})();`;

const escapeConfigJson = (json: string): string =>
  json.replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');

export function buildPluginBridgeScript(config: PluginBridgeConfig): string {
  const json = escapeConfigJson(JSON.stringify(config));
  return `<script>${PLUGIN_BRIDGE_BODY.replace('__CONFIG__', () => json)}</script>`;
}

const escapeHtmlAttribute = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function injectPluginBridge(html: string, baseHref: string, bridgeScript: string): string {
  const insertion = `<base href="${escapeHtmlAttribute(baseHref)}">${bridgeScript}`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head[^>]*>/i, (match) => match + insertion);
  }
  if (/<html[^>]*>/i.test(html)) {
    return html.replace(/<html[^>]*>/i, (match) => `${match}<head>${insertion}</head>`);
  }
  return insertion + html;
}

export function isSameOriginPluginResource(iframeSrc: string, panelOrigin: string): boolean {
  try {
    const panel = new URL(panelOrigin);
    return new URL(iframeSrc, panel).origin === panel.origin;
  } catch {
    return false;
  }
}
