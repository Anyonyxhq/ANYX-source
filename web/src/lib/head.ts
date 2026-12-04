import SEO from "../seo.json";

type RouteId = keyof typeof SEO.routes;

function setMeta(attr: "name" | "property", key: string, content: string) {
  let el = document.head.querySelector<HTMLMetaElement>(`meta[${attr}="${key}"]`);
  if (!el) {
    el = document.createElement("meta");
    el.setAttribute(attr, key);
    document.head.appendChild(el);
  }
  el.content = content;
}

/**
 * Keeps the document head in step with the page: title, description, canonical and link-preview tags. The same
 * values are written into each prerendered page at build time (scripts/prerender.mjs), so crawlers get them without
 * running the app.
 */
export function applyHead(route: string, path: string) {
  const r = SEO.routes[(route in SEO.routes ? route : "home") as RouteId];
  // Docs sections keep their own URL as canonical; anything unknown points at its route.
  const canonical = SEO.site + (route === "docs" && /^\/docs\/[a-z0-9-]+$/.test(path) ? path : r.path);
  document.title = r.title;
  setMeta("name", "description", r.description);
  setMeta("property", "og:title", r.title);
  setMeta("property", "og:description", r.description);
  setMeta("property", "og:url", canonical);
  let link = document.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (!link) {
    link = document.createElement("link");
    link.rel = "canonical";
    document.head.appendChild(link);
  }
  link.href = canonical;
}
