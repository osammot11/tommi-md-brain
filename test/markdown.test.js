import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeCell, decodeCell, tableCells, renderMarkdown, frontmatter, propertyRows, parseProperties, updateProperties, fillTemplate } from '../public/markdown.js';

test('Markdown: tabelle, checklist, immagini e collegamenti sicuri', () => {
  const html = renderMarkdown('---\ntags: [idea]\n---\n\n# Nota\n\n- [x] Fatto\n\n| Nome | Stato |\n| --- | --- |\n| Idea | Aperta |\n\n![foto](Allegati/foto.png)\n\n[[Altra nota]]\n\n<script>alert(1)</script>');
  assert.match(html, /<table>/);
  assert.match(html, /type="checkbox" disabled checked/);
  assert.match(html, /data-brain-asset="Allegati\/foto.png"/);
  assert.match(html, /data-brain-link="Altra nota"/);
  assert.doesNotMatch(html, /<script>/);
  assert.doesNotMatch(html, /tags: \[idea\]/);
});

test('Proprietà e modelli conservano il corpo della nota', () => {
  const original = '---\nautore: Tommi\n---\n\n# Corpo';
  const updated = updateProperties(original, { tags: 'progetto, lavoro', stato: 'attivo', data: '2026-10-10' });
  assert.deepEqual(parseProperties(updated).tags, ['progetto', 'lavoro']);
  assert.equal(parseProperties(updated).autore, 'Tommi');
  assert.match(updated, /# Corpo/);
  assert.equal(fillTemplate('# {{title}} · {{date}}', 'Idea', '2026-10-10'), '# Idea · 2026-10-10');
});

test('Le proprietà mostrate mantengono gli intervalli delle singole righe YAML', () => {
  const source = '---\ncliente: Cheflow\n\ncollegati: "[[Matrice|Matrice creative]]"\ntags: [idea, "lavoro"]\n---\n\nNota';
  const { raw, start, body } = frontmatter(source);
  const rows = propertyRows(raw, start);
  assert.equal(body, '\nNota');
  assert.deepEqual(rows.map(({ label, value }) => [label, value]), [
    ['cliente', 'Cheflow'], ['collegati', 'Matrice creative'], ['tags', 'idea, lavoro']
  ]);
  for (const row of rows) assert.equal(source.slice(row.from, row.to), row.source);
  assert.equal(frontmatter('---\n---\nCorpo').body, 'Corpo');
});

test('Le celle conservano allineamento, campi vuoti, barre e backslash', () => {
  for (const value of ['Uno | due', String.raw`a\|b`, String.raw`a\\|b`, '']) {
    const cells = tableCells('| ID | ' + encodeCell(value) + ' |  |');
    assert.deepEqual(cells.map(decodeCell), ['ID', value, '']);
  }
  const html = renderMarkdown('| Descrizione | ID |\n| :---: | ---: |\n| Uno \\| due | 7 |');
  assert.match(html, /align-center"><span class="cell-value">Uno \| due/);
  assert.match(html, /cell-short align-right"><span class="cell-value">7/);
});

test('La lettura conserva i numeri di riga per il cambio di modalità', () => {
  const html = renderMarkdown([
    '---', 'tags: [idea]', '---', '', '# Nota', '', 'Prima riga', 'Seconda riga',
    '', '- [ ] Attività', '', '| A | B |', '| --- | --- |', '| 1 | 2 |',
    '', '```txt', '<testo>', '```'
  ].join('\n'));
  assert.match(html, /<h1 data-source-line="5">Nota/);
  assert.match(html, /data-source-line="7">Prima riga.*data-source-line="8">Seconda riga/);
  assert.match(html, /class="task" data-source-line="10"/);
  assert.match(html, /<tr data-source-line="12">.*<tr data-source-line="14">/);
  assert.match(html, /data-source-line="17">&lt;testo&gt;/);
});
