# Transports and remote access

## stdio

Stdio is the default core transport. An MCP host launches DevRelay and exchanges protocol messages over stdin/stdout.

```powershell
node dist/src/main.js
```

DevRelay writes runtime diagnostics to stderr so they do not corrupt the MCP channel.

## Streamable HTTP

Start the HTTP endpoint directly with:

```powershell
node dist/src/main.js --http --host 127.0.0.1 --port 7317
```

The MCP endpoint is `http://127.0.0.1:7317/mcp`. Loopback bindings use the MCP SDK's localhost Host and Origin validation helpers.

## Connection providers

The desktop launcher keeps the MCP server on loopback and supervises a selected remote-access provider from `.devrelay/setup.json`. The main GUI does not expose a connection Mode selector; connection selection and provider setup live in the separate Connection Setup wizard. Linux and macOS provider orchestration is implemented in Node.js; Windows retains PowerShell for Windows-specific installation and credential storage.

### OpenAI Secure Tunnel

The official OpenAI `tunnel-client` connects outbound to OpenAI and forwards the local MCP endpoint without requiring a public hostname. DevRelay stores the selected tunnel ID in machine-local setup files. Windows protects the runtime API key with DPAPI; Linux and macOS store it in a mode-0600 file under the user-only `.devrelay` directory.

The wizard prepares a `sample_mcp_remote_no_auth` profile. At runtime DevRelay starts the local MCP listener first, then runs `tunnel-client doctor --explain` before starting the tunnel. The runtime worker remains non-interactive and refuses to prompt for missing credentials.

This path is shown as Experimental because ChatGPT-side tunnel integration has known upstream reports that can fail after the local tunnel itself is healthy. The setup wizard identifies openai/tunnel-client issues #71, #57, and #41 by number/title and refreshes their OPEN/CLOSED status when GitHub is reachable.

### HTTPS providers and OAuth

All HTTPS providers terminate public TLS outside DevRelay and forward to the loopback HTTP MCP server. DevRelay enables its OAuth 2.1 Authorization Code + PKCE + DCR layer for these connections. `/mcp` requires the `devrelay` scope and advertises `offline_access`; OAuth clients, signing key, and hashed refresh-token records live under `.devrelay/oauth/`.

The public issuer/resource values are set by the runtime worker after the provider's actual public URL is known. A public browser authorization page cannot approve access by itself: the request must be approved in the visible local DevRelay GUI through a per-runtime local control secret.

After a machine migration, DevRelay can reconstruct a missing DCR client registration from a valid prior DevRelay client ID during a fully validated authorization request. This keeps the same ChatGPT connection usable while preserving local approval. Missing refresh-token state still requires a new authorization.

#### Tailscale Funnel

Tailscale Funnel is an HTTPS provider that does not require a custom domain. Windows setup can run the official Tailscale installer when needed. Linux users install the official package for their distribution before setup, and macOS users install the Tailscale app; every platform uses the normal Tailscale browser sign-in flow. The prepared endpoint uses the machine's stable tailnet DNS name under `*.ts.net`.

At runtime DevRelay supervises the Funnel process with the local HTTP listener. Provider-specific account/policy requirements remain Tailscale-controlled, so live interoperability should be validated with the target tailnet.

#### Cloudflare Named Tunnel

Named Tunnel is the recommended HTTPS provider. It provides a stable hostname but requires a Cloudflare account and a domain already managed by Cloudflare. Setup uses the official `cloudflared` CLI browser login, tunnel creation, and DNS routing flow. The generated local config pins the origin Host to localhost so DevRelay's Host validation remains effective.

#### Cloudflare Quick Tunnel

Quick Tunnel requires no Cloudflare account/domain. DevRelay obtains a temporary `trycloudflare.com` URL each time the Quick Tunnel is created, then derives the OAuth issuer/resource and public `/mcp` endpoint from that URL.

The URL is not persistent. Restarting the tunnel can require updating the ChatGPT connection. Quick Tunnel should therefore be treated as a temporary development/testing path rather than a stable deployment.

## ChatGPT registration

For OpenAI Secure Tunnel, the setup wizard instructs the user to create a ChatGPT Developer Mode app/plugin with a **Tunnel** connection and **No authentication** at the MCP layer.

For HTTPS providers, the wizard shows the public `/mcp` endpoint and instructs the user to choose **OAuth**. ChatGPT initiates the OAuth flow and the visible DevRelay GUI presents the local Approve/Deny decision.

## HTTPS OAuth client registration (ChatGPT, Claude, Muse and others)

Add the public `/mcp` endpoint as a custom connector, select OAuth sign-in, and choose **Register automatically** for the OAuth client. DevRelay supports DCR, not Client ID Metadata Documents (CIMD). DCR accepts absolute HTTPS callback URIs regardless of provider hostname; HTTP callbacks are restricted to loopback hosts. Every authorization redirect must exactly match its registered URI. The owner must approve each new authorization in the visible local DevRelay GUI. Cloudflare Quick Tunnel generates a new URL after restarting, so update the connector URL then.

## HTTP Inspector test

With DevRelay already running in direct HTTP mode:

```powershell
npx @modelcontextprotocol/inspector --cli http://127.0.0.1:7317/mcp --transport http --method tools/list --format json
```

## Protocol state

The HTTP MCP server instance is request-scoped as recommended by the current SDK. Managed process state lives in the process-wide `ProcessManager`, so a process started by one HTTP request remains readable by later requests.

## Multiple devices

Use one endpoint per device and register each endpoint separately with the MCP client. DevRelay does not proxy requests between machines and does not expose a peer-discovery port.
