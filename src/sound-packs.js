// 설정 화면의 '사운드 팩 받기' 목록과, 받은 압축 파일을 볼트에 넣을 모양으로 다듬는 순수 함수들.
//
// 목록에는 상업적으로 써도 되고(CC0·CC BY·MIT), 직접 내려받을 수 있으며, 앱이 읽는
// sounds.json(설명·쓸 곳·태그)을 갖췄거나 만들 수 있는 팩만 둔다. 받는 주소는 커밋·태그로 고정한다 —
// 같은 버튼이 언제 눌러도 같은 내용을 받게 하고, 원격 저장소가 바뀌어도 앱 동작이 따라 바뀌지 않게.
// 다운로드·압축 해제·이동은 main.js 가 하고, 여기는 파일 시스템을 건드리지 않는다.
const path = require('node:path');

const PACK_PARENT_FOLDER = '사운드 팩';
const PACK_MARKER_FILE = '.sound-shelf-pack.json';

const OCULUS_TAG = 'oculus-audio-pack-v1.0.0';
const OCULUS_INDEX_BASE = `https://raw.githubusercontent.com/facebookincubator/Meta-open-sound/${OCULUS_TAG}/corpora/oculus-audio-pack/index/`;
// 태그 시점 index/ 폴더의 파일 목록(UCS 카테고리 약어). 태그가 고정이라 목록도 고정이다.
const OCULUS_INDEX_CATEGORIES = ['AMB', 'ANML', 'BIRD', 'BLLT', 'BOAT', 'CERM', 'CHAIN', 'CLOCK', 'CLOTH', 'CREA', 'CRWD',
  'DOOR', 'DRWR', 'DSGN', 'FEET', 'FGHT', 'FOOD', 'GLAS', 'GORE', 'HMN', 'LASR', 'MACH', 'MAG', 'MECH', 'METL', 'MOTR',
  'MUSC', 'OBJ', 'PAPR', 'PLAS', 'RAIN', 'SWSH', 'TOOL', 'TOON', 'TRN', 'UI', 'VEGE', 'VEH', 'VOX', 'WATR', 'WEAP',
  'WHSH', 'WIND', 'WOOD'];
const OCULUS_ATTRIBUTION = '"Oculus Audio Pack 01" by Oculus VR, LLC (https://developers.meta.com/vr/downloads/package/oculus-audio-pack-1/), licensed under CC BY 4.0. Files renamed to the UCS naming convention; OGG previews transcoded from the original WAVs.';

const PACKS = [
  {
    id: 'sfx-kit',
    name: 'SFX Kit',
    publisher: 'Wyzowl',
    folder: 'SFX Kit (Wyzowl)',
    count: 320,
    quality: 'WAV 48kHz · 24bit',
    approxBytes: 120 * 1024 * 1024,
    license: 'CC0-1.0',
    licenseLabel: 'CC0 · 출처 표기 불필요',
    description: '영상·모션그래픽·UI 용으로 새로 만든 효과음. 소리마다 맞출 지점·레벨·쓸 곳·피할 곳이 적혀 있어 팩 정보 칸이 가장 풍부합니다.',
    homepage: 'https://github.com/wyzowl/sfx-kit',
    // sounds.json 의 name. 이 이름의 팩이 볼트에 이미 있으면(직접 넣은 경우) '이미 있음'으로 본다.
    knownPackNames: ['SFX Kit'],
    source: { type: 'github-archive', repo: 'wyzowl/sfx-kit', commit: '92780e7ab0cdfb557497a988089c47f46e8c7412' }
  },
  {
    id: 'oculus-audio-pack-1',
    name: 'Oculus Audio Pack 1',
    publisher: 'Meta (Oculus 사운드 디자인 팀)',
    folder: 'Oculus Audio Pack 1',
    count: 508,
    quality: 'WAV 48kHz · 16bit 원본',
    approxBytes: 360146596,
    license: 'CC-BY-4.0',
    licenseLabel: 'CC BY 4.0 · 출처 표기 필요',
    description: '발소리(바닥 6종)·UI 7가지 테마·캐릭터 목소리·문·앰비언스 루프·짧은 음악·호러 폴리. 받을 때 UCS 카테고리별 폴더로 나눠 넣습니다.',
    homepage: 'https://github.com/facebookincubator/Meta-open-sound/tree/main/corpora/oculus-audio-pack',
    attribution: OCULUS_ATTRIBUTION,
    knownPackNames: ['Oculus Audio Pack 1'],
    source: {
      type: 'oculus',
      url: `https://github.com/facebookincubator/Meta-open-sound/releases/download/${OCULUS_TAG}/meta-open-sound-oculus-audio-pack-wav.zip`,
      sha256: 'cc9dcf42d20c339e82ca9dcaa976553179ee4d1951f011ea31eeed93ac43e93c',
      bytes: 360146596,
      indexBase: OCULUS_INDEX_BASE,
      categories: OCULUS_INDEX_CATEGORIES
    }
  },
  {
    id: 'sound-sfx',
    name: 'sound-sfx',
    publisher: 'Ashraf Atam',
    folder: 'sound-sfx',
    count: 715,
    quality: 'WAV 48kHz · 16bit',
    approxBytes: 110 * 1024 * 1024,
    license: 'MIT',
    licenseLabel: 'MIT · 상업용 가능',
    description: '전환·임팩트·라이저·UI 클릭·차임·SF·폴리·징글. 게임풍의 짧은 효과음이 많습니다. 폴더 이름은 영어 부분만 남깁니다.',
    homepage: 'https://github.com/ashrafatam96/sound-sfx',
    knownPackNames: ['sound-sfx'],
    source: { type: 'github-archive', repo: 'ashrafatam96/sound-sfx', commit: '9eed9ab10a7f72be4d95f06c04653ffedefc6d42', englishFolders: true }
  }
];

function findPack(id) {
  return PACKS.find((pack) => pack.id === id) || null;
}

function downloadUrlOf(pack) {
  const { source } = pack;
  if (source.type === 'github-archive') return `https://codeload.github.com/${source.repo}/zip/${source.commit}`;
  return source.url;
}

function versionOf(pack) {
  return pack.source.commit || OCULUS_TAG;
}

function packFolderPath(vaultRoot, pack) {
  return path.join(vaultRoot, PACK_PARENT_FOLDER, pack.folder);
}

// 렌더러로 보내는 모양. 받는 주소·체크섬 같은 내부 값은 빼고, 볼트 안 상태를 붙인다.
// installed: Sound Shelf 가 받은 팩 폴더가 있음 / present: 같은 이름의 팩이 볼트 어딘가에 이미 있음(직접 넣은 경우).
function publicCatalog({ installedIds = new Set(), presentPackNames = new Set(), activeId = null } = {}) {
  return PACKS.map((pack) => ({
    id: pack.id,
    name: pack.name,
    publisher: pack.publisher,
    folder: `${PACK_PARENT_FOLDER}/${pack.folder}`,
    count: pack.count,
    quality: pack.quality,
    approxBytes: pack.approxBytes,
    license: pack.license,
    licenseLabel: pack.licenseLabel,
    description: pack.description,
    homepage: pack.homepage,
    attribution: pack.attribution || '',
    installed: installedIds.has(pack.id),
    present: !installedIds.has(pack.id) && pack.knownPackNames.some((name) => presentPackNames.has(name)),
    installing: activeId === pack.id
  }));
}

// GitHub 압축 파일은 '<저장소>-<커밋>/' 폴더 하나로 풀린다. 그 폴더를 팩 뿌리로 쓴다.
function archiveRoot(entryNames) {
  const visible = entryNames.filter((name) => !name.startsWith('.') && name !== '__MACOSX');
  return visible.length === 1 ? visible[0] : null;
}

// "01 انتقالات - Transitions" → "01 Transitions". 번호 뒤 첫 " - " 앞부분(다른 언어 이름)을 뺀다.
// 영어 이름이 없는 폴더는 그대로 둔다.
function englishFolderName(name) {
  const match = /^(\d+)\s+(.+?)\s+-\s+([A-Za-z].*)$/u.exec(String(name || '').normalize('NFC'));
  return match ? `${match[1]} ${match[3]}` : name;
}

// 폴더 이름을 바꾼 뒤 sounds.json 의 file 경로를 같이 고친다. 바뀐 첫 폴더 이름만 바꾼다.
function renameTopFolders(json, renames) {
  const next = structuredClone(json);
  for (const entry of Array.isArray(next.sounds) ? next.sounds : []) {
    if (!entry || typeof entry.file !== 'string') continue;
    const [first, ...rest] = entry.file.normalize('NFC').split('/');
    if (rest.length && renames.has(first)) entry.file = [renames.get(first), ...rest].join('/');
  }
  for (const category of Array.isArray(next.categories) ? next.categories : []) {
    if (category && typeof category.folder === 'string' && renames.has(category.folder.normalize('NFC'))) {
      category.folder = renames.get(category.folder.normalize('NFC'));
    }
  }
  return next;
}

// SHA256SUMS ("<hex>  <파일>") → Map(파일 → hex).
function parseSha256Sums(text) {
  const sums = new Map();
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match) sums.set(match[2].trim(), match[1].toLowerCase());
  }
  return sums;
}

function titleCase(value) {
  return String(value || '').toLowerCase().replace(/(^|[\s/-])(\p{L})/gu, (_match, gap, letter) => gap + letter.toUpperCase());
}

// 폴더 이름으로 쓸 수 있게 / 와 : 를 뺀다 (macOS Finder 는 : 를 / 로 보여준다).
function safeFolderName(value) {
  return String(value || '').replace(/[/:\\]+/g, ' ').replace(/\s+/g, ' ').trim() || '기타';
}

// 소리 한 개의 UCS 카테고리 → 앱의 역할. 분명한 것만 정하고 나머지는 비워 둔다
// (UCS 배치는 듣지 않고 이름으로 붙인 값이라 확신이 없는 곳까지 채우지 않는다).
const OCULUS_ROLE_BY_CATEGORY = { UI: 'ui', AMB: 'ambience', RAIN: 'ambience', WIND: 'ambience', MUSC: 'music', VOX: 'voice', WHSH: 'transition', SWSH: 'transition' };

function capitalize(value) {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function humanName(original, takeIndex, takeCount) {
  const words = String(original || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  const base = words ? words.charAt(0).toUpperCase() + words.slice(1) : '';
  return takeCount > 1 ? `${base} ${takeIndex + 1}` : base;
}

// Oculus 팩의 index/*.json(소리별 요약·키워드·takes) → 이 앱이 읽는 sounds.json.
// 압축 파일 안 WAV 는 한 폴더에 평평하게 들어 있으므로 UCS 카테고리 폴더로 나눌 자리도 같이 돌려준다.
// layout: Map(원래 파일 이름 → 팩 폴더 기준 새 상대 경로).
function oculusSoundsJson(indexes, { attribution = OCULUS_ATTRIBUTION } = {}) {
  const sounds = [];
  const layout = new Map();
  for (const index of indexes) {
    const catShort = String(index?.cat_short || '');
    for (const sound of Array.isArray(index?.sounds) ? index.sounds : []) {
      const takes = Array.isArray(sound?.takes) ? sound.takes.filter((take) => take && typeof take.file === 'string') : [];
      if (!takes.length) continue;
      const folder = safeFolderName(titleCase(sound.ucs?.category || catShort));
      const category = [titleCase(sound.ucs?.category), titleCase(sound.ucs?.subcategory)].filter(Boolean).join(' / ');
      const summary = String(sound.summary || '').trim();
      const keywords = Array.isArray(sound.keywords) ? [...new Set(sound.keywords.map((word) => String(word).trim()).filter(Boolean))] : [];
      const role = OCULUS_ROLE_BY_CATEGORY[catShort] || '';
      takes.forEach((take, takeIndex) => {
        if (layout.has(take.file)) return;
        const file = `${folder}/${take.file}`;
        layout.set(take.file, file);
        const entry = {
          id: take.file.replace(/\.[^.]+$/, ''),
          name: humanName(sound.provenance?.original_name || sound.id, takeIndex, takes.length),
          category,
          file,
          description: capitalize(summary.replace(/^Use for:\s*/i, '')),
          tags: keywords
        };
        if (role) entry.role = role;
        if (Number.isFinite(Number(take.duration_s))) entry.duration = Number(take.duration_s);
        if (Number(take.channels) > 0) entry.channels = Number(take.channels);
        if (typeof sound.classification?.loop === 'boolean') entry.loopable = sound.classification.loop;
        entry.license = 'CC-BY-4.0';
        entry.attribution = attribution;
        sounds.push(entry);
      });
    }
  }
  return {
    json: {
      name: 'Oculus Audio Pack 1',
      version: OCULUS_TAG,
      homepage: 'https://github.com/facebookincubator/Meta-open-sound',
      license: 'CC-BY-4.0',
      credit: attribution,
      description: 'Meta Open Sound 의 index/*.json(소리별 요약·키워드)으로 Sound Shelf 가 만든 목록. 설명은 원문(영어) 그대로.',
      sounds
    },
    layout
  };
}

function markerOf(pack, now = new Date()) {
  return { id: pack.id, name: pack.name, version: versionOf(pack), license: pack.license, installedAt: now.toISOString(), homepage: pack.homepage };
}

module.exports = {
  OCULUS_ATTRIBUTION,
  PACKS,
  PACK_MARKER_FILE,
  PACK_PARENT_FOLDER,
  archiveRoot,
  downloadUrlOf,
  englishFolderName,
  findPack,
  markerOf,
  oculusSoundsJson,
  packFolderPath,
  parseSha256Sums,
  publicCatalog,
  renameTopFolders,
  versionOf
};
