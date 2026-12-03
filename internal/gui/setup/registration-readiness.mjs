import https from "node:https";
import dns from "node:dns/promises";
import { randomUUID } from "node:crypto";

const CLOUDFLARE_NAMESERVER = /\.ns\.cloudflare\.com\.?$/i;
const NO_RECORD_CODES = new Set(["ENOTFOUND", "ENODATA"]);
const DIRECT_DNS_FALLBACK_TIMEOUT_MS = 360000;

export function protectedResourceMetadataUrl(publicUrl) {
  const endpoint = new URL(publicUrl);
  if (endpoint.protocol !== "https:") throw new Error("Public MCP endpoint must use HTTPS.");
  return new URL(`/.well-known/oauth-protected-resource${endpoint.pathname}`, endpoint.origin).href;
}

async function resolveFreshAddress(hostname) {
  const ipv4 = await dns.resolve4(hostname).catch(() => []);
  if (ipv4.length) return { address: ipv4[0], family: 4 };
  const ipv6 = await dns.resolve6(hostname).catch(() => []);
  if (ipv6.length) return { address: ipv6[0], family: 6 };
  throw new Error(`DNS did not return an address for ${hostname}.`);
}

function authoritativeResolver(addresses, ResolverClass = dns.Resolver) {
  const resolver = new ResolverClass({ timeout: 2000, tries: 2 });
  resolver.setServers(addresses);
  return resolver;
}

// Finds the Cloudflare nameservers that are authoritative for hostname's zone.
// Parents are asked first: asking a recursive resolver about the hostname itself before its record exists makes the
// resolver cache the negative or wildcard answer, which is the stale answer this check must never depend on.
export async function findCloudflareNameservers(hostname, { dnsApi = dns } = {}) {
  const labels = String(hostname).replace(/\.$/, "").split(".");
  const candidates = [];
  for (let index = 1; index < labels.length - 1; index += 1) candidates.push(labels.slice(index).join("."));
  candidates.push(labels.join("."));
  for (const zone of candidates) {
    const nameservers = await dnsApi.resolveNs(zone).catch(() => []);
    if (!nameservers.length || !nameservers.every((name) => CLOUDFLARE_NAMESERVER.test(name))) continue;
    const ipv4 = [];
    const ipv6 = [];
    for (const name of nameservers) {
      ipv4.push(...await dnsApi.resolve4(name).catch(() => []));
      ipv6.push(...await dnsApi.resolve6(name).catch(() => []));
    }
    const addresses = [...ipv4, ...ipv6];
    if (addresses.length) return { zone, nameservers, addresses };
  }
  return null;
}

// Asks the zone's authoritative nameservers directly, so no resolver cache can return an older answer.
export async function resolveAuthoritative(hostname, addresses, { ResolverClass = dns.Resolver } = {}) {
  const resolver = authoritativeResolver(addresses, ResolverClass);
  for (const [family, lookup] of [[4, "resolve4"], [6, "resolve6"]]) {
    let answers = [];
    try { answers = await resolver[lookup](hostname); }
    catch (error) { if (!NO_RECORD_CODES.has(error?.code)) throw error; }
    if (answers.length) return { address: answers[0], family, addresses: answers };
  }
  const error = new Error(`The DNS record for ${hostname} is not published on Cloudflare yet.`);
  error.code = "DEVRELAY_DNS_NOT_PUBLISHED";
  throw error;
}

// Returns null when the authoritative nameservers cannot be queried directly (for example outbound DNS is blocked).
// Otherwise reports the zone's wildcard answer, if any, using a label that never exists.
export async function probeCloudflareZone(zone, addresses, { ResolverClass = dns.Resolver } = {}) {
  const resolver = authoritativeResolver(addresses, ResolverClass);
  try { await resolver.resolveSoa(zone); }
  catch { return null; }
  const wildcard = await resolver.resolve4(`devrelay-probe-${randomUUID().slice(0, 8)}.${zone}`).catch(() => []);
  return { wildcard };
}

function sameAddresses(left, right) {
  return left.length === right.length && [...left].sort().join(",") === [...right].sort().join(",");
}

export async function createCloudflareFetch(hostname, {
  discover = findCloudflareNameservers,
  probe = probeCloudflareZone,
  resolve = resolveAuthoritative,
  fetchImpl = fetchPublicHttpsFreshDns
} = {}) {
  const authority = await discover(hostname).catch(() => null);
  if (!authority) return null;
  const zone = await probe(authority.zone, authority.addresses).catch(() => null);
  if (!zone) return null;
  return async (url, options = {}) => {
    const target = new URL(url);
    if (target.hostname !== hostname) return await fetchImpl(url, options);
    const resolved = await resolve(hostname, authority.addresses);
    try {
      return await fetchImpl(url, { ...options, resolveAddress: async () => resolved });
    } catch (error) {
      if (error?.code === "DEVRELAY_DNS_WRONG_SERVER" && zone.wildcard.length && sameAddresses(resolved.addresses ?? [resolved.address], zone.wildcard)) {
        error.message += ` The ${authority.zone} zone has a wildcard DNS record (${zone.wildcard.join(", ")}); waiting for the exact record for ${hostname}.`;
      }
      throw error;
    }
  };
}

function wrongServerError(hostname, address, error) {
  const names = error?.cert?.subjectaltname || error?.message || "another name";
  const wrapped = new Error(`${hostname} resolved to ${address}, but that server presented a certificate for ${names}. DNS is pointing at a different server (for example a wildcard DNS record), not this DevRelay tunnel.`, { cause: error });
  wrapped.code = "DEVRELAY_DNS_WRONG_SERVER";
  return wrapped;
}

export async function fetchPublicHttpsFreshDns(url, { timeoutMs = 5000, resolveAddress = resolveFreshAddress } = {}) {
  const target = new URL(url);
  if (target.protocol !== "https:") throw new Error("Public readiness requests must use HTTPS.");
  const resolved = await resolveAddress(target.hostname);
  return await new Promise((resolve, reject) => {
    const req = https.request(target, {
      method: "GET",
      servername: target.hostname,
      timeout: timeoutMs,
      lookup(_hostname, options, callback) {
        if (options?.all) callback(null, [{ address: resolved.address, family: resolved.family }]);
        else callback(null, resolved.address, resolved.family);
      }
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        resolve({
          status: res.statusCode ?? 0,
          ok: (res.statusCode ?? 0) >= 200 && (res.statusCode ?? 0) < 300,
          headers: { get(name) {
            const value = res.headers[String(name).toLowerCase()];
            return Array.isArray(value) ? value.join(", ") : value ?? null;
          } },
          async json() { return JSON.parse(body); },
          async text() { return body; }
        });
      });
    });
    req.once("timeout", () => req.destroy(new Error(`HTTPS request to ${target.hostname} timed out.`)));
    req.once("error", (error) => reject(error?.code === "ERR_TLS_CERT_ALTNAME_INVALID" ? wrongServerError(target.hostname, resolved.address, error) : error));
    req.end();
  });
}

export async function checkPublicOAuthReady(publicUrl, fetchImpl = fetchPublicHttpsFreshDns) {
  const endpoint = new URL(publicUrl);
  const resourceMetadataUrl = protectedResourceMetadataUrl(publicUrl);
  const requestOptions = () => ({ redirect: "manual", signal: AbortSignal.timeout(5000), timeoutMs: 5000 });
  const mcp = await fetchImpl(endpoint.href, requestOptions());
  const challenge = mcp.headers.get("www-authenticate") || "";
  if (mcp.status !== 401 || !challenge.includes(`resource_metadata="${resourceMetadataUrl}"`)) {
    throw new Error(`MCP endpoint is not advertising OAuth yet (HTTP ${mcp.status}).`);
  }
  const resourceResponse = await fetchImpl(resourceMetadataUrl, requestOptions());
  if (!resourceResponse.ok) throw new Error(`Protected-resource metadata returned HTTP ${resourceResponse.status}.`);
  const resource = await resourceResponse.json();
  if (resource.resource !== endpoint.href) throw new Error("Protected-resource metadata describes a different MCP resource.");
  const authorizationServer = Array.isArray(resource.authorization_servers) ? resource.authorization_servers[0] : null;
  if (!authorizationServer) throw new Error("Protected-resource metadata has no authorization server.");
  const authorizationOrigin = new URL(authorizationServer).origin;
  const authMetadataUrl = new URL("/.well-known/oauth-authorization-server", authorizationOrigin).href;
  const authResponse = await fetchImpl(authMetadataUrl, requestOptions());
  if (!authResponse.ok) throw new Error(`Authorization-server metadata returned HTTP ${authResponse.status}.`);
  const auth = await authResponse.json();
  if (auth.issuer !== authorizationOrigin || !auth.authorization_endpoint || !auth.token_endpoint || !auth.registration_endpoint) {
    throw new Error("Authorization-server metadata is incomplete.");
  }
  return { publicUrl: endpoint.href, resourceMetadataUrl, authorizationServer: authorizationOrigin };
}

export async function waitForPublicOAuthReady(publicUrl, {
  fetchImpl,
  timeoutMs = 90000,
  intervalMs = 750,
  provider,
  createCloudflare = createCloudflareFetch
} = {}) {
  let hint = "";
  if (!fetchImpl && provider === "cloudflare") {
    fetchImpl = await createCloudflare(new URL(publicUrl).hostname).catch(() => null);
    if (!fetchImpl) {
      timeoutMs = Math.max(timeoutMs, DIRECT_DNS_FALLBACK_TIMEOUT_MS);
      hint = " (Cloudflare nameservers could not be queried directly, so DNS answers cached by this PC may delay readiness for up to 5 minutes.)";
    }
  }
  fetchImpl ||= fetchPublicHttpsFreshDns;
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try { return await checkPublicOAuthReady(publicUrl, fetchImpl); }
    catch (error) { lastError = error; }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  throw new Error(`Public OAuth endpoint did not become ready in time: ${lastError?.message || "unknown error"}${hint}`);
}
