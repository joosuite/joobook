import {test} from 'node:test';
import assert from 'node:assert/strict';
import {writeFile, readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {parsePdf} from '../src/pdf.js';
import {readEbook} from '../src/ebook.js';
import {atPercent, chapterInfo, countLabel, parseLocation, searchBook} from '../src/model.js';
import {fixture} from './helpers.js';
import {pdfFixture} from './pdf-fixture.js';

test('PDF extraction preserves pages, Unicode, reading order, labels, and outline destinations', async () => {
  const book = await parsePdf(pdfFixture(), 'fallback');
  assert.equal(book.title, 'The PDF Reading Room'); assert.equal(book.author, 'Demo Author');
  assert.equal(book.format, 'PDF'); assert.equal(book.chapters.length, 3);
  assert.match(book.chapters[0]!.text, /Café 中文 é 👩🏽‍💻/);
  assert.match(book.chapters[0]!.text, /lamp\. The quiet room/);
  assert.equal(book.chapters[1]!.text, '');
  assert.deepEqual(book.chapters.map(page => page.pageLabel), ['i', 'ii', '1']);
  const text = book.chapters[2]!.text;
  assert.ok(text.indexOf('Left column 3') < text.indexOf('Right column 1'), text);
  assert.equal(book.contents![1]!.position.chapter, 2);
  const nested = book.contents![2]!;
  assert.equal(nested.depth, 1); assert.ok(nested.position.offset > 0);
  assert.ok(text.slice(nested.position.offset).startsWith('Practical exercise'));
  assert.equal(chapterInfo(book, {chapter: 1, offset: 0}).header, 'PAGE 2 / 3');
  assert.deepEqual(parseLocation('p 2', book), {chapter: 1, offset: 0});
  assert.equal(parseLocation('p 4', book), undefined);
  assert.deepEqual(atPercent(book, 100), {chapter: 2, offset: text.length});
  const match = searchBook(book, 'Needle')[0]!;
  assert.equal(match.position.chapter, 2); assert.equal(text.slice(match.position.offset, match.end), 'Needle');
});

test('PDFs without outlines have a contents entry for every physical page', async () => {
  const book = await parsePdf(pdfFixture({outline: false}), 'fallback');
  assert.deepEqual(book.contents!.map(entry => entry.position), [0, 1, 2].map(chapter => ({chapter, offset: 0})));
  assert.equal(book.contents![1]!.title, 'Page 2 (ii)');
});

test('image-only, protected, damaged, and cancelled PDFs fail without importing partial state', async () => {
  await assert.rejects(parsePdf(pdfFixture({empty: true}), 'scan'), /no selectable text.*OCR/);
  await assert.rejects(parsePdf(pdfFixture({password: true}), 'locked'), /password-protected/);
  await assert.rejects(parsePdf(Buffer.from('not a PDF'), 'damaged'));
  const early = new AbortController();
  const pending = parsePdf(pdfFixture(), 'cancel', {signal: early.signal});
  queueMicrotask(() => early.abort());
  await assert.rejects(pending, {name: 'AbortError'});
  const f = await fixture();
  try {
    const path = join(f.directory, 'cancel.pdf'); await writeFile(path, pdfFixture());
    const controller = new AbortController();
    await assert.rejects(f.store.import(path, {signal: controller.signal, onProgress: done => {if (done === 1) controller.abort();}}));
    assert.equal(f.store.data.books.length, 0);
  } finally {await f.dispose();}
});

test('PDF imports and reopens preserve searchable note anchors and page-labelled exports', async () => {
  const f = await fixture();
  try {
    const path = join(f.directory, 'manual.PDF'); await writeFile(path, pdfFixture());
    const {book} = await readEbook(path), imported = await f.store.import(path);
    assert.equal(imported.id, book.id);
    const match = searchBook(book, 'Needle passage')[0]!;
    f.store.update(data => {
      const entry = data.books[0]!; entry.position = match.position;
      entry.notes.push({id: 'pdf-note', position: match.position, end: match.end, quote: 'Needle passage', text: 'Remember this.', created: 'today'});
    });
    assert.equal(countLabel(f.store.data.books[0]!), '3 pages');
    const reopened = await f.store.open(f.store.data.books[0]!);
    assert.equal(reopened.chapters[2]!.text.slice(match.position.offset, match.end), 'Needle passage');
    assert.deepEqual(reopened.chapters, book.chapters);
    const exported = await readFile(f.store.exportNotes(book.id, reopened), 'utf8');
    assert.match(exported, /Page 3 \(1\), character/); assert.match(exported, /Needle passage[\s\S]*Remember this/);
  } finally {await f.dispose();}
});
