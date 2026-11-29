import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {dirname, join, sep} from 'node:path';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {clean, singleLine, type Chapter, type ContentsItem, type Ebook} from './model.js';
import type {ReadOptions} from './ebook.js';
import type {PDFDocumentProxy, PDFPageProxy} from 'pdfjs-dist';

type Fragment = {text: string; x: number; y: number; width: number; height: number; rtl: boolean};
type Line = Fragment;
const MAX_PAGES = 10_000, MAX_CHARACTERS = 64 * 1024 * 1024;

async function pageText(page: PDFPageProxy): Promise<{text: string; lines: Line[]}> {
  const content = await page.getTextContent();
  if (content.items.length > 100_000) throw new Error('A PDF page exceeds the text complexity limit.');
  const viewport = page.getViewport({scale: 1}), v = viewport.transform;
  const fragments: Fragment[] = [];
  for (const item of content.items) {
    if (!('str' in item)) continue;
    const text = clean(item.str).replace(/\s+/g, ' ');
    if (!text.trim()) continue;
    const t = item.transform;
    const x = v[0]! * t[4] + v[2]! * t[5] + v[4]!;
    const y = v[1]! * t[4] + v[3]! * t[5] + v[5]!;
    const height = Math.max(1, item.height), width = Math.abs(item.width);
    if ([x, y, height, width].every(Number.isFinite)) fragments.push({text, x, y, width, height, rtl: item.dir === 'rtl'});
  }
  fragments.sort((a, b) => a.y - b.y || a.x - b.x);
  const rows: Fragment[][] = [];
  for (const fragment of fragments) {
    const row = rows.at(-1), first = row?.[0];
    if (first && Math.abs(first.y - fragment.y) <= Math.min(first.height, fragment.height) * .4) row!.push(fragment);
    else rows.push([fragment]);
  }
  const lines: Line[] = [], gaps: {left: number; right: number}[] = [];
  for (const row of rows) {
    row.sort((a, b) => a.x - b.x);
    const segments: Fragment[][] = [];
    for (const fragment of row) {
      const segment = segments.at(-1), previous = segment?.at(-1);
      if (previous && fragment.x - previous.x - previous.width < Math.max(24, fragment.height * 2.5)) segment!.push(fragment);
      else {
        if (previous) gaps.push({left: previous.x + previous.width, right: fragment.x});
        segments.push([fragment]);
      }
    }
    for (const segment of segments) {
      const left = segment[0]!, right = segment.at(-1)!;
      const ordered = left.rtl ? [...segment].reverse() : segment;
      let text = '';
      for (let i = 0; i < ordered.length; i++) {
        const part = ordered[i]!, previous = ordered[i - 1];
        const gap = previous ? part.rtl ? previous.x - part.x - part.width : part.x - previous.x - previous.width : 0;
        if (text && !/\s$/.test(text) && !/^\s/.test(part.text) && gap > part.height * .12) text += ' ';
        text += part.text;
      }
      lines.push({text: text.trim(), x: left.x, y: left.y, width: right.x + right.width - left.x, height: Math.max(...segment.map(part => part.height)), rtl: left.rtl});
    }
  }
  // A persistent vertical gutter suggests two columns. Full-width lines split
  // the page into reading regions, keeping headings above their columns.
  const events = gaps.flatMap(gap => [{x: gap.left + 1, delta: 1}, {x: gap.right - 1, delta: -1}]).sort((a, b) => a.x - b.x || a.delta - b.delta);
  let count = 0, best = 0, gutter = 0;
  for (let i = 0; i < events.length - 1; i++) {
    const event = events[i]!; count += event.delta;
    const x = (event.x + events[i + 1]!.x) / 2;
    if (count > best && x > viewport.width * .2 && x < viewport.width * .8) {best = count; gutter = x;}
  }
  const regions: Line[][] = [];
  if (best >= 3) {
    let left: Line[] = [], right: Line[] = [];
    const flush = () => {if (left.length) regions.push(left); if (right.length) regions.push(right); left = []; right = [];};
    for (const line of lines) {
      if (line.x < gutter && line.x + line.width > gutter) {flush(); regions.push([line]);}
      else (line.x >= gutter ? right : left).push(line);
    }
    flush();
  } else regions.push(lines);
  let text = '';
  for (const region of regions) {
    if (text) text += '\n\n';
    for (let i = 0; i < region.length; i++) {
      const line = region[i]!, previous = region[i - 1];
      if (previous) {
        const paragraph = line.y - previous.y > Math.max(line.height, previous.height) * 1.6 || Math.abs(line.height - previous.height) > Math.min(line.height, previous.height) * .2 || /^(?:[•*\-]|\d+[.)])\s/.test(line.text);
        text += paragraph ? '\n\n' : /[-\u00ad]$/.test(text) ? '' : ' ';
      }
      text += line.text;
    }
  }
  return {text: text.replace(/\u00ad/g, '').trim(), lines};
}

async function pdfContents(document: PDFDocumentProxy, pages: Chapter[], lines: Line[][], signal?: AbortSignal): Promise<ContentsItem[]> {
  const result: ContentsItem[] = [];
  const outline = await document.getOutline().catch(() => null);
  const walk = async (items: NonNullable<typeof outline>, depth: number): Promise<void> => {
    for (const item of items) {
      signal?.throwIfAborted();
      try {
        const dest = typeof item.dest === 'string' ? await document.getDestination(item.dest) : item.dest;
        if (Array.isArray(dest) && dest[0] !== undefined) {
          const index = typeof dest[0] === 'number' ? dest[0] : await document.getPageIndex(dest[0]);
          if (pages[index]) {
            // Page is the stable source unit. Resolve vertical destinations
            // when their text is identifiable; otherwise open the page start.
            const top = dest[1]?.name === 'XYZ' ? dest[3] : dest[1]?.name === 'FitH' ? dest[2] : undefined;
            let offset = 0;
            if (typeof top === 'number') {
              const page = await document.getPage(index + 1), viewport = page.getViewport({scale: 1});
              const [, y] = viewport.convertToViewportPoint(0, top);
              const target = lines[index]?.find(line => line.y >= y! - line.height);
              const found = target ? pages[index]!.text.indexOf(target.text) : -1;
              if (found >= 0) offset = found;
            }
            result.push({title: singleLine(item.title) || pages[index]!.title, position: {chapter: index, offset}, depth, kind: 'section'});
          }
        }
      } catch { /* A broken outline link must not hide readable pages. */ }
      if (item.items?.length && depth < 20) await walk(item.items, depth + 1);
    }
  };
  if (outline) await walk(outline, 0);
  return result.length ? result : pages.map((page, chapter) => ({title: page.title, position: {chapter, offset: 0}, depth: 0, kind: 'section'}));
}

export async function parsePdf(bytes: Uint8Array, fallback: string, options: ReadOptions = {}): Promise<Ebook> {
  options.signal?.throwIfAborted();
  const id = createHash('sha256').update(bytes).digest('hex');
  const {getDocument} = await import('pdfjs-dist/legacy/build/pdf.mjs');
  options.signal?.throwIfAborted();
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const task = getDocument({data: Uint8Array.from(bytes), verbosity: 0, useWorkerFetch: false,
    cMapUrl: join(root, 'cmaps') + sep, standardFontDataUrl: join(root, 'standard_fonts') + sep, wasmUrl: join(root, 'wasm') + sep});
  const abort = () => {void task.destroy().catch(() => {});};
  options.signal?.addEventListener('abort', abort, {once: true});
  try {
    options.signal?.throwIfAborted();
    const document = await task.promise;
    if (document.numPages > MAX_PAGES) throw new Error('This PDF exceeds the 10,000 page import limit.');
    const [metadata, labels] = await Promise.all([document.getMetadata().catch(() => undefined), document.getPageLabels().catch(() => null)]);
    const pages: Chapter[] = [], sourceLines: Line[][] = [];
    let characters = 0;
    options.onProgress?.(0, document.numPages);
    for (let number = 1; number <= document.numPages; number++) {
      options.signal?.throwIfAborted();
      const page = await document.getPage(number);
      try {
        const {text, lines} = await pageText(page);
        characters += text.length;
        if (characters > MAX_CHARACTERS) throw new Error('This PDF exceeds the 64 million character text limit.');
        const pageLabel = singleLine(labels?.[number - 1] || String(number));
        pages.push({title: `Page ${number}${pageLabel !== String(number) ? ` (${pageLabel})` : ''}`, text, href: `page:${number}`, kind: 'section', pageLabel});
        sourceLines.push(lines);
      } finally {page.cleanup();}
      options.onProgress?.(number, document.numPages);
      await nextTurn();
    }
    if (!characters) throw new Error('This PDF has no selectable text. Scanned and image-only PDFs require OCR, which is not supported.');
    const contents = await pdfContents(document, pages, sourceLines, options.signal);
    options.signal?.throwIfAborted();
    const info = metadata?.info as Record<string, unknown> | undefined;
    return {id, title: singleLine(info?.Title) || fallback, author: singleLine(info?.Author) || 'Unknown author', format: 'PDF', chapters: pages, contents, characters};
  } catch (error) {
    options.signal?.throwIfAborted();
    if ((error as Error).name === 'PasswordException') throw new Error('This PDF is password-protected. Open an unlocked copy to read it.');
    throw error;
  } finally {
    options.signal?.removeEventListener('abort', abort);
    await task.destroy().catch(() => {});
  }
}
