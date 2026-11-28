import { build } from 'esbuild';

await build({
  stdin: {
    contents: [
      'export { Compartment, EditorSelection, EditorState, Prec, StateField, Transaction } from "@codemirror/state";',
      'export { Decoration, EditorView, keymap, ViewPlugin, WidgetType } from "@codemirror/view";',
      'export { defaultKeymap, history, historyKeymap, undo, redo } from "@codemirror/commands";',
      'export { ensureSyntaxTree, syntaxTree } from "@codemirror/language";',
      'export { insertNewlineContinueMarkupCommand, markdown, markdownLanguage } from "@codemirror/lang-markdown";'
    ].join('\n'),
    resolveDir: process.cwd()
  },
  bundle: true,
  minify: true,
  format: 'esm',
  legalComments: 'eof',
  outfile: 'public/editor-deps.js'
});
