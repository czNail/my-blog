import logo from './logo.mjs';
const escape = value => String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
// Pinned fallback for standalone/offline builds. The homepage's build catalog
// remains authoritative for its own menu.
export const defaultTools = [
  { id: 'pg-playground', name: 'PostgreSQL 实验台', url: 'https://cznail.github.io/pg-playground/', description: '在线 SQL 与执行计划' },
  { id: 'pg-internals-explorer', name: 'PostgreSQL 内核演示', url: 'https://cznail.github.io/pg-internals-explorer/', description: 'PostgreSQL 内核交互演示' },
  { id: 'totp', name: 'TOTP 验证器', url: 'https://cznail.github.io/totp/', description: '本地动态验证码' },
];
const moon = '<path d="M20.9 13A9 9 0 0 1 11 3.1 9 9 0 1 0 20.9 13Z"/>';
const sun = '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>';
const icon = (path, name) => `<svg class="site-ui-${name}" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;

export function headerMarkup({ active = '', tools = defaultTools, staticTools = true } = {}) {
  const current = section => active === section ? ' aria-current="page"' : '';
  const entries = tools.filter(tool => tool.url && tool.status !== 'planned').filter(tool => {
    try { const url = new URL(tool.url, 'https://cznail.github.io'); return url.protocol === 'https:'; } catch { return false; }
  }).map(tool => `<a href="${escape(tool.url)}" data-repository="${escape(tool.repository || tool.id || '')}"${current(tool.id)} data-astro-reload><strong>${escape(tool.name)}</strong><small>${escape(tool.description || '')}</small></a>`).join('');
  return `<header class="site-ui-header"><div class="site-ui-inner"><a class="site-ui-brand" href="/" aria-label="木匠钉子，返回个人主页" data-astro-reload><span class="site-ui-mark">${logo}</span><span>木匠钉子</span></a><nav class="site-ui-nav" aria-label="站点导航"><a href="/"${current('home')} data-astro-reload>个人主页</a><a href="/projects/"${current('projects')} data-astro-reload>作品</a><a href="/my-blog/"${current('blog')} data-astro-reload>博客</a><details class="tools-menu"${staticTools ? ' data-tools-static' : ''}${active && !['home', 'projects', 'blog', 'games', 'engineering-notes'].includes(active) ? ' data-current-section="tools"' : ''}><summary>小工具</summary><div class="tools-popover"><div data-tools-list>${entries || '<p>暂时没有已发布的小工具。</p>'}</div><a href="/projects/" data-astro-reload>浏览全部作品 →</a></div></details><a href="https://github.com/czNail">GitHub ↗</a></nav><button class="site-ui-theme" type="button" data-site-theme aria-label="切换到深色主题" aria-pressed="false">${icon(moon, 'moon')}${icon(sun, 'sun')}</button></div></header>`;
}

export function footerMarkup({ year = new Date().getFullYear() } = {}) {
  return `<footer class="site-ui-footer"><a class="site-ui-footer-brand" href="/" data-astro-reload>木匠钉子 <span>/ Neil Chen</span></a><nav aria-label="页脚导航"><a href="/wechat/" data-wechat-open data-astro-reload>公众号</a><a href="/my-blog/rss.xml" data-astro-reload>RSS</a><a href="https://github.com/czNail">GitHub ↗</a></nav><p>© ${escape(year)} Neil Chen</p></footer>`;
}

