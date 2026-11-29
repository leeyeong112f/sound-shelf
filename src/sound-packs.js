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
  },
  {
    id: 'sonniss-gdc',
    name: 'Sonniss GDC 게임 오디오 번들',
    publisher: 'Sonniss (해마다 GDC 때 공개)',
    folder: 'Sonniss GDC',
    count: null,
    quality: 'WAV (대부분 24bit)',
    approxBytes: 7.5 * 1024 * 1024 * 1024,
    sizeNote: '2026년 약 7.5GB · 해마다 27–50GB · 전체 200GB 이상',
    license: 'Sonniss GDC Bundle License',
    licenseLabel: '상업 사용 가능 · 재배포·AI 학습 금지',
    description: '영화·게임 사운드 회사들이 해마다 내놓는 고품질 효과음 묶음. 사이트가 자동 다운로드를 막아 두어, 공식 페이지에서 받은 zip(여러 조각이면 전부)을 "받은 파일 가져오기"로 넣으면 이 폴더에 풀고 등록합니다.',
    homepage: 'https://gdc.sonniss.com/',
    knownPackNames: [],
    source: { type: 'manual' }
  },
  {
    id: 'bbc-sound-effects',
    name: 'BBC Sound Effects',
    publisher: 'BBC',
    folder: 'BBC Sound Effects',
    count: null,
    quality: 'WAV 또는 MP3',
    approxBytes: 0,
    sizeNote: '전체 약 33,000개 · WAV 약 617GB — 필요한 카테고리만 받는 것을 권장',
    license: 'RemArc',
    licenseLabel: '개인·교육·연구용만 · 상업 사용 불가 · BBC 출처 표기 필요',
    description: '자연·교통·생활·역사 녹음까지 BBC 가 공개한 효과음 아카이브. 공식 대량 다운로드가 없어, 사이트에서 받은 WAV·MP3·zip 을 "받은 파일 가져오기"로 넣으면 이 폴더에 모아 등록합니다.',
    homepage: 'https://sound-effects.bbcrewind.co.uk/',
    attribution: 'BBC Sound Effects (https://sound-effects.bbcrewind.co.uk) — RemArc licence, 개인·교육·연구용',
    knownPackNames: [],
    source: { type: 'manual' }
  },
  metaInstrumentPack({
    id: 'meta-piano', name: 'Meta Piano', label: '피아노', bytes: 752311261, count: 352,
    sha256: '0536f29ea2342fe63571d3031e9c8edde2558f6abf7f31ebc866dee3a635bf60',
    description: '88건반(A0–C8) 업라이트 피아노를 한 음씩, 세기 4단계로 녹음한 악기 샘플. 영상에 피아노 한 음·화음 포인트를 넣거나, 함께 든 SFZ 로 샘플러에서 연주할 때.'
  }),
  metaInstrumentPack({
    id: 'meta-nylon-guitar', name: 'Meta Nylon Guitar', label: '나일론 기타', bytes: 423127309, count: 348,
    sha256: 'e7fa168b97a72ecc1257917f85cb524fe7c2e1f098dfdcaf8f5c0e29cabe768e',
    description: '클래식(나일론) 기타 E2–B5 를 줄마다 한 음씩, 핑거·가벼운 피크·센 피크 3단계로 녹음한 악기 샘플. SFZ 포함.'
  }),
  metaInstrumentPack({
    id: 'meta-steel-guitar', name: 'Meta Steel Guitar', label: '스틸 기타', bytes: 663385210, count: 375,
    sha256: 'caaa8a9c07217f4a82d1dfd9f5657c286155464b66bf4dd27797811c2558a909',
    description: '어쿠스틱(스틸) 기타 E2–C6 를 줄마다 반음씩, 세기 3단계로 녹음한 악기 샘플. SFZ 포함.'
  })
];

// Meta Open Sound 의 악기 팩(CC0). 릴리스 WAV zip 은 WAV·SFZ·LICENSE·SHA256SUMS 가 한 폴더에 평평하게 든다.
// SFZ 가 같은 폴더의 파일 이름으로 샘플을 가리키므로 폴더를 나누지 않는다.
function metaInstrumentPack({ id, name, label, bytes, count, sha256, description }) {
  const tag = `${id}-v1.0.0`;
  return {
    id,
    name,
    publisher: 'Meta (Creative Audio 팀)',
    folder: name,
    count,
    quality: 'WAV 48kHz · 24bit · 악기 샘플',
    approxBytes: bytes,
    license: 'CC0-1.0',
    licenseLabel: 'CC0 · 출처 표기 불필요',
    description,
    homepage: `https://github.com/facebookincubator/Meta-open-sound/tree/main/systems/instruments/${id}`,
    knownPackNames: [name],
    source: {
      type: 'meta-instrument',
      url: `https://github.com/facebookincubator/Meta-open-sound/releases/download/${tag}/meta-open-sound-${id}-wav.zip`,
      sha256,
      bytes,
      tag,
      instrument: label
    }
  };
}

function findPack(id) {
  return PACKS.find((pack) => pack.id === id) || null;
}

function downloadUrlOf(pack) {
  const { source } = pack;
  if (source.type === 'github-archive') return `https://codeload.github.com/${source.repo}/zip/${source.commit}`;
  return source.url;
}

function versionOf(pack) {
  return pack.source.commit || pack.source.tag || OCULUS_TAG;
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
    sizeNote: pack.sizeNote || '',
    manual: pack.source.type === 'manual',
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

const NOTE_NAMES = { C: 'C', Cs: 'C#', D: 'D', Ds: 'D#', E: 'E', F: 'F', Fs: 'F#', G: 'G', Gs: 'G#', A: 'A', As: 'A#', B: 'B' };
const STRING_LABELS = { LowE: '6번 줄(E)', A: '5번 줄(A)', D: '4번 줄(D)', G: '3번 줄(G)', B: '2번 줄(B)', HighE: '1번 줄(E)' };
const STYLE_LABELS = { Finger: '핑거', Pick: '피크' };

// "INSPiano_Vel02_Cs4_01.wav" / "INSGuitarNylon_StringA_Vel01Finger_A2_01.wav" → 부분들. 형식이 다르면 null.
function parseInstrumentFile(fileName) {
  const match = /^INS[A-Za-z]+(?:_String(LowE|HighE|A|D|G|B))?_Vel(\d+)(Finger|Pick)?_([A-G]s?)(-?\d)_(\d+)\.wav$/i.exec(String(fileName || ''));
  if (!match) return null;
  const [, string, velocity, style, pitch, octave] = match;
  return { string: string || '', velocity: Number(velocity), style: style || '', note: `${NOTE_NAMES[pitch] || pitch}${octave}`, pitchClass: NOTE_NAMES[pitch] || pitch };
}

function intensityOfLayer(layer, layers) {
  if (layers <= 1) return 'medium';
  if (layer <= 1) return 'soft';
  if (layer >= layers) return 'hard';
  return 'medium';
}

// 악기 팩 WAV 이름 목록 → sounds.json. 음 이름·줄·세기를 검색과 팩 정보 칸에 쓸 수 있게 풀어 쓴다.
function metaInstrumentSoundsJson(pack, fileNames) {
  const parsed = fileNames.map((file) => ({ file, info: parseInstrumentFile(file) }));
  const layers = Math.max(1, ...parsed.filter(({ info }) => info).map(({ info }) => info.velocity));
  const label = pack.source.instrument;
  const sounds = parsed.map(({ file, info }) => {
    if (!info) {
      return { id: file.replace(/\.[^.]+$/, ''), name: file.replace(/\.[^.]+$/, ''), category: label, file, description: `${label} 샘플.`, tags: [label, 'instrument'], role: 'music', license: 'CC0-1.0' };
    }
    const stringLabel = STRING_LABELS[info.string] || '';
    const styleLabel = STYLE_LABELS[info.style] || '';
    const layerLabel = `세기 ${info.velocity}/${layers}`;
    const detail = [stringLabel, styleLabel, layerLabel].filter(Boolean).join(' · ');
    return {
      id: file.replace(/\.[^.]+$/, ''),
      name: `${label} ${info.note} · ${detail}`,
      category: stringLabel ? `${label} / ${stringLabel}` : label,
      file,
      description: `${label} ${info.note} 한 음 (${detail}). 48kHz/24bit 원본.`,
      tags: [...new Set([label, pack.name.replace(/^Meta\s+/, '').toLowerCase(), 'instrument', '악기', info.note, info.pitchClass,
        stringLabel, styleLabel, info.style.toLowerCase()].filter(Boolean))],
      key: info.note,
      role: 'music',
      intensity: intensityOfLayer(info.velocity, layers),
      license: 'CC0-1.0'
    };
  });
  return {
    name: pack.name,
    version: pack.source.tag,
    homepage: pack.homepage,
    license: 'CC0-1.0',
    description: `Meta Open Sound 의 ${label} 샘플. 파일 이름(음·줄·세기)으로 Sound Shelf 가 만든 목록. 샘플러용 매핑은 옆의 .sfz.`,
    sounds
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
  metaInstrumentSoundsJson,
  parseInstrumentFile,
  oculusSoundsJson,
  packFolderPath,
  parseSha256Sums,
  publicCatalog,
  renameTopFolders,
  versionOf
};
