#!/usr/bin/env tsx
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { isLinkedInDomain, LINKEDIN_PROFILE_REQUIRED, fetchRenderedDocument, fetchRenderedHtml, extractPageData, type FetchOptions } from "@hypercrawl/core";
import { loadConfig, resolveCapabilities, formatCapabilities } from "@hypercrawl/shared";
import { egressRefusal, buildServerDeps, createServer, createHttpRequestServerFactory, defaultExecuteApplication, compactApplyResult, buildApplyConfig, createRestFacade, buildRestFacadeDeps, buildHealthReporter, currentTenant, probeAccount } from "@hypercrawl/mcp-server";
import { verifyImportedLogin } from "./verify-import.js";
import { AccountStore, ApiKeyStore, OAuthTokenStore, OrgAccountStore, getSessions, markProfileSeeded, markSessionFailed } from "@hypercrawl/registry";
import { createOAuthHandler, loadOAuthConfig, oauthResource, resourceMetadataUrl } from "./oauth.js";
import { CookieSchema, startBridgeServer, type Cookie } from "@hypercrawl/bridge";
import { agentCmd, buildServeOptions, cookiesSyncCmd, crawlCmd, doctor, extractCmd, generateCmd, importCmd, jobsCmd, toolsCmd } from "./commands.js";
import type { CrawlAction } from "@hypercrawl/core";
import { isToolType, type ToolType } from "@hypercrawl/agent";
import { authDelete, authList, authLoad, authSave, cookiesToStorageState, markSessionProfile, MAX_COOKIE_BYTES, pullCookiesViaBridge, pushSessionRemote, storeSessionCookies } from "./session.js";
import { runPersistentBrowser } from "./persistent-browser.js";
import { doctorCmd } from "./doctor.js";
import { runLinkedInLogin } from "./linkedin-login.js";
import { accountSave, accountList, accountRemove, verifyAccount, maskProxyUrl, remoteAccountStore, enrollSavedLogin } from "./account.js";
import { readBrowserCookies } from "./browser-cookies.js";
import { numericOption } from "./options.js";
import { pushSession } from "./secrets.js";
import { resolveAuthedSession } from "./session-resolve.js";
import { fetchWithLoginFallback, type LoginCandidate } from "./session-fallback.js";
import type { IncomingMessage } from "node:http";
import { requestTenantEnv } from "./request-tenant-env.js";
import { withAuth, authorizeLegacyRest, authorizeRestScope } from "./auth-gate.js";
import { hostAllowed, isHealthProbe, isJsonContentType, loadHostGuardConfig, originAllowed } from "./http-guard.js";
import { serveConnectPage } from "./connect-page.js";
import { CliError, formatCliFailure } from "./errors.js";
import { parseCliArgs, usageText } from "./args.js";
import { describeApiKeyCreateFailure } from "./apikey-errors.js";
import { createStatelessHttpMcpHandler } from "./http-mcp-handler.js";

import { ServeLifetime, installServeShutdown } from "./serve-lifetime.js";
import { HttpBodyOwner, HttpBodyError } from "./http-body-owner.js";
import { closeDb, closeAppDb } from "@hypercrawl/db";
import { createGuidedLoginStore, handleLiveRequest } from "@hypercrawl/mcp-server";
import { buildProfileCrawler, createSiteProfiles, createProfileCleanup, siteProfileRoot, createLinkedInVmProfiles, linkedInProfileRoot } from "@hypercrawl/mcp-server";
import { createTenantQuotas, limitBrowserSessions, quotaGatedTransport, admitRest, sendQuotaExceeded } from "@hypercrawl/mcp-server";
import { createSessionOwnerStore, trackSessionOwnership } from "./mcp-session-store.js";
import { createSessionRouter } from "./mcp-session-router.js";
import { createMcpQuotaGate } from "./http-quota-gate.js";
import { createBrowserSessionStore, disposeBrowserSessionStore, buildRunHandlers, buildAcquireRunner, buildRunSeams, buildRunStores, buildPageDatasets, startRunWorkers, type RunWorkers, type RestFacadeDeps } from "@hypercrawl/mcp-server";
const VERSION = "0.2.0";

async function main(): Promise<void> {
  const { values, positionals } = parseCliArgs(process.argv.slice(2));
  const [cmd, arg, arg2] = positionals;

  // --help/-h and a bare `help` both print usage and exit 0. A request for help
  // that is answered with a non-zero exit and no text is what this used to do.
  if (values.help || cmd === "help") {
    console.log(usageText());
    return;
  }

  switch (cmd) {
    case "doctor": {
      const { output, exitCode } = await doctorCmd(process.env, { json: values.json });
      console.log(output);
      process.exitCode = exitCode;
      return;
    }
    case "crawl": {
      if (!arg) {
        throw new Error(
          "usage: hypercrawl crawl <url> [--format markdown|html] [--wait-until networkidle] [--actions '<json>']",
        );
      }
      const waitUntilRaw = values["wait-until"];
      const allowedWaits = ["load", "domcontentloaded", "networkidle"] as const;
      if (waitUntilRaw && !allowedWaits.includes(waitUntilRaw as (typeof allowedWaits)[number])) {
        throw new Error(`--wait-until must be one of: ${allowedWaits.join(", ")}`);
      }
      let actions: CrawlAction[] | undefined;
      if (values.actions) {
        try {
          const parsed = JSON.parse(values.actions);
          if (!Array.isArray(parsed)) throw new Error("must be a JSON array");
          actions = parsed as CrawlAction[];
        } catch (e) {
          throw new Error(`--actions must be a JSON array of steps: ${(e as Error).message}`);
        }
      }
      const paginate = values["paginate-next"]
        ? {
            nextSelector: values["paginate-next"],
            maxPages: numericOption("--max-pages", values["max-pages"]),
            waitMs: numericOption("--page-wait", values["page-wait"]),
          }
        : undefined;
      console.log(
        await crawlCmd(process.env, arg, values.format === "html" ? "html" : "markdown", {
          waitUntil: waitUntilRaw as "load" | "domcontentloaded" | "networkidle" | undefined,
          actions,
          paginate,
        }),
      );
      return;
    }
    case "jobs": {
      const domains = positionals.slice(1).filter((d) => d.length > 0);
      if (domains.length === 0) {
        throw new Error(
          "usage: hypercrawl jobs <domain...> [--concurrency N] [--json]\n" +
            "  Sweeps each company's careers page for its ATS, reads the real board,\n" +
            "  and reports whether the hiring fingerprint fired. Sequential by default.",
        );
      }
      console.log(
        await jobsCmd(process.env, domains, {
          concurrency: numericOption("--concurrency", values.concurrency),
          json: values.json === true,
        }),
      );
      return;
    }

    case "tools":
      console.log(await toolsCmd(process.env, values.domain ?? arg));
      return;
    case "import":
      if (!arg) throw new Error("usage: hypercrawl import <path-to-registry.db>");
      console.log(await importCmd(process.env, arg));
      return;
    case "generate":
      if (!arg) throw new Error("usage: hypercrawl generate <url>");
      console.log(await generateCmd(process.env, arg));
      return;
    case "extract":
      if (!arg) throw new Error("usage: hypercrawl extract <url> --domain <d> --tool <t>");
      if (!values.domain) throw new Error("hypercrawl extract: --domain is required");
      if (!values.tool) throw new Error("hypercrawl extract: --tool is required");
      console.log(await extractCmd(process.env, arg, values.domain, values.tool));
      return;
    case "cookies": {
      if (arg !== "sync") throw new Error("usage: hypercrawl cookies sync <domain>");
      const domain = positionals[2];
      if (!domain) throw new Error("usage: hypercrawl cookies sync <domain>");
      console.log(await cookiesSyncCmd(process.env, domain));
      return;
    }
    case "auth": {
      const sub = arg;
      if (sub === "save") {
        const domain = positionals[2];
        if (!domain) throw new Error("usage: hypercrawl auth save <domain> [--from-browser <name>] [--profile <name>] [--remote <https-url>]");
        // --from-browser reads the profile's own cookie database instead of
        // waiting on the Collector extension, which is the only route in when
        // the extension is not installed or the browser is not one it loads
        // into. Everything downstream of the pull is the shared path.
        const fromBrowser = values["from-browser"];
        if (values.remote) {
          // --remote sends the captured cookies to a HyperCrawl server instead of
          // the local store, the same as the Collector's "Save <site> login" button.
          const cookies = fromBrowser
            ? await readBrowserCookies(fromBrowser, domain, { profile: values.profile ?? "Default" })
            : await pullCookiesViaBridge(process.env, domain);
          const sent = await pushSessionRemote(values.remote, process.env.HYPERCRAWL_API_KEY, domain, cookies);
          const from = fromBrowser ? ` from ${fromBrowser}` : "";
          console.log(`Sent session for ${sent.domain}${from} to ${new URL(values.remote).host}: ${sent.cookieCount} cookies (encrypted, per-tenant)`);
          if (sent.droppedOversized.length > 0) {
            console.log(`  server skipped ${sent.droppedOversized.length} cookie(s) over ${MAX_COOKIE_BYTES} bytes: ${sent.droppedOversized.join(", ")}`);
          }
          return;
        }
        const result = fromBrowser
          ? await authSave(process.env, domain, {
              pullCookies: async (d) => readBrowserCookies(fromBrowser, d, { profile: values.profile ?? "Default" }),
            })
          : await authSave(process.env, domain);
        const via = fromBrowser ? ` from ${fromBrowser}` : "";
        console.log(`Saved session for ${result.domain}${via}: ${result.cookieCount} cookies (encrypted, per-tenant)`);
        if (result.droppedOversized.length > 0) {
          // Loud on purpose: the session still works, but the operator should know
          // which cookies are not in it before debugging a site that half-loads.
          console.log(
            `  skipped ${result.droppedOversized.length} cookie(s) over ${MAX_COOKIE_BYTES} bytes: ` +
              `${result.droppedOversized.join(", ")}`,
          );
        }
        return;
      }
      if (sub === "list") {
        const entries = await authList(process.env);
        if (entries.length === 0) {
          console.log("No saved sessions. Run `hypercrawl auth save <domain>`.");
          return;
        }
        console.log(entries.map((e) => `${e.domain}\t${e.cookieCount} cookies\t${e.savedAt}`).join("\n"));
        return;
      }
      if (sub === "push") {
        const domain = positionals[2];
        if (!domain) throw new Error("usage: hypercrawl auth push <domain>");
        const result = await pushSession(process.env, domain);
        console.log(`Pushed ${result.secretId} version ${result.version}`);
        return;
      }
      throw new Error("usage: hypercrawl auth save <domain> | auth list | auth push <domain>");
    }
    case "account": {
      const sub = arg;
      if (sub === "add") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error(
            "usage: hypercrawl account add --platform <ig|x|facebook|tiktok|linkedin> --label <name> " +
              "[--proxy <sticky-residential-url>] [--from-browser <name>] [--profile <name>] [--domain <d>] [--remote <https-url>]",
          );
        }
        // Same capture routes as `auth save`: the Collector extension by default,
        // or the browser profile's own cookie DB with --from-browser.
        const fromBrowser = values["from-browser"];
        const result = await accountSave(process.env, {
          platform,
          label,
          ...(values.proxy ? { proxyUrl: values.proxy } : {}),
          ...(values.domain ? { domain: values.domain } : {}),
          ...(fromBrowser
            ? { pullCookies: async (d) => readBrowserCookies(fromBrowser, d, { profile: values.profile ?? "Default" }) }
            : {}),
          // --remote enrolls on a HyperCrawl server instead of the local database.
          ...(values.remote ? { store: remoteAccountStore(values.remote, process.env.HYPERCRAWL_API_KEY) } : {}),
        });
        const via = (fromBrowser ? ` from ${fromBrowser}` : "") + (values.remote ? ` to ${new URL(values.remote).host}` : "");
        const pinned = values.proxy ? `, pinned to ${maskProxyUrl(values.proxy)}` : "";
        console.log(
          `Enrolled ${result.platform} account "${result.label}"${via}: ${result.cookieCount} cookies (encrypted, healthy${pinned})`,
        );
        return;
      }
      if (sub === "list") {
        const accounts = await accountList(process.env);
        if (accounts.length === 0) {
          console.log("No pooled accounts. Run `hypercrawl account add --platform <p> --label <l>`.");
          return;
        }
        console.log(
          accounts
            .map((a) => {
              const cooldown = a.cooldownUntil ? ` until ${new Date(a.cooldownUntil).toISOString()}` : "";
              const proxy = a.proxyUrl ? `\t${a.proxyUrl}` : "";
              return `${a.platform}/${a.label}\t${a.health}${cooldown}\tbans=${a.banCount}${proxy}`;
            })
            .join("\n"),
        );
        return;
      }
      if (sub === "remove") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error("usage: hypercrawl account remove --platform <p> --label <name>");
        }
        const removed = await accountRemove(process.env, { platform, label });
        console.log(
          removed > 0
            ? `Retired ${platform} account "${label}".`
            : `No ${platform} account "${label}" to retire.`,
        );
        return;
      }
      if (sub === "verify") {
        const platform = values.platform;
        const label = values.label;
        if (!platform || !label) {
          throw new Error("usage: hypercrawl account verify --platform <p> --label <name>");
        }
        // Live probe: drive the account's session to a canonical profile and check
        // native extraction actually works, then write the health back.
        const result = await verifyAccount(process.env, {
          platform,
          label,
          probe: (input) => probeAccount(process.env, input.platform, input.storageState, input.proxyUrl),
        });
        if (!result.found) {
          console.log(`No ${platform} account "${label}" with a stored session. Enroll it first with 'account add'.`);
          return;
        }
        console.log(
          result.ok
            ? `Verified ${platform} account "${label}": session authenticates (marked healthy).`
            : `Could not verify ${platform} account "${label}": native capture returned nothing (marked cooling — session may be expired or login-walled).`,
        );
        return;
      }
      throw new Error("usage: hypercrawl account <add|list|remove|verify>");
    }
    case "agent": {
      if (!arg) {
        throw new Error(
          "usage: hypercrawl agent <start-url> --goal '<goal>' [--schema '<json>'] " +
            "[--allow-domains a.com,b.com] [--allow-actions navigate,read_page,click,...] " +
            "[--max-steps N] [--max-usd N] [--model <id>]",
        );
      }
      if (!values.goal) throw new Error("hypercrawl agent: --goal is required");
      let schema: Record<string, unknown> | undefined;
      if (values.schema) {
        try {
          const parsed = JSON.parse(values.schema);
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            throw new Error("must be a JSON object");
          }
          schema = parsed as Record<string, unknown>;
        } catch (e) {
          throw new Error(`--schema must be a JSON Schema object: ${(e as Error).message}`);
        }
      }
      const allowDomains = values["allow-domains"]
        ? values["allow-domains"].split(",").map((s) => s.trim()).filter(Boolean)
        : undefined;
      let allowActions: ToolType[] | undefined;
      if (values["allow-actions"]) {
        const parts = values["allow-actions"].split(",").map((s) => s.trim()).filter(Boolean);
        const bad = parts.filter((p) => !isToolType(p));
        if (bad.length) throw new Error(`--allow-actions has unknown tool(s): ${bad.join(", ")}`);
        allowActions = parts.filter(isToolType);
      }
      console.log(
        await agentCmd(process.env, arg, {
          goal: values.goal,
          schema,
          allowDomains,
          allowActions,
          maxSteps: numericOption("--max-steps", values["max-steps"]),
          maxUsd: numericOption("--max-usd", values["max-usd"]),
          model: values.model,
        }),
      );
      return;
    }
    case "apikey": {
      // Mint / list / revoke API keys for the REST façade. Needs a database.
      if (!process.env.DATABASE_URL) {
        throw new CliError("apikey requires DATABASE_URL (the api_keys table lives in Postgres).");
      }
      const store = new ApiKeyStore();
      if (arg === "create") {
        const tenant = values.tenant;
        const user = values.user;
        const name = values.name;
        if (!tenant || !user || !name) {
          throw new CliError(
            "usage: hypercrawl apikey create --tenant <id> --user <id> --name <label>",
          );
        }
        // --tenant and --user are foreign keys; describeApiKeyCreateFailure turns
        // the driver's constraint violation into which of the two is missing.
        const created = await store
          .create(tenant, { userId: user, name })
          .catch((err: unknown) => {
            throw describeApiKeyCreateFailure(err, { tenantId: tenant, userId: user });
          });
        const { apiKey, id } = created;
        console.log(`API key created (id ${id}) for tenant '${tenant}'.`);
        console.log("Store it now — it is shown ONCE and only its hash is kept:");
        console.log(`  ${apiKey}`);
      } else if (arg === "list") {
        const tenant = values.tenant;
        if (!tenant) throw new CliError("usage: hypercrawl apikey list --tenant <id>");
        const keys = await store.list(tenant);
        if (keys.length === 0) {
          console.log(`No API keys for tenant '${tenant}'.`);
        } else {
          console.log(
            keys
              .map(
                (k) =>
                  `${k.id}\t${k.name}\t${k.isActive ? "active" : "revoked"}\tlast_used=${k.lastUsedAt?.toISOString() ?? "never"}`,
              )
              .join("\n"),
          );
        }
      } else if (arg === "revoke") {
        const tenant = values.tenant;
        if (!tenant || !arg2) throw new CliError("usage: hypercrawl apikey revoke <id> --tenant <id>");
        await store.revoke(tenant, arg2);
        console.log(`Revoked API key ${arg2} for tenant '${tenant}'.`);
      } else {
        throw new CliError("usage: hypercrawl apikey <create|list|revoke> ...");
      }
      return;
    }
    case "browser": {
      if (arg !== "serve") throw new Error("usage: hypercrawl browser serve");
      await runPersistentBrowser(process.env);
      return;
    }
    case "linkedin": {
      if (arg !== "login" || !values.organization || !values.company) {
        throw new Error(
          "usage: hypercrawl linkedin login --organization <numeric-id> --company <name>",
        );
      }
      const result = await runLinkedInLogin({
        organizationId: values.organization,
        companyName: values.company,
        credentialInput: process.stdin,
      });
      console.log(result.message);
      return;
    }
    case "serve": {
      const cfg = loadConfig();
      // Keep capability diagnostics off the JSON-RPC stdout stream.
      for (const line of formatCapabilities(resolveCapabilities(process.env))) {
        console.error(`hypercrawl: ${line}`);
      }
      const lifetime = new ServeLifetime();
      let bridge: Awaited<ReturnType<typeof startBridgeServer>> | undefined;
      let browserStore: ReturnType<typeof createBrowserSessionStore> | undefined;
      let workers: RunWorkers | undefined;
      lifetime.onStop(() => workers?.stopAndWait());
      lifetime.afterDrain(async () => { if (browserStore) await disposeBrowserSessionStore(browserStore); });
      // Cross-replica session ownership rows are dropped before the DB pools close.
      let releaseSessionOwnership: (() => Promise<void>) | undefined;
      lifetime.afterDrain(async () => { await releaseSessionOwnership?.(); });
      lifetime.afterDrain(async () => { await bridge?.stop(); });
      lifetime.afterDrain(closeAppDb); lifetime.afterDrain(closeDb);
      try {
      bridge = await startBridgeServer({ port: cfg.wsPort, host: cfg.wsHost, handlers: {} });
      browserStore = createBrowserSessionStore(process.env);
      // Per-tenant quotas (requests/min, browser contexts, USD/day); all off unless configured.
      const quotas = createTenantQuotas(process.env);
      limitBrowserSessions(browserStore, quotas);
      // On the VM, seed authed contexts from Secret Manager sessions when a project
      // is configured. No project -> plain (unauthed) fetch. A missing session for a
      // domain falls back to a plain fetch rather than failing the whole crawl.
      const gcpProject = process.env.HYPERCRAWL_GCP_PROJECT;
      // The tenant each request runs under (same resolution as deps.tenantId).
      const serveTenant = () => currentTenant() ?? process.env.HYPERCRAWL_TENANT_ID ?? "local";
      const resolveStorageState = async (u: string) => {
        let domain: string;
        try {
          domain = new URL(u).hostname;
        } catch {
          return undefined;
        }
        // Unified authed-session resolution: DB-first (the encrypted per-tenant store
        // that hypercrawl_auth_save writes), then the legacy GCP Secret Manager source,
        // then unauthed. Tenant follows per-request tenancy so the lookup matches the
        // tenant every other handler runs under (deps.tenantId's resolution).
        // The real hostname is passed through here too (see commands.ts) — the
        // candidate walk in getSession/resolveAuthedSession already tries the
        // exact host before falling back to apex, so stripping www here would
        // hide www-saved sessions from their own serve requests.
        const tenantId = serveTenant();
        const { storageState } = await resolveAuthedSession({
          domain,
          tenantId,
          hasDb: Boolean(process.env.DATABASE_URL),
          gcpProject,
        });
        return storageState;
      };
      // Every saved login for the host, best first, so a signed-out one can be
      // skipped for the next account's. Falls back to the single legacy source.
      const loginCandidates = async (host: string): Promise<LoginCandidate[]> => {
        if (isLinkedInDomain(host)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
        const tenantId = serveTenant();
        if (process.env.DATABASE_URL) {
          try {
            const saved = await getSessions(tenantId, host);
            if (saved.length > 0) return saved.map(({ domain, account, state }) => ({ domain, account, state }));
          } catch (err) {
            console.error(`hypercrawl: DB session lookup failed for ${host} (tenant ${tenantId}): ${(err as Error).message}`);
          }
        }
        const storageState = await resolveStorageState(`https://${host}/`);
        return storageState ? [{ domain: host, account: "", state: storageState }] : [];
      };
      // A saved login with a persistent server profile crawls through that
      // profile (sticky exit, stored user agent) instead of injected cookies.
      const siteProfiles = createSiteProfiles(process.env);
      // Profile storage cleanup: at startup and hourly. Bad settings stop startup here.
      const profileCleanup = createProfileCleanup(process.env, [siteProfiles, createLinkedInVmProfiles(process.env)],
        [siteProfileRoot(process.env), linkedInProfileRoot(process.env)]);
      profileCleanup.start();
      lifetime.onStop(async () => { await profileCleanup.stopAndWait(); });
      const profileCrawler = siteProfiles && buildProfileCrawler(siteProfiles, {
        tenantId: serveTenant,
        markProfile: (domain, account) => markProfileSeeded(serveTenant(), domain, account),
      });
      const renderPage = async (
        u: string,
        // Carry the full core FetchOptions surface (waitUntil/actions AND the Batch-1
        // backend/headless selectors) into the rendered fetch.
        fopts?: FetchOptions,
      ): Promise<string> => {
        let parsed: URL;
        try {
          parsed = new URL(u);
        } catch {
          return fetchRenderedHtml(u, fopts);
        }
        const tenantId = serveTenant();
        const page = await fetchWithLoginFallback(parsed.href, {
          candidates: loginCandidates,
          fetch: (url, storageState) => fetchRenderedDocument(url, storageState ? { ...fopts, storageState } : fopts),
          markFailed: async (c) => { await markSessionFailed(tenantId, c.domain, c.account); },
          ...(profileCrawler ? { profile: { fetch: (url: string, c: LoginCandidate) => profileCrawler.fetch(url, c, fopts?.waitUntil ? { waitUntil: fopts.waitUntil } : {}) } } : {}),
        });
        return page.html;
      };
      // Each rendered fetch holds one of the tenant's browser-context slots (waits for one).
      const fetchHtml = (u: string, fopts?: FetchOptions): Promise<string> =>
        quotas.withContext(serveTenant(), () => renderPage(u, fopts));
      // Shared base wiring (registry + generate gated on the key) comes from
      // buildServerDeps; keep the session-seeded browser inside its recovery pipeline
      // so timeouts and blocked pages can reach the configured fallback routes.
      const serveDeps = buildServerDeps(process.env, {
        version: VERSION,
        renderHtml: fetchHtml,
        resolveStorageState,
        getCookies: async (domain: string): Promise<Cookie[]> => {
          if (isLinkedInDomain(domain)) throw new Error(LINKEDIN_PROFILE_REQUIRED);
          const raw = await bridge!.callExtension({ type: "cookies.pull", domain });
          return CookieSchema.array().parse(raw);
        },
        // The session store lives here in the CLI; mcp-server takes these as
        // injected deps because it cannot import from this package (the CLI
        // depends on mcp-server, so the import would be a cycle).
        authSave: (domain: string) => authSave(requestTenantEnv(process.env), domain),
        authList: () => authList(requestTenantEnv(process.env)),
        authLoad: (domain: string) => authLoad(requestTenantEnv(process.env), domain),
        authMarkFailed: (domain: string, account: string) => markSessionFailed(serveTenant(), domain, account),
        verifySession: ({ domain, cookies }) => verifyImportedLogin(domain, cookies),
        authImport: (domain: string, cookies: Cookie[]) =>
          storeSessionCookies(requestTenantEnv(process.env), domain, cookies),
        authDelete: (domain: string) => authDelete(requestTenantEnv(process.env), domain),
        authMarkProfile: (domain: string, account: string) => markSessionProfile(requestTenantEnv(process.env), domain, account),
        accountSave: (input) => accountSave(requestTenantEnv(process.env), input),
        enrollPoolAccount: (input) => enrollSavedLogin(requestTenantEnv(process.env), input),
        accountRemove: (input) => accountRemove(requestTenantEnv(process.env), input),
        accountList: () => accountList(requestTenantEnv(process.env)),
        accountVerify: (input) =>
          verifyAccount(requestTenantEnv(process.env), {
            ...input,
            probe: (p) => probeAccount(process.env, p.platform, p.storageState, p.proxyUrl),
          }),
        // doctor() returns one blob; ops-tools wants lines.
        doctor: async () => (await doctor(process.env)).split("\n"),
      });
      serveDeps.browserSessions = browserStore;
      // Daily spend: every acquire's cost lands in the tenant's ledger, and each
      // acquire's maxUsd is clamped to what is left of the day.
      serveDeps.emitAcquireMetric = (record) => {
        console.error(`[hypercrawl:metric] ${JSON.stringify(record)}`);
        void quotas.recordSpend(serveTenant(), record.costUsd);
      };
      serveDeps.spendBudget = () => quotas.remainingUsd(serveTenant());
      // Guided login saves into the tenant that started it, captured at start.
      // A REST login for one org-dedicated account (accountId) writes that row,
      // bound to its id, and leaves it unverified; the pool path is unchanged.
      const guidedLogin = createGuidedLoginStore(process.env, ({ tenantId, platform, label, cookies, proxyUrl, accountId }) =>
        accountId ? new OrgAccountStore().saveSession(tenantId, accountId, cookiesToStorageState(cookies)).then((saved) => {
          if (saved !== 1) throw new Error("the account was deleted before the login finished");
        }) :
        accountSave({ ...process.env, HYPERCRAWL_TENANT_ID: tenantId }, {
          platform, label, ...(proxyUrl ? { proxyUrl } : {}), pullCookies: async () => cookies,
        }).then(() => undefined),
        // Existing pins, so an account keeps its exit and accounts spread across exits.
        (tenantId) => new AccountStore().listAllMeta(tenantId));
      serveDeps.guidedLogin = guidedLogin;
      lifetime.afterDrain(() => guidedLogin.closeAll());
      // Build each job's recovery/acquisition dependencies inside its claimed tenant.
      let startWorkers: (() => Promise<void>) | undefined;
      // "Scrape this page" uploads need the same run storage (and its retention sweep).
      let pageDatasets: RestFacadeDeps["pageDatasets"];
      if (process.env.HYPERCRAWL_RUNS_ENABLED === "1") {
        if (!process.env.DATABASE_URL || !process.env.APP_DATABASE_URL)
          throw new Error("Run workers require DATABASE_URL and APP_DATABASE_URL");
        const handlers = buildRunHandlers(() => {
          const jobDeps = buildServerDeps(process.env, { version: VERSION, renderHtml: fetchHtml, resolveStorageState });
          return { fetchHtml: jobDeps.fetchHtml, runAcquire: buildAcquireRunner(jobDeps) };
        });
        serveDeps.runTools = buildRunSeams(() => serveDeps.tenantId, handlers);
        pageDatasets = buildPageDatasets(serveTenant);
        startWorkers = async () => { workers = await startRunWorkers(buildRunStores(), handlers); };
      }
      const serveOpts = buildServeOptions(process.env, {
        transport: values.transport === "http" ? "http" : undefined,
        httpHost: values["http-host"],
        httpPort: numericOption("--http-port", values["http-port"]),
      });
      if (serveOpts.transport === "http") {
        const { StreamableHTTPServerTransport } = await import("@modelcontextprotocol/sdk/server/streamableHttp.js");
        const http = await import("node:http");
        // Bearer auth gate: per-user API keys, OAuth tokens, or a shared service token.
        // Loopback/local dev can bypass with HYPERCRAWL_AUTH_DISABLED=1 (never default).
        const authDisabled = process.env.HYPERCRAWL_AUTH_DISABLED === "1";
        const mcpSharedToken = process.env.HYPERCRAWL_MCP_TOKEN ?? "";
        const apiKeyStore = process.env.DATABASE_URL ? new ApiKeyStore() : undefined;
        // Opt-in MCP OAuth for claude.ai connectors. Throws at startup when enabled but incomplete.
        const oauthConfig = loadOAuthConfig(process.env);
        const oauthStore = oauthConfig ? new OAuthTokenStore() : undefined;
        if (!authDisabled && !mcpSharedToken && !apiKeyStore) {
          throw new Error(
            "HTTP transport requires DATABASE_URL (for per-user API keys), " +
              "HYPERCRAWL_MCP_TOKEN (for a shared service credential), " +
              "or HYPERCRAWL_AUTH_DISABLED=1 for loopback/local dev.",
          );
        }
        const mcpHandler = createStatelessHttpMcpHandler(
          // MCP tool callbacks may run after the auth gate's async context has
          // unwound. Capture the verified tenant while constructing this request
          // server. The factory also shares one browser store across requests.
          createHttpRequestServerFactory(serveDeps, browserStore),
          () => new StreamableHTTPServerTransport({ sessionIdGenerator: undefined }),
        );
        lifetime.onStop(() => mcpHandler.stopAndWait());
        // Multi-replica: the protocol layer is stateless, so any replica can serve
        // any request. A live browser session is pinned to the replica that opened
        // it; a call for it landing elsewhere is forwarded to that owner.
        const sessionStore = browserStore;
        const bindHost = serveOpts.httpHost === "0.0.0.0" || serveOpts.httpHost === "::" ? "127.0.0.1" : serveOpts.httpHost;
        const replicaUrl = (process.env.HYPERCRAWL_REPLICA_URL ?? `http://${bindHost.includes(":") ? `[${bindHost}]` : bindHost}:${serveOpts.httpPort}`).replace(/\/+$/, "");
        const replicaSecret = process.env.HYPERCRAWL_REPLICA_SECRET || undefined;
        const sessionOwners = createSessionOwnerStore(process.env);
        releaseSessionOwnership = trackSessionOwnership(sessionStore, sessionOwners, replicaUrl);
        const routedMcp = createSessionRouter({
          owners: sessionOwners,
          self: replicaUrl,
          isLocal: (tenantId, sessionId) => sessionStore.get(sessionId, tenantId) !== null,
          tenantOf: serveTenant,
          ...(replicaSecret ? { secret: replicaSecret } : {}),
        }, mcpHandler);
        const admittedMcp = createMcpQuotaGate(quotas, { tenantOf: serveTenant, ...(replicaSecret ? { replicaSecret } : {}) }, routedMcp);
        const gated = withAuth(
          {
            disabled: authDisabled,
            sharedToken: mcpSharedToken,
            resolveApiKey: apiKeyStore ? (key) => apiKeyStore.resolveTenant(key) : undefined,
            ...(oauthConfig && oauthStore
              ? {
                  resolveOAuthToken: (token: string) => oauthStore.resolveAccess(token, oauthResource(oauthConfig)),
                  resourceMetadataUrl: resourceMetadataUrl(oauthConfig),
                }
              : {}),
          },
          admittedMcp,
        );
        // Legacy plain-REST shims (`/crawl`, `/apply`, used by non-MCP clients).
        // Always authenticated: HYPERCRAWL_REST_TOKEN (constant-time compare) or
        // any credential the MCP gate accepts. No loopback trust; only
        // HYPERCRAWL_AUTH_DISABLED=1 admits loopback peers, exactly as for /mcp.
        const restToken = process.env.HYPERCRAWL_REST_TOKEN ?? "";
        const legacyAuth = {
          disabled: authDisabled,
          sharedToken: mcpSharedToken,
          restToken,
          resolveApiKey: apiKeyStore ? (key: string) => apiKeyStore.resolveTenant(key) : undefined,
          ...(oauthConfig && oauthStore
            ? { resolveOAuthToken: (token: string) => oauthStore.resolveAccess(token, oauthResource(oauthConfig)) }
            : {}),
        };
        // DNS-rebinding / cross-site guard: Host must name this server and a browser
        // Origin must be one of its hosts.
        const hostGuard = loadHostGuardConfig(process.env, serveOpts.httpHost);
        const sendJson = (res: import("node:http").ServerResponse, status: number, json: unknown): void => {
          res.statusCode = status;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify(json));
        };
        // Tenant-aware REST façade at /v1/* (API-key auth). The key store needs a
        // database; without one, authed routes fail closed (no key can resolve).
        // ONE readiness reporter for both surfaces. The plain /health shim and
        // /v1/health used to be independent constants, so "verify the deploy with
        // GET /health" checked nothing at all; sharing the reporter means the
        // documented deploy check is the same check the façade answers.
        const health = buildHealthReporter({ version: VERSION, profileStorage: () => profileCleanup.lastResult() });
        const restDeps = buildRestFacadeDeps(serveDeps, {
          health,
          ...(pageDatasets ? { pageDatasets } : {}),
          ...(authDisabled ? { authDisabled: true } : {}),
          ...(apiKeyStore
            ? {
                resolveTenant: async (key: string) => {
                  const r = await apiKeyStore.resolveTenant(key);
                  return r ? { tenantId: r.tenantId, permissions: r.permissions } : null;
                },
              }
            : {}),
        });
        restDeps.admit = (tenantId, method, path) => admitRest(quotas, tenantId, method, path);
        const restFacade = createRestFacade(restDeps);
        const bodies = new HttpBodyOwner();
        const oauthHandler = oauthConfig && oauthStore && apiKeyStore
          ? createOAuthHandler(oauthConfig, {
              store: oauthStore,
              resolveApiKey: (key) => apiKeyStore.resolveTenant(key),
              readBody: (req) => bodies.read(req),
            })
          : undefined;
        const requests = new Set<IncomingMessage>();
        lifetime.onStop(() => {
          bodies.stop();
          for (const req of requests) if (!req.complete) req.destroy();
        });
        const httpServer = http.createServer((req, res) => {
          requests.add(req);
          void lifetime.run(async () => {
          if (req.destroyed) return;
          if (!isHealthProbe(req) && !hostAllowed(req, hostGuard)) {
            sendJson(res, 421, { error: "host not allowed (set HYPERCRAWL_PUBLIC_URL or HYPERCRAWL_ALLOWED_HOSTS)" });
            return;
          }
          if (serveConnectPage(req, res)) return;
          // OAuth discovery and sign-in endpoints, unauthenticated by design.
          if (oauthHandler && (await oauthHandler(req, res))) return;
          if (!originAllowed(req, hostGuard)) {
            sendJson(res, 403, { error: "origin not allowed" });
            return;
          }
          // Guided-login live view; the unguessable token in the path is its only credential.
          if ((req.url ?? "").startsWith("/live/") && (await handleLiveRequest(guidedLogin, req, res))) {
            return;
          }
          // Tenant-aware REST façade — API-key auth, per-request tenant.
          if ((req.url ?? "").split("?")[0]?.startsWith("/v1/")) {
            // Coarse key scope (read/run/admin) and multi-tenant fail-closed, before the façade.
            const refusal = await authorizeRestScope(legacyAuth, req);
            if (refusal) {
              sendJson(res, refusal.status, { error: refusal.error });
              return;
            }
            await restFacade(req, res);
            return;
          }
          // Liveness: the process is up. A constant is the whole answer.
          if (req.method === "GET" && req.url === "/healthz") {
            res.statusCode = 200;
            res.setHeader("content-type", "application/json");
            res.end(JSON.stringify({ ok: true, status: "alive" }));
            return;
          }
          // Readiness: can we serve? Same reporter as /v1/health, so the deploy
          // check documented in the README fails when the data path is dead
          // instead of confirming a socket.
          if (req.method === "GET" && req.url === "/health") {
            await health()
              .then((report) => {
                res.statusCode = report.ok ? 200 : 503;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify(report));
              })
              .catch((err: unknown) => {
                res.statusCode = 503;
                res.setHeader("content-type", "application/json");
                res.end(
                  JSON.stringify({
                    ok: false,
                    status: "down",
                    checks: {},
                    detail: err instanceof Error ? err.message : String(err),
                  }),
                );
              });
            return;
          }
          // REST crawl shim: `POST /crawl { url, waitUntil?, actions?, format? }`
          // -> `{ html, markdown }`. Mirrors the hypercrawl_crawl MCP tool but over
          // plain REST so an external client can drive a page
          // (fill/click) and read it back without speaking MCP JSON-RPC.
          if (req.method === "POST" && (req.url === "/crawl" || (req.url ?? "").startsWith("/crawl?"))) {
              try {
                const crawlBody = await bodies.read(req);
                const caller = await authorizeLegacyRest(legacyAuth, req);
                if (!caller) {
                  sendJson(res, 401, { error: "unauthorized" });
                  return;
                }
                const overQuota = await quotas.admitRequest(caller.tenantId ?? serveTenant());
                if (overQuota) {
                  sendQuotaExceeded(res, overQuota);
                  return;
                }
                if (crawlBody && !isJsonContentType(req.headers["content-type"])) {
                  sendJson(res, 415, { error: "request body must be application/json" });
                  return;
                }
                const input = (crawlBody ? JSON.parse(crawlBody) : {}) as {
                  url?: string;
                  waitUntil?: "load" | "domcontentloaded" | "networkidle";
                  actions?: CrawlAction[];
                  format?: "html" | "markdown";
                };
                if (!input.url) {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "url is required" }));
                  return;
                }
                const refusal = await egressRefusal(input.url);
                if (refusal) {
                  sendJson(res, 400, { error: refusal });
                  return;
                }
                const html = await fetchHtml(input.url, {
                  ...(input.waitUntil ? { waitUntil: input.waitUntil } : {}),
                  ...(input.actions ? { actions: input.actions } : {}),
                });
                const { markdown } = extractPageData(html);
                res.statusCode = 200;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify({ html, markdown }));
              } catch (err) {
                if (!res.headersSent) {
                  res.statusCode = err instanceof HttpBodyError ? err.status : 500;
                  res.setHeader("content-type", "application/json");
                }
                const message = err instanceof Error ? err.message : String(err);
                try { res.end(JSON.stringify({ error: message })); } catch { /* already ended */ }
              }
            return;
          }
          // REST apply route: `POST /apply { url, profile, confirm?, context?, backend?, headless?,
          // driver?, storageState?, maxSteps?, maxUsd? }` -> the dry-run PREVIEW (default) or the
          // submission result. Mirrors the hypercrawl_apply MCP tool over plain REST so an
          // external client can execute an application without speaking MCP JSON-RPC.
          // SAFETY: `confirm` is threaded VERBATIM via buildApplyConfig — a real submit fires ONLY
          // on confirm:true; omitted => dry-run. The gate lives in the orchestrator core, not here.
          if (req.method === "POST" && (req.url === "/apply" || (req.url ?? "").startsWith("/apply?"))) {
              try {
                const applyBody = await bodies.read(req);
                const caller = await authorizeLegacyRest(legacyAuth, req);
                if (!caller) {
                  sendJson(res, 401, { error: "unauthorized" });
                  return;
                }
                const overQuota = await quotas.admitRequest(caller.tenantId ?? serveTenant());
                if (overQuota) {
                  sendQuotaExceeded(res, overQuota);
                  return;
                }
                if (applyBody && !isJsonContentType(req.headers["content-type"])) {
                  sendJson(res, 415, { error: "request body must be application/json" });
                  return;
                }
                const input = (applyBody ? JSON.parse(applyBody) : {}) as Partial<
                  Parameters<typeof buildApplyConfig>[0]
                >;
                if (!input.url || typeof input.url !== "string") {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "url is required" }));
                  return;
                }
                if (!input.profile || typeof input.profile !== "object") {
                  res.statusCode = 400;
                  res.setHeader("content-type", "application/json");
                  res.end(JSON.stringify({ error: "profile is required (CreatorProfile { fields, answers? })" }));
                  return;
                }
                const applyRefusal = await egressRefusal(input.url);
                if (applyRefusal) {
                  sendJson(res, 400, { error: applyRefusal });
                  return;
                }
                const result = await defaultExecuteApplication(
                  buildApplyConfig(input as Parameters<typeof buildApplyConfig>[0]),
                );
                res.statusCode = 200;
                res.setHeader("content-type", "application/json");
                res.end(JSON.stringify(compactApplyResult(result)));
              } catch (err) {
                if (!res.headersSent) {
                  res.statusCode = err instanceof HttpBodyError ? err.status : 500;
                  res.setHeader("content-type", "application/json");
                }
                const message = err instanceof Error ? err.message : String(err);
                try { res.end(JSON.stringify({ error: message })); } catch { /* already ended */ }
              }
            return;
          }
          const body = await bodies.read(req);
            if (req.method === "POST" && body && !isJsonContentType(req.headers["content-type"])) {
              sendJson(res, 415, { jsonrpc: "2.0", error: { code: -32600, message: "Content-Type must be application/json" }, id: null });
              return;
            }
            let parsed: unknown;
            try { parsed = body ? JSON.parse(body) : undefined; } catch { parsed = undefined; }
            try {
              await gated(req, res, parsed);
            } catch (err) {
              if (!res.headersSent) {
                res.statusCode = 500;
                res.setHeader("content-type", "application/json");
              }
              const message = err instanceof Error ? err.message : String(err);
              try {
                res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32603, message }, id: null }));
              } catch { /* res may already be ended */ }
            }
          }).catch((error: unknown) => {
            if (!res.headersSent && !res.destroyed) {
              res.statusCode = error instanceof HttpBodyError ? error.status : 503;
              res.setHeader("content-type", "application/json");
              res.end(JSON.stringify({ error: error instanceof HttpBodyError ? error.message : "request unavailable" }));
            }
          }).finally(() => {
            if (req.complete || req.destroyed) { requests.delete(req); return; }
            // Early replies (health/auth failures) can leave an incomplete upload.
            const release = (): void => {
              requests.delete(req);
              req.removeListener("end", release); req.removeListener("close", release);
              req.removeListener("error", release);
            };
            req.once("end", release); req.once("close", release); req.once("error", release);
            req.resume();
          });
        });
        lifetime.onStop(() => new Promise<void>((resolve, reject) => {
          if (!httpServer.listening) { resolve(); return; }
          httpServer.close((error) => error ? reject(error) : resolve());
        }));
        await new Promise<void>((resolve, reject) => {
          const failed = (error: Error): void => { httpServer.removeListener("listening", ready); reject(error); };
          const ready = (): void => { httpServer.removeListener("error", failed); resolve(); };
          httpServer.once("error", failed); httpServer.once("listening", ready);
          httpServer.listen(serveOpts.httpPort, serveOpts.httpHost);
        });
        await startWorkers?.();
        httpServer.on("error", () => {
          process.exitCode = 1;
          void lifetime.stopAndWait().catch(() => console.error("HyperCrawl process shutdown failed"));
        });
        installServeShutdown(lifetime, process, undefined, () => {
          process.exitCode = 1; console.error("HyperCrawl process shutdown failed");
        });
        {
          const origin = `http://${serveOpts.httpHost}:${serveOpts.httpPort}`;
          console.error(`hypercrawl HTTP MCP listening on ${origin}/mcp`);
          console.error(`hypercrawl REST crawl shim on POST ${origin}/crawl (health: GET ${origin}/health)`);
          console.error(`hypercrawl REST apply route on POST ${origin}/apply (dry-run unless confirm:true)`);
        }
        return;
      }
      const server = createServer(serveDeps);
      lifetime.onStop(() => server.close());
      // stdio has no HTTP status: a refused tools/call comes back as a tool error.
      const stdio = new StdioServerTransport();
      await server.connect(quotas.mayLimit ? quotaGatedTransport(stdio, quotas, serveTenant) : stdio);
      await startWorkers?.();
      installServeShutdown(lifetime, process, process.stdin, () => {
        process.exitCode = 1; console.error("HyperCrawl process shutdown failed");
      });
      return;
      } catch (error) {
        try { await lifetime.stopAndWait(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "Serving startup and shutdown failed"); }
        throw error;
      }
    }
    default:
      console.log(usageText());
  }
}

main().catch((err) => {
  console.error(formatCliFailure(err));
  process.exitCode = 1;
});
