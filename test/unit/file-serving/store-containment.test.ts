import { parseStoredName, reserveFile, writeFile } from '@mcp-z/server';
import assert from 'assert';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { safeRmSync } from 'fs-remove-compat';
import { dirname, relative, resolve, sep } from 'path';
import { pathToFileURL } from 'url';

describe('file store containment', () => {
  let base: string;
  let store: string;
  let uri: string;

  beforeEach(() => {
    base = resolve('.tmp', `containment-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    store = resolve(base, 'store');
    mkdirSync(store, { recursive: true });
    uri = pathToFileURL(store).href;
  });

  afterEach(() => {
    if (existsSync(base)) safeRmSync(base, { recursive: true, force: true });
  });

  function assertInsideStore(fullPath: string) {
    assert.strictEqual(dirname(fullPath), store, `${fullPath} must be directly inside ${store}`);
    const rel = relative(store, fullPath);
    assert.ok(!rel.startsWith('..') && !rel.includes(sep), `${rel} escapes the store`);
  }

  const reduced: Array<[string, string]> = [
    ['../victim.txt', 'victim.txt'],
    ['x/../../victim.txt', 'victim.txt'],
    ['x/../../../victim.txt', 'victim.txt'],
    ['../../../../../../etc/passwd', 'passwd'],
    ['..\\victim.txt', 'victim.txt'],
    ['a\\..\\..\\victim.txt', 'victim.txt'],
    ['dir/sub\\victim.txt', 'victim.txt'],
    ['/etc/passwd', 'passwd'],
    ['C:\\Windows\\system.ini', 'system.ini'],
    ['..', 'file'],
    ['.', 'file'],
    ['', 'file'],
    ['dir/', 'file'],
    ['dir/..', 'file'],
    ['a/b/.', 'file'],
  ];

  for (const [input, base_] of reduced) {
    it(`reserveFile reduces ${JSON.stringify(input)} to ${JSON.stringify(base_)}`, async () => {
      const { id, storedName, fullPath } = await reserveFile(input, { resourceStoreUri: uri });
      assertInsideStore(fullPath);
      assert.strictEqual(parseStoredName(storedName, '~').filename, base_);
      assert.strictEqual(storedName, `${id}~${base_}`);
    });
  }

  it('writeFile does not overwrite a file outside the store', async () => {
    const victim = resolve(base, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL');
    const result = await writeFile(Buffer.from('ATTACK'), 'x/../../victim.txt', { resourceStoreUri: uri });
    assert.strictEqual(readFileSync(victim, 'utf8'), 'ORIGINAL');
    assertInsideStore(result.fullPath);
    assert.strictEqual(readFileSync(result.fullPath, 'utf8'), 'ATTACK');
    assert.deepStrictEqual(readdirSync(base).sort(), ['store', 'victim.txt']);
  });

  it('writeFile with a backslash traversal stays inside the store', async () => {
    const victim = resolve(base, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL');
    const result = await writeFile(Buffer.from('ATTACK'), '..\\victim.txt', { resourceStoreUri: uri });
    assert.strictEqual(readFileSync(victim, 'utf8'), 'ORIGINAL');
    assertInsideStore(result.fullPath);
  });

  it('writeFile with an absolute path stays inside the store', async () => {
    const victim = resolve(base, 'victim.txt');
    writeFileSync(victim, 'ORIGINAL');
    const result = await writeFile(Buffer.from('ATTACK'), victim, { resourceStoreUri: uri });
    assert.strictEqual(readFileSync(victim, 'utf8'), 'ORIGINAL');
    assertInsideStore(result.fullPath);
  });

  describe('ordinary names are unchanged', () => {
    const names = ['report.pdf', 'project plan (v2).pdf', 'résumé 日本語.pdf', 'a~b~c.txt', 'my-report-2024.csv', '..hidden', 'no-extension', 'a#b?c%d.txt'];
    for (const name of names) {
      it(`round-trips ${JSON.stringify(name)}`, async () => {
        const { id, storedName, fullPath } = await reserveFile(name, { resourceStoreUri: uri });
        assertInsideStore(fullPath);
        assert.strictEqual(storedName, `${id}~${name}`);
        assert.deepStrictEqual(parseStoredName(storedName, '~'), { id, filename: name });
      });
    }

    it('round-trips with a custom delimiter that appears in the name', async () => {
      const { id, storedName } = await reserveFile('report-2024.pdf', { resourceStoreUri: uri, delimiter: '-', generateId: () => 'abc123' });
      assert.deepStrictEqual(parseStoredName(storedName, '-'), { id, filename: 'report-2024.pdf' });
    });
  });
});
