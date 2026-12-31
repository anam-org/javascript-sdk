// Local semantic-release plugin that writes the release version into the
// built files before @semantic-release/npm publishes them. It replaces the
// semantic-release-mirror-version package (1.1.2, unmaintained), which pins
// glob 8. It keeps that package's config: `fileGlob`, and `placeholderRegExp`
// as a RegExp or a string compiled with the `g` flag.
const { readFile, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { glob } = require('glob');

const DEFAULT_PLACEHOLDER = /0\.0\.0-development/g;

// A RegExp is used as given, flags included, as semantic-release-mirror-version
// did; only a string gets the `g` flag.
function toRegExp(placeholderRegExp) {
  if (placeholderRegExp instanceof RegExp) {
    return placeholderRegExp;
  }
  if (typeof placeholderRegExp === 'string') {
    return new RegExp(placeholderRegExp, 'g');
  }
  return DEFAULT_PLACEHOLDER;
}

async function prepare(pluginConfig, context) {
  const { fileGlob } = pluginConfig;
  const { logger, nextRelease } = context;
  const cwd = context.cwd || process.cwd();
  if (!fileGlob) {
    throw new Error('semantic-release-mirror-version: fileGlob is required');
  }
  const placeholder = toRegExp(pluginConfig.placeholderRegExp);
  const files = (await glob(fileGlob, { cwd, nodir: true })).sort();
  logger.log(`Matched fileGlob files: ${files.length}`);

  let written = 0;
  for (const filename of files) {
    const filePath = path.resolve(cwd, filename);
    const content = await readFile(filePath, 'utf8');
    placeholder.lastIndex = 0;
    if (!placeholder.test(content)) continue;
    placeholder.lastIndex = 0;
    await writeFile(
      filePath,
      content.replace(placeholder, () => nextRelease.version),
      'utf8',
    );
    written += 1;
    logger.log(`Wrote version ${nextRelease.version} to ${filename}`);
  }
  logger.log(`Files with the placeholder: ${written}`);
}

module.exports = { prepare };
