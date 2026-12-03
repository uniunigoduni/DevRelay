import assert from "node:assert/strict";
import test from "node:test";
import {
  checkPublicOAuthReady,
  createCloudflareFetch,
  findCloudflareNameservers,
  protectedResourceMetadataUrl,
  resolveAuthoritative,
  waitForPublicOAuthReady
} from "./registration-readiness.mjs";

test("protected resource metadata URL follows the MCP resource path", () => {
  assert.equal(
    protectedResourceMetadataUrl("https://example.test/mcp"),
    "https://example.test/.well-known/oauth-protected-resource/mcp"
  );
});

test("public OAuth readiness requires the MCP challenge and both metadata documents", async () => {
  const base = "https://example.test";
  const metadata = `${base}/.well-known/oauth-protected-resource/mcp`;
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url) === `${base}/mcp`) {
      return new Response("", { status: 401, headers: { "www-authenticate": `Bearer resource_metadata="${metadata}"` } });
    }
    if (String(url) === metadata) {
      return Response.json({ resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (String(url) === `${base}/.well-known/oauth-authorization-server`) {
      return Response.json({ issuer: base, authorization_endpoint: `${base}/oauth/authorize`, token_endpoint: `${base}/oauth/token`, registration_endpoint: `${base}/oauth/register` });
    }
    throw new Error(`unexpected URL ${url}`);
  };
  const result = await checkPublicOAuthReady(`${base}/mcp`, fakeFetch);
  assert.equal(result.authorizationServer, base);
  assert.deepEqual(calls, [`${base}/mcp`, metadata, `${base}/.well-known/oauth-authorization-server`]);
});

test("public OAuth readiness rejects a tunnel before its OAuth challenge is visible", async () => {
  const fakeFetch = async () => new Response("not ready", { status: 502 });
  await assert.rejects(
    checkPublicOAuthReady("https://example.test/mcp", fakeFetch),
    /not advertising OAuth yet/
  );
});

function dnsError(code) {
  return Object.assign(new Error(code), { code });
}

test("Cloudflare nameserver discovery asks parent zones before the new hostname", async () => {
  const asked = [];
  const dnsApi = {
    async resolveNs(name) {
      asked.push(name);
      if (name === "b.example.test") return ["ns1.other-dns.test"];
      if (name === "example.test") return ["ada.ns.cloudflare.com", "bob.ns.cloudflare.com"];
      throw dnsError("ENOTFOUND");
    },
    async resolve4(name) { return name.startsWith("ada") ? ["192.0.2.1"] : ["192.0.2.2"]; },
    async resolve6() { return []; }
  };
  const result = await findCloudflareNameservers("a.b.example.test", { dnsApi });
  assert.deepEqual(asked, ["b.example.test", "example.test"]);
  assert.equal(result.zone, "example.test");
  assert.deepEqual(result.addresses, ["192.0.2.1", "192.0.2.2"]);
});

test("Cloudflare nameserver discovery handles a zone apex and rejects non-Cloudflare zones", async () => {
  const apexApi = {
    async resolveNs(name) { if (name === "example.co.test") return ["ada.ns.cloudflare.com"]; return ["ns.registry.test"]; },
    async resolve4() { return ["192.0.2.1"]; },
    async resolve6() { return []; }
  };
  assert.equal((await findCloudflareNameservers("example.co.test", { dnsApi: apexApi })).zone, "example.co.test");
  const otherApi = { ...apexApi, async resolveNs() { return ["ns.other-dns.test"]; } };
  assert.equal(await findCloudflareNameservers("app.example.test", { dnsApi: otherApi }), null);
});

test("authoritative resolution reports a missing record distinctly", async () => {
  class MissingResolver {
    setServers() {}
    async resolve4() { throw dnsError("ENOTFOUND"); }
    async resolve6() { throw dnsError("ENODATA"); }
  }
  await assert.rejects(
    resolveAuthoritative("app.example.test", ["192.0.2.1"], { ResolverClass: MissingResolver }),
    (error) => error.code === "DEVRELAY_DNS_NOT_PUBLISHED"
  );
});

test("Cloudflare fetch re-resolves through the authoritative nameservers on every request", async () => {
  const answers = [["203.0.113.9"], ["198.51.100.7"]];
  const used = [];
  const fetchImpl = await createCloudflareFetch("app.example.test", {
    discover: async () => ({ zone: "example.test", addresses: ["192.0.2.1"] }),
    probe: async () => ({ wildcard: [] }),
    resolve: async () => { const addresses = answers.shift(); return { address: addresses[0], family: 4, addresses }; },
    fetchImpl: async (_url, options) => { used.push((await options.resolveAddress()).address); return new Response("", { status: 502 }); }
  });
  await fetchImpl("https://app.example.test/mcp");
  await fetchImpl("https://app.example.test/mcp");
  assert.deepEqual(used, ["203.0.113.9", "198.51.100.7"]);
});

test("Cloudflare fetch explains a wildcard record that still answers for the hostname", async () => {
  const fetchImpl = await createCloudflareFetch("app.example.test", {
    discover: async () => ({ zone: "example.test", addresses: ["192.0.2.1"] }),
    probe: async () => ({ wildcard: ["203.0.113.9"] }),
    resolve: async () => ({ address: "203.0.113.9", family: 4, addresses: ["203.0.113.9"] }),
    fetchImpl: async () => { throw Object.assign(new Error("wrong certificate."), { code: "DEVRELAY_DNS_WRONG_SERVER" }); }
  });
  await assert.rejects(fetchImpl("https://app.example.test/mcp"), /wildcard DNS record \(203\.0\.113\.9\)/);
});

test("Cloudflare fetch is unavailable when the nameservers cannot be queried directly", async () => {
  const fetchImpl = await createCloudflareFetch("app.example.test", {
    discover: async () => ({ zone: "example.test", addresses: ["192.0.2.1"] }),
    probe: async () => null
  });
  assert.equal(fetchImpl, null);
});

test("readiness uses direct Cloudflare DNS only for the Cloudflare provider", async () => {
  let created = 0;
  const createCloudflare = async () => { created += 1; return async () => new Response("", { status: 502 }); };
  const options = { timeoutMs: 1, intervalMs: 1, createCloudflare };
  await assert.rejects(waitForPublicOAuthReady("https://app.example.test/mcp", { ...options, provider: "tailscale", fetchImpl: async () => new Response("", { status: 502 }) }));
  assert.equal(created, 0);
  await assert.rejects(waitForPublicOAuthReady("https://app.example.test/mcp", { ...options, provider: "cloudflare" }), /not advertising OAuth yet/);
  assert.equal(created, 1);
});
