/**
 * @hypercrawl/core — ats.ts
 *
 * Applicant-tracking-system adapters: identify which ATS a company's careers page
 * is built on, then turn that into the one URL that lists every open role.
 *
 * WHY THIS EXISTS — measured while sourcing hiring signals on 2026-09-14. A careers
 * page is almost never the job board. Three failure modes showed up in a single run,
 * and each one silently produces a WRONG ANSWER rather than an error:
 *
 *  1. **The page renders an empty board.** One firm's careers page shows a "Job Board"
 *     heading and zero listings, because the listings live inside an ADP Workforce Now
 *     web component. The cid/ccId sit in the HTML; the roles do not. Reading the page
 *     yields nothing and looks like "no open roles" — they had eleven.
 *  2. **The page shows a marketing subset.** MetroStar's careers page exposes 4 job
 *     links; its Greenhouse board has 152. Scraping the page and counting is not
 *     "fewer results", it is a different number with no relationship to the truth.
 *  3. **The token is not on the page at all.** MetroStar proxies job posts through
 *     `metrostar.com/job-post/?gh_jid=...`, so the Greenhouse board token never appears
 *     even though `gh_jid` proves Greenhouse is behind it.
 *
 * So detection returns a vendor even when it cannot return a token — `gh_jid` alone is
 * a real, useful finding ("Greenhouse, token unknown") and callers can act on it. The
 * alternative, guessing the token from the company name, was tried against 40+ boards
 * and resolved none; every 404 was indistinguishable from "this firm has no openings".
 *
 * DOMAIN-ANCHORED MATCHING IS LOAD-BEARING, not stylistic. An earlier pass scanned for
 * the bare substring `lever` and reported a company as a Lever shop on the strength of
 * the sentence "We leverage technology". Every rule here matches a vendor DOMAIN, and
 * {@link detectAts} is regression-tested against that exact prose.
 */

/** Applicant-tracking systems we can recognize. */
export type AtsVendor =
  | "greenhouse"
  | "lever"
  | "ashby"
  | "workday"
  | "icims"
  | "workable"
  | "smartrecruiters"
  | "teamtailor"
  | "applicantpro"
  | "adp"
  | "bamboohr"
  | "recruitee"
  | "jazzhr"
  | "unknown";

/** One open role, normalized across vendors. */
export interface AtsJob {
  title: string;
  location?: string;
  url?: string;
  /** ISO-8601 when the vendor exposes one. Many expose only an update time. */
  postedAt?: string;
  id?: string;
}

export interface AtsDetection {
  vendor: AtsVendor;
  /**
   * The board identifier the vendor's API keys on: Greenhouse board token, Lever
   * handle, Ashby board name, ADP `cid`, Workday tenant. Absent when the page proves
   * the vendor without naming the board — see `gh_jid` above. Absence is a finding,
   * not a failure.
   */
  token?: string;
  /**
   * Vendor-specific extras: ADP `ccId`, Workday `site`/`dc`, Teamtailor careers host,
   * iCIMS `host` (the portal hostname exactly as found — not reconstructable from
   * `token`).
   */
  params?: Record<string, string>;
  /** The matched substrings, so a caller can show its work. */
  signals: string[];
}

interface Rule {
  vendor: AtsVendor;
  /**
   * Domain-anchored patterns. Group 1, when present, is the board token.
   * NEVER add a bare vendor word here; see the module header.
   */
  patterns: RegExp[];
}

/**
 * Ordered most-specific first: a Workday URL also contains the tenant, and an ADP
 * component also contains a cid, so a looser rule must not claim the page first.
 */
const RULES: Rule[] = [
  {
    vendor: "greenhouse",
    // Most specific first. The embed-script and API forms both contain the literal
    // path segment `embed`/`v1`, so the general board-URL rule below would otherwise
    // capture that segment as the token and the denylist would throw it away.
    patterns: [
      /greenhouse\.io\/embed\/job_board\/js\?for=([a-z0-9_-]+)/i,
      /boards-api\.greenhouse\.io\/v1\/boards\/([a-z0-9_-]+)/i,
      /(?:job-boards|boards)\.greenhouse\.io\/(?:embed\/job_board\?for=)?([a-z0-9_-]+)/i,
      // Vendor without token: the company proxies job posts through its own domain.
      /\bgh_jid=\d+/i,
    ],
  },
  {
    vendor: "lever",
    patterns: [
      /jobs\.lever\.co\/([a-z0-9_-]+)/i,
      /api\.lever\.co\/v0\/postings\/([a-z0-9_-]+)/i,
    ],
  },
  {
    vendor: "ashby",
    patterns: [
      /jobs\.ashbyhq\.com\/([a-z0-9_-]+)/i,
      /api\.ashbyhq\.com\/posting-api\/job-board\/([a-z0-9_-]+)/i,
    ],
  },
  {
    vendor: "workday",
    patterns: [/([a-z0-9-]+)\.(wd\d+)\.myworkdayjobs\.com\/(?:en-US\/)?([a-z0-9_-]+)/i],
  },
  {
    vendor: "adp",
    patterns: [
      /<recruitment-current-openings[^>]*\bcid="([0-9a-f-]{8,})"/i,
      /workforcenow\.adp\.com\/mascsr\/default\/mdf\/recruitment\/recruitment\.html\?cid=([0-9a-f-]{8,})/i,
    ],
  },
  { vendor: "teamtailor", patterns: [/teamtailor-cdn\.com/i, /\.teamtailor\.com/i] },
  { vendor: "applicantpro", patterns: [/([a-z0-9-]+)\.applicantpro\.com/i] },
  { vendor: "icims", patterns: [/\b([a-z0-9][a-z0-9-]*)\.icims\.com/i] },
  { vendor: "workable", patterns: [/apply\.workable\.com\/([a-z0-9_-]+)/i] },
  {
    vendor: "smartrecruiters",
    patterns: [
      /careers\.smartrecruiters\.com\/([a-z0-9_-]+)/i,
      /api\.smartrecruiters\.com\/v1\/companies\/([a-z0-9_-]+)/i,
    ],
  },
  { vendor: "bamboohr", patterns: [/([a-z0-9-]+)\.bamboohr\.com/i] },
  { vendor: "recruitee", patterns: [/([a-z0-9-]+)\.recruitee\.com/i] },
  { vendor: "jazzhr", patterns: [/([a-z0-9-]+)\.applytojob\.com/i] },
];

/**
 * Labels that are never a board name — vendor marketing and asset hosts.
 *
 * The trailing `\d*` is the point. This was a Set of bare words, so `cdn` and `static`
 * were caught but `cdn02` was not: valiantsolutions.com serves `cdn02.icims.com` and
 * `images.icims.com` next to its real portal, and whichever host appeared first in the
 * HTML became the board name. A page listing its CDN first resolved to a board called
 * `cdn02` — a plausible-looking token for a board that cannot exist.
 */
const DENY_LABEL =
  /^(?:www|api|app|assets|cdn|static|img|images|media|files|content|secure|jobs|careers|embed)\d*$/i;

/** True when a captured label is an asset or marketing host rather than a board name. */
function isDenylistedToken(token: string): boolean {
  return DENY_LABEL.test(token);
}

/**
 * Identify the ATS behind a careers page.
 *
 * `html` is the raw page source. Pass `pageUrl` when you have it: Teamtailor and
 * similar host the real board on a `careers.<domain>` subdomain, and the domain is
 * needed to build the listing URL.
 *
 * Returns `vendor: "unknown"` when nothing matches — which is a genuine answer, since
 * plenty of firms hand-roll a careers page with no ATS behind it.
 */
export function detectAts(html: string, pageUrl?: string): AtsDetection {
  for (const rule of RULES) {
    for (const pattern of rule.patterns) {
      const m = html.match(pattern);
      if (!m) continue;

      const signals = [m[0]];
      const params: Record<string, string> = {};
      let token: string | undefined = m[1];

      if (rule.vendor === "workday") {
        // tenant.wdN.myworkdayjobs.com/<site> — all three parts build the URL.
        if (m[2]) params.dc = m[2];
        if (m[3]) params.site = m[3];
      }

      if (rule.vendor === "adp") {
        const cc = html.match(/\bccid="([^"]+)"/i) ?? html.match(/[?&]ccId=([^&"\s]+)/i);
        if (cc?.[1]) params.ccId = cc[1];
      }

      if (rule.vendor === "icims") {
        // One page routinely carries several *.icims.com hosts: the real portal, asset
        // hosts, and secondary portals under their own prefix (`hotjobs-`,
        // `austincareers-`, `intcareers-`, all observed 2026-09-15). The old code took
        // whichever matched first and stripped `careers-` to a token, so the host had to
        // be rebuilt as `careers-<token>` downstream — wrong twice over: the tenant is
        // not derivable from the company domain (arcfield.com runs `careers-arcfield1`),
        // and a secondary portal's prefix is not `careers-` at all. Keep the host
        // verbatim and expose the tenant separately.
        const labels = [...html.matchAll(/\b([a-z0-9][a-z0-9-]*)\.icims\.com/gi)]
          .map((x) => x[1] as string)
          .filter((l) => !isDenylistedToken(l));
        const chosen = labels.find((l) => /^careers-/i.test(l)) ?? labels[0];
        if (chosen) {
          params.host = `${chosen}.icims.com`;
          token = chosen.replace(/^careers-/i, "");
          signals[0] = params.host;
        } else {
          // Only asset or marketing hosts. The vendor is still a real finding — a
          // `www.icims.com` link means an iCIMS shop whose portal is elsewhere — so
          // report the vendor with no token rather than discarding the detection.
          token = undefined;
        }
      }

      if (rule.vendor === "teamtailor") {
        const host = careersHostFor(html, pageUrl);
        if (host) {
          params.careersHost = host;
          token = host.split(".")[0];
        }
      }

      if (token && isDenylistedToken(token)) token = undefined;

      return {
        vendor: rule.vendor,
        ...(token ? { token } : {}),
        ...(Object.keys(params).length > 0 ? { params } : {}),
        signals,
      };
    }
  }
  return { vendor: "unknown", signals: [] };
}

/** Find the careers subdomain a Teamtailor-style board lives on. */
function careersHostFor(html: string, pageUrl?: string): string | undefined {
  const inPage = html.match(/https?:\/\/(careers\.[a-z0-9.-]+)/i);
  if (inPage?.[1]) return inPage[1].toLowerCase();
  if (!pageUrl) return undefined;
  try {
    const host = new URL(pageUrl).hostname.replace(/^www\./, "");
    return `careers.${host}`;
  } catch {
    return undefined;
  }
}

/**
 * The single URL that lists every open role for a detected board, or null when the
 * vendor needs an identifier we do not have.
 *
 * Prefer these over rendering the careers page: they are complete (the page is not),
 * they are JSON or RSS (no browser needed), and they are roughly 20x faster — the
 * Greenhouse API answered in 1.1s against 22.7s to render the HTML board.
 */
export function jobsEndpoint(d: AtsDetection): string | null {
  const { vendor, token, params } = d;
  if (!token) return null;
  switch (vendor) {
    case "greenhouse":
      return `https://boards-api.greenhouse.io/v1/boards/${token}/jobs`;
    case "lever":
      return `https://api.lever.co/v0/postings/${token}?mode=json`;
    case "ashby":
      return `https://api.ashbyhq.com/posting-api/job-board/${token}`;
    case "icims":
      // The classic iCIMS listing is server-rendered HTML at `in_iframe=1`, and it must
      // be fetched WITHOUT a browser. The page carries a frame-buster: loaded top-level
      // it redirects to a branded wrapper whose listing sits in an <iframe> the renderer
      // never returns. Plain HTTP gets the cards; a render gets the wrapper. Twenty cards
      // a page, paginated with `pr=` — see `pageUrl`.
      return `https://${params?.host ?? `careers-${token}.icims.com`}/jobs/search?ss=1&pr=0&in_iframe=1`;
    case "workable":
      return `https://apply.workable.com/api/v1/widget/accounts/${token}`;
    case "smartrecruiters":
      return `https://api.smartrecruiters.com/v1/companies/${token}/postings`;
    case "recruitee":
      return `https://${token}.recruitee.com/api/offers/`;
    case "teamtailor":
      return `https://${params?.careersHost ?? `careers.${token}`}/jobs.rss`;
    case "applicantpro":
      return `https://${token}.applicantpro.com/jobs/`;
    case "jazzhr":
      return `https://${token}.applytojob.com/apply/`;
    case "bamboohr":
      return `https://${token}.bamboohr.com/careers/list`;
    case "adp":
      return params?.ccId
        ? `https://workforcenow.adp.com/mascsr/default/mdf/recruitment/recruitment.html?cid=${token}&ccId=${params.ccId}&lang=en_US`
        : null;
    case "workday":
      return params?.dc && params?.site
        ? `https://${token}.${params.dc}.myworkdayjobs.com/wday/cxs/${token}/${params.site}/jobs`
        : null;
    default:
      return null;
  }
}

/**
 * The URL of page `page` (0-based) of a board, for vendors that paginate; null for the
 * JSON APIs, which return everything at once. iCIMS serves twenty cards a page — Peraton's
 * board was 31 pages on 2026-09-15, and reading page 0 alone reports 20 roles for a
 * company with 1,459.
 */
export function pageUrl(vendor: AtsVendor, boardUrl: string, page: number): string | null {
  if (vendor !== "icims") return null;
  return /[?&]pr=\d+/.test(boardUrl)
    ? boardUrl.replace(/([?&])pr=\d+/, `$1pr=${page}`)
    : `${boardUrl}${boardUrl.includes("?") ? "&" : "?"}pr=${page}`;
}

/**
 * When a machine fetch answers with something that is not the board but says where the
 * board is, return that URL so the sweep reports `needs_render` there rather than
 * `unreadable`. iCIMS tenants on Career Site 2.0 answer the classic listing URL with a
 * 159-byte stub whose only content is `window.top.location.href = '<vanity url>'`:
 * arcfield.com's board lives at careers.arcfield.com/careers-home/jobs, reachable only by
 * rendering, and that stub is the one place the hostname is written down.
 */
export function renderFallback(vendor: AtsVendor, payload: string): string | null {
  if (vendor !== "icims") return null;
  const m = payload.match(/window\.top\.location\.href\s*=\s*['"]([^'"]+)['"]/i);
  return m?.[1] ? m[1].replace(/\\\//g, "/") : null;
}

/**
 * iCIMS Career Site 2.0 — the newer portal behind `renderFallback`'s redirect. An Angular
 * SPA: the classic endpoint is a stub, an unrendered fetch of the portal is a shell, and the
 * list only exists after render. Ten roles a page, paged with `?page=N` (1-based) on the
 * vanity host (careers.arcfield.com, 2026-09-15: `1 – 10 of 170`). One browser render per
 * page, so a 170-role board is 17 renders — read the cost before raising any cap.
 */
export function careerSitePageUrl(portalUrl: string, page: number): string {
  return /[?&]page=\d+/.test(portalUrl)
    ? portalUrl.replace(/([?&])page=\d+/, `$1page=${page}`)
    : `${portalUrl}${portalUrl.includes("?") ? "&" : "?"}page=${page}`;
}

export interface CareerSitePage {
  ok: boolean;
  jobs: AtsJob[];
  /** Site-reported total, from the results indicator or the paginator label. */
  total?: number;
  /** Index of the last role on this page, from the paginator label — the stop signal. */
  last?: number;
}

/**
 * Parse one rendered Career Site 2.0 page. Titles come from `a.job-title-link`; the
 * "Read More" anchor points at the same job and is skipped. `ok: false` means this is not
 * the portal (no title links, no results indicator, no paginator) — never "no roles".
 */
export function parseCareerSite(html: string): CareerSitePage {
  const jobs: AtsJob[] = [];
  const seen = new Set<string>();
  const anchors = html.matchAll(
    /<a\b[^>]*class="[^"]*\bjob-title-link\b[^"]*"[^>]*href="([^"]*\/jobs\/(\d+)[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi,
  );
  for (const m of anchors) {
    const [, href, id, inner] = m;
    if (!id || seen.has(id)) continue;
    const title = decodeEntities((inner ?? "").replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
    if (!title) continue;
    seen.add(id);
    // Location is opportunistic: schema.org markup near the title when the tenant emits it.
    const after = html.slice(m.index ?? 0, (m.index ?? 0) + 2500);
    const loc = after.match(/itemprop="(?:jobLocation|address|addressLocality)"[^>]*>\s*([^<]{2,80})/i)?.[1];
    jobs.push({ title, id, ...(href ? { url: href } : {}), ...(loc ? { location: decodeEntities(loc.trim()) } : {}) });
  }
  const range = html.match(/mat-paginator-range-label[^>]*>\s*(\d+)\s*[–-]\s*(\d+)\s*of\s*(\d+)/i);
  const indicator = html.match(/id="search-results-indicator"[^>]*>\s*(\d+)\s*results?/i);
  const total = range?.[3] !== undefined ? Number(range[3]) : indicator?.[1] !== undefined ? Number(indicator[1]) : undefined;
  const last = range?.[2] !== undefined ? Number(range[2]) : undefined;
  if (jobs.length === 0 && total === undefined) return { ok: false, jobs: [] };
  return { ok: true, jobs, ...(total !== undefined ? { total } : {}), ...(last !== undefined ? { last } : {}) };
}

/**
 * Board URLs that are fetched with plain HTTP rather than rendered. This is where the
 * Workable JSON bug lived: core promoted a vendor to machine-readable but the CLI's copy
 * of this rule did not know its endpoint, so the JSON went through the renderer and came
 * back wrapped in <pre>. Keeping the rule beside `jobsEndpoint` means a new endpoint and
 * its routing change in one place. The iCIMS entry is load-bearing in the other direction:
 * rendering that URL runs the frame-buster and returns the wrapper (see `jobsEndpoint`).
 */
export function isMachineEndpoint(url: string): boolean {
  return /boards-api\.greenhouse\.io|api\.lever\.co|api\.ashbyhq\.com|api\.smartrecruiters\.com|apply\.workable\.com\/api|\.recruitee\.com\/api|\/jobs\.rss(?:$|\?)|[a-z0-9-]+\.icims\.com\/jobs\/search/i.test(
    url,
  );
}

/**
 * Normalize a vendor's listing payload into {@link AtsJob}s.
 *
 * Unparseable input returns `[]` rather than throwing: a caller sweeping hundreds of
 * boards should record "nothing readable here" and keep going. Callers that need to
 * tell empty-board from parse-failure should check the HTTP status themselves — an
 * empty array here deliberately does not distinguish them.
 */
export function parseJobs(vendor: AtsVendor, payload: string): AtsJob[] {
  return parseBoard(vendor, payload).jobs;
}

/**
 * Like {@link parseJobs}, but says whether the payload was UNDERSTOOD.
 *
 * `{ ok: true, jobs: [] }` is a board we read that has no open roles — a real finding.
 * `{ ok: false, jobs: [] }` is a payload we could not make sense of. Collapsing those
 * two into an empty array is what makes "not hiring" and "our parser broke" look
 * identical, so callers that report to a human should use this.
 */
export function parseBoard(vendor: AtsVendor, payload: string): { ok: boolean; jobs: AtsJob[] } {
  const jobs = parseInner(vendor, payload);
  if (jobs === null) return { ok: false, jobs: [] };
  return { ok: true, jobs };
}

/** Returns null when the payload could not be understood at all. */
function parseInner(vendor: AtsVendor, payload: string): AtsJob[] | null {
  try {
    switch (vendor) {
      case "greenhouse":
        return asArray(JSON.parse(payload).jobs).map((j) => ({
          title: String(j.title ?? ""),
          location: j.location?.name,
          url: j.absolute_url,
          postedAt: j.updated_at ?? j.first_published,
          id: j.id != null ? String(j.id) : undefined,
        }));
      case "lever":
        return asArray(JSON.parse(payload)).map((j) => ({
          title: String(j.text ?? ""),
          location: j.categories?.location,
          url: j.hostedUrl,
          postedAt: j.createdAt ? new Date(j.createdAt).toISOString() : undefined,
          id: j.id,
        }));
      case "ashby":
        return asArray(JSON.parse(payload).jobs).map((j) => ({
          title: String(j.title ?? ""),
          location: j.location,
          url: j.jobUrl,
          postedAt: j.publishedAt,
          id: j.id,
        }));
      case "smartrecruiters":
        return asArray(JSON.parse(payload).content).map((j) => ({
          title: String(j.name ?? ""),
          location: j.location?.city,
          postedAt: j.releasedDate,
          id: j.id,
        }));
      case "recruitee":
        return asArray(JSON.parse(payload).offers).map((j) => ({
          title: String(j.title ?? ""),
          location: j.location,
          url: j.careers_url,
          postedAt: j.published_at,
          id: j.id != null ? String(j.id) : undefined,
        }));
      case "workable":
        return asArray(JSON.parse(payload).jobs).map((j) => ({
          title: String(j.title ?? ""),
          location: j.location?.city ?? j.location?.location,
          url: j.url ?? j.application_url,
          postedAt: j.published_on ?? j.created_at,
          id: j.shortcode ?? (j.id != null ? String(j.id) : undefined),
        }));
      case "teamtailor":
        return parseRss(payload);
      case "icims":
        return parseIcims(payload);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

function asArray(v: unknown): Array<Record<string, any>> {
  return Array.isArray(v) ? (v as Array<Record<string, any>>) : [];
}

/**
 * The classic iCIMS listing: one `<li class="iCIMS_JobCardItem">` per role, the title
 * carried twice — as the anchor's `title="<req> - <Title>"` and as an <h3> beside a
 * visually-hidden "Title" label that leaks into any text extraction. The attribute is the
 * clean source. Location is per tenant: some cards carry a "Job Locations" field, cvpcorp's
 * carry only ID and title, so it is read when present and never required.
 *
 * Returns `[]` for the search shell with no cards (a board we read that is empty) and
 * `null` when the payload is not the listing at all — the Career Site 2.0 redirect stub,
 * or a branded wrapper — so the sweep never reports either as "no open roles".
 */
function parseIcims(html: string): AtsJob[] | null {
  const cards = html.match(/<li class="iCIMS_JobCardItem">[\s\S]*?<\/li>/gi) ?? [];
  if (cards.length === 0) {
    return /iCIMS_(?:MainWrapper|JobsTable|SearchResultsHeader)/.test(html) ? [] : null;
  }
  const jobs: AtsJob[] = [];
  for (const card of cards) {
    const anchor = card.match(/<a\b([^>]*class="iCIMS_Anchor"[^>]*)>/i)?.[1];
    if (!anchor) continue;
    const [, req, title] = anchor.match(/title="(\d+)\s*-\s*([^"]+)"/i) ?? [];
    if (!req || !title) continue;
    const href = anchor.match(/href="([^"]+)"/i)?.[1];
    const loc = card.match(/Job Locations?<\/[^>]+>\s*(?:<dd[^>]*>|<span[^>]*>)?\s*([^<]{2,80})/i)?.[1];
    jobs.push({
      title: decodeEntities(title.trim()),
      id: req,
      ...(href ? { url: decodeEntities(href) } : {}),
      ...(loc ? { location: decodeEntities(loc.trim()) } : {}),
    });
  }
  return jobs;
}

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)));
}

/** Teamtailor (and several others) publish the board as an RSS feed. */
function parseRss(xml: string): AtsJob[] {
  const items = xml.match(/<item[\s\S]*?<\/item>/gi) ?? [];
  return items.map((item) => ({
    title: tag(item, "title") ?? "",
    url: tag(item, "link"),
    postedAt: tag(item, "pubDate"),
  }));
}

function tag(xml: string, name: string): string | undefined {
  const m = xml.match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`, "i"));
  const body = m?.[1];
  if (body === undefined) return undefined;
  return body.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
}

/**
 * Does this board match the hiring fingerprint — an AI-platform requisition sitting inside
 * a cluster of senior data/engineering roles?
 *
 * The tell was never "hires AI people". It was
 * an AI-platform req alongside data engineering and systems architecture, staffed
 * exclusively at principal/senior level. A lone "software engineer" matches half the
 * economy, so the combination is the signal and is what this returns.
 */
export function matchesHiringFingerprint(jobs: AtsJob[]): {
  matches: boolean;
  aiRoles: string[];
  supportingRoles: string[];
} {
  const AI =
    /\b(ai|ml)\b|artificial intelligence|machine learning|\bllm\b|genai|generative ai|\brag\b/i;
  // Go-to-market and people titles carry the word "AI" without building anything: cvpcorp's
  // "Federal AI Sales Executive" fired the AI leg on 2026-09-15 beside one data engineer
  // and reported a match at a firm with no AI builder open. An AI seller or
  // evangelist may be a signal of a different kind, but it is not the platform requisition
  // this fingerprint exists to find, so it never satisfies the AI leg. Support roles are
  // not filtered — no data-engineer title is a sales title.
  const GTM =
    /\bsales\b|marketing|account (?:executive|manager|director)|business development|\bbd\b|evangelist|\bgrowth\b|partnerships?|customer success|pre-?sales|recruit|talent acquisition|sourcer/i;
  // Test and QA seats sit next to an AI platform without building it. arcfield.com matched
  // on "Integration & Test Automation Engineer (AI Platform)" beside two data scientists
  // (2026-09-15) — a verification role on something already built, the opposite of the
  // requisition this fingerprint looks for. Word-bounded so "Latest" does not trip it.
  const QA = /\btests?\b|testing|\bqa\b|quality (?:assurance|engineer)|\bsdet\b/i;
  const SUPPORT =
    /data engineer|data scientist|data architect|\betl\b|analytics engineer|systems? architect|data platform/i;
  const aiRoles = jobs
    .map((j) => j.title)
    .filter((t) => AI.test(t) && !GTM.test(t) && !QA.test(t));
  const supportingRoles = jobs.map((j) => j.title).filter((t) => SUPPORT.test(t));
  return {
    matches: aiRoles.length > 0 && supportingRoles.length > 0,
    aiRoles,
    supportingRoles,
  };
}
