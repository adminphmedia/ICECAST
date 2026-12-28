import assert from 'node:assert/strict'
import { test } from 'node:test'
process.env.DATABASE_URL ??= 'postgres://unused'
process.env.ORCA_MASTER_KEY ??= 'x'.repeat(40)
const { marks, toQuery } = await import('../src/speech.ts'), { readList } = await import('../src/observatory.ts'), { compareTo, varied, ITEM } = await import('../src/signal.ts')

const finds = (query: string, text: string) => marks(text, toQuery(query).words).map(([a, b]) => text.slice(a, b))
test('search tries Czech endings', () => {
  assert.deepEqual(finds('most', 'U mostu nejsou mosty ani mostecké uhlí'), ['mostu', 'mosty'])
  assert.deepEqual(finds('nového', 'Nový dům, nové okno, novinář'), ['Nový', 'nové'])
  assert.deepEqual(finds('starosty', 'Starosta mluvil, starý ne'), ['Starosta'])
  assert.deepEqual(finds('"mostu"', 'most mostu'), ['mostu'])
})
test('list of streams in three forms', () => {
  assert.deepEqual(readList('#EXTM3U\n#EXTINF:-1 tvg-name="A, B" group-title="Praha",Rádio, které hraje\nhttp://a.cz/1\n')[0], { name: 'Rádio, které hraje', url: 'http://a.cz/1', group: 'Praha' })
  assert.deepEqual(readList('[playlist]\nFile1=https://b.cz/2\nTitle1=Béčko')[0], { name: 'Béčko', url: 'https://b.cz/2', group: '' })
  assert.deepEqual(readList('Cé;http://c.cz/3;Brno\nCé;http://c.cz/3;Brno'), [{ name: 'Cé', url: 'http://c.cz/3', group: 'Brno' }])
})
test('delay between two fingerprints', () => {
  let r = 1
  const all = Uint32Array.from({ length: 400 }, () => (r = r * 48271 % 2147483647) * 2 >>> 0), a = all.slice(100, 350), late = all.slice(60, 310), c = compareTo(a, late)
  assert.equal(c.distance, 0); assert.ok(Math.abs(c.delayMs - 40 * ITEM * 1000) < 2); assert.ok(varied(a)); assert.ok(!varied(new Uint32Array(250)))
})
