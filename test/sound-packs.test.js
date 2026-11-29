const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const {
  PACKS, archiveRoot, downloadUrlOf, englishFolderName, findPack, metaInstrumentSoundsJson, oculusSoundsJson, packFolderPath,
  parseInstrumentFile, parseSha256Sums, publicCatalog, renameTopFolders
} = require('../src/sound-packs');
const { detectFormat, indexPack, validateEntry } = require('../src/pack-metadata');

const UI_INDEX = {
  cat_short: 'UI',
  sounds: [{
    id: 'UIAlert_CasualMusicalError_OS_01',
    ucs: { cat_id: 'UIAlert', category: 'USER INTERFACE', subcategory: 'ALERT' },
    summary: 'Use for: an error or invalid action in a casual, musical UI theme.',
    keywords: ['alert', 'error', 'ui', 'error'],
    classification: { asset_format: 'Oneshot', loop: false },
    takes: [{ file: 'UIAlert_CasualMusicalError_OS_01.wav', channels: 1, duration_s: 1.249 }],
    provenance: { original_name: 'ui_casual_musical_error' }
  }]
};
const FEET_INDEX = {
  cat_short: 'FEET',
  sounds: [{
    id: 'FEETHmn_ShoeSnowWalk',
    ucs: { category: 'FOOTSTEPS', subcategory: 'HUMAN' },
    summary: 'Use for: walking on snow.',
    keywords: ['snow', 'walk'],
    classification: { loop: false },
    takes: [
      { file: 'FEETHmn_ShoeSnowWalk_OS_01.wav', channels: 1, duration_s: 0.4 },
      { file: 'FEETHmn_ShoeSnowWalk_OS_02.wav', channels: 1, duration_s: 0.5 }
    ],
    provenance: { original_name: 'shoe_snow_walk' }
  }]
};

test('catalog ids are unique and every pack pins its source', () => {
  assert.equal(new Set(PACKS.map((pack) => pack.id)).size, PACKS.length);
  for (const pack of PACKS) {
    assert.ok(pack.homepage.startsWith('https://'));
    if (pack.source.type === 'manual') continue;
    assert.ok(downloadUrlOf(pack).startsWith('https://'));
    if (pack.source.type === 'github-archive') assert.match(pack.source.commit, /^[0-9a-f]{40}$/);
    else assert.match(pack.source.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(downloadUrlOf(findPack('sfx-kit')), 'https://codeload.github.com/wyzowl/sfx-kit/zip/92780e7ab0cdfb557497a988089c47f46e8c7412');
  assert.equal(findPack('nope'), null);
});

test('packs land under the vault 사운드 팩 folder', () => {
  assert.equal(packFolderPath('/vault', findPack('sfx-kit')), path.join('/vault', '사운드 팩', 'SFX Kit (Wyzowl)'));
});

test('public catalog hides download internals and reports install state', () => {
  const catalog = publicCatalog({ installedIds: new Set(['oculus-audio-pack-1']), presentPackNames: new Set(['SFX Kit']) });
  const sfx = catalog.find((pack) => pack.id === 'sfx-kit');
  const oculus = catalog.find((pack) => pack.id === 'oculus-audio-pack-1');
  assert.equal(sfx.present, true);
  assert.equal(sfx.installed, false);
  assert.equal(oculus.installed, true);
  assert.equal(oculus.present, false);
  assert.ok(oculus.attribution.includes('CC BY 4.0'));
  for (const pack of catalog) {
    assert.equal(pack.source, undefined);
    assert.equal(pack.sha256, undefined);
  }
});

test('archiveRoot picks the single top folder of a GitHub zip', () => {
  assert.equal(archiveRoot(['sfx-kit-92780e7', '__MACOSX', '.DS_Store']), 'sfx-kit-92780e7');
  assert.equal(archiveRoot(['a', 'b']), null);
  assert.equal(archiveRoot([]), null);
});

test('englishFolderName keeps the number and the English half', () => {
  assert.equal(englishFolderName('01 انتقالات - Transitions'), '01 Transitions');
  assert.equal(englishFolderName('04 واجهات ونقرات - UI & Clicks'), '04 UI & Clicks');
  assert.equal(englishFolderName('scripts'), 'scripts');
  assert.equal(englishFolderName('02 Impacts'), '02 Impacts');
});

test('renameTopFolders rewrites sounds.json file paths and category folders', () => {
  const json = {
    categories: [{ id: 'transitions', folder: '01 انتقالات - Transitions' }],
    sounds: [{ file: '01 انتقالات - Transitions/swipe.wav' }, { file: 'other/keep.wav' }, { file: 'root.wav' }]
  };
  const renamed = renameTopFolders(json, new Map([['01 انتقالات - Transitions', '01 Transitions']]));
  assert.deepEqual(renamed.sounds.map((entry) => entry.file), ['01 Transitions/swipe.wav', 'other/keep.wav', 'root.wav']);
  assert.equal(renamed.categories[0].folder, '01 Transitions');
  assert.equal(json.sounds[0].file, '01 انتقالات - Transitions/swipe.wav', 'input is not mutated');
});

test('parseSha256Sums reads coreutils output', () => {
  const sums = parseSha256Sums(`${'a'.repeat(64)}  one.wav\n${'B'.repeat(64)} *two words.wav\n\nnot a line\n`);
  assert.equal(sums.get('one.wav'), 'a'.repeat(64));
  assert.equal(sums.get('two words.wav'), 'b'.repeat(64));
  assert.equal(sums.size, 2);
});

test('oculusSoundsJson builds a sounds.json the pack index reads, one entry per take', () => {
  const { json, layout } = oculusSoundsJson([UI_INDEX, FEET_INDEX]);
  assert.equal(detectFormat(json), 'sounds');
  assert.equal(json.sounds.length, 3);
  assert.equal(layout.get('UIAlert_CasualMusicalError_OS_01.wav'), 'User Interface/UIAlert_CasualMusicalError_OS_01.wav');
  assert.equal(layout.get('FEETHmn_ShoeSnowWalk_OS_02.wav'), 'Footsteps/FEETHmn_ShoeSnowWalk_OS_02.wav');

  const [ui, walk1, walk2] = json.sounds;
  assert.equal(ui.name, 'Ui casual musical error');
  assert.equal(ui.category, 'User Interface / Alert');
  assert.equal(ui.description, 'An error or invalid action in a casual, musical UI theme.');
  assert.deepEqual(ui.tags, ['alert', 'error', 'ui']);
  assert.equal(ui.role, 'ui');
  assert.equal(ui.loopable, false);
  assert.equal(ui.license, 'CC-BY-4.0');
  assert.equal(walk1.name, 'Shoe snow walk 1');
  assert.equal(walk2.name, 'Shoe snow walk 2');
  assert.equal(walk1.role, undefined, 'footsteps get no guessed role');
  for (const entry of json.sounds) assert.deepEqual(validateEntry(entry, entry.file), []);

  const packFile = path.join('/vault', '사운드 팩', 'Oculus Audio Pack 1', 'sounds.json');
  const audio = path.join('/vault', '사운드 팩', 'Oculus Audio Pack 1', 'User Interface', 'UIAlert_CasualMusicalError_OS_01.wav');
  const pack = indexPack(packFile, json, { exists: (file) => file === audio, filesByBaseName: new Map() });
  assert.equal(pack.items.length, 1);
  assert.equal(pack.items[0].audioPath, audio);
});

test('oculusSoundsJson skips takes it already placed and sounds without takes', () => {
  const duplicate = structuredClone(UI_INDEX);
  duplicate.sounds.push({ id: 'empty', takes: [] });
  const { json } = oculusSoundsJson([UI_INDEX, duplicate]);
  assert.equal(json.sounds.length, 1);
});

test('parseInstrumentFile reads note, string, velocity layer and style', () => {
  assert.deepEqual(parseInstrumentFile('INSPiano_Vel02_Cs4_01.wav'), { string: '', velocity: 2, style: '', note: 'C#4', pitchClass: 'C#' });
  assert.deepEqual(parseInstrumentFile('INSGuitarNylon_StringHighE_Vel03Pick_B5_01.wav'), { string: 'HighE', velocity: 3, style: 'Pick', note: 'B5', pitchClass: 'B' });
  assert.equal(parseInstrumentFile('INSGuitarSteel_StringLowE_Vel01_Gs3_01.wav').note, 'G#3');
  assert.equal(parseInstrumentFile('README.wav'), null);
});

test('metaInstrumentSoundsJson describes each sample for search and the pack panel', () => {
  const pack = findPack('meta-nylon-guitar');
  const files = ['INSGuitarNylon_StringA_Vel01Finger_A2_01.wav', 'INSGuitarNylon_StringA_Vel02Pick_A2_01.wav',
    'INSGuitarNylon_StringA_Vel03Pick_A2_01.wav', 'odd-name.wav'];
  const json = metaInstrumentSoundsJson(pack, files);
  assert.equal(detectFormat(json), 'sounds');
  const [soft, medium, hard, odd] = json.sounds;
  assert.equal(soft.name, '나일론 기타 A2 · 5번 줄(A) · 핑거 · 세기 1/3');
  assert.equal(soft.category, '나일론 기타 / 5번 줄(A)');
  assert.equal(soft.key, 'A2');
  assert.deepEqual([soft.intensity, medium.intensity, hard.intensity], ['soft', 'medium', 'hard']);
  assert.ok(soft.tags.includes('핑거') && soft.tags.includes('A2') && soft.tags.includes('악기'));
  assert.equal(odd.file, 'odd-name.wav');
  for (const entry of json.sounds) assert.deepEqual(validateEntry(entry, entry.file), []);
  assert.equal(pack.source.url, 'https://github.com/facebookincubator/Meta-open-sound/releases/download/meta-nylon-guitar-v1.0.0/meta-open-sound-meta-nylon-guitar-wav.zip');
});

test('manual packs (Sonniss, BBC) are marked for import and carry their licence limits', () => {
  const catalog = publicCatalog();
  const bbc = catalog.find((pack) => pack.id === 'bbc-sound-effects');
  const sonniss = catalog.find((pack) => pack.id === 'sonniss-gdc');
  assert.equal(bbc.manual, true);
  assert.equal(sonniss.manual, true);
  assert.match(bbc.licenseLabel, /상업 사용 불가/);
  assert.match(sonniss.licenseLabel, /재배포/);
  assert.ok(bbc.sizeNote && sonniss.sizeNote);
  assert.equal(catalog.find((pack) => pack.id === 'sfx-kit').manual, false);
});
