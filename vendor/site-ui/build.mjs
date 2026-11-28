import { defaultTools, headerMarkup, footerMarkup } from './shell.mjs';

let catalog;
/** Load a single public static catalog during CI builds. Never run in the browser.
 * Standalone builds and failures use the pinned offline-safe menu.
 * @returns {Promise<import('./shell.mjs').ToolEntry[]>}
 */
export function buildTools() {
  if (!catalog) catalog = (async () => {
    if (process.env.SITE_UI_SYNC_TOOLS !== '1') return defaultTools;
    try {
      const response = await fetch('https://cznail.github.io/tools.json', {signal:AbortSignal.timeout(4500)});
      if (!response.ok) throw Error('catalog unavailable');
      const data = await response.json();
      if (!Array.isArray(data.tools) || data.tools.length > 100) throw Error('invalid catalog');
      const seen = new Set();
      return data.tools.map(tool => {
        if (!tool || typeof tool.id !== 'string' || !tool.id || seen.has(tool.id) ||
            typeof tool.name !== 'string' || !tool.name || typeof tool.url !== 'string' ||
            typeof tool.description !== 'string' || tool.description.length > 80) throw Error('invalid tool');
        const url = new URL(tool.url, 'https://cznail.github.io');
        if (url.protocol !== 'https:' || url.username || url.password) throw Error('invalid URL');
        seen.add(tool.id);
        return {id:tool.id, name:tool.name, url:url.href, description:tool.description};
      });
    } catch { return defaultTools; }
  })();
  return catalog;
}

/** Replace build markers in standalone HTML. No runtime HTML injection.
 * @param {string} html @param {string} active
 */
export async function renderPageShell(html, active) {
  if (!html.includes('<!-- SITE_UI_HEADER -->') || !html.includes('<!-- SITE_UI_FOOTER -->')) throw Error('Missing shared shell markers');
  return html.replace('<!-- SITE_UI_HEADER -->',headerMarkup({active,tools:await buildTools(),staticTools:true}))
    .replace('<!-- SITE_UI_FOOTER -->',footerMarkup());
}
