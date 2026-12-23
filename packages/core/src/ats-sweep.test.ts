import { describe, it, expect, vi } from "vitest";
import { sweepDomain, sweepDomains, summarize, type SweepFetch } from "./ats-sweep.js";

/**
 * Every case here is a shape that produced a misleading zero in the field. The point of
 * the status enum is that a caller can tell "we looked and it didn't fire" apart from
 * "we never got to look" — so these tests assert the DISTINCTION, not just the count.
 */

const GREENHOUSE_PAGE = `<script src="https://boards.greenhouse.io/embed/job_board/js?for=darkwolf"></script>`;

const GREENHOUSE_BOARD = JSON.stringify({
  jobs: [
    { id: 1, title: "AI Software Engineer", location: { name: "Herndon, VA" } },
    { id: 2, title: "Senior Data Engineer", location: { name: "Herndon, VA" } },
  ],
});

/** Builds a fetcher from a url->response map; anything unmapped 404s. */
function fetcherFor(map: Record<string, { status: number; body: string }>): SweepFetch {
  return async (url: string) => map[url] ?? { status: 404, body: "" };
}

/** A rendered Career Site 2.0 page: titles, the paginator label, the results indicator. */
function cs2Page(titles: string[], first: number, last: number, total: number): string {
  const links = titles
    .map((t, i) => `<a class="job-title-link" href="/careers-home/jobs/${first + i}?lang=en-us"><span itemprop="title">${t}</span></a>`)
    .join("\n");
  return `<h2 id="search-results-indicator"> ${total} results </h2>\n${links}\n<div class="mat-paginator-range-label"> ${first} – ${last} of ${total} </div>`;
}

describe("sweepDomain", () => {
  it("matches when an AI role sits inside a data cluster", async () => {
    const fetch = fetcherFor({
      "https://darkwolf.com/careers": { status: 200, body: GREENHOUSE_PAGE },
      "https://boards-api.greenhouse.io/v1/boards/darkwolf/jobs": {
        status: 200,
        body: GREENHOUSE_BOARD,
      },
    });
    const r = await sweepDomain("darkwolf.com", fetch);
    expect(r.status).toBe("matched");
    expect(r.vendor).toBe("greenhouse");
    expect(r.jobCount).toBe(2);
    expect(r.aiRoles).toEqual(["AI Software Engineer"]);
    expect(r.supportingRoles).toEqual(["Senior Data Engineer"]);
  });

  it("reports no_signal — the only status that means 'not hiring for this'", async () => {
    const board = JSON.stringify({
      jobs: [{ id: 1, title: "Principal Data Analyst" }, { id: 2, title: "Office Manager" }],
    });
    const fetch = fetcherFor({
      "https://acme.com/careers": { status: 200, body: GREENHOUSE_PAGE },
      "https://boards-api.greenhouse.io/v1/boards/darkwolf/jobs": { status: 200, body: board },
    });
    const r = await sweepDomain("acme.com", fetch);
    expect(r.status).toBe("no_signal");
    expect(r.jobCount).toBe(2);
  });

  it("separates 'we never looked' from 'we looked and it did not fire'", async () => {
    const unreachable = await sweepDomain("nowhere.example", fetcherFor({}));
    expect(unreachable.status).toBe("unreachable");
    expect(unreachable.jobCount).toBeUndefined();

    const noAts = await sweepDomain(
      "handrolled.com",
      fetcherFor({
        "https://handrolled.com/careers": {
          status: 200,
          body: "<h1>Careers</h1><p>Email talent@handrolled.com</p>",
        },
      }),
    );
    expect(noAts.status).toBe("no_ats");
  });

  it("flags a vendor whose board token is not on the page", async () => {
    // Greenhouse proven by gh_jid, token proxied away — the MetroStar shape.
    const r = await sweepDomain(
      "metrostar.com",
      fetcherFor({
        "https://metrostar.com/careers": {
          status: 200,
          body: `<a href="/job-post/?gh_jid=7979043003">Principal Systems Architect</a>`,
        },
      }),
    );
    expect(r.status).toBe("vendor_without_token");
    expect(r.vendor).toBe("greenhouse");
    expect(r.note).toMatch(/not on the page/i);
  });

  it("says needs_render for an HTML-only board instead of reporting zero jobs", async () => {
    // The empty-shell shape: the page carries the ADP identifiers, the roles are behind a
    // web component. Reporting 0 here would read as "no openings" — they had 11.
    const r = await sweepDomain(
      "example.com",
      fetcherFor({
        "https://example.com/careers": {
          status: 200,
          body: `<recruitment-current-openings cid="00000000-1111-4222-8333-444444444444" ccid="1234567890123_4"></recruitment-current-openings>`,
        },
      }),
    );
    expect(r.status).toBe("needs_render");
    expect(r.vendor).toBe("adp");
    expect(r.boardUrl).toContain("cid=00000000-1111-4222-8333-444444444444");
    expect(r.jobCount).toBeUndefined();
  });

  it("distinguishes an empty board from a failed parse", async () => {
    // Workable's payload is {name, description, jobs}; a real firm had jobs: [].
    // "We read the board and it is empty" is a finding; "we could not parse it" is not.
    const empty = fetcherFor({
      "https://acme.com/careers": {
        status: 200,
        body: `<a href="https://apply.workable.com/flexion-inc-1">Jobs</a>`,
      },
      "https://apply.workable.com/api/v1/widget/accounts/flexion-inc-1": {
        status: 200,
        body: JSON.stringify({ name: "Flexion Inc", description: "<p>…</p>", jobs: [] }),
      },
    });
    const r = await sweepDomain("acme.com", empty);
    expect(r.status).toBe("empty_board");
    expect(r.jobCount).toBe(0);
  });

  it("calls an unparseable payload 'unreadable', never 'no_signal'", async () => {
    const fetch = fetcherFor({
      "https://acme.com/careers": { status: 200, body: GREENHOUSE_PAGE },
      "https://boards-api.greenhouse.io/v1/boards/darkwolf/jobs": {
        status: 200,
        body: "<html>Not Found</html>",
      },
    });
    const r = await sweepDomain("acme.com", fetch);
    expect(r.status).toBe("unreadable");
    // We could not parse it, so we do not know the count. Reporting 0 here would be a
    // claim we cannot support — and indistinguishable from "not hiring".
    expect(r.jobCount).toBeUndefined();
  });

  it("surfaces a non-200 board as unreadable with the status code", async () => {
    const fetch = fetcherFor({
      "https://acme.com/careers": { status: 200, body: GREENHOUSE_PAGE },
      "https://boards-api.greenhouse.io/v1/boards/darkwolf/jobs": { status: 403, body: "" },
    });
    const r = await sweepDomain("acme.com", fetch);
    expect(r.status).toBe("unreadable");
    expect(r.note).toContain("403");
  });

  it("finds a board that lives on the careers subdomain", async () => {
    // The Teamtailor shape: the apex careers page is marketing, the board is one
    // hostname over. Never leaving the apex reports no_ats for a readable board.
    const fetch = fetcherFor({
      "https://acme.com/careers": { status: 200, body: "<h1>Join us</h1>" },
      "https://careers.acme.com/jobs": { status: 200, body: GREENHOUSE_PAGE },
      "https://boards-api.greenhouse.io/v1/boards/darkwolf/jobs": {
        status: 200,
        body: GREENHOUSE_BOARD,
      },
    });
    const r = await sweepDomain("acme.com", fetch);
    expect(r.status).toBe("matched");
    expect(r.sourceUrl).toBe("https://careers.acme.com/jobs");
  });

  it("keeps looking when the first page names a vendor but no board", async () => {
    // The arcfield.com shape, 2026-09-15: the apex careers page carries only a
    // `www.icims.com` marketing link, and the real portal sits on the careers
    // subdomain. Returning on the first weak hit reported vendor_without_token for a
    // board that was one candidate URL away.
    const fetch = fetcherFor({
      "https://acme.com/careers": {
        status: 200,
        body: `<p>Powered by <a href="https://www.icims.com/">iCIMS</a></p>`,
      },
      "https://careers.acme.com/jobs": {
        status: 200,
        body: `<a href="https://careers-acme1.icims.com/jobs/search?ss=1">Openings</a>`,
      },
      // A Career Site 2.0 tenant: the classic listing URL answers with a redirect stub,
      // and the vanity portal renders ten roles a page.
      "https://careers-acme1.icims.com/jobs/search?ss=1&pr=0&in_iframe=1": {
        status: 200,
        body: `<script>window.top.location.href = 'https:\\/\\/careers.acme.com\\/careers-home\\/jobs';</script>`,
      },
      "https://careers.acme.com/careers-home/jobs?page=1": { status: 200, body: cs2Page(["AI Software Engineer", "Senior Data Engineer"], 1, 2, 3) },
      "https://careers.acme.com/careers-home/jobs?page=2": { status: 200, body: cs2Page(["Data Scientist"], 3, 3, 3) },
    });
    const r = await sweepDomain("acme.com", fetch);
    expect(r.status).toBe("matched");
    expect(r.boardUrl).toBe("https://careers.acme.com/careers-home/jobs");
    expect(r.sourceUrl).toBe("https://careers.acme.com/jobs");
    expect(r.jobCount).toBe(3);
    expect(r.pages).toBe(2);
    expect(r.truncated).toBeUndefined();
  });

  it("pages an iCIMS board until a page adds nothing", async () => {
    const card = (id: string, title: string) =>
      `<li class="iCIMS_JobCardItem"><div class="col-xs-12 title"><a href="https://careers-acme.icims.com/jobs/${id}/x/job?in_iframe=1" class="iCIMS_Anchor" title="${id} - ${title}"><h3>${title}</h3></a></div></li>`;
    const shell = (cards: string) =>
      `<div class="iCIMS_MainWrapper"><div class="iCIMS_JobsTable"><ul>${cards}</ul></div></div>`;
    const base = "https://careers-acme.icims.com/jobs/search?ss=1";
    const fetch = fetcherFor({
      "https://acme.com/careers": {
        status: 200,
        body: `<a href="https://careers-acme.icims.com/jobs/search?ss=1">Jobs</a>`,
      },
      [`${base}&pr=0&in_iframe=1`]: {
        status: 200,
        body: shell(card("1", "AI Software Engineer") + card("2", "Senior Data Engineer")),
      },
      [`${base}&pr=1&in_iframe=1`]: { status: 200, body: shell(card("3", "Data Scientist")) },
      [`${base}&pr=2&in_iframe=1`]: { status: 200, body: shell("") },
    });
    const r = await sweepDomain("acme.com", fetch);
    // Reading page 0 alone would have said 2 roles. Peraton's board was 31 pages.
    expect(r.status).toBe("matched");
    expect(r.jobCount).toBe(3);
    expect(r.pages).toBe(3);
  });

  it("reads an empty iCIMS shell as empty_board, and a wrapper as unreadable", async () => {
    const shell = `<div class="iCIMS_MainWrapper"><div class="iCIMS_JobsTable"><ul></ul></div></div>`;
    const careers = {
      status: 200,
      body: `<a href="https://careers-acme.icims.com/jobs/search?ss=1">Jobs</a>`,
    };
    const board = "https://careers-acme.icims.com/jobs/search?ss=1&pr=0&in_iframe=1";
    const empty = await sweepDomain(
      "acme.com",
      fetcherFor({ "https://acme.com/careers": careers, [board]: { status: 200, body: shell } }),
    );
    expect(empty.status).toBe("empty_board");
    // The branded wrapper (what a RENDER of this URL returns) has no cards and no shell.
    const wrapped = await sweepDomain(
      "acme.com",
      fetcherFor({
        "https://acme.com/careers": careers,
        [board]: { status: 200, body: `<h1>Acme Careers</h1><iframe src="${board}"></iframe>` },
      }),
    );
    expect(wrapped.status).toBe("unreadable");
  });

  it("keeps needs_render when the redirected portal does not render as a job list", async () => {
    const r = await sweepDomain(
      "acme.com",
      fetcherFor({
        "https://acme.com/careers": {
          status: 200,
          body: `<a href="https://careers-acme1.icims.com/jobs/search?ss=1">Openings</a>`,
        },
        "https://careers-acme1.icims.com/jobs/search?ss=1&pr=0&in_iframe=1": {
          status: 200,
          body: `<script>window.top.location.href = 'https:\\/\\/careers.acme.com\\/careers-home\\/jobs';</script>`,
        },
        // Whatever this is, it is not the portal: an honest needs_render beats a zero.
        "https://careers.acme.com/careers-home/jobs?page=1": { status: 200, body: `<h1>Just a moment...</h1>` },
      }),
    );
    expect(r.status).toBe("needs_render");
    expect(r.boardUrl).toBe("https://careers.acme.com/careers-home/jobs");
  });

  it("reads a zero-result Career Site portal as empty_board", async () => {
    const r = await sweepDomain(
      "acme.com",
      fetcherFor({
        "https://acme.com/careers": {
          status: 200,
          body: `<a href="https://careers-acme1.icims.com/jobs/search?ss=1">Openings</a>`,
        },
        "https://careers-acme1.icims.com/jobs/search?ss=1&pr=0&in_iframe=1": {
          status: 200,
          body: `<script>window.top.location.href = 'https:\\/\\/careers.acme.com\\/careers-home\\/jobs';</script>`,
        },
        "https://careers.acme.com/careers-home/jobs?page=1": { status: 200, body: cs2Page([], 0, 0, 0) },
      }),
    );
    expect(r.status).toBe("empty_board");
    expect(r.jobCount).toBe(0);
  });

  it("falls back to the weak hit when nothing stronger exists", async () => {
    // Still a real finding: an iCIMS shop whose portal this site never names.
    const r = await sweepDomain(
      "acme.com",
      fetcherFor({
        "https://acme.com/careers": {
          status: 200,
          body: `<p>Powered by <a href="https://www.icims.com/">iCIMS</a></p>`,
        },
      }),
    );
    expect(r.status).toBe("vendor_without_token");
    expect(r.vendor).toBe("icims");
  });

  it("reports blocked, not no_ats, when a bot challenge answers", async () => {
    // A challenge is a 200 with plausible HTML. Calling it "no ATS" inverts the
    // conclusion: we were turned away, not told the firm has no board.
    const fetch = fetcherFor({
      "https://walled.com/careers": {
        status: 200,
        body: "<html><head><title>Just a moment...</title></head><body>Checking your browser before accessing. cf-browser-verification</body></html>",
      },
    });
    const r = await sweepDomain("walled.com", fetch);
    expect(r.status).toBe("blocked");
    expect(r.note).toMatch(/challenge/i);
  });

  it("survives a fetch that throws and keeps trying later paths", async () => {
    const fetch: SweepFetch = async (url) => {
      // Order matters: the board URL also ends in "/jobs".
      if (url.includes("boards-api")) return { status: 200, body: GREENHOUSE_BOARD };
      if (url.endsWith("/careers")) throw new Error("ECONNRESET");
      if (url.endsWith("/jobs")) return { status: 200, body: GREENHOUSE_PAGE };
      return { status: 404, body: "" };
    };
    const r = await sweepDomain("flaky.com", fetch);
    expect(r.status).toBe("matched");
  });
});

describe("sweepDomains", () => {
  it("is sequential by default — one request in flight at a time", async () => {
    let inFlight = 0;
    let peak = 0;
    const fetch: SweepFetch = async (url) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((r) => setTimeout(r, 1));
      inFlight -= 1;
      return url.endsWith("/careers")
        ? { status: 200, body: GREENHOUSE_PAGE }
        : { status: 200, body: GREENHOUSE_BOARD };
    };
    await sweepDomains(["a.com", "b.com", "c.com"], fetch);
    // Concurrency is what took the crawler host down; the default must stay 1.
    expect(peak).toBe(1);
  });

  it("streams each result through onResult as it lands", async () => {
    const onResult = vi.fn();
    await sweepDomains(["a.com", "b.com"], fetcherFor({}), { onResult });
    expect(onResult).toHaveBeenCalledTimes(2);
  });

  it("summarizes counts by status", async () => {
    const results = await sweepDomains(["a.com", "b.com"], fetcherFor({}));
    expect(summarize(results)).toMatchObject({ unreachable: 2, matched: 0 });
  });
});
