const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const { mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const scriptPath = path.join(__dirname, '..', 'formatXML.ps1');
const pwsh = [process.env.ANYAXML_PWSH, '/opt/homebrew/bin/pwsh', '/usr/local/bin/pwsh', '/usr/bin/pwsh']
  .find((candidate) => candidate && existsSync(candidate))
  ?? (spawnSync('pwsh', ['-NoProfile', '-Command', 'exit 0']).status === 0 ? 'pwsh' : undefined);
const skip = pwsh ? false : 'PowerShell (pwsh) is not installed';

async function runFormatter(input, ...args) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'anyaxml-formatter-'));
  try {
    const inputPath = path.join(directory, 'input.xml');
    const outputPath = path.join(directory, 'output.xml');
    await writeFile(inputPath, input);
    const result = spawnSync(pwsh, [
      '-NoProfile', '-NonInteractive', '-File', scriptPath,
      '-InputFile', inputPath, '-OutputFile', outputPath, ...args
    ], { encoding: 'utf8' });
    if (result.status !== 0) {
      return { status: result.status, stderr: result.stderr };
    }
    return { status: 0, output: await readFile(outputPath), stdout: result.stdout };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('minify removes only indentation and keeps every value exactly as written', { skip }, async () => {
  const input = [
    '<?xml version="1.0"?>',
    "<root a='single' b=\"x &gt; y\">",
    '  <item>x &amp; y</item>',
    '  <item><![CDATA[<raw>  keep ]]></item>',
    '  <!-- comment -->',
    '  <empty/>',
    '  <blank> </blank>',
    '  <multi',
    '     attr="1">value</multi>',
    '  <note>line1',
    'line2</note>',
    '  <ent>&#x00E9;</ent>',
    '</root>',
    ''
  ].join('\n');

  const result = await runFormatter(input, '-Minify');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.output.toString('utf8'),
    '<?xml version="1.0"?>'
      + "<root a='single' b=\"x &gt; y\"><item>x &amp; y</item><item><![CDATA[<raw>  keep ]]></item>"
      + '<!-- comment --><empty/><blank> </blank><multi attr="1">value</multi>'
      + '<note>line1\nline2</note><ent>&#x00E9;</ent></root>'
  );
});

test('minify keeps xml:space="preserve" content and mixed-content spacing', { skip }, async () => {
  const input = '<r>\n  <p>Hello <b>bold</b>\n  <i>it</i></p>\n  <pre xml:space="preserve">\n    <c/>\n  </pre>\n</r>';
  const result = await runFormatter(input, '-Minify');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    result.output.toString('utf8'),
    '<r><p>Hello <b>bold</b>\n  <i>it</i></p><pre xml:space="preserve">\n    <c/>\n  </pre></r>'
  );
});

test('minify preserves the original bytes of BOMs and non-UTF-8 encodings', { skip }, async () => {
  const utf8 = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<r>\n  <n>Zoë 😀</n>\n</r>')]);
  const utf8Result = await runFormatter(utf8, '-Minify');
  assert.deepEqual(utf8Result.output, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<r><n>Zoë 😀</n></r>')]));

  const latin1 = Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?>\n<r>\n  <n>café</n>\n</r>', 'latin1');
  const latin1Result = await runFormatter(latin1, '-Minify');
  assert.deepEqual(latin1Result.output, Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><r><n>café</n></r>', 'latin1'));
});

test('minify refuses malformed XML', { skip }, async () => {
  const result = await runFormatter('<root><a></root>', '-Minify');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /does not match the end tag/);
});

test('format indents with tabs by default and spaces on request, matching in streaming mode', { skip }, async () => {
  const input = '<r><a><b>1</b></a></r>';
  const tabs = await runFormatter(input);
  assert.equal(tabs.output.toString('utf8'), '<r>\n\t<a>\n\t\t<b>1</b>\n\t</a>\n</r>');

  const streaming = await runFormatter(input, '-Streaming');
  assert.deepEqual(streaming.output, tabs.output);

  const spaces = await runFormatter(input, '-Indent', '4');
  assert.equal(spaces.output.toString('utf8'), '<r>\n    <a>\n        <b>1</b>\n    </a>\n</r>');
});

test('format keeps the input BOM and does not add a missing XML declaration', { skip }, async () => {
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('<?xml version="1.0"?><r><a/></r>')]);
  for (const mode of [[], ['-Streaming']]) {
    const bomResult = await runFormatter(withBom, ...mode);
    assert.deepEqual([...bomResult.output.subarray(0, 3)], [0xef, 0xbb, 0xbf]);

    const plain = await runFormatter('<r><a/></r>', ...mode);
    assert.equal(plain.output.toString('utf8'), '<r>\n\t<a />\n</r>');
  }
});

test('format with -Utf8Input decodes UTF-8 text as UTF-8 even when the declaration names another encoding', { skip }, async () => {
  for (const encoding of ['ISO-8859-1', 'windows-1252', 'UTF-16']) {
    const input = `<?xml version="1.0" encoding="${encoding}"?>\n<r><n>café ü 😀</n></r>`;
    for (const mode of [[], ['-Streaming']]) {
      const result = await runFormatter(input, '-Utf8Input', ...mode);
      assert.equal(result.status, 0, `${encoding} ${mode.join(' ')}: ${result.stderr}`);
      assert.equal(
        result.output.toString('utf8'),
        `<?xml version="1.0" encoding="${encoding}"?>\n<r>\n\t<n>café ü 😀</n>\n</r>`,
        `${encoding} ${mode.join(' ')}`
      );
    }
    const minified = await runFormatter(`<?xml version="1.0" encoding="${encoding}"?>\n<r>\n  <n>café</n>\n</r>`, '-Utf8Input', '-Minify');
    assert.equal(minified.status, 0, `${encoding} minify: ${minified.stderr}`);
    assert.equal(minified.output.toString('utf8'), `<?xml version="1.0" encoding="${encoding}"?><r><n>café</n></r>`);
  }
});

test('format without -Utf8Input still honors the declared encoding of files on disk', { skip }, async () => {
  const latin1 = Buffer.from('<?xml version="1.0" encoding="ISO-8859-1"?><r><n>café</n></r>', 'latin1');
  const result = await runFormatter(latin1);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.output.toString('utf8'), /<n>café<\/n>/);
});

test('format with -Utf8Input still refuses malformed XML', { skip }, async () => {
  const result = await runFormatter('<?xml version="1.0" encoding="ISO-8859-1"?><root><a></root>', '-Utf8Input');
  assert.equal(result.status, 1);
});

function progressLines(stdout) {
  return stdout.split(/\r?\n/)
    .filter((line) => line.startsWith('ANYXML_PROGRESS\t'))
    .map((line) => {
      const [, phase, percent] = line.split('\t');
      return { phase, percent: Number(percent) };
    });
}

test('-Progress reports each pass up to 100% without changing the output', { skip }, async () => {
  const records = Array.from({ length: 2000 }, (_, i) => `<rec id="${i}"><v>café ${i}</v></rec>`).join('');
  const input = `<?xml version="1.0"?>\n<root xml:space="default">${records}</root>`;
  const cases = [
    { args: [], phases: [] },
    { args: ['-Streaming'], phases: ['format'] },
    { args: ['-Utf8Input'], phases: ['format'] },
    { args: ['-Utf8Input', '-Streaming'], phases: ['format'] },
    { args: ['-Minify'], phases: ['check', 'minify'] }
  ];
  for (const { args, phases } of cases) {
    const plain = await runFormatter(input, ...args);
    const withProgress = await runFormatter(input, ...args, '-Progress');
    assert.equal(withProgress.status, 0, `${args.join(' ')}: ${withProgress.stderr}`);
    assert.deepEqual(withProgress.output, plain.output, args.join(' '));
    assert.equal(progressLines(plain.stdout).length, 0, `${args.join(' ')} without -Progress`);

    const lines = progressLines(withProgress.stdout);
    assert.deepEqual([...new Set(lines.map((line) => line.phase))], phases, args.join(' '));
    for (const phase of phases) {
      const percents = lines.filter((line) => line.phase === phase).map((line) => line.percent);
      assert.equal(percents[0], 0, `${args.join(' ')} ${phase} starts at 0`);
      assert.equal(percents.at(-1), 100, `${args.join(' ')} ${phase} ends at 100`);
      assert.deepEqual(percents, [...percents].sort((a, b) => a - b), `${args.join(' ')} ${phase} only increases`);
    }
  }
});

test('validateXML.ps1 -Progress reports validation progress and still finds errors', { skip }, async () => {
  const validatorPath = path.join(__dirname, '..', 'validateXML.ps1');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'anyaxml-validator-'));
  try {
    const run = async (xml) => {
      const inputPath = path.join(directory, 'input.xml');
      await writeFile(inputPath, xml);
      return spawnSync(pwsh, ['-NoProfile', '-NonInteractive', '-File', validatorPath, '-InputFile', inputPath, '-Progress'], { encoding: 'utf8' });
    };

    const valid = await run('<r><a>1</a></r>');
    assert.equal(valid.status, 0, valid.stderr);
    assert.match(valid.stdout, /ANYXML_VALID/);
    const percents = progressLines(valid.stdout).map((line) => line.percent);
    assert.equal(percents[0], 0);
    assert.equal(percents.at(-1), 100);

    const invalid = await run('<r>\n<a></r>');
    assert.equal(invalid.status, 2);
    assert.match(invalid.stdout, /ANYXML_ERROR\t2\t/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
