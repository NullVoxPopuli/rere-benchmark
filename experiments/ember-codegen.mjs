/**
 * `node experiments/ember-codegen.mjs`
 *
 * Turns on the codegen compiler from emberjs/ember.js#21649 in every
 * `frameworks/ember` app, for a `setup` step in an experiment config.
 * Only ember-source builds that have the codegen compiler export
 * `_codegenBabelPlugin`.
 */
import assert from 'node:assert';
import fs from 'node:fs/promises';

const IMPORT =
  "import { _codegenBabelPlugin } from 'ember-source/ember-template-compiler/index.js';\n";
const ENTRY = '    [\n      "babel-plugin-ember-template-compilation",';
/**
 * The codegen plugin must run before the template compilation plugin.
 */
const PLUGIN = '    [_codegenBabelPlugin, { vmInterop: true }],\n';

for await (const file of fs.glob('frameworks/ember/*/babel.config.js')) {
  const source = await fs.readFile(file, 'utf8');

  assert(source.includes(ENTRY), `${file} has no template compilation plugin`);

  await fs.writeFile(file, IMPORT + source.replace(ENTRY, PLUGIN + ENTRY));

  console.info(`codegen on: ${file}`);
}
