const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'DD', 'DIV', 'DL', 'DT',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
  'TD', 'TH', 'TR', 'UL',
]);

const sentenceSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'sentence' })
  : null;

function splitSentences(text) {
  if (sentenceSegmenter) return sentenceSegmenter.segment(text);

  // Keep closing quotes and brackets next to the punctuation they follow.
  return Array.from(text.matchAll(/.+?(?:[.!?…。！？]+["'”’»）)\]}]*(?=\s|$)|$)/gsu), (match) => ({
    segment: match[0],
    index: match.index,
  }));
}

export function getChapterHeadings(container, { includeHidden = false } = {}) {
  const headings = Array.from(container.querySelectorAll('h1, h2, h3, h4, h5, h6'))
    .map((element) => ({
      element,
      level: Number(element.tagName.slice(1)),
      title: element.textContent.trim(),
    }))
    .filter(({ element, title }) => title && (includeHidden || element.getClientRects().length));
  const namedChapters = headings.filter(({ title }) =>
    /^(?:chapter\b|챕터(?:\s|\d|$)|제\s*\d+\s*장|\d+\s*장(?:\s|[.:：]|$))/iu.test(title)
  );
  if (namedChapters.length) return new Map(namedChapters.map(({ element, title }) => [element, title]));

  // A single document title often sits above the actual sections.
  const levels = [...new Set(headings.map(({ level }) => level))].sort((a, b) => a - b);
  const topHeadings = headings.filter(({ level }) => level === levels[0]);
  const chapterLevel = topHeadings.length === 1 ? levels[1] ?? levels[0] : levels[0];
  return new Map(headings.filter(({ level }) => level === chapterLevel)
    .map(({ element, title }) => [element, title]));
}

export function getChapterAtViewport(container, headings) {
  const viewport = container.getBoundingClientRect();
  const style = getComputedStyle(container);
  const padding = parseFloat(style.paddingLeft);
  const gap = parseFloat(style.columnGap) || 0;
  const columnWidth = (container.clientWidth - padding - parseFloat(style.paddingRight) + gap) / 2;
  const currentColumn = style.columnCount === '2' && columnWidth > 0
    ? Math.floor((container.scrollLeft + 1) / columnWidth)
    : 0;

  let chapter = headings.values().next().value ?? null;
  for (const [heading, title] of headings) {
    const rect = heading.getClientRects()[0];
    if (!rect) continue;
    const headingColumn = style.columnCount === '2' && columnWidth > 0
      ? Math.floor((rect.left - viewport.left + container.scrollLeft - padding + 1) / columnWidth)
      : 0;
    if (headingColumn < currentColumn ||
        (headingColumn === currentColumn && rect.top <= viewport.top + 24)) {
      chapter = title;
    }
  }
  return chapter;
}

export function buildFileViewPlaylist(container) {
  const playlist = [];
  const chapterHeadings = getChapterHeadings(container);
  let chapter = null;
  let text = '';
  let nodes = [];

  const flush = () => {
    let cursor = 0;
    for (const { segment, index } of splitSentences(text)) {
      const original = segment.trim();
      if (!original) continue;
      const start = index + segment.length - segment.trimStart().length;
      const end = start + original.length;
      while (nodes[cursor]?.end <= start) cursor++;

      const parts = [];
      for (let i = cursor; i < nodes.length && nodes[i].start < end; i++) {
        const { node, start: nodeStart, end: nodeEnd } = nodes[i];
        parts.push({
          node,
          start: Math.max(start, nodeStart) - nodeStart,
          end: Math.min(end, nodeEnd) - nodeStart,
        });
      }
      if (parts.length) playlist.push({ text: original, parts, chapter });
    }
    text = '';
    nodes = [];
  };

  const walk = (parent) => {
    for (const child of parent.childNodes) {
      if (child.nodeType === Node.TEXT_NODE && child.data) {
        const start = text.length;
        text += child.data;
        nodes.push({ node: child, start, end: text.length });
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        if (child.matches('script, style, template, [hidden]')) continue;
        if (!child.classList.contains('fileview-en')) {
          const style = getComputedStyle(child);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
        }
        const boundary = BLOCK_TAGS.has(child.tagName) || child.tagName === 'BR';
        if (boundary) flush();
        if (chapterHeadings.has(child)) chapter = chapterHeadings.get(child);
        walk(child);
        if (boundary) flush();
      }
    }
  };

  walk(container);
  flush();
  return playlist;
}

export function getFileViewSentenceRange(container, { parts }) {
  const first = parts[0];
  const last = parts.at(-1);
  if (!container.contains(first.node) || !container.contains(last.node)) return null;
  const range = document.createRange();
  range.setStart(first.node, first.start);
  range.setEnd(last.node, last.end);
  return range;
}

export function paintFileViewHighlight(container, layer, sentence) {
  let frame;
  const paint = () => {
    const range = getFileViewSentenceRange(container, sentence);
    const bounds = layer.getBoundingClientRect();
    const lines = [];

    for (const rect of range?.getClientRects() ?? []) {
      if (!rect.width || !rect.height) continue;
      const line = lines.find((item) => {
        const overlap = Math.min(item.bottom, rect.bottom) - Math.max(item.top, rect.top);
        return overlap > rect.height / 2 && rect.left <= item.right + 2 && rect.right >= item.left - 2;
      });
      if (line) {
        line.left = Math.min(line.left, rect.left);
        line.right = Math.max(line.right, rect.right);
        line.top = Math.min(line.top, rect.top);
        line.bottom = Math.max(line.bottom, rect.bottom);
      } else {
        lines.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
      }
    }

    layer.replaceChildren(...lines.map(({ left, right, top, bottom }) => {
      const mark = document.createElement('div');
      mark.className = 'fileview-tts-mark';
      mark.style.left = `${left - bounds.left - 2}px`;
      mark.style.top = `${top - bounds.top}px`;
      mark.style.width = `${right - left + 4}px`;
      mark.style.height = `${bottom - top}px`;
      return mark;
    }));
  };
  const schedulePaint = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(paint);
  };
  const resize = new ResizeObserver(schedulePaint);
  resize.observe(container);
  const layout = new MutationObserver(schedulePaint);
  layout.observe(container, { attributes: true, attributeFilter: ['style'] });
  container.addEventListener('scroll', schedulePaint, { passive: true });
  window.addEventListener('resize', schedulePaint);
  document.fonts?.addEventListener('loadingdone', schedulePaint);
  paint();

  return () => {
    cancelAnimationFrame(frame);
    resize.disconnect();
    layout.disconnect();
    container.removeEventListener('scroll', schedulePaint);
    window.removeEventListener('resize', schedulePaint);
    document.fonts?.removeEventListener('loadingdone', schedulePaint);
    layer.replaceChildren();
  };
}
