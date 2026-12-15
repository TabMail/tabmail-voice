// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at https://mozilla.org/MPL/2.0/.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { ToolArgumentError } from "../../../../src/core/agent/connectors/contract.js";
import { liveWebFetch, type WebFetch, WebOpenTool, WebPageReader, WebReadError, WebReadTool, type WebResponse, webConnector, webURL } from "../../../../src/core/agent/connectors/web.js";
import * as config from "../../../../src/core/config.js";
import { CancellationError } from "../../../../src/core/util/timeout.js";
import { bundledEngine } from "../../../../src/core/privacyFilter/loop.js";
import { roundOutput, testRecorder, toolSettings } from "../../../support/stubs.js";

/** The web as `web_read` reads it (ADR-DESK-030, from the add-on's `web_read.js` and the Swift
 * `WebToolsTests`): through a fake fetch, and `liveWebFetch` against a server on this computer. No
 * test reaches the network. */

const signal = new AbortController().signal;
const encoder = new TextEncoder();
// The privacy filter's caps on a page, the same in every app.
const sources = bundledEngine().config.toolSources;

/** Answers each URL from `pages` (404 for any other), as much of its body as asked for, recording every request. */
class FakeWeb {
  readonly pages = new Map<string, Partial<WebResponse> | Error>();
  readonly requests: { url: string; headers: Record<string, string>; timeout: number; maxBytes: number; signal: AbortSignal }[] = [];

  readonly fetch: WebFetch = async (url, headers, timeout, maxBytes, signal) => {
    this.requests.push({ url, headers, timeout, maxBytes, signal });
    const page = this.pages.get(url);
    if (page instanceof Error) throw page;
    const body = page?.body ?? new Uint8Array();
    return { status: 404, statusText: "Not Found", contentType: null, ...page, body: body.subarray(0, maxBytes), cut: body.length > maxBytes };
  };

  page(url: string, text: string, contentType: string | null = "text/plain"): void {
    this.pages.set(url, { status: 200, statusText: "OK", contentType, body: encoder.encode(text) });
  }
}

let web: FakeWeb;
let reader: WebPageReader;

/** Plain words, `length` UTF-16 units of them. */
function filler(length: number): string {
  return "x ".repeat(Math.floor(length / 2)) + (length % 2 === 1 ? " " : "");
}

/** The page at `url` as the model reads it: the reader's output, its round filtered as the agent loop filters it. */
async function read(url: string): Promise<string> {
  const recorder = testRecorder();
  return roundOutput(await reader.read(new URL(url), signal, recorder), recorder);
}

beforeEach(() => {
  web = new FakeWeb();
  reader = new WebPageReader(web.fetch);
});

describe("the connector", () => {
  test("Web has web_read and web_open, and neither asks", () => {
    const tools = webConnector.tools({ webFetch: web.fetch, webOpener: { open: async () => {} } });

    expect(tools.map((tool) => [tool.name, tool.connector])).toEqual([
      ["web_read", "web"],
      ["web_open", "web"],
    ]);
    expect(tools.map((tool) => tool.confirmation({ url: "https://example.com/" }, new AbortController().signal, toolSettings))).toEqual([null, null]);
  });
});

describe("a web URL", () => {
  test.each(["https://example.com/page?q=1#top", "http://example.com:8080/", " HTTPS://Example.com/a "])("%j is one", (text) => {
    expect(webURL({ url: text }).href).toBe(new URL(text.trim()).href);
  });

  /** Only a complete http or https URL: another scheme could open an app (a `shortcuts:` link runs a
   * shortcut), a `file:` one a local file. */
  test.each(["shortcuts://run-shortcut?name=Example", "file:///etc/hosts", "javascript:alert(1)", "mailto:sam@example.com", "ftp://example.com/", "example.com/page", "/page", "https://"])("%j is not one", (text) => {
    expect(() => webURL({ url: text })).toThrow(new ToolArgumentError(`url must be a complete http:// or https:// URL, not "${text}".`));
  });

  test.each([{}, { url: " " }, { url: 7 }])("%j has none", (args) => {
    expect(() => webURL(args)).toThrow(ToolArgumentError.missing("url"));
  });
});

describe("web_read", () => {
  /** robots.txt is for crawlers: a page the user asked for is read alone, as a browser reads it
   * (ADR-DESK-030 amendment), even one a site's robots.txt disallows. */
  test("a page is read alone, as TabMail, without asking robots.txt", async () => {
    web.page("https://example.com/robots.txt", "User-agent: *\nDisallow: /");
    web.page("https://example.com/private/page", "Plain words.", "text/plain; charset=utf-8");

    const recorder = testRecorder();
    const result = await new WebReadTool(reader).run({ url: "https://example.com/private/page" }, signal, toolSettings, recorder);

    expect(roundOutput(result, recorder)).toBe("URL: https://example.com/private/page\nContent-Type: text/plain; charset=utf-8\n\nContent:\nPlain words.");
    expect(web.requests.map((request) => [request.url, request.headers["User-Agent"], request.timeout, request.maxBytes, request.signal])).toEqual([
      ["https://example.com/private/page", config.webUserAgent, config.webReadTimeout, sources.webReadMaximumBytes, signal],
    ]);
  });

  /** A canceled request ends the read rather than reading on or failing. */
  test("a cancel while the page is read ends it", async () => {
    web.pages.set("https://example.com/page", new CancellationError());

    await expect(read("https://example.com/page")).rejects.toBeInstanceOf(CancellationError);
  });

  test("a page that can't be fetched says why", async () => {
    web.pages.set("https://example.com/page", new Error("timed out after 30 seconds"));

    await expect(read("https://example.com/page")).rejects.toEqual(new WebReadError("Failed to fetch URL: timed out after 30 seconds"));
  });

  test.each<[Partial<WebResponse>, string]>([
    [{ status: 404, statusText: "Not Found" }, "HTTP error: 404 Not Found"],
    [{ status: 301, statusText: "" }, "HTTP error: 301"],
    [{ status: 204, statusText: "No Content" }, "HTTP error: 204 No Content"],
  ])("a page answering %j fails", async (response, message) => {
    web.pages.set("https://example.com/page", { contentType: "text/html", body: encoder.encode("<p>x</p>"), ...response });

    await expect(read("https://example.com/page")).rejects.toEqual(new WebReadError(message));
  });

  /** An HTML page is its text; XHTML too. */
  test.each(["text/html; charset=utf-8", "application/xhtml+xml"])("a %s page is read as its text", async (contentType) => {
    web.page("https://example.com/page", "<html><head><style>p{}</style></head><body><nav>Menu</nav><p>One &amp; two</p><p>Three</p></body></html>", contentType);

    expect(await read("https://example.com/page")).toBe(`URL: https://example.com/page\nContent-Type: ${contentType}\n\nContent:\nOne & two\n Three`);
  });

  test("a page without a type is plain text", async () => {
    web.page("https://example.com/page", "<p>As written</p>", null);

    expect(await read("https://example.com/page")).toBe("URL: https://example.com/page\nContent-Type: text/plain\n\nContent:\n<p>As written</p>");
  });

  /** The text is decoded in the charset the page names; one this runtime doesn't know is read as
   * UTF-8. */
  test.each<[string, Uint8Array, string]>([
    ["text/plain; charset=iso-8859-1", new Uint8Array([0x43, 0x61, 0x66, 0xe9]), "Café"],
    ['text/plain; charset="iso-8859-1"', new Uint8Array([0x4e, 0x61, 0xef, 0x76, 0x65]), "Naïve"],
    ["text/plain; charset=utf-16le", new Uint8Array([0x48, 0x00, 0x69, 0x00]), "Hi"],
    ["text/plain; charset=no-such-charset", encoder.encode("Café"), "Café"],
    ["text/plain", encoder.encode("Café"), "Café"],
  ])("%s is decoded", async (contentType, body, text) => {
    web.pages.set("https://example.com/page", { status: 200, statusText: "OK", contentType, body });

    expect((await read("https://example.com/page")).split("Content:\n")[1]).toBe(text);
  });

  /** A page longer than the model gets is cut at the filter's cap, as on Thunderbird and iOS, and says so; exactly
   * that long is not. */
  test("a long page is cut, and says so", async () => {
    const most = sources.webReadMaximumUnits;
    web.page("https://example.com/long", "x".repeat(most + 1));
    web.page("https://example.com/exact", "y".repeat(most));

    const long = await read("https://example.com/long");
    expect(long.split("Content:\n")[1]).toBe("x".repeat(most));
    expect(long).toContain(`\n${sources.notes.webPageCut}\n\nContent:`);
    const exact = await read("https://example.com/exact");
    expect(exact.split("Content:\n")[1]).toBe("y".repeat(most));
    expect(exact).not.toContain(sources.notes.webPageCut);
  });

  /** The cut is the filter's (privacy filter, clipped text): it reads the whole page, so a value the cut would split
   * is not sent in part, and a value whose cue lies past the cut is still found. */
  test("a cut through a value sends no part of it", async () => {
    const most = sources.webReadMaximumUnits;
    const cued = "Your verification code is 482193.";
    // The cut falls inside the code: its first three digits are before it.
    const through = filler(most - cued.indexOf("482193") - 3) + cued;
    expect(through.indexOf("482193") + 3).toBe(most);
    web.page("https://example.com/through", through);
    const sent = await read("https://example.com/through");
    expect(sent).not.toContain("482");

    // The same page with no value: the cut is where the cap is (control).
    web.page("https://example.com/plain", through.replace("482193", "mortar"));
    expect((await read("https://example.com/plain")).split("Content:\n")[1]?.length).toBe(most);
  });

  /** The filter reads the whole page, so a value inside the text sent whose cue lies past the cut is still found: it
   * is held back with its evidence. With no cue the same digits are no code and are sent (control). */
  test.each([
    ["is your verification code.", false],
    ["is your lucky number.", true],
  ])("a value before the cut followed past it by %j is sent: %s", async (after, sent) => {
    const most = sources.webReadMaximumUnits;
    const page = `${filler(most - "482193 is ".length)}482193 ${after} More words.`;
    expect(page.indexOf("482193 is ") + "482193 is ".length).toBe(most);
    web.page("https://example.com/cue-after", page);
    const text = await read("https://example.com/cue-after");
    expect(text.includes("482193")).toBe(sent);
    // The cut moves back out of the value's evidence (the value and its cue): no part of it is sent.
    if (!sent) expect(text).not.toContain("482");
  });

  /** A page that went on past the byte cap: the bytes past it are unread, so the text read is kept back from that end by
   * the filter's look-ahead, and a value that runs past the cap is not sent in part. The page is mostly markup, so the
   * byte cap, not the text cap, ends it. */
  test("a page past the byte cap keeps its end back from the unread bytes", async () => {
    const most = sources.webReadMaximumBytes;
    const cued = "<p>Your verification code is 482193.</p>";
    const before = most - cued.indexOf("482193") - 3;
    const markup = "<span>x</span>".repeat(Math.floor(before / 14)) + " ".repeat(before % 14);
    const page = markup + cued + "<p>more</p>".repeat(10);
    expect(encoder.encode(page.slice(0, page.indexOf("482193") + 3)).length).toBe(most);
    web.page("https://example.com/endless", page, "text/html");

    const sent = await read("https://example.com/endless");
    expect(sent).toContain(`\n${sources.notes.webPageCut}\n`);
    expect(sent).not.toContain("482");
    // Kept back from the unread end: the words just before the cap are not sent either.
    expect(sent).not.toContain("verification code is");

    // A page within the cap is read to its end (control).
    web.page("https://example.com/short", "<span>x</span>".repeat(10) + "<p>Your verification code is mortar.</p>", "text/html");
    const whole = await read("https://example.com/short");
    expect(whole).toContain("Your verification code is mortar.");
    expect(whole).not.toContain(sources.notes.webPageCut);
  });
});

describe("a page's text", () => {
  test("scripts, styles and page chrome go, whatever their case and attributes", () => {
    const html = '<SCRIPT type="x">var a = "<p>";</SCRIPT><header class="h">Top</header><main>Kept</main><aside>Side</aside><iframe src="x"></iframe><noscript>No</noscript><footer>Bottom</footer><style>\np {}\n</style>';
    expect(WebPageReader.text(html)).toBe("Kept");
  });

  test("block ends are line breaks, other tags spaces, and runs collapse", () => {
    expect(WebPageReader.text("<div>One</div><div>Two<br>Three<br/>Four</div><ul><li>Five</li></ul><span>Six</span>\t\t<b>Seven</b>")).toBe("One\n Two\nThree\nFour\n Five\n Six Seven");
    expect(WebPageReader.text("<p>A</p>\n\n\n\n<p>B</p>")).toBe("A\n\n B");
  });

  test("entities read as their characters, once", () => {
    expect(WebPageReader.text("&lt;b&gt; &quot;x&quot; &#39;y&apos; a&nbsp;b &#233; &#x1F600; &amp;lt;")).toBe("<b> \"x\" 'y' a b é 😀 &lt;");
  });

  test("an element left open keeps the text after it", () => {
    expect(WebPageReader.text("<p>A</p><script>x</script>B<script>never closed")).toBe("A\nB never closed");
  });

  /** A closing tag with no element open before it is only a tag: the text around it is kept, once. */
  test("a stray closing tag drops nothing", () => {
    expect(WebPageReader.text("A</script>B<script>x</script>C")).toBe("A BC");
  });

  /** Only the element itself: a custom element whose name starts with a chrome tag's is page text, and
   * a closing tag may have spaces before its `>`. */
  test("a custom element named like page chrome is kept, and a spaced closing tag closes", () => {
    expect(WebPageReader.text("<nav-menu>A</nav-menu><p>B</p><nav>M</nav>C")).toBe("A B\nC");
    expect(WebPageReader.text("<header-logo>Logo</header-logo><footer/>")).toBe("Logo");
    expect(WebPageReader.text("<script>x</script >After<style type=x>y</STYLE\n>End")).toBe("AfterEnd");
  });

  /** A hostile page must not stall the app: the extraction runs on the main process, which a regex
   * rescanning to the end from every unclosed `<` held for minutes on these (ADR-DESK-030). Each takes
   * milliseconds now; the deadline only has to sit far below minutes. */
  test.each([
    ["<", "<", ""],
    ["<script", "<script", ""],
    ["<script>", "<script>", ""],
    ["<nav a=b", "<NAV a=b", ""],
    ["<script> then one close", "<script>", "</script>"],
    ["<nav> then one close", "<nav>", "</nav>"],
    ["</script", "</script", ""],
  ])("a page of %s over and over is read in time", (_name, unit, end) => {
    // A page as long as the bytes `web_read` reads.
    const html = unit.repeat(Math.floor((sources.webReadMaximumBytes - end.length) / unit.length)) + end;
    const start = performance.now();
    WebPageReader.text(html);
    expect(performance.now() - start).toBeLessThan(sources.webReadMaximumBytes / 100);
  });

  /** A numeric entity naming no character stays as written. */
  test.each(["&#1114112;", "&#xD800;", "&#x110000;"])("%s stays", (entity) => {
    expect(WebPageReader.text(`a ${entity} b`)).toBe(`a ${entity} b`);
  });
});

describe("web_open", () => {
  test("the page opens in the browser", async () => {
    const opened: string[] = [];
    const tool = new WebOpenTool({ open: async (url) => void opened.push(url) });

    expect(await tool.run({ url: "https://example.com/page" })).toBe("Opened https://example.com/page in the browser.");
    expect(opened).toEqual(["https://example.com/page"]);
  });

  /** A page the browser can't open fails the call, for the model to be told, never "Opened". */
  test("a failed open is reported", async () => {
    const tool = new WebOpenTool({ open: async () => Promise.reject(new Error("no browser")) });

    await expect(tool.run({ url: "https://example.com/page" })).rejects.toThrow("no browser");
  });

  test.each([{ url: "shortcuts://run-shortcut?name=Example" }, { url: "file:///etc/hosts" }, {}])("%j opens nothing", async (args) => {
    const opened: string[] = [];
    const tool = new WebOpenTool({ open: async (url) => void opened.push(url) });

    await expect(tool.run(args)).rejects.toBeInstanceOf(ToolArgumentError);
    expect(opened).toEqual([]);
  });
});

/** The real fetch, against a server on this computer. */
describe("liveWebFetch", () => {
  let server: Server;
  let base: string;
  let handle: (request: IncomingMessage, response: ServerResponse) => void;
  const seen: IncomingMessage[] = [];

  beforeEach(async () => {
    seen.length = 0;
    server = createServer((request, response) => {
      seen.push(request);
      handle(request, response);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  test("a page comes back with its status, type and bytes, asked with the headers given", async () => {
    handle = (_request, response) => {
      response.writeHead(200, "OK", { "Content-Type": "text/html; charset=iso-8859-1" });
      response.end(Buffer.from([0x43, 0x61, 0x66, 0xe9]));
    };

    const response = await liveWebFetch(`${base}/page`, { "User-Agent": config.webUserAgent }, 5_000, 1_000_000, signal);

    expect(response).toEqual({ status: 200, statusText: "OK", contentType: "text/html; charset=iso-8859-1", body: new Uint8Array([0x43, 0x61, 0x66, 0xe9]), cut: false });
    expect(seen[0]?.headers["user-agent"]).toBe(config.webUserAgent);
  });

  test("an error status comes back as it is", async () => {
    handle = (_request, response) => {
      response.writeHead(404, "Not Found");
      response.end();
    };

    expect(await liveWebFetch(`${base}/missing`, {}, 5_000, 1_000_000, signal)).toMatchObject({ status: 404, statusText: "Not Found", body: new Uint8Array() });
  });

  /** The cap is exact on both sides: a page of exactly the cap is whole and not cut, one byte more is cut to the cap,
   * however its chunks fall (the cap's bytes arrive first, the rest after them). */
  test.each([
    ["exactly the cap", 0, false],
    ["one byte past the cap", 1, true],
  ])("a page of %s", async (_name, extra, cut) => {
    handle = (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.write("x".repeat(4_096), () => setTimeout(() => response.end("y".repeat(extra)), 50));
    };

    const response = await liveWebFetch(`${base}/page`, {}, 5_000, 4_096, signal);

    expect(response.body).toEqual(encoder.encode("x".repeat(4_096)));
    expect(response.cut).toBe(cut);
  });

  /** An endless page is read to the cap asked for and no further, and says it went on: the page never ends, so a read
   * that didn't stop would never come back. */
  test("an endless body is read up to the cap", async () => {
    handle = (_request, response) => {
      response.writeHead(200, { "Content-Type": "text/plain" });
      const write = () => {
        while (!response.destroyed && response.write("x".repeat(1_024)));
        if (!response.destroyed) response.once("drain", write);
      };
      write();
    };

    // Long enough that only the reader's cancel, not the timeout, ends the connection in the test.
    const response = await liveWebFetch(`${base}/endless`, {}, 60_000, 4_096, signal);

    expect(response.body).toEqual(encoder.encode("x".repeat(4_096)));
    expect(response.cut).toBe(true);
    // The page is let go once read, not left streaming until the timeout.
    const closed = new Promise<boolean>((resolve) => {
      if (seen[0]?.socket.destroyed) resolve(true);
      seen[0]?.socket.once("close", () => resolve(true));
      setTimeout(() => resolve(false), 10_000);
    });
    expect(await closed).toBe(true);
  });

  test("a redirect is followed", async () => {
    handle = (request, response) => {
      if (request.url === "/old") {
        response.writeHead(302, { Location: "/new" });
        response.end();
      } else {
        response.writeHead(200, { "Content-Type": "text/plain" });
        response.end("Moved here.");
      }
    };

    const response = await liveWebFetch(`${base}/old`, {}, 5_000, 1_000_000, signal);

    expect(response).toMatchObject({ status: 200, body: encoder.encode("Moved here.") });
    expect(seen.map((request) => request.url)).toEqual(["/old", "/new"]);
  });

  /** fetch gives no body at all for a 204. */
  test("a page without a body comes back empty", async () => {
    handle = (_request, response) => {
      response.writeHead(204, "No Content");
      response.end();
    };

    expect(await liveWebFetch(`${base}/empty`, {}, 5_000, 1_000_000, signal)).toMatchObject({ status: 204, statusText: "No Content", body: new Uint8Array() });
  });

  test("a page that doesn't answer in time fails", async () => {
    handle = () => {};

    await expect(liveWebFetch(`${base}/slow`, {}, 200, 1_000_000, signal)).rejects.toThrow("timed out after 0.2 seconds");
  });

  test("a cancel ends the request", async () => {
    handle = () => {};
    const controller = new AbortController();

    const request = liveWebFetch(`${base}/slow`, {}, 5_000, 1_000_000, controller.signal);
    setTimeout(() => controller.abort(), 100);

    await expect(request).rejects.toBeInstanceOf(CancellationError);
  });

  test("a request already canceled asks nothing", async () => {
    handle = (_request, response) => response.end();
    const controller = new AbortController();
    controller.abort();

    await expect(liveWebFetch(`${base}/page`, {}, 5_000, 1_000_000, controller.signal)).rejects.toBeInstanceOf(CancellationError);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(seen).toEqual([]);
  });

  test("a server that isn't there fails", async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    await expect(liveWebFetch(`${base}/page`, {}, 5_000, 1_000_000, signal)).rejects.toThrow();
  });
});
