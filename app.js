// The public key relies on the access rules in supabase/schema.sql.
const SUPABASE_URL = 'https://hazclygzhggznitjzeox.supabase.co';
const SUPABASE_ANON_KEY = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImhhemNseWd6aGdnem5pdGp6ZW94Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODUyODc0NzksImV4cCI6MjEwMDg2MzQ3OX0.SwhbxtBPUEaoHxTzsis-g2DDJiWGRl5ejRpD9xjn_FM';

const sb = (window.supabase && SUPABASE_URL.startsWith('http') && !SUPABASE_URL.includes('YOUR-PROJECT'))
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY)
  : null;

const ALL_ARTICLES_LIMIT = 400;
const PER_FEED_ARTICLES_LIMIT = 200; // matches MAX_ARTICLES_PER_FEED server-side
const LOAD_MORE_PAGE_SIZE = 100;
const READ_MARKERS_PAGE_SIZE = 500;
const REFRESH_MIN_INTERVAL_MS = 60 * 1000;

let session = null;
let feeds = [];
let folders = [];
let articles = [];
// Stable feed/GUID keys preserve read status when article rows are replaced.
let readMarkers = new Set();
let readIds = new Set();
// Pending writes must survive refreshes that return older server data.
let pendingAddReadKeys = new Set();
let pendingRemoveReadKeys = new Set();
let readStateVersion = 0;
let readLoadVersion = 0;
let readWriteQueue = Promise.resolve();
const readWriteTokens = new Map();
const confirmedReadState = new Map();
let articleLoadVersion = 0;
let activeFilter = 'all'; // 'all' or a feed id
let editingDeleteFeedId = null;
let lastRefreshAt = 0;
let expandedArticleId = null;
let animateExpandId = null;

let allArticlesOffset = 0;
let allArticlesHasMore = true;
let feedArticlesOffset = {};
let feedArticlesHasMore = {};
let loadingMoreArticles = false;

function readKey(a) { return a.feed_id + ' ' + a.guid; }

function recomputeReadIds() {
  readIds = new Set(articles.filter(a => readMarkers.has(readKey(a))).map(a => a.id));
}

function loadCache() {
  if (!session) return;
  try {
    if (localStorage.getItem('rss_cache_user') !== session.user.id) return;
    const f = localStorage.getItem('rss_feeds_cache');
    const a = localStorage.getItem('rss_articles_cache');
    const r = localStorage.getItem('rss_read_markers_cache');
    if (f) feeds = JSON.parse(f);
    folders = JSON.parse(localStorage.getItem('rss_folders_cache') || '[]');
    if (a) articles = JSON.parse(a);
    if (r) readMarkers = new Set(JSON.parse(r));
  } catch (e) {}
  recomputeReadIds();
}

function saveCache() {
  try {
    localStorage.setItem('rss_cache_user', session?.user.id || '');
    localStorage.setItem('rss_feeds_cache', JSON.stringify(feeds));
    localStorage.setItem('rss_folders_cache', JSON.stringify(folders));
    localStorage.setItem('rss_articles_cache', JSON.stringify(articles));
    localStorage.setItem('rss_read_markers_cache', JSON.stringify([...readMarkers]));
  } catch (error) {
    // A full/disabled browser cache must not prevent the subsequent server write.
    console.error('Offline cache unavailable', error);
  }
}

function timeAgo(iso) {
  const diffMs = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return mins + 'm ago';
  const hours = Math.floor(mins / 60);
  if (hours < 24) return hours + 'h ago';
  const days = Math.floor(hours / 24);
  if (days < 30) return days + 'd ago';
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

// Per-feed sync status: shown on the sidebar error dot and its tooltip/toast.
function syncStatusText(feedId) {
  const feed = feeds.find(f => f.id === feedId);
  if (!feed || !feed.last_fetched_at) return 'Sync status unknown';
  const parts = [`Last sync attempt ${timeAgo(feed.last_fetched_at)}`];
  if (feed.error_count > 0) parts.push(`${feed.error_count} failed attempt${feed.error_count === 1 ? '' : 's'}`);
  if (feed.active === false) parts.push('feed disabled after repeated failures');
  else if (feed.error_count > 0) parts.push('will retry on next refresh');
  return parts.join(' — ');
}
function syncDotInfo(feedId) {
  showToast(`${feedTitle(feedId)}: ${syncStatusText(feedId)}`);
}

// "Last sync X ago" under the feed title, refreshed every 30s. Only shown when
// a specific feed is selected: its time of last successful sync. For folders
// and All feeds, the line stays empty (space reserved) to keep the layout
// steady. Uses error_count as the success signal — the edge function stamps
// last_fetched_at on failures too, so the raw timestamp alone would read "just
// now" even when the sync failed.
function updateSyncStatus() {
  let label = '';
  if (activeFilter !== 'all' && !activeFilter.startsWith('folder:')) {
    const feed = feeds.find(f => f.id === activeFilter);
    if (feed && feed.last_fetched_at && feed.error_count === 0)
      label = 'Last sync ' + timeAgo(feed.last_fetched_at);
  }
  document.querySelectorAll('.last-synced').forEach(el => { el.textContent = label || '\u00a0'; el.title = label; });
  const btn = document.getElementById('refresh-btn');
  if (btn) btn.title = label || 'Refresh';
}

const FEED_HUES = [195, 225, 255, 285, 315, 345, 15, 45, 75, 105, 135, 165];

function feedHsl(feedId) {
  let hash = 0;
  for (let i = 0; i < feedId.length; i++) hash = (hash * 31 + feedId.charCodeAt(i)) >>> 0;
  const idx = hash % FEED_HUES.length;
  const h = FEED_HUES[idx];
  const alt = idx % 2 === 1;
  return { h, s: alt ? 62 : 55, l: alt ? 70 : 64 };
}

function feedColor(feedId) {
  const { h, s, l } = feedHsl(feedId);
  return `hsl(${h}, ${s}%, ${l}%)`;
}

function renderFeedSidebar() { renderLibrary(); }
function openFeedSidebar() {
  document.body.classList.add('sidebar-open');
  document.getElementById('mobile-library-btn').setAttribute('aria-expanded', 'true');
  document.getElementById('sidebar-close-btn').focus({ preventScroll: true });
}

function closeFeedSidebar() {
  const wasOpen = document.body.classList.contains('sidebar-open');
  document.body.classList.remove('sidebar-open');
  document.getElementById('mobile-library-btn').setAttribute('aria-expanded', 'false');
  if (wasOpen) {
    focusLibraryNavigation();
  }
}

function focusLibraryNavigation() {
  const button = document.getElementById('mobile-library-btn');
  (button.getClientRects().length ? button : document.getElementById('current-feed-label')).focus({ preventScroll: true });
}

function setFilter(filter) {
  activeFilter = filter;
  showLibrarySection('articles');
  renderFeedSidebar();
  renderArticles();
  closeFeedSidebar();
  window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  if (filter.startsWith('folder:')) {
    libraryFeedIds(filter.slice(7)).forEach(id => loadArticlesForFeed(id));
  } else if (filter !== 'all' && !articles.some(a => a.feed_id === filter && a._loadedForFeed)) {
    loadArticlesForFeed(filter);
  }
}

function feedTitle(feedId) {
  const f = feeds.find(x => x.id === feedId);
  return f ? (f.display_name || f.title || f.url) : 'Unknown feed';
}

function getVisibleArticles() {
  return articles
    .filter(a => activeFilter === 'all' || a.feed_id === activeFilter || (activeFilter.startsWith('folder:') && libraryFeedIds(activeFilter.slice(7)).includes(a.feed_id)))
    .sort((a, b) => new Date(b.published_at) - new Date(a.published_at));
}

function getArticleSearchQuery() {
  const input = document.getElementById('article-search');
  return input ? input.value.trim() : '';
}

function clearArticleSearch() {
  const input = document.getElementById('article-search');
  if (!input) return;
  input.value = '';
  renderArticles();
  input.focus();
}

function renderArticles() {
  const list = document.getElementById('articles-list');
  const query = getArticleSearchQuery().toLowerCase();
  const clearBtn = document.getElementById('article-search-clear');
  if (clearBtn) clearBtn.hidden = !query;
  // The search is scoped to the currently selected feed/folder (or All feeds).
  const visible = getVisibleArticles().filter(a => !query || (a.title || '').toLowerCase().includes(query));

  const unread = visible.filter(a => !readIds.has(a.id)).length;
  document.getElementById('unread-count').textContent =
    visible.length ? `${unread} unread of ${visible.length}` : '';

  if (!session) {
    list.innerHTML = `<div class="empty-state"><p>Sign in to get started</p><small>Read your feeds on any device.</small></div>`;
    return;
  }
  if (!feeds.length) {
    list.innerHTML = `<div class="empty-state"><p>No feeds yet</p><small>Use the ＋ button in the sidebar to add your first feed.</small></div>`;
    return;
  }
  if (!visible.length) {
    list.innerHTML = query
      ? `<div class="empty-state"><p>No matching articles</p><small>Try a different search term.</small></div>`
      : `<div class="empty-state"><p>No articles yet</p><small>Refresh or check back later.</small></div>`;
    return;
  }

  const hasMore = activeFilter.startsWith('folder:') ? libraryFeedIds(activeFilter.slice(7)).some(id => feedArticlesHasMore[id]) : activeFilter === 'all' ? allArticlesHasMore : !!feedArticlesHasMore[activeFilter];
  const loadMoreHtml = hasMore ? `
    <div class="load-more-wrap">
      <button class="btn btn-sm btn-ghost" onclick="loadMoreArticles()" ${loadingMoreArticles ? 'disabled' : ''}>
        ${loadingMoreArticles ? 'Loading…' : 'Load more'}
      </button>
    </div>` : '';

  list.innerHTML = visible.map(a => renderArticleCard(a)).join('') + loadMoreHtml;
}

function renderArticleCard(a) {
  const isRead = readIds.has(a.id);
  const meta = `
<span class="article-meta">
      <span class="article-feed-badge" style="color:${feedColor(a.feed_id)}">${escHtml(feedTitle(a.feed_id))}</span>
      <span>${timeAgo(a.published_at)}</span>
      <span>${isRead ? 'Read' : 'Unread'}</span>
    </span>`;

  const isExpanded = expandedArticleId === a.id;
  const animateIn = isExpanded && animateExpandId === a.id;

  const title = `<span class="article-title">${highlightMatch(a.title, getArticleSearchQuery())}</span>`;

  const markUnreadBtn = isRead
    ? `<button class="btn btn-sm btn-ghost" onclick="markUnread('${a.id}')">Mark unread</button>`
    : '';

  const expandedExtra = isExpanded ? `
    <div class="article-content">${formatContentHtml(a.summary || 'No summary available.')}</div>
    <div class="article-expanded-actions">
      <a class="btn btn-sm" href="${escAttr(safeArticleUrl(a.link))}" target="_blank" rel="noopener noreferrer" onclick="if (!readIds.has('${a.id}')) markRead('${a.id}')">Open original ↗</a>
      ${markUnreadBtn}
      <button class="btn btn-sm btn-ghost" onclick="toggleExpand('${a.id}')">Collapse</button>
    </div>` : '';

  return `
    <article class="article-item ${isRead ? 'read' : 'unread'} ${isExpanded ? 'expanded' : ''} ${animateIn ? 'expand-in' : ''}">
      <button class="article-toggle" id="article-toggle-${a.id}" aria-expanded="${isExpanded}" onclick="toggleExpand('${a.id}')">
        <span class="article-unread-dot" style="background:${feedColor(a.feed_id)}" aria-hidden="true"></span>
        <span class="article-body">${title}${meta}</span>
      </button>
      ${expandedExtra}
    </article>`;
}

function formatContentHtml(text) {
  return text.split(/\n{2,}/).map(p => p.trim()).filter(Boolean).map(p => `<p>${escHtml(p)}</p>`).join('');
}

function toggleExpand(articleId) {
  const previouslyExpanded = expandedArticleId;
  if (expandedArticleId === articleId) {
    expandedArticleId = null;
    animateExpandId = null;
  } else {
    expandedArticleId = articleId;
    animateExpandId = articleId;
  }
  if (previouslyExpanded && !readIds.has(previouslyExpanded)) markRead(previouslyExpanded);
  renderArticles();
  animateExpandId = null;
  document.getElementById('article-toggle-' + articleId)?.focus({ preventScroll: true });
}

async function markRead(articleId) {
  const a = articles.find(x => x.id === articleId);
  if (!a) return;
  readStateVersion++;
  const key = readKey(a);
  readMarkers.add(key);
  pendingAddReadKeys.add(key);
  pendingRemoveReadKeys.delete(key);
  recomputeReadIds();
  renderArticles();
  renderFeedSidebar();
  saveCache();
  if (!sb || !session) { pendingAddReadKeys.delete(key); return; }
  await saveReadChanges([a], true);
}

async function markUnread(articleId) {
  const a = articles.find(x => x.id === articleId);
  if (!a) return;
  readStateVersion++;
  const key = readKey(a);
  readMarkers.delete(key);
  pendingRemoveReadKeys.add(key);
  pendingAddReadKeys.delete(key);
  recomputeReadIds();
  // Leaving it open would mark it read again on the next collapse.
  if (expandedArticleId === articleId) expandedArticleId = null;
  renderArticles();
  renderFeedSidebar();
  saveCache();
  if (!sb || !session) { pendingRemoveReadKeys.delete(key); return; }
  await saveReadChanges([a], false);
}

async function markAllRead() {
  const newlyRead = getVisibleArticles().filter(a => !readIds.has(a.id));
  if (!newlyRead.length) return;
  readStateVersion++;
  newlyRead.forEach(a => {
    const key = readKey(a);
    readMarkers.add(key);
    pendingAddReadKeys.add(key);
    pendingRemoveReadKeys.delete(key);
  });
  recomputeReadIds();
  renderArticles();
  renderFeedSidebar();
  saveCache();
  showToast('Marked all read');
  if (!sb || !session) { newlyRead.forEach(a => pendingAddReadKeys.delete(readKey(a))); return; }
  await saveReadChanges(newlyRead, true);
}

function saveReadChanges(changed, read) {
  const userId = session.user.id;
  const token = {};
  changed.forEach(a => {
    const key = readKey(a);
    if (!readWriteTokens.has(key)) confirmedReadState.set(key, !read);
    readWriteTokens.set(key, token);
  });
  // Preserve click order: an earlier slow mark-read cannot undo a later unread.
  const saving = readWriteQueue.then(async () => {
    if (session?.user.id !== userId) return;
    let error;
    try {
      const result = read
        ? await sb.from('article_reads').upsert(changed.map(a => ({
          user_id: userId, feed_id: a.feed_id, guid: a.guid, link: a.link,
        })), { onConflict: 'user_id,feed_id,guid', ignoreDuplicates: true })
        : await sb.from('article_reads').delete().eq('user_id', userId)
          .eq('feed_id', changed[0].feed_id).eq('guid', changed[0].guid);
      error = result.error;
    } catch (caught) { error = caught; }
    if (session?.user.id !== userId) return;
    readStateVersion++;
    changed.forEach(a => {
      const key = readKey(a);
      if (!error) confirmedReadState.set(key, read);
      if (readWriteTokens.get(key) !== token) return;
      readWriteTokens.delete(key);
      pendingAddReadKeys.delete(key);
      pendingRemoveReadKeys.delete(key);
      if (error) {
        if (confirmedReadState.get(key)) readMarkers.add(key); else readMarkers.delete(key);
      }
      confirmedReadState.delete(key);
    });
    if (error) {
      console.error('Read status save failed', error);
      showToast('Could not save read status. Please try again.');
    }
    recomputeReadIds();
    saveCache();
    renderArticles();
    renderFeedSidebar();
  });
  readWriteQueue = saving.catch(error => console.error('Read status save failed', error));
  return saving;
}

function xmlEsc(s) {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function exportOpml() {
  if (!feeds.length) { showToast('No feeds to export'); return; }
  const sorted = [...feeds].sort((a, b) => a.position - b.position);
  const items = sorted.map(f => {
    const title = xmlEsc(feedTitle(f.id));
    const htmlUrl = f.site_url ? ` htmlUrl="${xmlEsc(f.site_url)}"` : '';
    return `    <outline text="${title}" title="${title}" type="rss" xmlUrl="${xmlEsc(f.url)}"${htmlUrl}/>`;
  }).join('\n');
  const opml = `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>RSS Reader Feeds</title></head>\n  <body>\n${items}\n  </body>\n</opml>`;

  const blob = new Blob([opml], { type: 'text/x-opml' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = 'feeds.opml';
  a.click();
  URL.revokeObjectURL(url);
}

async function importOpml(event) {
  const file = event.target.files[0];
  event.target.value = ''; // allow re-selecting the same file later
  if (!file) return;
  if (!sb || !session) { showToast('Sign in first'); openAuthModal(); return; }

  const text = await file.text();
  let urls;
  try {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    if (doc.querySelector('parsererror')) throw new Error('invalid OPML');
    urls = [...doc.querySelectorAll('outline[xmlUrl]')]
      .map(el => el.getAttribute('xmlUrl').trim())
      .filter(Boolean);
  } catch (e) {
    showToast('Could not read that OPML file');
    return;
  }
  if (!urls.length) { showToast('No feeds found in that file'); return; }

  // Skip existing feeds and return only newly added ones.
  const rows = [...new Set(urls)].map(url => ({ url, user_id: session.user.id }));
  const { data, error } = await sb.from('feeds')
    .upsert(rows, { onConflict: 'user_id,url', ignoreDuplicates: true })
    .select();
  if (error) { console.error('importOpml failed', error); showToast('Import failed'); return; }

  const added = data || [];
  if (added.length) {
    feeds.push(...added);
    saveCache();
      renderFeedSidebar();
    refreshNow({ silent: true });
  }
  const skipped = rows.length - added.length;
  showToast(`Imported ${added.length} feed${added.length === 1 ? '' : 's'}${skipped ? ` (${skipped} already added)` : ''}`);
}

function normalizeFeedUrl(value) {
  const url = value.trim();
  if (!url || /^[a-z][a-z0-9+.-]*:\/\//i.test(url)) return url;
  return 'https://' + url;
}

async function addFeed() {
  if (!sb || !session) { showToast('Sign in first'); openAuthModal(); return; }
  const url = normalizeFeedUrl(document.getElementById('new-feed-url').value);
  if (!url) { showToast('Enter a feed or website URL'); return; }

  const addBtn = document.getElementById('add-feed-btn');
  if (addBtn) { addBtn.disabled = true; addBtn.textContent = 'Finding feed…'; }
  try {
    let discovered;
    try {
      const { data, error: discoverErr } = await sb.functions.invoke('fetch-feeds', { body: { discover: url } });
      if (discoverErr) throw discoverErr;
      discovered = data;
    } catch (e) {
      console.error('feed discovery failed', e);
      showToast("Couldn't find a valid feed at that URL");
      return;
    }

    if (discovered?.feedUrl) {
      await insertFeed(discovered.feedUrl);
    } else if (discovered?.candidates?.length) {
      openFeedPicker(discovered.candidates);
    } else {
      showToast("Couldn't find a valid feed at that URL");
    }
  } finally {
    if (addBtn) { addBtn.disabled = false; addBtn.textContent = 'Add feed'; }
  }
}

async function insertFeed(feedUrl) {
  const { data, error } = await sb.from('feeds')
    .insert({ url: feedUrl, user_id: session.user.id, folder_id: addFeedFolder })
    .select()
    .single();

  if (error) {
    showToast(error.code === '23505' ? 'That feed is already added' : 'Failed to add feed');
    return;
  }

  feeds.push(data);
  document.getElementById('new-feed-url').value = '';
  closeModal('add-feed-modal-backdrop');
  saveCache();
  renderFeedSidebar();
  showToast('Feed added — fetching articles…');
  refreshNow({ silent: true });
}

let pendingFeedCandidates = [];

function openFeedPicker(candidates) {
  pendingFeedCandidates = candidates;
  document.getElementById('feed-picker-list').innerHTML = candidates.map((c, i) => `
    <button class="feed-picker-option" onclick="choosePendingFeed(${i})">
      <div class="fp-title">${escHtml(c.title)}</div>
      <div class="fp-url">${escHtml(c.url)}</div>
    </button>`).join('');
  openModal('feed-picker-backdrop');
}

function closeFeedPicker(e) {
  if (!e || e.target.id === 'feed-picker-backdrop')
    closeModal('feed-picker-backdrop');
}

async function choosePendingFeed(i) {
  const chosen = pendingFeedCandidates[i];
  closeFeedPicker();
  if (chosen) await insertFeed(chosen.url);
}

function deleteFeed(id) {
  document.getElementById('confirm-title').textContent = 'Remove feed?';
  document.getElementById('confirm-description').textContent = 'This removes the feed and its saved articles. It cannot be undone.';
  document.getElementById('confirm-delete-btn').textContent = 'Remove feed';
  const feed = feeds.find(f => f.id === id);
  if (!feed) return;
  editingDeleteFeedId = id;
  document.getElementById('confirm-feed-name').textContent = feedTitle(feed.id);
  openModal('confirm-modal-backdrop');
  document.getElementById('confirm-delete-btn').onclick = doDeleteFeed;
}

async function doDeleteFeed() {
  const id = editingDeleteFeedId;
  if (!id || !sb) return;
  const { error } = await sb.from('feeds').delete().eq('id', id);
  if (error) { showToast('Failed to remove feed'); return; }
  feeds = feeds.filter(f => f.id !== id);
  articles = articles.filter(a => a.feed_id !== id);
  delete feedArticlesOffset[id];
  delete feedArticlesHasMore[id];
  if (activeFilter === id) activeFilter = 'all';
  saveCache();
  renderFeedSidebar();
  renderArticles();
  closeConfirmModal();
  showToast('Feed removed');
}

function closeConfirmModal(e) {
  if (!e || e.target.id === 'confirm-modal-backdrop')
    closeModal('confirm-modal-backdrop');
}

async function refreshNow(opts) {
  const silent = opts && opts.silent;
  if (!sb || !session) { if (!silent) { showToast('Sign in first'); openAuthModal(); } return; }
  const now = Date.now();
  if (now - lastRefreshAt < REFRESH_MIN_INTERVAL_MS) {
    if (!silent) showToast('Please wait a minute before refreshing again');
    return;
  }
  lastRefreshAt = now;

  const btn = document.getElementById('refresh-btn');
  if (btn) { btn.disabled = true; btn.setAttribute('aria-label', 'Refreshing'); btn.setAttribute('aria-busy', 'true'); }

  try {
    const { data, error } = await sb.functions.invoke('fetch-feeds');
    if (error) throw error;
    const failed = (data?.results || []).filter(result => !result.ok).length;
    if (failed) showToast(`${failed} feed${failed === 1 ? '' : 's'} could not refresh. Try again later.`);
    else if (!silent) showToast('Refreshed');
  } catch (e) {
    console.error('refreshNow failed', e);
    if (!silent) showToast('Refresh failed. Try again later.');
  } finally {
    try {
      // Allow server writes to settle, including read markers moved to new GUIDs.
      await new Promise(resolve => setTimeout(resolve, 2000));
      // Keep the spinner running until the refreshed data is actually rendered.
      await Promise.all([loadFeeds(), loadArticles(), loadReads()]);
    } finally {
      if (btn) { btn.disabled = false; btn.setAttribute('aria-label', 'Refresh'); btn.removeAttribute('aria-busy'); }
    }
  }
}

async function loadFeeds() {
  if (!sb || !session) return;
  const userId = session.user.id;
  const { data, error } = await sb.from('feeds').select('*').order('position', { ascending: true });
  if (session?.user.id !== userId) return;
  if (error) { console.error('loadFeeds failed', error); return; }
  feeds = data || [];
  await loadFolders();
  // Feed list is authoritative: drop cached articles whose feed no longer
  // exists (e.g. removed on another device). Only after a successful load, so
  // a failed fetch never wipes the offline cache.
  dropOrphanedArticles();
  saveCache();
  renderFeedSidebar();
  updateSyncStatus();
}

async function loadArticles() {
  if (!sb || !session) return;
  const userId = session.user.id;
  const version = ++articleLoadVersion;
  const { data, error } = await sb.from('articles')
    .select('id,feed_id,guid,link,title,summary,published_at')
    .order('published_at', { ascending: false })
    .order('id', { ascending: false })
    .range(0, ALL_ARTICLES_LIMIT - 1);
  if (error) { console.error('loadArticles failed', error); return; }
  if (session?.user.id !== userId || version !== articleLoadVersion) return;
  // Replace the refreshed window: purged rows must not live forever in cache.
  articles = [];
  feedArticlesOffset = {};
  feedArticlesHasMore = {};
  mergeArticles(data || []);
  allArticlesOffset = (data || []).length;
  allArticlesHasMore = (data || []).length === ALL_ARTICLES_LIMIT;
  saveCache();
  renderFeedSidebar();
  renderArticles();
  if (activeFilter.startsWith('folder:')) await Promise.all(libraryFeedIds(activeFilter.slice(7)).map(loadArticlesForFeed));
  else if (activeFilter !== 'all') await loadArticlesForFeed(activeFilter);
}

async function loadArticlesForFeed(feedId) {
  if (!sb || !session) return;
  const userId = session.user.id;
  const version = articleLoadVersion;
  const { data, error } = await sb.from('articles')
    .select('id,feed_id,guid,link,title,summary,published_at')
    .eq('feed_id', feedId)
    .order('published_at', { ascending: false })
    .order('id', { ascending: false })
    .range(0, PER_FEED_ARTICLES_LIMIT - 1);
  if (error) { console.error('loadArticlesForFeed failed', error); return; }
  if (session?.user.id !== userId || version !== articleLoadVersion) return;
  mergeArticles((data || []).map(a => ({ ...a, _loadedForFeed: true })));
  feedArticlesOffset[feedId] = (data || []).length;
  feedArticlesHasMore[feedId] = (data || []).length === PER_FEED_ARTICLES_LIMIT;
  saveCache();
  renderArticles();
}

async function loadMoreArticles() {
  if (activeFilter.startsWith('folder:')) { await loadFolderPage(); return; }
  if (!sb || !session || loadingMoreArticles) return;
  const userId = session.user.id;
  const version = articleLoadVersion;
  loadingMoreArticles = true;
  renderArticles();

  try {
    if (activeFilter === 'all') {
      const { data, error } = await sb.from('articles')
        .select('id,feed_id,guid,link,title,summary,published_at')
        .order('published_at', { ascending: false })
        .order('id', { ascending: false })
        .range(allArticlesOffset, allArticlesOffset + LOAD_MORE_PAGE_SIZE - 1);
      if (error) { console.error('loadMoreArticles failed', error); showToast('Failed to load more'); return; }
      if (session?.user.id !== userId || version !== articleLoadVersion) return;
      mergeArticles(data || []);
      allArticlesOffset += (data || []).length;
      allArticlesHasMore = (data || []).length === LOAD_MORE_PAGE_SIZE;
    } else {
      const feedId = activeFilter;
      const offset = feedArticlesOffset[feedId] || 0;
      const { data, error } = await sb.from('articles')
        .select('id,feed_id,guid,link,title,summary,published_at')
        .eq('feed_id', feedId)
        .order('published_at', { ascending: false })
        .order('id', { ascending: false })
        .range(offset, offset + LOAD_MORE_PAGE_SIZE - 1);
      if (error) { console.error('loadMoreArticles failed', error); showToast('Failed to load more'); return; }
      if (session?.user.id !== userId || version !== articleLoadVersion) return;
      mergeArticles((data || []).map(a => ({ ...a, _loadedForFeed: true })));
      feedArticlesOffset[feedId] = offset + (data || []).length;
      feedArticlesHasMore[feedId] = (data || []).length === LOAD_MORE_PAGE_SIZE;
    }
    saveCache();
  } finally {
    loadingMoreArticles = false;
    renderArticles();
  }
}

function mergeArticles(rows) {
  // Server row IDs change after cleanup; stable identity replaces the cached row.
  for (const row of rows) {
    articles = articles.filter(a => a.id !== row.id && !(a.feed_id === row.feed_id &&
      (a.guid === row.guid || a.link === row.link)));
    articles.push(row);
  }
  recomputeReadIds();
}

// A feed removed on another device cascades its rows away server-side, but this
// device's cache (and any in-flight marker writes) can still reference the old
// feed id. mergeArticles() intentionally never deletes rows it didn't see, so
// without this those leftovers would keep rendering as "Unknown feed" — and,
// once their read markers are replaced from the server, as freshly unread.
function dropOrphanedArticles() {
  const knownFeedIds = new Set(feeds.map(f => f.id));
  const kept = articles.filter(a => knownFeedIds.has(a.feed_id));
  if (kept.length === articles.length) return;
  articles = kept;

  // Markers and pending writes for rows that no longer exist can never match a
  // live feed again (re-adding the same URL gets a new feed id), so drop them
  // too — they would otherwise fail writes or linger in the cached marker set.
  const feedOf = key => key.includes(' ') ? key.slice(0, key.indexOf(' ')) : key;
  for (const key of readMarkers) {
    if (!knownFeedIds.has(feedOf(key))) readMarkers.delete(key);
  }
  for (const key of pendingAddReadKeys) {
    if (!knownFeedIds.has(feedOf(key))) pendingAddReadKeys.delete(key);
  }
  for (const key of pendingRemoveReadKeys) {
    if (!knownFeedIds.has(feedOf(key))) pendingRemoveReadKeys.delete(key);
  }
  for (const feedId of Object.keys(feedArticlesOffset)) {
    if (!knownFeedIds.has(feedId)) delete feedArticlesOffset[feedId];
  }
  for (const feedId of Object.keys(feedArticlesHasMore)) {
    if (!knownFeedIds.has(feedId)) delete feedArticlesHasMore[feedId];
  }
  if (activeFilter !== 'all' && !activeFilter.startsWith('folder:') && !knownFeedIds.has(activeFilter)) activeFilter = 'all';

  recomputeReadIds();
  saveCache();
  renderFeedSidebar();
  renderArticles();
}

async function loadReads() {
  if (!sb || !session) return;
  const userId = session.user.id;
  const stateVersion = readStateVersion;
  const loadVersion = ++readLoadVersion;
  const serverKeys = new Set();
  let offset = 0;

  while (true) {
    const { data, error } = await sb.from('article_reads')
      .select('feed_id,guid')
      .eq('user_id', userId)
      .order('feed_id', { ascending: true })
      .order('guid', { ascending: true })
      .range(offset, offset + READ_MARKERS_PAGE_SIZE - 1);
    if (error) { console.error('loadReads failed', error); return; }
    if (session?.user.id !== userId || stateVersion !== readStateVersion || loadVersion !== readLoadVersion) return;
    if (!data?.length) break;
    data.forEach(r => serverKeys.add(r.feed_id + ' ' + r.guid));
    offset += data.length;
  }

  // Accept other devices' changes while preserving unfinished local writes.
  for (const key of pendingAddReadKeys) {
    if (readMarkers.has(key)) serverKeys.add(key);
  }
  for (const key of pendingRemoveReadKeys) {
    serverKeys.delete(key);
  }
  readMarkers = serverKeys;
  recomputeReadIds();
  saveCache();
  renderArticles();
  renderFeedSidebar();
}

function isSignedIn() { return !!session; }

function updateAccountUI() {
  const connected = isSignedIn();
  [['header-account-dot', 'account-btn-label'], ['settings-account-dot', 'settings-account-label']].forEach(([dotId, labelId]) => {
    const dot = document.getElementById(dotId);
    const label = document.getElementById(labelId);
    if (dot) dot.className = 'sync-status-dot ' + (connected ? 'connected' : 'disconnected');
    if (label) label.textContent = connected ? (session.user.email || 'Signed in') : 'Sign in';
  });
}

function openAuthModal() {
  closeModal('settings-backdrop');
  document.getElementById('auth-error').textContent = '';
  updateAuthModalState();
  openModal('auth-modal-backdrop');
}

function closeAuthModal(e) {
  if (!e || e.target.id === 'auth-modal-backdrop')
    closeModal('auth-modal-backdrop');
}

function onAuthEmailInput() {
  document.getElementById('auth-error').textContent = '';
}

function updateAuthModalState() {
  const connected = isSignedIn();
  document.getElementById('auth-signed-out').style.display = connected ? 'none' : 'block';
  document.getElementById('auth-signed-in').style.display = connected ? 'block' : 'none';
  const saveBtn = document.getElementById('auth-save-btn');
  saveBtn.textContent = connected ? 'Sign out' : 'Send sign-in link';
  saveBtn.onclick = connected ? doSignOut : sendMagicLink;
  if (connected) {
    document.getElementById('auth-status-text').textContent = 'Signed in as ' + session.user.email;
  }
}

async function sendMagicLink() {
  const errEl = document.getElementById('auth-error');
  errEl.textContent = '';
  if (!sb) { errEl.textContent = 'Sign-in is unavailable. Please try again later.'; return; }
  const email = document.getElementById('auth-email').value.trim();
  if (!email) { errEl.textContent = 'Enter your email address.'; return; }

  const btn = document.getElementById('auth-save-btn');
  btn.disabled = true;
  const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.href } });
  btn.disabled = false;
  if (error) { errEl.textContent = error.message; return; }
  showToast('Check your email for the sign-in link');
}

async function doSignOut() {
  if (sb) await sb.auth.signOut();
  session = null;
  resetAccountState();
  saveCache();
  updateAccountUI();
  updateAuthModalState();
  renderFeedSidebar();
  renderArticles();
  showToast('Signed out');
}

function resetAccountState() {
  feeds = [];
  folders = [];
  articles = [];
  readMarkers = new Set();
  readIds = new Set();
  pendingAddReadKeys = new Set();
  pendingRemoveReadKeys = new Set();
  readStateVersion++;
  readLoadVersion++;
  articleLoadVersion++;
  readWriteTokens.clear();
  confirmedReadState.clear();
  allArticlesOffset = 0;
  allArticlesHasMore = true;
  feedArticlesOffset = {};
  feedArticlesHasMore = {};
  expandedArticleId = null;
  activeFilter = 'all';
  lastRefreshAt = 0;
}

async function initAuth() {
  updateAccountUI();
  if (!sb) return;
  const { data: { session: s } } = await sb.auth.getSession();
  session = s;
  updateAccountUI();
  if (session) onSignedIn();

  sb.auth.onAuthStateChange((event, s2) => {
    const previousUserId = session?.user.id;
    session = s2;
    if (previousUserId !== session?.user.id) {
      resetAccountState();
      renderFeedSidebar();
      renderArticles();
        }
    updateAccountUI();
    if (document.getElementById('auth-modal-backdrop').classList.contains('open')) updateAuthModalState();
    if (session && session.user.id !== previousUserId) {
      showToast('Signed in ✓');
      onSignedIn();
    }
  });
}

async function onSignedIn() {
  loadCache();
  await loadFeeds();
  await loadArticles();
  await loadReads();
  renderArticles();
  renderFeedSidebar();
  refreshNow({ silent: true });
}

// Sync other devices' changes without fetching the feeds again.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isSignedIn()) { loadFeeds(); loadArticles(); loadReads(); }
});

function escHtml(s) {
  return (s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function escAttr(s) { return escHtml(s); }

// Escapes each piece separately so the query can never inject markup, and
// supports repeated matches without needing a regex-escaped search term.
function highlightMatch(text, query) {
  const value = text || '';
  const q = (query || '').trim();
  if (!q) return escHtml(value);
  const haystack = value.toLowerCase();
  const needle = q.toLowerCase();
  let result = '';
  let pos = 0;
  let idx = haystack.indexOf(needle, pos);
  while (idx !== -1) {
    result += escHtml(value.slice(pos, idx));
    result += `<mark class="search-highlight">${escHtml(value.slice(idx, idx + q.length))}</mark>`;
    pos = idx + q.length;
    idx = haystack.indexOf(needle, pos);
  }
  return result + escHtml(value.slice(pos));
}

function safeArticleUrl(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.href : '#';
  } catch { return '#'; }
}

function showToast(msg) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 2000);
}

function openModal(id) {
  closeFeedSidebar();
  const backdrop = document.getElementById(id);
  backdrop.returnFocus = document.activeElement;
  backdrop.classList.add('open');
  document.querySelector('header').inert = true;
  document.querySelector('main').inert = true;
  document.body.style.overflow = 'hidden';
  const target = [...backdrop.querySelectorAll('input, button')].find(el => !el.disabled && el.getClientRects().length);
  (target || backdrop.querySelector('[role="dialog"]')).focus();
}

function closeModal(id) {
  const backdrop = document.getElementById(id);
  if (!backdrop.classList.contains('open')) return;
  backdrop.classList.remove('open');
  const anotherModal = document.querySelector('.open > [role="dialog"]');
  document.querySelector('header').inert = !!anotherModal;
  document.querySelector('main').inert = !!anotherModal;
  document.body.style.overflow = anotherModal ? 'hidden' : '';
  const target = backdrop.returnFocus;
  if (target?.isConnected && !target.disabled) target.focus();
  else if (anotherModal) anotherModal.focus();
  else focusLibraryNavigation();
}

const sidebarEl = document.getElementById('navigation-sidebar');
let sidebarSwipe = null;
document.addEventListener('touchstart', e => {
  sidebarSwipe = null;
  if (e.touches.length !== 1 || !window.matchMedia('(max-width: 800px)').matches ||
      e.target.closest('input, textarea, select, .library-drag-handle') ||
      document.querySelector('.open > [role="dialog"]')) return;
  const open = document.body.classList.contains('sidebar-open');
  if (open && !sidebarEl.contains(e.target)) return;
  if (!open && e.target !== document.body && !e.target.closest('main, header')) return;
  const { clientX, clientY } = e.touches[0];
  sidebarSwipe = { x: clientX, y: clientY, open };
}, { passive: true });
document.addEventListener('touchcancel', () => { sidebarSwipe = null; });
document.addEventListener('touchend', e => {
  if (!sidebarSwipe) return;
  const { x, y, open } = sidebarSwipe;
  sidebarSwipe = null;
  const { clientX, clientY } = e.changedTouches[0];
  const distance = open ? x - clientX : clientX - x;
  if (distance < 56 || distance <= Math.abs(y - clientY) * 1.5 ||
      open !== document.body.classList.contains('sidebar-open') ||
      document.querySelector('.open > [role="dialog"]')) return;
  if (e.cancelable) e.preventDefault();
  if (open) {
    closeLibraryMenu();
    closeFeedSidebar();
  } else openFeedSidebar();
}, { passive: false });

// Tapping empty space in the mobile sidebar also closes it.
sidebarEl?.addEventListener('click', e => {
  if (!window.matchMedia('(max-width: 800px)').matches) return;
  if (!document.getElementById('library-menu').inert) return;
  if (!e.target.matches('#navigation-sidebar, #library-tree, .library-children, .sidebar-heading, .sidebar-footer')) return;
  closeFeedSidebar();
});

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !document.getElementById('library-menu').inert) {
    closeLibraryMenu();
    return;
  }
  if (e.key === 'Escape') { closeModal('settings-backdrop'); closeModal('add-feed-modal-backdrop'); closeModal('library-modal-backdrop'); closeLibraryMenu(); closeConfirmModal(); closeFeedPicker(); closeAuthModal(); closeFeedSidebar(); }
  if (e.key !== 'Tab') return;
  const popup = document.querySelector('.open > [role="dialog"]') || (document.body.classList.contains('sidebar-open') && window.matchMedia('(max-width: 800px)').matches ? document.getElementById('navigation-sidebar') : null);
  if (!popup) return;
  const controls = [...popup.querySelectorAll('button, input, select, a[href], [tabindex="0"]')]
    .filter(el => !el.disabled && el.getClientRects().length);
  const first = controls[0];
  const last = controls[controls.length - 1];
  if (!first) { e.preventDefault(); return; }
  if (e.shiftKey && (document.activeElement === first || !controls.includes(document.activeElement))) {
    e.preventDefault(); last.focus();
  } else if (!e.shiftKey && (document.activeElement === last || !controls.includes(document.activeElement))) {
    e.preventDefault(); first.focus();
  }
});

loadCache();
renderFeedSidebar();
updateSyncStatus();
renderArticles();
initAuth();
setInterval(updateSyncStatus, 30000);

// Keep the article controls directly below the header at any screen/font size.
const pageHeader = document.querySelector('header');
function updateHeaderHeight() {
  document.documentElement.style.setProperty('--header-height', `${pageHeader.getBoundingClientRect().height}px`);
}
updateHeaderHeight();
new ResizeObserver(updateHeaderHeight).observe(pageHeader);

// Back-to-top control: only visible once the page is actually scrolled.
const backToTopBtn = document.getElementById('back-to-top');
function updateBackToTop() {
  if (!backToTopBtn) return;
  const show = window.scrollY > 200;
  backToTopBtn.hidden = !show;
  document.body.classList.toggle('show-back-to-top', show);
}
let backToTopFrame = null;
function cancelBackToTop() {
  if (backToTopFrame) cancelAnimationFrame(backToTopFrame);
  backToTopFrame = null;
}
// Animated in JS so it scrolls smoothly even when the browser/OS would
// otherwise jump instantly (e.g. reduced-motion settings).
function scrollToTop() {
  const start = window.scrollY;
  if (start <= 0) return;
  cancelBackToTop();
  const duration = 450;
  const startedAt = performance.now();
  const step = now => {
    const progress = Math.min((now - startedAt) / duration, 1);
    const eased = 1 - Math.pow(1 - progress, 3);
    window.scrollTo(0, Math.round(start * (1 - eased)));
    if (progress < 1) backToTopFrame = requestAnimationFrame(step);
    else backToTopFrame = null;
  };
  backToTopFrame = requestAnimationFrame(step);
}
window.addEventListener('scroll', updateBackToTop, { passive: true });
['wheel', 'touchstart', 'keydown'].forEach(type => window.addEventListener(type, cancelBackToTop, { passive: true }));
updateBackToTop();
