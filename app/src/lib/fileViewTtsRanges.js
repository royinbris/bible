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

export function buildFileViewPlaylist(container) {
  const playlist = [];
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
      if (parts.length) playlist.push({ text: original, parts });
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

export function markFileViewSentence(parts) {
  // Older Safari versions need inline spans. Restore the original text nodes
  // so the coordinates for every other sentence remain valid.
  const restoreParts = parts.map(({ node, start, end }) => {
    const before = document.createTextNode(node.data.slice(0, start));
    const after = document.createTextNode(node.data.slice(end));
    const mark = document.createElement('span');
    mark.className = 'fileview-tts-mark';
    mark.textContent = node.data.slice(start, end);
    node.replaceWith(before, mark, after);
    return () => {
      if (!mark.parentNode) return;
      mark.replaceWith(node);
      before.remove();
      after.remove();
    };
  });
  return () => restoreParts.forEach((restore) => restore());
}
