/**
 * Utility functions for HTML text cleaning and entity decoding.
 * Prevents raw HTML entity codes (e.g. &#8217;, &amp;, &quot;) from leaking into
 * user feeds, notification summaries, and AI review drawers.
 */

export function decodeHtmlEntities(raw?: string | null): string {
  if (!raw) return '';
  let text = String(raw);

  // Pass 1: Decode named entities first (resolves double encodings like &amp;#8217; -> &#8217;)
  text = text
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&ndash;/gi, '–')
    .replace(/&mdash;/gi, '—')
    .replace(/&hellip;/gi, '…')
    .replace(/&pound;/gi, '£')
    .replace(/&euro;/gi, '€')
    .replace(/&copy;/gi, '©')
    .replace(/&reg;/gi, '®')
    .replace(/&trade;/gi, '™')
    .replace(/&bull;/gi, '•')
    .replace(/&middot;/gi, '·');

  // Pass 2: Hex entities (e.g. &#x2019;)
  text = text.replace(/&#x([0-9a-fA-F]+);/gi, (_, hex) => {
    try {
      const code = parseInt(hex, 16);
      return !Number.isNaN(code) && code > 0 ? String.fromCodePoint(code) : '';
    } catch {
      return '';
    }
  });

  // Pass 3: Decimal numeric entities (e.g. &#8217; -> ’, &#8220; -> “, &#8221; -> ”, &#038; -> &)
  text = text.replace(/&#(\d+);/gi, (_, dec) => {
    try {
      const code = parseInt(dec, 10);
      return !Number.isNaN(code) && code > 0 ? String.fromCodePoint(code) : '';
    } catch {
      return '';
    }
  });

  // Pass 4: Extra pass for common leftover entities if any
  text = text
    .replace(/&#8217;/g, '’')
    .replace(/&#8216;/g, '‘')
    .replace(/&#8220;/g, '“')
    .replace(/&#8221;/g, '”')
    .replace(/&#8211;/g, '–')
    .replace(/&#8212;/g, '—')
    .replace(/&#8230;/g, '…')
    .replace(/&#038;/g, '&')
    .replace(/&#039;/g, "'")
    .replace(/&#39;/g, "'");

  return text;
}

export function stripAndCleanHtml(raw?: string | null): string {
  if (!raw) return '';
  let str = String(raw)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*[\/]?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  str = decodeHtmlEntities(str);

  // Normalize multi-spaces and excessive newlines
  return str
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

/**
 * Sanitizes an opportunity record before storing in DB or returning in API response.
 */
export function sanitizeOpportunityRecord<T extends Record<string, any>>(record: T): T {
  if (!record || typeof record !== 'object') return record;
  const copy: any = { ...record };

  if (typeof copy.title === 'string') {
    copy.title = decodeHtmlEntities(copy.title).trim();
  }
  if (typeof copy.summary === 'string') {
    copy.summary = decodeHtmlEntities(copy.summary).trim();
  }
  if (typeof copy.fullContent === 'string') {
    copy.fullContent = decodeHtmlEntities(copy.fullContent).trim();
  }
  if (typeof copy.organizationName === 'string') {
    copy.organizationName = decodeHtmlEntities(copy.organizationName).trim();
  }
  if (typeof copy.locationOrCountry === 'string') {
    copy.locationOrCountry = decodeHtmlEntities(copy.locationOrCountry).trim();
  }
  if (typeof copy.benefitOrSalary === 'string') {
    copy.benefitOrSalary = decodeHtmlEntities(copy.benefitOrSalary).trim();
  }
  if (typeof copy.eligibilitySummary === 'string') {
    copy.eligibilitySummary = decodeHtmlEntities(copy.eligibilitySummary).trim();
  }
  if (typeof copy.imageUrl === 'string') {
    copy.imageUrl = decodeHtmlEntities(copy.imageUrl).trim() || null;
  }
  if (Array.isArray(copy.tags)) {
    copy.tags = copy.tags.map((t: any) =>
      typeof t === 'string' ? decodeHtmlEntities(t).trim() : t,
    );
  }

  return copy;
}
