import { randomBytes } from "node:crypto";
import { parse, type DefaultTreeAdapterMap } from "parse5";

// The ZeroNet wrapper deliberately runs its inner document in an opaque origin.
// Chrome omits Lax cookies on that document's resource requests. Give each local
// static reference one GET, never a session or general access to the guest.
export class FrameAssets {
  private readonly pending = new Map<string, { scope: string; path: string; dest: string; expires: number }>();

  constructor(private readonly now = Date.now) {}

  revoke(scope: string) {
    for (const [id, entry] of this.pending) if (entry.scope === scope) this.pending.delete(id);
  }

  take(scope: string, path: string, dest: string): string | null {
    const id = /[?&]__kbx_asset=([\w-]{32})$/.exec(path)?.[1];
    if (!id) return null;
    const entry = this.pending.get(id);
    if (!entry || entry.scope !== scope || entry.dest !== dest || entry.expires <= this.now()) return null;
    const original = path.slice(0, -lengthOfSuffix(id));
    if (entry.path !== original) return null;
    this.pending.delete(id);
    return original;
  }

  rewrite(html: string, page: URL, scope: string): string {
    const edits: { start: number; end: number; text: string }[] = [];
    const nodes: DefaultTreeAdapterMap["node"][] = [parse(html, { sourceCodeLocationInfo: true })];
    const now = this.now();
    for (const [id, entry] of this.pending) if (entry.expires <= now) this.pending.delete(id);
    while (nodes.length && edits.length < 128 && this.pending.size < 4096) {
      const node = nodes.pop()!;
      if ("childNodes" in node) for (const child of node.childNodes) nodes.push(child);
      if (!("tagName" in node)) continue;
      const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
      const dest = node.tagName === "script" ? "script" :
        node.tagName === "link" && attr("rel")?.toLowerCase() === "stylesheet" ? "style" :
        node.tagName === "img" ? "image" : null;
      if (!dest) continue;
      const name = dest === "style" ? "href" : "src";
      const loc = node.sourceCodeLocation?.attrs?.[name];
      const value = attr(name);
      if (!loc || !value || !URL.canParse(value, page)) continue;
      const url = new URL(value, page);
      if (url.origin !== page.origin || url.username || url.password || url.href.length > 4096) continue;
      if (!/^\/(?:[a-z0-9_-]+\/)?(?:uimedia|media|[1-9A-HJ-NP-Za-km-z]{26,40})\/[\w./-]+$/i.test(url.pathname)) continue;
      if (!(dest === "script" ? /\.m?js$/i : dest === "style" ? /\.css$/i : /\.(png|gif|svg|jpe?g|ico|webp)$/i).test(url.pathname)) continue;
      const path = url.pathname + url.search;
      const id = randomBytes(24).toString("base64url");
      this.pending.set(id, { scope, path, dest, expires: now + 60_000 });
      const src = page.origin + path + (url.search ? "&" : "?") + "__kbx_asset=" + id + url.hash;
      edits.push({ start: loc.startOffset, end: loc.endOffset, text: name + '="' + src.replaceAll("&", "&amp;").replaceAll('"', "&quot;") + '"' });
    }
    edits.sort((a, b) => b.start - a.start);
    for (const edit of edits) html = html.slice(0, edit.start) + edit.text + html.slice(edit.end);
    return html;
  }
}

function lengthOfSuffix(id: string) {
  return "&__kbx_asset=".length + id.length;
}
