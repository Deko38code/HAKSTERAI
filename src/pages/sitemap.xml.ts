import type { APIRoute } from 'astro';

// sitemap.xml — generated at build time so <lastmod> always matches the deploy
// that produced it. Before 2026-12-25 /sitemap.xml fell through to the SPA
// fallback and returned the homepage as text/html, so Google had no sitemap at
// all.
//
// Only pages that are genuinely public AND indexable belong here. Owner/app
// surfaces (/admin, /dashboard, /hakterm, /terminal, /hack), noindexed pages
// (/labs, /passkey, /portal) and the /api tree are deliberately absent — a URL
// in the sitemap that carries noindex is a Search Console error, not a win.

const SITE = 'https://haksterai.com';

const PAGES: Array<{ path: string; changefreq: string; priority: string }> = [
  { path: '/', changefreq: 'weekly', priority: '1.0' },
  { path: '/plans/', changefreq: 'monthly', priority: '0.9' },
  // /miniforge/ is indexable again (2026-12-28): the URL now serves a real
  // landing page (H1, section copy, FAQ, internal links) and the application
  // itself lives one click away at /miniforge/app/. The old noindex mount was
  // the reason this URL was missing from the sitemap, and a scanned page that
  // is not listed is reported as a site error.
  { path: '/miniforge/', changefreq: 'weekly', priority: '0.9' },
  { path: '/bots/', changefreq: 'weekly', priority: '0.8' },
  { path: '/build-notes/', changefreq: 'monthly', priority: '0.7' },
  { path: '/marketplace/', changefreq: 'weekly', priority: '0.7' },
  { path: '/tracker/', changefreq: 'daily', priority: '0.6' },
  // Content pages added 2026-12-28 to widen the crawlable surface. Both carry
  // real copy, internal links and JSON-LD (Article + FAQPage + BreadcrumbList),
  // and both are linked from the footer nav on every page.
  { path: '/vs-cursor-aider/', changefreq: 'monthly', priority: '0.7' },
  { path: '/mcp-servers/', changefreq: 'monthly', priority: '0.7' },
];

export const GET: APIRoute = () => {
  const lastmod = new Date().toISOString();
  const urls = PAGES.map(
    (p) =>
      `  <url>\n` +
      `    <loc>${SITE}${p.path}</loc>\n` +
      `    <lastmod>${lastmod}</lastmod>\n` +
      `    <changefreq>${p.changefreq}</changefreq>\n` +
      `    <priority>${p.priority}</priority>\n` +
      `  </url>`
  ).join('\n');

  const xml =
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n` +
    `${urls}\n` +
    `</urlset>\n`;

  return new Response(xml, {
    headers: {
      'Content-Type': 'application/xml; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};
