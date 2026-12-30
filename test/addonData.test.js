'use strict';

// The weekly data build for the addon on CurseForge (scripts/build-addon-data.js), with the
// network parts (talent data, analyze, loadDungeon) replaced by the synthetic session.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildAddonData, specList, parseArgs } = require('../scripts/build-addon-data');
const { checkAddonData } = require('../scripts/check-addon-data');
const { specRecord, readTocField } = require('../src/main/addonExport');
const { session } = require('./helpers/session');
const addon = require('./helpers/addon');
const http = require('../src/main/http');

const CLASSES = [
  {
    classSlug: 'mage',
    className: 'Mage',
    color: '#3FC7EB',
    specs: [
      { specId: 63, specSlug: 'fire', specName: 'Fire', icon: 'f' },
      { specId: 64, specSlug: 'frost', specName: 'Frost', icon: 'i' },
    ],
  },
  { classSlug: 'rogue', className: 'Rogue', color: '#FFF468', specs: [{ specId: 261, specSlug: 'subtlety', specName: 'Subtlety', icon: 's' }] },
];

function stubDeps({ fail = [], none = [] } = {}) {
  const calls = { analyze: [], loadDungeon: [] };
  return {
    calls,
    classList: async () => CLASSES,
    analyze: async (opts) => {
      calls.analyze.push(opts);
      if (fail.includes(opts.specId)) throw new Error('raider.io answered 500');
      if (none.includes(opts.specId)) throw Object.assign(new Error(`No ${opts.specName} players were found`), { code: 'NO_PLAYERS' });
      const s = session();
      return { session: { ...s, meta: { ...s.meta, specId: opts.specId, specName: opts.specName, className: opts.className } } };
    },
    loadDungeon: async (_session, zoneId) => calls.loadDungeon.push(zoneId),
    specRecord: (s) => specRecord(s),
  };
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'kl-addon-data-'));

test('every spec is built world-wide from the top 50, with every dungeon', async () => {
  const out = tmp();
  const deps = stubDeps();
  const logs = [];
  const res = await buildAddonData({ out, deps, minPlayers: 1, minSpecs: 3, log: (l) => logs.push(l), now: Date.UTC(2026, 10, 11, 7) });

  assert.deepEqual(deps.calls.analyze.map((o) => [o.specId, o.region, o.sampleSize, o.since]), [
    [63, 'world', 50, null],
    [64, 'world', 50, null],
    [261, 'world', 50, null],
  ]);
  assert.deepEqual(deps.calls.loadDungeon, [9, 10, 9, 10, 9, 10], 'both dungeons of each spec');
  assert.deepEqual(Object.keys(res.records).map(Number), [63, 64, 261]);
  assert.equal(logs.length, 3);

  // The folder the game loads: a .toc like the app's data folder, and the data file.
  assert.equal(res.dir, path.join(out, 'KeystoneLens_DB'));
  const toc = fs.readFileSync(path.join(res.dir, 'KeystoneLens_DB.toc'), 'utf8');
  const addonToc = fs.readFileSync(path.join(__dirname, '..', 'addon', 'KeystoneLens', 'KeystoneLens.toc'), 'utf8');
  assert.equal(readTocField(toc, 'Interface'), readTocField(addonToc, 'Interface'));
  assert.equal(readTocField(toc, 'Version'), '2026.11.11');
  assert.equal(readTocField(toc, 'Dependencies'), 'KeystoneLens');
  assert.match(toc, /\nData\.lua\n/);
  assert.match(readTocField(addonToc, 'OptionalDeps'), /\bKeystoneLens_DB\b/, 'the addon loads after its weekly data');

  const data = fs.readFileSync(path.join(res.dir, 'Data.lua'), 'utf8');
  assert.match(data, /^-- Weekly data for the Keystone Lens addon, built from Raider\.IO's public Mythic\+ data/);
  assert.match(data, /\nKeystoneLensBundledData = \{/);
  assert.doesNotMatch(data, /KeystoneLensAppData/);
  assert.equal(res.bytes, Buffer.byteLength(data));

  // No player names in a public download, only aggregates.
  for (const p of session().players) assert.ok(!data.includes(`"${p.name}"`), `${p.name} is in the data`);

  // The game addon reads it as its weekly data.
  const L = addon.loadAddon({ before: [data] });
  assert.equal(addon.evaluate(L, 'select(2, __ns:GetSpecData(261))'), 'bundle');
  assert.equal(addon.evaluate(L, '#__ns:AvailableSpecs()'), 3);
  assert.deepEqual(addon.errors(L), []);
  fs.rmSync(out, { recursive: true, force: true });
});

test('a spec that fails is left out, and too many failures stop the build', async () => {
  const out = tmp();
  const logs = [];
  const res = await buildAddonData({ out, deps: stubDeps({ fail: [63] }), minPlayers: 1, minSpecs: 2, log: (l) => logs.push(l) });
  assert.deepEqual(Object.keys(res.records).map(Number), [64, 261]);
  assert.deepEqual(res.failed, [{ specId: 63, label: 'Fire Mage', error: 'raider.io answered 500' }]);
  assert.ok(logs.some((l) => /Fire Mage: FAILED: raider\.io answered 500/.test(l)));

  await assert.rejects(buildAddonData({ out, deps: stubDeps({ fail: [63, 64] }), minPlayers: 1, minSpecs: 1, maxMissing: 1, log: () => {} }), /2 specs failed \(at most 1 may\): Fire Mage, Frost Mage/);
  fs.rmSync(out, { recursive: true, force: true });
});

test('specs hardly played in top keys are left out, but a nearly empty week is never published', async () => {
  const out = tmp();
  const logs = [];
  // The synthetic session has 6 players: under a minimum of 10, every spec is left out. That is
  // the data, not an error, so it doesn't count against --max-missing.
  const res = await buildAddonData({ out, deps: stubDeps(), minPlayers: 10, minSpecs: 0, maxMissing: 0, log: (l) => logs.push(l) });
  assert.deepEqual(res.skipped.map((x) => [x.label, x.players]), [['Fire Mage', 6], ['Frost Mage', 6], ['Subtlety Rogue', 6]]);
  assert.deepEqual(res.failed, []);
  assert.ok(logs.some((l) => /Fire Mage: left out, only 6 players in this season's top keys/.test(l)));

  // A spec with no players at all in the top keys (the collector says NO_PLAYERS) is left out too.
  const none = await buildAddonData({ out, deps: stubDeps({ none: [63] }), minSpecs: 2, maxMissing: 0, log: (l) => logs.push(l) });
  assert.deepEqual(none.skipped, [{ specId: 63, label: 'Fire Mage', players: 0 }]);
  assert.deepEqual(none.failed, []);
  assert.ok(logs.some((l) => /Fire Mage: left out, no players in this season's top keys/.test(l)));

  // The default minimum is 5 players, so these 6-player specs are built.
  const ok = await buildAddonData({ out, deps: stubDeps(), minSpecs: 3, log: () => {} });
  assert.equal(Object.keys(ok.records).length, 3);

  // A full run needs at least 20 specs; a test run with --specs at least one.
  await assert.rejects(buildAddonData({ out, deps: stubDeps(), log: () => {} }), /Only 3 specs could be built \(at least 20 are needed\)/);
  await assert.rejects(buildAddonData({ out, only: [64], deps: stubDeps(), minPlayers: 10, log: () => {} }), /Only 0 specs could be built \(at least 1 are needed\)/);
  assert.equal((await buildAddonData({ out, only: [64], deps: stubDeps(), log: () => {} })).records[64].specId, 64);
  fs.rmSync(out, { recursive: true, force: true });
});

test('--specs limits a test run; unknown options are refused', () => {
  assert.deepEqual(specList(CLASSES, [261]).map((s) => s.specId), [261]);
  const args = parseArgs(['--specs', '261,64', '--out', 'x', '--max-missing', '0']);
  assert.deepEqual(args.only, [261, 64]);
  assert.equal(args.out, path.resolve('x'));
  assert.equal(args.maxMissing, 0);
  assert.throws(() => parseArgs(['--region', 'eu']), /Unknown option --region/);
});

test('the build identifies itself and asks raider.io more gently than the app', () => {
  const before = http.userAgentString();
  assert.match(before, /^KeystoneLens\/[\d.]+ \(desktop app; \+https:\/\/github\.com\/mlvgog\/keystone-lens\)$/);
  http.configure({ context: 'addon data build' });
  assert.match(http.userAgentString(), /^KeystoneLens\/[\d.]+ \(addon data build; \+https:\/\/github\.com\/mlvgog\/keystone-lens\)$/);
  http.configure({ context: 'desktop app' });
  assert.equal(http.userAgentString(), before);
});

test("the week's data file is checked in the addon before it is uploaded", async () => {
  const out = tmp();
  const res = await buildAddonData({ out, deps: stubDeps(), minPlayers: 1, minSpecs: 3, log: () => {} });
  const data = fs.readFileSync(path.join(res.dir, 'Data.lua'), 'utf8');
  const ok = checkAddonData(data, { minSpecs: 3 });
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.warnings, []);
  assert.deepEqual(ok.specs.map((s) => [s.specId, s.source, s.players, s.dungeons, s.dungeonsWithBuilds, s.consumables]), [
    [63, 'bundle', 6, 1, 1, 4],
    [64, 'bundle', 6, 1, 1, 4],
    [261, 'bundle', 6, 1, 1, 4],
  ]);
  assert.ok(ok.specs.every((s) => s.builds > 0 && s.talents > 0));

  // Specs without consumables (no logged runs) are reported, but don't stop the upload.
  const noConsumables = checkAddonData(data.replace(/consumables = \{/g, 'oldConsumables = {'), { minSpecs: 3 });
  assert.deepEqual(noConsumables.problems, []);
  assert.deepEqual(noConsumables.warnings, ['No consumables for 3 of 3 specs: 63, 64, 261']);

  // Too few specs, a spec without builds, and a file the game can't read all fail the check.
  assert.match(checkAddonData(data, { minSpecs: 20 }).problems.join('\n'), /Only 3 specs load in the addon \(at least 20 expected\)/);
  const noBuilds = data.replace(/builds = \{/g, 'oldBuilds = {');
  assert.match(checkAddonData(noBuilds).problems.join('\n'), /Spec 63: no builds/);
  assert.throws(() => checkAddonData(data.replace('KeystoneLensBundledData.specs[63] =', 'KeystoneLensBundledData.specs[63] = = ')));
  fs.rmSync(out, { recursive: true, force: true });
});

test('a spec with few players who share no build does not stop the week', async () => {
  const out = tmp();
  const res = await buildAddonData({ out, deps: stubDeps(), minPlayers: 1, minSpecs: 3, log: () => {} });
  const data = fs.readFileSync(path.join(res.dir, 'Data.lua'), 'utf8');
  // Change one spec's line of the data file.
  const edit = (text, specId, fn) => text.split('\n').map((l) => (l.startsWith(`KeystoneLensBundledData.specs[${specId}] =`) ? fn(l) : l)).join('\n');
  const noDungeonBuilds = (l) => {
    const at = l.indexOf('dungeons = {');
    return l.slice(0, at) + l.slice(at).replace(/builds = \{/g, 'oldBuilds = {');
  };
  const noBuilds = (l) => l.replace(/builds = \{/g, 'oldBuilds = {');

  // 23 December 2026: 5 Marksmanship Hunters, no two with the same build in any dungeon.
  const thin = checkAddonData(edit(data, 63, noDungeonBuilds), { minSpecs: 3 });
  assert.deepEqual(thin.problems, []);
  assert.deepEqual(thin.warnings, ['Spec 63: no dungeon builds (only 6 players)']);

  // No shared build at all: the window still opens without errors.
  const none = checkAddonData(edit(data, 63, noBuilds), { minSpecs: 3 });
  assert.deepEqual(none.problems, []);
  assert.deepEqual(none.warnings, ['Spec 63: no builds, no dungeon builds (only 6 players)']);

  // Many players without a shared build, or many such specs, is broken data.
  const many = edit(data, 63, (l) => noDungeonBuilds(l).replace(/sample = 6\b/, 'sample = 50'));
  assert.deepEqual(checkAddonData(many, { minSpecs: 3 }).problems, ['Spec 63: no dungeon builds']);
  const two = edit(edit(data, 63, noDungeonBuilds), 64, noDungeonBuilds);
  assert.deepEqual(checkAddonData(two, { minSpecs: 3 }).problems, ['Spec 63: no dungeon builds', 'Spec 64: no dungeon builds']);
  fs.rmSync(out, { recursive: true, force: true });
});
