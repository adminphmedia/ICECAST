import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { DjPlaylist, DjState } from '../../../api/src/compile.ts'
import { Dj } from '../src/dj.ts'
import { loudEnd } from '../src/analyse.ts'

const list = (id: string, n: number, o: Partial<DjPlaylist> = {}): DjPlaylist => ({ id, name: id, kind: 'plan', order: 'sequential', weight: 1, everySongs: 1, everyMinutes: 1, atMinute: 0, interrupt: false, music: true, days: [], fromTime: null, toTime: null, trackIds: Array.from({ length: n }, (_, i) => `${id}${i + 1}`), ...o })
const group = (id: string, members: [string, number][], o: Partial<DjPlaylist> = {}) => list(id, 0, { kind: 'rotation', members: members.map(([playlistId, songs]) => ({ playlistId, songs })), ...o })
const state = (playlists: DjPlaylist[], o: Partial<DjState> = {}): DjState => ({ sourceId: 's', timezone: 'Europe/Prague', crossfadeSeconds: 3, artistMinutes: 0, titleMinutes: 0, playlists, tracks: playlists.flatMap(p => p.trackIds).map(id => ({ id, ext: '.mp3', artist: id, title: id, seconds: 180, cueIn: null, cueOut: null, gainDb: 0, weight: 1, category: null, folder: '' })), ...o })
const order = (d: DjState, n: number) => new Dj(d, [], '').preview(n).map(i => i.trackId).join(' ')
const NOON = Date.parse('2027-01-04T11:00:00Z')

test('a group keeps the exact order', () => {
  const d = state([list('new', 9), list('hit', 9), list('old', 9), group('g', [['new', 2], ['hit', 1], ['old', 1]])])
  assert.equal(order(d, 9), 'new1 new2 hit1 old1 new3 new4 hit2 old2 new5')
  const i = new Dj(d, [], '').preview(3)
  assert.deepEqual([i[2]!.playlistId, i[2]!.memberId], ['g', 'hit'])
})
test('a group inside a group, and a playlist that has nothing to play', () => {
  const d = state([list('a', 5), list('b', 5), list('c', 5), list('none', 0), group('in', [['a', 1], ['b', 1]], { kind: 'plan' }), group('g', [['in', 2], ['none', 3], ['c', 1]])])
  assert.equal(order(d, 6), 'a1 b1 c1 a2 b2 c2')
})
test('a group that contains itself does not hang', () => {
  const d = state([list('a', 2), group('x', [['y', 1]]), group('y', [['x', 1]]), list('r', 2, { kind: 'rotation' })])
  assert.match(order(d, 4), /^r1 r2 r1 r2$/)
})
test('a playlist of a group outside its hours is left out', () => {
  const d = state([list('a', 5), list('night', 5, { fromTime: '22:00', toTime: '05:00' }), group('g', [['a', 1], ['night', 1]])]), x = new Dj(d, [], '')
  assert.equal(x.preview(3, NOON).map(i => i.trackId).join(' '), 'a1 a2 a3')
})
test('a shuffled group gives every playlist its turn', () => {
  const d = state([list('a', 20), list('b', 20), list('c', 20), group('g', [['a', 1], ['b', 2], ['c', 1]], { order: 'shuffle' })])
  const s = new Dj(d, [], '').preview(12).map(i => i.memberId!)
  for (let k = 0; k < 12; k += 4) assert.deepEqual([...s.slice(k, k + 4)].sort(), ['a', 'b', 'b', 'c'])
})
test('songs that were not played return the turn', () => {
  const d = state([list('new', 9), list('hit', 9), group('g', [['new', 2], ['hit', 1]])]), x = new Dj(d, [], '')
  x.fill(Date.now(), 6); assert.equal(x.take()!.trackId, 'new1')
  x.set({ ...d, artistMinutes: 1 }, []); x.fill(Date.now(), 4)
  assert.equal(x.upcoming.map(i => i.trackId).join(' '), 'new2 hit1 new3 new4')
})
test('a shuffled playlist does not lose songs that were not played', () => {
  const d = state([list('a', 6, { kind: 'rotation', order: 'shuffle' })]), x = new Dj(d, [], '')
  x.fill(Date.now(), 6); const first = x.take()!.trackId
  x.set({ ...d, artistMinutes: 1 }, []); x.fill(Date.now(), 5)
  assert.equal(new Set([first, ...x.upcoming.map(i => i.trackId)]).size, 6)
})
const uri = (d: DjState, over: object, before: object | null = null) => { d.tracks[0] = { ...d.tracks[0]!, ...over }; if (before) d.tracks[1] = { ...d.tracks[1]!, ...before }; const x = new Dj(d, [], ''), [a, b] = [x.enqueue(d.tracks[0]!.id, 0, 'x'), x.enqueue(d.tracks[1]!.id, 0, 'x')]; return Object.fromEntries([...x.uri(a, '/d', before ? b : null).matchAll(/([a-z_]+)="([^"]*)"/g)].map(m => [m[1], m[2]])) }
const one = () => state([list('a', 2)])
test('songs without own values are left to the settings of the station', () => { const m = uri(one(), {}, {}); assert.ok(!Object.keys(m).some(k => /cross|fade|orca_seconds/.test(k)), JSON.stringify(m)) })
test('own overlap and fades', () => {
  const m = uri(one(), { overlap: 6, fadeIn: 2, fadeOut: 0 }, { overlap: 8 })
  assert.deepEqual([m.liq_cross_start_duration, m.liq_cross_end_duration, m.orca_fade_in, m.orca_fade_out, m.liq_fade_out, m.liq_fade_out_delay], ['8', '6', '2', undefined, '0.05', '5.95'])
  const k = uri(one(), { overlap: 1 }); assert.deepEqual([k.liq_cross_end_duration, k.liq_fade_out, k.liq_fade_out_delay], ['1', '1', '0'])
})
test('without a crossfade songs keep only their own fades', () => { const m = uri(state([list('a', 2)], { crossfadeSeconds: 0 }), { overlap: 6, fadeOut: 4 }); assert.deepEqual([m.liq_cross_end_duration, m.orca_fade_out, m.orca_seconds], [undefined, '4', '180']) })
test('the smart way follows the end of the song', () => {
  const s = (loudEnd: number, o = {}) => uri(state([list('a', 2)], { smart: true, crossfadeSeconds: 0 }), { loudEnd, ...o }).liq_cross_end_duration
  assert.deepEqual([s(176), s(180), s(120), s(176, { overlap: 1 })], ['4.3', '0.3', '10', '1'])
})
test('the end of the loud part', () => {
  const step = 0.05, beat = (n: number, level: (i: number) => number) => Array.from({ length: n }, (_, i) => i % 5 === 0 ? level(i) : level(i) * 0.1)
  assert.ok(Math.abs(loudEnd(beat(1200, () => 0.8), step) - 60) < 0.4)
  const faded = loudEnd(beat(1200, i => i < 1000 ? 0.8 : 0.8 * (1200 - i) / 200), step); assert.ok(faded > 55 && faded < 58, String(faded))
})
