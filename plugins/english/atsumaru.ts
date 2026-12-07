import { load } from 'cheerio';
import { fetchApi } from '@libs/fetch';
import { Plugin } from '@/types/plugin';
import { NovelStatus } from '@libs/novelStatus';

// Atsumaru — https://atsu.moe
// A manga/novel platform; this plugin covers its novel catalog
// (2,669 titles). The catalog/search runs on a public Typesense
// collection; series details, chapter lists and chapter text come
// from the site's JSON API:
//   GET /collections/manga/documents/search?...&filter_by=medium:=Novel
//   GET /api/manga/page?id=<id>              details + scanlation groups
//   GET /api/manga/allChapters?mangaId=<id>  chapters across all groups
//   GET /api/read/novelChapter?mangaId=<id>&chapterId=<id>  text
// A novel can be carried by several scanlation groups; parseNovel
// reads one group's set (the largest, so the book is most complete).

const SITE = 'https://atsu.moe';
const CDN = 'https://cdn.atsu.moe/static/';
const QUERY_BY = 'title,englishTitle,otherNames,authors,acronyms';
const FILTER = 'medium:=Novel && hidden:!=true';
const PER_PAGE = 24;

/**
 * Upper bound on a response this plugin will parse. The chapter-list
 * payload is the big one (a 6,400-chapter novel across two groups is
 * ~1.2 MB); anything far above legitimate responses is a broken or
 * hostile payload, and parsing it would bill the reader's phone.
 */
const MAX_RESPONSE_CHARS = 8000000;

/**
 * Error with the HTTP status attached. Tooling (e.g. the repo's live
 * check) reads `error.status` to tell a site block or outage (403/503)
 * apart from a plugin bug, so always throw fetch failures this way.
 */
function httpError(message: string, status: number): Error {
  const err = new Error(message) as Error & { status?: number };
  err.status = status;
  return err;
}

async function fetchJson(url: string, what: string): Promise<unknown> {
  const res = await fetchApi(url);
  if (!res.ok) {
    throw httpError(`${what}: HTTP ${res.status}`, res.status);
  }
  const text = await res.text();
  if (text.length > MAX_RESPONSE_CHARS) {
    throw new Error(`${what}: response too large (${text.length} chars)`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`${what}: response was not valid JSON`);
  }
  if (!data || typeof data !== 'object') {
    throw new Error(`${what}: response had an unexpected shape`);
  }
  return data;
}

function searchUrl(query: string, sortBy: string, pageNo: number): string {
  return (
    `${SITE}/collections/manga/documents/search` +
    `?q=${encodeURIComponent(query)}` +
    `&query_by=${encodeURIComponent(QUERY_BY)}` +
    `&page=${pageNo}&per_page=${PER_PAGE}` +
    `&filter_by=${encodeURIComponent(FILTER)}` +
    `&sort_by=${encodeURIComponent(sortBy)}`
  );
}

type SearchHit = {
  document?: {
    id?: string;
    title?: string;
    englishTitle?: string;
    poster?: string;
  };
};

type NovelCard = {
  name: string;
  /** The series id used by the /api endpoints (e.g. "8kL3"). */
  path: string;
  cover?: string;
};

/** One Typesense search response (catalog listing or search results). */
function parseNovelCards(data: unknown): NovelCard[] {
  const res = data as { hits?: SearchHit[] };
  if (!Array.isArray(res.hits)) {
    // An error payload or a changed shape must surface as a failure,
    // not as an empty catalog page.
    throw new Error('Novel list response had an unexpected shape');
  }
  const cards: NovelCard[] = [];
  for (const hit of res.hits) {
    const doc = (hit && hit.document) || {};
    if (typeof doc.id !== 'string' || !doc.id) continue;
    cards.push({
      name: String(doc.title || doc.englishTitle || doc.id),
      path: doc.id,
      cover:
        typeof doc.poster === 'string' && doc.poster
          ? 'https://cdn.atsu.moe' + doc.poster
          : undefined,
    });
  }
  return cards;
}

type NovelDetails = {
  name: string;
  cover?: string;
  summary?: string;
  genres: string[];
  /** Raw site status, e.g. "Ongoing" / "Completed". */
  statusRaw: string;
  /** Scanlation group ids, in the site's own preference order. */
  scanlatorIds: string[];
};

type PageResponse = {
  mangaPage?: {
    title?: string;
    englishTitle?: string;
    synopsis?: string;
    status?: string;
    genres?: { name?: string }[];
    scanlators?: { id?: string }[];
    poster?: { image?: string };
  };
};

/** GET /api/manga/page — series details. */
function parseNovelDetails(data: unknown): NovelDetails {
  const page = (data as PageResponse).mangaPage;
  if (!page || typeof page !== 'object') {
    throw new Error('Novel response had an unexpected shape');
  }
  const genres: string[] = [];
  if (Array.isArray(page.genres)) {
    for (const g of page.genres) {
      if (g && typeof g.name === 'string' && g.name) genres.push(g.name);
    }
  }
  const scanlatorIds: string[] = [];
  if (Array.isArray(page.scanlators)) {
    for (const s of page.scanlators) {
      if (s && typeof s.id === 'string' && s.id) scanlatorIds.push(s.id);
    }
  }
  const poster = page.poster || {};
  return {
    name: String(page.title || page.englishTitle || ''),
    cover:
      typeof poster.image === 'string' && poster.image
        ? CDN + poster.image
        : undefined,
    summary:
      typeof page.synopsis === 'string' && page.synopsis
        ? page.synopsis
        : undefined,
    genres,
    statusRaw: typeof page.status === 'string' ? page.status : '',
    scanlatorIds,
  };
}

type ChapterEntry = {
  id: string;
  scanId: string;
  number: number;
  title: string;
};

type ChaptersResponse = {
  chapters?: {
    id?: string;
    scanlationMangaId?: string;
    number?: number | string;
    title?: string;
  }[];
};

/** GET /api/manga/allChapters — raw entries across all groups. */
function parseAllChapters(data: unknown): ChapterEntry[] {
  const res = data as ChaptersResponse;
  if (!Array.isArray(res.chapters)) {
    throw new Error('Chapter list response had an unexpected shape');
  }
  const entries: ChapterEntry[] = [];
  for (const c of res.chapters) {
    if (!c || typeof c.id !== 'string' || !c.id) continue;
    const num =
      typeof c.number === 'number' ? c.number : parseFloat(String(c.number));
    if (!isFinite(num)) continue;
    entries.push({
      id: c.id,
      scanId:
        typeof c.scanlationMangaId === 'string' ? c.scanlationMangaId : '',
      number: num,
      title: String(c.title || 'Chapter ' + num),
    });
  }
  return entries;
}

/**
 * Reduce the all-groups chapter dump to ONE group's set: the group with
 * the most chapters (ties broken by the site's own group order), sorted
 * ascending by chapter number, duplicates by number dropped.
 */
function chooseChapterSet(
  entries: ChapterEntry[],
  preferredOrder: string[],
): ChapterEntry[] {
  const byGroup = new Map<string, ChapterEntry[]>();
  for (const e of entries) {
    const list = byGroup.get(e.scanId);
    if (list) list.push(e);
    else byGroup.set(e.scanId, [e]);
  }
  let best: ChapterEntry[] = [];
  let bestRank = Infinity;
  byGroup.forEach((list, scanId) => {
    const idx = preferredOrder.indexOf(scanId);
    const rank = idx < 0 ? preferredOrder.length : idx;
    if (
      list.length > best.length ||
      (list.length === best.length && rank < bestRank)
    ) {
      best = list;
      bestRank = rank;
    }
  });
  const sorted = best.slice().sort((a, b) => a.number - b.number);
  const seen = new Set<number>();
  const out: ChapterEntry[] = [];
  for (const e of sorted) {
    if (seen.has(e.number)) continue;
    seen.add(e.number);
    out.push(e);
  }
  return out;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// A paragraph may contain literal angle-bracketed names. Only interpret it as
// HTML when it contains a recognised closing tag or a standalone HTML element.
const blockTags =
  'p div section article aside figure figcaption blockquote pre h1 h2 h3 h4 h5 h6 ul ol li dl dt dd table caption thead tbody tfoot tr th td details summary hr'.split(
    ' ',
  );
const inlineTags =
  'a b strong i em u s del ins mark small sub sup ruby rt rp code kbd span q cite abbr time br wbr img'.split(
    ' ',
  );
const tags = blockTags.concat(inlineTags);
const chapterTags = new Set(tags);
const globalAttributes = ['class', 'title', 'lang', 'dir', 'id'];
const cellAttributes = ['colspan', 'rowspan', 'scope'];
const attributesByTag: Record<string, string[]> = {
  img: ['alt', 'width', 'height'],
  th: cellAttributes,
  td: cellAttributes,
  ol: ['start', 'reversed', 'type'],
  li: ['value'],
};
const chapterMarkup = new RegExp(
  '</(?:' + tags.join('|') + ')\\s*>|<(?:br|wbr|hr|img)(?=[\\s/>])',
  'i',
);

function chapterUrl(value: string, isImage: boolean): string | undefined {
  if (!value.trim()) return;
  if (!isImage && value.startsWith('#')) return value;
  try {
    const base = isImage && value.startsWith('/static/') ? CDN : SITE;
    const url = new URL(value, base);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url.href;
  } catch {
    // A malformed link should not hide its text or the rest of the chapter.
  }
}

// Keep typography and box decoration in readers that support inline CSS.
// Only simple CSS values and numeric colour functions belong in these styles.
const readingStyleProperty =
  /^(?:color|background(?:-color)?|border(?:-(?:top|right|bottom|left))?(?:-(?:width|style|color))?|border-radius|padding(?:-(?:top|right|bottom|left))?|margin(?:-(?:top|right|bottom|left))?|text-(?:align|decoration|indent)|font-(?:style|weight|size)|line-height|white-space)$/i;
const readingStyleValue =
  /^(?:[a-z0-9#.,%+\s-]|(?:rgba?|hsla?)\([\d.%+,/\s-]+\))+$/i;

function readingStyle(style: string): string {
  return style
    .split(';')
    .filter(declaration => {
      const separator = declaration.indexOf(':');
      if (separator < 0) return false;
      return (
        readingStyleProperty.test(declaration.slice(0, separator).trim()) &&
        readingStyleValue.test(declaration.slice(separator + 1).trim())
      );
    })
    .join(';')
    .trim();
}

// Atsumaru displays a quote bar beside standalone bracketed lines. Its
// paragraph API can return those lines as ordinary strings without any CSS.
const bracketedLine = /^\[[^[\]\r\n]+\]$/;
const quoteBarStyle =
  'border-left:4px solid rgba(128,128,128,.38);padding-left:12px;border-radius:2px';

function paragraphHtml(html: string, quote: boolean, italic = false): string {
  const styles: string[] = [];
  if (quote) styles.push(quoteBarStyle);
  if (italic) styles.push('font-style:italic');
  const style = styles.length ? ' style="' + styles.join(';') + '"' : '';
  return '<p' + style + '>' + html + '</p>';
}

/**
 * `speech` is a speaker's line (kind "constellation"): italic, never the
 * quote bar, even when it is a standalone bracketed line.
 */
function renderParagraph(text: string, speech = false): string {
  if (!chapterMarkup.test(text)) {
    return paragraphHtml(
      escapeHtml(text).replace(/\r\n?|\n/g, '<br>'),
      !speech && bracketedLine.test(text),
      speech,
    );
  }

  const $ = load(text, null, false);
  $(
    'script, style, iframe, object, embed, template, svg, math, noscript, textarea, title, xmp, noembed, noframes, plaintext',
  ).remove();
  $('*').each((_, el) => {
    const node = $(el);
    if (!chapterTags.has(el.name)) {
      node.replaceWith(node.contents());
      return;
    }
    for (const attr of Object.keys(el.attribs)) {
      if (
        (el.name === 'img' && attr === 'src') ||
        (el.name === 'a' && attr === 'href')
      ) {
        const url = chapterUrl(el.attribs[attr], el.name === 'img');
        if (url) node.attr(attr, url);
        else node.removeAttr(attr);
      } else if (attr === 'style') {
        const style = readingStyle(el.attribs.style);
        if (style) node.attr('style', style);
        else node.removeAttr('style');
      } else if (
        !globalAttributes.includes(attr) &&
        !attributesByTag[el.name]?.includes(attr)
      ) {
        node.removeAttr(attr);
      }
    }
  });
  $('img:not([src])').each((_, el) => {
    $(el).replaceWith(escapeHtml($(el).attr('alt') || ''));
  });
  if (!$.root().text().trim() && !$('img, hr').length) return '';
  const blocks = $(blockTags.join(','));
  if (!blocks.length) {
    return paragraphHtml(
      $.root().html() || '',
      !speech &&
        !$('br, img').length &&
        bracketedLine.test($.root().text().trim()),
      speech,
    );
  }
  $('p, div, blockquote').each((_, el) => {
    const node = $(el);
    if (
      !speech &&
      bracketedLine.test(node.text().trim()) &&
      !node.find('br, img, ' + blockTags.join(',')).length &&
      !node.parents('[style]').length
    ) {
      // Put the source's inline declarations last so its own styling wins.
      node.attr('style', quoteBarStyle + ';' + (node.attr('style') || ''));
    }
  });
  return $.root().html() || '';
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

type ChapterImage = {
  /** Inserted before paragraphs[at]; paragraphs.length means "at the end". */
  at?: number;
  alt?: string;
  /** Path under the CDN's /static/ root, e.g. "novel-images/<hash>.avif". */
  key?: string;
  caption?: string;
};

type NovelChapterResponse = {
  readNovelChapter?: {
    paragraphs?: string[];
    /**
     * Parallel to paragraphs. "" is prose; the site's reader also knows
     * "note", "system", "constellation", "quote" and "window".
     */
    kinds?: string[];
    images?: ChapterImage[];
  };
};

// Inline styles, not a <style> block: they survive in every reader that
// takes the plugin's HTML, and they do not depend on the reader's theme.
const WINDOW_STYLE =
  'margin:1em 0;padding:.75em 1em;border:1px solid rgba(128,128,128,.5);border-radius:6px;';
const QUOTE_GROUP_STYLE = 'margin:1em 0;' + quoteBarStyle + ';';
const TITLE_STYLE = 'text-align:center;font-weight:600;text-indent:0;';
const FLUSH_STYLE = 'text-indent:0;';
const NOTE_STYLE = 'opacity:.7;text-indent:0;';

/** CDN url for an image key, or undefined for anything that is not a plain path. */
function imageUrl(key: unknown): string | undefined {
  if (typeof key !== 'string') return undefined;
  const path = key.replace(/^\/+/, '');
  if (!path || path.indexOf('..') >= 0 || path.indexOf(':') >= 0) {
    return undefined;
  }
  return CDN + path;
}

function imageHtml(img: ChapterImage): string {
  const src = imageUrl(img.key);
  if (!src) return '';
  const alt = typeof img.alt === 'string' ? img.alt : '';
  const caption = typeof img.caption === 'string' ? img.caption.trim() : '';
  return (
    '<figure style="margin:1em 0;text-align:center;">' +
    `<img src="${escapeAttr(src)}" alt="${escapeAttr(alt)}" ` +
    'style="max-width:100%;height:auto;">' +
    (caption
      ? `<figcaption style="font-size:.85em;opacity:.75;">${escapeHtml(
          caption,
        )}</figcaption>`
      : '') +
    '</figure>'
  );
}

type Group = { kind: 'window' | 'quote'; texts: string[] };

/** A run of consecutive "window" or "quote" paragraphs, as one framed block. */
function groupHtml(group: Group): string {
  const last = group.texts.length - 1;
  const items = group.texts.map((text, i) => {
    let style = group.kind === 'window' && i === 0 ? TITLE_STYLE : FLUSH_STYLE;
    if (i === last) style += 'margin-bottom:0;';
    return `<p style="${style}">${escapeHtml(text)}</p>`;
  });
  const frame = group.kind === 'window' ? WINDOW_STYLE : QUOTE_GROUP_STYLE;
  return `<div style="${frame}">${items.join('')}</div>`;
}

/**
 * Chapter body from GET /api/read/novelChapter: paragraphs plus two side
 * arrays the site's own reader uses.
 *   kinds[i]  "note" is a muted translator note; "window" (bordered box,
 *             first line is its title) and "quote" (bar on the left) group
 *             consecutive paragraphs of the same kind into one block.
 *             "constellation" (a speaker's bracketed line) is italic with
 *             no bar. Everything else, including "system" lines, goes
 *             through renderParagraph like prose, which also handles HTML
 *             inside a paragraph and the bar on standalone bracketed lines.
 *   images[]  illustrations, each placed before paragraphs[at].
 */
function parseChapterBody(data: unknown): string {
  const res = data as NovelChapterResponse;
  const rc = res.readNovelChapter;
  if (!rc || !Array.isArray(rc.paragraphs)) {
    throw new Error('Chapter response had an unexpected shape');
  }
  const paragraphs = rc.paragraphs;
  const kinds = Array.isArray(rc.kinds) ? rc.kinds : [];

  const imagesAt = new Map<number, string[]>();
  if (Array.isArray(rc.images)) {
    for (const img of rc.images) {
      if (!img || typeof img !== 'object') continue;
      const html = imageHtml(img);
      if (!html) continue;
      const raw =
        typeof img.at === 'number' && isFinite(img.at) ? Math.floor(img.at) : 0;
      const at = Math.min(Math.max(raw, 0), paragraphs.length);
      const list = imagesAt.get(at);
      if (list) list.push(html);
      else imagesAt.set(at, [html]);
    }
  }

  const out: string[] = [];
  let group: Group | undefined;
  const flush = () => {
    if (group) out.push(groupHtml(group));
    group = undefined;
  };

  for (let i = 0; i <= paragraphs.length; i++) {
    const images = imagesAt.get(i);
    if (images) {
      flush();
      for (const html of images) out.push(html);
    }
    if (i === paragraphs.length) break;
    const p = paragraphs[i];
    if (typeof p !== 'string') continue;
    const text = p.trim();
    if (!text) continue;
    const kind = typeof kinds[i] === 'string' ? kinds[i] : '';
    if (kind === 'window' || kind === 'quote') {
      if (group && group.kind !== kind) flush();
      if (!group) group = { kind, texts: [] };
      group.texts.push(text);
      continue;
    }
    flush();
    if (kind === 'note') {
      out.push(`<p style="${NOTE_STYLE}">${escapeHtml(text)}</p>`);
      continue;
    }
    const html = renderParagraph(text, kind === 'constellation');
    if (html) out.push(html);
  }
  flush();
  return out.join('\n');
}

class Atsumaru implements Plugin.PluginBase {
  id = 'atsumaru';
  name = 'Atsumaru';
  icon = 'src/en/atsumaru/icon.png';
  site = 'https://atsu.moe';
  version = '1.1.4';

  async popularNovels(
    pageNo: number,
    options: Plugin.PopularNovelsOptions,
  ): Promise<Plugin.NovelItem[]> {
    const sortBy =
      options && options.showLatestNovels ? 'dateAdded:desc' : 'views:desc';
    const data = await fetchJson(
      searchUrl('*', sortBy, pageNo),
      'Failed to load popular novels',
    );
    return parseNovelCards(data);
  }

  async parseNovel(novelPath: string): Promise<Plugin.SourceNovel> {
    const id = novelPath.replace(/^\/+|\/+$/g, '');
    const details = parseNovelDetails(
      await fetchJson(
        `${SITE}/api/manga/page?id=${encodeURIComponent(id)}`,
        'Failed to load novel',
      ),
    );
    if (!details.name) {
      throw new Error('Could not load the novel ' + novelPath);
    }
    const all = parseAllChapters(
      await fetchJson(
        `${SITE}/api/manga/allChapters?mangaId=${encodeURIComponent(id)}`,
        'Failed to load chapter list',
      ),
    );
    const set = chooseChapterSet(all, details.scanlatorIds);
    const chapters: Plugin.ChapterItem[] = set.map(e => ({
      name: e.title,
      path: `${id}/${e.id}`,
      chapterNumber: e.number,
    }));
    const raw = details.statusRaw.toLowerCase();
    const status =
      details.statusRaw === 'Completed'
        ? NovelStatus.Completed
        : details.statusRaw === 'Ongoing'
          ? NovelStatus.Ongoing
          : raw.indexOf('hiatus') >= 0
            ? NovelStatus.OnHiatus
            : raw.indexOf('cancel') >= 0
              ? NovelStatus.Cancelled
              : NovelStatus.Unknown;
    return {
      path: novelPath,
      name: details.name,
      cover: details.cover,
      summary: details.summary,
      genres: details.genres.length ? details.genres.join(', ') : undefined,
      status,
      chapters,
    };
  }

  async parseChapter(chapterPath: string): Promise<string> {
    const parts = chapterPath.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) {
      throw new Error('Unexpected chapter path: ' + chapterPath);
    }
    const url =
      `${SITE}/api/read/novelChapter?mangaId=${encodeURIComponent(parts[0])}` +
      `&chapterId=${encodeURIComponent(parts[1])}`;
    const content = parseChapterBody(
      await fetchJson(url, 'Failed to load chapter'),
    );
    if (!content) {
      throw new Error('Chapter content not found');
    }
    return content;
  }

  async searchNovels(
    searchTerm: string,
    pageNo: number,
  ): Promise<Plugin.NovelItem[]> {
    const data = await fetchJson(
      searchUrl(searchTerm, 'views:desc', pageNo),
      'Failed to search novels',
    );
    return parseNovelCards(data);
  }

  resolveUrl = (path: string) => {
    if (/^https?:\/\//i.test(path)) return path;
    if (path.indexOf('//') === 0) return 'https:' + path;
    return `${this.site}/title/${path}`;
  };
}

export default new Atsumaru();
