// Writes one HTML file per route into dist/ (dist/scanner/index.html, ...) with that page's title, description,
// canonical and link-preview tags, plus a plain-text summary inside #root that crawlers and no-JS readers get. The app
// replaces the summary when it starts. Also writes sitemap.xml. Run after `vite build`.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist");
const seo = JSON.parse(readFileSync(join(here, "..", "src", "seo.json"), "utf8"));
const shell = readFileSync(join(dist, "index.html"), "utf8");

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function set(html, re, tag) {
  if (!re.test(html)) throw new Error(`prerender: the shell has no tag matching ${re}`);
  return html.replace(re, tag);
}

const nav = Object.values(seo.routes)
  .map((r) => `<a href="${r.path}">${esc(r.title.replace(/ \| .*$/, "").replace(/^ANYONYX: /, ""))}</a>`)
  .join(" · ");

function page(r) {
  const url = seo.site + r.path;
  let h = shell;
  h = set(h, /<title>[^<]*<\/title>/, `<title>${esc(r.title)}</title>`);
  h = set(h, /<meta\s+name="description"\s+content="[^"]*"\s*\/>/, `<meta name="description" content="${esc(r.description)}" />`);
  h = set(h, /<link rel="canonical" href="[^"]*" \/>/, `<link rel="canonical" href="${url}" />`);
  h = set(h, /<meta property="og:title" content="[^"]*" \/>/, `<meta property="og:title" content="${esc(r.title)}" />`);
  h = set(h, /<meta property="og:description" content="[^"]*" \/>/, `<meta property="og:description" content="${esc(r.description)}" />`);
  h = set(h, /<meta property="og:url" content="[^"]*" \/>/, `<meta property="og:url" content="${url}" />`);
  const heading = r.title.replace(/ \| .*$/, "");
  const body = `<div id="root"><div class="prerender"><p>${nav}</p><h1>${esc(heading)}</h1><p>${esc(r.description)}</p></div></div>`;
  return set(h, /<div id="root"><\/div>/, body);
}

for (const r of Object.values(seo.routes)) {
  const file = r.path === "/" ? join(dist, "index.html") : join(dist, r.path.slice(1), "index.html");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, page(r));
}

const today = new Date().toISOString().slice(0, 10);
const urls = Object.values(seo.routes)
  .map((r) => `  <url><loc>${seo.site}${r.path}</loc><lastmod>${today}</lastmod></url>`)
  .join("\n");
writeFileSync(
  join(dist, "sitemap.xml"),
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`,
);
console.log(`prerendered ${Object.keys(seo.routes).length} routes + sitemap.xml`);
