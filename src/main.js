const { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, shell } = require('electron');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { promisify } = require('node:util');
const os = require('node:os');
const { VaultStorage, normalizedRelativePath, relativePathInside, writeJsonAtomic } = require('./vault-storage');
const { mergeVaultState, pruneRedundantEdits, reconcileOwnTombstones } = require('./vault-sync');
const { matchesRenameFingerprint, matchesRenamedByIdentity, matchesStableFileFingerprint, normalizedRelativeParent, relatedFileNames } = require('./file-identity');
const { chooseSurvivor, findDuplicateRecords, mergedSoundFields } = require('./duplicate-identity');
const {
  MERGED,
  MISSING,
  TRASHED,
  UNLINKED,
  restorableTombstone,
  restoredSoundFields,
  unlinkedRelativePaths
} = require('./sound-restore');
const { selectMissingForCleanup } = require('./missing-cleanup');
const { failedProbeMetadata, mediaErrorMessage, needsTechnicalProbe } = require('./media-health');
const { clipboardFilePaths } = require('./clipboard-files');
const SelfUpdate = require('./self-update');
const { moveToTrash, userTrashDirectory } = require('./trash-fallback');
const { isCurrentKeyAnalysis, keyAnalysisErrorMessage } = require('./key-analysis');
const { findPickArgument, loadPickRequest, writePickReply, listPresets, readPreset, updatePresetKeys, soundValues, savePresetAs, writePresetReply } = require('./motionstudio-pick');
const { canonicalYouTubeUrl, parseDownloadProgress, safeFileStem, youtubeImportErrorMessage } = require('./youtube-import');
const { describeResolveRelink, planResolveRelinks } = require('./resolve-relink');
const { VIDEO_EXTENSIONS, audioFileNameFor, describeImportReport, isVideoFile, planAudioExtraction } = require('./video-audio');
const {
  PackIndex, addEntry: addPackEntry, applyEdits: applyPackEdits, entryOf: packEntryOf, nearestPackFile, publicPackInfo,
  readPackFile, replaceEntry: replacePackEntry, templateEntry: packTemplateEntry, writePackFile,
  ROLES: PACK_ROLES, INTENSITIES: PACK_INTENSITIES, SYNC_MEETS: PACK_SYNC_MEETS, writeCatalogue
} = require('./pack-metadata');
const { analyzeEnvelope, measurementToEntryFields, parseEbur128 } = require('./audio-analysis');
const SoundPacks = require('./sound-packs');
const { buildPrompt: buildSuggestPrompt, extractJsonObject, findClaude, sanitizeSuggestion, suggestArgs } = require('./claude-suggest');

const execFileAsync = promisify(execFile);
const AUDIO_EXTENSIONS = new Set([
  '.wav', '.wave', '.aif', '.aiff', '.mp3', '.m4a', '.aac', '.flac', '.ogg', '.opus', '.caf'
]);
// 파일 선택 창. 영상은 오디오만 꺼내 등록한다(video-audio.js).
const IMPORT_FILE_FILTERS = [
  { name: 'Audio · Video', extensions: [...AUDIO_EXTENSIONS, ...VIDEO_EXTENSIONS].map((ext) => ext.slice(1)) }
];
const DEFAULT_SHORTCUTS = {
  search: 'Meta+S',
  categorySearch: 'Meta+Shift+S',
  moveCategory: 'Meta+M',
  editTags: 'Meta+T',
  addFiles: 'Meta+O',
  addFolder: 'Meta+Shift+O',
  trash: 'Meta+Backspace',
  reveal: 'Meta+Shift+R',
  favorite: 'Meta+Shift+F',
  settings: 'Meta+Comma',
  playPause: 'Space',
  renameSound: 'Enter',
  insertResolve: 'Meta+F',
  newSubfolder: 'Meta+Shift+N'
};

let mainWindow;
let dbPath;
let db = { version: 1, sounds: [], categories: [], categoryOrder: [], settings: { watchedFolders: [], shortcuts: { ...DEFAULT_SHORTCUTS }, previewVolume: 0.8, resolveAutoRelink: true, machineId: '' } };
let vaultStorage = null;
let activeVault = null;
let saveTimer;
// 진행 중인 로컬 변경 보유 수. boolean이면 겹친 보유자(디바운스 저장 + 배치 작업)
// 중 먼저 끝난 쪽이 플래그를 꺼서 나머지가 무방비가 된다. 카운터는 각자 자기 몫만 해제한다.
let localMutations = 0;
let shortcutCapture = false;
let updateStartupTimer;
let updateCheckTimer;
let updateDialogShown = false;
let automaticUpdaterAvailable = false;
// 자체 업데이트가 막힌 이유. null 이면 가능하다. configureAutoUpdates 가 채운다.
let selfUpdateBlocker = '개발 실행 중에는 자동 업데이트를 하지 않습니다.';
// 압축을 풀어 앱 옆에 준비해 둔 새 번들. 재시작하거나 종료할 때 바꿔 끼운다.
let stagedUpdate = null;
let updateApplyScheduled = false;
let updateDownloadRunning = false;
const GITHUB_RELEASES_URL = 'https://github.com/leeyeong112f/sound-shelf/releases/latest';
// 자체 업데이트 시험용. 가짜 릴리스 서버를 가리키면 GitHub 대신 그곳에서 받는다.
const GITHUB_LATEST_RELEASE_API = process.env.SOUND_SHELF_UPDATE_API
  || 'https://api.github.com/repos/leeyeong112f/sound-shelf/releases/latest';
let updateStatus = {
  phase: 'idle',
  currentVersion: '',
  latestVersion: '',
  message: '업데이트 확인 버튼을 눌러 최신 버전을 확인하세요.',
  progress: 0,
  releaseUrl: GITHUB_RELEASES_URL,
  automatic: false
};
const waveformCache = new Map();
const waveformJobs = new Map();
const waveformQueue = [];
let activeWaveformJobs = 0;
const MAX_WAVEFORM_JOBS = 2;
const folderWatchers = new Map();
let watcherTimer;
let autoScanRunning = false;
let autoScanPending = false;
const pendingScanFolders = new Set();
const AUTO_RESCAN_DEBOUNCE_MS = 900;
const AUTO_RESCAN_MAX_WAIT_MS = 4000;
let autoRescanFirstRequestAt = 0;
let lastFullScanAt = 0;
let startupLoading = true;
let syncBaseline = new Map();
let ownEdits = { sounds: {}, folderOrder: null, settings: null };
let deletedSoundTombstones = new Map();
// 자동 스캔이 건너뛰어야 하는 경로. "라이브러리에서만 제거"한 것만 해당한다.
// 휴지통으로 보낸 것은 같은 파일이 돌아오면 메타데이터와 함께 되살린다.
let unlinkedPaths = new Set();
// 이번 저장에서 "항목만 삭제"로 표식을 남겨야 할 id. collectLocalEdits 가 읽고 비운다.
const pendingUnlinkIds = new Set();
// 이번 저장에서 "누락 자동 정리"로 표식을 남겨야 할 id. collectLocalEdits 가 읽고 비운다.
const pendingMissingIds = new Set();
// 이번 저장에서 "중복 레코드 합침"으로 표식을 남겨야 할 id(진 쪽). collectLocalEdits 가 읽고 비운다.
const pendingMergedIds = new Set();
// 누락 자동 정리를 한도 초과로 건너뛴 알림은 같은 개수에 대해 세션당 한 번만 띄운다.
// 창에 포커스가 올 때마다 전체 재스캔이 돌기 때문이다.
let lastMissingCleanupNotice = 0;
// 파일을 옮긴 뒤 sound.path 를 고치기 전까지는 옛 경로가 ENOENT 다. 이동 핸들러는 볼트
// 활성화 큐 밖에서 돌기 때문에, 이 사이에 누락 자동 정리가 돌면 방금 옮긴 사운드를 사라진
// 것으로 본다. 경로를 바꾸는 작업은 whilePathsChange 로 감싸고, 정리는 이 값이 0 일 때만 한다.
let pathChangesInFlight = 0;
// 팩이 함께 배포한 sounds.json(용도·싱크·레벨). 파일이 원본이라 볼트 동기화 기록에는 넣지 않는다.
const packIndex = new PackIndex();
let lastEditStamps = '';
// 기동 시 라이브러리 파손을 복구했거나 볼트를 열지 못했을 때 설정 화면에 알리기 위한 상태.
let libraryRecovery = null;
let vaultActivationError = '';
let syncPollTimer;
const SYNC_POLL_MS = 7000;
let performanceStats = { storage: '볼트 + 로컬 SQLite 캐시', loadMs: 0, fileSize: 0, soundCount: 0, sqliteRecommended: false };
const singleInstanceLock = app.requestSingleInstanceLock();

if (!singleInstanceLock) app.quit();
else app.on('second-instance', (_event, argv) => {
  // 종료 중이면 창 객체는 남아 있어도 이미 파괴됐다(이걸 건드리면 "Object has been destroyed" 로 메인 프로세스 오류)
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  beginMotionStudioPick(argv);
});

// ---- Motion Studio(Resolve OFX) 효과음 고르기 모드 ----
// 플러그인의 "Pick in Sound Shelf" 가 --pick-request <요청 파일> 로 띄운다(이미 떠 있으면 second-instance).
// 이 모드에서 소리를 고르면 응답 파일을 쓰고, Motion Studio 배치 스크립트(고정 경로)로 타임라인에 깐다.
let motionStudioPick = null;

function publicPick() {
  return motionStudioPick ? { label: motionStudioPick.label, slot: motionStudioPick.slot, fps: motionStudioPick.fps, preset: motionStudioPick.preset } : null;
}

function beginMotionStudioPick(argv) {
  const file = findPickArgument(argv);
  if (!file) return;
  try {
    motionStudioPick = loadPickRequest(file);
  } catch (error) {
    mainWindow?.webContents.send('library-notice', error.message);
    return;
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  app.focus({ steal: true });
  mainWindow.webContents.send('pick:mode', publicPick());
}

// Sound Shelf never needs a secondary browser window. In particular, deny
// Chromium's built-in audio document viewer if a file URL is accidentally
// opened by a native drag/drop gesture.
app.on('web-contents-created', (_event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

function findMediaTool(name) {
  const candidates = [
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || name;
}

function findPython() {
  const candidates = [
    '/Library/Frameworks/Python.framework/Versions/3.13/bin/python3',
    '/opt/homebrew/bin/python3',
    '/usr/bin/python3'
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || 'python3';
}

// Electron 앱은 셸 PATH를 물려받지 못하므로 Homebrew·pip 설치 위치를 직접 찾는다.
// SOUND_SHELF_YT_DLP 환경 변수로 다른 실행 파일을 지정할 수 있다.
function findYtDlp() {
  const override = String(process.env.SOUND_SHELF_YT_DLP || '').trim();
  if (override && fs.existsSync(override)) return override;
  const candidates = [
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    path.join(os.homedir(), '.local', 'bin', 'yt-dlp'),
    path.join(os.homedir(), 'Library', 'Python', '3.13', 'bin', 'yt-dlp'),
    path.join(os.homedir(), 'Library', 'Python', '3.12', 'bin', 'yt-dlp'),
    '/Library/Frameworks/Python.framework/Versions/3.13/bin/yt-dlp',
    '/usr/bin/yt-dlp'
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) || 'yt-dlp';
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function whilePathsChange(work) {
  pathChangesInFlight += 1;
  try {
    return await work();
  } finally {
    pathChangesInFlight -= 1;
    // 경로가 바뀌었으니 Resolve 미디어 풀의 클립도 옛 경로를 가리키고 있을 것이다.
    scheduleResolveRelink();
  }
}

// Google Drive 에 동기화된 파일은 macOS 휴지통 API 가 권한 오류로 거부한다. ~/.Trash 로
// 직접 옮기는 폴백까지 시도한다. 자세한 사정은 trash-fallback.js 참고.
function trashPath(target) {
  return moveToTrash(target, {
    trashItem: (item) => shell.trashItem(item),
    trashDir: userTrashDirectory(app.getPath('home'))
  });
}

// 앱을 끄거나 타임아웃이 걸렸을 때 정리해야 할, 오래 도는 자식 프로세스들.
const activeChildProcesses = new Set();

function killProcessTree(child) {
  if (!child?.pid) return;
  try {
    // 음수 pid 는 프로세스 그룹 전체를 뜻한다. detached 로 띄운 자식에만 쓸 수 있다.
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* 이미 끝난 프로세스 */ }
  }
}

function setDeletedSoundTombstones(records = []) {
  deletedSoundTombstones = new Map((records || []).filter((record) => record?.id)
    .map((record) => [record.id, { ...record, deleted: true }]));
  unlinkedPaths = unlinkedRelativePaths([...deletedSoundTombstones.values()]);
}

// 삭제한 파일이 같은 자리로 돌아와 되살렸을 때 호출한다. 표식만 지우면 collectLocalEdits 가
// "베이스에는 있는데 db.sounds 에는 없다"를 다시 삭제로 읽거나, 다른 Mac 의 병합이 옛 삭제
// 표식으로 또 지운다. 복원 기록(restored)을 편집 파일에 남겨야 병합에서 삭제를 이긴다.
function markSoundRestored(sound) {
  if (!sound?.id) return;
  deletedSoundTombstones.delete(sound.id);
  unlinkedPaths = unlinkedRelativePaths([...deletedSoundTombstones.values()]);
  pendingUnlinkIds.delete(sound.id);
  pendingMissingIds.delete(sound.id);
  const portable = portableSound(sound);
  if (!portable) return;
  ownEdits.sounds[sound.id] = { ...portable, updatedAt: Date.now(), deleted: false, restored: true };
  // 베이스라인에도 살아있는 것으로 올려야, 다음 collectLocalEdits 가 이 id 를 다시
  // "사라진 것"으로 보고 삭제 표식을 찍지 않는다.
  syncBaseline.set(sound.id, { ...portable, updatedAt: ownEdits.sounds[sound.id].updatedAt });
}

// diskOwnSounds 는 이번 병합에 넣은 내 편집 파일 내용이다. 있을 때만 내 삭제 표식을 병합 결과에 맞춘다.
function setSyncBaseline(merged, diskOwnSounds = null) {
  const live = merged?.sounds || [];
  const deleted = merged?.deletedSounds || [];
  if (diskOwnSounds) ownEdits.sounds = reconcileOwnTombstones(ownEdits.sounds, live, diskOwnSounds);
  syncBaseline = new Map([...live, ...deleted].filter((sound) => sound?.id)
    .map((sound) => [sound.id, sound]));
  setDeletedSoundTombstones(deleted);
}

function cleanDb(candidate) {
  return {
    version: 3,
    sounds: Array.isArray(candidate?.sounds) ? candidate.sounds : [],
    categories: Array.isArray(candidate?.categories) ? candidate.categories : [],
    categoryOrder: Array.isArray(candidate?.categoryOrder) ? candidate.categoryOrder : [],
    settings: {
      watchedFolders: Array.isArray(candidate?.settings?.watchedFolders)
        ? candidate.settings.watchedFolders
        : [],
      shortcuts: { ...DEFAULT_SHORTCUTS, ...(candidate?.settings?.shortcuts || {}) },
      previewVolume: Number.isFinite(Number(candidate?.settings?.previewVolume))
        ? Math.max(0, Math.min(1, Number(candidate.settings.previewVolume)))
        : 0.8,
      // 이 Mac 의 Resolve 를 상대하므로 볼트에 동기화하지 않는 로컬 설정이다. 꺼 둔 것만 기억한다.
      resolveAutoRelink: candidate?.settings?.resolveAutoRelink !== false,
      currentVaultRoot: candidate?.settings?.currentVaultRoot || candidate?.settings?.watchedFolders?.[0] || '',
      currentVaultId: candidate?.settings?.currentVaultId || '',
      // 이 Mac만의 ID. 볼트에 저장하면 동기화되어 두 Mac이 같은 ID를 갖게 되므로
      // 반드시 로컬 userData에만 둔다.
      machineId: candidate?.settings?.machineId || crypto.randomUUID()
    }
  };
}

function backupDirectory() {
  return path.join(app.getPath('userData'), 'backups');
}

function backupFileName(prefix = 'automatic') {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
}

async function createAutomaticBackup(reason = 'automatic') {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  const directory = backupDirectory();
  await fsp.mkdir(directory, { recursive: true });
  const destination = path.join(directory, backupFileName(reason));
  await fsp.copyFile(dbPath, destination);
  const backups = (await fsp.readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .map((entry) => ({ name: entry.name, path: path.join(directory, entry.name), time: fs.statSync(path.join(directory, entry.name)).mtimeMs }))
    .sort((a, b) => b.time - a.time);
  await Promise.all(backups.slice(15).map((item) => fsp.unlink(item.path).catch(() => {})));
  return destination;
}

// 손상된 라이브러리 JSON을 빈 DB로 덮어쓰면 볼트 연결과 감시 폴더 설정이 함께 사라진다.
// 파손 파일은 지우지 말고 따로 옮겨 두고, 최신 백업부터 차례로 읽어 복구를 시도한다.
async function quarantineCorruptLibrary() {
  if (!dbPath || !fs.existsSync(dbPath)) return '';
  const destination = path.join(path.dirname(dbPath), backupFileName('corrupt'));
  try {
    await fsp.rename(dbPath, destination);
    return destination;
  } catch (error) {
    console.error('Could not quarantine corrupt library:', error.message);
    return '';
  }
}

async function recoverLibraryFromBackups() {
  const directory = backupDirectory();
  const entries = await fsp.readdir(directory, { withFileTypes: true }).catch(() => []);
  const backups = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(directory, entry.name);
    const stat = await fsp.stat(filePath).catch(() => null);
    if (stat) backups.push({ name: entry.name, path: filePath, time: stat.mtimeMs });
  }
  backups.sort((a, b) => b.time - a.time);
  for (const backup of backups) {
    try {
      const candidate = JSON.parse(await fsp.readFile(backup.path, 'utf8'));
      // 방금 만든 startup 백업은 이미 손상된 파일의 사본일 수 있으므로 형태를 확인한다.
      validateImportedDb(candidate);
      return { db: cleanDb(candidate), from: backup.name };
    } catch {
      continue;
    }
  }
  return null;
}

function temporaryClipDirectory() {
  return path.join(app.getPath('temp'), 'sound-shelf-clips');
}

function isTemporaryClipPath(filePath) {
  if (!filePath) return false;
  return relativePathInside(temporaryClipDirectory(), filePath) !== null;
}

async function pruneTemporaryClips(maxAgeMs = 24 * 60 * 60 * 1000) {
  const clipDirectory = temporaryClipDirectory();
  const entries = await fsp.readdir(clipDirectory, { withFileTypes: true }).catch(() => []);
  const cutoff = Date.now() - maxAgeMs;
  await Promise.all(entries.filter((entry) => entry.isFile()).map(async (entry) => {
    const filePath = path.join(clipDirectory, entry.name);
    const stat = await fsp.stat(filePath).catch(() => null);
    if (stat && stat.mtimeMs < cutoff) await fsp.unlink(filePath).catch(() => {});
  }));
}

function validateImportedDb(candidate) {
  if (!candidate || !Array.isArray(candidate.sounds) || !candidate.settings) {
    throw new Error('올바른 Sound Shelf 백업 파일이 아닙니다.');
  }
  return cleanDb(candidate);
}

function normalizedFsPath(filePath) {
  return path.resolve(filePath).normalize('NFC');
}

function normalizedAudioBaseName(value) {
  const fileName = path.basename(String(value || '')).normalize('NFKC').trim();
  const extension = path.extname(fileName);
  const baseName = AUDIO_EXTENSIONS.has(extension.toLowerCase())
    ? fileName.slice(0, -extension.length)
    : fileName;
  return baseName.replace(/\s+/g, ' ').trim().toLocaleLowerCase('ko');
}

function normalizedTagKey(value) {
  return String(value || '').normalize('NFKC').replace(/^#+/, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('ko');
}

function cleanTagList(values) {
  const unique = new Map();
  for (const value of Array.isArray(values) ? values : []) {
    const label = String(value || '').normalize('NFKC').replace(/^#+/, '').replace(/\s+/g, ' ').trim();
    const key = normalizedTagKey(label);
    if (key && !unique.has(key)) unique.set(key, label);
  }
  return [...unique.values()];
}

function canonicalizeWatchedFolders(folders) {
  const unique = [...new Map((folders || []).map((folder) => [normalizedFsPath(folder), path.resolve(folder)])).values()];
  return unique.sort((a, b) => normalizedFsPath(a).length - normalizedFsPath(b).length).filter((folder, index, sorted) => {
    return !sorted.slice(0, index).some((parent) => {
      const relative = path.relative(normalizedFsPath(parent), normalizedFsPath(folder));
      return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
    });
  });
}

function deduplicateSoundsByPath(sounds) {
  const unique = new Map();
  for (const sound of sounds || []) {
    if (!sound?.path) continue;
    const key = normalizedFsPath(sound.path);
    const existing = unique.get(key);
    sound.id ||= crypto.randomUUID();
    if (!existing) {
      unique.set(key, sound);
      continue;
    }
    existing.tags = [...new Set([...(existing.tags || []), ...(sound.tags || [])])];
    existing.favorite = Boolean(existing.favorite || sound.favorite);
    existing.rating = Math.max(Number(existing.rating || 0), Number(sound.rating || 0));
    existing.notes = existing.notes || sound.notes || '';
    existing.keyAnalysis = existing.keyAnalysis || sound.keyAnalysis || null;
    existing.title = existing.title || sound.title || path.basename(existing.path, path.extname(existing.path));
    existing.createdAt = Math.min(Number(existing.createdAt || Date.now()), Number(sound.createdAt || Date.now()));
    existing.modifiedAt = Math.max(Number(existing.modifiedAt || 0), Number(sound.modifiedAt || 0));
    existing.size = Math.max(Number(existing.size || 0), Number(sound.size || 0));
  }
  return [...unique.values()];
}

function activeVaultRoot() {
  return activeVault?.root || db.settings.currentVaultRoot || db.settings.watchedFolders[0] || '';
}

function soundRelativePath(filePath) {
  const root = activeVaultRoot();
  return root ? relativePathInside(root, filePath) : null;
}

function isRenamedSoundMatch(sound, filePath, stat) {
  const relativePath = soundRelativePath(filePath);
  if (!relativePath) return false;
  return matchesRenameFingerprint(sound, {
    relativePath,
    size: stat?.size,
    modifiedAt: stat?.mtimeMs
  });
}

function portableSound(sound) {
  const relativePath = sound.relativePath || soundRelativePath(sound.path);
  if (!relativePath) return null;
  return {
    id: sound.id || crypto.randomUUID(),
    relativePath,
    fileName: sound.fileName || path.basename(relativePath),
    title: sound.title || path.basename(relativePath, path.extname(relativePath)),
    tags: [...new Set(sound.tags || [])],
    notes: sound.notes || '',
    favorite: Boolean(sound.favorite),
    rating: Number(sound.rating || 0),
    createdAt: Number(sound.createdAt || Date.now()),
    modifiedAt: Number(sound.modifiedAt || 0),
    size: Number(sound.size || 0),
    contentHash: sound.contentHash || '',
    keyAnalysis: sound.keyAnalysis || null
  };
}

function hydratePortableSound(metadata, cache, root) {
  const relativePath = normalizedRelativePath(metadata.relativePath);
  const filePath = path.join(root, ...relativePath.split('/'));
  const categoryPath = inferCategoryPath(filePath);
  return {
    ...(cache || {}),
    id: metadata.id || cache?.id || crypto.randomUUID(),
    relativePath,
    path: filePath,
    fileName: path.basename(filePath),
    title: metadata.title || path.basename(filePath, path.extname(filePath)),
    categoryPath,
    category: categoryPath.split('/').filter(Boolean).pop() || '미분류',
    tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    notes: metadata.notes || '',
    favorite: Boolean(metadata.favorite),
    rating: Number(metadata.rating || 0),
    createdAt: Number(metadata.createdAt || Date.now()),
    modifiedAt: Number(cache?.modifiedAt || metadata.modifiedAt || 0),
    size: Number(cache?.size || metadata.size || 0),
    duration: Number(cache?.duration || 0),
    sampleRate: Number(cache?.sampleRate || 0),
    channels: Number(cache?.channels || 0),
    codec: cache?.codec || '',
    bitRate: Number(cache?.bitRate || 0),
    embeddedMetadata: cache?.embeddedMetadata || {},
    embeddedTags: cache?.embeddedTags || [],
    metadataVersion: Number(cache?.metadataVersion || 0),
    technicalCached: Boolean(cache),
    contentHash: metadata.contentHash || cache?.contentHash || '',
    contentHashKey: cache?.contentHashKey || '',
    keyAnalysis: metadata.keyAnalysis || null
  };
}

let vaultActivationQueue = Promise.resolve();

// Serialize vault activations: opening a vault from the UI while the startup
// activation is still scanning must not run two scans (and folder repairs)
// concurrently against the same tree.
function activateVault(rootPath, options) {
  const run = vaultActivationQueue.catch(() => {}).then(() => activateVaultNow(rootPath, options));
  vaultActivationQueue = run.catch(() => {});
  return run;
}

// 변경 여부는 id 목록이 아니라 사용자 편집 필드까지 비교해야 한다. 태그만 바뀌고
// 목록 구성이 그대로인 경우가 이 기능의 주 사용 사례이기 때문이다.
function editSignature(sounds) {
  return JSON.stringify(sounds
    .map((sound) => [sound.id, sound.relativePath, sound.title, sound.tags, sound.notes, sound.favorite, sound.rating])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0]))));
}

// 다른 Mac 이 추가한 사운드는 내 로컬 SQLite 에 sound_id 가 없다. 상대 경로로도 찾지 않으면
// 길이·샘플레이트가 전부 0 으로 뜨고 재스캔이 돌 때까지 그대로 남는다.
function hydrateMergedSounds(mergedSounds, root) {
  const cached = vaultStorage?.cachedSounds() || [];
  const cacheById = new Map(cached.map((sound) => [sound.id, sound]));
  const cacheByRelativePath = new Map(cached.map((sound) => [normalizedRelativePath(sound.relativePath), sound]));
  return mergedSounds
    .filter((sound) => sound?.relativePath)
    .map((sound) => hydratePortableSound(
      sound,
      cacheById.get(sound.id) || cacheByRelativePath.get(normalizedRelativePath(sound.relativePath)),
      root
    ));
}

// 병합이 같은 id 의 여러 경로 중 이 Mac 에 파일이 있는 것을 고르게 한다(vault-sync.js withExistingPath).
function vaultFileExists(root) {
  return (relativePath) => {
    try {
      return fs.existsSync(path.join(root, ...String(relativePath || '').split('/')));
    } catch {
      return false;
    }
  };
}

function applyMergedState(merged, diskOwnSounds = null) {
  const before = editSignature(db.sounds.map(portableSound).filter(Boolean));
  const beforeOrder = JSON.stringify(db.categoryOrder || []);
  const beforeVolume = db.settings.previewVolume;
  db.sounds = deduplicateSoundsByPath(hydrateMergedSounds(merged.sounds, activeVault.root));
  if (merged.folderOrder.length) db.categoryOrder = merged.folderOrder;
  if (merged.previewVolume !== null) db.settings.previewVolume = merged.previewVolume;
  // 원격 반영이 빈 카테고리 폴더를 사이드바에서 지우지 않도록 기존 목록과
  // 합집합한다. 삭제된 폴더의 정리는 지금처럼 다음 폴더 재스캔이 담당한다.
  db.categories = [...new Set([...db.categories, ...db.sounds.map((sound) => sound.categoryPath).filter(Boolean)])]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  setSyncBaseline(merged, diskOwnSounds);
  // 원격에서 삭제된 사운드의 캐시 행이 남으면, 같은 상대 경로의 새 파일이 옛 기술 정보를
  // 물려받는다. 병합 결과를 캐시에 바로 반영한다.
  try {
    vaultStorage?.replaceTechnicalCache(db.sounds.filter((sound) => sound.relativePath));
  } catch (error) {
    console.error('Technical cache rebuild failed after merge:', error.message);
  }
  const soundsChanged = before !== editSignature(db.sounds.map(portableSound).filter(Boolean));
  const orderChanged = beforeOrder !== JSON.stringify(db.categoryOrder || []);
  const volumeChanged = beforeVolume !== db.settings.previewVolume;
  return soundsChanged || orderChanged || volumeChanged;
}

async function activateVaultNow(rootPath, { legacySounds = [], legacyCategoryOrder = db.categoryOrder || [], preserveSettings = true, create = true } = {}) {
  const root = path.resolve(rootPath);
  const previousSettings = preserveSettings ? { ...db.settings } : {};
  vaultStorage?.close();
  vaultStorage = new VaultStorage(root, app.getPath('userData'));
  activeVault = await vaultStorage.initialize({ create });
  db.settings = {
    ...previousSettings,
    shortcuts: { ...DEFAULT_SHORTCUTS, ...(previousSettings.shortcuts || {}) },
    previewVolume: Number.isFinite(Number(previousSettings.previewVolume)) ? Number(previousSettings.previewVolume) : 0.8,
    watchedFolders: [root],
    currentVaultRoot: root,
    currentVaultId: activeVault.id,
    machineId: previousSettings.machineId || crypto.randomUUID()
  };
  let portableMetadata;
  let savedFolderOrder;
  let editSources;
  try {
    [portableMetadata, savedFolderOrder, editSources] = await Promise.all([
      vaultStorage.loadMetadata(),
      vaultStorage.loadFolderOrder(),
      vaultStorage.loadEditSources({ ownMachineId: db.settings.machineId })
    ]);
  } catch (error) {
    // 볼트를 반쯤 연 채로 두면 다음 saveDb 가 아직 다 못 받은 내 편집 파일을 빈 내용으로
    // 덮어쓴다. 연결을 완전히 되돌려 로컬 JSON 경로로만 저장하게 한다.
    vaultStorage?.close();
    vaultStorage = null;
    activeVault = null;
    throw error;
  }
  const merged = mergeVaultState(
    { sounds: portableMetadata.sounds, folderOrder: savedFolderOrder },
    editSources,
    { fileExists: vaultFileExists(root) }
  );
  // 내 편집 파일의 내용을 메모리로 되살린다. 이걸 하지 않으면 다음 saveDb에서
  // 내 과거 편집이 담긴 파일을 빈 내용으로 덮어써 유실된다.
  const mine = editSources.find((source) => source.machineId === db.settings.machineId);
  ownEdits = {
    sounds: mine?.sounds ? { ...mine.sounds } : {},
    folderOrder: mine?.folderOrder || null,
    settings: mine?.settings || null
  };
  // 이전 볼트나 실패한 활성화에서 남은 id 가 이 볼트의 무관한 삭제에 붙지 않게 한다.
  pendingMissingIds.clear();
  // 베이스와 동일해 병합에 기여하지 않는 군더더기 레코드를 정리한다. 과거에
  // 기술 필드 변화만으로 기록된 전 사운드 레코드가 여기서 줄어들고, 다음
  // saveDb 때 슬림해진 자기 편집 파일만 저장된다.
  ownEdits.sounds = pruneRedundantEdits(ownEdits.sounds, portableMetadata.sounds, EDITABLE_FIELDS);
  const hydrated = hydrateMergedSounds(merged.sounds, root);
  const byRelativePath = new Map(hydrated.map((sound) => [sound.relativePath, sound]));

  for (const legacy of legacySounds || []) {
    if (!legacy?.path) continue;
    const relativePath = relativePathInside(root, legacy.path);
    // 볼트 밖(null)과 루트 자신('') 둘 다 사운드가 될 수 없다.
    if (!relativePath) continue;
    const current = byRelativePath.get(relativePath);
    if (current) {
      current.tags = [...new Set([...(current.tags || []), ...(legacy.tags || [])])];
      current.notes ||= legacy.notes || '';
      current.keyAnalysis ||= legacy.keyAnalysis || null;
      current.favorite = Boolean(current.favorite || legacy.favorite);
      current.rating = Math.max(Number(current.rating || 0), Number(legacy.rating || 0));
      continue;
    }
    const filePath = path.join(root, ...relativePath.split('/'));
    const categoryPath = inferCategoryPath(filePath);
    const migrated = {
      ...legacy,
      id: legacy.id || crypto.randomUUID(),
      relativePath,
      path: filePath,
      fileName: path.basename(filePath),
      categoryPath,
      category: categoryPath.split('/').filter(Boolean).pop() || '미분류',
      technicalCached: Boolean(legacy.codec || legacy.duration || legacy.sampleRate || legacy.metadataVersion)
    };
    hydrated.push(migrated);
    byRelativePath.set(relativePath, migrated);
  }

  db.sounds = deduplicateSoundsByPath(hydrated);
  db.categoryOrder = merged.folderOrder.length ? merged.folderOrder : legacyCategoryOrder;
  if (merged.previewVolume !== null) db.settings.previewVolume = merged.previewVolume;
  setSyncBaseline(merged, mine?.sounds || {});
  db.categories = [...new Set(db.sounds.map((sound) => sound.categoryPath).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  // Show the cached library right away — the folder repair and full rescan
  // below can take minutes when the vault lives on cloud storage.
  mainWindow?.webContents.send('library-updated', { ...librarySnapshot(), updateReason: 'vault-cached' });
  await repairDuplicateCategoryFolders();
  await rescanWatchedFolders({ reportProgress: false });
  await vaultStorage.backupPortableMetadata('startup').catch((error) => console.error('Vault backup failed:', error.message));
  refreshFolderWatchers();
  return librarySnapshot();
}

async function repairDuplicateCategoryFolders() {
  for (const root of db.settings.watchedFolders) {
    const stack = [root];
    while (stack.length) {
      const current = stack.pop();
      let entries = [];
      try { entries = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries.filter((item) => item.isDirectory() && !item.name.startsWith('.'))) {
        const folder = path.join(current, entry.name);
        const duplicateName = entry.name.normalize('NFC') === path.basename(current).normalize('NFC');
        if (current !== root && duplicateName) {
          const audioFiles = await walkAudioFiles(folder);
          const children = await fsp.readdir(folder, { withFileTypes: true }).catch(() => []);
          const canMerge = audioFiles.length === 0 && children.every((child) => !fs.existsSync(path.join(current, child.name)));
          if (canMerge) {
            for (const child of children) await fsp.rename(path.join(folder, child.name), path.join(current, child.name));
            await fsp.rmdir(folder).catch(() => {});
            for (const child of children.filter((item) => item.isDirectory())) stack.push(path.join(current, child.name));
            continue;
          }
        }
        stack.push(folder);
      }
    }
  }
}

async function loadDb() {
  dbPath = path.join(app.getPath('userData'), 'sound-library.json');
  const startedAt = performance.now();
  await createAutomaticBackup('startup').catch((error) => console.error('Automatic backup failed:', error.message));

  // 읽기·파싱과 볼트 활성화를 분리한다. 하나의 try 로 묶으면 볼트 오류까지 "라이브러리
  // 없음"으로 취급되어 빈 DB 가 저장된다.
  let loaded = null;
  try {
    loaded = cleanDb(JSON.parse(await fsp.readFile(dbPath, 'utf8')));
  } catch (error) {
    if (error.code === 'ENOENT') {
      loaded = null;
    } else {
      console.error('Could not read library:', error);
      const quarantined = await quarantineCorruptLibrary();
      const recovered = await recoverLibraryFromBackups();
      loaded = recovered?.db || null;
      libraryRecovery = { quarantined, recoveredFrom: recovered?.from || '' };
      if (recovered) console.error(`Recovered library from backup: ${recovered.from}`);
      else console.error('No usable backup found; starting with an empty library.');
    }
  }

  try {
    if (!loaded) {
      await saveDb();
    } else {
      db = loaded;
      db.settings.watchedFolders = canonicalizeWatchedFolders(db.settings.watchedFolders);
      const preferredRoot = db.settings.currentVaultRoot || db.settings.watchedFolders.find((folder) => fs.existsSync(folder));
      if (preferredRoot && fs.existsSync(preferredRoot)) {
        // 이미 아는 볼트(currentVaultId 존재)의 로컬 JSON은 캐시 스냅샷일 뿐 원본이
        // 아니다. 원격에서 삭제·수정된 사운드가 오래된 스냅샷에 남아 legacy 마이그레이션
        // 루프로 부활하지 않도록, 진짜 legacy(볼트 이전 버전) 라이브러리일 때만 넘긴다.
        const legacySounds = db.settings.currentVaultId ? [] : db.sounds;
        // 이미 아는 볼트인데 vault.json 이 안 보이면 아직 동기화 중인 것이다. 새로 만들지 않는다.
        await activateVault(preferredRoot, { legacySounds, create: !db.settings.currentVaultId });
      } else {
        db.sounds = deduplicateSoundsByPath(db.sounds);
        await saveDb();
      }
    }
  } catch (error) {
    console.error('Startup vault activation failed:', error);
    vaultActivationError = error.message || String(error);
  }
  const stat = await fsp.stat(dbPath).catch(() => ({ size: 0 }));
  performanceStats = {
    storage: activeVault ? '볼트 + 로컬 SQLite 캐시' : 'JSON 호환 모드',
    loadMs: Number((performance.now() - startedAt).toFixed(2)),
    fileSize: Number(stat.size || 0),
    soundCount: db.sounds.length,
    sqliteRecommended: db.sounds.length >= 10000 || stat.size >= 20 * 1024 * 1024
  };
}

// 사용자 편집으로 취급해 동기화할 필드. modifiedAt/size/contentHash 같은 기술
// 필드는 각 Mac의 로컬 SQLite 캐시가 담당하므로 diff에서 제외한다. 포함하면
// 전체 스캔 한 번에 전 사운드가 편집됨으로 기록되어 편집 파일이 비대해진다.
const EDITABLE_FIELDS = ['relativePath', 'fileName', 'title', 'tags', 'notes', 'favorite', 'rating', 'createdAt', 'keyAnalysis'];

function sameSound(left, right) {
  if (!left || !right) return false;
  return EDITABLE_FIELDS.every((field) => JSON.stringify(left[field] ?? null) === JSON.stringify(right[field] ?? null));
}

// saveDb 호출 지점이 코드 전역에 30곳 있다. 각 편집 지점에서 손으로 updatedAt을
// 찍게 하면 하나만 빠뜨려도 그 편집이 조용히 동기화되지 않는다. 대신 저장 시점에
// 베이스라인과 비교해 달라진 것만 골라낸다. 누락이 원천적으로 불가능하다.
function collectLocalEdits() {
  const now = Date.now();
  const current = new Map();
  for (const sound of db.sounds.map(portableSound).filter(Boolean)) current.set(sound.id, sound);

  for (const [id, sound] of current) {
    const baseline = syncBaseline.get(id);
    // 한 번 삭제한 ID는 명시적인 복원 없이는 일반 스캔 결과로 되살리지 않는다.
    // markSoundRestored 가 표식을 풀고 restored 기록을 남긴 경우만 여기를 통과한다.
    if (ownEdits.sounds[id]?.deleted || deletedSoundTombstones.has(id)) continue;
    if (baseline && !baseline.deleted && sameSound(baseline, sound)) continue;
    // 복원 표식을 잃으면 병합에서 옛 삭제 표식이 다시 이겨 사운드가 또 사라진다.
    const restored = ownEdits.sounds[id]?.restored === true;
    ownEdits.sounds[id] = restored
      ? { ...sound, updatedAt: now, deleted: false, restored: true }
      : { ...sound, updatedAt: now };
  }

  const known = new Map(syncBaseline);
  for (const [id, record] of Object.entries(ownEdits.sounds)) {
    if (!known.has(id)) known.set(id, { ...record, id });
  }
  for (const [id, baseline] of known) {
    if (current.has(id) || baseline.deleted) continue;
    // "항목만 삭제"는 파일을 그대로 두므로 자동 스캔이 되돌리면 안 된다. 원본을 휴지통으로
    // 보낸 삭제는 같은 파일이 돌아오면 되살려야 하므로 둘을 구분해 기록한다.
    const reason = pendingUnlinkIds.has(id) ? UNLINKED
      : pendingMissingIds.has(id) ? MISSING
        : pendingMergedIds.has(id) ? MERGED : TRASHED;
    ownEdits.sounds[id] = { ...baseline, id, updatedAt: now, deleted: true, restored: false, reason };
    // 누락 정리 표식에는 이 Mac 이 본 마지막 편집 시각을 남긴다. 파일을 가진 Mac 이 되살릴 때
    // 자기 기록이 이보다 새로우면(아직 안 올라간 태그 등) 그 값을 쓴다(restoredSoundFields).
    if (reason === MISSING) ownEdits.sounds[id].liveUpdatedAt = Number(baseline.updatedAt || 0);
  }
  pendingUnlinkIds.clear();
  pendingMissingIds.clear();
  pendingMergedIds.clear();

  const order = [...new Set(db.categoryOrder || [])];
  if (JSON.stringify(order) !== JSON.stringify(ownEdits.folderOrder?.order || null)) {
    ownEdits.folderOrder = { updatedAt: now, order };
  }

  const volume = Number(db.settings.previewVolume);
  if (Number.isFinite(volume) && volume !== ownEdits.settings?.previewVolume) {
    ownEdits.settings = { updatedAt: now, previewVolume: volume };
  }

  // 이 Mac 의 옛 기록 시각이 병합으로 받은 다른 Mac 의 최신 시각을 덮으면, 누락 자동 정리가
  // 방금 다른 Mac 에서 고친 사운드를 오래된 것으로 보고 유예 없이 지운다. 큰 쪽을 남긴다.
  syncBaseline = new Map([...current].map(([id, sound]) => [id, {
    ...sound,
    updatedAt: Math.max(Number(ownEdits.sounds[id]?.updatedAt || 0), Number(syncBaseline.get(id)?.updatedAt || 0))
  }]));
  const tombstones = [...deletedSoundTombstones.values()];
  for (const [id, record] of Object.entries(ownEdits.sounds)) {
    if (!record.deleted) continue;
    const tombstone = { ...record, id, deleted: true };
    syncBaseline.set(id, tombstone);
    tombstones.push(tombstone);
  }
  setDeletedSoundTombstones(tombstones);
}

// saveDb 는 디바운스 저장, IPC 핸들러, 자동 재스캔 세 경로에서 동시에 불린다. 직렬화하지
// 않으면 두 쓰기가 겹쳐 라이브러리 JSON 이 잘린 채 남고, 다음 기동에서 loadDb 가 그것을
// 복구해야 하는 상황이 된다. 큐에 얹어 항상 한 번에 하나만 실행한다.
let savingChain = Promise.resolve();

function saveDb() {
  const run = savingChain.catch(() => {}).then(saveDbNow);
  savingChain = run.catch(() => {});
  return run;
}

async function saveDbNow() {
  if (vaultStorage && activeVault) {
    for (const sound of db.sounds) {
      const relativePath = soundRelativePath(sound.path);
      // relativePathInside 는 볼트 밖이면 null, 볼트 루트 자신이면 '' 을 돌려준다. truthy
      // 검사만 하면 볼트 밖으로 나간 파일이 옛 상대 경로를 그대로 들고 있어, 그 경로가
      // 편집 파일과 technical_cache 의 UNIQUE 제약에 유령으로 남는다.
      if (relativePath === null) sound.relativePath = '';
      else sound.relativePath = relativePath;
    }
    collectLocalEdits();
    // 볼트에는 내 편집 파일 하나만 쓴다. metadata.json / folder-order.json /
    // vault.json 은 공유 파일이므로 정상 경로에서 건드리지 않는다.
    await vaultStorage.saveEdits(db.settings.machineId, os.hostname(), ownEdits);
    // 로컬 캐시는 재생성 가능한 파생물이다. 여기서 실패해도 아래 라이브러리 JSON 쓰기까지
    // 중단시키면 볼트 편집 파일만 갱신되고 로컬은 뒤처져 불일치가 남는다.
    try {
      vaultStorage.replaceTechnicalCache(db.sounds.filter((sound) => sound.relativePath));
    } catch (error) {
      console.error('Technical cache rebuild failed:', error.message);
    }
  }
  await fsp.mkdir(path.dirname(dbPath), { recursive: true });
  const temporary = `${dbPath}.tmp-${crypto.randomUUID()}`;
  try {
    await fsp.writeFile(temporary, JSON.stringify(db, null, 2), 'utf8');
    await fsp.rename(temporary, dbPath);
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  }
  const stat = await fsp.stat(dbPath).catch(() => ({ size: 0 }));
  performanceStats.fileSize = Number(stat.size || 0);
  performanceStats.soundCount = db.sounds.length;
  performanceStats.storage = activeVault ? '볼트 + 로컬 SQLite 캐시' : 'JSON 호환 모드';
  performanceStats.sqliteRecommended = false;
}

function queueSave() {
  // 대기 중인 타이머(아직 안 발화)가 있으면 그 보유분을 해제하고 새로 잡는다.
  // 발화한 타이머는 콜백 첫 줄에서 saveTimer를 비우므로 이중 해제가 없다.
  if (saveTimer) {
    clearTimeout(saveTimer);
    localMutations -= 1;
  }
  localMutations += 1;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDb().catch(console.error).finally(() => { localMutations -= 1; });
  }, 150);
}

// 장시간 로컬 배치(파일 이동·ffprobe·해시)가 db.sounds 를 여러 await 에 걸쳐
// 바꾸는 동안 폴링이 끼어들어 applyMergedState 로 통째 교체하면 그 작업이 유실된다.
// 이 래퍼로 감싸면 작업 내내 보유 수가 올라가 폴링이 병합을 건너뛴다.
async function withLocalMutation(work) {
  localMutations += 1;
  try {
    return await work();
  } finally {
    localMutations -= 1;
  }
}

// db.sounds 나 db.settings 를 여러 await 에 걸쳐 바꾸는 핸들러는 이 래퍼로 등록한다.
// 등록 지점에서 감싸 두면 새 핸들러를 추가할 때 보호를 빠뜨리기 어렵다.
// 다이얼로그처럼 사용자를 무한정 기다리는 구간이 있는 핸들러는 여기에 넣지 말고,
// 기다림이 끝난 뒤에 withLocalMutation 을 직접 쓰고 대상을 id 로 다시 조회해야 한다.
function handleMutation(channel, handler) {
  ipcMain.handle(channel, (event, payload) => withLocalMutation(() => handler(event, payload)));
}

function publicSound(sound) {
  return { ...sound, missing: !fs.existsSync(sound.path), pack: publicPackInfo(packIndex.lookup(sound.path), activeVaultRoot()) };
}

async function refreshPackIndex() {
  try {
    const roots = db.settings.watchedFolders.map((folder) => path.resolve(folder)).filter((folder) => fs.existsSync(folder));
    await packIndex.refresh(roots, db.sounds.map((sound) => sound.path).filter(Boolean));
  } catch (error) {
    console.error('Pack metadata refresh failed:', error);
  }
}

function vaultSnapshot() {
  if (activeVault) {
    return {
      ...activeVault,
      connected: fs.existsSync(activeVault.root),
      soundCount: db.sounds.length,
      metadataPath: vaultStorage?.metadataPath || '',
      folderOrderPath: vaultStorage?.folderOrderPath || ''
    };
  }
  if (!db.settings.currentVaultId) return null;
  return {
    id: db.settings.currentVaultId,
    name: path.basename(db.settings.currentVaultRoot || '이동된 볼트').normalize('NFC'),
    root: db.settings.currentVaultRoot || '',
    connected: false,
    soundCount: db.sounds.length,
    metadataPath: '',
    folderOrderPath: ''
  };
}

function librarySnapshot() {
  const orderedEmptyFolders = [...new Set(db.categoryOrder || [])].filter((category) => {
    if (!category || category === '미분류') return false;
    const folder = categoryFolderPath(category);
    return Boolean(folder && fs.existsSync(folder));
  });
  const categoryPaths = [...new Set([
    ...db.categories,
    ...orderedEmptyFolders,
    ...db.sounds.map((sound) => sound.categoryPath || sound.category)
  ].filter(Boolean))];
  const savedOrder = [...new Set(db.categoryOrder || [])].filter((category) => categoryPaths.includes(category));
  const unordered = categoryPaths
    .filter((category) => !savedOrder.includes(category))
    .sort((a, b) => a.localeCompare(b, 'ko', { numeric: true }));
  db.categoryOrder = [...savedOrder, ...unordered];
  return {
    loading: startupLoading,
    sounds: db.sounds.map(publicSound),
    categories: db.categories,
    categoryPaths: categoryPaths.sort((a, b) => a.localeCompare(b, 'ko')),
    categoryOrder: db.categoryOrder,
    watchedFolders: db.settings.watchedFolders,
    shortcuts: db.settings.shortcuts,
    previewVolume: db.settings.previewVolume,
    resolveAutoRelink: db.settings.resolveAutoRelink !== false,
    vault: vaultSnapshot(),
    libraryRecovery,
    vaultActivationError,
    performance: { ...performanceStats, soundCount: db.sounds.length }
  };
}

function waveformCacheKey(sound) {
  return crypto.createHash('sha1')
    .update(`v3:${sound.id}:${sound.modifiedAt}:${sound.size}`)
    .digest('hex');
}

function waveformCachePath(cacheKey) {
  return path.join(app.getPath('userData'), 'waveform-cache', `${cacheKey}.json`);
}

async function readWaveformDiskCache(cacheKey) {
  try {
    const waveform = JSON.parse(await fsp.readFile(waveformCachePath(cacheKey), 'utf8'));
    if (!Array.isArray(waveform?.left) || !Array.isArray(waveform?.right)) return null;
    return waveform;
  } catch {
    return null;
  }
}

async function writeWaveformDiskCache(cacheKey, waveform) {
  const cachePath = waveformCachePath(cacheKey);
  await fsp.mkdir(path.dirname(cachePath), { recursive: true });
  const temporary = `${cachePath}.tmp-${crypto.randomUUID()}`;
  try {
    await fsp.writeFile(temporary, JSON.stringify(waveform), 'utf8');
    await fsp.rename(temporary, cachePath);
  } catch (error) {
    await fsp.unlink(temporary).catch(() => {});
    throw error;
  }
}

function runWaveformJob(task) {
  return new Promise((resolve, reject) => {
    waveformQueue.push({ task, resolve, reject });
    const drain = () => {
      while (activeWaveformJobs < MAX_WAVEFORM_JOBS && waveformQueue.length) {
        const job = waveformQueue.shift();
        activeWaveformJobs += 1;
        Promise.resolve().then(job.task).then(job.resolve, job.reject).finally(() => {
          activeWaveformJobs -= 1;
          drain();
        });
      }
    };
    drain();
  });
}

async function pruneWaveformDiskCache() {
  const directory = path.join(app.getPath('userData'), 'waveform-cache');
  const valid = new Set(db.sounds.map((sound) => `${waveformCacheKey(sound)}.json`));
  const entries = await fsp.readdir(directory).catch(() => []);
  await Promise.all(entries.filter((name) => name.endsWith('.json') && !valid.has(name))
    .map((name) => fsp.unlink(path.join(directory, name)).catch(() => {})));
}

function inferCategory(filePath) {
  const parent = path.basename(path.dirname(filePath));
  return parent && parent !== path.parse(filePath).root ? parent : '미분류';
}

function inferCategoryPath(filePath) {
  const absolute = normalizedFsPath(filePath);
  const roots = [...db.settings.watchedFolders]
    .map((folder) => normalizedFsPath(folder))
    .sort((a, b) => b.length - a.length);
  const root = roots.find((folder) => {
    const relative = path.relative(folder, absolute);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  });
  if (!root) return inferCategory(filePath);
  const relativeFolder = path.dirname(path.relative(root, absolute));
  if (!relativeFolder || relativeFolder === '.') return '미분류';
  return relativeFolder.split(path.sep).filter(Boolean).join('/').normalize('NFC');
}

// previous 를 넘기면 연속 실패 횟수가 이어져 재시도 간격이 늘어난다. 넘기지 않으면
// 사용자가 직접 요청한 재분석으로 보고 처음부터 다시 센다.
async function probeAudio(filePath, previous = null) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const { stdout } = await execFileAsync(findMediaTool('ffprobe'), [
        '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath
      ], { maxBuffer: 1024 * 1024 * 8, timeout: 30000 });
      const info = JSON.parse(stdout);
      const audio = info.streams?.find((stream) => stream.codec_type === 'audio');
      if (!audio) throw new Error('Input does not contain any audio stream');
      const rawMetadata = { ...(info.format?.tags || {}), ...(audio.tags || {}) };
      const embeddedMetadata = Object.fromEntries(Object.entries(rawMetadata)
        .filter(([, value]) => value !== null && value !== undefined && String(value).trim())
        .map(([key, value]) => [String(key).toLowerCase(), String(value).trim()]));
      const keywordSource = [embeddedMetadata.keywords, embeddedMetadata.keyword, embeddedMetadata.genre]
        .filter(Boolean).join(',');
      const metadata = {
        duration: Number(info.format?.duration || audio.duration || 0),
        sampleRate: Number(audio.sample_rate || 0),
        channels: Number(audio.channels || 0),
        codec: audio.codec_name || '',
        bitRate: Number(info.format?.bit_rate || audio.bit_rate || 0),
        embeddedMetadata,
        embeddedTags: [...new Set(keywordSource.split(/[,;]+/).map((tag) => tag.trim()).filter(Boolean))],
        metadataVersion: 1,
        technicalCached: true,
        technicalError: ''
      };
      if (!metadata.duration || !metadata.sampleRate || !metadata.channels || !metadata.codec) {
        throw new Error('Audio stream metadata is incomplete');
      }
      return metadata;
    } catch (error) {
      lastError = error;
      if (attempt < 2 && fs.existsSync(filePath)) await wait(350 * (attempt + 1));
    }
  }
  console.error(`Audio metadata probe failed (${path.basename(filePath)}):`, lastError?.message || lastError);
  return failedProbeMetadata(lastError, fs.existsSync(filePath), previous);
}

async function walkAudioFiles(rootPath) {
  const results = [];
  const stack = [rootPath];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) stack.push(fullPath);
      else if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) results.push(fullPath);
    }
  }
  return results;
}

async function findDuplicateAudioName(name, currentPath) {
  const targetName = normalizedAudioBaseName(name);
  const currentNormalizedPath = normalizedFsPath(currentPath);
  const indexedMatch = db.sounds.find((sound) => {
    if (!sound?.path || !fs.existsSync(sound.path)) return false;
    if (normalizedFsPath(sound.path) === currentNormalizedPath) return false;
    return normalizedAudioBaseName(sound.fileName || sound.path || sound.title) === targetName;
  });
  if (indexedMatch) return indexedMatch.path;

  const roots = [...new Set((db.settings.watchedFolders || [])
    .map((folder) => path.resolve(folder))
    .filter((folder) => fs.existsSync(folder)))];
  const physicalFiles = (await Promise.all(roots.map(walkAudioFiles))).flat();
  return physicalFiles.find((filePath) => normalizedFsPath(filePath) !== currentNormalizedPath
    && normalizedAudioBaseName(filePath) === targetName) || null;
}

async function walkCategoryFolders(rootPath) {
  const results = [];
  const stack = [rootPath];
  while (stack.length) {
    const current = stack.pop();
    let entries = [];
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const fullPath = path.join(current, entry.name);
      const relative = path.relative(rootPath, fullPath).split(path.sep).filter(Boolean).join('/').normalize('NFC');
      if (relative) results.push(relative);
      stack.push(fullPath);
    }
  }
  return results;
}

async function indexFiles(filePaths, { reportProgress = true, categoryFolders = null, allowRestore = false } = {}) {
  const existingByPath = new Map(db.sounds.map((sound) => [normalizedFsPath(sound.path), sound]));
  const existingByRelativePath = new Map(db.sounds
    .filter((sound) => sound.relativePath)
    .map((sound) => [normalizedRelativePath(sound.relativePath), sound]));
  // 원본이 사라진 사운드 목록은 루프 밖에서 한 번만 만든다. 안에서 db.sounds 전체에
  // existsSync 를 돌리면 신규 파일 수 × 라이브러리 크기가 되어, 2,000개짜리 볼트를
  // 처음 넣을 때만 수백만 번의 동기 stat 이 발생한다.
  const missingSounds = db.sounds.filter((sound) => !fs.existsSync(sound.path));
  const missingByName = new Map();
  for (const sound of missingSounds) {
    const key = `${path.basename(sound.path).normalize('NFC').toLocaleLowerCase('ko')}:${Number(sound.size)}`;
    if (!missingByName.has(key)) missingByName.set(key, []);
    missingByName.get(key).push(sound);
  }
  const tombstones = [...deletedSoundTombstones.values()];
  const restoredIds = new Set();
  const claimedMissingIds = new Set();
  let added = 0;
  let updated = 0;
  let restored = 0;
  const total = filePaths.length;

  for (let index = 0; index < total; index += 1) {
    const filePath = path.resolve(filePaths[index]);
    // Resolve range drags need a real filesystem path, but the generated file
    // is a disposable transport artifact and must never become library data.
    if (isTemporaryClipPath(filePath)) continue;
    const relativePath = soundRelativePath(filePath);
    const indexedCurrent = existingByPath.get(normalizedFsPath(filePath))
      || (relativePath ? existingByRelativePath.get(relativePath) : null);
    // "라이브러리에서만 제거"한 경로는 파일이 그대로 있는 게 정상이므로 자동 스캔이
    // 되돌리지 않는다. 앱 안에서 명시적으로 추가할 때(allowRestore)만 다시 들어온다.
    if (!allowRestore && !indexedCurrent && relativePath
      && unlinkedPaths.has(normalizedRelativePath(relativePath))) continue;
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat?.isFile()) continue;

    let current = indexedCurrent;
    let discoveredRename = false;
    let restoredFields = null;
    if (!current) {
      const key = `${path.basename(filePath).normalize('NFC').toLocaleLowerCase('ko')}:${Number(stat.size)}`;
      const nameMatches = (missingByName.get(key) || []).filter((sound) => !existingByPath.has(normalizedFsPath(sound.path)));
      if (nameMatches.length === 1) current = nameMatches[0];
    }
    if (!current) {
      const renamedMatches = missingSounds.filter((sound) => isRenamedSoundMatch(sound, filePath, stat));
      if (renamedMatches.length === 1) {
        current = renamedMatches[0];
        discoveredRename = true;
      }
    }
    let probed = null;
    if (!current && relativePath) {
      // Google Drive 가 다른 Mac 에서 바꾼 이름을 내려줄 때 mtime 을 바꾸는 경우가 있다(2026-10-11).
      // 그러면 위 지문 판정이 어긋난다. 같은 폴더에서 꼬리만 다른 같은 크기의 누락 사운드가 있으면
      // 파일을 먼저 읽어 길이·샘플레이트·채널·코덱으로 같은 파일인지 본다. 새 파일은 어차피 읽는다.
      const fileName = path.basename(filePath);
      const parent = normalizedRelativeParent(relativePath);
      const lookalikes = missingSounds.filter((sound) => Number(sound.size) === stat.size
        && !claimedMissingIds.has(sound.id)
        && normalizedRelativeParent(sound.relativePath) === parent
        && relatedFileNames(sound.fileName || path.basename(sound.path), fileName)
        && !fs.existsSync(sound.path));
      if (lookalikes.length) {
        probed = await probeAudio(filePath, null);
        const candidate = { relativePath, fileName, size: stat.size, ...probed };
        const identityMatches = lookalikes.filter((sound) => matchesRenamedByIdentity(sound, candidate));
        if (identityMatches.length === 1) {
          current = identityMatches[0];
          discoveredRename = true;
        }
      }
    }
    if (discoveredRename && current) claimedMissingIds.add(current.id);
    if (!current && relativePath) {
      // 휴지통으로 보냈던 파일이 같은 자리로 돌아왔다면 사용자가 되돌린 것이다.
      // 태그·별점·메모·Key 를 같은 id 로 되살린다.
      const tombstone = restorableTombstone(tombstones, {
        relativePath,
        size: stat.size,
        modifiedAt: stat.mtimeMs,
        contentHash: ''
      });
      if (tombstone && !restoredIds.has(tombstone.id)) {
        restoredFields = restoredSoundFields(tombstone, ownEdits.sounds[tombstone.id]);
        restoredIds.add(tombstone.id);
        restored += 1;
      }
    }
    const id = restoredFields?.id || current?.id || crypto.randomUUID();
    const needsProbe = needsTechnicalProbe(current, stat);
    const hashStillValid = Boolean(current?.contentHash)
      && current.contentHashKey === `${stat.size}:${stat.mtimeMs}`;
    const technical = probed || (needsProbe ? await probeAudio(filePath, current) : current);
    const categoryPath = current?.categoryPath || inferCategoryPath(filePath);
    const next = {
      id,
      relativePath: relativePath || current?.relativePath || '',
      path: filePath,
      fileName: path.basename(filePath),
      title: discoveredRename
        ? path.basename(filePath, path.extname(filePath))
        : (restoredFields?.title || current?.title || path.basename(filePath, path.extname(filePath))),
      categoryPath,
      category: categoryPath.split('/').filter(Boolean).pop() || current?.category || inferCategory(filePath),
      tags: restoredFields?.tags || current?.tags || [],
      notes: restoredFields?.notes || current?.notes || '',
      favorite: Boolean(restoredFields?.favorite ?? current?.favorite),
      rating: Number(restoredFields?.rating ?? current?.rating ?? 0),
      keyAnalysis: restoredFields?.keyAnalysis || current?.keyAnalysis || null,
      createdAt: restoredFields?.createdAt || current?.createdAt || Date.now(),
      modifiedAt: stat.mtimeMs,
      size: stat.size,
      duration: technical.duration || 0,
      sampleRate: technical.sampleRate || 0,
      channels: technical.channels || 0,
      codec: technical.codec || '',
      bitRate: technical.bitRate || 0,
      embeddedMetadata: technical.embeddedMetadata || current?.embeddedMetadata || {},
      embeddedTags: technical.embeddedTags || current?.embeddedTags || [],
      metadataVersion: Number.isFinite(Number(technical.metadataVersion))
        ? Number(technical.metadataVersion)
        : Number(current?.metadataVersion || 0),
      technicalCached: technical.technicalCached !== false,
      technicalError: technical.technicalError || '',
      // 실패 이력을 버리면 백오프가 매번 처음부터 시작해, 못 읽는 파일을 재스캔마다
      // 다시 붙잡는다. 성공하면 두 값 모두 0 으로 돌아간다.
      technicalProbeFailedAt: Number(technical.technicalProbeFailedAt || 0),
      technicalProbeAttempts: Number(technical.technicalProbeAttempts || 0),
      // 해시는 재프로브 여부가 아니라 파일 자체가 바뀌었는지로 판단한다. 재프로브마다
      // 지우면 "중복 찾기"를 다시 돌리기 전까지 콘텐츠 기반 재연결이 영영 불가능해진다.
      contentHash: hashStillValid ? current.contentHash : '',
      contentHashKey: hashStillValid ? current.contentHashKey : ''
    };

    if (current) {
      Object.assign(current, next);
      existingByPath.set(normalizedFsPath(filePath), current);
      if (relativePath) existingByRelativePath.set(relativePath, current);
      updated += 1;
    } else {
      db.sounds.push(next);
      existingByPath.set(normalizedFsPath(filePath), next);
      if (relativePath) existingByRelativePath.set(relativePath, next);
      if (!restoredFields) added += 1;
    }
    if (restoredFields) markSoundRestored(next);

    if (reportProgress && (index % 5 === 0 || index === total - 1)) {
      mainWindow?.webContents.send('scan-progress', { current: index + 1, total, fileName: path.basename(filePath) });
    }
  }

  db.categories = [...new Set([...(categoryFolders || db.categories), ...db.sounds.map((sound) => sound.categoryPath || sound.category)].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  db.sounds = deduplicateSoundsByPath(db.sounds);
  await saveDb();
  return { ...librarySnapshot(), scanResult: { added, updated, restored, total } };
}

// 재연결은 약한 단서일수록 잘못 짚기 쉽다. 그래서 강한 단계부터 순서대로, 각 단계를
// 모든 missing 사운드에 대해 먼저 끝낸 뒤 다음 단계로 넘어간다. 한 사운드씩 4단계를
// 다 돌리면, 이름과 크기가 정확히 맞는 사운드가 가져가야 할 파일을 크기·mtime 만
// 같은 다른 사운드가 먼저 채 간다.
async function relinkMissingFromFiles(filePaths) {
  const missing = db.sounds.filter((sound) => !fs.existsSync(sound.path));
  const existingByPath = new Map(
    db.sounds
      .filter((sound) => fs.existsSync(sound.path))
      .map((sound) => [normalizedFsPath(sound.path), sound])
  );
  const candidates = new Map();
  const candidateStats = [];
  for (const filePath of filePaths) {
    // 이미 살아있는 사운드가 쓰고 있는 파일은 후보가 아니다. 제외하지 않으면
    // 크기와 mtime 이 같은 복사본(같은 원본에서 뽑은 효과음, 한 배치로 렌더링한 SFX)이
    // 엉뚱한 missing 사운드에 매칭되고, 그 사운드는 병합되어 사라진 뒤 삭제 표식이 된다.
    if (existingByPath.has(normalizedFsPath(filePath))) continue;
    // 사용자가 "라이브러리에서만 제거"한 파일도 후보가 아니다. 디스크에는 있지만
    // db.sounds 에는 없으므로, 거르지 않으면 다른 사운드의 정체를 뒤집어쓰고 되살아난다.
    const relative = soundRelativePath(filePath);
    if (relative && unlinkedPaths.has(normalizedRelativePath(relative))) continue;
    const stat = await fsp.stat(filePath).catch(() => null);
    if (!stat) continue;
    candidateStats.push({ filePath, size: stat.size, modifiedAt: stat.mtimeMs });
    const key = `${path.basename(filePath).normalize('NFC').toLocaleLowerCase('ko')}:${stat.size}`;
    if (!candidates.has(key)) candidates.set(key, []);
    candidates.get(key).push(filePath);
  }

  const claimed = new Set();
  const unclaimed = (filePath) => !claimed.has(normalizedFsPath(filePath));
  const candidateHashes = new Map();

  // 살아있는 사운드와 크기·mtime 이 겹치는 후보는 그 사운드의 복사본일 가능성이 높다.
  // 이름을 바꾸거나 옮긴 것이 아니라 새로 생긴 파일이므로, 크기·mtime 만 보는 약한
  // 단계에서 이런 후보를 쓰면 멀쩡한 사운드의 태그·별점이 엉뚱한 파일로 옮겨간다.
  // 강한 단계(내용 해시, 같은 이름+크기)는 단서가 확실하므로 그대로 쓴다.
  const liveSounds = [...existingByPath.values()];
  const looksLikeCopy = (candidate) => liveSounds.some((live) => matchesStableFileFingerprint(live, {
    size: candidate.size,
    modifiedAt: candidate.modifiedAt
  }));
  const weakCandidates = candidateStats.filter((candidate) => !looksLikeCopy(candidate));

  // 같은 이름 + 같은 크기. 폴더만 옮긴 경우다.
  const byNameAndSize = (sound) => {
    const key = `${path.basename(sound.path).normalize('NFC').toLocaleLowerCase('ko')}:${sound.size}`;
    return (candidates.get(key) || []).filter(unclaimed);
  };
  // 같은 폴더 + 같은 크기·mtime. 이름만 바꾼 경우다.
  const byRenameInPlace = (sound) => weakCandidates
    .filter((candidate) => unclaimed(candidate.filePath)
      && isRenamedSoundMatch(sound, candidate.filePath, {
        size: candidate.size,
        mtimeMs: candidate.modifiedAt
      }))
    .map((candidate) => candidate.filePath);
  // 폴더도 이름도 달라졌고 크기·mtime 만 같은 경우. 가장 약한 단서다.
  const byFingerprint = (sound) => weakCandidates
    .filter((candidate) => unclaimed(candidate.filePath)
      && matchesStableFileFingerprint(sound, {
        size: candidate.size,
        modifiedAt: candidate.modifiedAt
      }))
    .map((candidate) => candidate.filePath);
  // 내용 해시. 확실하지만 해시를 아는 사운드에만 쓸 수 있다.
  const byContentHash = async (sound) => {
    if (!sound.contentHash) return [];
    const matches = [];
    for (const candidate of candidateStats.filter((item) => unclaimed(item.filePath)
      && Number(item.size) === Number(sound.size))) {
      let contentHash = candidateHashes.get(candidate.filePath);
      if (contentHash === undefined) {
        // 읽기 실패와 "해시가 다름"을 섞으면, 일시적인 읽기 오류가 영구 미해결로 보인다.
        contentHash = await hashFile(candidate.filePath).catch(() => null);
        candidateHashes.set(candidate.filePath, contentHash);
      }
      if (contentHash && contentHash === sound.contentHash) matches.push(candidate.filePath);
    }
    return matches;
  };

  const tiers = [
    { find: byContentHash, rename: false },
    { find: byNameAndSize, rename: false },
    { find: byRenameInPlace, rename: true },
    { find: byFingerprint, rename: true }
  ];

  const idChanges = {};
  let relinked = 0;
  let pending = [...missing];
  for (const tier of tiers) {
    if (!pending.length) break;
    const stillMissing = [];
    for (const sound of pending) {
      const matches = await tier.find(sound);
      // 후보가 둘 이상이면 무엇을 골라도 절반은 틀린다. 손대지 않고 사용자에게 맡긴다.
      if (matches.length !== 1) {
        stillMissing.push(sound);
        continue;
      }
      const matchPath = matches[0];
      claimed.add(normalizedFsPath(matchPath));
      // 후보에서 점유된 경로를 걸렀으므로 matchPath 는 언제나 비어 있다. 예전에는 이
      // 자리에서 두 레코드를 병합했는데, 진 쪽 id 가 db.sounds 에서 사라지면 다음 저장이
      // 그것을 삭제로 읽어 그 경로가 영구히 죽었다. 이제는 재연결만 한다.
      const oldId = sound.id;
      sound.path = matchPath;
      sound.fileName = path.basename(matchPath);
      if (tier.rename) sound.title = path.basename(matchPath, path.extname(matchPath));
      sound.relativePath = soundRelativePath(matchPath) || sound.relativePath || '';
      sound.categoryPath = inferCategoryPath(matchPath);
      sound.category = sound.categoryPath.split('/').pop();
      existingByPath.set(normalizedFsPath(matchPath), sound);
      idChanges[oldId] = oldId;
      relinked += 1;
    }
    pending = stillMissing;
  }
  db.sounds = deduplicateSoundsByPath(db.sounds);
  // Finder 나 다른 Mac 이 옮긴 파일을 여기서 따라잡았다면 Resolve 클립도 같은 처지다.
  if (relinked > 0) scheduleResolveRelink();
  return { missing: missing.length, relinked, unresolved: missing.length - relinked, idChanges };
}

async function rescanWatchedFolders({ reportProgress = true, allowRestore = false } = {}) {
  const [groups, categoryGroups] = await Promise.all([
    Promise.all(db.settings.watchedFolders.map(walkAudioFiles)),
    Promise.all(db.settings.watchedFolders.map(walkCategoryFolders))
  ]);
  const files = [...new Set(groups.flat())];
  lastFullScanAt = Date.now();
  const relinkResult = await relinkMissingFromFiles(files);
  const snapshot = await indexFiles(files, {
    reportProgress,
    categoryFolders: [...new Set(categoryGroups.flat())],
    allowRestore
  });
  await cleanUpMissingSounds(files);
  db.categories = [...new Set([...categoryGroups.flat(), ...db.sounds.map((sound) => sound.categoryPath)].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  await saveDb();
  await refreshPackIndex();
  return { ...librarySnapshot(), idChanges: relinkResult.idChanges, relinkResult };
}

// 재연결까지 끝난 뒤에도 파일이 없는 레코드 중, 되돌릴 사용자 정보가 없고 오래된 것을
// 목록에서 뺀다. 판정 규칙은 missing-cleanup.js 에 있다. 뺀 레코드는 saveDb 에서 missing
// 표식으로 편집 파일에 남아 다른 Mac 에서도 사라진다.
//
// 전체 재스캔에서만 부른다. 부분 재스캔은 볼트 일부만 훑으므로 판정 근거로 쓰지 않는다.
// 파일 없는 레코드와 같은 파일을 가리키는 살아 있는 레코드를 하나로 합친다. 판정은 duplicate-identity.js.
// 더 먼저 만든 id 가 남고, 경로·기술 정보는 파일이 있는 쪽을, 별점·태그·메모는 둘을 합친 것을 쓴다.
// 진 쪽 id 는 merged 표식으로 다른 Mac 에서도 사라진다.
function consolidateDuplicateRecords(missingSounds, missingIds) {
  const resolved = new Set();
  if (pathChangesInFlight > 0) return resolved;
  const live = db.sounds.filter((sound) => !missingIds.has(sound.id) && fs.existsSync(sound.path));
  const { pairs, ambiguous } = findDuplicateRecords(missingSounds, live);
  if (ambiguous) console.info(`Duplicate consolidation: ${ambiguous} missing record(s) matched more than one file; left alone.`);
  for (const { missing, live: liveSound } of pairs) {
    const { survivor, loser } = chooseSurvivor(missing, liveSound);
    const next = { ...liveSound, ...mergedSoundFields(survivor, loser, liveSound) };
    db.sounds = db.sounds.filter((sound) => sound.id !== missing.id && sound.id !== liveSound.id);
    db.sounds.push(next);
    pendingMergedIds.add(loser.id);
    resolved.add(missing.id);
    console.info(`Duplicate consolidation: ${missing.relativePath} + ${liveSound.relativePath} -> ${next.id} (${next.relativePath})`);
  }
  return resolved;
}

async function cleanUpMissingSounds(files) {
  // 볼트가 열리지 않았으면 saveDbNow 가 편집 파일을 쓰지 않아 표식이 남지 않는다.
  if (!vaultStorage || !activeVault) return;
  const startedVault = activeVault;
  const startedStorage = vaultStorage;
  // lstat 을 기다리는 사이 볼트 이동이나 Drive 연결 해제로 루트가 사라지면 남은 레코드가 모두
  // ENOENT 가 된다. 루트 폴더 대신 vault.json 을 보는 이유: saveEdits 가 사라진 루트를
  // .sound-shelf/edits 만 있는 폴더로 다시 만들 수 있다.
  const vaultStillThere = () => activeVault === startedVault && vaultStorage === startedStorage
    && fs.existsSync(startedStorage.manifestPath);
  // 볼트가 보이지 않거나 오디오를 하나도 찾지 못했으면 Drive 가 아직 준비되지 않은 것이다.
  if (!vaultStillThere() || !files.length) return;
  let missing = [];
  for (const sound of db.sounds) {
    if (!sound.relativePath || fs.existsSync(sound.path)) continue;
    // existsSync 는 권한 오류나 I/O 오류도 false 로 돌려준다. 없다는 확답만 믿는다.
    try {
      await fsp.lstat(sound.path);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') missing.push({ sound, checkedPath: sound.path });
    }
  }
  if (!missing.length) {
    lastMissingCleanupNotice = 0;
    return;
  }
  let missingIds = new Set(missing.map(({ sound }) => sound.id));
  // 같은 파일을 가리키는 살아 있는 레코드가 있으면 지우는 대신 합친다. 별점·태그가 있어도 합친다.
  const consolidated = consolidateDuplicateRecords(missing.map(({ sound }) => sound), missingIds);
  if (consolidated.size) {
    missing = missing.filter(({ sound }) => !consolidated.has(sound.id));
    missingIds = new Set(missing.map(({ sound }) => sound.id));
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('library-notice',
        `같은 파일을 가리키던 기록 ${consolidated.size}개를 하나로 합쳤습니다. 별점·태그는 합쳐서 남겼습니다.`);
    }
    if (!missing.length) {
      lastMissingCleanupNotice = 0;
      return;
    }
  }
  const selection = selectMissingForCleanup(missing.map(({ sound }) => sound), {
    now: Date.now(),
    baselineById: syncBaseline,
    presentSounds: db.sounds.filter((sound) => !missingIds.has(sound.id)),
    tombstones: [...deletedSoundTombstones.values()]
  });
  if (!vaultStillThere()) return;
  if (selection.blocked) {
    console.warn(`Missing-file cleanup skipped: ${selection.candidates} candidates exceed the batch limit.`);
    if (mainWindow && !mainWindow.isDestroyed() && lastMissingCleanupNotice !== selection.candidates) {
      lastMissingCleanupNotice = selection.candidates;
      mainWindow.webContents.send('library-notice',
        `원본 파일이 없는 항목 ${selection.candidates}개가 한꺼번에 발견되어 자동 정리를 건너뛰었습니다. 볼트 폴더(Google Drive) 연결 상태를 확인해 주세요.`);
    }
    return;
  }
  lastMissingCleanupNotice = 0;
  // 위 lstat 을 기다리는 동안 이동·이름 변경이 끼어들었을 수 있다. 여기부터는 동기 구간이다.
  if (pathChangesInFlight > 0 || !selection.ids.length) return;
  const checkedPathById = new Map(missing.map(({ sound, checkedPath }) => [sound.id, checkedPath]));
  const removing = new Set(selection.ids.filter((id) => {
    const sound = db.sounds.find((candidate) => candidate.id === id);
    return sound && sound.path === checkedPathById.get(id) && !fs.existsSync(sound.path);
  }));
  if (!removing.size) return;
  for (const id of removing) pendingMissingIds.add(id);
  db.sounds = db.sounds.filter((sound) => !removing.has(sound.id));
}

async function rescanChangedFolders(folders, { reportProgress = false } = {}) {
  const root = activeVaultRoot();
  if (!root) return rescanWatchedFolders({ reportProgress });
  const usable = [...new Set(folders || [])]
    .map((folder) => path.resolve(folder))
    .filter((folder) => relativePathInside(root, folder) !== null && fs.existsSync(folder));
  if (!usable.length) return rescanWatchedFolders({ reportProgress });
  const minimal = usable.filter((folder, index, all) => !all.some((other, otherIndex) => {
    if (index === otherIndex) return false;
    const relative = path.relative(other, folder);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative);
  }));
  const files = [...new Set((await Promise.all(minimal.map(walkAudioFiles))).flat())];
  const relinkResult = await relinkMissingFromFiles(files);
  await indexFiles(files, { reportProgress });
  const categoryGroups = await Promise.all(db.settings.watchedFolders.map(walkCategoryFolders));
  db.categories = [...new Set([...categoryGroups.flat(), ...db.sounds.map((sound) => sound.categoryPath)].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  await saveDb();
  await refreshPackIndex();
  return { ...librarySnapshot(), idChanges: relinkResult.idChanges, relinkResult, partialScan: true };
}

async function runAutoRescan(reason = 'folder-change') {
  if (startupLoading) return;
  if (autoScanRunning) {
    autoScanPending = true;
    return;
  }
  autoScanRunning = true;
  try {
    const changedFolders = [...pendingScanFolders];
    pendingScanFolders.clear();
    const snapshot = changedFolders.length && reason !== 'window-focus'
      ? await rescanChangedFolders(changedFolders, { reportProgress: false })
      : await rescanWatchedFolders({ reportProgress: false });
    mainWindow?.webContents.send('library-updated', { ...snapshot, updateReason: reason });
  } catch (error) {
    console.error('Automatic library refresh failed:', error);
  } finally {
    autoScanRunning = false;
    if (autoScanPending) {
      autoScanPending = false;
      scheduleAutoRescan('pending-change');
    }
  }
}

// 매 이벤트마다 타이머를 리셋하기만 하면, Google Drive 가 수천 개를 내려받는 동안
// 900ms 가 한 번도 비지 않아 재스캔이 영영 실행되지 않는다. 첫 이벤트로부터
// AUTO_RESCAN_MAX_WAIT_MS 가 지나면 더 미루지 않는다.
function scheduleAutoRescan(reason = 'folder-change', changedPath = '') {
  if (changedPath) pendingScanFolders.add(changedPath);
  const now = Date.now();
  if (!autoRescanFirstRequestAt) autoRescanFirstRequestAt = now;
  const remaining = AUTO_RESCAN_MAX_WAIT_MS - (now - autoRescanFirstRequestAt);
  clearTimeout(watcherTimer);
  watcherTimer = setTimeout(() => {
    autoRescanFirstRequestAt = 0;
    // 스캔도 볼트 활성화 큐에 얹는다. 큐를 우회하면 vault:open/move 의 활성화 스캔과
    // 같은 트리를 동시에 훑게 된다.
    vaultActivationQueue = vaultActivationQueue
      .catch(() => {})
      .then(() => runAutoRescan(reason))
      .catch((error) => console.error('Automatic library refresh failed:', error));
  }, Math.max(0, Math.min(AUTO_RESCAN_DEBOUNCE_MS, remaining)));
}

// fs.watch 를 쓰지 않는 이유: Google Drive 가상 파일시스템이 macOS FSEvents 를
// 제대로 발생시키는지 보장할 수 없다. mtime 폴링은 확실히 동작하고, Drive 자체의
// 내려받기 지연이 훨씬 크므로 7초면 충분하다.
async function pollRemoteEdits() {
  if (startupLoading || !vaultStorage || !activeVault) return;
  if (!fs.existsSync(activeVault.root)) return;
  // 로컬 편집이 자기 편집 파일에 안착하기 전에 병합하면, applyMergedState의 전체
  // 교체가 방금 편집을 되돌리고 다음 saveDb가 그것을 baseline과 같다고 보아 영구
  // 유실시킨다. 저장 대기 중이거나 스캔 중이면 이번 회차를 건너뛴다.
  if (localMutations > 0 || autoScanRunning) return;
  const stamps = await vaultStorage.editFileStamps(db.settings.machineId).catch(() => null);
  if (!stamps) return;
  const fingerprint = JSON.stringify(stamps);
  if (fingerprint === lastEditStamps) return;

  const [portableMetadata, savedFolderOrder, editSources] = await Promise.all([
    vaultStorage.loadMetadata(),
    vaultStorage.loadFolderOrder(),
    vaultStorage.loadEditSources({ ownMachineId: db.settings.machineId })
  ]);
  // await 사이에 로컬 편집이 들어왔으면 이번 회차를 포기한다. fingerprint를 저장하지
  // 않으므로 다음 tick에서 다시 시도한다. 이 지점 이후는 동기 실행이라 안전하다.
  if (localMutations > 0 || autoScanRunning) return;
  lastEditStamps = fingerprint;
  const merged = mergeVaultState(
    { sounds: portableMetadata.sounds, folderOrder: savedFolderOrder },
    editSources,
    { fileExists: vaultFileExists(activeVault.root) }
  );
  const diskOwnSounds = editSources.find((source) => source.machineId === db.settings.machineId)?.sounds || {};
  const changed = applyMergedState(merged, diskOwnSounds);
  if (!changed) return;
  mainWindow?.webContents.send('library-updated', { ...librarySnapshot(), updateReason: 'remote-sync' });
}

function startSyncPolling() {
  stopSyncPolling();
  syncPollTimer = setInterval(() => {
    // 볼트 활성화 큐에 얹어 스캔과 병합이 겹치지 않게 직렬화한다.
    vaultActivationQueue = vaultActivationQueue
      .catch(() => {})
      .then(() => pollRemoteEdits())
      .catch((error) => console.error('Remote sync poll failed:', error));
  }, SYNC_POLL_MS);
}

function stopSyncPolling() {
  clearInterval(syncPollTimer);
  syncPollTimer = null;
}

// 볼트 제어 폴더와 Finder 가 수시로 건드리는 부산물은 재스캔 대상이 아니다. .DS_Store 는
// 폴더 창을 열기만 해도 바뀌어서, 거르지 않으면 앱을 쓰지 않는 동안에도 전체 재스캔이 돈다.
const IGNORED_WATCH_NAMES = new Set(['.DS_Store', '.localized', 'Icon\r']);

function isWatchWorthyChange(relativeName) {
  const parts = relativeName.split(path.sep).filter(Boolean);
  if (parts.includes('.sound-shelf')) return false;
  const base = parts[parts.length - 1] || '';
  if (IGNORED_WATCH_NAMES.has(base)) return false;
  // 내려받는 중인 Drive 임시 파일과 우리가 쓰는 원자적 임시 파일도 무시한다.
  // 확장자로 오디오 여부를 거르지는 않는다. "Drums 2.0" 같은 폴더가 파일로 오인돼
  // 폴더 생성·이름 변경이 반영되지 않기 때문이다.
  return !/\.(tmp|part|crdownload|download)$/i.test(base) && !base.includes('.tmp-');
}

function refreshFolderWatchers() {
  const watched = new Set(db.settings.watchedFolders.map((folder) => path.resolve(folder)));
  for (const [folder, watcher] of folderWatchers) {
    if (!watched.has(folder)) {
      watcher.close();
      folderWatchers.delete(folder);
    }
  }
  for (const folder of watched) {
    if (folderWatchers.has(folder) || !fs.existsSync(folder)) continue;
    try {
      const watcher = fs.watch(folder, { recursive: process.platform === 'darwin' }, (_eventType, fileName) => {
        const relativeName = String(fileName || '');
        if (!relativeName || !isWatchWorthyChange(relativeName)) return;
        const changedPath = path.join(folder, relativeName);
        // 콜백은 메인 프로세스 이벤트 루프에서 돈다. Google Drive 경로의 statSync 는
        // 네트워크 왕복이라 이벤트가 몰리면 UI 가 통째로 멈춘다. 비동기로 확인하고,
        // 확인 전에도 부모 폴더는 바로 예약해 이벤트를 놓치지 않는다.
        scheduleAutoRescan('folder-change', path.dirname(changedPath));
        fsp.stat(changedPath)
          .then((stat) => { if (stat.isDirectory()) scheduleAutoRescan('folder-change', changedPath); })
          .catch(() => { /* 삭제·이동된 경로. 부모 폴더 예약만으로 충분하다 */ });
      });
      watcher.on('error', (error) => console.error(`Folder watcher failed (${folder}):`, error.message));
      folderWatchers.set(folder, watcher);
    } catch (error) {
      console.error(`Could not watch folder (${folder}):`, error.message);
    }
  }
}

function normalizedShortcutFromInput(input) {
  const parts = [];
  if (input.meta) parts.push('Meta');
  if (input.control) parts.push('Control');
  if (input.alt) parts.push('Alt');
  if (input.shift) parts.push('Shift');
  let key = input.key;
  if (key === ',') key = 'Comma';
  if (key === ' ') key = 'Space';
  if (key === 'Delete') key = 'Backspace';
  if (key?.length === 1) key = key.toUpperCase();
  if (!['Meta', 'Control', 'Alt', 'Shift'].includes(key)) parts.push(key);
  return parts.join('+');
}

// ---- 영상 파일에서 오디오 가져오기 ----
// mp4·mov 같은 영상 파일을 넣으면 오디오 트랙만 꺼내 새 파일로 등록한다. 원본 영상은 그대로 둔다.
// 꺼낼 수 없거나 지원하지 않는 파일은 report.skipped 에 이유와 함께 모아 사용자에게 알린다.
// 예전에는 이런 파일을 아무 말 없이 건너뛰어 "넣었는데 안 들어간다"로 보였다.
function newImportReport() {
  return { extracted: [], skipped: [] };
}

function skipImport(report, filePath, reason) {
  report?.skipped.push({ name: path.basename(String(filePath)), reason });
}

function withImportReport(snapshot, report) {
  if (!snapshot || !report || (!report.extracted.length && !report.skipped.length)) return snapshot;
  return { ...snapshot, importReport: { ...report, message: describeImportReport(report) } };
}

async function extractVideoAudio(videoPath, folder, report) {
  let streams;
  try {
    const { stdout } = await execFileAsync(findMediaTool('ffprobe'), [
      '-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name', '-of', 'json', videoPath
    ], { maxBuffer: 1024 * 1024, timeout: 30000 });
    streams = JSON.parse(stdout).streams || [];
  } catch (error) {
    console.warn('Video probe failed:', videoPath, error.message);
    skipImport(report, videoPath, 'failed');
    return null;
  }
  const plan = planAudioExtraction(streams);
  if (!plan.ok) {
    skipImport(report, videoPath, plan.reason);
    return null;
  }
  await fsp.mkdir(folder, { recursive: true });
  const destination = uniqueDestination(folder, audioFileNameFor(videoPath, plan.extension));
  try {
    await execFileAsync(findMediaTool('ffmpeg'), [
      '-v', 'error', '-nostdin', '-i', videoPath, '-map', `0:${plan.streamIndex}`, '-vn', ...plan.codecArgs, destination
    ], { maxBuffer: 1024 * 1024, timeout: 120000 });
  } catch (error) {
    console.warn('Video audio extraction failed:', videoPath, error.message);
    await fsp.unlink(destination).catch(() => {});
    skipImport(report, videoPath, 'failed');
    return null;
  }
  report?.extracted.push(destination);
  return destination;
}

function uniqueDestination(folder, fileName) {
  const parsed = path.parse(fileName);
  let candidate = path.join(folder, fileName);
  let counter = 2;
  while (fs.existsSync(candidate)) {
    candidate = path.join(folder, `${parsed.name} ${counter}${parsed.ext}`);
    counter += 1;
  }
  return candidate;
}

async function moveFile(source, destination) {
  try {
    await fsp.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fsp.copyFile(source, destination);
    await fsp.unlink(source);
  }
}

function isTrashPath(filePath) {
  return normalizedFsPath(filePath).split(path.sep)
    .some((part) => ['.Trash', '.Trashes', '$RECYCLE.BIN'].includes(part));
}

async function moveDirectory(source, destination) {
  try {
    await fsp.rename(source, destination);
  } catch (error) {
    if (error.code !== 'EXDEV') throw error;
    await fsp.cp(source, destination, { recursive: true, errorOnExist: true, force: false });
    await fsp.rm(source, { recursive: true, force: false });
  }
}

function watchedRootForFile(filePath) {
  const absolute = normalizedFsPath(filePath);
  return [...db.settings.watchedFolders]
    .sort((a, b) => normalizedFsPath(b).length - normalizedFsPath(a).length)
    .find((folder) => {
      const relative = path.relative(normalizedFsPath(folder), absolute);
      return !relative.startsWith('..') && !path.isAbsolute(relative);
    });
}

function normalizeCategoryPath(categoryPath) {
  return String(categoryPath || '').split(/[\\/>]+/)
    .map((part) => part.trim().replace(/[:*?"<>|]/g, '-').normalize('NFC')).filter(Boolean).join('/');
}

function categoryFolderPath(categoryPath) {
  const normalized = normalizeCategoryPath(categoryPath);
  const matchingSound = db.sounds.find((sound) => {
    const soundCategory = sound.categoryPath || sound.category;
    return soundCategory === normalized || soundCategory?.startsWith(`${normalized}/`);
  });
  const root = (matchingSound && watchedRootForFile(matchingSound.path)) || db.settings.watchedFolders[0];
  if (!root) return null;
  if (!normalized || normalized === '미분류') return path.resolve(root);
  return path.join(path.resolve(root), ...normalized.split('/'));
}

function categoryPathForFolder(folderPath) {
  const absolute = path.resolve(folderPath);
  for (const categoryPath of db.categories) {
    const candidate = categoryFolderPath(categoryPath);
    if (candidate && normalizedFsPath(candidate) === normalizedFsPath(absolute)) return categoryPath;
  }
  return null;
}

function updateSoundsForCategoryMove(sourceCategory, destinationCategory, sourceFolder, destinationFolder) {
  const idChanges = {};
  for (const sound of db.sounds) {
    const currentCategory = sound.categoryPath || sound.category;
    if (currentCategory !== sourceCategory && !currentCategory?.startsWith(`${sourceCategory}/`)) continue;
    const oldId = sound.id;
    const suffix = currentCategory.slice(sourceCategory.length).replace(/^\//, '');
    sound.categoryPath = suffix ? `${destinationCategory}/${suffix}` : destinationCategory;
    sound.category = sound.categoryPath.split('/').pop();
    const relativeFile = path.relative(sourceFolder, sound.path);
    sound.path = path.join(destinationFolder, relativeFile);
    sound.fileName = path.basename(sound.path);
    sound.relativePath = soundRelativePath(sound.path) || sound.relativePath || '';
    idChanges[oldId] = sound.id;
  }
  db.categories = [...new Set(db.categories.map((category) => {
    if (category === sourceCategory) return destinationCategory;
    if (category.startsWith(`${sourceCategory}/`)) return `${destinationCategory}${category.slice(sourceCategory.length)}`;
    return category;
  }))].sort((a, b) => a.localeCompare(b, 'ko'));
  db.categoryOrder = [...new Set((db.categoryOrder || []).map((category) => {
    if (category === sourceCategory) return destinationCategory;
    if (category.startsWith(`${sourceCategory}/`)) return `${destinationCategory}${category.slice(sourceCategory.length)}`;
    return category;
  }))];
  waveformCache.clear();
  return idChanges;
}

async function moveCategoryDirectory(sourceCategory, targetCategory) {
  const source = normalizeCategoryPath(sourceCategory);
  const target = normalizeCategoryPath(targetCategory);
  if (!source || source === '미분류') throw new Error('미분류 루트 폴더는 이동할 수 없습니다.');
  if (target === source || target.startsWith(`${source}/`)) throw new Error('폴더를 자기 자신이나 하위 폴더로 이동할 수 없습니다.');
  const sourceFolder = categoryFolderPath(source);
  const targetFolder = categoryFolderPath(target);
  if (!sourceFolder || !targetFolder || !fs.existsSync(sourceFolder)) throw new Error('이동할 폴더를 찾을 수 없습니다.');
  await fsp.mkdir(targetFolder, { recursive: true });
  const destinationFolder = path.join(targetFolder, path.basename(sourceFolder));
  if (path.resolve(destinationFolder) === path.resolve(sourceFolder)) return librarySnapshot();
  if (fs.existsSync(destinationFolder)) throw new Error('대상 폴더에 같은 이름의 폴더가 이미 있습니다.');
  const destinationCategory = target === '미분류'
    ? path.basename(sourceFolder)
    : `${target}/${path.basename(sourceFolder)}`;
  const idChanges = await whilePathsChange(async () => {
    await moveFile(sourceFolder, destinationFolder);
    return updateSoundsForCategoryMove(source, destinationCategory, sourceFolder, destinationFolder);
  });
  await saveDb();
  refreshFolderWatchers();
  return { ...librarySnapshot(), idChanges, categoryMove: { from: source, to: destinationCategory } };
}

async function moveFileIntoCategory(filePath, categoryPath) {
  if (isTemporaryClipPath(filePath)) {
    throw new Error('Resolve 전송용 임시 구간은 라이브러리로 이동할 수 없습니다. “선택 구간 파일 만들기”를 이용해 주세요.');
  }
  const folder = categoryFolderPath(categoryPath);
  if (!folder) throw new Error('대상 카테고리 폴더를 찾을 수 없습니다.');
  await fsp.mkdir(folder, { recursive: true });
  const destination = uniqueDestination(folder, path.basename(filePath));
  await moveFile(filePath, destination);
  return destination;
}

async function moveSoundToFolder(sound, folder, categoryPath, { save = true } = {}) {
  const folderStat = await fsp.stat(folder).catch(() => null);
  if (!folderStat?.isDirectory()) throw new Error('선택한 카테고리 폴더가 존재하지 않습니다. 기존 폴더를 선택해 주세요.');
  const destination = path.resolve(path.dirname(sound.path)) === path.resolve(folder)
    ? sound.path
    : uniqueDestination(folder, sound.fileName);
  const oldId = sound.id;
  const stat = await whilePathsChange(async () => {
    if (path.resolve(sound.path) !== path.resolve(destination)) await moveFile(sound.path, destination);
    const destinationStat = await fsp.stat(destination);
    sound.path = destination;
    return destinationStat;
  });
  sound.fileName = path.basename(destination);
  sound.relativePath = soundRelativePath(destination) || sound.relativePath || '';
  sound.categoryPath = categoryPath || inferCategoryPath(destination);
  sound.category = sound.categoryPath.split('/').filter(Boolean).pop() || inferCategory(destination);
  sound.modifiedAt = stat.mtimeMs;
  sound.size = stat.size;
  waveformCache.clear();
  db.categories = [...new Set([...db.categories, sound.categoryPath].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  if (save) await saveDb();
  return { ...librarySnapshot(), moved: { oldId, id: sound.id, path: destination } };
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', (error) => {
      // 스트림을 닫지 않으면 읽기 오류가 난 파일마다 열린 핸들이 남는다.
      stream.destroy();
      reject(error);
    });
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function createWindow() {
  const appPage = path.join(__dirname, 'index.html');
  const appPageUrl = pathToFileURL(appPage).href;
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1040,
    minHeight: 680,
    titleBarStyle: 'hiddenInset',
    backgroundColor: '#101114',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow.webContents.on('will-navigate', (event, navigationUrl) => {
    if (navigationUrl === appPageUrl || navigationUrl.startsWith(`${appPageUrl}#`)) return;
    event.preventDefault();
  });
  await mainWindow.loadFile(appPage);
  mainWindow.on('focus', () => {
    if (Date.now() - lastFullScanAt > 5 * 60 * 1000) scheduleAutoRescan('window-focus');
  });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (shortcutCapture) return;
    if (input.type !== 'keyDown' || input.isAutoRepeat) return;
    const shortcut = normalizedShortcutFromInput(input);
    if (shortcut === 'Space' || shortcut === 'Enter') return;
    if (!Object.values(db.settings.shortcuts).includes(shortcut)) return;
    event.preventDefault();
    mainWindow.webContents.send('shortcut-triggered', shortcut);
  });
}

// 이 앱은 Apple 인증서 없이 ad-hoc 서명으로 배포한다. Squirrel.Mac(electron-updater)은
// 서명된 앱만 갱신하므로, GitHub 릴리스의 zip 을 직접 받아 번들을 바꿔 끼운다.
// 결정 로직은 self-update.js 에 있고, 여기서는 파일을 받고 풀고 교체 스크립트를 띄운다.
async function configureAutoUpdates() {
  const bundlePath = SelfUpdate.bundlePathFromExecutable(app.getPath('exe'));
  const writable = bundlePath
    ? await fsp.access(path.dirname(bundlePath), fs.constants.W_OK).then(() => true, () => false)
    : false;
  selfUpdateBlocker = SelfUpdate.selfUpdateBlocker({
    platform: process.platform,
    packaged: app.isPackaged,
    bundlePath,
    writable
  });
  automaticUpdaterAvailable = !selfUpdateBlocker;
  publishUpdateStatus({});
  if (!app.isPackaged) return;
  if (automaticUpdaterAvailable) await removeUpdateLeftovers(bundlePath);
  const checkForUpdates = () => checkForApplicationUpdate({ automatic: true }).catch((error) => {
    console.error('Could not check for updates:', error.message);
  });
  updateStartupTimer = setTimeout(checkForUpdates, 12000);
  updateCheckTimer = setInterval(checkForUpdates, 4 * 60 * 60 * 1000);
}

// 지난 교체가 중간에 끊겼을 때 앱 옆에 남는 준비 폴더와 이전 번들을 지운다.
async function removeUpdateLeftovers(bundlePath) {
  const parent = path.dirname(bundlePath);
  const bundleName = path.basename(bundlePath);
  const entries = await fsp.readdir(parent).catch(() => []);
  for (const name of entries) {
    if (!SelfUpdate.isUpdateLeftover(name, bundleName)) continue;
    await fsp.rm(path.join(parent, name), { recursive: true, force: true }).catch(() => {});
  }
}

function fetchRelease(url, { signal } = {}) {
  return fetch(url, {
    headers: { 'User-Agent': 'Sound-Shelf-Updater' },
    signal: signal || AbortSignal.timeout(15000)
  });
}

// 파일을 받으면서 sha512 를 같이 계산한다. 진행률은 퍼센트가 바뀔 때만 알린다.
// 사운드 팩은 공개 체크섬이 sha256(hex)이라 알고리즘·인코딩을 바꿀 수 있게 둔다.
async function downloadToFile(url, destination, expectedSize, onProgress, { algorithm = 'sha512', encoding = 'base64', idleMs = 60 * 1000 } = {}) {
  // 연결이 살아 있는 채 데이터만 멈추면 전체 제한(30분)까지 아무 말 없이 기다리게 된다.
  // idleMs 동안 한 바이트도 오지 않으면 끊고 알린다.
  const stalled = new AbortController();
  let idleTimer = null;
  let source = null;
  const armIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const reason = new Error(`다운로드가 ${Math.round(idleMs / 1000)}초 동안 멈췄습니다.`);
      stalled.abort(reason);
      // 본문 스트림이 abort 신호를 따르지 않아도 파이프라인이 끝나도록 직접 끊는다.
      source?.destroy(reason);
    }, idleMs);
  };
  armIdle();
  try {
    const response = await fetchRelease(url, { signal: AbortSignal.any([stalled.signal, AbortSignal.timeout(30 * 60 * 1000)]) });
    if (!response.ok || !response.body) throw new Error(`다운로드 응답 ${response.status}`);
    const declared = Number(response.headers.get('content-length')) || 0;
    const total = declared || expectedSize || 0;
    const hash = crypto.createHash(algorithm);
    let received = 0;
    let lastPercent = -1;
    source = Readable.fromWeb(response.body);
    source.on('data', (chunk) => {
      armIdle();
      hash.update(chunk);
      received += chunk.length;
      const percent = total ? Math.min(99, Math.floor((received / total) * 100)) : 0;
      if (percent !== lastPercent) {
        lastPercent = percent;
        onProgress(percent);
      }
    });
    await pipeline(source, fs.createWriteStream(destination));
    if (declared && received !== declared) throw new Error(`다운로드가 중간에 끊겼습니다 (${received}/${declared}바이트).`);
    return hash.digest(encoding);
  } catch (error) {
    if (stalled.signal.aborted) throw stalled.signal.reason;
    throw error;
  } finally {
    clearTimeout(idleTimer);
  }
}

async function bundleVersion(bundlePath) {
  const { stdout } = await execFileAsync('/usr/libexec/PlistBuddy', [
    '-c', 'Print CFBundleShortVersionString', path.join(bundlePath, 'Contents', 'Info.plist')
  ]);
  return stdout.trim();
}

// zip 을 받아 체크섬을 맞춰 보고, 앱 옆 준비 폴더에 풀어 둔다. 교체는 하지 않는다.
async function downloadAndStageUpdate(release) {
  const bundlePath = SelfUpdate.bundlePathFromExecutable(app.getPath('exe'));
  const stagingDir = SelfUpdate.stagingDirectory(bundlePath, release.version);
  const downloadDir = path.join(app.getPath('userData'), 'updates');
  const zipPath = path.join(downloadDir, release.zip.name);
  const progress = (percent, message) => publishUpdateStatus({
    phase: 'downloading',
    latestVersion: release.version,
    message,
    progress: percent
  });
  updateDownloadRunning = true;
  try {
    progress(0, `새 버전 ${release.version}을 다운로드하고 있습니다. 0%`);
    let expectedChecksum = null;
    if (release.manifest) {
      const response = await fetchRelease(release.manifest.url);
      if (!response.ok) throw new Error(`릴리스 정보 응답 ${response.status}`);
      const manifest = SelfUpdate.parseUpdateManifest(await response.text());
      expectedChecksum = SelfUpdate.manifestChecksum(manifest, release.zip.name);
    }
    await fsp.rm(downloadDir, { recursive: true, force: true });
    await fsp.mkdir(downloadDir, { recursive: true });
    const checksum = await downloadToFile(release.zip.url, zipPath, release.zip.size, (percent) => {
      progress(percent, `새 버전 ${release.version}을 다운로드하고 있습니다. ${percent}%`);
    });
    if (expectedChecksum && checksum !== expectedChecksum) {
      throw new Error('내려받은 파일이 릴리스 정보의 체크섬과 다릅니다.');
    }
    progress(100, '내려받은 앱의 압축을 풀고 있습니다.');
    await fsp.rm(stagingDir, { recursive: true, force: true });
    await fsp.mkdir(stagingDir, { recursive: true });
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, stagingDir]);
    const bundleName = path.basename(bundlePath);
    const extracted = (await fsp.readdir(stagingDir)).filter((name) => name.endsWith('.app'));
    const newBundleName = extracted.includes(bundleName) ? bundleName : extracted[0];
    if (!newBundleName) throw new Error('내려받은 파일 안에 앱 번들이 없습니다.');
    const newBundle = path.join(stagingDir, newBundleName);
    const version = await bundleVersion(newBundle).catch(() => '');
    if (version !== release.version) {
      throw new Error(`내려받은 앱 버전(${version || '?'})이 릴리스 버전(${release.version})과 다릅니다.`);
    }
    // 인터넷에서 받은 파일 표식이 남으면 무서명 앱은 첫 실행에서 막힌다.
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', newBundle]).catch(() => {});
    await fsp.rm(downloadDir, { recursive: true, force: true });
    stagedUpdate = { version: release.version, bundlePath: newBundle, stagingDir };
    logUpdate(`staged ${release.version} at ${newBundle}`);
    publishUpdateStatus({
      phase: 'downloaded',
      latestVersion: release.version,
      message: '업데이트 준비가 끝났습니다. 재시작하면 새 버전이 적용됩니다.',
      progress: 100
    });
  } catch (error) {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
    await fsp.rm(downloadDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  } finally {
    updateDownloadRunning = false;
  }
}

// 교체 과정은 앱이 끝난 뒤 밖에서 일어나 콘솔로는 볼 수 없다. 로그 파일에 남긴다.
function updateLogPath() {
  const logFile = path.join(app.getPath('logs'), 'self-update.log');
  try { fs.mkdirSync(path.dirname(logFile), { recursive: true }); } catch { /* 로그는 없어도 된다 */ }
  return logFile;
}

function logUpdate(message) {
  try { fs.appendFileSync(updateLogPath(), `${new Date().toISOString()} ${message}\n`); } catch { /* 로그는 없어도 된다 */ }
}

// 준비된 번들로 바꿔 끼우는 스크립트를 앱 밖에서 띄운다. 앱 프로세스가 끝난 뒤 실행된다.
function scheduleBundleSwap({ relaunch }) {
  if (!stagedUpdate || updateApplyScheduled) {
    if (stagedUpdate) logUpdate(`swap already scheduled (relaunch=${relaunch})`);
    return false;
  }
  const bundlePath = SelfUpdate.bundlePathFromExecutable(app.getPath('exe'));
  if (!bundlePath) return false;
  const args = SelfUpdate.swapScriptArguments({
    pid: process.pid,
    bundlePath,
    stagedBundlePath: stagedUpdate.bundlePath,
    relaunch,
    logFile: updateLogPath()
  });
  logUpdate(`scheduling swap relaunch=${relaunch} pid=${process.pid} staged=${stagedUpdate.bundlePath}`);
  const child = spawn('/bin/sh', ['-c', SelfUpdate.SWAP_SCRIPT, ...args], { detached: true, stdio: 'ignore' });
  child.on('error', (error) => logUpdate(`swap spawn error: ${error.message}`));
  child.unref();
  updateApplyScheduled = true;
  logUpdate(`swap child pid=${child.pid}`);
  return true;
}

function installStagedUpdate() {
  if (!stagedUpdate) throw new Error('아직 설치할 업데이트가 준비되지 않았습니다.');
  if (!scheduleBundleSwap({ relaunch: true }) && !updateApplyScheduled) {
    throw new Error('업데이트 교체를 시작하지 못했습니다.');
  }
  publishUpdateStatus({ phase: 'installing', message: '앱을 재시작해 업데이트를 적용합니다.' });
  setTimeout(() => app.quit(), 120);
  return currentUpdateStatus();
}

async function offerUpdateRestart(version) {
  if (updateDialogShown || !stagedUpdate) return;
  updateDialogShown = true;
  const options = {
    type: 'info',
    buttons: ['재시작하고 업데이트', '나중에'],
    defaultId: 0,
    cancelId: 1,
    title: 'Sound Shelf 업데이트 준비 완료',
    message: `새 버전 ${version}을 다운로드했습니다.`,
    detail: '지금 재시작하면 업데이트가 적용됩니다. 나중에 선택하면 앱을 종료할 때 자동으로 적용됩니다.'
  };
  const result = mainWindow && !mainWindow.isDestroyed()
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (result.response === 0) installStagedUpdate();
  else updateDialogShown = false;
}

function compareVersions(first, second) {
  const normalize = (value) => {
    const cleaned = String(value || '').trim().replace(/^v/i, '');
    const [core = '0', prerelease = ''] = cleaned.split('-', 2);
    return {
      numbers: core.split('.').slice(0, 4).map((part) => Number.parseInt(part, 10) || 0),
      prerelease
    };
  };
  const left = normalize(first);
  const right = normalize(second);
  const width = Math.max(left.numbers.length, right.numbers.length, 3);
  for (let index = 0; index < width; index += 1) {
    const difference = (left.numbers[index] || 0) - (right.numbers[index] || 0);
    if (difference) return difference > 0 ? 1 : -1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (!left.prerelease) return 1;
  if (!right.prerelease) return -1;
  return left.prerelease.localeCompare(right.prerelease, undefined, { numeric: true });
}

function currentUpdateStatus() {
  return {
    ...updateStatus,
    currentVersion: app.getVersion(),
    automatic: automaticUpdaterAvailable
  };
}

function publishUpdateStatus(patch = {}) {
  updateStatus = { ...updateStatus, ...patch, currentVersion: app.getVersion() };
  const status = currentUpdateStatus();
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update-status', status);
  return status;
}

async function latestGitHubRelease() {
  const response = await fetch(GITHUB_LATEST_RELEASE_API, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Sound-Shelf-Updater',
      'X-GitHub-Api-Version': '2022-11-28'
    },
    signal: AbortSignal.timeout(15000)
  });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GitHub 응답 ${response.status}`);
  const release = await response.json();
  const picked = SelfUpdate.pickReleaseAssets(release, { arch: process.arch });
  return { ...picked, url: picked.url || GITHUB_RELEASES_URL };
}

async function checkForApplicationUpdate({ automatic = false } = {}) {
  if (updateDownloadRunning) return currentUpdateStatus();
  publishUpdateStatus({
    phase: 'checking',
    message: 'GitHub에서 최신 버전을 확인하고 있습니다.',
    progress: 0
  });
  try {
    const release = await latestGitHubRelease();
    if (!release?.version) {
      return publishUpdateStatus({
        phase: 'no-release',
        latestVersion: '',
        message: 'GitHub에 아직 공개된 배포 버전이 없습니다.',
        releaseUrl: GITHUB_RELEASES_URL,
        progress: 0
      });
    }
    const patch = { latestVersion: release.version, releaseUrl: release.url };
    if (compareVersions(release.version, app.getVersion()) <= 0) {
      return publishUpdateStatus({
        ...patch,
        phase: 'current',
        message: `현재 최신 버전 ${app.getVersion()}을 사용하고 있습니다.`,
        progress: 100
      });
    }
    if (stagedUpdate?.version === release.version) {
      const status = publishUpdateStatus({
        ...patch,
        phase: 'downloaded',
        message: '업데이트 준비가 끝났습니다. 재시작하면 새 버전이 적용됩니다.',
        progress: 100
      });
      if (automatic) await offerUpdateRestart(release.version);
      return status;
    }
    if (!automaticUpdaterAvailable || !release.zip) {
      const reason = release.zip ? selfUpdateBlocker : '릴리스에 설치용 zip 파일이 없습니다.';
      return publishUpdateStatus({
        ...patch,
        phase: 'manual-available',
        message: `새 버전 ${release.version}이 있습니다. ${reason} GitHub에서 내려받아 설치할 수 있습니다.`,
        progress: 0
      });
    }
    await downloadAndStageUpdate(release);
    if (automatic) await offerUpdateRestart(release.version);
    return currentUpdateStatus();
  } catch (error) {
    console.error('Update check failed:', error.message);
    return publishUpdateStatus({
      phase: 'error',
      message: `업데이트를 완료하지 못했습니다: ${error.message}`,
      progress: 0
    });
  }
}

if (singleInstanceLock) app.whenReady().then(async () => {
  // Show the window immediately; the vault scan (potentially slow on cloud
  // storage like Google Drive) runs afterwards and pushes 'library-updated'.
  await createWindow();
  beginMotionStudioPick(process.argv);
  configureAutoUpdates().catch((error) => console.error('Update setup failed:', error));
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
  try {
    await loadDb();
    await pruneWaveformDiskCache();
    await pruneTemporaryClips();
    await pruneYouTubeTemporaryFiles();
  } catch (error) {
    console.error('Startup library load failed:', error);
  } finally {
    startupLoading = false;
    refreshFolderWatchers();
    startSyncPolling();
    mainWindow?.webContents.send('library-updated', { ...librarySnapshot(), updateReason: 'startup' });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

let quitFlushDone = false;
let exitingForUpdate = false;
app.on('before-quit', (event) => {
  clearTimeout(updateStartupTimer);
  clearInterval(updateCheckTimer);
  // "나중에"를 골랐거나 그냥 종료해도 준비된 업데이트는 이때 적용한다. 재실행은 하지 않는다.
  try { scheduleBundleSwap({ relaunch: false }); } catch (error) { console.error('Update swap failed:', error); }
  stopSyncPolling();
  clearTimeout(watcherTimer);
  // 15분짜리 유튜브 다운로드가 돌고 있으면 앱을 꺼도 백그라운드에 남는다.
  for (const child of activeChildProcesses) killProcessTree(child);
  activeChildProcesses.clear();
  for (const watcher of folderWatchers.values()) watcher.close();
  folderWatchers.clear();
  // 대기 중인 디바운스 저장이 있거나 저장·배치가 진행 중이면 종료를 한 번 미루고
  // 마무리를 기다린다(최대 3초). 마지막 편집이 파일에 닿기 전에 죽는 것을 막는다.
  if (!quitFlushDone && (saveTimer || localMutations > 0)) {
    event.preventDefault();
    quitFlushDone = true;
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = null;
      saveDb().catch(console.error).finally(() => { localMutations -= 1; });
    }
    const deadline = Date.now() + 3000;
    const wait = setInterval(() => {
      if (localMutations <= 0 || Date.now() >= deadline) {
        clearInterval(wait);
        app.quit();
      }
    }, 50);
    return;
  }
  vaultStorage?.close();
  // 업데이트 교체가 예약돼 있으면 Node 정리 단계를 기다리지 않고 바로 끝낸다. 볼트(Google
  // Drive)의 파일 작업 하나가 응답하지 않으면 정리가 끝나지 않아 교체가 미뤄진다. 저장은
  // 위에서 이미 마쳤다.
  if (updateApplyScheduled && !exitingForUpdate) {
    exitingForUpdate = true;
    event.preventDefault();
    logUpdate('exiting immediately so the swap can proceed');
    setTimeout(() => process.exit(0), 150);
  }
});

ipcMain.handle('library:get', () => librarySnapshot());

// 팩 sounds.json 의 설명·용도·피할 곳·팩 태그를 고친다. 팩 파일 자체를 다시 쓰고(들여쓰기 유지),
// 그 사이 다른 곳에서 바뀐 파일은 덮어쓰지 않는다.
ipcMain.handle('pack:update', async (_event, { id, edits } = {}) => {
  const sound = db.sounds.find((candidate) => candidate.id === id);
  if (!sound) throw new Error('사운드를 찾지 못했습니다.');
  const entry = packIndex.lookup(sound.path);
  if (!entry) throw new Error('이 사운드는 팩 sounds.json 에 없습니다.');
  const read = await readPackFile(entry.packFile);
  const next = applyPackEdits(read.json, { index: entry.index, file: entry.file }, edits);
  await writePackFile(entry.packFile, next, { originalText: read.text, expectedMtimeMs: read.mtimeMs });
  await refreshPackIndex();
  return publicSound(sound);
});

ipcMain.handle('pack:vocab', () => ({
  roles: PACK_ROLES, intensities: PACK_INTENSITIES, syncMeets: PACK_SYNC_MEETS, claudeAvailable: Boolean(findClaude())
}));

// ---- 사운드 팩 받기 (설정) ----
// 목록의 팩을 내려받아 `<볼트>/사운드 팩/<팩>` 에 넣고 라이브러리에 등록한다. 받기·풀기·다듬기는 이 Mac 의
// 임시 폴더에서 끝낸 뒤 완성된 폴더만 볼트로 옮긴다 — 볼트가 Google Drive 에 있어도 반쯤 풀린 파일이
// 동기화되지 않게. 한 번에 한 팩만 받는다.
let activePackInstall = null;

function publishPackProgress(payload) {
  mainWindow?.webContents.send('pack-progress', payload);
}

async function installedPackIds(root) {
  const ids = new Set();
  if (!root) return ids;
  for (const pack of SoundPacks.PACKS) {
    const marker = path.join(SoundPacks.packFolderPath(root, pack), SoundPacks.PACK_MARKER_FILE);
    if (fs.existsSync(marker)) ids.add(pack.id);
  }
  return ids;
}

async function soundPackCatalog() {
  const root = activeVaultRoot();
  const presentPackNames = new Set([...packIndex.packs.values()].map(({ pack }) => pack?.packName).filter(Boolean));
  return {
    vaultOpen: Boolean(root),
    packs: SoundPacks.publicCatalog({ installedIds: await installedPackIds(root), presentPackNames, activeId: activePackInstall })
  };
}

async function fetchJson(url) {
  const response = await fetchRelease(url, { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error(`팩 정보 응답 ${response.status} (${url})`);
  return response.json();
}

async function sha256OfFile(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

// GitHub 압축 파일: 맨 위 폴더 하나를 팩 폴더로 쓴다. sound-sfx 는 폴더 이름의 영어 부분만 남긴다.
async function prepareGithubArchivePack(pack, extractDir) {
  const top = SoundPacks.archiveRoot(await fsp.readdir(extractDir));
  if (!top) throw new Error('내려받은 압축 파일의 구조가 예상과 다릅니다.');
  const packDir = path.join(extractDir, top);
  if (!fs.existsSync(path.join(packDir, 'sounds.json'))) throw new Error('내려받은 팩에 sounds.json 이 없습니다.');
  if (pack.source.englishFolders) {
    const renames = new Map();
    for (const entry of await fsp.readdir(packDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const original = entry.name.normalize('NFC');
      const renamed = SoundPacks.englishFolderName(original);
      if (renamed === original || fs.existsSync(path.join(packDir, renamed))) continue;
      await fsp.rename(path.join(packDir, entry.name), path.join(packDir, renamed));
      renames.set(original, renamed);
    }
    if (renames.size) {
      const read = await readPackFile(path.join(packDir, 'sounds.json'));
      await fsp.writeFile(path.join(packDir, 'sounds.json'), `${JSON.stringify(SoundPacks.renameTopFolders(read.json, renames), null, 2)}\n`, 'utf8');
    }
  }
  return packDir;
}

// Oculus 팩: 평평하게 든 WAV 를 SHA256SUMS 로 확인하고, index/*.json 으로 sounds.json 을 만들며
// UCS 카테고리 폴더로 나눠 넣는다.
// 압축 안의 SHA256SUMS 로 파일을 하나씩 확인한다 (Meta Open Sound 릴리스 공통).
async function verifyPackSums(pack, packDir) {
  const sumsPath = path.join(packDir, 'SHA256SUMS');
  if (!fs.existsSync(sumsPath)) throw new Error('내려받은 팩에 SHA256SUMS 가 없습니다.');
  const sums = SoundPacks.parseSha256Sums(await fsp.readFile(sumsPath, 'utf8'));
  let checked = 0;
  for (const [file, expected] of sums) {
    const filePath = path.join(packDir, file);
    if (path.relative(packDir, filePath).startsWith('..')) continue;
    if (!fs.existsSync(filePath)) throw new Error(`팩 파일이 빠졌습니다: ${file}`);
    if (await sha256OfFile(filePath) !== expected) throw new Error(`팩 파일이 손상됐습니다: ${file}`);
    checked += 1;
    if (checked % 50 === 0) publishPackProgress({ id: pack.id, phase: 'verify', percent: Math.floor((checked / sums.size) * 100), message: `파일 확인 중 ${checked}/${sums.size}` });
  }
}

// Meta 악기 팩: 파일 이름(음·줄·세기)으로 sounds.json 을 만든다. SFZ 가 같은 폴더를 가리키므로 파일은 옮기지 않는다.
async function prepareMetaInstrumentPack(pack, extractDir) {
  await verifyPackSums(pack, extractDir);
  const wavs = (await fsp.readdir(extractDir)).filter((name) => name.toLowerCase().endsWith('.wav')).sort();
  if (!wavs.length) throw new Error('내려받은 팩에 WAV 파일이 없습니다.');
  const json = SoundPacks.metaInstrumentSoundsJson(pack, wavs);
  await fsp.writeFile(path.join(extractDir, 'sounds.json'), `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return extractDir;
}

async function prepareOculusPack(pack, extractDir) {
  const packDir = extractDir;
  await verifyPackSums(pack, packDir);
  publishPackProgress({ id: pack.id, phase: 'metadata', percent: 0, message: '소리 설명(index)을 받는 중' });
  const indexes = [];
  for (const category of pack.source.categories) indexes.push(await fetchJson(`${pack.source.indexBase}${category}.json`));
  const { json, layout } = SoundPacks.oculusSoundsJson(indexes, { attribution: pack.attribution });
  for (const [file, relative] of layout) {
    const from = path.join(packDir, file);
    if (!fs.existsSync(from)) continue;
    const to = path.join(packDir, ...relative.split('/'));
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.rename(from, to);
  }
  // index 에 없는 WAV 가 있으면 sounds.json 없이 '기타' 폴더에 둔다(라이브러리에는 그대로 등록된다).
  for (const entry of await fsp.readdir(packDir, { withFileTypes: true })) {
    if (entry.isFile() && AUDIO_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      await fsp.mkdir(path.join(packDir, '기타'), { recursive: true });
      await fsp.rename(path.join(packDir, entry.name), path.join(packDir, '기타', entry.name));
    }
  }
  await fsp.writeFile(path.join(packDir, 'sounds.json'), `${JSON.stringify(json, null, 2)}\n`, 'utf8');
  return packDir;
}

async function installSoundPack(id) {
  const pack = SoundPacks.findPack(id);
  if (!pack) throw new Error('목록에 없는 팩입니다.');
  if (pack.source.type === 'manual') throw new Error('이 팩은 공식 페이지에서 받은 뒤 "받은 파일 가져오기"로 넣어 주세요.');
  if (activePackInstall) throw new Error('다른 팩을 받는 중입니다. 끝난 뒤 다시 눌러 주세요.');
  const root = activeVaultRoot();
  if (!root) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  const target = SoundPacks.packFolderPath(root, pack);
  if (fs.existsSync(target)) throw new Error(`이미 "${SoundPacks.PACK_PARENT_FOLDER}/${pack.folder}" 폴더가 있습니다. 지운 뒤 다시 받아 주세요.`);

  const workDir = path.join(app.getPath('userData'), 'pack-downloads', `${pack.id}-${crypto.randomUUID()}`);
  activePackInstall = pack.id;
  try {
    // 압축 파일 + 풀린 파일 + 볼트로 옮길 복사본까지 넉넉히 본다.
    const needed = pack.approxBytes * 3;
    for (const where of [app.getPath('userData'), root]) {
      const stat = await fsp.statfs(where).catch(() => null);
      if (stat && stat.bavail * stat.bsize < needed) {
        throw new Error(`저장 공간이 부족합니다. ${Math.ceil(needed / 1024 / 1024)}MB 정도 비워 주세요 (${where}).`);
      }
    }
    await fsp.mkdir(workDir, { recursive: true });
    const zipPath = path.join(workDir, 'pack.zip');
    publishPackProgress({ id: pack.id, phase: 'download', percent: 0, message: `${pack.name} 내려받는 중 0%` });
    // 큰 파일은 중간에 멈추거나 끊기는 일이 있어 한 번은 처음부터 다시 받는다.
    let digest;
    for (let attempt = 1; ; attempt += 1) {
      try {
        digest = await downloadToFile(SoundPacks.downloadUrlOf(pack), zipPath, pack.source.bytes || pack.approxBytes, (percent) => {
          publishPackProgress({ id: pack.id, phase: 'download', percent, message: `${pack.name} 내려받는 중 ${percent}%${attempt > 1 ? ' (다시 받는 중)' : ''}` });
        }, { algorithm: 'sha256', encoding: 'hex' });
        if (pack.source.sha256 && digest !== pack.source.sha256) throw new Error('내려받은 파일의 체크섬이 맞지 않습니다.');
        break;
      } catch (error) {
        await fsp.rm(zipPath, { force: true });
        if (attempt >= 2) throw new Error(`${error.message} 잠시 뒤 다시 눌러 주세요.`);
        publishPackProgress({ id: pack.id, phase: 'download', percent: 0, message: `${error.message} 다시 받는 중…` });
      }
    }

    publishPackProgress({ id: pack.id, phase: 'extract', percent: 100, message: '압축을 푸는 중' });
    const extractDir = path.join(workDir, 'extract');
    await fsp.mkdir(extractDir, { recursive: true });
    await execFileAsync('/usr/bin/ditto', ['-x', '-k', zipPath, extractDir]);
    await fsp.rm(zipPath, { force: true });

    const prepare = { oculus: prepareOculusPack, 'meta-instrument': prepareMetaInstrumentPack }[pack.source.type] || prepareGithubArchivePack;
    const packDir = await prepare(pack, extractDir);
    for (const name of await fsp.readdir(packDir)) {
      if (name.startsWith('.')) await fsp.rm(path.join(packDir, name), { recursive: true, force: true });
    }
    await fsp.writeFile(path.join(packDir, SoundPacks.PACK_MARKER_FILE), `${JSON.stringify(SoundPacks.markerOf(pack), null, 2)}\n`, 'utf8');
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', packDir]).catch(() => {});

    publishPackProgress({ id: pack.id, phase: 'register', percent: 100, message: '볼트로 옮기고 등록하는 중' });
    return await withLocalMutation(async () => {
      if (fs.existsSync(target)) throw new Error(`이미 "${SoundPacks.PACK_PARENT_FOLDER}/${pack.folder}" 폴더가 있습니다.`);
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await moveDirectory(packDir, target);
      refreshFolderWatchers();
      const result = await indexFiles(await walkAudioFiles(target), { allowRestore: true });
      await refreshPackIndex();
      return { ...result, installedPack: { id: pack.id, name: pack.name, folder: `${SoundPacks.PACK_PARENT_FOLDER}/${pack.folder}` } };
    });
  } finally {
    activePackInstall = null;
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    publishPackProgress({ id: pack.id, phase: 'done' });
  }
}

// 자동으로 받을 수 없는 팩(Sonniss·BBC): 사람이 공식 페이지에서 받은 zip·오디오 파일·폴더를 골라
// `<볼트>/사운드 팩/<팩>` 에 풀어 모은다. 여러 번 나눠 가져와도 같은 폴더에 합친다 (이름이 겹치면 번호를 붙인다).
// 원본 zip·파일은 건드리지 않는다 (Sonniss 조각을 다시 풀 일이 있을 수 있다).
async function importManualPackFiles(pack, selectedPaths) {
  const root = activeVaultRoot();
  if (!root) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  const target = SoundPacks.packFolderPath(root, pack);
  const workDir = path.join(app.getPath('userData'), 'pack-downloads', `${pack.id}-${crypto.randomUUID()}`);
  activePackInstall = pack.id;
  const skipped = [];
  try {
    const staged = path.join(workDir, 'staged');
    await fsp.mkdir(staged, { recursive: true });
    let index = 0;
    for (const selected of selectedPaths) {
      index += 1;
      const name = path.basename(selected);
      const stat = await fsp.stat(selected).catch(() => null);
      publishPackProgress({ id: pack.id, phase: 'extract', percent: Math.floor((index / selectedPaths.length) * 100), message: `${index}/${selectedPaths.length} · ${name}` });
      if (!stat) { skipped.push(name); continue; }
      if (stat.isDirectory()) {
        await fsp.cp(selected, uniqueDestination(staged, name), { recursive: true, errorOnExist: true, force: false });
      } else if (/\.zip$/i.test(name)) {
        const extractDir = path.join(workDir, `extract-${index}`);
        await fsp.mkdir(extractDir, { recursive: true });
        try {
          await execFileAsync('/usr/bin/ditto', ['-x', '-k', selected, extractDir]);
        } catch {
          skipped.push(`${name} (압축을 풀지 못함 — 여러 조각으로 된 하나의 압축이면 조각을 모두 같은 폴더에 둔 뒤 Finder 에서 풀고 폴더를 골라 주세요)`);
          continue;
        }
        for (const entry of await fsp.readdir(extractDir)) {
          if (entry === '__MACOSX' || entry.startsWith('.')) continue;
          await mergeInto(path.join(extractDir, entry), path.join(staged, entry));
        }
      } else if (AUDIO_EXTENSIONS.has(path.extname(name).toLowerCase())) {
        await fsp.copyFile(selected, uniqueDestination(staged, name));
      } else {
        skipped.push(name);
      }
    }
    const marker = path.join(staged, SoundPacks.PACK_MARKER_FILE);
    if (!fs.existsSync(path.join(target, SoundPacks.PACK_MARKER_FILE))) {
      await fsp.writeFile(marker, `${JSON.stringify({ ...SoundPacks.markerOf(pack), attribution: pack.attribution || '' }, null, 2)}\n`, 'utf8');
    }
    await execFileAsync('/usr/bin/xattr', ['-dr', 'com.apple.quarantine', staged]).catch(() => {});
    publishPackProgress({ id: pack.id, phase: 'register', percent: 100, message: '볼트로 옮기고 등록하는 중' });
    return await withLocalMutation(async () => {
      await fsp.mkdir(target, { recursive: true });
      const moved = [];
      for (const entry of await fsp.readdir(staged)) {
        const destination = path.join(target, entry);
        await mergeInto(path.join(staged, entry), destination);
        moved.push(destination);
      }
      refreshFolderWatchers();
      const files = [];
      for (const item of moved) {
        const stat = await fsp.stat(item).catch(() => null);
        if (stat?.isDirectory()) files.push(...await walkAudioFiles(item));
        else if (stat?.isFile() && AUDIO_EXTENSIONS.has(path.extname(item).toLowerCase())) files.push(item);
      }
      const result = await indexFiles(files, { allowRestore: true });
      await refreshPackIndex();
      return { ...result, installedPack: { id: pack.id, name: pack.name, folder: `${SoundPacks.PACK_PARENT_FOLDER}/${pack.folder}`, skipped } };
    });
  } finally {
    activePackInstall = null;
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
    publishPackProgress({ id: pack.id, phase: 'done' });
  }
}

async function moveDirectoryOrFile(source, destination) {
  const stat = await fsp.stat(source);
  if (stat.isDirectory()) await moveDirectory(source, destination);
  else await moveFile(source, destination);
}

// 같은 이름 폴더는 합치고, 같은 이름 파일만 번호를 붙여 옮긴다. 여러 조각 zip 이 같은 맨 위 폴더를 쓸 때.
async function mergeInto(source, destination) {
  const sourceStat = await fsp.stat(source);
  const destinationStat = await fsp.stat(destination).catch(() => null);
  if (!destinationStat) return moveDirectoryOrFile(source, destination);
  if (sourceStat.isDirectory() && destinationStat.isDirectory()) {
    for (const entry of await fsp.readdir(source)) await mergeInto(path.join(source, entry), path.join(destination, entry));
    await fsp.rm(source, { recursive: true, force: true });
    return;
  }
  return moveDirectoryOrFile(source, uniqueDestination(path.dirname(destination), path.basename(destination)));
}

ipcMain.handle('packs:import', async (_event, { id } = {}) => {
  const pack = SoundPacks.findPack(id);
  if (!pack || pack.source.type !== 'manual') throw new Error('가져오기를 쓰는 팩이 아닙니다.');
  if (activePackInstall) throw new Error('다른 팩을 받는 중입니다. 끝난 뒤 다시 눌러 주세요.');
  if (!activeVaultRoot()) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  // 파일 선택 창은 기다림이 길 수 있어 withLocalMutation 밖에 둔다.
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `${pack.name}: 받은 zip·오디오 파일 또는 폴더 선택`,
    buttonLabel: '가져오기',
    properties: ['openFile', 'openDirectory', 'multiSelections']
  });
  if (result.canceled || !result.filePaths.length) return null;
  return importManualPackFiles(pack, result.filePaths);
});

ipcMain.handle('packs:list', () => soundPackCatalog());
ipcMain.handle('packs:install', (_event, { id } = {}) => installSoundPack(id));
// 목록에 적어 둔 주소만 연다. 렌더러가 보낸 임의 URL 은 받지 않는다.
ipcMain.handle('packs:open-homepage', async (_event, { id } = {}) => {
  const pack = SoundPacks.findPack(id);
  if (!pack) return false;
  await shell.openExternal(pack.homepage);
  return true;
});

// 폼의 '측정': 들리는 구간·최대 지점·온셋·맞출 지점 제안·레벨. 긴 파일은 앞 2분만 본다.
async function measureSoundFile(filePath) {
  const sampleRate = 16000;
  const { stdout } = await execFileAsync(findMediaTool('ffmpeg'), [
    '-v', 'error', '-t', '120', '-i', filePath, '-map', '0:a:0', '-ac', '1', '-ar', String(sampleRate), '-f', 'f32le', 'pipe:1'
  ], { encoding: null, maxBuffer: 1024 * 1024 * 64, timeout: 60000 });
  const samples = new Float32Array(stdout.buffer, stdout.byteOffset, Math.floor(stdout.length / 4));
  const analysis = analyzeEnvelope(samples, sampleRate);
  // 400ms 보다 짧은 소리도 순간 음량이 나오게 뒤에 무음을 덧붙인다.
  const loudnessRun = await execFileAsync(findMediaTool('ffmpeg'), [
    '-nostats', '-t', '300', '-i', filePath, '-af',
    'apad=pad_dur=0.5,ebur128=peak=true:metadata=1,ametadata=print:key=lavfi.r128.M:file=-', '-f', 'null', '-'
  ], { maxBuffer: 1024 * 1024 * 64, timeout: 120000 }).catch((error) => ({ stdout: error.stdout || '', stderr: error.stderr || '' }));
  const loudness = parseEbur128(`${loudnessRun.stdout || ''}\n${loudnessRun.stderr || ''}`);
  return { analysis, loudness, ...measurementToEntryFields({ analysis, loudness }) };
}

ipcMain.handle('pack:measure', async (_event, { id } = {}) => {
  const sound = db.sounds.find((candidate) => candidate.id === id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('원본 파일을 찾을 수 없습니다.');
  return measureSoundFile(sound.path);
});

// 폼의 '자동 추천': 측정 → 파형·스펙트로그램 그림 → claude -p. 결과는 제안일 뿐 저장하지 않는다.
let suggestRunning = null;
ipcMain.handle('pack:suggest', async (_event, { id, entry, model = 'sonnet' } = {}) => {
  const sound = db.sounds.find((candidate) => candidate.id === id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('원본 파일을 찾을 수 없습니다.');
  const claude = findClaude();
  if (!claude) throw new Error('claude 명령을 찾지 못했습니다. Claude Code 를 설치하고 로그인해 주세요.');
  if (suggestRunning) throw new Error('다른 자동 추천이 진행 중입니다. 끝난 뒤 다시 눌러 주세요.');
  const started = Date.now();
  const workDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sound-shelf-suggest-'));
  try {
    const measured = await measureSoundFile(sound.path);
    const wavePng = path.join(workDir, 'waveform.png');
    const spectrumPng = path.join(workDir, 'spectrogram.png');
    await execFileAsync(findMediaTool('ffmpeg'), ['-v', 'error', '-t', '30', '-i', sound.path, '-filter_complex',
      'aformat=channel_layouts=mono,showwavespic=s=1200x240:colors=white', '-frames:v', '1', wavePng], { timeout: 60000 });
    await execFileAsync(findMediaTool('ffmpeg'), ['-v', 'error', '-t', '30', '-i', sound.path, '-lavfi',
      'aformat=channel_layouts=mono,showspectrumpic=s=1200x400:legend=1:scale=log:fscale=log', '-frames:v', '1', spectrumPng], { timeout: 60000 });
    const root = activeVaultRoot();
    const relativePath = root ? path.relative(root, sound.path) : sound.fileName;
    const measurement = {
      duration: measured.analysis.duration, audible_start: measured.analysis.audibleStart, audible_end: measured.analysis.audibleEnd,
      peak_at: measured.analysis.peakAt, onsets: measured.analysis.onsets.slice(0, 12),
      loudest_moment_lufs: measured.loudness.momentaryMax, true_peak_dbtp: measured.loudness.truePeak, channels: sound.channels
    };
    const prompt = buildSuggestPrompt({ relativePath, entry, measurement, wavePng, spectrumPng });
    const run = new Promise((resolve, reject) => {
      const child = spawn(claude, suggestArgs(prompt, model), { cwd: workDir, env: mediaToolEnvironment(), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('자동 추천이 4분 안에 끝나지 않았습니다.')); }, 240000);
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.stderr.on('data', (chunk) => { err += chunk; });
      child.on('error', (error) => { clearTimeout(timer); reject(error); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(out);
        else reject(new Error(`claude 가 실패했습니다 (${code}): ${(err || out).trim().split('\n').slice(-2).join(' ')}`));
      });
    });
    suggestRunning = run;
    const suggestion = sanitizeSuggestion(extractJsonObject(await run));
    return { suggestion, measured, model, seconds: Math.round((Date.now() - started) / 1000) };
  } finally {
    suggestRunning = null;
    await fsp.rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
});

function packRelativeLabel(packFile) {
  const root = activeVaultRoot();
  const relative = root ? path.relative(path.resolve(root).normalize('NFC'), packFile.normalize('NFC')) : packFile;
  return relative.startsWith('..') ? packFile : relative;
}

// { } 팝업: 그 사운드의 sounds.json 항목 원문. 팩에 없으면 넣을 곳과 새 항목 틀을 준다.
ipcMain.handle('pack:get-entry', async (_event, { id } = {}) => {
  const sound = db.sounds.find((candidate) => candidate.id === id);
  if (!sound) throw new Error('사운드를 찾지 못했습니다.');
  const indexed = packIndex.lookup(sound.path);
  if (indexed) {
    const read = await readPackFile(indexed.packFile);
    return {
      mode: 'edit', entry: packEntryOf(read.json, { index: indexed.index, file: indexed.file }),
      file: indexed.file, index: indexed.index, packFile: packRelativeLabel(indexed.packFile), exists: true, mtimeMs: read.mtimeMs
    };
  }
  const root = activeVaultRoot();
  if (!root || !fs.existsSync(root)) throw new Error('볼트가 연결돼 있지 않습니다.');
  const packFile = nearestPackFile(sound.path, root);
  const exists = fs.existsSync(packFile);
  const mtimeMs = exists ? (await fsp.stat(packFile)).mtimeMs : 0;
  const entry = packTemplateEntry(sound, packFile);
  return { mode: 'add', entry, file: entry.file, index: -1, packFile: packRelativeLabel(packFile), exists, mtimeMs };
});

// { } 팝업 저장. 수정은 그 항목만 바꾸고, 추가는 가까운 sounds.json(없으면 볼트 루트에 새로) 끝에 붙인다.
// 팝업을 연 뒤 다른 곳에서 파일이 바뀌었으면 덮어쓰지 않는다.
ipcMain.handle('pack:save-entry', async (_event, { id, mode, entry, file, index, mtimeMs } = {}) => {
  const sound = db.sounds.find((candidate) => candidate.id === id);
  if (!sound) throw new Error('사운드를 찾지 못했습니다.');
  if (mode === 'edit') {
    const indexed = packIndex.lookup(sound.path);
    if (!indexed) throw new Error('이 사운드는 이제 sounds.json 에 없습니다. 다시 열어 주세요.');
    const read = await readPackFile(indexed.packFile);
    const next = replacePackEntry(read.json, { index, file }, entry);
    await writePackFile(indexed.packFile, next, { originalText: read.text, expectedMtimeMs: mtimeMs });
    await writeCatalogue(indexed.packFile, next).catch((error) => console.error('catalogue.md failed:', error));
  } else if (mode === 'add') {
    const root = activeVaultRoot();
    if (!root) throw new Error('볼트가 연결돼 있지 않습니다.');
    const packFile = nearestPackFile(sound.path, root);
    const expected = packTemplateEntry(sound, packFile).file;
    if (file !== expected) throw new Error('그 사이 넣을 sounds.json 이 바뀌었습니다. 다시 열어 주세요.');
    let next;
    if (fs.existsSync(packFile)) {
      const read = await readPackFile(packFile);
      next = addPackEntry(read.json, entry, expected);
      await writePackFile(packFile, next, { originalText: read.text, expectedMtimeMs: mtimeMs || read.mtimeMs });
    } else {
      next = addPackEntry(null, entry, expected);
      await writePackFile(packFile, next, { originalText: '\n', create: true });
    }
    await writeCatalogue(packFile, next).catch((error) => console.error('catalogue.md failed:', error));
  } else {
    throw new Error('알 수 없는 저장 방식입니다.');
  }
  await refreshPackIndex();
  return publicSound(sound);
});

ipcMain.handle('update:status', () => currentUpdateStatus());

ipcMain.handle('update:check', () => checkForApplicationUpdate());

ipcMain.handle('update:install', () => installStagedUpdate());

ipcMain.handle('update:open-release', async () => {
  // releaseUrl 은 GitHub API 응답에서 그대로 받은 값이다. 스킴을 확인하지 않으면
  // 임의 스킴이 shell.openExternal 로 넘어간다.
  const candidate = String(updateStatus.releaseUrl || '');
  let target = GITHUB_RELEASES_URL;
  try {
    if (new URL(candidate).protocol === 'https:') target = candidate;
  } catch { /* 잘못된 URL 이면 기본 릴리스 페이지를 연다 */ }
  await shell.openExternal(target);
  return true;
});

ipcMain.handle('library:add-files', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '볼트로 이동할 사운드 파일 선택',
    properties: ['openFile', 'multiSelections'],
    filters: IMPORT_FILE_FILTERS
  });
  if (result.canceled) return null;
  if (result.filePaths.some(isTemporaryClipPath)) {
    throw new Error('Resolve 전송용 임시 구간은 라이브러리에 추가되지 않습니다. “선택 구간 파일 만들기” 버튼을 이용해 주세요.');
  }
  const root = activeVaultRoot();
  if (!root) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  // 다이얼로그 대기는 밖에 두고, 파일 이동과 인덱싱만 보호한다.
  return withLocalMutation(async () => {
    const moved = [];
    const report = newImportReport();
    for (const filePath of result.filePaths) {
      if (isVideoFile(filePath)) {
        const folder = relativePathInside(root, filePath) !== null ? path.dirname(filePath) : root;
        const extracted = await extractVideoAudio(filePath, folder, report);
        if (extracted) moved.push(extracted);
      } else if (relativePathInside(root, filePath) !== null) moved.push(filePath);
      else {
        const destination = uniqueDestination(root, path.basename(filePath));
        await moveFile(filePath, destination);
        moved.push(destination);
      }
    }
    return withImportReport(await indexFiles(moved, { allowRestore: true }), report);
  });
});

async function addPathsToLibrary(paths) {
  const files = [];
  const report = newImportReport();
  const root = activeVaultRoot();
  if (!root) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  const uniquePaths = [...new Set(paths || [])];
  if (uniquePaths.some(isTemporaryClipPath)) {
    throw new Error('Resolve 전송용 임시 구간은 라이브러리에 추가되지 않습니다. “선택 구간 파일 만들기” 버튼을 이용해 주세요.');
  }
  for (const itemPath of uniquePaths) {
    const stat = await fsp.stat(itemPath).catch(() => null);
    if (stat && isTrashPath(itemPath)) {
      throw new Error('휴지통 파일은 왼쪽의 원하는 카테고리 또는 선택한 카테고리 화면에 놓아주세요.');
    }
    if (stat?.isDirectory()) {
      if (relativePathInside(root, itemPath) !== null) files.push(...await walkAudioFiles(itemPath));
      else {
        const destination = uniqueDestination(root, path.basename(itemPath));
        await moveDirectory(itemPath, destination);
        files.push(...await walkAudioFiles(destination));
      }
    }
    else if (stat?.isFile() && AUDIO_EXTENSIONS.has(path.extname(itemPath).toLowerCase())) {
      if (relativePathInside(root, itemPath) !== null) files.push(itemPath);
      else {
        const destination = uniqueDestination(root, path.basename(itemPath));
        await moveFile(itemPath, destination);
        files.push(destination);
      }
    } else if (stat?.isFile() && isVideoFile(itemPath)) {
      const folder = relativePathInside(root, itemPath) !== null ? path.dirname(itemPath) : root;
      const extracted = await extractVideoAudio(itemPath, folder, report);
      if (extracted) files.push(extracted);
    } else if (stat?.isFile()) skipImport(report, itemPath, 'unsupported');
  }
  refreshFolderWatchers();
  return withImportReport(await indexFiles([...new Set(files)], { allowRestore: true }), report);
}

handleMutation('library:add-paths', async (_event, paths) => addPathsToLibrary(paths));

// Finder에서 ⌘C로 복사한 파일은 렌더러의 paste 이벤트에 실려 오지 않는다.
// macOS 붙여넣기판을 메인 프로세스에서 직접 읽어야 한다.
function pasteboardFilePaths() {
  let filenamesPlist = '';
  try {
    filenamesPlist = clipboard.readBuffer('NSFilenamesPboardType').toString('utf8');
  } catch {
    // 이 형식이 없는 경우다. 아래 public.file-url로 넘어간다.
  }
  let fileUrl = '';
  try {
    fileUrl = clipboard.read('public.file-url');
  } catch {
    // macOS가 아닌 환경.
  }
  return clipboardFilePaths({ filenamesPlist, fileUrl });
}

// 붙여넣기는 드래그앤드롭과 같은 일을 한다. 카테고리를 보고 있으면 그 폴더로,
// 아니면 볼트 루트로 파일을 옮긴 뒤 등록한다.
handleMutation('library:paste-clipboard-files', async (_event, { category = null } = {}) => {
  const paths = pasteboardFilePaths();
  if (!paths.length) return { ok: false, reason: 'empty' };
  const usable = [];
  for (const itemPath of paths) {
    const stat = await fsp.stat(itemPath).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory() || AUDIO_EXTENSIONS.has(path.extname(itemPath).toLowerCase()) || isVideoFile(itemPath)) usable.push(itemPath);
  }
  if (!usable.length) return { ok: false, reason: 'unsupported', total: paths.length };
  const snapshot = category
    ? await dropPathsIntoCategory(category, usable)
    : await addPathsToLibrary(usable);
  return { ok: true, count: usable.length, snapshot };
});

ipcMain.handle('library:add-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Sound Shelf 볼트 열기',
    properties: ['openDirectory']
  });
  if (result.canceled) return null;
  await saveDb();
  // 이 버튼은 첫 실행 온보딩 경로이기도 하다. 아직 볼트를 모를 때만 새로 만들고,
  // 이미 볼트를 아는 상태에서는 만들지 않는다. .sound-shelf 가 아직 동기화되지 않은
  // 폴더를 열었을 때 새 UUID 를 발급하면 태그·별점·메모가 통째로 날아간다.
  return activateVault(result.filePaths[0], {
    legacySounds: [],
    legacyCategoryOrder: [],
    create: !db.settings.currentVaultId
  });
});

ipcMain.handle('vault:open', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '기존 Sound Shelf 볼트 열기',
    properties: ['openDirectory']
  });
  if (result.canceled) return null;
  await saveDb();
  return activateVault(result.filePaths[0], { legacySounds: [], legacyCategoryOrder: [], create: false });
});

ipcMain.handle('vault:create', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '새 볼트로 사용할 폴더 선택 또는 생성',
    buttonLabel: '이 폴더를 볼트로 사용',
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled) return null;
  const selected = result.filePaths[0];
  const manifestPath = path.join(selected, '.sound-shelf', 'vault.json');
  if (fs.existsSync(manifestPath)) throw new Error('이미 Sound Shelf 볼트인 폴더입니다. “기존 볼트 열기”를 사용해 주세요.');
  await saveDb();
  return activateVault(selected, { legacySounds: [], legacyCategoryOrder: [] });
});

ipcMain.handle('vault:locate', async () => {
  const expectedVaultId = activeVault?.id || db.settings.currentVaultId;
  if (!expectedVaultId) throw new Error('다시 연결할 볼트 정보가 없습니다.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '이동된 현재 볼트의 새 위치 선택',
    properties: ['openDirectory']
  });
  if (result.canceled) return null;
  const selected = result.filePaths[0];
  const manifestPath = path.join(selected, '.sound-shelf', 'vault.json');
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8').catch(() => {
    throw new Error('선택한 폴더에 Sound Shelf 볼트 정보가 없습니다.');
  }));
  if (manifest.id !== expectedVaultId) throw new Error('현재 볼트와 다른 볼트입니다. 다른 볼트는 “기존 볼트 열기”로 열어 주세요.');
  return activateVault(selected, { legacySounds: [], legacyCategoryOrder: [] });
});

ipcMain.handle('vault:move', async () => {
  const root = activeVaultRoot();
  if (!activeVault || !root || !fs.existsSync(root)) throw new Error('이동할 현재 볼트를 찾을 수 없습니다.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: '현재 볼트를 옮길 상위 폴더 선택',
    buttonLabel: '이 위치로 이동',
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled) return null;
  const parent = path.resolve(result.filePaths[0]);
  const relativeToVault = path.relative(root, parent);
  if (!relativeToVault.startsWith('..') && !path.isAbsolute(relativeToVault)) {
    throw new Error('현재 볼트의 하위 폴더 안으로는 볼트를 이동할 수 없습니다.');
  }
  const destination = path.join(parent, path.basename(root));
  if (normalizedFsPath(destination) === normalizedFsPath(root)) return librarySnapshot();
  if (fs.existsSync(destination)) throw new Error('대상 위치에 같은 이름의 폴더가 이미 있습니다.');
  // 캐시를 닫고 폴더를 옮기는 동안 동기화 폴링이 끼어들면, 이미 사라진 옛 루트를 기준으로
  // 병합해 라이브러리를 통째로 망가뜨린다. 이동이 끝나 볼트를 다시 열 때까지 막는다.
  await withLocalMutation(async () => {
    await saveDb();
    await vaultStorage.backupPortableMetadata('before-move');
    for (const watcher of folderWatchers.values()) watcher.close();
    folderWatchers.clear();
    vaultStorage.close();
    try {
      await moveDirectory(root, destination);
    } catch (error) {
      if (fs.existsSync(root)) await activateVault(root, { legacySounds: [], legacyCategoryOrder: [] });
      throw error;
    }
  });
  return activateVault(destination, { legacySounds: [], legacyCategoryOrder: [] });
});

ipcMain.handle('vault:check', async () => {
  if (!vaultStorage) throw new Error('현재 열린 볼트가 없습니다.');
  const result = await vaultStorage.integrityCheck();
  return { ...result, vault: activeVault };
});

ipcMain.handle('vault:compact', () => withLocalMutation(async () => {
  if (!vaultStorage || !activeVault) throw new Error('현재 열린 볼트가 없습니다.');
  if (!fs.existsSync(activeVault.root)) throw new Error('볼트 폴더에 연결되어 있지 않습니다.');
  // 스캔·폴링·활성화와 겹치지 않게 활성화 큐에 얹어 단독 실행을 보장한다.
  const run = vaultActivationQueue.catch(() => {}).then(async () => {
    await saveDb();
    await vaultStorage.backupPortableMetadata('pre-compact');
    const [portableMetadata, savedFolderOrder, editSources] = await Promise.all([
      vaultStorage.loadMetadata(),
      vaultStorage.loadFolderOrder(),
      vaultStorage.loadEditSources({ ownMachineId: db.settings.machineId })
    ]);
    const merged = mergeVaultState(
      { sounds: portableMetadata.sounds, folderOrder: savedFolderOrder },
      editSources,
      { fileExists: vaultFileExists(activeVault.root) }
    );
    // 병합 결과를 새 베이스로 굳힌다. 이 두 줄이 이 앱에서 공유 파일을 쓰는
    // 유일한 순간이며, 위의 확인·직렬화 가드가 그 전제다.
    await vaultStorage.overwriteBaseMetadata(merged.sounds.map(({ updatedAt, ...sound }) => sound));
    await vaultStorage.saveFolderOrder(merged.folderOrder);
    const removedFiles = await vaultStorage.clearEditFiles();
    // 삭제 표식은 새 베이스에 실리지 않으므로 내 편집 파일이 승계해 보관한다.
    // 잃어버리면 파일이 남아있는 record-only 삭제가 다음 스캔에서 부활한다.
    ownEdits = { sounds: {}, folderOrder: null, settings: null };
    for (const record of merged.deletedSounds) {
      ownEdits.sounds[record.id] = { ...record, deleted: true };
    }
    await vaultStorage.saveEdits(db.settings.machineId, os.hostname(), ownEdits);
    setSyncBaseline(merged);
    lastEditStamps = '';
    mainWindow?.webContents.send('library-updated', { ...librarySnapshot(), updateReason: 'vault-compacted' });
    return {
      sounds: merged.sounds.length,
      tombstones: merged.deletedSounds.length,
      editFilesRemoved: removedFiles
    };
  });
  vaultActivationQueue = run.catch(() => {});
  return run;
}));

ipcMain.handle('vault:reveal', async () => {
  const root = activeVaultRoot();
  if (!root || !fs.existsSync(root)) throw new Error('현재 볼트 폴더를 찾을 수 없습니다.');
  shell.showItemInFolder(path.join(root, '.sound-shelf'));
  return true;
});

handleMutation('library:rescan', async () => {
  // 자동 재스캔·원격 병합과 같은 큐에 얹어 같은 트리를 동시에 훑지 않게 한다.
  autoRescanFirstRequestAt = 0;
  clearTimeout(watcherTimer);
  pendingScanFolders.clear();
  const run = vaultActivationQueue
    .catch(() => {})
    .then(() => rescanWatchedFolders());
  vaultActivationQueue = run.catch(() => {});
  return run;
});

handleMutation('library:update', async (_event, payload) => {
  const sound = db.sounds.find((item) => item.id === payload.id);
  if (!sound) throw new Error('Sound not found');
  const allowed = ['title', 'category', 'tags', 'notes', 'favorite', 'rating'];
  for (const key of allowed) {
    if (Object.hasOwn(payload, key)) sound[key] = key === 'tags' ? cleanTagList(payload[key]) : payload[key];
  }
  if (Object.hasOwn(payload, 'category')) {
    sound.categoryPath = String(payload.category || '미분류').split(/[\\/>]+/).map((part) => part.trim()).filter(Boolean).join('/') || '미분류';
    sound.category = sound.categoryPath.split('/').pop();
  }
  if (sound.categoryPath && !db.categories.includes(sound.categoryPath)) db.categories.push(sound.categoryPath);
  db.categories.sort((a, b) => a.localeCompare(b, 'ko'));
  queueSave();
  return librarySnapshot();
});

ipcMain.handle('library:rename', (_event, { id, name }) => withLocalMutation(async () => {
  const sound = db.sounds.find((item) => item.id === id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('이름을 바꿀 원본 파일을 찾을 수 없습니다.');
  const safeName = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '-').replace(/^\.+/, '').trim();
  if (!safeName) throw new Error('새 사운드 이름을 입력해 주세요.');
  const duplicatePath = await findDuplicateAudioName(safeName, sound.path);
  if (duplicatePath) {
    const root = activeVaultRoot();
    const relativePath = root && relativePathInside(root, duplicatePath) !== null
      ? path.relative(root, duplicatePath).split(path.sep).join('/')
      : duplicatePath;
    throw new Error(`같은 이름의 사운드가 이미 있습니다: ${relativePath}`);
  }
  const extension = path.extname(sound.path);
  const destination = path.join(path.dirname(sound.path), `${safeName}${extension}`);
  const oldId = sound.id;
  const stat = await whilePathsChange(async () => {
    if (normalizedFsPath(destination) !== normalizedFsPath(sound.path)) {
      if (fs.existsSync(destination)) throw new Error('같은 이름의 파일이 이미 있습니다.');
      await fsp.rename(sound.path, destination);
    }
    const destinationStat = await fsp.stat(destination);
    sound.path = destination;
    return destinationStat;
  });
  sound.fileName = path.basename(destination);
  sound.title = safeName;
  sound.relativePath = soundRelativePath(destination) || sound.relativePath || '';
  sound.modifiedAt = stat.mtimeMs;
  sound.size = stat.size;
  waveformCache.clear();
  await saveDb();
  return { ...librarySnapshot(), idChanges: { [oldId]: sound.id }, moved: { oldId, id: sound.id, path: destination } };
}));

ipcMain.handle('library:update-batch', (_event, { ids, updates, addTags, removeTags }) => withLocalMutation(async () => {
  const selected = new Set(ids || []);
  const allowed = ['favorite', 'rating'];
  const additions = cleanTagList(addTags);
  const removals = new Set(cleanTagList(removeTags).map(normalizedTagKey));
  for (const sound of db.sounds) {
    if (!selected.has(sound.id)) continue;
    for (const key of allowed) if (Object.hasOwn(updates || {}, key)) sound[key] = updates[key];
    const nextTags = cleanTagList(sound.tags).filter((tag) => !removals.has(normalizedTagKey(tag)));
    const existingKeys = new Set(nextTags.map(normalizedTagKey));
    for (const tag of additions) {
      const key = normalizedTagKey(tag);
      if (key && !existingKeys.has(key)) {
        nextTags.push(tag);
        existingKeys.add(key);
      }
    }
    sound.tags = nextTags;
  }
  await saveDb();
  return librarySnapshot();
}));

ipcMain.handle('library:set-tags-batch', (_event, { items }) => withLocalMutation(async () => {
  const tagsById = new Map((items || []).map((item) => [item.id, cleanTagList(item.tags)]));
  for (const sound of db.sounds) {
    if (tagsById.has(sound.id)) sound.tags = tagsById.get(sound.id);
  }
  await saveDb();
  return librarySnapshot();
}));

ipcMain.handle('library:move-category-batch', (_event, { ids, category }) => withLocalMutation(async () => {
  const normalizedCategory = normalizeCategoryPath(category);
  const rootCategory = normalizedCategory === '미분류';
  const categoryParts = rootCategory ? [] : normalizedCategory.split('/').filter(Boolean);
  if (!rootCategory && !categoryParts.length) throw new Error('카테고리 이름을 입력해 주세요.');
  const targetFolder = categoryFolderPath(normalizedCategory);
  const targetStat = targetFolder ? await fsp.stat(targetFolder).catch(() => null) : null;
  if (!targetStat?.isDirectory()) throw new Error('해당 카테고리 폴더가 없습니다. 목록에 있는 기존 폴더만 선택해 주세요.');
  const selected = db.sounds.filter((sound) => (ids || []).includes(sound.id));
  const idChanges = {};
  let moved = 0;
  let skippedMissing = 0;
  for (const sound of selected) {
    if (!fs.existsSync(sound.path)) {
      skippedMissing += 1;
      continue;
    }
    const root = watchedRootForFile(sound.path) || db.settings.watchedFolders[0];
    if (!root) throw new Error('라이브러리 루트 폴더를 찾을 수 없습니다.');
    const oldId = sound.id;
    await moveSoundToFolder(sound, targetFolder, rootCategory ? '미분류' : categoryParts.join('/'), { save: false });
    idChanges[oldId] = sound.id;
    moved += 1;
  }
  await saveDb();
  return {
    ...librarySnapshot(),
    idChanges,
    moveResult: { requested: (ids || []).length, matched: selected.length, moved, skippedMissing }
  };
}));

// trashFile 이 false 면 원본은 그대로 두고 라이브러리에서만 뺀다. 그 경로는 unlinked
// 표식으로 남아 자동 스캔이 되돌리지 않고, 앱 안에서 다시 추가할 때만 들어온다.
// 휴지통으로 보낸 경우는 trashed 표식이 되어, 같은 파일이 돌아오면 메타데이터째 되살린다.
handleMutation('library:remove-batch', async (_event, { ids, trashFile = true }) => {
  const selected = new Set(ids || []);
  const removing = db.sounds.filter((sound) => selected.has(sound.id));
  const removed = new Set();
  const failures = [];
  for (const sound of removing) {
    if (!trashFile) {
      pendingUnlinkIds.add(sound.id);
      removed.add(sound.id);
      continue;
    }
    try {
      if (fs.existsSync(sound.path)) await trashPath(sound.path);
      removed.add(sound.id);
    } catch (error) {
      // 휴지통으로 못 보낸 파일까지 라이브러리에서 빼면, 파일은 남았는데 목록에서만
      // 사라져 사용자가 원인을 알 수 없게 된다. 실패한 것은 그대로 둔다.
      failures.push({ fileName: sound.fileName, message: error.message });
    }
  }
  db.sounds = db.sounds.filter((sound) => !removed.has(sound.id));
  waveformCache.clear();
  await saveDb();
  return {
    ...librarySnapshot(),
    removeResult: { requested: selected.size, removed: removed.size, failures }
  };
});

ipcMain.handle('library:backup-export', async () => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Sound Shelf 라이브러리 백업',
    defaultPath: path.join(app.getPath('documents'), `Sound-Shelf-Backup-${new Date().toISOString().slice(0, 10)}.json`),
    filters: [{ name: 'Sound Shelf Backup', extensions: ['json'] }]
  });
  if (result.canceled || !result.filePath) return null;
  // 백업 도중 원격 병합이 db.sounds 를 갈아치우면 반쯤 섞인 스냅샷이 저장된다.
  return withLocalMutation(() => exportBackupTo(result.filePath));
});

async function exportBackupTo(filePath) {
  await saveDb();
  if (vaultStorage && activeVault) {
    await writeJsonAtomic(filePath, {
      type: 'sound-shelf-portable-backup',
      schemaVersion: 1,
      vault: { id: activeVault.id, name: activeVault.name },
      metadata: {
        type: 'sound-shelf-metadata',
        schemaVersion: 1,
        vaultId: activeVault.id,
        updatedAt: new Date().toISOString(),
        // 편집 내용이 빠진 백업은 쓸모가 없다. 병합된 현재 상태를 쓴다.
        sounds: db.sounds.map(portableSound).filter(Boolean)
      },
      folderOrder: await vaultStorage.loadFolderOrder(),
      createdAt: new Date().toISOString()
    });
  } else {
    await fsp.copyFile(dbPath, filePath);
  }
  return { ok: true, path: filePath };
}

handleMutation('library:backup-import', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Sound Shelf 백업 복원', properties: ['openFile'],
    filters: [{ name: 'Sound Shelf Backup', extensions: ['json'] }]
  });
  if (result.canceled) return null;
  const candidate = JSON.parse(await fsp.readFile(result.filePaths[0], 'utf8'));
  await createAutomaticBackup('before-restore');
  if (candidate.type === 'sound-shelf-portable-backup' && candidate.metadata?.sounds && vaultStorage) {
    await vaultStorage.backupPortableMetadata('before-restore');
    await vaultStorage.overwriteBaseMetadata(candidate.metadata.sounds);
    await vaultStorage.saveFolderOrder(candidate.folderOrder || []);
    return activateVault(activeVaultRoot(), { legacySounds: [] });
  }
  const imported = validateImportedDb(candidate);
  const root = activeVaultRoot() || imported.settings.watchedFolders[0];
  if (!root) throw new Error('백업을 복원할 볼트 폴더를 찾을 수 없습니다.');
  // machineId는 이 Mac의 신원이다. 다른 Mac에서 내보낸 백업을 복원해도 절대
  // 넘겨받지 않는다 — 두 Mac이 같은 ID로 같은 편집 파일을 쓰면 Drive 충돌
  // 사본이 다시 생긴다. 비어 있으면 activateVaultNow가 새로 발급한다.
  db.settings = { ...db.settings, ...imported.settings, machineId: db.settings.machineId };
  return activateVault(root, { legacySounds: imported.sounds });
});

ipcMain.handle('library:collect-metadata', () => withLocalMutation(async () => {
  let updated = 0;
  const existing = db.sounds.filter((sound) => {
    if (!fs.existsSync(sound.path)) return false;
    try {
      return needsTechnicalProbe(sound, fs.statSync(sound.path));
    } catch {
      return false;
    }
  });
  for (let index = 0; index < existing.length; index += 1) {
    const sound = existing[index];
    const metadata = await probeAudio(sound.path, sound);
    Object.assign(sound, metadata);
    updated += 1;
    if (index % 5 === 0 || index === existing.length - 1) {
      mainWindow?.webContents.send('scan-progress', { current: index + 1, total: existing.length, fileName: sound.fileName });
    }
  }
  await saveDb();
  return { ...librarySnapshot(), metadataResult: { updated } };
}));

ipcMain.handle('library:find-duplicates', () => withLocalMutation(async () => {
  const sizeGroups = new Map();
  for (const sound of db.sounds) {
    if (sound.missing || !fs.existsSync(sound.path) || !sound.size) continue;
    if (!sizeGroups.has(sound.size)) sizeGroups.set(sound.size, []);
    sizeGroups.get(sound.size).push(sound);
  }
  const candidates = [...sizeGroups.values()].filter((group) => group.length > 1).flat();
  for (let index = 0; index < candidates.length; index += 1) {
    const sound = candidates[index];
    const key = `${sound.size}:${sound.modifiedAt}`;
    if (!sound.contentHash || sound.contentHashKey !== key) {
      sound.contentHash = await hashFile(sound.path);
      sound.contentHashKey = key;
    }
    if (index % 3 === 0 || index === candidates.length - 1) {
      mainWindow?.webContents.send('scan-progress', { current: index + 1, total: candidates.length, fileName: sound.fileName });
    }
  }
  const hashes = new Map();
  for (const sound of candidates) {
    if (!sound.contentHash) continue;
    if (!hashes.has(sound.contentHash)) hashes.set(sound.contentHash, []);
    hashes.get(sound.contentHash).push(publicSound(sound));
  }
  await saveDb();
  const groups = [...hashes.values()].filter((group) => group.length > 1);
  return { groups, checked: candidates.length };
}));

ipcMain.handle('library:relink-missing', () => withLocalMutation(async () => {
  const allFiles = (await Promise.all(db.settings.watchedFolders.map(walkAudioFiles))).flat();
  const result = await relinkMissingFromFiles(allFiles);
  const categoryGroups = await Promise.all(db.settings.watchedFolders.map(walkCategoryFolders));
  db.categories = [...new Set([...categoryGroups.flat(), ...db.sounds.map((sound) => sound.categoryPath)].filter(Boolean))]
    .sort((a, b) => a.localeCompare(b, 'ko'));
  await saveDb();
  return { ...librarySnapshot(), idChanges: result.idChanges, relinkResult: result };
}));

ipcMain.handle('library:relink-one', async (_event, id) => {
  const sound = db.sounds.find((item) => item.id === id);
  if (!sound) throw new Error('재연결할 항목을 찾을 수 없습니다.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `“${sound.title}” 원본 파일 재연결`, properties: ['openFile'],
    filters: [{ name: 'Audio', extensions: [...AUDIO_EXTENSIONS].map((ext) => ext.slice(1)) }]
  });
  if (result.canceled) return null;
  let filePath = result.filePaths[0];
  const root = activeVaultRoot();
  if (root && relativePathInside(root, filePath) === null) {
    const folder = categoryFolderPath(sound.categoryPath || sound.category || '미분류') || root;
    await fsp.mkdir(folder, { recursive: true });
    const destination = uniqueDestination(folder, path.basename(filePath));
    await moveFile(filePath, destination);
    filePath = destination;
  }
  const stat = await fsp.stat(filePath);
  const technical = await probeAudio(filePath);
  // 다이얼로그가 떠 있는 동안 원격 동기화가 db.sounds 를 통째로 교체했을 수 있다. 위에서
  // 잡은 sound 는 그러면 어느 배열에도 속하지 않는 고아 객체라, 여기서 바꿔도 저장되지
  // 않는다. 기다림이 끝난 뒤 id 로 다시 조회한다.
  return withLocalMutation(async () => {
    const target = db.sounds.find((item) => item.id === id);
    if (!target) throw new Error('재연결할 항목을 찾을 수 없습니다.');
    const oldId = target.id;
    target.path = filePath;
    target.fileName = path.basename(filePath);
    target.relativePath = soundRelativePath(filePath) || target.relativePath || '';
    target.size = stat.size;
    target.modifiedAt = stat.mtimeMs;
    target.categoryPath = inferCategoryPath(filePath);
    target.category = target.categoryPath.split('/').pop();
    Object.assign(target, technical);
    db.sounds = deduplicateSoundsByPath(db.sounds);
    await saveDb();
    return { ...librarySnapshot(), idChanges: { [oldId]: target.id } };
  });
});

ipcMain.handle('library:move-folder', async (_event, id) => {
  const sound = db.sounds.find((item) => item.id === id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('원본 파일을 찾을 수 없습니다.');
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `“${sound.title}” 이동할 폴더 선택`,
    properties: ['openDirectory', 'createDirectory']
  });
  if (result.canceled) return null;
  const selectedFolder = result.filePaths[0];
  const root = activeVaultRoot();
  if (!root || relativePathInside(root, selectedFolder) === null) {
    throw new Error('사운드는 현재 볼트 안의 폴더로만 이동할 수 있습니다.');
  }
  // 다이얼로그 대기 중 db.sounds 가 교체됐을 수 있으므로 id 로 다시 조회한다.
  return withLocalMutation(async () => {
    const target = db.sounds.find((item) => item.id === id);
    if (!target || !fs.existsSync(target.path)) throw new Error('원본 파일을 찾을 수 없습니다.');
    return moveSoundToFolder(target, selectedFolder, inferCategoryPath(path.join(selectedFolder, target.fileName)));
  });
});

handleMutation('library:move-category', async (_event, { id, category }) => {
  const sound = db.sounds.find((item) => item.id === id);
  const categoryParts = String(category || '').split(/[\\/>]+/)
    .map((part) => part.trim().replace(/[:*?"<>|]/g, '-')).filter(Boolean);
  const safeCategory = categoryParts.join('/');
  if (!sound || !fs.existsSync(sound.path)) throw new Error('원본 파일을 찾을 수 없습니다.');
  if (!safeCategory) throw new Error('카테고리 이름을 입력해 주세요.');
  const root = watchedRootForFile(sound.path) || activeVaultRoot();
  if (!root) throw new Error('현재 사운드 볼트를 찾을 수 없습니다.');
  const targetFolder = categoryFolderPath(safeCategory);
  const targetStat = targetFolder ? await fsp.stat(targetFolder).catch(() => null) : null;
  if (!targetStat?.isDirectory()) throw new Error('해당 카테고리 폴더가 없습니다. 목록에 있는 기존 폴더만 선택해 주세요.');
  return moveSoundToFolder(sound, targetFolder, safeCategory);
});

handleMutation('category:create', async (_event, { parentCategory, name }) => {
  const parent = normalizeCategoryPath(parentCategory);
  const rootLevel = !parent || parent === '미분류';
  const safeName = normalizeCategoryPath(name).split('/').pop();
  if (!safeName) throw new Error('새 폴더 이름을 입력해 주세요.');
  const parentFolder = categoryFolderPath(rootLevel ? '' : parent);
  if (!parentFolder) throw new Error('상위 폴더를 찾을 수 없습니다.');
  const folder = path.join(parentFolder, safeName);
  if (fs.existsSync(folder)) throw new Error('같은 이름의 폴더가 이미 있습니다.');
  await fsp.mkdir(folder, { recursive: true });
  const categoryPath = rootLevel ? safeName : `${parent}/${safeName}`;
  if (!db.categories.includes(categoryPath)) db.categories.push(categoryPath);
  db.categoryOrder = [...new Set([...(db.categoryOrder || []), categoryPath])];
  db.categories.sort((a, b) => a.localeCompare(b, 'ko'));
  await saveDb();
  return librarySnapshot();
});

handleMutation('category:rename', async (_event, { category, name }) => {
  const sourceCategory = normalizeCategoryPath(category);
  const safeName = normalizeCategoryPath(name).split('/').pop();
  if (!sourceCategory || sourceCategory === '미분류') throw new Error('미분류 루트는 이름을 바꿀 수 없습니다.');
  if (!safeName) throw new Error('새 폴더 이름을 입력해 주세요.');
  const sourceFolder = categoryFolderPath(sourceCategory);
  if (!sourceFolder || !fs.existsSync(sourceFolder)) throw new Error('원본 폴더를 찾을 수 없습니다.');
  const destinationFolder = path.join(path.dirname(sourceFolder), safeName);
  if (fs.existsSync(destinationFolder)) throw new Error('같은 이름의 폴더가 이미 있습니다.');
  const parentCategory = sourceCategory.includes('/') ? sourceCategory.slice(0, sourceCategory.lastIndexOf('/')) : '';
  const destinationCategory = parentCategory ? `${parentCategory}/${safeName}` : safeName;
  const idChanges = await whilePathsChange(async () => {
    await fsp.rename(sourceFolder, destinationFolder);
    return updateSoundsForCategoryMove(sourceCategory, destinationCategory, sourceFolder, destinationFolder);
  });
  await saveDb();
  return { ...librarySnapshot(), idChanges, categoryMove: { from: sourceCategory, to: destinationCategory } };
});

handleMutation('category:move-up', async (_event, category) => {
  const source = normalizeCategoryPath(category);
  const parts = source.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('이미 최상위 폴더입니다.');
  const target = parts.slice(0, -2).join('/') || '미분류';
  return moveCategoryDirectory(source, target);
});

handleMutation('category:reorder', async (_event, { categories, referenceCategory, position }) => {
  const reference = normalizeCategoryPath(referenceCategory);
  const requested = [...new Set((categories || []).map(normalizeCategoryPath))]
    .filter(Boolean);
  const sources = requested.filter((category) => !requested.some((other) => other !== category && category.startsWith(`${other}/`)));
  const rootDrop = position === 'root';
  if ((!reference && !rootDrop) || !sources.length) throw new Error('이동할 폴더 위치를 찾을 수 없습니다.');
  if (sources.includes(reference)) return librarySnapshot();
  const targetParent = rootDrop
    ? ''
    : position === 'inside'
      ? reference
      : reference.includes('/') ? reference.slice(0, reference.lastIndexOf('/')) : '';
  const moved = [];
  const idChanges = {};
  let categoryMove = null;
  for (const source of sources) {
    if (source === '미분류') {
      if (targetParent) throw new Error('미분류는 최상위 카테고리 안에서 순서만 변경할 수 있습니다.');
      moved.push(source);
      continue;
    }
    if (targetParent === source || targetParent.startsWith(`${source}/`)) {
      throw new Error('폴더를 자기 하위 위치로 이동할 수 없습니다.');
    }
    const sourceParent = source.includes('/') ? source.slice(0, source.lastIndexOf('/')) : '';
    let destination = source;
    if (sourceParent !== targetParent) {
      const snapshot = await moveCategoryDirectory(source, targetParent || '미분류');
      destination = targetParent ? `${targetParent}/${source.split('/').pop()}` : source.split('/').pop();
      Object.assign(idChanges, snapshot.idChanges || {});
      categoryMove = { from: source, to: destination };
    }
    moved.push(destination);
  }
  const directSiblings = db.categories.filter((category) => {
    const parent = category.includes('/') ? category.slice(0, category.lastIndexOf('/')) : '';
    return parent === targetParent;
  });
  const orderIndex = new Map((db.categoryOrder || []).map((category, index) => [category, index]));
  directSiblings.sort((a, b) => {
    const ai = orderIndex.has(a) ? orderIndex.get(a) : Number.MAX_SAFE_INTEGER;
    const bi = orderIndex.has(b) ? orderIndex.get(b) : Number.MAX_SAFE_INTEGER;
    return ai - bi || a.localeCompare(b, 'ko', { numeric: true });
  });
  const ordered = directSiblings.filter((category) => !moved.includes(category));
  let insertAt = ['before', 'after'].includes(position) ? ordered.indexOf(reference) : ordered.length;
  if (insertAt < 0) insertAt = ordered.length;
  else if (position === 'after') insertAt += 1;
  ordered.splice(insertAt, 0, ...moved);
  const siblingSet = new Set(directSiblings);
  db.categoryOrder = [...(db.categoryOrder || []).filter((category) => !siblingSet.has(category)), ...ordered];
  await saveDb();
  return { ...librarySnapshot(), idChanges, categoryMove };
});

handleMutation('category:trash', async (_event, category) => {
  const normalized = normalizeCategoryPath(category);
  if (!normalized || normalized === '미분류') throw new Error('미분류 루트는 삭제할 수 없습니다.');
  const folder = categoryFolderPath(normalized);
  if (!folder || !fs.existsSync(folder)) throw new Error('삭제할 폴더를 찾을 수 없습니다.');
  await trashPath(folder);
  db.sounds = db.sounds.filter((sound) => {
    const soundCategory = sound.categoryPath || sound.category;
    return soundCategory !== normalized && !soundCategory?.startsWith(`${normalized}/`);
  });
  db.categories = db.categories.filter((item) => item !== normalized && !item.startsWith(`${normalized}/`));
  db.categoryOrder = (db.categoryOrder || []).filter((item) => item !== normalized && !item.startsWith(`${normalized}/`));
  waveformCache.clear();
  await saveDb();
  return librarySnapshot();
});

handleMutation('category:trash-batch', async (_event, categories) => {
  const normalized = [...new Set((categories || []).map(normalizeCategoryPath))].filter((item) => item && item !== '미분류');
  const targets = normalized.filter((item) => !normalized.some((other) => other !== item && item.startsWith(`${other}/`)));
  if (!targets.length) throw new Error('삭제할 폴더가 없습니다.');
  for (const category of targets) {
    const folder = categoryFolderPath(category);
    if (folder && fs.existsSync(folder)) await trashPath(folder);
    db.sounds = db.sounds.filter((sound) => {
      const soundCategory = sound.categoryPath || sound.category;
      return soundCategory !== category && !soundCategory?.startsWith(`${category}/`);
    });
    db.categories = db.categories.filter((item) => item !== category && !item.startsWith(`${category}/`));
    db.categoryOrder = (db.categoryOrder || []).filter((item) => item !== category && !item.startsWith(`${category}/`));
  }
  waveformCache.clear();
  await saveDb();
  return librarySnapshot();
});

ipcMain.handle('category:reveal', async (_event, category) => {
  const folder = categoryFolderPath(category);
  if (!folder || !fs.existsSync(folder)) throw new Error('폴더를 찾을 수 없습니다.');
  shell.showItemInFolder(folder);
  return true;
});

ipcMain.handle('category:add-files', async (_event, category) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: `“${category}” 폴더에 파일 추가`,
    properties: ['openFile', 'multiSelections'],
    filters: IMPORT_FILE_FILTERS
  });
  if (result.canceled) return null;
  // 다이얼로그 대기는 밖에 두고, 파일 이동과 인덱싱만 보호한다.
  return withLocalMutation(async () => {
    const moved = [];
    const report = newImportReport();
    for (const filePath of result.filePaths) {
      if (!isVideoFile(filePath)) {
        moved.push(await moveFileIntoCategory(filePath, category));
        continue;
      }
      const folder = categoryFolderPath(category);
      if (!folder) throw new Error('대상 카테고리 폴더를 찾을 수 없습니다.');
      const extracted = await extractVideoAudio(filePath, folder, report);
      if (extracted) moved.push(extracted);
    }
    return withImportReport(await indexFiles(moved, { allowRestore: true }), report);
  });
});

async function dropPathsIntoCategory(category, paths) {
  const targetCategory = normalizeCategoryPath(category);
  const targetFolder = categoryFolderPath(targetCategory);
  if (!targetFolder) throw new Error('대상 폴더를 찾을 수 없습니다.');
  let snapshot = null;
  const movedFiles = [];
  const report = newImportReport();
  let needsRescan = false;
  const uniquePaths = [...new Set(paths || [])];
  if (uniquePaths.some(isTemporaryClipPath)) {
    throw new Error('Resolve 전송용 임시 구간은 카테고리로 이동할 수 없습니다. “선택 구간 파일 만들기” 버튼을 이용해 주세요.');
  }
  for (const itemPath of uniquePaths) {
    const stat = await fsp.stat(itemPath).catch(() => null);
    if (!stat) continue;
    if (stat.isDirectory()) {
      const sourceCategory = categoryPathForFolder(itemPath);
      if (sourceCategory) {
        snapshot = await moveCategoryDirectory(sourceCategory, targetCategory);
      } else {
        const destination = uniqueDestination(targetFolder, path.basename(itemPath));
        await moveDirectory(itemPath, destination);
        needsRescan = true;
      }
      continue;
    }
    if (stat.isFile() && isVideoFile(itemPath)) {
      const extracted = await extractVideoAudio(itemPath, targetFolder, report);
      if (extracted) movedFiles.push(extracted);
      continue;
    }
    if (!stat.isFile() || !AUDIO_EXTENSIONS.has(path.extname(itemPath).toLowerCase())) {
      if (stat.isFile()) skipImport(report, itemPath, 'unsupported');
      continue;
    }
    const existing = db.sounds.find((sound) => normalizedFsPath(sound.path) === normalizedFsPath(itemPath));
    if (existing) snapshot = await moveSoundToFolder(existing, targetFolder, targetCategory);
    else if (isTrashPath(itemPath)) {
      const destination = uniqueDestination(targetFolder, path.basename(itemPath));
      await moveFile(itemPath, destination);
      movedFiles.push(destination);
    } else movedFiles.push(await moveFileIntoCategory(itemPath, targetCategory));
  }
  if (movedFiles.length) snapshot = await indexFiles(movedFiles, { allowRestore: true });
  if (needsRescan) snapshot = await rescanWatchedFolders({ reportProgress: false, allowRestore: true });
  if (!snapshot) snapshot = await rescanWatchedFolders({ reportProgress: false });
  return withImportReport(snapshot, report);
}

handleMutation('category:drop-paths', async (_event, { category, paths }) => dropPathsIntoCategory(category, paths));

handleMutation('shortcuts:set', async (_event, shortcuts) => {
  db.settings.shortcuts = { ...DEFAULT_SHORTCUTS, ...(shortcuts || {}) };
  await saveDb();
  return librarySnapshot();
});

handleMutation('preview-volume:set', async (_event, volume) => {
  db.settings.previewVolume = Math.max(0, Math.min(1, Number(volume) || 0));
  queueSave();
  return db.settings.previewVolume;
});

ipcMain.on('shortcuts:capture', (_event, active) => { shortcutCapture = Boolean(active); });

handleMutation('library:remove', async (_event, { id, trashFile = true }) => {
  const index = db.sounds.findIndex((item) => item.id === id);
  if (index < 0) return librarySnapshot();
  const sound = db.sounds[index];
  if (trashFile) {
    if (fs.existsSync(sound.path)) await trashPath(sound.path);
  } else {
    pendingUnlinkIds.add(sound.id);
  }
  db.sounds.splice(index, 1);
  await saveDb();
  return librarySnapshot();
});

ipcMain.handle('library:reveal', async (_event, filePath) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle('library:waveform', async (_event, id) => {
  const sound = db.sounds.find((item) => item.id === id);
  if (!sound || !fs.existsSync(sound.path)) {
    return { left: [], right: [], status: 'missing', error: '원본 파일을 찾을 수 없습니다.' };
  }
  const cacheKey = waveformCacheKey(sound);
  if (waveformCache.has(cacheKey)) return waveformCache.get(cacheKey);
  const diskCached = await readWaveformDiskCache(cacheKey);
  if (diskCached) {
    waveformCache.set(cacheKey, diskCached);
    return diskCached;
  }
  if (waveformJobs.has(cacheKey)) return waveformJobs.get(cacheKey);
  const job = runWaveformJob(async () => {
    let lastError = null;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const { stdout } = await execFileAsync(findMediaTool('ffmpeg'), [
            '-v', 'error', '-i', sound.path, '-map', '0:a:0', '-ac', '2', '-ar', '8000', '-f', 's16le', 'pipe:1'
          ], { encoding: null, maxBuffer: 1024 * 1024 * 64, timeout: 45000 });
          const frameCount = Math.floor(stdout.length / 4);
          if (!frameCount) throw new Error('Audio stream produced no samples');
          const targetCount = 1200;
          const bucketSize = Math.max(1, Math.ceil(frameCount / targetCount));
          const left = [];
          const right = [];
          for (let offset = 0; offset < frameCount; offset += bucketSize) {
            let leftPeak = 0;
            let rightPeak = 0;
            const limit = Math.min(frameCount, offset + bucketSize);
            for (let index = offset; index < limit; index += 1) {
              leftPeak = Math.max(leftPeak, Math.abs(stdout.readInt16LE(index * 4)) / 32768);
              rightPeak = Math.max(rightPeak, Math.abs(stdout.readInt16LE(index * 4 + 2)) / 32768);
            }
            left.push(Math.min(1, leftPeak));
            right.push(Math.min(1, rightPeak));
          }
          const waveform = { left, right, status: 'ready', error: '' };
          waveformCache.set(cacheKey, waveform);
          await writeWaveformDiskCache(cacheKey, waveform).catch((error) => console.error('Waveform cache write failed:', error.message));
          return waveform;
        } catch (error) {
          lastError = error;
          if (attempt === 0 && fs.existsSync(sound.path)) await wait(700);
        }
      }
      console.error(`Waveform generation failed (${path.basename(sound.path)}):`, lastError?.message || lastError);
      return {
        left: [],
        right: [],
        status: fs.existsSync(sound.path) ? 'error' : 'missing',
        error: mediaErrorMessage(lastError, { fileExists: fs.existsSync(sound.path), waveform: true })
      };
    } finally {
      waveformJobs.delete(cacheKey);
    }
  });
  waveformJobs.set(cacheKey, job);
  return job;
});

ipcMain.handle('library:analyze-key', async (_event, { id, force = false }) => {
  const sound = db.sounds.find((item) => item.id === id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('분석할 원본 사운드 파일을 찾을 수 없습니다.');
  const cached = sound.keyAnalysis;
  if (!force && isCurrentKeyAnalysis(cached, sound)) {
    return { ...librarySnapshot(), keyAnalysisResult: { id: sound.id, analysis: cached, cached: true } };
  }
  try {
    const script = await fsp.readFile(path.join(__dirname, 'key_detect.py'), 'utf8');
    const { stdout } = await execFileAsync(findPython(), [
      '-c', script,
      sound.path,
      findMediaTool('ffmpeg')
    ], { maxBuffer: 1024 * 1024 * 4, timeout: 240000 });
    const line = stdout.trim().split('\n').filter(Boolean).pop();
    if (!line) throw new Error('조성 분석 결과가 없습니다.');
    const result = JSON.parse(line);
    if (!result.ok) throw new Error(result.message || '조성 분석에 실패했습니다.');
    const analysis = {
      ...result,
      analyzedAt: Date.now(),
      sourceModifiedAt: sound.modifiedAt
    };
    // python 실행은 최대 240초다. 그 사이 원격 동기화가 db.sounds 를 교체했을 수 있으므로
    // 결과를 붙일 때 id 로 다시 조회한다. 분석 자체를 withLocalMutation 으로 감싸면
    // 4분 동안 다른 Mac 의 편집이 들어오지 못한다.
    return withLocalMutation(async () => {
      const target = db.sounds.find((item) => item.id === id);
      if (!target) throw new Error('분석 대상을 라이브러리에서 찾을 수 없습니다.');
      target.keyAnalysis = analysis;
      await saveDb();
      return { ...librarySnapshot(), keyAnalysisResult: { id: target.id, analysis, cached: false } };
    });
  } catch (error) {
    throw new Error(`조성 분석 실패: ${keyAnalysisErrorMessage(error)}`);
  }
});

ipcMain.handle('library:prepare-clip', async (_event, payload) => {
  const sound = db.sounds.find((item) => item.id === payload?.id);
  if (!sound || !fs.existsSync(sound.path)) {
    return { ok: false, message: '원본 사운드 파일을 찾을 수 없습니다.' };
  }
  const start = Math.max(0, Number(payload.start || 0));
  const end = Math.min(Number(sound.duration || 0), Number(payload.end || 0));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 0.05) {
    return { ok: false, message: '0.05초 이상의 구간을 선택해 주세요.' };
  }
  try {
    const clipDirectory = temporaryClipDirectory();
    await fsp.mkdir(clipDirectory, { recursive: true });
    const safeTitle = (sound.title || 'sound')
      .normalize('NFC')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 80);
    const range = `${start.toFixed(3)}-${end.toFixed(3)}`;
    const fingerprint = crypto.createHash('sha1').update(`${sound.path}:${sound.modifiedAt}:${range}`).digest('hex').slice(0, 10);
    const outputPath = path.join(clipDirectory, `${safeTitle}_${range}_${fingerprint}.wav`);
    if (!fs.existsSync(outputPath)) {
      await execFileAsync(findMediaTool('ffmpeg'), [
        '-v', 'error', '-y', '-i', sound.path,
        '-ss', start.toFixed(6), '-t', (end - start).toFixed(6),
        '-map', '0:a:0', '-vn', '-c:a', 'pcm_s24le', outputPath
      ], { maxBuffer: 1024 * 1024 * 4, timeout: 60000 });
    }
    return { ok: true, path: outputPath, start, end, duration: end - start };
  } catch (error) {
    console.error('Clip preparation failed:', error);
    return { ok: false, message: `선택 구간을 만들지 못했습니다: ${error.message}` };
  }
});

ipcMain.handle('library:create-clip', async (_event, payload) => {
  const sound = db.sounds.find((item) => item.id === payload?.id);
  if (!sound || !fs.existsSync(sound.path)) throw new Error('원본 사운드 파일을 찾을 수 없습니다.');
  const start = Math.max(0, Number(payload.start || 0));
  const end = Math.min(Number(sound.duration || 0), Number(payload.end || 0));
  if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 0.05) {
    throw new Error('0.05초 이상의 구간을 선택해 주세요.');
  }
  const safeTitle = (sound.title || 'sound')
    .normalize('NFC')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 80);
  const outputPath = uniqueDestination(
    path.dirname(sound.path),
    `${safeTitle} - 구간 ${start.toFixed(3)}-${end.toFixed(3)}.wav`
  );
  try {
    await execFileAsync(findMediaTool('ffmpeg'), [
      '-v', 'error', '-y', '-i', sound.path,
      '-ss', start.toFixed(6), '-t', (end - start).toFixed(6),
      '-map', '0:a:0', '-vn', '-c:a', 'pcm_s24le', outputPath
    ], { maxBuffer: 1024 * 1024 * 4, timeout: 60000 });
    // ffmpeg 실행은 밖에서 끝내고, db.sounds 를 건드리는 등록 단계만 보호한다.
    const created = await withLocalMutation(async () => {
      await indexFiles([outputPath], { reportProgress: false, allowRestore: true });
      const registered = db.sounds.find((item) => normalizedFsPath(item.path) === normalizedFsPath(outputPath));
      if (!registered) throw new Error('생성된 파일을 라이브러리에 추가하지 못했습니다.');
      registered.tags = [...new Set(sound.tags || [])];
      registered.rating = Number(sound.rating || 0);
      registered.categoryPath = sound.categoryPath || inferCategoryPath(outputPath);
      registered.category = registered.categoryPath.split('/').filter(Boolean).pop() || inferCategory(outputPath);
      await saveDb();
      return registered;
    });
    return {
      ...librarySnapshot(),
      createdClip: { ...publicSound(created), start, end, sourceId: sound.id }
    };
  } catch (error) {
    await fsp.unlink(outputPath).catch(() => {});
    throw new Error(`선택 구간 파일을 만들지 못했습니다: ${error.message}`);
  }
});

// ---- 유튜브 주소 붙여넣기 → WAV 자동 저장 -------------------------------------
// yt-dlp로 최고 음질 오디오 스트림만 임시 폴더에 받고, ffmpeg로 24bit WAV로 바꾼 뒤
// 볼트(현재 보고 있는 카테고리 폴더)로 옮겨 라이브러리에 등록한다.
// 임시 폴더를 거치는 이유: 받다 만 파일이 볼트 감시 스캔에 잡히지 않게 하기 위해서다.
const youtubeImports = new Map();
const YOUTUBE_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const YOUTUBE_CONVERT_TIMEOUT_MS = 10 * 60 * 1000;

function temporaryYouTubeDirectory() {
  return path.join(app.getPath('temp'), 'sound-shelf-youtube');
}

// 앱은 단일 인스턴스이므로 시작 시점에 남아 있는 작업 폴더는 모두 지난 실행이 남긴 찌꺼기다.
async function pruneYouTubeTemporaryFiles() {
  await fsp.rm(temporaryYouTubeDirectory(), { recursive: true, force: true }).catch(() => {});
}

function mediaToolEnvironment() {
  const extra = ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local', 'bin')];
  const current = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  return { ...process.env, PATH: [...new Set([...current, ...extra])].join(path.delimiter) };
}

function sendYouTubeProgress(payload) {
  mainWindow?.webContents.send('youtube-progress', payload);
}

function runYtDlp(url, jobDirectory, onProgress) {
  return new Promise((resolve, reject) => {
    const ffmpegPath = findMediaTool('ffmpeg');
    const args = [
      '--no-playlist', '--no-warnings', '--newline', '--progress', '--no-mtime',
      '--no-write-playlist-metafiles', '--write-info-json',
      '-f', 'bestaudio/best',
      '-o', path.join(jobDirectory, 'source.%(ext)s')
    ];
    if (path.isAbsolute(ffmpegPath)) args.push('--ffmpeg-location', path.dirname(ffmpegPath));
    args.push('--', url);
    // detached 로 띄워 자기 프로세스 그룹을 갖게 한다. 그러지 않으면 kill 이 yt-dlp 하나만
    // 죽이고, yt-dlp 가 먹싱용으로 띄운 ffmpeg 은 살아남아 곧 지워질 작업 폴더에 계속 쓴다.
    const child = spawn(findYtDlp(), args, { env: mediaToolEnvironment(), windowsHide: true, detached: true });
    activeChildProcesses.add(child);
    let stderr = '';
    let pendingStdout = '';
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      activeChildProcesses.delete(child);
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(Object.assign(new Error('yt-dlp timed out'), { code: 'ETIMEDOUT' }));
    }, YOUTUBE_DOWNLOAD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => {
      pendingStdout += chunk.toString();
      const lines = pendingStdout.split(/\r?\n/);
      pendingStdout = lines.pop();
      for (const line of lines) {
        const percent = parseDownloadProgress(line);
        if (percent !== null) onProgress(percent);
      }
    });
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-16000); });
    child.on('error', (error) => finish(Object.assign(error, { stderr })));
    child.on('close', (code, signal) => {
      if (code === 0) finish();
      else finish(Object.assign(new Error(stderr.trim() || `yt-dlp exited with ${code ?? signal}`), { stderr, exitCode: code }));
    });
  });
}

async function readYouTubeInfo(jobDirectory) {
  const infoPath = path.join(jobDirectory, 'source.info.json');
  try {
    const info = JSON.parse(await fsp.readFile(infoPath, 'utf8'));
    return {
      title: String(info.title || '').trim(),
      uploader: String(info.uploader || info.channel || '').trim(),
      webpageUrl: String(info.webpage_url || '').trim(),
      duration: Number(info.duration || 0)
    };
  } catch {
    return { title: '', uploader: '', webpageUrl: '', duration: 0 };
  }
}

async function downloadedSourceFile(jobDirectory) {
  const entries = await fsp.readdir(jobDirectory, { withFileTypes: true }).catch(() => []);
  const media = entries
    .filter((entry) => entry.isFile() && entry.name.startsWith('source.') && !entry.name.endsWith('.json') && !entry.name.endsWith('.part'))
    .map((entry) => path.join(jobDirectory, entry.name));
  return media[0] || null;
}

async function convertToWav(sourcePath, outputPath) {
  await execFileAsync(findMediaTool('ffmpeg'), [
    '-v', 'error', '-y', '-i', sourcePath,
    '-map', '0:a:0', '-vn', '-c:a', 'pcm_s24le', outputPath
  ], { maxBuffer: 1024 * 1024 * 4, timeout: YOUTUBE_CONVERT_TIMEOUT_MS, env: mediaToolEnvironment() });
}

function youtubeDestinationFolder(category) {
  const root = activeVaultRoot();
  if (!root) throw new Error('먼저 사운드 볼트를 열어 주세요.');
  const normalized = normalizeCategoryPath(category);
  if (!normalized || normalized === '미분류') return path.resolve(root);
  const folder = categoryFolderPath(normalized);
  return folder && fs.existsSync(folder) ? folder : path.resolve(root);
}

async function importYouTubeAudio(url, category) {
  const destinationFolder = youtubeDestinationFolder(category);
  const jobDirectory = path.join(temporaryYouTubeDirectory(), crypto.randomUUID());
  await fsp.mkdir(jobDirectory, { recursive: true });
  let destination = '';
  try {
    sendYouTubeProgress({ url, phase: 'download', percent: 0 });
    let lastPercent = -1;
    await runYtDlp(url, jobDirectory, (percent) => {
      if (Math.floor(percent) === Math.floor(lastPercent)) return;
      lastPercent = percent;
      sendYouTubeProgress({ url, phase: 'download', percent });
    });
    const sourcePath = await downloadedSourceFile(jobDirectory);
    if (!sourcePath) throw new Error('yt-dlp가 오디오 파일을 만들지 않았습니다.');
    const info = await readYouTubeInfo(jobDirectory);
    sendYouTubeProgress({ url, phase: 'convert', percent: 100, title: info.title });
    const wavPath = path.join(jobDirectory, 'converted.wav');
    await convertToWav(sourcePath, wavPath);

    // 다운로드는 수 분이 걸릴 수 있으므로 db.sounds 를 건드리는 등록 단계만 동기화 병합에서 보호한다.
    return await withLocalMutation(async () => {
      await fsp.mkdir(destinationFolder, { recursive: true });
      destination = uniqueDestination(destinationFolder, `${safeFileStem(info.title)}.wav`);
      await moveFile(wavPath, destination);
      await indexFiles([destination], { reportProgress: false, allowRestore: true });
      const created = db.sounds.find((item) => normalizedFsPath(item.path) === normalizedFsPath(destination));
      if (!created) throw new Error('변환한 파일을 라이브러리에 추가하지 못했습니다.');
      created.categoryPath = inferCategoryPath(destination);
      created.category = created.categoryPath.split('/').filter(Boolean).pop() || inferCategory(destination);
      const sourceNote = `출처: ${info.webpageUrl || url}${info.uploader ? ` · ${info.uploader}` : ''}`;
      if (!String(created.notes || '').includes(info.webpageUrl || url)) {
        created.notes = created.notes ? `${created.notes}\n${sourceNote}` : sourceNote;
      }
      await saveDb();
      refreshFolderWatchers();
      return { ...librarySnapshot(), importedSound: publicSound(created) };
    });
  } catch (error) {
    if (destination) await fsp.unlink(destination).catch(() => {});
    throw error;
  } finally {
    await fsp.rm(jobDirectory, { recursive: true, force: true }).catch(() => {});
  }
}

ipcMain.handle('youtube:import', async (_event, payload) => {
  const url = canonicalYouTubeUrl(payload?.url);
  if (!url) throw new Error('유튜브 영상 또는 뮤직 주소가 아닙니다.');
  if (youtubeImports.has(url)) throw new Error('같은 영상을 이미 가져오는 중입니다.');
  const job = importYouTubeAudio(url, payload?.category || '');
  youtubeImports.set(url, job);
  try {
    return await job;
  } catch (error) {
    console.error('YouTube import failed:', error);
    throw new Error(youtubeImportErrorMessage(error));
  } finally {
    youtubeImports.delete(url);
  }
});

// 다른 핸들러와 달리 렌더러가 보낸 객체의 path 를 그대로 쓰면 라이브러리에 없는 임의
// 경로가 python 으로 넘어간다. 사운드는 id 로 조회하고, 구간 삽입용 경로는 prepareClip 이
// 만든 임시 폴더 안의 것만 받는다.
ipcMain.handle('resolve:insert', async (_event, payload) => {
  const sound = db.sounds.find((item) => item.id === payload?.id);
  if (!sound?.path) return { ok: false, message: '원본 사운드 파일을 찾을 수 없습니다.' };
  const clipPath = String(payload?.clipPath || '');
  const useClip = Boolean(clipPath) && isTemporaryClipPath(clipPath);
  const target = useClip ? clipPath : sound.path;
  const duration = useClip ? Number(payload?.duration || 0) : Number(sound.duration || 0);
  if (!fs.existsSync(target)) {
    return { ok: false, message: '원본 사운드 파일을 찾을 수 없습니다.' };
  }
  try {
    const script = await fsp.readFile(path.join(__dirname, 'resolve_insert.py'), 'utf8');
    const { stdout } = await execFileAsync(findPython(), [
      '-c', script,
      target,
      String(duration),
      String(sound.sampleRate || 0)
    ], { maxBuffer: 1024 * 1024, timeout: 30000 });
    const line = stdout.trim().split('\n').filter(Boolean).pop();
    return JSON.parse(line);
  } catch (error) {
    const output = error.stdout?.trim().split('\n').filter(Boolean).pop();
    if (output) {
      try { return JSON.parse(output); } catch { /* use generic message below */ }
    }
    return { ok: false, message: `Resolve 연결에 실패했습니다: ${error.message}` };
  }
});

ipcMain.handle('pick:get', () => publicPick());
ipcMain.handle('pick:cancel', () => {
  motionStudioPick = null;
  return null;
});
// 렌더러는 사운드 id 만 보낸다(경로는 라이브러리에서 찾음). 타임라인 배치(맞출 지점·Link)는 Motion Studio 플러그인이 한다.
ipcMain.handle('pick:choose', async (_event, payload) => {
  const request = motionStudioPick;
  if (!request || request.slot === 'preset') return { ok: false, message: 'Motion Studio 효과음 고르기 모드가 아닙니다.' };
  const sound = db.sounds.find((item) => item.id === payload?.id);
  if (!sound?.path || !fs.existsSync(sound.path)) return { ok: false, message: '원본 사운드 파일을 찾을 수 없습니다.' };
  try {
    await writePickReply(request, sound);
  } catch (error) {
    return { ok: false, message: `Motion Studio 에 넘기지 못했습니다: ${error.message}` };
  }
  motionStudioPick = null;
  execFile('open', ['-a', 'DaVinci Resolve'], () => {});   // 고른 뒤 Resolve 로 돌아감(뷰어에서 반영·배치)
  return { ok: true, message: `Motion Studio ${request.slot === 'in' ? 'In' : 'Out'} 효과음: ${sound.title} — Resolve 에서 반영됩니다.` };
});

// ---- Motion 프리셋(모션 + 효과음): 목록·효과음 편집·다른 이름으로 저장·적용 ----
function withSoundInfo(preset) {
  for (const slot of ['in', 'out']) {
    const sound = preset[slot].soundPath ? db.sounds.find((item) => item.path === preset[slot].soundPath) : null;
    preset[slot].soundId = sound?.id || null;
    preset[slot].soundTitle = sound?.title || (preset[slot].sound ? path.basename(preset[slot].sound) : '');
    preset[slot].soundDuration = Number(sound?.duration || 0);
    preset[slot].missing = Boolean(preset[slot].sound) && !fs.existsSync(preset[slot].soundPath);
  }
  return preset;
}
ipcMain.handle('presets:list', () => listPresets().map(withSoundInfo));
ipcMain.handle('presets:update', async (_event, payload) => {
  const slot = payload?.slot === 'Out' ? 'Out' : 'In';
  const settings = { ...(payload?.settings || {}) };
  delete settings.sound;                                   // 경로는 렌더러에서 받지 않는다
  if (payload?.clearSound) settings.sound = '';
  if (payload?.soundId) {
    const sound = db.sounds.find((item) => item.id === payload.soundId);
    if (!sound?.path) throw new Error('라이브러리에서 소리를 찾을 수 없습니다.');
    settings.sound = sound.path;
    if (!('hit' in settings)) settings.hit = 0;
  }
  return withSoundInfo(await updatePresetKeys(String(payload?.file || ''), soundValues(slot, settings)));
});
ipcMain.handle('presets:save-as', async (_event, payload) => withSoundInfo(await savePresetAs(String(payload?.file || ''), payload?.category, payload?.name)));
ipcMain.handle('presets:apply', async (_event, payload) => {
  const request = motionStudioPick;
  if (!request || request.slot !== 'preset') return { ok: false, message: 'Resolve 의 Motion Studio 에서 "Open in Sound Shelf" 로 열었을 때만 적용할 수 있습니다.' };
  const preset = readPreset(String(payload?.file || ''));
  await writePresetReply(request, preset.file);
  motionStudioPick = null;
  execFile('open', ['-a', 'DaVinci Resolve'], () => {});
  return { ok: true, message: `"${preset.name}" 을(를) Motion Studio 에 보냈습니다 — Resolve 에서 모션과 효과음이 들어갑니다.` };
});

// ---- DaVinci Resolve 오프라인 클립 재연결 ----
// Sound Shelf 가 파일을 옮기면 Resolve 미디어 풀의 클립은 옛 경로를 가리켜 오프라인이 된다.
// 열려 있는 Resolve 프로젝트에서 오프라인 클립을 찾아 라이브러리의 현재 파일로 되돌린다.
// 짝짓기는 resolve-relink.js, Resolve 쪽 호출은 resolve_relink.py 가 맡는다.
const RESOLVE_RELINK_DELAY_MS = 2500;
let resolveRelinkTimer = null;
let resolveRelinkInFlight = null;
let resolveRelinkDirty = false;

async function runResolveScript(scriptFile, args, { input = null, timeout = 30000 } = {}) {
  // 상대 경로 = 앱 안의 스크립트, 절대 경로 = Motion Studio 배치 스크립트(고정 경로)
  const script = await fsp.readFile(path.resolve(__dirname, scriptFile), 'utf8');
  return new Promise((resolve, reject) => {
    const child = spawn(findPython(), ['-c', script, ...args], { windowsHide: true });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Resolve 응답 시간이 초과되었습니다.'));
    }, timeout);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    // 스크립트가 일찍 끝나면 stdin 쓰기가 EPIPE 로 실패한다. 결과는 stdout 으로 판단한다.
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', () => {
      clearTimeout(timer);
      const line = stdout.trim().split('\n').filter(Boolean).pop();
      if (!line) {
        reject(new Error(stderr.trim().split('\n').filter(Boolean).pop() || 'Resolve 스크립트가 응답하지 않았습니다.'));
        return;
      }
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(new Error(line));
      }
    });
    child.stdin.end(input === null ? undefined : input);
  });
}

// Resolve 가 꺼져 있을 때마다 python 을 띄워 2초씩 연결을 기다릴 이유가 없다.
function resolveIsRunning() {
  return new Promise((resolve) => {
    execFile('/usr/bin/pgrep', ['-x', 'Resolve'], (error) => resolve(!error));
  });
}

async function relinkResolveClipsNow() {
  const scan = await runResolveScript('resolve_relink.py', ['scan']);
  if (!scan.ok) return { ok: false, message: scan.message };
  const plan = planResolveRelinks(scan.clips, db.sounds, { exists: (filePath) => fs.existsSync(filePath) });
  let relinked = [];
  let failed = [];
  if (plan.relinks.length) {
    const applied = await runResolveScript('resolve_relink.py', ['apply'], {
      input: JSON.stringify({ relinks: plan.relinks })
    });
    if (!applied.ok) return { ok: false, message: applied.message };
    relinked = applied.relinked || [];
    failed = applied.failed || [];
  }
  const summary = {
    ok: true,
    project: scan.project,
    scanned: scan.clips.length,
    relinked: relinked.length,
    failed: failed.length,
    ambiguous: plan.ambiguous.length,
    unmatched: plan.unmatched.length,
    skipped: plan.skipped.length
  };
  return { ...summary, message: describeResolveRelink(summary) };
}

// 수동 버튼과 자동 실행이 겹치면 한 번만 돈다. 두 python 이 같은 클립을 동시에 건드릴 이유가 없다.
function relinkResolveClips() {
  if (!resolveRelinkInFlight) {
    resolveRelinkInFlight = relinkResolveClipsNow().finally(() => { resolveRelinkInFlight = null; });
  }
  return resolveRelinkInFlight;
}

// 경로가 바뀐 직후마다 호출된다. 폴더 이동 하나가 수백 개의 사운드 경로를 바꾸므로 잠시 모았다가
// 한 번만 Resolve 를 훑는다.
function scheduleResolveRelink() {
  if (db.settings.resolveAutoRelink === false) return;
  if (resolveRelinkTimer) clearTimeout(resolveRelinkTimer);
  resolveRelinkTimer = setTimeout(() => {
    resolveRelinkTimer = null;
    runAutoResolveRelink();
  }, RESOLVE_RELINK_DELAY_MS);
}

async function runAutoResolveRelink() {
  if (resolveRelinkInFlight) {
    // 지금 도는 스캔은 방금 바뀐 경로를 못 봤을 수 있다. 끝나면 한 번 더 돈다.
    resolveRelinkDirty = true;
    return;
  }
  try {
    if (!(await resolveIsRunning())) return;
    const result = await relinkResolveClips();
    if (result.ok && result.relinked > 0 && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('library-notice', result.message);
    }
  } catch (error) {
    console.warn('Resolve auto relink failed:', error.message);
  } finally {
    if (resolveRelinkDirty) {
      resolveRelinkDirty = false;
      scheduleResolveRelink();
    }
  }
}

ipcMain.handle('resolve:relink', async () => {
  try {
    return await relinkResolveClips();
  } catch (error) {
    return { ok: false, message: `Resolve 연결에 실패했습니다: ${error.message}` };
  }
});

handleMutation('resolve:set-auto-relink', async (_event, enabled) => {
  db.settings.resolveAutoRelink = Boolean(enabled);
  queueSave();
  return db.settings.resolveAutoRelink;
});

function startNativeDrag(event, filePaths) {
  const files = (Array.isArray(filePaths) ? filePaths : [filePaths])
    .filter((filePath) => filePath && fs.existsSync(filePath))
    .map((filePath) => path.resolve(filePath));
  if (!files.length) return;
  try {
    const iconBuffer = fs.readFileSync(path.join(__dirname, 'drag-icon.png'));
    const icon = nativeImage.createFromBuffer(iconBuffer).resize({ width: 48, height: 48 });
    if (icon.isEmpty()) throw new Error('드래그 아이콘을 읽을 수 없습니다.');
    if (files.length === 1) event.sender.startDrag({ file: files[0], icon });
    else event.sender.startDrag({ files, icon });
  } catch (error) {
    console.error('Native drag failed:', error);
    event.sender.send('drag-error', error.message);
  }
}

ipcMain.on('library:start-drag', startNativeDrag);
ipcMain.on('category:start-drag', (event, categories) => {
  const folders = (Array.isArray(categories) ? categories : [categories]).map((category) => categoryFolderPath(category));
  startNativeDrag(event, folders);
});
