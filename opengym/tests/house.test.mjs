// Tests for the house sidecar and the server-side plan merge. Run from ha-config:
//   node --test addons/opengym/tests/house.test.mjs
// With OG_PLANS=<folder holding *-plan.json> the real plan files are merged too (they are private,
// so they are never copied into this repo; the vault keeps them under inbox/plans/opengym-import*).
// Not shipped in the image (the image copies rootfs/ only).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readPlan, mergeInto, applyEdit, applyProgression, cleanRow, alreadyThere } from '../rootfs/og/plan-merge.mjs';
import { readManifest, readEdit, findUser, liveStep, localToday, statsEvent, GONE_MS, LIVE_REFRESH_MS } from '../rootfs/og/house.mjs';
import { houseFromOptions } from '../rootfs/og/prepare.mjs';

const PLAN = {
  opengym_plan: 1, unit: 'kg', programme_fmt: 1, name: 'Test',
  customEx: [{ id: 'c1', n: 'Towel pull-apart', bp: 'back', eq: 'other', primaries: ['upper-back'], secondaries: ['deltoids', 'upper-back'], mv: 2 }],
  routines: [
    { id: 'r1', name: 'T · Warm-up', emoji: '🔥', excludeFromProgression: true, ex: [{ id: '0001', sets: 1, mode: 'time', sec: 60, restOff: true, note: 'easy' }] },
    { id: 'r2', name: 'T · Full Body', emoji: '🏋️', ex: [
      { id: '0002', sets: 3, reps: 12, repsMin: 8, prog: 'double', inc: 2.5, restSec: 90, warmup: 'auto', subs: ['0003', '0002'] },
      { id: 'c1', sets: 2, reps: 16, side: true, restSec: 0, restOff: true },
      { id: '0004', sets: 3, mode: 'time', sec: 40, sg: 'a', sgName: '  Circuit  ', sgRest: 60, sgCircuit: { mode: 'circuit', rounds: 3, gap: 20 } },
      { id: '0005', sets: 1, mode: 'cardio', min: 20, speed: 5, incline: 6.2, level: 99 },
    ] },
  ],
  week: { 0: ['r1', 'r2'], 2: ['r2'], 9: ['r1'] },
  programmes: [{ id: 'p1', name: 'T · 12 weeks', weeks: [{ rpe: 6 }, { rpe: 7.3 }, { deload: true }, { rpe: 12 }], days: { 0: ['r1', 'r2'], 3: ['nope'] } }],
};

let n = 0;
const ids = () => `id${++n}`;

test('a plan merges like the app: new ids, customs remapped, week set, programme added', () => {
  const S = { unit: 'kg', routines: [{ id: 'mine', name: 'My own', ex: [] }], customEx: [] };
  const did = mergeInto(S, readPlan(JSON.stringify(PLAN)), { id: ids, now: 5 });
  assert.equal(did.status, 'added');
  assert.equal(did.routines, 2);
  assert.equal(did.customEx, 1);
  assert.equal(did.programmes, 1);
  assert.equal(did.week, 'set');
  assert.equal(S.routines.length, 3);
  assert.equal(S.routines[0].id, 'mine');                       // the profile's own routine untouched
  const fb = S.routines.find(r => r.name === 'T · Full Body');
  const custom = S.customEx[0];
  assert.equal(custom.custom, true);
  assert.deepEqual(custom.sm, ['deltoids']);                   // secondaries without the primary
  assert.equal(fb.ex[1].id, custom.id);                          // custom exercise id remapped
  assert.deepEqual(fb.ex[0].subs, ['0003']);                     // a swap to itself dropped
  assert.equal(fb.ex[0].warmup, 'auto');
  assert.equal(fb.ex[1].restOff, true);
  assert.equal(fb.ex[1].restSec, undefined);
  assert.equal(fb.ex[2].sgName, 'Circuit');
  assert.deepEqual(fb.ex[2].sgCircuit, { mode: 'circuit', rounds: 3, gap: 20 });
  assert.equal(fb.ex[3].incline, 6);
  assert.equal(fb.ex[3].level, 30);
  const warm = S.routines.find(r => r.name === 'T · Warm-up');
  assert.equal(warm.excludeFromProgression, true);
  assert.deepEqual(S.week, { 0: [warm.id, fb.id], 2: [fb.id] });  // weekday 9 ignored
  const p = Object.values(S.programmes)[0];
  assert.deepEqual(p.weeks, [{ rpe: 6 }, { rpe: 7.5 }, { deload: true }, {}]);
  assert.deepEqual(p.days, { 0: [warm.id, fb.id] });             // a day pointing at nothing dropped
  assert.equal(p.at, 5);
});

test('never twice: a plan whose routines are there already changes nothing', () => {
  const S = { unit: 'kg', routines: [{ id: 'x', name: ' t · full body ', ex: [] }] };
  const before = JSON.stringify(S);
  const did = mergeInto(S, readPlan(PLAN), { id: ids });
  assert.equal(did.status, 'already');
  assert.deepEqual(did.have, ['T · Full Body']);
  assert.equal(JSON.stringify(S), before);
});

test('a week the profile already has is kept', () => {
  const S = { unit: 'kg', routines: [{ id: 'm', name: 'Mine', ex: [] }], week: { 1: ['m'] } };
  const did = mergeInto(S, readPlan(PLAN), { id: ids });
  assert.equal(did.week, 'kept');
  assert.deepEqual(S.week, { 1: ['m'] });
});

test('a custom exercise with the same name and body part is reused', () => {
  const S = { unit: 'kg', routines: [], customEx: [{ id: 'old', n: 'towel pull-apart', bp: 'back', custom: true }] };
  mergeInto(S, readPlan(PLAN), { id: ids });
  assert.equal(S.customEx.length, 1);
  assert.equal(S.routines.find(r => r.name === 'T · Full Body').ex[1].id, 'old');
});

test('a profile in lb is refused, and so are plan files that are not ours', () => {
  const S = { unit: 'lb', routines: [] };
  assert.equal(mergeInto(S, readPlan(PLAN), { id: ids }).status, 'unit');
  assert.deepEqual(S.routines, []);
  assert.throws(() => readPlan('{"routines": []}'), { code: 'not-plan' });
  assert.throws(() => readPlan({ ...PLAN, unit: 'lb' }), { code: 'unit' });
  assert.throws(() => readPlan('not json'), { code: 'not-plan' });
  assert.throws(() => readPlan({ ...PLAN, routines: [{ id: 'z', ex: [] }] }), { code: 'bad-routine' });
});

test('rest: a positive rest wins over restOff, junk rest is none', () => {
  assert.deepEqual(cleanRow({ id: 'a', restSec: '45', restOff: true }), { id: 'a', restSec: 45 });
  assert.deepEqual(cleanRow({ id: 'a', restSec: -3 }), { id: 'a' });
  assert.deepEqual(cleanRow({ id: 'a', sgName: 'x', sgRest: 30 }), { id: 'a' }); // superset fields only on a superset
});

test('the real plan files merge into an empty profile without dropping a row', { skip: !process.env.OG_PLANS }, () => {
  const dir = process.env.OG_PLANS;
  const files = fs.readdirSync(dir, { recursive: true }).filter(f => /-plan\.json$/.test(f));
  assert.ok(files.length >= 1);
  for (const f of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const S = { unit: 'kg' };
    const did = mergeInto(S, readPlan(raw), { id: ids });
    assert.equal(did.status, 'added', f);
    assert.equal(S.routines.length, raw.routines.length, f);
    assert.equal(S.routines.reduce((a, r) => a + r.ex.length, 0), raw.routines.reduce((a, r) => a + r.ex.length, 0), f);
    assert.equal(did.programmes, raw.programmes.length, f);
    assert.equal(Object.keys(S.week).length, Object.values(raw.week).filter(v => v.length).length, f);
    assert.equal(alreadyThere(S, readPlan(raw)).length, raw.routines.length, f); // and a second run is refused
  }
});

test('the manifest is read strictly', () => {
  const m = readManifest(JSON.stringify({
    follow: 'owner', dry_run: true,
    people: [
      { tag: 'owner', label: 'Me', match: { owner: true }, plan: 'a-plan.json' },
      { tag: 'friend', label: 'Friend <b>', match: { names: ['Friend', ' FRIEND2 '] }, plan: '../etc/passwd', invite: 1 },
      { tag: 'pal', label: 'Pal', match: { names: ['Pal'] }, plan: 'pal-plan.json', invite: 2, schedule: false },
      { tag: 'pal', label: 'again' },
      { tag: 'Bad Tag' },
    ],
  }));
  assert.equal(m.follow, 'owner');
  assert.equal(m.dryRun, true);
  assert.deepEqual(m.people.map(p => p.tag), ['owner', 'pal']);
  assert.equal(m.people[1].invite, 2);
  assert.equal(m.people[1].schedule, false);
  assert.deepEqual(m.people[1].names, ['pal']);
  assert.equal(m.problems.length, 3);
  assert.equal(readManifest('nope').people.length, 0);
});

test('people are found by owner, by their invite, then by name, never twice', () => {
  const users = [
    { id: 'a', name: 'Owner', owner: true },
    { id: 'b', name: 'B', inviteTag: 'pal' },
    { id: 'c', name: 'Pal' },
    { id: 'd', name: 'pal', disabled: true },
  ];
  const owner = { tag: 'o', owner: true, names: [] };
  const pal = { tag: 'pal', owner: false, names: ['pal'] };
  const other = { tag: 'x', owner: false, names: ['pal'] };
  assert.equal(findUser(owner, users).id, 'a');
  assert.equal(findUser(pal, users).id, 'b');                 // the invite wins over the name
  assert.equal(findUser(other, users, new Set(['b'])).id, 'c'); // by name, no invite of theirs
  assert.equal(findUser(other, users, new Set(['b', 'c'])), null); // a disabled profile never
});

test('live workout: on at start, sets as they change, off when a workout is saved', () => {
  const t0 = 1_000_000;
  let s = liveStep(null, null, { total: 4, lastId: 'w4' }, t0);
  assert.equal(s.event, null);
  s = liveStep(s.next, { setsDone: 0, setsTotal: 12, name: 'Full Body', startedAt: t0 }, { total: 4, lastId: 'w4' }, t0);
  assert.deepEqual(s.event, { type: 'live', live: true, sets: 0, sets_total: 12, name: 'Full Body', started_at: t0 });
  let r = liveStep(s.next, { setsDone: 0, setsTotal: 12 }, { total: 4, lastId: 'w4' }, t0 + 15000);
  assert.equal(r.event, null);                                  // nothing new
  r = liveStep(r.next, { setsDone: 1, setsTotal: 12 }, { total: 4, lastId: 'w4' }, t0 + 30000);
  assert.equal(r.event.sets, 1);
  r = liveStep(r.next, { setsDone: 1, setsTotal: 12 }, { total: 4, lastId: 'w4' }, t0 + 30000 + LIVE_REFRESH_MS);
  assert.equal(r.event.live, true);                             // keep-alive
  const gone = liveStep(r.next, null, { total: 4, lastId: 'w4' }, t0 + 300000);
  assert.equal(gone.event, null);                               // a locked phone: wait
  const saved = liveStep(gone.next, null, { total: 5, lastId: 'w5' }, t0 + 320000);
  assert.deepEqual(saved.event, { type: 'live', live: false, finished: true });
  assert.equal(saved.next.live, false);
});

test('live workout: a heartbeat back in time keeps it on; gone for good ends it', () => {
  const t0 = 0;
  let s = liveStep(null, { setsDone: 2, setsTotal: 9 }, { total: 1, lastId: 'a' }, t0);
  let g = liveStep(s.next, null, { total: 1, lastId: 'a' }, t0 + 60000);
  assert.equal(g.event, null);
  const back = liveStep(g.next, { setsDone: 2, setsTotal: 9 }, { total: 1, lastId: 'a' }, t0 + 120000);
  assert.equal(back.event.live, true);                          // came back: on again (and refreshed)
  g = liveStep(back.next, null, { total: 1, lastId: 'a' }, t0 + 200000);
  const end = liveStep(g.next, null, { total: 1, lastId: 'a' }, t0 + 200000 + GONE_MS);
  assert.deepEqual(end.event, { type: 'live', live: false, finished: false });
});

test('Local dates and the stats event', () => {
  assert.equal(localToday(Date.parse('2026-11-22T20:59:00Z')), '2026-11-22');
  assert.equal(localToday(Date.parse('2026-11-22T21:00:00Z')), '2026-11-23');
  const ev = statsEvent({ today: '2026-11-23', streak: 3, thisWeek: { start: '2026-11-22', end: '2026-11-28', workouts: 1, sets: 10, minutes: 40, x: 1 }, lastWeek: { start: '2026-11-15', end: '2026-11-21', workouts: 3, sets: 45, minutes: 120 } });
  assert.deepEqual(ev, { type: 'stats', today: '2026-11-23', this_week: { start: '2026-11-22', end: '2026-11-28', workouts: 1, sets: 10, minutes: 40 }, last_week: { start: '2026-11-15', end: '2026-11-21', workouts: 3, sets: 45, minutes: 120 }, streak_weeks: 3 });
});

test('the house webhook option is checked', () => {
  assert.equal(houseFromOptions({ house_webhook: 'abcdefABCDEF0123_-xy' }).webhook, 'abcdefABCDEF0123_-xy');
  assert.equal(houseFromOptions({ house_webhook: 'short' }).webhook, null);
  assert.equal(houseFromOptions({ house_webhook: 'abcdefabcdefabcdef/../x' }).webhook, null);
  assert.equal(houseFromOptions({}).webhook, null);
});

test('mergeInto: default week behaviour unchanged, schedule "replace" overwrites an existing week', () => {
  const mk = () => ({ unit: 'kg', routines: [{ id: 'm', name: 'Mine', ex: [] }], week: { 1: ['m'], 5: ['m'] } });
  const a = mk();
  assert.equal(mergeInto(a, readPlan(PLAN), { id: ids }).week, 'kept');
  assert.deepEqual(a.week, { 1: ['m'], 5: ['m'] });
  const off = mk();
  assert.equal(mergeInto(off, readPlan(PLAN), { id: ids, schedule: false }).week, 'off');
  const b = mk();
  const did = mergeInto(b, readPlan(PLAN), { id: ids, schedule: 'replace' });
  assert.equal(did.week, 'replaced');
  const fb = b.routines.find(r => r.name === 'T · Full Body'), warm = b.routines.find(r => r.name === 'T · Warm-up');
  assert.deepEqual(b.week, { 0: [warm.id, fb.id], 2: [fb.id] });   // days 1 and 5 are rest days now
  assert.equal(mergeInto({ unit: 'kg' }, readPlan(PLAN), { id: ids, schedule: 'replace' }).week, 'set'); // no week before: plain set
});

test('edit: rename map with a clash and a missing name', () => {
  const S = { unit: 'kg', routines: [
    { id: 'a', name: 'Fay · Full Body A (gym)', ex: [] }, { id: 'b', name: 'Fay · Full Body B', ex: [] },
    { id: 'c', name: 'Full Body B', ex: [] }, { id: 'd', name: 'Fay · Swap 1', ex: [] }, { id: 'e', name: 'Fay · Swap 2', ex: [] },
  ], programmes: { p1: { id: 'p1', name: 'Fay · Gym 8 weeks' } }, workouts: [{ id: 'w', d: '2026-11-20' }] };
  const before = JSON.stringify(S.workouts);
  const did = applyEdit(S, { rename: {
    'Fay · Full Body A (gym)': 'Full Body A', 'Fay · Full Body B': 'Full Body B',   // clash with routine c
    'Fay · Gym 8 weeks': 'Gym 8 weeks', 'Nope': 'X',
    'Fay · Swap 1': 'Swap', 'Fay · Swap 2': 'swap',                                 // second takes the name the first took
  } });
  assert.deepEqual(did.renamed, [['Fay · Full Body A (gym)', 'Full Body A'], ['Fay · Gym 8 weeks', 'Gym 8 weeks'], ['Fay · Swap 1', 'Swap']]);
  assert.deepEqual(did.kept, ['Fay · Full Body B', 'Fay · Swap 2']);
  assert.deepEqual(did.missing, ['Nope']);
  assert.equal(did.changed, true);
  assert.equal(S.routines[0].name, 'Full Body A');
  assert.equal(S.routines[1].name, 'Fay · Full Body B');
  assert.equal(S.programmes.p1.name, 'Gym 8 weeks');
  assert.equal(JSON.stringify(S.workouts), before);                                 // logged workouts untouched
  // swapping names around: a rename onto a name that is itself renamed away is fine
  const T = { routines: [{ id: 'a', name: 'A', ex: [] }, { id: 'b', name: 'B', ex: [] }] };
  assert.deepEqual(applyEdit(T, { rename: { A: 'B', B: 'C' } }).renamed, [['A', 'B'], ['B', 'C']]);
  assert.deepEqual(T.routines.map(r => r.name), ['B', 'C']);
  assert.equal(applyEdit({ routines: [] }, { rename: { A: 'B' } }).changed, false);
});

test('edit: plan merge and week replace when a week already exists', () => {
  const S = { unit: 'kg', routines: [{ id: 'm', name: 'Mine', ex: [] }], week: { 1: ['m'], 5: ['m'] } };
  const did = applyEdit(S, { plan: readPlan(PLAN), weekReplace: true }, { id: ids });
  assert.equal(did.plan.status, 'added');
  assert.equal(did.week, 'replaced');
  assert.equal(S.week[1], undefined);
  assert.equal(S.routines.length, 3);
  // without weekReplace the week is left alone
  const K = { unit: 'kg', routines: [], week: { 1: ['m'] } };
  const k = applyEdit(K, { plan: readPlan(PLAN) }, { id: ids });
  assert.equal(k.week, 'off');
  assert.deepEqual(K.week, { 1: ['m'] });
});

test('edit: plan already there after a rename still replaces the week, by routine name', () => {
  const S = { unit: 'kg', routines: [
    { id: 'x1', name: 'Old warm', ex: [] }, { id: 'x2', name: 'Old full', ex: [] }, { id: 'keep', name: 'Other', ex: [] },
  ], week: { 3: ['keep'], 4: ['x1'] } };
  const did = applyEdit(S, { rename: { 'Old warm': 'T · Warm-up', 'Old full': 't · full body' }, plan: readPlan(PLAN), weekReplace: true });
  assert.equal(did.plan.status, 'already');
  assert.equal(did.week, 'replaced');
  assert.equal(S.routines.length, 3);                     // nothing added twice
  assert.deepEqual(S.week, { 0: ['x1', 'x2'], 2: ['x2'] });
  assert.equal(did.changed, true);
  // a second run of the same edit finds nothing to rename but would re-write the same week: harmless, and the sidecar never runs it twice
  const again = applyEdit(S, { rename: { 'Old warm': 'T · Warm-up' }, plan: readPlan(PLAN), weekReplace: true });
  assert.deepEqual(again.missing, ['Old warm']);
  assert.deepEqual(S.week, { 0: ['x1', 'x2'], 2: ['x2'] });
});

test('edit: a profile in lb aborts, and a dry look is the caller\'s job (applyEdit works on a copy)', () => {
  const S = { unit: 'lb', routines: [{ id: 'a', name: 'A', ex: [] }] };
  const copy = JSON.parse(JSON.stringify(S));
  const did = applyEdit(copy, { rename: { A: 'B' }, plan: readPlan(PLAN) });
  assert.equal(did.unit, true);
  assert.equal(did.changed, false);
  assert.deepEqual(S, { unit: 'lb', routines: [{ id: 'a', name: 'A', ex: [] }] }); // the original, as house.edit's dryRun leaves it
});

test('edit: the manifest field is read strictly', () => {
  const ok = readEdit({ id: 'week1-2026-11-23', rename: { 'A b': 'C' }, plan: 'fay-week1.json', week: 'replace' });
  assert.deepEqual(ok, { id: 'week1-2026-11-23', rename: { 'A b': 'C' }, plan: 'fay-week1.json', weekReplace: true, progression: null });
  for (const bad of [null, [], { id: 'A' }, { id: 'x' }, { id: 'ok-id' }, { id: 'ok-id', rename: [] }, { id: 'ok-id', rename: { a: '' } },
    { id: 'ok-id', rename: { a: 'b\n' } }, { id: 'ok-id', rename: { a: 'x'.repeat(81) } }, { id: 'ok-id', plan: '../x.json' },
    { id: 'ok-id', rename: { a: 'b' }, week: 'replace' }, { id: 'ok-id', rename: { a: 'b' }, week: 'set' },
    { id: 'ok-id', rename: Object.fromEntries(Array.from({ length: 61 }, (_, i) => [`n${i}`, 'x'])) }]) {
    assert.ok(readEdit(bad).error, JSON.stringify(bad).slice(0, 60));
  }
  const m = readManifest(JSON.stringify({ people: [
    { tag: 'fay', edit: { id: 'e-1', rename: { a: 'b' } } },
    { tag: 'bad', edit: { id: 'X' } },
  ] }));
  assert.equal(m.people[0].edit.id, 'e-1');
  assert.equal(m.people[1].edit, null);                    // person kept, edit ignored
  assert.deepEqual(m.problems, ['bad: edit id must be 2-40 chars of a-z 0-9 -']);
});

test('edit: a rename never lands on a name that stays (review fix 23 Nov)', () => {
  const names = S => S.routines.map(r => r.name);
  for (const rename of [{ B: 'X', A: 'B' }, { A: 'B', B: 'X' }]) {        // B -> X is kept (X stays), so A -> B must be kept too
    const S = { routines: [{ id: 'a', name: 'A', ex: [] }, { id: 'b', name: 'B', ex: [] }, { id: 'c', name: 'X', ex: [] }] };
    const did = applyEdit(S, { rename });
    assert.deepEqual(names(S), ['A', 'B', 'X']);
    assert.deepEqual(did.kept.sort(), ['A', 'B']);
    assert.equal(did.changed, false);
  }
  const N = { routines: [{ id: 'a', name: 'A', ex: [] }, { id: 'b', name: 'B', ex: [] }] };
  const nd = applyEdit(N, { rename: { B: 'b', A: 'B' } });                 // B -> b is a real case-only rename (audit 23 Nov), and 'b' stays taken
  assert.deepEqual(names(N), ['A', 'b']);
  assert.deepEqual(nd.kept, ['A']);
  const D = { routines: [{ id: 'a', name: 'A', ex: [] }] };
  const d = applyEdit(D, { rename: { A: 'X', a: 'Y' } });                  // two keys for one name: the first wins
  assert.deepEqual(names(D), ['X']);
  assert.deepEqual(d.kept, ['a']);
  assert.ok(readEdit({ id: 'ok-id', rename: { a: '   ' } }).error);       // a blank new name is refused
});

test('edit: week replace on a plan already there keeps the week\'s other keys', () => {
  const S = { unit: 'kg', routines: [{ id: 'x1', name: 'T · Warm-up', ex: [] }, { id: 'x2', name: 'T · Full Body', ex: [] }], week: { 3: ['x1'], note: 'kept' } };
  applyEdit(S, { plan: readPlan(PLAN), weekReplace: true });
  assert.deepEqual(S.week, { 0: ['x1', 'x2'], 2: ['x2'], note: 'kept' });
});

// ---- progression-only edit (app 0.2.7, 16 Dec 2026) ----
const RULES = () => {
  const p = JSON.parse(JSON.stringify(PLAN));
  p.routines[0].ex[0].prog = 'off';
  Object.assign(p.routines[1].ex[0], { prog: 'double', repsMin: 12, reps: 14, inc: 2 });
  for (const i of [1, 2, 3]) p.routines[1].ex[i].prog = 'off';
  return p;
};
const BARE = () => { // the same plan as it was loaded before it had rules
  const p = RULES();
  delete p.routines[0].excludeFromProgression;
  for (const r of p.routines) for (const e of r.ex) { if (e.prog === 'double') e.reps = e.repsMin; for (const k of ['prog', 'repsMin', 'inc']) delete e[k]; }
  return p;
};
const profile = () => {
  const S = { unit: 'kg', routines: [{ id: 'mine', name: 'My own', ex: [{ id: '0009', sets: 1, reps: 5 }] }], workouts: [{ id: 'w1', d: '2026-12-01' }] };
  mergeInto(S, readPlan(BARE()), { id: ids, now: 5 });
  return S;
};

test('progression: only the rules change, on the routines already there', () => {
  const S = profile(), before = JSON.parse(JSON.stringify(S));
  const did = applyProgression(S, readPlan(RULES()));
  assert.deepEqual(did, { mismatch: [], routines: 2, excluded: 1, rows: 5, off: 4, double: 1 });
  const fb = S.routines.find(r => r.name === 'T · Full Body');
  assert.equal(fb.excludeFromProgression, undefined);
  assert.deepEqual([fb.ex[0].prog, fb.ex[0].repsMin, fb.ex[0].reps, fb.ex[0].inc], ['double', 12, 14, 2]);
  assert.equal(fb.ex[1].reps, 16);                                // an off row keeps its reps
  // Take the rules off again: everything else must be byte for byte what it was.
  const back = JSON.parse(JSON.stringify(S));
  back.routines.forEach(r => { delete r.excludeFromProgression; r.ex.forEach(e => { if (e.prog === 'double') e.reps = e.repsMin; for (const k of ['prog', 'repsMin', 'inc']) delete e[k]; }); });
  assert.deepEqual(back, before);
  const again = applyProgression(S, readPlan(RULES()));           // a second run changes nothing
  assert.deepEqual([again.mismatch, again.rows, again.excluded, again.off, again.double], [[], 0, 0, 4, 1]);
});

test('progression: a routine the person edited is a mismatch, never a guess', () => {
  const full = S => S.routines.find(r => r.name === 'T · Full Body');
  for (const [change, want] of [
    [S => { full(S).name = 'Renamed'; }, /not in the profile/],
    [S => { S.routines.push({ ...full(S), id: 'copy' }); }, /more than once/],
    [S => { full(S).ex.pop(); }, /3 rows in the profile, 4 in the plan/],
    [S => { full(S).ex.reverse(); }, /row 1 is another exercise/],
    [S => { S.customEx = []; }, /row 2 is another exercise/],
    [S => { full(S).ex[0].reps = 9; }, /row 1 has other reps/],
    [S => { full(S).ex[0].side = true; }, /row 1 is counted another way/],
    [S => { full(S).ex[0].mode = 'time'; }, /row 1 is counted another way/],
  ]) {
    const S = profile(); change(S);
    const did = applyProgression(S, readPlan(RULES()));
    assert.ok(did.mismatch.some(m => want.test(m)), `${want}: ${did.mismatch}`);
  }
  const bad = RULES(); bad.routines[1].ex[0].inc = 0;
  assert.match(applyProgression(profile(), readPlan(bad)).mismatch[0], /no valid range/);
  const other = RULES(); other.routines[1].ex[0].prog = 'linear';
  assert.match(applyProgression(profile(), readPlan(other)).mismatch[0], /can't set/);
  assert.equal(applyProgression({ ...profile(), unit: 'lb' }, readPlan(RULES())).unit, true);
});

test('progression: the manifest field stands alone and names a plain file', () => {
  assert.deepEqual(readEdit({ id: 'prog-1', progression: 'a-plan.json' }), { id: 'prog-1', rename: {}, plan: null, weekReplace: false, progression: 'a-plan.json' });
  assert.ok(readEdit({ id: 'prog-1', progression: '../a.json' }).error);
  assert.ok(readEdit({ id: 'prog-1', progression: 'a-plan.json', rename: { a: 'b' } }).error);
  assert.ok(readEdit({ id: 'prog-1', progression: 'a-plan.json', plan: 'b-plan.json' }).error);
});

test('progression: step and reps must be real, sane numbers', () => {
  for (const [k, v] of [['inc', '2.5'], ['inc', [5]], ['inc', 1e300], ['inc', NaN], ['reps', 5000], ['reps', '14']]) {
    const p = RULES(); p.routines[1].ex[0][k] = v;
    assert.match(applyProgression(profile(), readPlan(p)).mismatch[0], /no valid range/, `${k}=${v}`);
  }
});

test('progression: real plan files whose every row states a rule land on a profile loaded before', { skip: !process.env.OG_PLANS }, () => {
  const dir = process.env.OG_PLANS;
  let checked = 0;
  for (const f of fs.readdirSync(dir, { recursive: true }).filter(x => /-plan\.json$/.test(x))) {
    const plan = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    const all = plan.routines.flatMap(r => r.ex);
    if (!all.every(e => e.prog === 'off' || e.prog === 'double')) continue;
    const old = JSON.parse(JSON.stringify(plan));
    for (const r of old.routines) { delete r.excludeFromProgression; for (const e of r.ex) { if (e.prog === 'double') e.reps = e.repsMin; for (const k of ['prog', 'repsMin', 'inc']) delete e[k]; } }
    const S = { unit: 'kg' };
    mergeInto(S, readPlan(old), { id: ids });
    const count = p => all.filter(e => e.prog === p).length;
    assert.deepEqual(applyProgression(S, readPlan(plan)), { mismatch: [], routines: plan.routines.length,
      excluded: plan.routines.filter(r => r.excludeFromProgression).length, rows: all.length, off: count('off'), double: count('double') }, f);
    checked++;
  }
  assert.ok(checked >= 1);
});

test('progression: the command backs up, writes once, and writes nothing on a dry run, mismatch or refused write', async () => {
  // house-cmds.mjs imports two openGym modules by absolute path and has fixed folders: run a copy
  // with those pointed at a scratch folder.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'og-prog-'));
  try {
    const og = path.join(path.dirname(fileURLToPath(import.meta.url)), '../rootfs/og');
    const src = fs.readFileSync(path.join(og, 'house-cmds.mjs'), 'utf8')
      .replace("'/app/trainers/projections.js'", "'./stub.mjs'").replace("'/app/integrations/events.js'", "'./stub.mjs'")
      .replace("'/config/plans'", JSON.stringify(path.join(dir, 'plans'))).replace("'/data/opengym/house/backups'", JSON.stringify(path.join(dir, 'bk')));
    assert.ok(!/'\/(app|config|data)\//.test(src.slice(src.indexOf('import crypto'))), 'every fixed path replaced');
    fs.writeFileSync(path.join(dir, 'house-cmds.mjs'), src);
    fs.writeFileSync(path.join(dir, 'stub.mjs'), 'export const streakWeeks = () => 0, workoutPayload = () => ({ totals: {} });');
    fs.copyFileSync(path.join(og, 'plan-merge.mjs'), path.join(dir, 'plan-merge.mjs'));
    fs.mkdirSync(path.join(dir, 'plans'));
    fs.writeFileSync(path.join(dir, 'plans', 'a-plan.json'), JSON.stringify(RULES()));
    const { handle } = await import(pathToFileURL(path.join(dir, 'house-cmds.mjs')).href);
    let S = profile(), commits = 0, answer = 200;
    const first = JSON.stringify(S);
    const copies = () => (fs.existsSync(path.join(dir, 'bk')) ? fs.readdirSync(path.join(dir, 'bk')) : []);
    const ctx = { db: { users: [{ id: 'u1' }] }, isOwner: () => true, audit() {}, CLI_REQ: {}, UNREADABLE: Symbol('x'), records: v => v,
      readStateStrict: () => S, commitState: (_u, _c, next) => {
        commits++;
        assert.equal(copies().length, 1, 'the copy is there before the write');
        if (answer === 'throw') throw new Error('disk full');
        if (answer === 200) S = next;
        return { status: answer, body: { rev: 1 } };
      } };
    const msg = { cmd: 'house.progression', uid: 'u1', id: 'rules-1', file: 'a-plan.json' };
    assert.equal((await handle({ ...msg, dryRun: true }, ctx)).status, 'would edit');
    assert.equal((await handle({ ...msg, file: '../a-plan.json' }, ctx)).error, 'bad file name');
    assert.equal((await handle({ ...msg, uid: 'nobody' }, ctx)).error, 'no such profile');
    const good = S; S = { ...good, routines: good.routines.slice(0, 2) };
    assert.equal((await handle(msg, ctx)).code, 'mismatch');
    S = good;
    assert.equal(commits, 0); assert.deepEqual(copies(), []); assert.equal(JSON.stringify(S), first);
    answer = 409; assert.equal((await handle(msg, ctx)).error, 'write refused');
    answer = 'throw'; await assert.rejects(handle(msg, ctx), /disk full/);
    assert.deepEqual(copies(), []); assert.equal(JSON.stringify(S), first);   // no copies pile up
    answer = 200; commits = 0;
    const done = await handle(msg, ctx);
    assert.deepEqual([done.status, done.rows, done.excluded, commits], ['edited', 5, 1, 1]);
    assert.equal(fs.readFileSync(path.join(dir, 'bk', done.backup), 'utf8'), first);
    assert.equal((await handle(msg, ctx)).status, 'nothing to change');
    assert.equal(commits, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
