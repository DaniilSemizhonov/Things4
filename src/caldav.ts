export type DavResponse = { status: number; text: string };
export type DavRequest = (url: string, method: string, headers: Record<string, string>, body?: string) => Promise<DavResponse>;
export type DavObject = { href: string; etag: string; content: string };

const DAV = "DAV:";
const CALDAV = "urn:ietf:params:xml:ns:caldav";
const query = '<?xml version="1.0" encoding="UTF-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">' +
  '<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">' +
  '<c:comp-filter name="VEVENT"/></c:comp-filter></c:filter></c:calendar-query>';

export function collectionUrl(value: string) {
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash || url.pathname === "/") return;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.href;
  } catch {
    return;
  }
}

export class CalDav {
  private readonly url: string;
  private readonly request: DavRequest;
  private readonly headers: Record<string, string>;

  constructor(url: string, user: string, password: string, request: DavRequest) {
    this.url = url;
    this.request = request;
    const bytes = new TextEncoder().encode(`${user}:${password}`);
    this.headers = { Authorization: `Basic ${btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(""))}` };
  }

  async list(): Promise<DavObject[]> {
    const response = await this.send(this.url, "REPORT", { Depth: "1", "Content-Type": "application/xml; charset=utf-8" }, query);
    if (response.status !== 207 || response.text.length > 10_000_000 || /<!DOCTYPE|<!ENTITY/i.test(response.text)) {
      throw new Error("invalidDavResponse");
    }
    const xml = new DOMParser().parseFromString(response.text, "application/xml");
    const root = xml.documentElement;
    if (root.namespaceURI !== DAV || root.localName !== "multistatus" || xml.getElementsByTagNameNS("*", "parsererror").length ||
        xml.getElementsByTagNameNS("*", "number-of-matches-within-limits").length) throw new Error("invalidDavResponse");
    const objects: DavObject[] = [];
    for (const found of children(root, DAV, "response")) {
      const href = children(found, DAV, "href")[0]?.textContent?.trim();
      if (!href) throw new Error("invalidDavResponse");
      const resolved = this.resource(href, true);
      if (resolved === this.url) continue;
      const props = children(found, DAV, "propstat")
        .filter(prop => /\b200\b/.test(children(prop, DAV, "status")[0]?.textContent ?? ""))
        .flatMap(prop => children(prop, DAV, "prop"));
      const etag = props.flatMap(prop => children(prop, DAV, "getetag"))[0]?.textContent?.trim();
      const content = props.flatMap(prop => children(prop, CALDAV, "calendar-data"))[0]?.textContent;
      if (!etag || !content) throw new Error("invalidDavResponse");
      objects.push({ href: resolved, etag, content });
    }
    return objects;
  }

  async put(uid: string, content: string, existing?: DavObject) {
    const href = existing ? this.resource(existing.href) : new URL(`${encodeURIComponent(uid)}.ics`, this.url).href;
    await this.send(href, "PUT", {
      "Content-Type": "text/calendar; charset=utf-8",
      ...(existing ? { "If-Match": existing.etag } : { "If-None-Match": "*" }),
    }, content);
  }

  async remove(object: DavObject) {
    await this.send(this.resource(object.href), "DELETE", { "If-Match": object.etag });
  }

  private resource(href: string, allowCollection = false) {
    const collection = new URL(this.url);
    const url = new URL(href, collection);
    if (allowCollection && `${url.href}/` === this.url) return this.url;
    const relative = url.pathname.slice(collection.pathname.length);
    if (url.origin !== collection.origin || url.username || url.password || url.search || url.hash ||
        !url.pathname.startsWith(collection.pathname) || (!relative && !allowCollection) ||
        relative.includes("/") || /%2f|%5c/i.test(relative)) throw new Error("invalidDavResponse");
    return url.href;
  }

  private async send(url: string, method: string, headers: Record<string, string>, body?: string): Promise<DavResponse> {
    let response: DavResponse;
    try {
      response = await this.request(url, method, { ...this.headers, ...headers }, body);
    } catch {
      throw new Error("davUnavailable");
    }
    if (response.status === 401 || response.status === 403) throw new Error("davAuth");
    if (response.status === 409 || response.status === 412) throw new Error("davChanged");
    if (response.status < 200 || response.status >= 300) throw new Error("davUnavailable");
    return response;
  }
}

function children(parent: Element, namespace: string, name: string) {
  return Array.from(parent.children).filter(element => element.namespaceURI === namespace && element.localName === name);
}
