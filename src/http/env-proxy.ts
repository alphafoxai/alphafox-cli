import * as http from "node:http";

let active = false;

/**
 * Node's fetch ignores HTTPS_PROXY unless it is told to read it. Without this,
 * market data went through the proxy and the AlphaFox API around it. Node
 * versions before 24.14 cannot do it and keep connecting directly.
 */
export function useProxyFromEnv(env: NodeJS.ProcessEnv = process.env): void {
  const proxy = (env.HTTPS_PROXY ?? env.https_proxy)?.trim();
  // Node accepts other schemes here and then fails every request.
  if (!proxy || !/^https?:\/\//i.test(proxy)) return;
  const { setGlobalProxyFromEnv } = http as typeof http & {
    setGlobalProxyFromEnv?: (env: NodeJS.ProcessEnv) => void;
  };
  if (!setGlobalProxyFromEnv) return;
  const noProxy = [env.NO_PROXY ?? env.no_proxy, "localhost,127.0.0.1,::1"]
    .filter(Boolean)
    .join(",");
  setGlobalProxyFromEnv({ ...env, no_proxy: noProxy, NO_PROXY: noProxy });
  active = true;
}

/** fetch goes through the proxy of the environment. */
export function fetchUsesEnvProxy(): boolean {
  return active;
}

/** Includes HTTP_PROXY, which the exchange clients also use for HTTPS. */
export function envProxyConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return [env.HTTPS_PROXY, env.https_proxy, env.HTTP_PROXY, env.http_proxy].some(
    (value) => Boolean(value?.trim())
  );
}
