const DEFAULT_SHORTCUTS = {
  search: 'Meta+S', categorySearch: 'Meta+Shift+S', moveCategory: 'Meta+M', editTags: 'Meta+T', addFiles: 'Meta+O',
  addFolder: 'Meta+Shift+O', trash: 'Meta+Backspace', reveal: 'Meta+Shift+R',
  favorite: 'Meta+Shift+F', settings: 'Meta+Comma', playPause: 'Space',
  renameSound: 'Enter',
  insertResolve: 'Meta+F', newSubfolder: 'Meta+Shift+N'
};
const SHORTCUT_LABELS = {
  search: ['전체 라이브러리 검색', '모든 카테고리에서 검색'],
  categorySearch: ['현재 카테고리 검색', '현재 카테고리와 모든 하위 폴더에서 검색'],
  moveCategory: ['카테고리 폴더로 이동', '선택 파일을 실제 카테고리 폴더로 이동'],
  editTags: ['태그 편집', '선택 사운드의 기존 태그 선택·추가·제거'],
  addFiles: ['파일 추가', '오디오 파일 선택'],
  addFolder: ['볼트 열기', '다른 Sound Shelf 볼트 선택'],
  trash: ['원본 파일 삭제', '선택 파일을 macOS 휴지통으로 이동'],
  reveal: ['Finder에서 보기', '선택 파일 위치 열기'],
  favorite: ['즐겨찾기 전환', '선택 사운드 별표 켜기/끄기'],
  settings: ['단축키 설정', '이 설정 화면 열기'],
  playPause: ['재생/일시정지', '선택 사운드 미리 듣기'],
  renameSound: ['사운드 이름 변경', '실제 오디오 파일명을 함께 변경'],
  insertResolve: ['Fairlight로 보내기', '선택 사운드(구간 선택 시 그 구간만)를 Resolve 타임헤드에 삽입'],
  newSubfolder: ['새 하위 폴더', '현재 보고 있는 카테고리 안에 새 폴더 생성']
};

const state = {
  pick: null,   // Motion Studio 효과음 고르기 모드({ label, slot }) — 켜져 있으면 사운드 행에 '넣기' 버튼
  sounds: [],
  loading: true,
  categories: [],
  categoryPaths: [],
  categoryOrder: [],
  watchedFolders: [],
  filter: 'all',
  query: '',
  searchCategoryPath: null,
  selectedId: null,
  selectedIds: new Set(),
  selectionAnchorId: null,
  inspectorOpen: false,
  packDraft: { id: null, dirty: false },
  playingId: null,
  followSelectionPlayback: false,
  playRangeEnd: null,
  waveforms: new Map(),
  waveformLoading: new Set(),
  selections: new Map(),
  shortcuts: { ...DEFAULT_SHORTCUTS },
  view: 'library',
  previewVolume: 0.8,
  resolveAutoRelink: true,
  collapsedCategories: new Set(),
  categoryKeyboardMode: false,
  categoryKeyboardPath: null,
  selectedCategories: new Set(),
  categoryAnchor: null,
  sortBy: 'title',
  sortDirection: 1,
  frozenTitleOrder: null,
  frozenRatingOrder: null,
  minimumRating: 0,
  fileFilter: 'all',
  tagFilters: new Set(),
  tagPanelQuery: '',
  tagPanelCollapsed: localStorage.getItem('sound-shelf-tag-panel-collapsed') === 'true',
  tagPanelHeight: Math.max(140, Number(localStorage.getItem('sound-shelf-tag-panel-height')) || 220),
  tagManagerQuery: '',
  tagManagerSort: 'usage',
  performance: null,
  vault: null,
  updateStatus: null,
  visibleSounds: []
};

const $ = (selector) => document.querySelector(selector);
const list = $('#soundList');
const player = $('#audioPlayer');
const detailWrap = $('#detailWaveformWrap');
const detailCanvas = $('#detailWaveformCanvas');
const detailSelection = $('#detailSelection');
let saveDebounce;
let selectionGesture = null;
let transportAnimationFrame = null;
let volumeSaveDebounce;
let lastAudibleVolume = 0.8;
const VIRTUAL_ROW_HEIGHT = 64;
const VIRTUAL_BUFFER = 8;
let virtualRenderFrame;
let searchDebounce;
let searchKeyboardNavigation = false;
let duplicateGroups = [];
let tagPanelResizeGesture = null;
let tagUndoSnapshot = null;
const miniWaveObserver = new IntersectionObserver((entries) => {
  entries.forEach((entry) => {
    if (!entry.isIntersecting) return;
    const id = entry.target.dataset.waveformId;
    const sound = state.sounds.find((item) => item.id === id);
    if (!sound) return;
    if (state.waveforms.has(id)) drawMiniWaveform(id);
    else ensureWaveform(sound);
  });
}, { root: list, rootMargin: '120px' });

function formatDuration(seconds) {
  if (!seconds) return '—';
  const minutes = Math.floor(seconds / 60);
  const rest = Math.floor(seconds % 60).toString().padStart(2, '0');
  return `${minutes}:${rest}`;
}

function formatDetailedDuration(seconds) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  const minutes = Math.floor(safe / 60);
  const rest = (safe % 60).toFixed(2).padStart(5, '0');
  return `${minutes}:${rest}`;
}

function formatSize(bytes) {
  if (!bytes) return '—';
  const units = ['B', 'KB', 'MB', 'GB'];
  const exponent = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** exponent).toFixed(exponent ? 1 : 0)} ${units[exponent]}`;
}

function escapeHtml(value = '') {
  return String(value).replace(/[&<>'"]/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  })[character]);
}

// encodeURI 는 # 과 ? 를 그대로 둔다. "Drum #3.wav" 는 #3.wav 가 프래그먼트로 잘려
// 존재하지 않는 파일을 가리키게 되고, 재생이 실패하면서 엉뚱한 안내가 뜬다.
function fileUrl(filePath) {
  return `file://${String(filePath).split('/').map(encodeURIComponent).join('/')}`;
}

function selectedSound() {
  return state.sounds.find((sound) => sound.id === state.selectedId);
}

function captureListPosition(movingIds = [], { keepFocusOnReorder = false } = {}) {
  const moving = new Set(movingIds || []);
  const selectedIndex = state.visibleSounds.findIndex((sound) => sound.id === state.selectedId);
  const movingIndex = state.visibleSounds.findIndex((sound) => moving.has(sound.id));
  return {
    scrollTop: list.scrollTop,
    keepFocusOnReorder,
    focusIndex: selectedIndex >= 0
      ? selectedIndex
      : movingIndex >= 0 ? movingIndex : Math.floor(list.scrollTop / VIRTUAL_ROW_HEIGHT)
  };
}

function moveSoundSelectionWithArrow(direction) {
  if (!state.visibleSounds.length) return;
  const previousSelectedId = state.selectedId;
  const continueAudition = Boolean(previousSelectedId
    && state.playingId === previousSelectedId
    && state.followSelectionPlayback);
  const currentIndex = state.visibleSounds.findIndex((sound) => sound.id === state.selectedId);
  const fallbackIndex = direction > 0 ? 0 : state.visibleSounds.length - 1;
  const nextIndex = currentIndex < 0
    ? fallbackIndex
    : Math.max(0, Math.min(state.visibleSounds.length - 1, currentIndex + direction));
  const nextSound = state.visibleSounds[nextIndex];
  if (!nextSound) return;
  state.selectedId = nextSound.id;
  state.selectedIds = new Set([nextSound.id]);
  state.selectionAnchorId = nextSound.id;

  const rowTop = nextIndex * VIRTUAL_ROW_HEIGHT;
  const rowBottom = rowTop + VIRTUAL_ROW_HEIGHT;
  if (rowTop < list.scrollTop) list.scrollTop = rowTop;
  else if (rowBottom > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, rowBottom - list.clientHeight);

  renderVirtualRows();
  updateBatchToolbar();
  renderInspector();
  renderDetailPanel();
  if (continueAudition && nextSound.id !== previousSelectedId) toggleFullPlayback(nextSound);
}

// 짧은 상태 토스트는 서로 덮어써도 되지만, 사용자가 조치해야 하는 알림은 따로 띄운다.
// 같은 칸을 쓰면 뒤이은 "불러왔습니다" 같은 토스트에 곧바로 가려진다.
function showToast(message, duration = 3000, selector = '#scanToast') {
  const toast = $(selector);
  toast.textContent = message;
  toast.classList.remove('hidden');
  clearTimeout(toast.hideTimer);
  toast.hideTimer = setTimeout(() => toast.classList.add('hidden'), duration);
}

function parseSearchQuery(value) {
  const tagTerms = [];
  const lowered = String(value || '').normalize('NFKC').trim().toLocaleLowerCase('ko');
  const textOnly = lowered.replace(/#([^#\s]+)/g, (_match, tag) => {
    const cleaned = normalizedTagKey(tag.replace(/[,;]+$/g, ''));
    if (cleaned) tagTerms.push(cleaned);
    return ' ';
  });
  return {
    textTerms: textOnly.split(/\s+/).map((term) => term.trim()).filter((term) => term && term !== '#'),
    tagTerms: [...new Set(tagTerms)]
  };
}

function compareSoundsForCurrentSort(a, b) {
  let comparison = 0;
  if (state.sortBy === 'title') comparison = a.title.localeCompare(b.title, 'ko', { numeric: true });
  else comparison = Number(a[state.sortBy] || 0) - Number(b[state.sortBy] || 0);
  return comparison * state.sortDirection;
}

function freezeRatingSortOrder() {
  if (state.sortBy !== 'rating' || state.frozenRatingOrder) return;
  state.frozenRatingOrder = [...state.sounds]
    .sort(compareSoundsForCurrentSort)
    .map((sound) => sound.id);
}

function freezeTitleSortOrder() {
  if (state.sortBy !== 'title' || state.frozenTitleOrder) return;
  state.frozenTitleOrder = [...state.sounds]
    .sort(compareSoundsForCurrentSort)
    .map((sound) => sound.id);
}

function filteredSounds() {
  const { textTerms, tagTerms } = parseSearchQuery(state.query);
  const sounds = state.sounds.filter((sound) => {
    if (state.filter === 'favorites' && !sound.favorite) return false;
    if (state.searchCategoryPath) {
      const soundPath = sound.categoryPath || sound.category || '미분류';
      if (soundPath !== state.searchCategoryPath && !soundPath.startsWith(`${state.searchCategoryPath}/`)) return false;
    } else if (state.filter.startsWith('category:')) {
      const selectedPath = state.filter.slice(9);
      const soundPath = sound.categoryPath || sound.category || '미분류';
      if (soundPath !== selectedPath && !soundPath.startsWith(`${selectedPath}/`)) return false;
    }
    if (state.tagFilters.size) {
      const soundTagKeys = new Set((sound.tags || []).map(normalizedTagKey));
      if (![...state.tagFilters].every((tag) => soundTagKeys.has(normalizedTagKey(tag)))) return false;
    }
    if (Number(sound.rating || 0) < state.minimumRating) return false;
    if (state.fileFilter === 'missing' && !sound.missing) return false;
    if (state.fileFilter === 'available' && sound.missing) return false;
    if (state.fileFilter === 'untagged' && (sound.tags || []).length > 0) return false;
    if (!textTerms.length && !tagTerms.length) return true;
    // 파일 이름에서 온 제목은 NFD(자모 분리) 한글일 수 있다. 입력창의 NFC 와 그대로 비교하면
    // "샤킨" 같은 검색이 빈 결과가 된다. 양쪽을 같은 형태로 맞춘다.
    const haystack = [sound.title, sound.fileName, sound.category, sound.categoryPath, sound.notes,
      ...(sound.embeddedTags || []), ...Object.values(sound.embeddedMetadata || {}), sound.pack?.searchText]
      .join(' ').normalize('NFKC').toLocaleLowerCase('ko');
    const tags = (sound.tags || []).map(normalizedTagKey);
    const matchesText = textTerms.every((term) => haystack.includes(term));
    const matchesAnyTag = !tagTerms.length
      || tagTerms.some((term) => tags.some((tag) => tag.includes(term)));
    return matchesText && matchesAnyTag;
  });
  const frozenOrder = state.sortBy === 'title'
    ? state.frozenTitleOrder
    : state.sortBy === 'rating' ? state.frozenRatingOrder : null;
  if (frozenOrder) {
    const positions = new Map(frozenOrder.map((id, index) => [id, index]));
    return sounds.sort((a, b) => {
      const aPosition = positions.get(a.id);
      const bPosition = positions.get(b.id);
      if (aPosition !== undefined && bPosition !== undefined) return aPosition - bPosition;
      if (aPosition !== undefined) return -1;
      if (bPosition !== undefined) return 1;
      return compareSoundsForCurrentSort(a, b);
    });
  }
  return sounds.sort(compareSoundsForCurrentSort);
}

function setLibrary(snapshot, { preserveListPosition = null } = {}) {
  if (!snapshot) return;
  state.sounds = snapshot.sounds || [];
  state.loading = Boolean(snapshot.loading);
  const availableTags = new Map(tagUsageEntries().map((entry) => [entry.key, entry.label]));
  state.tagFilters = new Set([...state.tagFilters]
    .map((tag) => availableTags.get(normalizedTagKey(tag)))
    .filter(Boolean));
  state.categories = snapshot.categories || [];
  state.categoryPaths = snapshot.categoryPaths || snapshot.categories || [];
  state.categoryOrder = snapshot.categoryOrder || [];
  state.watchedFolders = snapshot.watchedFolders || [];
  state.shortcuts = { ...DEFAULT_SHORTCUTS, ...(snapshot.shortcuts || {}) };
  state.previewVolume = Number.isFinite(Number(snapshot.previewVolume)) ? Number(snapshot.previewVolume) : 0.8;
  state.resolveAutoRelink = snapshot.resolveAutoRelink !== false;
  // 영상에서 오디오를 꺼냈거나 건너뛴 파일이 있으면 알린다. 이동 완료 토스트와 겹치지 않게 알림 칸을 쓴다.
  if (snapshot.importReport?.message) showToast(snapshot.importReport.message, 9000, '#noticeToast');
  $('#resolveAutoRelinkToggle').checked = state.resolveAutoRelink;
  state.performance = snapshot.performance || state.performance;
  state.vault = snapshot.vault || null;
  player.volume = state.previewVolume;
  if (state.previewVolume > 0) lastAudibleVolume = state.previewVolume;
  if (snapshot.moved?.oldId && state.selectedId === snapshot.moved.oldId) state.selectedId = snapshot.moved.id;
  if (snapshot.idChanges?.[state.selectedId]) state.selectedId = snapshot.idChanges[state.selectedId];
  if (snapshot.idChanges) state.selectedIds = new Set([...state.selectedIds].map((id) => snapshot.idChanges[id] || id));
  if (snapshot.idChanges?.[state.selectionAnchorId]) state.selectionAnchorId = snapshot.idChanges[state.selectionAnchorId];
  const validIds = new Set(state.sounds.map((sound) => sound.id));
  state.selectedIds = new Set([...state.selectedIds].filter((id) => validIds.has(id)));
  if (snapshot.categoryMove && state.filter.startsWith('category:')) {
    const current = state.filter.slice(9);
    if (current === snapshot.categoryMove.from || current.startsWith(`${snapshot.categoryMove.from}/`)) {
      state.filter = `category:${snapshot.categoryMove.to}${current.slice(snapshot.categoryMove.from.length)}`;
    }
  }
  if (snapshot.categoryMove && state.searchCategoryPath) {
    const current = state.searchCategoryPath;
    if (current === snapshot.categoryMove.from || current.startsWith(`${snapshot.categoryMove.from}/`)) {
      state.searchCategoryPath = `${snapshot.categoryMove.to}${current.slice(snapshot.categoryMove.from.length)}`;
    }
  }
  if (snapshot.categoryMove) {
    state.selectedCategories = new Set([...state.selectedCategories].map((category) => {
      if (category === snapshot.categoryMove.from) return snapshot.categoryMove.to;
      if (category.startsWith(`${snapshot.categoryMove.from}/`)) return `${snapshot.categoryMove.to}${category.slice(snapshot.categoryMove.from.length)}`;
      return category;
    }));
  }
  const validCategories = new Set(state.categoryPaths);
  state.selectedCategories = new Set([...state.selectedCategories].filter((category) => validCategories.has(category)));
  if (state.categoryAnchor && !validCategories.has(state.categoryAnchor)) state.categoryAnchor = null;
  if (preserveListPosition) {
    const nextVisibleSounds = filteredSounds();
    const selectedIndex = nextVisibleSounds.findIndex((sound) => sound.id === state.selectedId);
    const focusIndex = Math.max(0, Math.min(nextVisibleSounds.length - 1, Number(preserveListPosition.focusIndex) || 0));
    const selectionLeftItsRow = preserveListPosition.keepFocusOnReorder
      && selectedIndex >= 0
      && selectedIndex !== focusIndex;
    if (selectedIndex < 0 || selectionLeftItsRow) {
      const nextIndex = focusIndex;
      const nextSound = nextVisibleSounds[nextIndex] || null;
      state.selectedId = nextSound?.id || null;
      state.selectedIds = nextSound ? new Set([nextSound.id]) : new Set();
      state.selectionAnchorId = nextSound?.id || null;
    }
  }
  render();
  if (preserveListPosition) {
    const maximum = Math.max(0, state.visibleSounds.length * VIRTUAL_ROW_HEIGHT - list.clientHeight);
    list.scrollTop = Math.max(0, Math.min(maximum, Number(preserveListPosition.scrollTop) || 0));
    renderVirtualRows();
  }
  if (!$('#tagManagerDialog').classList.contains('hidden')) renderTagManager();
}

function updateVolumeControl() {
  const percent = Math.round(state.previewVolume * 100);
  $('#volumeSlider').value = String(percent);
  $('#volumeValue').textContent = `${percent}%`;
  $('#muteButton').textContent = percent === 0 ? '🔇' : percent < 50 ? '🔉' : '🔊';
  $('#muteButton').setAttribute('aria-label', percent === 0 ? '음소거 해제' : '음소거');
}

function normalizedTagKey(value) {
  return String(value || '').normalize('NFKC').replace(/^#+/, '').replace(/\s+/g, ' ').trim().toLocaleLowerCase('ko');
}

function cleanTagLabel(value) {
  return String(value || '').normalize('NFKC').replace(/^#+/, '').replace(/\s+/g, ' ').trim();
}

function tagUsageEntries() {
  const entries = new Map();
  state.sounds.forEach((sound) => {
    const soundKeys = new Set();
    (sound.tags || []).forEach((rawTag) => {
      const label = cleanTagLabel(rawTag);
      const key = normalizedTagKey(label);
      if (!key || soundKeys.has(key)) return;
      soundKeys.add(key);
      const current = entries.get(key) || { key, label, count: 0 };
      current.count += 1;
      entries.set(key, current);
    });
  });
  return [...entries.values()].sort((a, b) => a.label.localeCompare(b.label, 'ko'));
}

function displayShortcut(value) {
  return String(value || '')
    .replace('Meta', '⌘').replace('Control', '⌃').replace('Alt', '⌥').replace('Shift', '⇧')
    .replace('Backspace', '⌫').replace('Comma', ',').replace('Space', 'Space').replaceAll('+', '');
}

function buildCategoryTree(paths) {
  const root = { children: new Map() };
  paths.forEach((categoryPath) => {
    let parent = root;
    let currentPath = '';
    String(categoryPath).split('/').filter(Boolean).forEach((name) => {
      currentPath = currentPath ? `${currentPath}/${name}` : name;
      if (!parent.children.has(name)) parent.children.set(name, { name, path: currentPath, children: new Map() });
      parent = parent.children.get(name);
    });
  });
  return root;
}

// 폴더별 사운드 수를 한 번에 집계한다. direct = 그 폴더에 직접 든 수, total = 하위 폴더 포함 합계.
function categorySoundCounts() {
  const direct = new Map();
  const total = new Map();
  state.sounds.forEach((sound) => {
    const soundPath = sound.categoryPath || sound.category || '미분류';
    direct.set(soundPath, (direct.get(soundPath) || 0) + 1);
    let currentPath = '';
    String(soundPath).split('/').filter(Boolean).forEach((name) => {
      currentPath = currentPath ? `${currentPath}/${name}` : name;
      total.set(currentPath, (total.get(currentPath) || 0) + 1);
    });
  });
  return { direct, total };
}

function categoryHasChildren(categoryPath) {
  return state.categoryPaths.some((category) => category.startsWith(`${categoryPath}/`));
}

function renderCategoryNodes(nodes, depth = 0, counts = categorySoundCounts()) {
  const orderIndex = new Map(state.categoryOrder.map((category, index) => [category, index]));
  return [...nodes.values()]
    .sort((a, b) => {
      const ai = orderIndex.has(a.path) ? orderIndex.get(a.path) : Number.MAX_SAFE_INTEGER;
      const bi = orderIndex.has(b.path) ? orderIndex.get(b.path) : Number.MAX_SAFE_INTEGER;
      return ai - bi || a.name.localeCompare(b.name, 'ko', { numeric: true });
    })
    .map((node) => {
      const hasChildren = node.children.size > 0;
      const collapsed = state.collapsedCategories.has(node.path);
      const active = state.filter === `category:${node.path}` ? 'active' : '';
      const count = counts.total.get(node.path) || 0;
      const directCount = counts.direct.get(node.path) || 0;
      const countTitle = !hasChildren ? `${count}개`
        : directCount ? `이 폴더 ${directCount}개 · 하위 폴더 포함 ${count}개`
          : `하위 폴더 포함 ${count}개`;
      const children = hasChildren && !collapsed ? renderCategoryNodes(node.children, depth + 1, counts) : '';
      return `<div class="category-tree-node">
        <div class="category-tree-row ${active} ${state.selectedCategories.has(node.path) ? 'multi-selected' : ''} ${state.categoryKeyboardMode && state.categoryKeyboardPath === node.path ? 'keyboard-focused' : ''}" data-category-row="${escapeHtml(node.path)}" draggable="true">
          <button class="tree-toggle ${hasChildren ? '' : 'empty'}" data-category-toggle="${escapeHtml(node.path)}" ${hasChildren ? `aria-expanded="${!collapsed}" title="하위 폴더 ${collapsed ? '펼치기' : '접기'}"` : 'disabled'}>${hasChildren ? (collapsed ? '▶' : '▼') : ''}</button>
          <button class="tree-label" data-category="${escapeHtml(node.path)}" title="${escapeHtml(node.path)}">${escapeHtml(node.name)}</button>
          <b title="${countTitle}">${count}</b>
        </div>${children ? `<div class="category-tree-children">${children}</div>` : ''}
      </div>`;
    }).join('');
}

function renderTagPanel() {
  const tagEntries = tagUsageEntries();
  const tagQuery = normalizedTagKey(state.tagPanelQuery);
  const visibleTagEntries = tagEntries.filter((entry) => !tagQuery || normalizedTagKey(entry.label).includes(tagQuery));
  $('#tagCount').textContent = String(tagEntries.length);
  $('#tagDock').classList.toggle('collapsed', state.tagPanelCollapsed);
  $('#tagDock').style.setProperty('--tag-panel-height', `${state.tagPanelHeight}px`);
  $('#tagPanelToggle').setAttribute('aria-expanded', String(!state.tagPanelCollapsed));
  $('#tagPanelArrow').textContent = state.tagPanelCollapsed ? '▲' : '▼';
  $('#tagFilterInput').value = state.tagPanelQuery;
  $('#tagList').innerHTML = visibleTagEntries.map(({ label, count }) => {
    const active = [...state.tagFilters].some((tag) => normalizedTagKey(tag) === normalizedTagKey(label)) ? 'active' : '';
    return `<button class="nav-item ${active}" data-tag="${escapeHtml(label)}" title="#${escapeHtml(label)}"><span>#</span>${escapeHtml(label)}<b>${count}</b></button>`;
  }).join('') || '<div class="dim category-list-empty">태그 없음</div>';
}

function renderSidebar() {
  $('#allCount').textContent = state.sounds.length;
  $('#favoriteCount').textContent = state.sounds.filter((sound) => sound.favorite).length;
  $('#categoryList').innerHTML = renderCategoryNodes(buildCategoryTree(state.categoryPaths).children)
    || '<div class="dim category-list-empty">카테고리 없음</div>';
  renderTagPanel();
  document.querySelectorAll('.nav-item[data-filter]').forEach((button) => {
    button.classList.toggle('active', button.dataset.filter === state.filter);
  });
  $('#categoryOptions').innerHTML = state.categoryPaths.map((category) => `<option value="${escapeHtml(category)}"></option>`).join('');
  const searchScopeBadge = $('#searchScopeBadge');
  if (state.searchCategoryPath) {
    const categoryName = state.searchCategoryPath.split('/').pop();
    searchScopeBadge.textContent = `${categoryName} · 하위 포함`;
    searchScopeBadge.title = `현재 검색 범위: ${state.searchCategoryPath}와 모든 하위 폴더`;
    searchScopeBadge.classList.add('category');
    $('#searchInput').placeholder = `${categoryName}와 하위 폴더에서 검색`;
    $('#searchShortcutHint').textContent = displayShortcut(state.shortcuts.categorySearch);
  } else {
    searchScopeBadge.textContent = '전체';
    searchScopeBadge.title = '현재 검색 범위: 전체 라이브러리';
    searchScopeBadge.classList.remove('category');
    $('#searchInput').placeholder = '이름·파일·카테고리 검색 · #당황#불행은 둘 중 하나';
    $('#searchShortcutHint').textContent = displayShortcut(state.shortcuts.search);
  }
  if (state.categoryKeyboardMode) requestAnimationFrame(() => {
    const row = [...document.querySelectorAll('#categoryList [data-category-row]')]
      .find((item) => item.dataset.categoryRow === state.categoryKeyboardPath);
    row?.scrollIntoView({ block: 'nearest' });
  });
}

function ratingMarkup(sound, context = 'row') {
  return Array.from({ length: 5 }, (_, index) => {
    const value = index + 1;
    return `<button class="rating-star ${Number(sound.rating || 0) >= value ? 'on' : ''}" data-action="rating" data-rating="${value}" title="${value}점">★</button>`;
  }).join('');
}

function updateBatchToolbar() {
  $('#batchToolbar').classList.toggle('hidden', state.selectedIds.size < 2);
  $('#selectionCount').textContent = `${state.selectedIds.size}개 선택`;
}

function renderVirtualRows() {
  const renderStarted = performance.now();
  const sounds = state.visibleSounds;
  if (!sounds.length) {
    list.innerHTML = '';
    return;
  }
  const viewportHeight = Math.max(list.clientHeight, VIRTUAL_ROW_HEIGHT * 8);
  const start = Math.max(0, Math.floor(list.scrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_BUFFER);
  const end = Math.min(sounds.length, Math.ceil((list.scrollTop + viewportHeight) / VIRTUAL_ROW_HEIGHT) + VIRTUAL_BUFFER);
  const visible = sounds.slice(start, end);
  const rows = visible.map((sound) => {
    const tags = (sound.tags || []).slice(0, 3).map((tag) => `<span class="tag">${escapeHtml(tag)}</span>`).join('');
    const isPlaying = state.playingId === sound.id && !player.paused;
    return `<div class="sound-row ${state.selectedIds.has(sound.id) ? 'selected' : ''}" data-id="${sound.id}" draggable="true">
      <button class="play-button" data-action="play" title="미리 듣기">${isPlaying ? '❚❚' : '▶'}</button>
      <div class="sound-name"><strong>${escapeHtml(sound.title)}</strong><small>${escapeHtml(sound.fileName)}${sound.missing ? ' · 파일 없음' : ''}</small></div>
      <div class="mini-waveform-wrap"><canvas class="mini-waveform" data-waveform-id="${sound.id}"></canvas><div class="mini-playhead"></div></div>
      <span class="category-pill" title="${escapeHtml(sound.categoryPath || sound.category || '미분류')}">${escapeHtml(sound.category || '미분류')}</span>
      <span class="dim">${formatDuration(sound.duration)}</span><span class="dim">${escapeHtml((sound.codec || sound.fileName.split('.').pop()).toUpperCase())}</span><span class="dim">${sound.channels || '—'}</span>
      <div class="rating-stars">${ratingMarkup(sound)}</div><div class="tags">${tags || '<span class="dim">—</span>'}</div>
      <div class="row-actions">${state.pick && !sound.missing ? '<button class="pick-button" data-action="pick" title="이 소리를 Motion Studio 에 넣기">넣기</button>' : ''}<button class="json-button ${sound.pack ? 'has-entry' : ''}" data-action="pack-json" title="${sound.pack ? 'sounds.json 항목 보기·수정' : 'sounds.json 에 항목 추가'}">{ }</button><button class="favorite ${sound.favorite ? 'on' : ''}" data-action="favorite" title="즐겨찾기">★</button><button class="more-button" data-action="inspect" title="사운드 정보 수정">⋯</button></div>
    </div>`;
  }).join('');
  list.innerHTML = `<div class="virtual-spacer"><div class="virtual-window">${rows}</div></div>`;
  list.querySelector('.virtual-spacer').style.height = `${sounds.length * VIRTUAL_ROW_HEIGHT}px`;
  list.querySelector('.virtual-window').style.transform = `translateY(${start * VIRTUAL_ROW_HEIGHT}px)`;
  if (state.performance) state.performance.virtualRenderMs = Number((performance.now() - renderStarted).toFixed(2));
  requestAnimationFrame(() => {
    miniWaveObserver.disconnect();
    list.querySelectorAll('.mini-waveform').forEach((canvas) => {
      miniWaveObserver.observe(canvas);
      if (state.waveforms.has(canvas.dataset.waveformId)) drawMiniWaveform(canvas.dataset.waveformId);
    });
    updateTransportPosition();
  });
}

function renderList() {
  const sounds = filteredSounds();
  state.visibleSounds = sounds;
  const filterName = state.searchCategoryPath ? `${state.searchCategoryPath} · 하위 폴더 검색`
    : state.tagFilters.size ? [...state.tagFilters].map((tag) => `#${tag}`).join(' + ')
    : state.filter === 'all' ? '모든 사운드'
    : state.filter === 'favorites' ? '즐겨찾기'
      : `${state.filter.slice(9)}${categoryHasChildren(state.filter.slice(9)) ? ' · 하위 폴더 포함' : ''}`;
  $('#viewTitle').textContent = filterName;
  $('#resultSummary').textContent = `${sounds.length.toLocaleString()}개의 사운드`;
  const showLoading = state.loading && state.sounds.length === 0;
  const showOnboarding = !state.loading && state.sounds.length === 0;
  const showNoResults = state.sounds.length > 0 && sounds.length === 0;
  $('#loadingState').classList.toggle('hidden', !showLoading);
  $('#emptyState').classList.toggle('hidden', !showOnboarding);
  $('#filterEmptyState').classList.toggle('hidden', !showNoResults);
  list.classList.toggle('hidden', state.sounds.length === 0 || showNoResults);

  updateBatchToolbar();
  renderVirtualRows();
}

function renderInspector() {
  const sound = selectedSound();
  const visible = Boolean(sound && state.inspectorOpen);
  $('#inspector').classList.toggle('hidden', !visible);
  $('.app-shell').classList.toggle('inspector-closed', !visible);
  if (!visible) return;
  $('#editTitle').value = sound.title || '';
  $('#editCategory').value = sound.categoryPath || sound.category || '';
  $('#editTags').value = (sound.tags || []).join(', ');
  $('#editNotes').value = sound.notes || '';
  $('#inspectorRating').innerHTML = ratingMarkup(sound, 'inspector');
  $('#largePlay').textContent = state.playingId === sound.id && !player.paused ? '❚❚' : '▶';
  // value 는 ffprobe 가 파일 내장 태그에서 읽은 값이라 임의의 마크업이 들어올 수 있다.
  $('#soundFacts').innerHTML = [
    ['파일 상태', sound.missing ? '원본 파일 없음 · 재연결 필요' : (sound.technicalError || '정상')],
    ['길이', formatDuration(sound.duration)],
    ['샘플레이트', sound.sampleRate ? `${(sound.sampleRate / 1000).toFixed(1)} kHz` : '—'],
    ['채널', sound.channels || '—'],
    ['코덱', (sound.codec || '—').toUpperCase()],
    ['크기', formatSize(sound.size)],
    ['조성(Key)', currentKeyAnalysis(sound)?.detected ? `${currentKeyAnalysis(sound).display} · ${Math.round(currentKeyAnalysis(sound).confidence * 100)}%` : (currentKeyAnalysis(sound) ? '조성 불명확' : '우클릭하여 분석')],
    ['내장 설명', sound.embeddedMetadata?.description || sound.embeddedMetadata?.comment || '—'],
    ['내장 키워드', (sound.embeddedTags || []).join(', ') || '—']
  ].map(([key, value]) => `<div class="fact"><span>${escapeHtml(key)}</span><b>${escapeHtml(value)}</b></div>`).join('');
  renderPackInfo(sound);
  const seed = [...sound.id.slice(0, 36)].map((character) => parseInt(character, 16));
  $('#waveBars').innerHTML = seed.map(() => '<i></i>').join('');
  [...$('#waveBars').children].forEach((bar, index) => { bar.style.height = `${15 + seed[index] * 4}%`; });
}

// 팩 sounds.json 에서 읽은 정보. 값은 팩 파일에서 왔으므로 모두 escapeHtml 을 거친다.
function renderPackInfo(sound) {
  const pack = sound.pack;
  $('#packInfo').classList.toggle('hidden', !pack);
  if (!pack) return;
  $('#packInfoSource').textContent = `${pack.packName} · ${pack.packFile}`;
  const seconds = (value) => (value === null || value === undefined ? '' : `${Number(value).toFixed(3).replace(/\.?0+$/, '')}초`);
  const rows = [
    ['카테고리', [pack.category, ...Object.values(pack.variant || {})].filter(Boolean).join(' · ')],
    ['성격', pack.character],
    ['맞출 지점', pack.sync ? `${seconds(pack.sync.at)}${pack.sync.meets ? ` · ${pack.sync.meets}` : ''}` : ''],
    ['맞추는 법', pack.sync?.how],
    ['레벨', pack.lufs !== null ? `${pack.lufs} LUFS${pack.truePeak !== null ? ` · 피크 ${pack.truePeak} dBTP` : ''}` : ''],
    ['나레이션 밑', pack.underVoiceoverDb !== null ? `${pack.underVoiceoverDb} dB` : ''],
    ['BPM · 조성', [pack.bpm, pack.key].filter((value) => value !== null && value !== '').join(' · ')],
    ['템포 · 에너지', [pack.tempo, pack.energy].filter(Boolean).join(' · ')],
    ['분위기', (pack.moods || []).join(', ')],
    ['스타일', [...(pack.styles || []), ...(pack.genres || [])].join(', ')],
    ['루프', pack.loopable === null ? '' : (pack.loopable ? '가능' : '아님')],
    ['맞는 길이', pack.fitsSeconds ? `${pack.fitsSeconds[0]}–${pack.fitsSeconds[1]}초` : ''],
    ['속도 조절', pack.rateRange ? `${pack.rateRange[0]}–${pack.rateRange[1]}배` : ''],
    ['함께 쓰기', (pack.pairsWith || []).map((pair) => `${pair.category}: ${pair.how}`).join('\n')],
    ['라이선스', pack.license],
    ...Object.entries(pack.extra || {}).map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])
  ].filter(([, value]) => value !== undefined && value !== null && String(value).trim());
  $('#packFacts').innerHTML = rows
    .map(([key, value]) => `<div class="fact"><span>${escapeHtml(key)}</span><b>${escapeHtml(String(value))}</b></div>`).join('');
  // 고치는 중인 같은 사운드면 입력칸을 덮어쓰지 않는다 (목록 갱신이 와도 쓰던 글이 사라지지 않게).
  if (state.packDraft.id === sound.id && state.packDraft.dirty) return;
  state.packDraft = { id: sound.id, dirty: false };
  $('#packDescription').value = pack.description || '';
  $('#packUseFor').value = (pack.useFor || []).join('\n');
  $('#packAvoidFor').value = (pack.avoidFor || []).join('\n');
  $('#packTags').value = (pack.tags || []).join(', ');
  $('#packSave').disabled = true;
  $('#packRevert').disabled = true;
}

function markPackDraftDirty() {
  const sound = selectedSound();
  if (!sound?.pack) return;
  state.packDraft = { id: sound.id, dirty: true };
  $('#packSave').disabled = false;
  $('#packRevert').disabled = false;
}

async function savePackDraft() {
  const sound = selectedSound();
  if (!sound?.pack || state.packDraft.id !== sound.id) return;
  const lines = (value) => value.split('\n').map((line) => line.trim()).filter(Boolean);
  $('#packSave').disabled = true;
  try {
    const updated = await window.soundLibrary.updatePackInfo({
      id: sound.id,
      edits: {
        description: $('#packDescription').value,
        useFor: lines($('#packUseFor').value),
        avoidFor: lines($('#packAvoidFor').value),
        tags: $('#packTags').value.split(',').map((tag) => tag.trim()).filter(Boolean)
      }
    });
    Object.assign(sound, { pack: updated.pack });
    state.packDraft = { id: sound.id, dirty: false };
    showToast('sounds.json 에 저장했습니다.', 2500);
    render();
  } catch (error) {
    $('#packSave').disabled = false;
    showToast(`팩 정보를 저장하지 못했습니다: ${ipcErrorMessage(error)}`, 6000);
  }
}

// { } 팝업: 사운드의 sounds.json 항목을 입력칸으로 고친다. 원문 JSON 은 '고급' 탭.
// 팩에 없는 사운드는 새 항목 틀로 열어 가까운 sounds.json 에 추가한다.
const packJson = { sound: null, meta: null, original: '', draft: null, tab: 'form', vocab: null, suggested: new Set(), measured: null, busy: false };
const PACK_CHIP_FIELDS = ['use_for', 'avoid_for', 'aliases', 'tags'];

async function packVocab() {
  if (!packJson.vocab) packJson.vocab = await window.soundLibrary.getPackVocab();
  return packJson.vocab;
}

function setPackStatus(message = '', isError = false) {
  $('#packJsonStatus').classList.toggle('error', isError);
  $('#packJsonStatus').textContent = message;
}

function setPackNote(message = '', isError = false) {
  $('#pfSuggestNote').classList.toggle('hidden', !message);
  $('#pfSuggestNote').classList.toggle('error', isError);
  $('#pfSuggestNote').textContent = message;
}

function packDirty() {
  if (packJson.tab === 'raw') return $('#packJsonText').value !== JSON.stringify(packJson.draft, null, 2) || JSON.stringify(packJson.draft) !== packJson.original;
  return JSON.stringify(packJson.draft) !== packJson.original;
}

function refreshPackDirty() {
  if (packJson.tab === 'form') setPackStatus(packDirty() ? '저장하지 않은 변경이 있습니다.' : '');
  $('#packJsonSave').disabled = packJson.busy;
}

// 빈 값은 원래 없던 필드를 새로 만들지 않는다 (팩 파일이 쓸데없이 커지지 않게).
function setDraftField(key, value) {
  const empty = value === '' || value === null || value === undefined || (Array.isArray(value) && !value.length);
  const original = JSON.parse(packJson.original);
  if (empty && !(key in original)) delete packJson.draft[key];
  else packJson.draft[key] = value;
  refreshPackDirty();
}

function renderChipInput(container) {
  const field = container.dataset.field;
  const values = Array.isArray(packJson.draft[field]) ? packJson.draft[field] : [];
  container.innerHTML = values.map((value, index) => `<span class="chip ${packJson.suggested.has(`${field}:${value}`) ? 'suggested' : ''}">${escapeHtml(value)}<button type="button" data-remove="${index}" aria-label="빼기">×</button></span>`).join('')
    + `<input type="text" placeholder="${escapeHtml(values.length ? '' : container.dataset.placeholder || '')}" />`;
}

function addChipValues(container, text) {
  const field = container.dataset.field;
  const additions = String(text || '').split(/[,\n]/).map((value) => value.trim()).filter(Boolean);
  if (!additions.length) return false;
  const values = Array.isArray(packJson.draft[field]) ? [...packJson.draft[field]] : [];
  for (const value of additions) if (!values.includes(value)) values.push(value);
  setDraftField(field, values);
  renderChipInput(container);
  container.querySelector('input').focus();
  return true;
}

function renderSegmented(container, options, value, suggestedKey) {
  container.innerHTML = options.map((option) => `<button type="button" data-value="${escapeHtml(option.id)}" class="${option.id === value ? 'on' : ''} ${option.id === value && packJson.suggested.has(suggestedKey) ? 'suggested' : ''}">${escapeHtml(option.label)}</button>`).join('');
}

function packDuration() {
  return Number(packJson.draft?.duration) || Number(packJson.measured?.analysis?.duration) || Number(packJson.sound?.duration) || 0;
}

function drawPackWave() {
  const canvas = $('#pfWave');
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height || !packJson.sound) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  context.clearRect(0, 0, rect.width, rect.height);
  const waveform = state.waveforms.get(packJson.sound.id);
  if (waveform?.left?.length) {
    const normalized = normalizeWaveform(waveform);
    const combined = normalized.left.map((left, index) => Math.max(left, normalized.right?.[index] || 0));
    const peaks = resamplePeaks(combined, Math.max(60, Math.floor(rect.width / 2)));
    const step = rect.width / peaks.length;
    context.fillStyle = '#9a9a9a';
    peaks.forEach((peak, index) => {
      const height = Math.max(1, peak * rect.height * 0.45);
      context.fillRect(index * step, rect.height / 2 - height, Math.max(1, step - 0.6), height * 2);
    });
  }
  const duration = packDuration();
  const marker = (at, color, width) => {
    if (!duration || at === null || at === undefined || !Number.isFinite(Number(at))) return;
    const x = Math.min(rect.width - 1, Math.max(0, (Number(at) / duration) * rect.width));
    context.fillStyle = color;
    context.fillRect(x - width / 2, 0, width, rect.height);
  };
  marker(packJson.measured?.analysis?.peakAt, '#ffffff33', 1);
  marker(packJson.draft?.sync?.at, '#c9a5ff', 2);
}

function renderPackForm() {
  const draft = packJson.draft;
  const vocab = packJson.vocab || { roles: [], intensities: [] };
  if (document.activeElement !== $('#pfDescription')) $('#pfDescription').value = draft.description || '';
  $('#pfDescription').classList.toggle('suggested', packJson.suggested.has('description'));
  document.querySelectorAll('#packFormPane .chip-input').forEach(renderChipInput);
  renderSegmented($('#pfRole'), vocab.roles, draft.role || '', 'role');
  renderSegmented($('#pfIntensity'), vocab.intensities.map((id) => ({ id, label: { soft: '약하게', medium: '보통', hard: '세게' }[id] || id })), draft.intensity || draft.variant?.intensity || '', 'intensity');
  const at = draft.sync?.at;
  $('#pfSyncLabel').textContent = at === undefined || at === null ? '아직 안 정함' : `${Number(at).toFixed(3)}초${packJson.suggested.has('sync') ? ' (자동)' : ''}`;
  $('#pfSyncMeets').value = draft.sync?.meets || 'instant';
  const m = packJson.measured;
  $('#pfMeasure').textContent = m
    ? [`길이 ${m.analysis.duration}초`, `소리 ${m.analysis.audibleStart}–${m.analysis.audibleEnd}초`, `가장 큰 순간 ${m.analysis.peakAt}초`,
      m.loudness.momentaryMax !== null ? `${m.loudness.momentaryMax} LUFS(400ms)` : '', m.loudness.truePeak !== null ? `피크 ${m.loudness.truePeak} dBTP` : ''].filter(Boolean).join(' · ')
    : (draft.level?.lufs !== undefined ? `팩에 적힌 값: ${draft.level.lufs} LUFS · 길이 ${draft.duration ?? '—'}초` : '측정 전');
  requestAnimationFrame(drawPackWave);
  refreshPackDirty();
}

// 측정값은 비어 있는 필드만 채운다 — 팩이 이미 적어 둔 레벨·타이밍(예: wyzowl 의 150ms 기준)을 덮지 않는다.
async function measurePackSound({ fill = true } = {}) {
  const sound = packJson.sound;
  try {
    const measured = await window.soundLibrary.measurePackSound(sound.id);
    if (packJson.sound !== sound) return;
    packJson.measured = measured;
    if (fill) {
      const draft = packJson.draft;
      if (draft.duration === undefined) setDraftField('duration', measured.fields.duration);
      if (draft.level === undefined && measured.fields.level) setDraftField('level', measured.fields.level);
      if (draft.timing === undefined && measured.fields.timing) setDraftField('timing', measured.fields.timing);
      if (draft.sync === undefined && measured.sync) { setDraftField('sync', { ...measured.sync }); packJson.suggested.add('sync'); }
    }
    renderPackForm();
  } catch (error) {
    $('#pfMeasure').textContent = `측정하지 못했습니다: ${ipcErrorMessage(error)}`;
  }
}

async function openPackJsonDialog(sound) {
  try {
    const [meta] = await Promise.all([window.soundLibrary.getPackEntry(sound.id), packVocab()]);
    Object.assign(packJson, { sound, meta, original: JSON.stringify(meta.entry), draft: structuredClone(meta.entry), tab: 'form', suggested: new Set(), measured: null, busy: false });
    $('#packJsonTitle').textContent = meta.mode === 'edit' ? `사운드 정보 · ${sound.title}` : `사운드 정보 추가 · ${sound.title}`;
    $('#packJsonSubtitle').textContent = meta.mode === 'edit'
      ? `${meta.packFile} 에 저장됩니다.`
      : `${meta.packFile} 에 ${meta.exists ? '추가합니다' : '새로 만들어 추가합니다'}. 설명·쓸 곳·피할 곳을 채우면 AI 가 찾고 고르기 쉬워집니다.`;
    $('#packJsonSave').textContent = meta.mode === 'edit' ? '저장' : 'sounds.json 에 추가';
    $('#pfSuggest').disabled = !packJson.vocab.claudeAvailable;
    $('#pfSuggest').title = packJson.vocab.claudeAvailable ? 'claude -p 로 설명·쓸 곳·피할 곳·태그를 제안받습니다 (저장 전 확인)' : 'claude 명령을 찾지 못했습니다';
    setPackNote('');
    setPackStatus('');
    switchPackTab('form', { force: true });
    $('#packJsonDialog').classList.remove('hidden');
    renderPackForm();
    $('#pfDescription').focus();
    ensureWaveform(sound).then(() => requestAnimationFrame(drawPackWave)).catch(() => {});
    measurePackSound({ fill: meta.mode === 'add' || packJson.draft.sync === undefined });
  } catch (error) {
    showToast(`사운드 정보를 열지 못했습니다: ${ipcErrorMessage(error)}`, 6000);
  }
}

function switchPackTab(tab, { force = false } = {}) {
  if (!force && tab === packJson.tab) return true;
  if (tab === 'form' && packJson.tab === 'raw' && !force) {
    try {
      const value = JSON.parse($('#packJsonText').value);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('항목은 { } 로 감싼 객체여야 합니다.');
      packJson.draft = value;
    } catch (error) {
      setPackStatus(`JSON 오류라 입력 화면으로 돌아갈 수 없습니다: ${error.message}`, true);
      return false;
    }
  }
  packJson.tab = tab;
  document.querySelectorAll('.pack-tab').forEach((button) => button.classList.toggle('on', button.dataset.packTab === tab));
  $('#packFormPane').classList.toggle('hidden', tab !== 'form');
  $('#packJsonText').classList.toggle('hidden', tab !== 'raw');
  $('#packJsonFormat').classList.toggle('hidden', tab !== 'raw');
  if (tab === 'raw') {
    $('#packJsonText').value = JSON.stringify(packJson.draft, null, 2);
    packRawCheck();
  } else {
    renderPackForm();
  }
  return true;
}

function packRawCheck() {
  try {
    const value = JSON.parse($('#packJsonText').value);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('항목은 { } 로 감싼 객체여야 합니다.');
    setPackStatus(packDirty() ? '저장하지 않은 변경이 있습니다.' : '');
    $('#packJsonSave').disabled = packJson.busy;
    return value;
  } catch (error) {
    setPackStatus(`JSON 오류: ${error.message}`, true);
    $('#packJsonSave').disabled = true;
    return null;
  }
}

function closePackJsonDialog({ force = false } = {}) {
  if (!force && packJson.sound && packDirty() && !window.confirm('저장하지 않은 변경이 있습니다. 닫을까요?')) return;
  $('#packJsonDialog').classList.add('hidden');
  packJson.sound = null;
  packJson.meta = null;
}

async function suggestPackEntry() {
  const sound = packJson.sound;
  if (!sound || packJson.busy) return;
  if (packJson.tab === 'raw' && !switchPackTab('form')) return;
  const model = $('#pfModel').value;
  packJson.busy = true;
  $('#pfSuggest').disabled = true;
  setPackNote(`자동 추천 받는 중… 파형·스펙트로그램과 측정값을 Claude 에게 보여 주고 있습니다 (${model === 'haiku' ? '약 25초' : '약 50초'}).`);
  try {
    const { suggestion, measured, seconds } = await window.soundLibrary.suggestPackEntry({ id: sound.id, entry: packJson.draft, model });
    if (packJson.sound !== sound) return;
    packJson.measured = measured;
    const draft = packJson.draft;
    let filled = 0;
    if (!String(draft.description || '').trim() && suggestion.description) {
      setDraftField('description', suggestion.description);
      $('#pfDescription').value = suggestion.description; // 칸에 커서가 있어도 추천 설명은 보이게
      packJson.suggested.add('description');
      filled += 1;
    }
    for (const field of PACK_CHIP_FIELDS) {
      const current = Array.isArray(draft[field]) ? [...draft[field]] : [];
      const fresh = (suggestion[field] || []).filter((value) => !current.includes(value));
      if (!fresh.length) continue;
      fresh.forEach((value) => packJson.suggested.add(`${field}:${value}`));
      setDraftField(field, [...current, ...fresh]);
      filled += fresh.length;
    }
    if (!draft.role && suggestion.role) { setDraftField('role', suggestion.role); packJson.suggested.add('role'); filled += 1; }
    if (!draft.intensity && !draft.variant?.intensity && suggestion.intensity) { setDraftField('intensity', suggestion.intensity); packJson.suggested.add('intensity'); filled += 1; }
    if (!draft.character && suggestion.character) { setDraftField('character', suggestion.character); filled += 1; }
    if (draft.sync === undefined && measured?.sync) { setDraftField('sync', { ...measured.sync }); packJson.suggested.add('sync'); }
    const keptDescription = suggestion.description && draft.description !== suggestion.description ? `\n추천 설명(적용 안 함, 이미 설명이 있음): ${suggestion.description}` : '';
    setPackNote([
      `추천 ${filled}개를 채웠습니다 (${seconds}초${suggestion.confidence !== null ? `, 확신 ${Math.round(suggestion.confidence * 100)}%` : ''}). 보라색 테두리가 추천으로 채운 값입니다 — 확인하고 틀린 건 × 로 빼세요.`,
      suggestion.uncertain ? `확신 없는 부분: ${suggestion.uncertain}` : '',
      keptDescription.trim()
    ].filter(Boolean).join('\n'));
    renderPackForm();
  } catch (error) {
    setPackNote(`자동 추천을 받지 못했습니다: ${ipcErrorMessage(error)}`, true);
  } finally {
    packJson.busy = false;
    $('#pfSuggest').disabled = !packJson.vocab?.claudeAvailable;
    refreshPackDirty();
  }
}

async function savePackJsonDialog() {
  if (!packJson.sound || packJson.busy) return;
  if (packJson.tab === 'raw') {
    const value = packRawCheck();
    if (!value) return;
    packJson.draft = value;
  } else {
    const pending = [...document.querySelectorAll('#packFormPane .chip-input input')].filter((input) => input.value.trim());
    pending.forEach((input) => addChipValues(input.closest('.chip-input'), input.value));
  }
  const { sound, meta } = packJson;
  $('#packJsonSave').disabled = true;
  try {
    const updated = await window.soundLibrary.savePackEntry({
      id: sound.id, mode: meta.mode, entry: packJson.draft, file: meta.file, index: meta.index, mtimeMs: meta.mtimeMs
    });
    Object.assign(sound, { pack: updated.pack });
    state.packDraft = { id: null, dirty: false };
    closePackJsonDialog({ force: true });
    showToast(meta.mode === 'edit' ? 'sounds.json 에 저장했습니다.' : 'sounds.json 에 추가했습니다.', 2500);
    render();
  } catch (error) {
    setPackStatus(`저장하지 못했습니다:\n${ipcErrorMessage(error)}`, true);
    $('#packJsonSave').disabled = false;
  }
}

function renderDetailPanel() {
  const sound = selectedSound();
  $('#auditionPanel').classList.remove('hidden');
  updateVolumeControl();
  if (!sound) {
    $('#detailSoundName').textContent = '목록에서 사운드 이름을 선택하세요';
    $('#detailCurrentTime').textContent = '0:00.00';
    $('#detailTotalTime').textContent = '0:00.00';
    $('#detailPlayButton').textContent = '▶';
    hideDetailWaveformStatus();
    $('#detailSelection').classList.add('hidden');
    $('#createRangeFileButton').classList.add('hidden');
    $('#clearRangeButton').classList.add('hidden');
    $('#detailPlayhead').style.left = '0%';
    const context = detailCanvas.getContext('2d');
    context.clearRect(0, 0, detailCanvas.width, detailCanvas.height);
    return;
  }
  $('#detailSoundName').textContent = sound.title;
  $('#detailTotalTime').textContent = formatDetailedDuration(sound.duration);
  ensureWaveform(sound);
  updateDetailSelection();
  updateTransportDisplay();
  requestAnimationFrame(drawDetailWaveform);
}

function renderUpdateSettings() {
  const status = state.updateStatus || {
    phase: 'idle', currentVersion: '', latestVersion: '', message: '업데이트 정보를 불러오는 중입니다.', progress: 0
  };
  const currentLabel = status.currentVersion ? `v${status.currentVersion}` : '확인 중';
  const latestLabel = status.latestVersion && status.latestVersion !== status.currentVersion
    ? ` · 최신 v${status.latestVersion}`
    : '';
  $('#updateVersionBadge').textContent = `현재 ${currentLabel}${latestLabel}`;
  $('#updateStatusText').textContent = status.message || '업데이트 확인 버튼을 눌러 최신 버전을 확인하세요.';

  const busy = ['checking', 'downloading', 'installing'].includes(status.phase);
  const checkButton = $('#checkUpdateBtn');
  checkButton.disabled = busy || status.phase === 'downloaded';
  checkButton.textContent = status.phase === 'checking'
    ? '확인 중…'
    : status.phase === 'downloading'
      ? `다운로드 ${Math.round(status.progress || 0)}%`
      : '업데이트 확인';
  $('#installUpdateBtn').classList.toggle('hidden', status.phase !== 'downloaded');
  $('#openReleaseBtn').classList.toggle('hidden', !['manual-available', 'error'].includes(status.phase));
  const showProgress = ['downloading', 'downloaded', 'installing'].includes(status.phase);
  $('#updateProgress').classList.toggle('hidden', !showProgress);
  $('#updateProgressBar').style.width = `${Math.max(0, Math.min(100, Number(status.progress) || 0))}%`;
}

function renderSettings() {
  const open = state.view === 'settings';
  document.querySelectorAll('.library-only').forEach((element) => element.classList.toggle('hidden', open));
  $('#settingsPanel').classList.toggle('hidden', !open);
  $('#settingsBtn').classList.toggle('active', open);
  if (!open) return;
  $('#shortcutList').innerHTML = Object.entries(SHORTCUT_LABELS).map(([action, [title, description]]) => `
    <div class="shortcut-row">
      <div><strong>${title}</strong><small>${description}</small></div>
      <button class="shortcut-capture" data-shortcut-action="${action}">${displayShortcut(state.shortcuts[action])}</button>
    </div>`).join('');
  const stats = state.performance;
  if (stats) $('#performanceInfo').textContent = `저장 방식: ${stats.storage} · ${Number(stats.soundCount).toLocaleString()}개 · 로컬 복구 정보 ${formatSize(stats.fileSize)} · 시작 로드 ${stats.loadMs}ms · 가상 목록 ${stats.virtualRenderMs || '—'}ms`;
  $('#vaultName').textContent = state.vault?.name || '열린 볼트 없음';
  $('#vaultPath').textContent = state.vault
    ? `${state.vault.connected === false ? '연결 끊김 · ' : ''}${state.vault.root}`
    : '볼트 폴더를 선택해 주세요.';
  $('#revealVaultBtn').disabled = !state.vault?.connected;
  $('#compactVaultBtn').disabled = !state.vault?.connected;
  $('#moveVaultBtn').disabled = !state.vault?.connected;
  $('#locateVaultBtn').disabled = !state.vault;
  $('#checkVaultBtn').disabled = !state.vault?.connected;
  renderUpdateSettings();
}

function render() {
  renderSidebar();
  renderList();
  renderInspector();
  renderDetailPanel();
  renderSettings();
}

function showDetailWaveformStatus(message, { retry = false } = {}) {
  $('#detailWaveformStatus').textContent = message;
  $('#detailWaveformRetryBtn').classList.toggle('hidden', !retry);
  $('#detailWaveformLoading').classList.remove('hidden');
}

function hideDetailWaveformStatus() {
  $('#detailWaveformLoading').classList.add('hidden');
  $('#detailWaveformRetryBtn').classList.add('hidden');
}

async function ensureWaveform(sound) {
  if (!sound) return;
  if (sound.missing) {
    if (state.selectedId === sound.id) showDetailWaveformStatus('원본 파일이 없어 파형을 만들 수 없습니다. 우클릭하여 재연결해 주세요.');
    return;
  }
  if (state.waveforms.has(sound.id)) {
    const cached = state.waveforms.get(sound.id);
    if (state.selectedId === sound.id && cached?.error) showDetailWaveformStatus(cached.error, { retry: true });
    return;
  }
  if (state.waveformLoading.has(sound.id)) return;
  state.waveformLoading.add(sound.id);
  if (state.selectedId === sound.id) showDetailWaveformStatus('파형 생성 중… Google Drive 파일은 잠시 걸릴 수 있습니다.');
  try {
    const waveform = await window.soundLibrary.getWaveform(sound.id);
    const result = waveform || { left: [], right: [], status: 'error', error: '파형 데이터를 받지 못했습니다.' };
    state.waveforms.set(sound.id, result);
    drawMiniWaveform(sound.id);
    if (state.selectedId === sound.id) {
      drawDetailWaveform();
      if (result?.left?.length) hideDetailWaveformStatus();
      else showDetailWaveformStatus(result.error || '파형을 만들 수 없습니다.', { retry: result.status !== 'missing' });
    }
  } catch (error) {
    const result = { left: [], right: [], status: 'error', error: `파형 생성 요청에 실패했습니다: ${error.message}` };
    state.waveforms.set(sound.id, result);
    if (state.selectedId === sound.id) showDetailWaveformStatus(result.error, { retry: true });
  } finally {
    state.waveformLoading.delete(sound.id);
  }
}

function drawMiniWaveform(id) {
  const canvas = list.querySelector(`.mini-waveform[data-waveform-id="${id}"]`);
  const waveform = state.waveforms.get(id);
  if (!canvas || !waveform?.left?.length) return;
  const rect = canvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  context.clearRect(0, 0, rect.width, rect.height);
  const normalized = normalizeWaveform(waveform);
  const combined = normalized.left.map((left, index) => Math.max(left, normalized.right?.[index] || 0));
  const peaks = resamplePeaks(combined, Math.max(44, Math.floor(rect.width / 1.45)));
  const step = rect.width / peaks.length;
  context.strokeStyle = '#cdcdcd';
  context.lineWidth = Math.max(0.4, Math.min(0.75, step * 0.22));
  context.lineCap = 'round';
  const center = rect.height / 2;
  peaks.forEach((peak, index) => {
    const height = Math.max(1, peak * rect.height * 0.47);
    const x = index * step + step / 2;
    context.beginPath();
    context.moveTo(x, center - height);
    context.lineTo(x, center + height);
    context.stroke();
  });
}

function resamplePeaks(peaks, targetCount) {
  if (!peaks?.length || peaks.length <= targetCount) return peaks || [];
  const bucketSize = peaks.length / targetCount;
  const result = [];
  for (let bucket = 0; bucket < targetCount; bucket += 1) {
    const start = Math.floor(bucket * bucketSize);
    const end = Math.max(start + 1, Math.floor((bucket + 1) * bucketSize));
    let peak = 0;
    for (let index = start; index < Math.min(peaks.length, end); index += 1) peak = Math.max(peak, peaks[index]);
    result.push(peak);
  }
  return result;
}

function normalizeWaveform(waveform) {
  const left = waveform?.left || [];
  const right = waveform?.right || [];
  let maximum = 0;
  left.forEach((peak, index) => { maximum = Math.max(maximum, peak, right[index] || 0); });
  if (maximum <= 0) return { left, right };
  const gain = 1 / maximum;
  const displayFloorDb = -54;
  const shapeForDisplay = (peak) => {
    const normalized = Math.max(0, peak * gain);
    if (normalized <= 0) return 0;
    const decibels = 20 * Math.log10(normalized);
    if (decibels <= displayFloorDb) return 0;
    return Math.min(0.97, ((decibels - displayFloorDb) / -displayFloorDb) * 0.97);
  };
  return {
    left: left.map(shapeForDisplay),
    right: right.map(shapeForDisplay)
  };
}

function drawChannel(context, peaks, width, center, amplitude) {
  if (!peaks?.length) return;
  const step = width / peaks.length;
  context.strokeStyle = '#a7a7a7';
  context.lineWidth = Math.max(0.45, Math.min(0.85, step * 0.24));
  context.lineCap = 'round';
  peaks.forEach((peak, index) => {
    const height = Math.max(1, peak * amplitude);
    const x = index * step + step / 2;
    context.beginPath();
    context.moveTo(x, center - height);
    context.lineTo(x, center + height);
    context.stroke();
  });
}

function drawDetailWaveform() {
  const sound = selectedSound();
  if (!sound || !detailCanvas) return;
  const rect = detailCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return;
  const ratio = window.devicePixelRatio || 1;
  detailCanvas.width = Math.round(rect.width * ratio);
  detailCanvas.height = Math.round(rect.height * ratio);
  const context = detailCanvas.getContext('2d');
  context.scale(ratio, ratio);
  context.clearRect(0, 0, rect.width, rect.height);
  context.strokeStyle = '#2d2d2d';
  context.lineWidth = 1;
  context.beginPath();
  context.moveTo(0, rect.height / 2);
  context.lineTo(rect.width, rect.height / 2);
  context.stroke();
  const waveform = state.waveforms.get(sound.id);
  const hasWaveform = Boolean(waveform?.left?.length);
  if (!hasWaveform) {
    if (sound.missing) {
      showDetailWaveformStatus('원본 파일이 없어 파형을 만들 수 없습니다. 우클릭하여 재연결해 주세요.');
    } else if (waveform?.error) {
      showDetailWaveformStatus(waveform.error, { retry: waveform.status !== 'missing' });
    } else if (state.waveformLoading.has(sound.id)) {
      showDetailWaveformStatus('파형 생성 중… Google Drive 파일은 잠시 걸릴 수 있습니다.');
    }
    return;
  }
  hideDetailWaveformStatus();
  const normalized = normalizeWaveform(waveform);
  const targetCount = Math.max(80, Math.floor(rect.width / 2));
  const combined = normalized.left.map((left, index) => Math.max(left, normalized.right?.[index] || 0));
  const mono = resamplePeaks(combined, targetCount);
  drawChannel(context, mono, rect.width, rect.height * 0.5, rect.height * 0.47);
}

function updateDetailSelection() {
  const sound = selectedSound();
  const selection = sound ? state.selections.get(sound.id) : null;
  detailSelection.classList.toggle('hidden', !selection);
  $('#clearRangeButton').classList.toggle('hidden', !selection);
  $('#createRangeFileButton').classList.toggle('hidden', !selection);
  $('#createRangeFileButton').disabled = Boolean(selection?.path || selection?.preparing);
  $('#createRangeFileButton').textContent = selection?.path
    ? '구간 파일 생성 완료'
    : (selection?.preparing ? 'Resolve용 구간 준비 중…' : '선택 구간 파일 만들기');
  if (!sound || !selection) return;
  detailSelection.style.left = `${(selection.start / sound.duration) * 100}%`;
  detailSelection.style.width = `${((selection.end - selection.start) / sound.duration) * 100}%`;
  detailSelection.classList.toggle('preparing', Boolean(selection.preparing));
  detailSelection.classList.toggle('ready', Boolean(selection.path || selection.dragPath));
  detailSelection.draggable = Boolean(selection.path || selection.dragPath);
  detailSelection.dataset.clipPath = selection.path || selection.dragPath || '';
  const dragStatus = selection.preparing
    ? ' · Resolve용 준비 중'
    : (selection.path || selection.dragPath ? ' · Resolve로 드래그' : ' · 선택됨');
  detailSelection.querySelector('span').textContent = `${formatDetailedDuration(selection.start)} – ${formatDetailedDuration(selection.end)}${dragStatus}`;
}

async function prepareSelectionForDrag(sound, selection) {
  const token = `${selection.start.toFixed(6)}:${selection.end.toFixed(6)}`;
  if (selection.dragPath && selection.dragToken === token) {
    return { ok: true, path: selection.dragPath, duration: selection.end - selection.start };
  }
  if (selection.dragPromise && selection.dragToken === token) return selection.dragPromise;

  selection.dragToken = token;
  selection.dragPath = '';
  selection.preparing = true;
  updateDetailSelection();
  const promise = window.soundLibrary.prepareClip({ id: sound.id, start: selection.start, end: selection.end });
  selection.dragPromise = promise;
  const result = await promise;
  const current = state.selections.get(sound.id);
  if (!current || current.dragToken !== token) {
    return { ok: false, message: '선택 구간이 변경되었습니다. 다시 드래그해 주세요.' };
  }
  current.dragPromise = null;
  current.preparing = false;
  if (result.ok) current.dragPath = result.path;
  updateDetailSelection();
  return result;
}

function waveformRatio(event) {
  const rect = detailWrap.getBoundingClientRect();
  return Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
}

let previewPlaybackRequest = 0;

function pausePreviewPlayback() {
  previewPlaybackRequest += 1;
  state.followSelectionPlayback = false;
  player.pause();
}

async function startPreviewPlayback(sound) {
  const request = ++previewPlaybackRequest;
  try {
    await player.play();
    return request === previewPlaybackRequest;
  } catch (error) {
    if (request !== previewPlaybackRequest || error?.name === 'AbortError') return false;
    if (state.playingId === sound?.id) state.followSelectionPlayback = false;
    const message = sound?.missing
      ? '원본 파일이 없어 재생할 수 없습니다.'
      : '사운드를 재생할 수 없습니다. Google Drive 다운로드 상태나 파일 형식을 확인해 주세요.';
    showToast(message, 5000);
    return false;
  }
}

async function toggleFullPlayback(sound) {
  if (!sound) return;
  if (sound.missing) return showToast('원본 파일이 없어 재생할 수 없습니다.', 5000);
  state.playRangeEnd = null;
  if (state.playingId === sound.id && !player.paused) {
    pausePreviewPlayback();
    return;
  }
  if (state.playingId !== sound.id) {
    player.src = fileUrl(sound.path);
    state.playingId = sound.id;
  }
  await startPreviewPlayback(sound);
}

async function playSelection(sound, selection, resume = false) {
  if (!sound || !selection) return;
  if (sound.missing) return showToast('원본 파일이 없어 재생할 수 없습니다.', 5000);
  if (state.playingId !== sound.id) {
    player.src = fileUrl(sound.path);
    state.playingId = sound.id;
  }
  if (!resume || player.currentTime < selection.start || player.currentTime >= selection.end) player.currentTime = selection.start;
  state.playRangeEnd = selection.end;
  state.followSelectionPlayback = true;
  await startPreviewPlayback(sound);
}

async function seekAndPlay(sound, requestedTime) {
  if (!sound) return;
  if (sound.missing) return showToast('원본 파일이 없어 재생할 수 없습니다.', 5000);
  if (!sound.duration) return showToast('길이 정보를 읽지 못해 해당 위치에서 재생할 수 없습니다.', 5000);
  const targetTime = Math.max(0, Math.min(sound.duration - 0.001, Number(requestedTime) || 0));
  state.playRangeEnd = null;
  if (state.playingId !== sound.id) {
    player.src = fileUrl(sound.path);
    state.playingId = sound.id;
  }
  if (player.readyState < 1) {
    await Promise.race([
      new Promise((resolve) => player.addEventListener('loadedmetadata', resolve, { once: true })),
      new Promise((resolve) => setTimeout(resolve, 800))
    ]);
  }
  try { player.currentTime = targetTime; } catch {}
  updateTransportDisplay();
  state.followSelectionPlayback = true;
  await startPreviewPlayback(sound);
}

async function toggleSelectedPlayback() {
  const sound = selectedSound();
  if (!sound) return;
  if (state.playingId === sound.id && !player.paused) {
    pausePreviewPlayback();
    return;
  }
  state.followSelectionPlayback = true;
  const selection = state.selections.get(sound.id);
  if (selection) return playSelection(sound, selection, true);
  return toggleFullPlayback(sound);
}

function updateTransportPosition() {
  const sound = selectedSound();
  if (!sound) return;
  const isCurrent = state.playingId === sound.id;
  const current = isCurrent ? player.currentTime || 0 : 0;
  $('#detailCurrentTime').textContent = formatDetailedDuration(current);
  $('#detailPlayhead').style.left = `${sound.duration ? Math.min(100, (current / sound.duration) * 100) : 0}%`;
  const playingSound = state.sounds.find((item) => item.id === state.playingId);
  const miniPosition = playingSound?.duration ? Math.min(100, ((player.currentTime || 0) / playingSound.duration) * 100) : 0;
  const previousHead = list.querySelector('.mini-playhead.active');
  const currentRow = state.playingId ? list.querySelector(`.sound-row[data-id="${state.playingId}"]`) : null;
  const currentHead = currentRow?.querySelector('.mini-playhead');
  if (previousHead && previousHead !== currentHead) previousHead.classList.remove('active');
  if (currentHead) {
    currentHead.classList.add('active');
    currentHead.style.left = `${miniPosition}%`;
  }
}

function updateTransportDisplay() {
  const sound = selectedSound();
  updateTransportPosition();
  const isCurrent = Boolean(sound && state.playingId === sound.id);
  $('#detailPlayButton').textContent = isCurrent && !player.paused ? '❚❚' : '▶';
  $('#largePlay').textContent = isCurrent && !player.paused ? '❚❚' : '▶';
  list.querySelectorAll('.sound-row').forEach((row) => {
    const playing = row.dataset.id === state.playingId && !player.paused;
    const button = row.querySelector('.play-button');
    if (button) button.textContent = playing ? '❚❚' : '▶';
  });
}

function stopTransportAnimation() {
  if (transportAnimationFrame !== null) cancelAnimationFrame(transportAnimationFrame);
  transportAnimationFrame = null;
}

function animateTransport() {
  updateTransportPosition();
  if (state.playRangeEnd !== null && player.currentTime >= state.playRangeEnd) {
    pausePreviewPlayback();
    state.playRangeEnd = null;
    return;
  }
  if (!player.paused) transportAnimationFrame = requestAnimationFrame(animateTransport);
}

async function updateSelected(changes) {
  const sound = selectedSound();
  if (!sound) return;
  Object.assign(sound, changes);
  renderList();
  $('#detailSoundName').textContent = sound.title;
  clearTimeout(saveDebounce);
  saveDebounce = setTimeout(async () => {
    try {
      setLibrary(await window.soundLibrary.updateSound({ id: sound.id, ...changes }));
    } catch (error) {
      showToast(`저장하지 못했습니다: ${error.message}`, 4000);
      try { setLibrary(await window.soundLibrary.getLibrary()); } catch {}
    }
  }, 250);
}

function openInputDialog({
  title,
  description,
  value = '',
  placeholder = '',
  options = [],
  suggestions = [],
  confirmWithShiftSpace = false,
  navigateOptions = false,
  confirmWithSpace = false
}) {
  return new Promise((resolve) => {
    const backdrop = $('#inputDialog');
    const form = $('#inputDialogForm');
    const field = $('#inputDialogField');
    const suggestionsPanel = $('#inputDialogSuggestions');
    $('#inputDialogTitle').textContent = title;
    $('#inputDialogDescription').textContent = description;
    field.value = value;
    field.placeholder = placeholder;
    $('#inputDialogOptions').innerHTML = options.map((option) => `<option value="${escapeHtml(option)}"></option>`).join('');
    if (options.length && !navigateOptions) field.setAttribute('list', 'inputDialogOptions');
    else field.removeAttribute('list');
    form.classList.toggle('has-suggestions', suggestions.length > 0 || navigateOptions);
    const normalizeSuggestion = (text) => String(text || '').normalize('NFKC')
      .replace(/\s+/g, ' ').trim().toLocaleLowerCase('ko');
    const searchableOptions = options.map((option) => ({
      value: option,
      normalizedValue: normalizeSuggestion(option)
    }));
    const searchableSuggestions = suggestions.map((item) => ({
      ...item,
      normalizedName: normalizeSuggestion(item.name)
    }));
    let optionSearchActive = false;
    let visibleOptions = searchableOptions;
    let highlightedOption = searchableOptions.find((item) => item.normalizedValue === normalizeSuggestion(value))?.value
      || searchableOptions[0]?.value || '';
    let settled = false;
    let lastWheelSelectionAt = -Infinity;
    let suggestionPlayingId = null;

    const renderOptionSuggestions = () => {
      const query = optionSearchActive ? normalizeSuggestion(field.value) : '';
      visibleOptions = searchableOptions.filter((item) => !query || item.normalizedValue.includes(query));
      if (!visibleOptions.some((item) => item.value === highlightedOption)) {
        highlightedOption = visibleOptions.find((item) => item.normalizedValue === query)?.value
          || visibleOptions[0]?.value || '';
      }
      suggestionsPanel.classList.remove('hidden');
      if (!visibleOptions.length) {
        suggestionsPanel.innerHTML = '<div class="input-dialog-suggestion-empty">일치하는 기존 카테고리가 없습니다.</div>';
        return;
      }
      suggestionsPanel.innerHTML = `
        <div class="input-dialog-suggestion-summary">카테고리 ${visibleOptions.length}개 · 휠/↑↓ 선택 · Space/Enter 이동</div>
        ${visibleOptions.map((item, index) => `<button type="button" class="input-dialog-option${item.value === highlightedOption ? ' active' : ''}" data-input-option-index="${index}" aria-selected="${item.value === highlightedOption}"><strong>${escapeHtml(item.value)}</strong></button>`).join('')}`;
      requestAnimationFrame(() => suggestionsPanel.querySelector('.input-dialog-option.active')?.scrollIntoView({ block: 'nearest' }));
    };

    const renderNameSuggestions = () => {
      const query = normalizeSuggestion(field.value);
      if (!suggestions.length || !query) {
        suggestionsPanel.innerHTML = '';
        suggestionsPanel.classList.add('hidden');
        return;
      }
      const matches = searchableSuggestions
        .filter((item) => item.normalizedName.includes(query))
        .sort((left, right) => {
          const prefixDifference = Number(!left.normalizedName.startsWith(query)) - Number(!right.normalizedName.startsWith(query));
          return prefixDifference || left.name.localeCompare(right.name, 'ko');
        });
      suggestionsPanel.classList.remove('hidden');
      if (!matches.length) {
        suggestionsPanel.innerHTML = '<div class="input-dialog-suggestion-empty">이 키워드가 포함된 기존 사운드가 없습니다.</div>';
        return;
      }
      const visible = matches.slice(0, 8);
      suggestionsPanel.innerHTML = `
        <div class="input-dialog-suggestion-summary">기존 이름 ${matches.length}개 · 클릭하여 중복 사운드 미리듣기${matches.length > visible.length ? ` · 상위 ${visible.length}개 표시` : ''}</div>
        ${visible.map((item) => {
          const playing = item.id && state.playingId === item.id && !player.paused;
          return `<button type="button" class="input-dialog-suggestion${playing ? ' playing' : ''}${item.missing ? ' missing' : ''}" data-name-suggestion-id="${escapeHtml(item.id || '')}"><i>${playing ? '❚❚' : '▶'}</i><span class="input-dialog-suggestion-name"><strong>${escapeHtml(item.name)}</strong><small>${escapeHtml(item.category || '미분류')}</small></span></button>`;
        }).join('')}`;
    };
    const renderSuggestions = () => {
      if (navigateOptions) renderOptionSuggestions();
      else renderNameSuggestions();
    };
    const handleFieldInput = () => {
      if (navigateOptions) {
        optionSearchActive = true;
        highlightedOption = '';
      }
      renderSuggestions();
    };
    const selectedDialogValue = () => navigateOptions
      ? (highlightedOption || field.value.trim())
      : field.value.trim();
    const selectAdjacentOption = (direction) => {
      if (!navigateOptions || !visibleOptions.length || !direction) return;
      const current = visibleOptions.findIndex((item) => item.value === highlightedOption);
      const next = current < 0
        ? (direction > 0 ? 0 : visibleOptions.length - 1)
        : Math.max(0, Math.min(visibleOptions.length - 1, current + direction));
      highlightedOption = visibleOptions[next].value;
      renderOptionSuggestions();
    };
    const handleOptionClick = async (event) => {
      if (!navigateOptions) {
        const button = event.target.closest('[data-name-suggestion-id]');
        if (!button) return;
        const sound = state.sounds.find((item) => item.id === button.dataset.nameSuggestionId);
        if (!sound) return;
        if (sound.missing) {
          showToast('원본 파일이 없어 이 후보를 재생할 수 없습니다.', 5000);
          return;
        }
        suggestionPlayingId = sound.id;
        await toggleFullPlayback(sound);
        renderNameSuggestions();
        field.focus();
        return;
      }
      const button = event.target.closest('[data-input-option-index]');
      if (!button) return;
      const selected = visibleOptions[Number(button.dataset.inputOptionIndex)];
      if (!selected) return;
      highlightedOption = selected.value;
      finish(highlightedOption);
    };
    const handleOptionWheel = (event) => {
      if (!navigateOptions || !visibleOptions.length) return;
      const delta = Math.abs(event.deltaY) >= Math.abs(event.deltaX) ? event.deltaY : event.deltaX;
      if (!delta) return;
      event.preventDefault();
      event.stopPropagation();
      const now = performance.now();
      if (now - lastWheelSelectionAt < 90) return;
      lastWheelSelectionAt = now;
      selectAdjacentOption(delta > 0 ? 1 : -1);
    };
    const refreshSuggestionPlayback = () => {
      if (!settled && !navigateOptions) renderNameSuggestions();
    };
    backdrop.classList.remove('hidden');
    const finish = (result) => {
      if (settled) return;
      settled = true;
      backdrop.classList.add('hidden');
      suggestionsPanel.classList.add('hidden');
      suggestionsPanel.innerHTML = '';
      form.classList.remove('has-suggestions');
      field.removeEventListener('input', handleFieldInput);
      suggestionsPanel.removeEventListener('click', handleOptionClick);
      form.removeEventListener('submit', submit);
      $('#inputDialogCancel').removeEventListener('click', cancel);
      backdrop.removeEventListener('click', outside);
      form.removeEventListener('wheel', handleOptionWheel);
      document.removeEventListener('keydown', handleDialogKeydown, true);
      player.removeEventListener('play', refreshSuggestionPlayback);
      player.removeEventListener('pause', refreshSuggestionPlayback);
      player.removeEventListener('ended', refreshSuggestionPlayback);
      if (suggestionPlayingId && state.playingId === suggestionPlayingId) pausePreviewPlayback();
      suggestionPlayingId = null;
      resolve(result);
    };
    const submit = (event) => { event.preventDefault(); finish(selectedDialogValue()); };
    const cancel = () => finish(null);
    const outside = (event) => { if (event.target === backdrop) finish(null); };
    const handleDialogKeydown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if (navigateOptions && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        event.stopPropagation();
        selectAdjacentOption(event.key === 'ArrowDown' ? 1 : -1);
        return;
      }
      const noCommandModifier = !event.metaKey && !event.ctrlKey && !event.altKey;
      if (confirmWithSpace && event.key === ' ' && !event.shiftKey && noCommandModifier) {
        event.preventDefault();
        event.stopPropagation();
        finish(selectedDialogValue());
        return;
      }
      if (!confirmWithShiftSpace || event.key !== ' ' || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      finish(selectedDialogValue());
    };
    field.addEventListener('input', handleFieldInput);
    suggestionsPanel.addEventListener('click', handleOptionClick);
    form.addEventListener('submit', submit);
    $('#inputDialogCancel').addEventListener('click', cancel);
    backdrop.addEventListener('click', outside);
    form.addEventListener('wheel', handleOptionWheel, { passive: false });
    document.addEventListener('keydown', handleDialogKeydown, true);
    player.addEventListener('play', refreshSuggestionPlayback);
    player.addEventListener('pause', refreshSuggestionPlayback);
    player.addEventListener('ended', refreshSuggestionPlayback);
    requestAnimationFrame(() => { field.focus(); field.select(); renderSuggestions(); });
  });
}

function openTagEditor(ids) {
  return new Promise((resolve) => {
    const selectedSounds = state.sounds.filter((sound) => ids.includes(sound.id));
    if (!selectedSounds.length) return resolve(null);
    const backdrop = $('#tagDialog');
    const form = $('#tagDialogForm');
    const searchField = $('#tagDialogSearch');
    const addButton = $('#tagDialogAdd');
    const choices = $('#tagDialogChoices');
    const selectedPanel = $('#tagDialogSelected');
    const usageByKey = new Map(tagUsageEntries().map((entry) => [entry.key, entry]));
    const labels = new Map([...usageByKey].map(([key, entry]) => [key, entry.label]));
    const selectedCounts = new Map();
    selectedSounds.forEach((sound) => {
      const soundKeys = new Set();
      (sound.tags || []).forEach((rawTag) => {
        const label = cleanTagLabel(rawTag);
        const key = normalizedTagKey(label);
        if (!key || soundKeys.has(key)) return;
        soundKeys.add(key);
        labels.set(key, labels.get(key) || label);
        selectedCounts.set(key, (selectedCounts.get(key) || 0) + 1);
      });
    });
    const initialStates = new Map();
    labels.forEach((_label, key) => {
      const count = selectedCounts.get(key) || 0;
      initialStates.set(key, count === selectedSounds.length ? 'all' : (count > 0 ? 'some' : 'none'));
    });
    const currentStates = new Map(initialStates);
    let settled = false;
    let tagInputComposing = false;
    let addAfterCompositionSpace = false;

    const stateIcon = (tagState) => tagState === 'all' ? '✓' : (tagState === 'some' ? '−' : '＋');
    const tagButtonMarkup = (key) => {
      const label = labels.get(key) || key;
      const tagState = currentStates.get(key) || 'none';
      const usage = usageByKey.get(key)?.count || 0;
      return `<button type="button" class="tag-choice state-${tagState}" data-tag-choice="${escapeHtml(key)}"><i>${stateIcon(tagState)}</i><span>${escapeHtml(label)}</span><b>${usage}</b></button>`;
    };
    const orderedKeys = () => [...labels.keys()].sort((left, right) => {
      const stateOrder = { all: 0, some: 1, none: 2 };
      const stateDifference = stateOrder[currentStates.get(left) || 'none'] - stateOrder[currentStates.get(right) || 'none'];
      const usageDifference = (usageByKey.get(right)?.count || 0) - (usageByKey.get(left)?.count || 0);
      return stateDifference || usageDifference || (labels.get(left) || '').localeCompare(labels.get(right) || '', 'ko');
    });
    const renderTagEditor = () => {
      const query = normalizedTagKey(searchField.value);
      const keys = orderedKeys();
      const selectedKeys = keys.filter((key) => currentStates.get(key) === 'all' || currentStates.get(key) === 'some');
      selectedPanel.innerHTML = selectedKeys.map(tagButtonMarkup).join('');
      const visibleKeys = keys.filter((key) => !query || key.includes(query));
      choices.innerHTML = visibleKeys.map(tagButtonMarkup).join('')
        || '<div class="tag-choice-empty">일치하는 기존 태그가 없습니다. 위의 새 태그 추가를 사용하세요.</div>';
      $('#tagDialogResultCount').textContent = `${visibleKeys.length} / ${keys.length}개`;
      const inputLabel = cleanTagLabel(searchField.value.split(',')[0]);
      const exactKey = normalizedTagKey(inputLabel);
      addButton.disabled = !inputLabel;
      addButton.textContent = exactKey && labels.has(exactKey) ? '이 태그 모두 적용' : '새 태그 추가';
    };
    const toggleTag = (key) => {
      const initial = initialStates.get(key) || 'none';
      const current = currentStates.get(key) || 'none';
      let next;
      if (initial === 'some') next = current === 'some' ? 'all' : (current === 'all' ? 'none' : 'some');
      else next = current === 'all' ? 'none' : 'all';
      currentStates.set(key, next);
      renderTagEditor();
    };
    const addInputTags = () => {
      const rawTags = searchField.value.split(',').map(cleanTagLabel).filter(Boolean);
      if (!rawTags.length) return;
      rawTags.forEach((label) => {
        const key = normalizedTagKey(label);
        if (!key) return;
        labels.set(key, labels.get(key) || label);
        if (!initialStates.has(key)) initialStates.set(key, 'none');
        currentStates.set(key, 'all');
      });
      searchField.value = '';
      renderTagEditor();
      searchField.focus();
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      backdrop.classList.add('hidden');
      form.removeEventListener('submit', submit);
      searchField.removeEventListener('input', renderTagEditor);
      searchField.removeEventListener('keydown', searchKeydown);
      searchField.removeEventListener('compositionstart', compositionStart);
      searchField.removeEventListener('compositionend', compositionEnd);
      addButton.removeEventListener('click', addInputTags);
      choices.removeEventListener('click', choiceClick);
      selectedPanel.removeEventListener('click', choiceClick);
      $('#tagDialogCancel').removeEventListener('click', cancel);
      $('#tagDialogClose').removeEventListener('click', cancel);
      backdrop.removeEventListener('click', outside);
      document.removeEventListener('keydown', dialogKeydown, true);
      resolve(result);
    };
    const submit = (event) => {
      event.preventDefault();
      const addTags = [];
      const removeTags = [];
      labels.forEach((label, key) => {
        const initial = initialStates.get(key) || 'none';
        const current = currentStates.get(key) || 'none';
        if (current === 'all' && initial !== 'all') addTags.push(label);
        if (current === 'none' && initial !== 'none') removeTags.push(label);
      });
      finish({ addTags, removeTags });
    };
    const cancel = () => finish(null);
    const outside = (event) => { if (event.target === backdrop) finish(null); };
    const choiceClick = (event) => {
      const button = event.target.closest('[data-tag-choice]');
      if (button) toggleTag(button.dataset.tagChoice);
    };
    const searchKeydown = (event) => {
      if (event.key === 'Enter' && event.metaKey) return;
      const spaceKey = event.key === ' ' || event.code === 'Space';
      const enterKey = event.key === 'Enter';
      if ((!enterKey && !spaceKey) || event.metaKey || event.ctrlKey || event.altKey) return;
      // 한글 IME 조합을 확정하는 키 입력은 태그 추가나 다이얼로그 적용으로 처리하지 않는다.
      if (tagInputComposing || event.isComposing || event.keyCode === 229) {
        // 한글 조합 중 누른 Space는 조합이 끝난 뒤 완성된 단어 전체를 추가한다.
        if (spaceKey) addAfterCompositionSpace = true;
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (enterKey) {
        form.requestSubmit();
        return;
      }
      addInputTags();
    };
    const compositionStart = () => { tagInputComposing = true; };
    const compositionEnd = () => {
      tagInputComposing = false;
      renderTagEditor();
      if (!addAfterCompositionSpace) return;
      addAfterCompositionSpace = false;
      setTimeout(() => {
        if (!settled) addInputTags();
      }, 0);
    };
    const dialogKeydown = (event) => {
      if (event.key === 'Enter' && event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        form.requestSubmit();
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLocaleLowerCase('ko') === 't') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      const button = event.target.closest?.('[data-tag-choice]');
      if (button && (event.key === ' ' || event.key === 'Enter')) {
        event.preventDefault();
        event.stopPropagation();
        toggleTag(button.dataset.tagChoice);
      }
    };

    $('#tagDialogDescription').textContent = selectedSounds.length === 1
      ? `“${selectedSounds[0].title}”의 태그를 선택하세요. Space 또는 Enter로 연속 추가할 수 있습니다.`
      : `${selectedSounds.length}개 사운드의 태그를 함께 편집합니다. Space 또는 Enter로 연속 추가할 수 있습니다.`;
    searchField.value = '';
    backdrop.classList.remove('hidden');
    form.addEventListener('submit', submit);
    searchField.addEventListener('input', renderTagEditor);
    searchField.addEventListener('keydown', searchKeydown);
    searchField.addEventListener('compositionstart', compositionStart);
    searchField.addEventListener('compositionend', compositionEnd);
    addButton.addEventListener('click', addInputTags);
    choices.addEventListener('click', choiceClick);
    selectedPanel.addEventListener('click', choiceClick);
    $('#tagDialogCancel').addEventListener('click', cancel);
    $('#tagDialogClose').addEventListener('click', cancel);
    backdrop.addEventListener('click', outside);
    document.addEventListener('keydown', dialogKeydown, true);
    renderTagEditor();
    requestAnimationFrame(() => searchField.focus());
  });
}

async function moveSelectedToCategory() {
  const sound = selectedSound();
  if (!sound) return showToast('먼저 이동할 사운드를 선택해 주세요.');
  const category = await openInputDialog({
    title: '카테고리 폴더로 이동',
    description: `“${sound.title}” 파일을 이동할 기존 카테고리를 선택하세요. 마우스 휠·↑↓로 고르고 Space 또는 Enter를 누르세요.`,
    value: sound.categoryPath || sound.category || '', placeholder: '예: Trains/Horn', options: state.categoryPaths,
    navigateOptions: true,
    confirmWithSpace: true
  });
  if (!category) return;
  const existingCategory = state.categoryPaths.find((item) => item.normalize('NFC') === category.normalize('NFC'));
  if (!existingCategory) return showToast('목록에 있는 기존 카테고리 폴더만 선택할 수 있습니다.', 5000);
  showToast(`${existingCategory} 폴더로 파일 이동 중…`, 10000);
  const listPosition = captureListPosition([sound.id]);
  try {
    const snapshot = await window.soundLibrary.moveSoundToCategory({ id: sound.id, category: existingCategory });
    if (!snapshot) return;
    setLibrary(snapshot, { preserveListPosition: listPosition });
    showToast(`파일을 “${existingCategory}” 카테고리 폴더로 이동했습니다.`);
  } catch (error) {
    showToast(`이동 실패: ${error.message}`, 5000);
  }
}

async function editSelectedTags() {
  const ids = selectedIdList();
  if (!ids.length) return showToast('먼저 태그를 편집할 사운드를 선택해 주세요.');
  const changes = await openTagEditor(ids);
  if (!changes) return;
  if (!changes.addTags.length && !changes.removeTags.length) return showToast('변경된 태그가 없습니다.');
  setLibrary(await window.soundLibrary.updateSoundsBatch({ ids, ...changes }));
  showToast(`${ids.length}개 사운드의 태그를 저장했습니다.`);
}

function selectedIdList() {
  if (state.selectedIds.size) return [...state.selectedIds];
  return state.selectedId ? [state.selectedId] : [];
}

function soundIdsWithTag(tag, candidateIds = null) {
  const key = normalizedTagKey(tag);
  const candidates = candidateIds ? new Set(candidateIds) : null;
  return state.sounds
    .filter((sound) => (!candidates || candidates.has(sound.id))
      && (sound.tags || []).some((item) => normalizedTagKey(item) === key))
    .map((sound) => sound.id);
}

function tagRecordsForUndo(ids) {
  const selected = new Set(ids);
  return state.sounds
    .filter((sound) => selected.has(sound.id))
    .map((sound) => ({ id: sound.id, tags: [...(sound.tags || [])] }));
}

function renderTagManager() {
  const entries = tagUsageEntries();
  const query = normalizedTagKey(state.tagManagerQuery);
  const visible = entries.filter((entry) => !query || entry.key.includes(query));
  visible.sort((left, right) => state.tagManagerSort === 'name'
    ? left.label.localeCompare(right.label, 'ko')
    : right.count - left.count || left.label.localeCompare(right.label, 'ko'));
  $('#tagManagerSearch').value = state.tagManagerQuery;
  $('#tagManagerSort').value = state.tagManagerSort;
  $('#tagManagerSummary').textContent = `전체 ${entries.length}개 · 표시 ${visible.length}개 · 총 ${entries.reduce((sum, entry) => sum + entry.count, 0).toLocaleString()}회 사용`;
  $('#tagManagerUndo').disabled = !tagUndoSnapshot;
  $('#tagManagerUndo').textContent = tagUndoSnapshot ? `변경 취소 · ${tagUndoSnapshot.description}` : '마지막 변경 취소';
  $('#tagManagerList').innerHTML = visible.map((entry) => `<div class="tag-manager-row" data-tag-manager-tag="${escapeHtml(entry.label)}">
    <strong>#${escapeHtml(entry.label)}</strong><span class="tag-manager-count">${entry.count}개</span>
    <div class="tag-manager-actions"><button data-tag-manager-action="rename">변경</button></div>
  </div>`).join('') || '<div class="tag-choice-empty">일치하는 태그가 없습니다.</div>';
}

function openTagManager() {
  state.tagManagerQuery = '';
  $('#tagManagerDialog').classList.remove('hidden');
  renderTagManager();
  requestAnimationFrame(() => $('#tagManagerSearch').focus());
}

function closeTagManager() {
  $('#tagManagerDialog').classList.add('hidden');
}

async function commitTagChange(ids, changes, description) {
  const uniqueIds = [...new Set(ids)].filter(Boolean);
  if (!uniqueIds.length) return showToast('변경할 사운드가 없습니다.');
  const before = tagRecordsForUndo(uniqueIds);
  try {
    const snapshot = await window.soundLibrary.updateSoundsBatch({ ids: uniqueIds, ...changes });
    tagUndoSnapshot = { items: before, description };
    setLibrary(snapshot);
    showToast(`${description} · ${uniqueIds.length}개 사운드에 반영했습니다.`);
  } catch (error) {
    showToast(`태그 변경 실패: ${error.message}`, 5000);
  }
}

async function renameManagedTag(tag) {
  const next = await openInputDialog({
    title: '태그 이름 변경',
    description: `#${tag} 태그가 붙은 모든 사운드에서 이름을 변경합니다. 이미 사용 중인 태그 이름은 선택할 수 없습니다.`,
    value: tag,
    placeholder: '새 태그 이름',
    options: tagUsageEntries().map((entry) => entry.label)
  });
  const cleaned = cleanTagLabel(next);
  if (!cleaned || cleaned === tag) return;
  const existing = tagUsageEntries().find((entry) => entry.key === normalizedTagKey(cleaned));
  if (existing && existing.key !== normalizedTagKey(tag)) {
    return showToast(`#${existing.label} 태그가 이미 있습니다. 다른 이름을 입력해 주세요.`, 5000);
  }
  await commitTagChange(soundIdsWithTag(tag), { addTags: [cleaned], removeTags: [tag] }, `#${tag} → #${cleaned}`);
}

async function undoLastTagChange() {
  if (!tagUndoSnapshot) return;
  const undo = tagUndoSnapshot;
  tagUndoSnapshot = null;
  try {
    setLibrary(await window.soundLibrary.setTagsBatch({ items: undo.items }));
    showToast(`${undo.description} 변경을 취소했습니다.`);
  } catch (error) {
    tagUndoSnapshot = undo;
    renderTagManager();
    showToast(`실행 취소 실패: ${error.message}`, 5000);
  }
}

async function addTagsToSelection() {
  return editSelectedTags();
}

async function moveSelectionToCategory() {
  const ids = selectedIdList();
  if (!ids.length) return showToast('먼저 사운드를 선택해 주세요.');
  const category = await openInputDialog({
    title: '선택 항목 카테고리 이동',
    description: `${ids.length}개 원본 파일을 이동할 기존 카테고리를 마우스 휠·↑↓로 고르고 Space 또는 Enter를 누르세요.`,
    placeholder: '목록에서 기존 폴더 선택',
    options: state.categoryPaths,
    navigateOptions: true,
    confirmWithSpace: true
  });
  if (!category) return;
  const existingCategory = state.categoryPaths.find((item) => item.normalize('NFC') === category.normalize('NFC'));
  if (!existingCategory) return showToast('목록에 있는 기존 카테고리 폴더만 선택할 수 있습니다.', 5000);
  showToast(`${ids.length}개 파일 이동 중…`, 20000);
  const listPosition = captureListPosition(ids);
  try {
    const snapshot = await window.soundLibrary.moveSoundsToCategory({ ids, category: existingCategory });
    setLibrary(snapshot, { preserveListPosition: listPosition });
    const movedCount = Number(snapshot.moveResult?.moved ?? ids.length);
    showToast(`${movedCount}개 파일을 이동했습니다.`);
  } catch (error) {
    showToast(`이동 실패: ${error.message}`, 5000);
  }
}

// trashFile 이 false 면 원본은 그대로 두고 목록에서만 뺀다. 그 경로는 자동 스캔이
// 되돌리지 않고, 나중에 앱으로 다시 끌어다 놓으면 태그·별점이 함께 살아난다.
async function trashSelection({ trashFile = true } = {}) {
  const ids = selectedIdList();
  if (!ids.length) return;
  if (state.playingId && ids.includes(state.playingId)) pausePreviewPlayback();
  const listPosition = captureListPosition(ids);
  const label = trashFile ? '휴지통으로 이동' : '라이브러리에서 제거';
  showToast(`${ids.length}개를 ${label}하는 중…`, 15000);
  try {
    const snapshot = await window.soundLibrary.removeSoundsBatch({ ids, trashFile });
    state.inspectorOpen = false;
    setLibrary(snapshot, { preserveListPosition: listPosition });
    const result = snapshot.removeResult;
    if (result?.failures?.length) {
      const first = result.failures[0];
      showToast(`${result.removed}개 처리 · ${result.failures.length}개 실패 (${first.fileName}: ${first.message})`, 8000);
      return;
    }
    showToast(trashFile
      ? `${ids.length}개 파일을 휴지통으로 이동했습니다.`
      : `${ids.length}개를 라이브러리에서 제거했습니다. 원본 파일은 그대로 있습니다.`, 4000);
  } catch (error) {
    showToast(`삭제 실패: ${error.message}`, 5000);
  }
}

async function moveSelectedToFolder() {
  const sound = selectedSound();
  if (!sound) return showToast('먼저 이동할 사운드를 선택해 주세요.');
  try {
    const snapshot = await window.soundLibrary.moveSoundToFolder(sound.id);
    if (!snapshot) return;
    setLibrary(snapshot);
    showToast('파일을 선택한 폴더로 이동했습니다.');
  } catch (error) {
    showToast(`이동 실패: ${error.message}`, 5000);
  }
}

async function createCategoryFolder(parentCategory = '') {
  const rootLevel = !parentCategory || parentCategory === '미분류';
  const vaultName = state.vault?.name || '현재 볼트';
  const name = await openInputDialog({
    title: rootLevel ? '새 최상위 카테고리' : '새 하위 폴더',
    description: rootLevel
      ? `“${vaultName}” 바로 아래에 만들 최상위 폴더 이름을 입력하세요.`
      : `“${parentCategory}” 안에 만들 하위 폴더 이름을 입력하세요.`,
    placeholder: rootLevel ? '새 최상위 폴더' : '새 하위 폴더'
  });
  if (!name) return;
  try {
    setLibrary(await window.soundLibrary.createCategoryFolder({ parentCategory: rootLevel ? '' : parentCategory, name }));
    if (!rootLevel) state.collapsedCategories.delete(parentCategory);
    renderSidebar();
    showToast(rootLevel ? '새 최상위 카테고리 폴더를 만들었습니다.' : '새 하위 폴더를 만들었습니다.');
  } catch (error) {
    showToast(`폴더 생성 실패: ${error.message}`, 5000);
  }
}

async function renameCategory(category) {
  const oldName = category.split('/').pop();
  const name = await openInputDialog({
    title: '폴더 이름 변경', description: `“${category}” 폴더의 새 이름을 입력하세요.`, value: oldName
  });
  if (!name || name === oldName) return;
  try {
    setLibrary(await window.soundLibrary.renameCategoryFolder({ category, name }));
    showToast('폴더 이름을 변경했습니다.');
  } catch (error) {
    showToast(`이름 변경 실패: ${error.message}`, 5000);
  }
}

async function trashSelectedCategories() {
  const categories = pruneNestedCategories([...state.selectedCategories]);
  if (!categories.length) return;
  try {
    if (state.filter.startsWith('category:')) {
      const current = state.filter.slice(9);
      if (categories.some((category) => current === category || current.startsWith(`${category}/`))) state.filter = 'all';
    }
    state.selectedCategories.clear();
    state.categoryAnchor = null;
    setLibrary(await window.soundLibrary.trashCategoryFolders(categories));
    showToast(`${categories.length}개 폴더를 휴지통으로 이동했습니다.`);
  } catch (error) {
    showToast(`폴더 삭제 실패: ${error.message}`, 5000);
  }
}

async function trashCategory(category) {
  try {
    if (state.filter === `category:${category}` || state.filter.startsWith(`category:${category}/`)) state.filter = 'all';
    setLibrary(await window.soundLibrary.trashCategoryFolder(category));
    showToast('폴더를 휴지통으로 이동했습니다.');
  } catch (error) {
    showToast(`폴더 삭제 실패: ${error.message}`, 5000);
  }
}

async function addFilesToCategory(category) {
  try {
    const snapshot = await window.soundLibrary.addFilesToCategory(category);
    if (snapshot) {
      setLibrary(snapshot);
      showToast('파일을 폴더로 이동했습니다.');
    }
  } catch (error) {
    showToast(`파일 추가 실패: ${error.message}`, 5000);
  }
}

let contextTarget = null;

function currentKeyAnalysis(sound) {
  const analysis = sound?.keyAnalysis;
  return window.KeyAnalysis.isCurrentKeyAnalysis(analysis, sound) ? analysis : null;
}

function keyConfidenceLabel(confidence) {
  const value = Number(confidence || 0);
  if (value >= 0.75) return '높음';
  if (value >= 0.52) return '보통';
  return '낮음';
}

function signedPitchValue(value, digits = 0) {
  const number = Number(value || 0);
  const normalized = Math.abs(number) < (0.5 * (10 ** -digits)) ? 0 : number;
  return `${normalized > 0 ? '+' : ''}${normalized.toFixed(digits)}`;
}

function renderPitchTargetGuide(analysis) {
  const select = $('#pitchTargetKey');
  const output = $('#pitchGuideOutput');
  if (!select || !output || !window.PitchGuide) return;
  const sourceIndex = window.PitchGuide.sourceIndexForKey(analysis.key);
  if (sourceIndex < 0) {
    output.textContent = '분석된 기준음을 피치 계산에 사용할 수 없습니다.';
    return;
  }
  const update = () => {
    const [targetIndex, targetMode] = select.value.split(':');
    const guide = window.PitchGuide.calculatePitchGuide({
      sourceIndex,
      sourceMode: analysis.mode,
      tuningCents: analysis.tuningCents,
      targetIndex: Number(targetIndex),
      targetMode
    });
    const direction = guide.totalCents > 0 ? '올리기' : guide.totalCents < 0 ? '내리기' : '조절 없음';
    output.innerHTML = `
      <div class="pitch-guide-summary"><strong>${direction}</strong><span>가장 가까운 음정으로 이동</span></div>
      <div class="pitch-guide-values">
        <div><span>Pitch</span><b>${signedPitchValue(guide.pitchSemitones)} semitone</b></div>
        <div><span>Cents</span><b>${signedPitchValue(guide.fineCents, 1)} cent</b></div>
        <div><span>총 이동량</span><b>${signedPitchValue(guide.totalSemitones, 3)} semitone</b></div>
      </div>
      ${guide.modeMismatch ? '<p class="pitch-guide-warning">목표의 장·단조가 다릅니다. 피치 조절은 기준음만 맞추며 Major와 Minor의 성격 자체는 바꾸지 못합니다.</p>' : ''}
      ${Number(analysis.confidence || 0) < 0.52 ? '<p class="pitch-guide-warning">분석 신뢰도가 낮습니다. BGM과 함께 들어보고 ±1 semitone 주변도 비교해 보세요.</p>' : ''}`;
  };
  select.addEventListener('change', update);
  update();
}

function showKeyAnalysisResult(sound, analysis) {
  const confidence = Math.round(Number(analysis?.confidence || 0) * 100);
  $('#resultsTitle').textContent = '사운드 조성(Key) 분석';
  if (analysis?.detected) {
    $('#resultsContent').innerHTML = `
      <div class="key-result">
        <div class="key-result-name">${escapeHtml(analysis.display)}</div>
        <div class="key-result-korean">${escapeHtml(analysis.korean)} · Camelot ${escapeHtml(analysis.camelot)}</div>
        <div class="key-metrics">
          <div><span>신뢰도</span><b>${confidence}% · ${keyConfidenceLabel(analysis.confidence)}</b></div>
          <div><span>튜닝 편차</span><b>${Number(analysis.tuningCents || 0) >= 0 ? '+' : ''}${Number(analysis.tuningCents || 0).toFixed(1)} cent</b></div>
          <div><span>분석 대상</span><b>${escapeHtml(sound.title)}</b></div>
        </div>
        <p class="key-explanation">장·단조 프로파일, 코드 구성음, 시간대별 음정 안정성과 잡음 비율을 함께 분석한 결과입니다.</p>
        <div class="key-alternatives"><strong>가까운 후보</strong>${(analysis.alternatives || []).map((candidate) => `<span>${escapeHtml(candidate.display)} · ${escapeHtml(candidate.camelot)}</span>`).join('')}</div>
        <section class="pitch-target-guide">
          <div class="pitch-target-heading"><div><strong>BGM 목표 조성에 맞추기</strong><small>목표 Key를 선택하면 Pitch와 Cents 조절값을 계산합니다.</small></div>
            <select id="pitchTargetKey">${window.PitchGuide.targetKeys().map((target) => `<option value="${target.index}:${target.mode}" ${target.index === window.PitchGuide.sourceIndexForKey(analysis.key) && target.mode === analysis.mode ? 'selected' : ''}>${escapeHtml(target.display)} · ${escapeHtml(target.korean)} · ${target.camelot}</option>`).join('')}</select>
          </div>
          <div id="pitchGuideOutput"></div>
        </section>
      </div>`;
    renderPitchTargetGuide(analysis);
  } else {
    $('#resultsContent').innerHTML = `
      <div class="key-result uncertain">
        <div class="key-result-name">조성 불명확</div>
        <div class="key-result-korean">${escapeHtml(analysis?.reason || '이 사운드에서 안정적인 조성을 찾지 못했습니다.')}</div>
        <div class="key-metrics"><div><span>추정 신뢰도</span><b>${confidence}% · 낮음</b></div><div><span>분석 대상</span><b>${escapeHtml(sound.title)}</b></div></div>
        <p class="key-explanation">충격음·노이즈·짧은 효과음에는 음악적인 Key가 없을 수 있으므로 임의의 조성을 표시하지 않습니다.</p>
        ${(analysis?.alternatives || []).length ? `<div class="key-alternatives"><strong>참고 후보(미확정)</strong>${analysis.alternatives.map((candidate) => `<span>${escapeHtml(candidate.display)} · ${escapeHtml(candidate.camelot)}</span>`).join('')}</div>` : ''}
      </div>`;
  }
  $('#resultsDialog').classList.remove('hidden');
}

async function analyzeSelectedKey(force = true) {
  const sound = selectedSound();
  if (!sound) return showToast('먼저 조성을 분석할 사운드를 선택해 주세요.');
  if (sound.missing) return showToast('원본 파일을 찾을 수 없습니다.');
  showToast('조성(Key)을 분석하는 중… 긴 BGM은 시간이 조금 걸릴 수 있습니다.', 240000);
  try {
    const snapshot = await window.soundLibrary.analyzeKey({ id: sound.id, force });
    const analysis = snapshot.keyAnalysisResult?.analysis;
    setLibrary(snapshot);
    const updated = state.sounds.find((item) => item.id === sound.id) || sound;
    showKeyAnalysisResult(updated, analysis);
    showToast(analysis.detected ? `${analysis.display} · 신뢰도 ${Math.round(analysis.confidence * 100)}%` : '안정적인 조성을 찾지 못했습니다.', 6000);
  } catch (error) {
    showToast(error.message, 7000);
  }
}

function hideContextMenu() {
  $('#contextMenu').classList.add('hidden');
  contextTarget = null;
}

function showContextMenu(event, target) {
  event.preventDefault();
  contextTarget = target;
  const menu = $('#contextMenu');
  if (target.type === 'category') {
    const protectedRoot = target.category === '미분류';
    const hasChildren = state.categoryPaths.some((category) => category.startsWith(`${target.category}/`));
    const collapsed = state.collapsedCategories.has(target.category);
    menu.innerHTML = `
      ${hasChildren ? `<button data-context-action="toggle-category">하위 폴더 ${collapsed ? '펼치기' : '접기'}</button><div class="separator"></div>` : ''}
      <button data-context-action="new-folder">${protectedRoot ? '새 최상위 폴더' : '새 하위 폴더'}</button>
      <button data-context-action="add-files">이 폴더에 파일 추가…</button>
      <button data-context-action="reveal-category">Finder에서 보기</button>
      ${!protectedRoot && target.category.includes('/') ? '<button data-context-action="move-category-up">상위 폴더로 한 단계 이동</button>' : ''}
      ${protectedRoot ? '' : '<div class="separator"></div><button data-context-action="rename-category">이름 변경…</button><button class="danger" data-context-action="trash-category">폴더를 휴지통으로</button>'}
      ${state.selectedCategories.size > 1 && state.selectedCategories.has(target.category)
        ? `<div class="separator"></div><button class="danger" data-context-action="trash-selected-categories">선택한 ${state.selectedCategories.size}개 폴더를 휴지통으로</button>`
        : ''}`;
  } else if (target.type === 'tag') {
    const count = soundIdsWithTag(target.tag).length;
    menu.innerHTML = `
      <div class="context-menu-label">#${escapeHtml(target.tag)} · ${count}개 사운드</div>
      <button data-context-action="rename-tag">태그 이름 전체 변경…</button>
      <button data-context-action="manage-tags">태그 이름 관리…</button>`;
  } else {
    const targetSound = state.sounds.find((sound) => sound.id === target.id);
    const keyAnalysis = currentKeyAnalysis(targetSound);
    const selectedSoundCount = state.selectedIds.has(target.id) ? state.selectedIds.size : 1;
    menu.innerHTML = `
      ${targetSound?.missing ? '<button data-context-action="relink-sound">누락 파일 재연결…</button><div class="separator"></div>' : ''}
      ${keyAnalysis ? `<button data-context-action="view-key">조성(Key): ${escapeHtml(keyAnalysis.detected ? `${keyAnalysis.display} · ${Math.round(keyAnalysis.confidence * 100)}%` : '불명확')}</button><button data-context-action="analyze-key">조성 다시 분석…</button><div class="separator"></div>` : '<button data-context-action="analyze-key">조성(Key) 분석…</button><div class="separator"></div>'}
      <button data-context-action="rename-sound">이름 변경…</button>
      <button data-context-action="move-category">카테고리 폴더로 이동…</button>
      <button data-context-action="move-folder">다른 폴더로 이동…</button>
      <button data-context-action="reveal-sound">Finder에서 보기</button>
      <div class="separator"></div>
      <button data-context-action="unlink-sound">${selectedSoundCount > 1 ? `선택한 ${selectedSoundCount}개를 라이브러리에서만 제거` : '라이브러리에서만 제거 (파일은 유지)'}</button>
      <button class="danger" data-context-action="trash-sound">${selectedSoundCount > 1 ? `선택한 ${selectedSoundCount}개 파일을 휴지통으로` : '원본 파일을 휴지통으로'}</button>`;
  }
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(event.clientX, window.innerWidth - rect.width - 8)}px`;
  menu.style.top = `${Math.min(event.clientY, window.innerHeight - rect.height - 8)}px`;
}

async function trashSelected() {
  return trashSelection();
}

async function toggleFavoriteSelected() {
  const ids = selectedIdList();
  if (!ids.length) return showToast('먼저 사운드를 선택해 주세요.');
  const selected = state.sounds.filter((sound) => ids.includes(sound.id));
  const favorite = !selected.every((sound) => sound.favorite);
  try {
    setLibrary(await window.soundLibrary.updateSoundsBatch({ ids, updates: { favorite } }));
  } catch (error) {
    showToast(`즐겨찾기 변경 실패: ${error.message}`, 4000);
  }
}

async function updateRatingsWithoutReordering(ids, rating) {
  const soundIds = [...new Set(ids || [])].filter((id) => state.sounds.some((sound) => sound.id === id));
  if (!soundIds.length) return null;
  const listPosition = captureListPosition(soundIds);
  const previousFrozenOrder = state.frozenRatingOrder;
  freezeRatingSortOrder();
  try {
    const snapshot = await window.soundLibrary.updateSoundsBatch({ ids: soundIds, updates: { rating } });
    setLibrary(snapshot, { preserveListPosition: listPosition });
    return snapshot;
  } catch (error) {
    state.frozenRatingOrder = previousFrozenOrder;
    throw error;
  }
}

async function setSelectedRating(rating) {
  const ids = selectedIdList();
  if (!ids.length) return showToast('별점을 지정할 사운드를 먼저 선택해 주세요.');
  const value = Math.max(1, Math.min(5, Number(rating) || 1));
  try {
    await updateRatingsWithoutReordering(ids, value);
    showToast(ids.length === 1
      ? `별점 ${value}점을 지정했습니다.`
      : `${ids.length}개 사운드에 별점 ${value}점을 지정했습니다.`);
  } catch (error) {
    showToast(`별점 지정 실패: ${error.message}`, 5000);
  }
}

function openSettings() {
  state.view = 'settings';
  state.inspectorOpen = false;
  render();
  loadSoundPacks();
}

// ---- 사운드 팩 받기 (설정) ----
let soundPackCatalog = { vaultOpen: false, packs: [] };
let soundPackInstalling = null;

function formatPackSize(bytes) {
  const megabytes = Number(bytes) / 1024 / 1024;
  return megabytes >= 1000 ? `약 ${(megabytes / 1024).toFixed(1)}GB` : `약 ${Math.round(megabytes)}MB`;
}

function renderSoundPacks() {
  const list = $('#packList');
  if (!list) return;
  const busy = soundPackInstalling || soundPackCatalog.packs.find((pack) => pack.installing)?.id || null;
  list.innerHTML = soundPackCatalog.packs.map((pack) => {
    let state = '';
    let button = `<button class="primary-button" data-pack-install="${escapeHtml(pack.id)}" ${busy || !soundPackCatalog.vaultOpen ? 'disabled' : ''}>받기</button>`;
    if (pack.manual) {
      state = pack.installed ? '가져온 파일 있음' : (busy === pack.id ? '가져오는 중…' : '');
      button = `<button class="primary-button" data-pack-import="${escapeHtml(pack.id)}" ${busy || !soundPackCatalog.vaultOpen ? 'disabled' : ''}>받은 파일 가져오기</button>`;
    } else if (pack.installed) {
      state = '받음';
      button = '';
    } else if (pack.present) {
      state = '볼트에 이미 있음';
      button = `<button class="subtle-button" data-pack-install="${escapeHtml(pack.id)}" ${busy || !soundPackCatalog.vaultOpen ? 'disabled' : ''}>한 벌 더 받기</button>`;
    } else if (busy === pack.id) {
      state = '받는 중…';
      button = '';
    }
    return `<div class="pack-card">
      <div>
        <h3>${escapeHtml(pack.name)}</h3>
        <p class="pack-meta">${[pack.publisher, pack.count ? `${Number(pack.count).toLocaleString('ko')}개` : '', pack.quality,
    pack.sizeNote || formatPackSize(pack.approxBytes), pack.licenseLabel].filter(Boolean).map(escapeHtml).join(' · ')}</p>
        <p>${escapeHtml(pack.description)}</p>
        ${pack.attribution ? `<p class="pack-credit">영상에 넣을 출처 표기: ${escapeHtml(pack.attribution)}</p>` : ''}
        ${pack.installed ? `<p class="pack-credit">위치: ${escapeHtml(pack.folder)}</p>` : ''}
      </div>
      <div class="pack-actions">
        ${state ? `<span class="pack-state">${state}</span>` : ''}
        ${button}
        <button class="subtle-button" data-pack-home="${escapeHtml(pack.id)}">${pack.manual ? '공식 페이지 열기' : '소개 페이지'}</button>
      </div>
    </div>`;
  }).join('') + (soundPackCatalog.vaultOpen ? '' : '<p class="performance-info">먼저 볼트를 열면 팩을 받을 수 있습니다.</p>');
}

async function loadSoundPacks() {
  try {
    soundPackCatalog = await window.soundLibrary.listSoundPacks();
  } catch (error) {
    showToast(`사운드 팩 목록을 불러오지 못했습니다: ${error.message}`, 6000);
  }
  renderSoundPacks();
}

function showPackProgress(percent, message) {
  $('#packProgress').classList.remove('hidden');
  $('#packProgressBar').style.width = `${Math.max(0, Math.min(100, Number(percent) || 0))}%`;
  $('#packProgressText').textContent = message || '';
  $('#packProgressText').classList.toggle('hidden', !message);
}

function hidePackProgress() {
  $('#packProgress').classList.add('hidden');
  $('#packProgressText').classList.add('hidden');
}

async function installSoundPackWithFeedback(id) {
  const pack = soundPackCatalog.packs.find((candidate) => candidate.id === id);
  if (!pack || soundPackInstalling) return;
  const note = pack.attribution ? '\n\n이 팩은 CC BY 4.0 입니다. 영상에 쓰면 출처 표기가 필요합니다.' : '';
  if (!window.confirm(`${pack.name} (${formatPackSize(pack.approxBytes)}) 을 볼트의 "${pack.folder}" 에 받을까요?${note}`)) return;
  soundPackInstalling = id;
  renderSoundPacks();
  showPackProgress(0, `${pack.name} 받을 준비 중`);
  try {
    const snapshot = await window.soundLibrary.installSoundPack(id);
    setLibrary(snapshot);
    const added = snapshot.scanResult?.added ?? 0;
    showToast(`${pack.name} 을 받았습니다 · 새 사운드 ${added}개 · ${snapshot.installedPack?.folder || ''}`, 8000);
  } catch (error) {
    showToast(`${pack.name} 받기 실패: ${String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 10000, '#noticeToast');
  } finally {
    soundPackInstalling = null;
    hidePackProgress();
    await loadSoundPacks();
  }
}

async function importSoundPackWithFeedback(id) {
  const pack = soundPackCatalog.packs.find((candidate) => candidate.id === id);
  if (!pack || soundPackInstalling) return;
  soundPackInstalling = id;
  renderSoundPacks();
  try {
    const snapshot = await window.soundLibrary.importSoundPackFiles(id);
    if (!snapshot) return;
    setLibrary(snapshot);
    const added = snapshot.scanResult?.added ?? 0;
    const skipped = snapshot.installedPack?.skipped || [];
    showToast(`${pack.name}: 새 사운드 ${added}개 · ${snapshot.installedPack?.folder || ''}`, 8000);
    if (skipped.length) showToast(`가져오지 않은 항목 ${skipped.length}개: ${skipped.slice(0, 3).join(', ')}${skipped.length > 3 ? ' …' : ''}`, 12000, '#noticeToast');
  } catch (error) {
    showToast(`${pack.name} 가져오기 실패: ${String(error.message || error).replace(/^Error invoking remote method '[^']+': (Error: )?/, '')}`, 10000, '#noticeToast');
  } finally {
    soundPackInstalling = null;
    hidePackProgress();
    await loadSoundPacks();
  }
}

$('#packList').addEventListener('click', (event) => {
  const importButton = event.target.closest('[data-pack-import]');
  if (importButton) return importSoundPackWithFeedback(importButton.dataset.packImport);
  const install = event.target.closest('[data-pack-install]');
  if (install) return installSoundPackWithFeedback(install.dataset.packInstall);
  const home = event.target.closest('[data-pack-home]');
  if (home) window.soundLibrary.openSoundPackHomepage(home.dataset.packHome);
});

window.soundLibrary.onPackProgress(({ phase, percent, message }) => {
  if (phase === 'done') return;
  showPackProgress(percent, message);
});

async function insertSelectedIntoResolve() {
  const sound = selectedSound();
  if (!sound) return showToast('먼저 Fairlight로 보낼 사운드를 선택해 주세요.');
  if (sound.missing) return showToast('원본 파일을 찾을 수 없습니다.');
  const selection = state.selections.get(sound.id);
  const hasRange = selection && selection.end - selection.start >= 0.05;
  showToast(hasRange ? '선택 구간을 Fairlight 타임헤드에 삽입 중…' : 'Fairlight 타임헤드에 삽입 중…', 15000);
  let payload = { id: sound.id };
  if (hasRange) {
    const clip = await window.soundLibrary.prepareClip({ id: sound.id, start: selection.start, end: selection.end });
    if (!clip.ok) return showToast(clip.message, 5000);
    payload = { id: sound.id, clipPath: clip.path, duration: clip.duration };
  }
  const result = await window.soundLibrary.insertIntoResolve(payload);
  showToast(result.message, result.ok ? 2200 : 6000);
}

function fileNameWithoutExtension(fileName) {
  return String(fileName || '').replace(/\.[^.]+$/, '');
}

async function renameSelectedSound() {
  const sound = selectedSound();
  if (!sound) return showToast('먼저 이름을 바꿀 사운드를 선택해 주세요.');
  if (sound.missing) return showToast('원본 파일을 찾을 수 없습니다.');
  const currentName = fileNameWithoutExtension(sound.fileName);
  const name = await openInputDialog({
    title: '사운드 이름 변경',
    description: '기존 이름 후보를 클릭하면 중복 여부를 미리 들을 수 있습니다. 실제 파일명도 함께 변경됩니다.',
    value: currentName,
    placeholder: '새 사운드 이름',
    suggestions: state.sounds.filter((item) => item.id !== sound.id).map((item) => ({
      id: item.id,
      name: fileNameWithoutExtension(item.fileName || item.title),
      category: item.categoryPath || item.category || '미분류',
      missing: Boolean(item.missing)
    })),
    confirmWithShiftSpace: true
  });
  if (!name || name === currentName) return;
  const previousFrozenOrder = state.frozenTitleOrder;
  freezeTitleSortOrder();
  const listPosition = captureListPosition([sound.id]);
  try {
    const snapshot = await window.soundLibrary.renameSound({ id: sound.id, name });
    setLibrary(snapshot, { preserveListPosition: listPosition });
    showToast('이름을 변경했습니다. 정렬 버튼을 누르기 전까지 현재 위치를 유지합니다.');
  } catch (error) {
    state.frozenTitleOrder = previousFrozenOrder;
    showToast(`이름 변경 실패: ${error.message}`, 5000);
  }
}

async function runShortcut(action) {
  if (action === 'search') {
    clearTimeout(searchDebounce);
    searchKeyboardNavigation = false;
    state.categoryKeyboardMode = false;
    state.categoryKeyboardPath = null;
    state.view = 'library';
    state.filter = 'all';
    state.tagFilters.clear();
    state.searchCategoryPath = null;
    state.query = '';
    $('#searchInput').value = '';
    list.scrollTop = 0;
    render();
    $('#searchInput').focus();
  } else if (action === 'categorySearch') {
    let categoryPath = state.categoryKeyboardPath;
    if (!state.categoryPaths.includes(categoryPath) && state.filter.startsWith('category:')) {
      categoryPath = state.filter.slice(9);
    }
    if (!state.categoryPaths.includes(categoryPath)) {
      const sound = selectedSound();
      categoryPath = sound?.categoryPath || sound?.category || null;
    }
    if (!state.categoryPaths.includes(categoryPath)) {
      showToast('먼저 검색할 카테고리를 선택해 주세요.');
      return;
    }
    clearTimeout(searchDebounce);
    searchKeyboardNavigation = false;
    state.categoryKeyboardMode = false;
    state.categoryKeyboardPath = null;
    state.view = 'library';
    state.filter = `category:${categoryPath}`;
    state.tagFilters.clear();
    state.searchCategoryPath = categoryPath;
    state.query = '';
    $('#searchInput').value = '';
    list.scrollTop = 0;
    render();
    $('#searchInput').focus();
  } else if (action === 'moveCategory') await moveSelectionToCategory();
  else if (action === 'editTags') await editSelectedTags();
  else if (action === 'addFiles') setLibrary(await window.soundLibrary.addFiles());
  else if (action === 'addFolder') setLibrary(await window.soundLibrary.addFolder());
  else if (action === 'trash') await trashSelected();
  else if (action === 'reveal') { const sound = selectedSound(); if (sound) window.soundLibrary.reveal(sound.path); }
  else if (action === 'favorite') await toggleFavoriteSelected();
  else if (action === 'settings') openSettings();
  else if (action === 'playPause') toggleSelectedPlayback();
  else if (action === 'renameSound') await renameSelectedSound();
  else if (action === 'insertResolve') await insertSelectedIntoResolve();
  else if (action === 'newSubfolder') {
    const parent = state.filter.startsWith('category:') ? state.filter.slice(9) : '';
    await createCategoryFolder(parent);
  }
}

function actionForShortcut(shortcut) {
  return Object.keys(state.shortcuts).find((action) => state.shortcuts[action] === shortcut);
}

function shortcutFromKeyboardEvent(event) {
  const parts = [];
  if (event.metaKey) parts.push('Meta');
  if (event.ctrlKey) parts.push('Control');
  if (event.altKey) parts.push('Alt');
  if (event.shiftKey) parts.push('Shift');
  let key = event.key;
  if (key === ',') key = 'Comma';
  if (key === ' ') key = 'Space';
  if (key === 'Delete') key = 'Backspace';
  if (key.length === 1) key = key.toUpperCase();
  if (!['Meta', 'Control', 'Alt', 'Shift'].includes(key)) parts.push(key);
  return parts.join('+');
}

list.addEventListener('click', async (event) => {
  const row = event.target.closest('.sound-row');
  if (!row) return;
  const sound = state.sounds.find((item) => item.id === row.dataset.id);
  const action = event.target.closest('[data-action]')?.dataset.action;
  state.selectedId = sound.id;
  if (action === 'pick') return chooseForMotionStudio(sound);
  if (action === 'play') {
    renderDetailPanel();
    return toggleSelectedPlayback();
  }
  if (action === 'favorite') {
    sound.favorite = !sound.favorite;
    setLibrary(await window.soundLibrary.updateSound({ id: sound.id, favorite: sound.favorite }));
    return;
  }
  if (action === 'rating') {
    const rating = Number(event.target.closest('[data-rating]')?.dataset.rating || 0);
    const nextRating = Number(sound.rating || 0) === rating ? 0 : rating;
    try {
      await updateRatingsWithoutReordering([sound.id], nextRating);
    } catch (error) {
      showToast(`별점 지정 실패: ${error.message}`, 5000);
    }
    return;
  }
  if (action === 'inspect') {
    state.inspectorOpen = true;
    render();
    return;
  }
  if (action === 'pack-json') {
    render();
    openPackJsonDialog(sound);
    return;
  }
  if (event.shiftKey && state.selectionAnchorId) {
    const start = state.visibleSounds.findIndex((item) => item.id === state.selectionAnchorId);
    const end = state.visibleSounds.findIndex((item) => item.id === sound.id);
    if (start >= 0 && end >= 0) {
      if (!event.metaKey) state.selectedIds.clear();
      for (let index = Math.min(start, end); index <= Math.max(start, end); index += 1) state.selectedIds.add(state.visibleSounds[index].id);
    }
  } else if (event.metaKey || event.ctrlKey) {
    if (state.selectedIds.has(sound.id)) state.selectedIds.delete(sound.id);
    else state.selectedIds.add(sound.id);
    state.selectionAnchorId = sound.id;
  } else {
    state.selectedIds = new Set([sound.id]);
    state.selectionAnchorId = sound.id;
  }
  state.inspectorOpen = false;
  renderVirtualRows();
  updateBatchToolbar();
  renderInspector();
  renderDetailPanel();
});

list.addEventListener('scroll', () => {
  cancelAnimationFrame(virtualRenderFrame);
  virtualRenderFrame = requestAnimationFrame(renderVirtualRows);
});

let internalNativeDrag = false;
let internalDragResetTimer = null;
let internalDraggedCategories = [];
let internalDraggedSoundIds = [];
const CATEGORY_DRAG_TYPE = 'application/x-sound-shelf-categories';

function markInternalNativeDrag(kind = 'sound') {
  internalNativeDrag = kind;
  clearTimeout(internalDragResetTimer);
  internalDragResetTimer = setTimeout(() => { internalNativeDrag = false; }, 30000);
}

function clearInternalNativeDrag() {
  internalNativeDrag = false;
  internalDraggedCategories = [];
  internalDraggedSoundIds = [];
  clearTimeout(internalDragResetTimer);
  internalDragResetTimer = null;
}

list.addEventListener('dragstart', (event) => {
  const row = event.target.closest('.sound-row');
  if (!row) return event.preventDefault();
  const sound = state.sounds.find((item) => item.id === row.dataset.id);
  event.preventDefault();
  if (!sound?.missing) {
    const draggedSounds = state.selectedIds.size > 1 && state.selectedIds.has(sound.id)
      ? state.sounds.filter((item) => state.selectedIds.has(item.id) && !item.missing)
      : [sound];
    internalDraggedSoundIds = draggedSounds.map((item) => item.id);
    markInternalNativeDrag();
    window.soundLibrary.startDrag(draggedSounds.map((item) => item.path));
  }
});

$('#categoryList').addEventListener('dragstart', (event) => {
  const row = event.target.closest('[data-category-row]');
  if (!row) return event.preventDefault();
  const dragged = row.dataset.categoryRow;
  const categories = state.selectedCategories.size > 1 && state.selectedCategories.has(dragged)
    ? pruneNestedCategories([...state.selectedCategories])
    : [dragged];
  internalDraggedCategories = categories;
  markInternalNativeDrag('category');
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData(CATEGORY_DRAG_TYPE, JSON.stringify(categories));
  event.dataTransfer.setData('text/plain', categories.join('\n'));
  if (event.dataTransfer.setDragImage) event.dataTransfer.setDragImage(row, 18, Math.min(18, row.clientHeight / 2));
  row.classList.add('dragging');
});

document.addEventListener('contextmenu', (event) => {
  const tagButton = event.target.closest('#tagList [data-tag]');
  if (tagButton) return showContextMenu(event, { type: 'tag', tag: tagButton.dataset.tag });
  const categoryRow = event.target.closest('[data-category-row]');
  if (categoryRow) {
    if (state.selectedCategories.size && !state.selectedCategories.has(categoryRow.dataset.categoryRow)) {
      state.selectedCategories.clear();
      renderSidebar();
    }
    return showContextMenu(event, { type: 'category', category: categoryRow.dataset.categoryRow });
  }
  if (event.target.closest('[data-root-drop]')) return showContextMenu(event, { type: 'category', category: '미분류' });
  if (event.target.closest('#categoryList')) return showContextMenu(event, { type: 'category', category: '미분류' });
  const soundRow = event.target.closest('.sound-row');
  if (soundRow) {
    state.selectedId = soundRow.dataset.id;
    if (!state.selectedIds.has(soundRow.dataset.id)) {
      state.selectedIds = new Set([soundRow.dataset.id]);
      state.selectionAnchorId = soundRow.dataset.id;
      renderVirtualRows();
      updateBatchToolbar();
    }
    state.inspectorOpen = false;
    renderDetailPanel();
    return showContextMenu(event, { type: 'sound', id: soundRow.dataset.id });
  }
  hideContextMenu();
});

list.addEventListener('dblclick', async (event) => {
  const name = event.target.closest('.sound-name');
  const row = event.target.closest('.sound-row');
  if (!name || !row) return;
  event.preventDefault();
  const sound = state.sounds.find((item) => item.id === row.dataset.id);
  if (!sound || sound.missing) return;
  if (state.pick) return chooseForMotionStudio(sound);   // 고르기 모드: 더블클릭 = Motion Studio 에 넣기
  showToast('DaVinci Resolve 타임헤드에 삽입 중…', 15000);
  const result = await window.soundLibrary.insertIntoResolve({ id: sound.id });
  showToast(result.message, result.ok ? 2200 : 6000);
});

detailWrap.addEventListener('pointerdown', (event) => {
  if (event.target.closest('.detail-selection')) return;
  const sound = selectedSound();
  if (!sound?.duration) return;
  event.preventDefault();
  const ratio = waveformRatio(event);
  const scrubbing = Boolean(event.target.closest('#detailPlayhead'));
  selectionGesture = {
    id: sound.id,
    pointerId: event.pointerId,
    startRatio: ratio,
    startX: event.clientX,
    mode: scrubbing ? 'scrub' : 'pending',
    ratio
  };
  if (scrubbing) {
    pausePreviewPlayback();
    $('#detailPlayhead').classList.add('scrubbing');
  }
  detailWrap.setPointerCapture(event.pointerId);
});

detailWrap.addEventListener('pointermove', (event) => {
  if (!selectionGesture || event.pointerId !== selectionGesture.pointerId) return;
  const sound = selectedSound();
  if (!sound || sound.id !== selectionGesture.id) return;
  const ratio = waveformRatio(event);
  selectionGesture.ratio = ratio;
  if (selectionGesture.mode === 'scrub') {
    $('#detailCurrentTime').textContent = formatDetailedDuration(ratio * sound.duration);
    $('#detailPlayhead').style.left = `${ratio * 100}%`;
    return;
  }
  if (selectionGesture.mode === 'pending' && Math.abs(event.clientX - selectionGesture.startX) < 5) return;
  selectionGesture.mode = 'selection';
  const start = Math.min(selectionGesture.startRatio, ratio) * sound.duration;
  const end = Math.max(selectionGesture.startRatio, ratio) * sound.duration;
  state.selections.set(sound.id, { start, end, path: '', dragPath: '', preparing: false });
  updateDetailSelection();
});

detailWrap.addEventListener('pointerup', async (event) => {
  if (!selectionGesture || event.pointerId !== selectionGesture.pointerId) return;
  const sound = selectedSound();
  const gesture = selectionGesture;
  if (detailWrap.hasPointerCapture(event.pointerId)) detailWrap.releasePointerCapture(event.pointerId);
  selectionGesture = null;
  $('#detailPlayhead').classList.remove('scrubbing');
  if (!sound) return;
  if (gesture.mode === 'scrub' || gesture.mode === 'pending') {
    state.selections.delete(sound.id);
    updateDetailSelection();
    await seekAndPlay(sound, gesture.ratio * sound.duration);
    return;
  }
  const selection = state.selections.get(sound.id);
  if (!selection) return;
  if (selection.end - selection.start < 0.05) {
    state.selections.delete(sound.id);
    updateDetailSelection();
    return;
  }
  await playSelection(sound, selection);
  const result = await prepareSelectionForDrag(sound, selection);
  if (result.ok) showToast('선택 구간 준비 완료 · 표시된 영역을 DaVinci Resolve로 드래그하세요.', 2600);
  else showToast(result.message, 5000);
});

detailWrap.addEventListener('pointercancel', () => {
  selectionGesture = null;
  $('#detailPlayhead').classList.remove('scrubbing');
  updateTransportDisplay();
});
detailSelection.addEventListener('click', () => {
  const sound = selectedSound();
  if (sound) playSelection(sound, state.selections.get(sound.id));
});
detailSelection.addEventListener('dragstart', (event) => {
  event.preventDefault();
  const sound = selectedSound();
  const selection = sound ? state.selections.get(sound.id) : null;
  if (!sound || !selection || selection.end - selection.start < 0.05) return;
  const clipPath = selection.path || selection.dragPath;
  if (!clipPath) return showToast('선택 구간을 준비하는 중입니다. 잠시 후 다시 드래그해 주세요.', 2600);
  markInternalNativeDrag('range');
  window.soundLibrary.startDrag(clipPath);
  showToast('선택 구간을 DaVinci Resolve에 놓으세요.', 3000);
});

function visibleCategoryOrder() {
  return [...document.querySelectorAll('#categoryList [data-category-row]')].map((row) => row.dataset.categoryRow);
}

function revealCategoryAncestors(categoryPath) {
  const parts = String(categoryPath || '').split('/').filter(Boolean);
  for (let index = 1; index < parts.length; index += 1) {
    state.collapsedCategories.delete(parts.slice(0, index).join('/'));
  }
}

function enterCategoryKeyboardNavigation() {
  let categoryPath = state.filter.startsWith('category:') ? state.filter.slice(9) : '';
  if (!state.categoryPaths.includes(categoryPath)) {
    const sound = selectedSound();
    categoryPath = sound?.categoryPath || sound?.category || '';
  }
  if (!state.categoryPaths.includes(categoryPath)) categoryPath = state.categoryPaths[0] || null;
  if (!categoryPath) return false;
  revealCategoryAncestors(categoryPath);
  state.categoryKeyboardMode = true;
  state.categoryKeyboardPath = categoryPath;
  searchKeyboardNavigation = false;
  renderSidebar();
  return true;
}

function selectKeyboardCategory(categoryPath) {
  if (!state.categoryPaths.includes(categoryPath)) return;
  state.categoryKeyboardPath = categoryPath;
  state.view = 'library';
  state.filter = `category:${categoryPath}`;
  state.searchCategoryPath = null;
  state.tagFilters.clear();
  state.selectedCategories.clear();
  state.categoryAnchor = categoryPath;
  list.scrollTop = 0;
  render();
}

function leaveCategoryKeyboardNavigation() {
  state.categoryKeyboardMode = false;
  state.categoryKeyboardPath = null;
  if (!state.visibleSounds.some((sound) => sound.id === state.selectedId)) {
    const sound = state.visibleSounds[0] || null;
    state.selectedId = sound?.id || null;
    state.selectedIds = sound ? new Set([sound.id]) : new Set();
    state.selectionAnchorId = sound?.id || null;
  }
  render();
}

function moveCategorySelectionWithArrow(direction) {
  const order = visibleCategoryOrder();
  if (!order.length) return;
  const current = order.indexOf(state.categoryKeyboardPath);
  const nextIndex = current < 0
    ? (direction > 0 ? 0 : order.length - 1)
    : Math.max(0, Math.min(order.length - 1, current + direction));
  selectKeyboardCategory(order[nextIndex]);
}

function navigateCategoryHorizontally(direction) {
  const categoryPath = state.categoryKeyboardPath;
  if (!categoryPath) return;
  const hasChildren = state.categoryPaths.some((category) => category.startsWith(`${categoryPath}/`));
  if (direction < 0) {
    if (hasChildren && !state.collapsedCategories.has(categoryPath)) {
      state.collapsedCategories.add(categoryPath);
      renderSidebar();
      return;
    }
    const separator = categoryPath.lastIndexOf('/');
    if (separator >= 0) selectKeyboardCategory(categoryPath.slice(0, separator));
    return;
  }
  if (hasChildren && state.collapsedCategories.has(categoryPath)) {
    state.collapsedCategories.delete(categoryPath);
    renderSidebar();
    return;
  }
  if (state.visibleSounds.length) {
    leaveCategoryKeyboardNavigation();
    return;
  }
  if (hasChildren) {
    const next = visibleCategoryOrder().find((category) => category.startsWith(`${categoryPath}/`));
    if (next) selectKeyboardCategory(next);
    return;
  }
  leaveCategoryKeyboardNavigation();
}

function pruneNestedCategories(paths) {
  return paths.filter((candidate) => !paths.some((other) => other !== candidate && candidate.startsWith(`${other}/`)));
}

function clearCategorySelection() {
  if (!state.selectedCategories.size) return;
  state.selectedCategories.clear();
  renderSidebar();
}

function toggleCategorySelection(categoryPath, { range = false } = {}) {
  if (categoryPath === '미분류') return;
  if (range) {
    const order = visibleCategoryOrder();
    const anchor = state.categoryAnchor && order.includes(state.categoryAnchor) ? state.categoryAnchor : categoryPath;
    const start = order.indexOf(anchor);
    const end = order.indexOf(categoryPath);
    if (start < 0 || end < 0) return;
    const [from, to] = start <= end ? [start, end] : [end, start];
    state.selectedCategories = new Set(order.slice(from, to + 1).filter((item) => item !== '미분류'));
    if (!order.includes(state.categoryAnchor)) state.categoryAnchor = anchor;
  } else {
    if (state.selectedCategories.has(categoryPath)) state.selectedCategories.delete(categoryPath);
    else state.selectedCategories.add(categoryPath);
    state.categoryAnchor = categoryPath;
  }
  renderSidebar();
}

function toggleCategoryCollapse(categoryPath) {
  const hasChildren = state.categoryPaths.some((category) => category.startsWith(`${categoryPath}/`));
  if (!hasChildren) return;
  if (state.collapsedCategories.has(categoryPath)) state.collapsedCategories.delete(categoryPath);
  else state.collapsedCategories.add(categoryPath);
  renderSidebar();
}

document.addEventListener('click', (event) => {
  if (state.categoryKeyboardMode) {
    state.categoryKeyboardMode = false;
    state.categoryKeyboardPath = null;
    requestAnimationFrame(renderSidebar);
  }
  const filterButton = event.target.closest('[data-filter]');
  const categoryButton = event.target.closest('[data-category]');
  const categoryToggle = event.target.closest('[data-category-toggle]');
  const tagButton = event.target.closest('[data-tag]');
  const categoryRowEl = event.target.closest('[data-category-row]');
  const multiSelectClick = categoryRowEl && !categoryToggle && (event.shiftKey || event.metaKey);
  if (multiSelectClick) {
    event.preventDefault();
    toggleCategorySelection(categoryRowEl.dataset.categoryRow, { range: event.shiftKey });
    if (!event.target.closest('#contextMenu')) hideContextMenu();
    return;
  }
  if (state.selectedCategories.size && !event.target.closest('#categoryList') && !event.target.closest('#contextMenu')) {
    clearCategorySelection();
  }
  if (filterButton) {
    state.view = 'library';
    state.filter = filterButton.dataset.filter;
    state.searchCategoryPath = null;
    state.tagFilters.clear();
    list.scrollTop = 0;
    render();
  }
  if (categoryToggle) {
    toggleCategoryCollapse(categoryToggle.dataset.categoryToggle);
  }
  if (categoryButton) {
    state.view = 'library';
    state.filter = `category:${categoryButton.dataset.category}`;
    state.searchCategoryPath = null;
    state.tagFilters.clear();
    state.selectedCategories.clear();
    state.categoryAnchor = categoryButton.dataset.category;
    list.scrollTop = 0;
    render();
  }
  if (tagButton) {
    const tag = tagButton.dataset.tag;
    const existing = [...state.tagFilters].find((item) => normalizedTagKey(item) === normalizedTagKey(tag));
    if (event.metaKey || event.ctrlKey) {
      if (existing) state.tagFilters.delete(existing);
      else state.tagFilters.add(tag);
    } else if (existing && state.tagFilters.size === 1) state.tagFilters.clear();
    else state.tagFilters = new Set([tag]);
    state.view = 'library';
    state.filter = 'all';
    state.searchCategoryPath = null;
    list.scrollTop = 0;
    render();
  }
  if (!event.target.closest('#contextMenu')) hideContextMenu();
});

$('#tagPanelToggle').addEventListener('click', () => {
  state.tagPanelCollapsed = !state.tagPanelCollapsed;
  localStorage.setItem('sound-shelf-tag-panel-collapsed', String(state.tagPanelCollapsed));
  renderTagPanel();
});

$('#manageTagsBtn').addEventListener('click', (event) => {
  event.stopPropagation();
  openTagManager();
});
$('#tagManagerUndo').addEventListener('click', undoLastTagChange);
$('#tagManagerSearch').addEventListener('input', (event) => {
  state.tagManagerQuery = event.target.value;
  renderTagManager();
  $('#tagManagerSearch').focus();
});
$('#tagManagerSort').addEventListener('change', (event) => {
  state.tagManagerSort = event.target.value;
  renderTagManager();
});
$('#tagManagerList').addEventListener('click', (event) => {
  const button = event.target.closest('[data-tag-manager-action]');
  const row = event.target.closest('[data-tag-manager-tag]');
  if (!button || !row) return;
  const tag = row.dataset.tagManagerTag;
  const action = button.dataset.tagManagerAction;
  if (action === 'rename') renameManagedTag(tag);
});
$('#tagManagerClose').addEventListener('click', closeTagManager);
$('#tagManagerDialog').addEventListener('click', (event) => {
  if (event.target === $('#tagManagerDialog')) closeTagManager();
});
$('#tagManagerDialog').addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    event.preventDefault();
    closeTagManager();
  }
});

$('#tagFilterInput').addEventListener('input', (event) => {
  state.tagPanelQuery = event.target.value;
  renderTagPanel();
  $('#tagFilterInput').focus();
});

$('#tagPanelResizer').addEventListener('pointerdown', (event) => {
  if (state.tagPanelCollapsed) return;
  event.preventDefault();
  tagPanelResizeGesture = { pointerId: event.pointerId, startY: event.clientY, startHeight: state.tagPanelHeight };
  event.currentTarget.classList.add('resizing');
  event.currentTarget.setPointerCapture(event.pointerId);
});

$('#tagPanelResizer').addEventListener('pointermove', (event) => {
  if (!tagPanelResizeGesture || event.pointerId !== tagPanelResizeGesture.pointerId) return;
  const maximum = Math.max(180, Math.floor($('.sidebar').clientHeight * 0.55));
  state.tagPanelHeight = Math.max(140, Math.min(maximum, tagPanelResizeGesture.startHeight + tagPanelResizeGesture.startY - event.clientY));
  $('#tagDock').style.setProperty('--tag-panel-height', `${state.tagPanelHeight}px`);
});

const finishTagPanelResize = (event) => {
  if (!tagPanelResizeGesture || event.pointerId !== tagPanelResizeGesture.pointerId) return;
  if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  event.currentTarget.classList.remove('resizing');
  tagPanelResizeGesture = null;
  localStorage.setItem('sound-shelf-tag-panel-height', String(Math.round(state.tagPanelHeight)));
};
$('#tagPanelResizer').addEventListener('pointerup', finishTagPanelResize);
$('#tagPanelResizer').addEventListener('pointercancel', finishTagPanelResize);

$('#categoryList').addEventListener('dblclick', (event) => {
  const label = event.target.closest('[data-category]');
  if (!label) return;
  event.preventDefault();
  toggleCategoryCollapse(label.dataset.category);
});

$('#contextMenu').addEventListener('click', async (event) => {
  const action = event.target.closest('[data-context-action]')?.dataset.contextAction;
  if (!action || !contextTarget) return;
  const target = contextTarget;
  hideContextMenu();
  if (target.type === 'category') {
    if (action === 'toggle-category') return toggleCategoryCollapse(target.category);
    if (action === 'new-folder') return createCategoryFolder(target.category);
    if (action === 'add-files') return addFilesToCategory(target.category);
    if (action === 'rename-category') return renameCategory(target.category);
    if (action === 'move-category-up') {
      try {
        setLibrary(await window.soundLibrary.moveCategoryUp(target.category));
        showToast('폴더를 상위 단계로 이동했습니다.');
      } catch (error) {
        showToast(`폴더 이동 실패: ${error.message}`, 5000);
      }
      return;
    }
    if (action === 'trash-category') return trashCategory(target.category);
    if (action === 'trash-selected-categories') return trashSelectedCategories();
    if (action === 'reveal-category') {
      try { await window.soundLibrary.revealCategoryFolder(target.category); } catch (error) { showToast(error.message, 4000); }
    }
    return;
  }
  if (target.type === 'tag') {
    if (action === 'rename-tag') return renameManagedTag(target.tag);
    if (action === 'manage-tags') return openTagManager();
    return;
  }
  const keepMultipleSelection = (action === 'trash-sound' || action === 'unlink-sound')
    && state.selectedIds.size > 1
    && state.selectedIds.has(target.id);
  state.selectedId = target.id;
  if (!keepMultipleSelection) state.selectedIds = new Set([target.id]);
  if (action === 'relink-sound') {
    const snapshot = await window.soundLibrary.relinkOne(target.id);
    if (snapshot) { setLibrary(snapshot); showToast('원본 파일을 재연결했습니다.'); }
    return;
  }
  if (action === 'view-key') {
    const sound = selectedSound();
    const analysis = currentKeyAnalysis(sound);
    if (analysis) showKeyAnalysisResult(sound, analysis);
    return;
  }
  if (action === 'analyze-key') return analyzeSelectedKey(true);
  if (action === 'rename-sound') return renameSelectedSound();
  if (action === 'move-category') return moveSelectedToCategory();
  if (action === 'move-folder') return moveSelectedToFolder();
  if (action === 'trash-sound') return trashSelected();
  if (action === 'unlink-sound') return trashSelection({ trashFile: false });
  if (action === 'reveal-sound') {
    const sound = selectedSound();
    if (sound) window.soundLibrary.reveal(sound.path);
  }
});

$('#searchInput').addEventListener('input', (event) => {
  clearTimeout(searchDebounce);
  searchKeyboardNavigation = false;
  state.categoryKeyboardMode = false;
  state.categoryKeyboardPath = null;
  const value = event.target.value;
  searchDebounce = setTimeout(() => { state.query = value; list.scrollTop = 0; renderList(); }, 130);
});
function applyCurrentSort({ resetScroll = false } = {}) {
  state.frozenTitleOrder = null;
  state.frozenRatingOrder = null;
  if (resetScroll) list.scrollTop = 0;
  renderList();
}

$('#sortSelect').addEventListener('change', (event) => {
  state.sortBy = event.target.value;
  applyCurrentSort({ resetScroll: true });
});
$('#sortDirectionBtn').addEventListener('click', (event) => {
  state.sortDirection *= -1;
  event.currentTarget.textContent = state.sortDirection > 0 ? '↑' : '↓';
  applyCurrentSort();
});
$('#sortApplyBtn').addEventListener('click', () => applyCurrentSort());
$('#ratingFilter').addEventListener('change', (event) => { state.minimumRating = Number(event.target.value || 0); list.scrollTop = 0; renderList(); });
$('#fileFilter').addEventListener('change', (event) => { state.fileFilter = event.target.value; list.scrollTop = 0; renderList(); });
$('#resetFiltersBtn').addEventListener('click', () => {
  clearTimeout(searchDebounce);
  state.query = '';
  state.tagFilters.clear();
  state.fileFilter = 'all';
  state.minimumRating = 0;
  $('#searchInput').value = '';
  $('#fileFilter').value = 'all';
  $('#ratingFilter').value = '0';
  list.scrollTop = 0;
  render();
});
$('#batchTagsBtn').addEventListener('click', addTagsToSelection);
$('#batchMoveBtn').addEventListener('click', moveSelectionToCategory);
$('#batchFavoriteBtn').addEventListener('click', toggleFavoriteSelected);
$('#batchTrashBtn').addEventListener('click', trashSelection);
$('#clearSelectionBtn').addEventListener('click', () => { state.selectedIds.clear(); state.selectedId = null; render(); });
async function addFolderWithFeedback() {
  try {
    setLibrary(await window.soundLibrary.addFolder());
  } catch (error) {
    // 볼트 정보가 없다는 안내는 다음에 뭘 눌러야 하는지까지 알려줘야 해서 길다.
    showToast(`폴더를 열지 못했습니다: ${error.message}`, 10000);
  }
}

async function addFilesWithFeedback() {
  try {
    setLibrary(await window.soundLibrary.addFiles());
  } catch (error) {
    showToast(`파일을 추가하지 못했습니다: ${error.message}`, 5000);
  }
}

$('#addFolderBtn').addEventListener('click', addFolderWithFeedback);
$('#newRootCategoryBtn').addEventListener('click', (event) => {
  event.stopPropagation();
  createCategoryFolder('');
});
$('#emptyAddBtn').addEventListener('click', addFolderWithFeedback);
$('#addFilesBtn').addEventListener('click', addFilesWithFeedback);
$('#rescanBtn').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  showToast('사운드 폴더를 다시 스캔하는 중…', 60000);
  try {
    const snapshot = await window.soundLibrary.rescan();
    setLibrary(snapshot);
    const result = snapshot?.scanResult || {};
    showToast(`스캔 완료 · 추가 ${result.added || 0}개 · 갱신 ${result.updated || 0}개`);
  } catch (error) {
    showToast(`재스캔 실패: ${error.message}`, 5000);
  } finally {
    button.disabled = false;
  }
});
$('#settingsBtn').addEventListener('click', openSettings);
$('#openVaultBtn').addEventListener('click', async () => {
  try {
    const snapshot = await window.soundLibrary.openVault();
    if (!snapshot) return;
    state.selectedIds.clear(); state.selectedId = null;
    setLibrary(snapshot);
    showToast(`“${snapshot.vault?.name || '볼트'}”를 열었습니다.`);
  } catch (error) { alert(error.message); }
});
$('#createVaultBtn').addEventListener('click', async () => {
  try {
    const snapshot = await window.soundLibrary.createVault();
    if (!snapshot) return;
    state.selectedIds.clear(); state.selectedId = null;
    setLibrary(snapshot);
    showToast('새 Sound Shelf 볼트를 만들었습니다.');
  } catch (error) { alert(error.message); }
});
$('#locateVaultBtn').addEventListener('click', async () => {
  try {
    const snapshot = await window.soundLibrary.locateVault();
    if (!snapshot) return;
    setLibrary(snapshot);
    showToast('이동된 볼트의 새 위치를 연결했습니다.');
  } catch (error) { alert(error.message); }
});
$('#moveVaultBtn').addEventListener('click', async () => {
  if (!confirm('현재 볼트의 모든 사운드와 정리 정보를 선택한 위치로 실제 이동합니다. 계속할까요?')) return;
  try {
    const snapshot = await window.soundLibrary.moveVault();
    if (!snapshot) return;
    setLibrary(snapshot);
    showToast('볼트 위치를 변경했습니다.', 5000);
  } catch (error) { alert(error.message); }
});
$('#checkVaultBtn').addEventListener('click', async () => {
  try {
    const result = await window.soundLibrary.checkVault();
    const stale = Number(result.staleCacheRows || 0);
    const message = `메타데이터 ${result.total.toLocaleString()}개 · 누락 ${result.missingFiles}개 · 중복 경로 ${result.duplicatePaths}개 · 로컬 캐시 ${result.cacheEntries.toLocaleString()}개${stale ? ` (잔여 ${stale.toLocaleString()}개)` : ''}`;
    $('#vaultHealth').textContent = `${result.ok ? '✓ 볼트 구조 정상' : '⚠ 확인 필요'} · ${message}`;
    showToast(result.ok ? '볼트 연결 상태가 정상입니다.' : '볼트에서 확인할 항목이 발견되었습니다.', 5000);
  } catch (error) { alert(error.message); }
});
$('#compactVaultBtn').addEventListener('click', async () => {
  const ok = confirm(
    '볼트를 압축합니다.\n\n'
    + '모든 편집 기록을 베이스에 접어 넣고 편집 파일을 정리합니다.\n'
    + '실행 전에 다른 Mac의 Sound Shelf가 종료되어 있는지 확인해 주세요.\n\n'
    + '계속할까요?'
  );
  if (!ok) return;
  try {
    const result = await window.soundLibrary.compactVault();
    showToast(`볼트 압축 완료 — 사운드 ${result.sounds}개를 베이스로 접었습니다 (삭제 기록 ${result.tombstones}건 유지).`, 3500);
  } catch (error) {
    showToast(`볼트 압축 실패: ${error.message}`, 4000);
  }
});
$('#revealVaultBtn').addEventListener('click', async () => {
  try { await window.soundLibrary.revealVault(); } catch (error) { alert(error.message); }
});
$('#exportBackupBtn').addEventListener('click', async () => {
  const result = await window.soundLibrary.exportBackup();
  if (result?.ok) showToast(`백업을 저장했습니다: ${result.path}`, 5000);
});
$('#importBackupBtn').addEventListener('click', async () => {
  if (!confirm('현재 라이브러리 정보는 자동 백업한 뒤 선택한 백업으로 교체됩니다. 계속할까요?')) return;
  const snapshot = await window.soundLibrary.importBackup();
  if (snapshot) { state.selectedIds.clear(); state.selectedId = null; setLibrary(snapshot); showToast('백업을 복원했습니다.'); }
});
$('#collectMetadataBtn').addEventListener('click', async () => {
  showToast('내장 메타데이터를 수집하는 중…', 60000);
  const snapshot = await window.soundLibrary.collectMetadata();
  setLibrary(snapshot);
  showToast(`${snapshot.metadataResult?.updated || 0}개 파일의 메타데이터를 수집했습니다.`);
});
$('#relinkMissingBtn').addEventListener('click', async () => {
  showToast('누락 파일을 찾는 중…', 30000);
  const snapshot = await window.soundLibrary.relinkMissing();
  setLibrary(snapshot);
  const result = snapshot.relinkResult;
  showToast(`누락 ${result.missing}개 중 ${result.relinked}개 재연결 · ${result.unresolved}개 미해결`, 6000);
});
$('#relinkResolveBtn').addEventListener('click', async () => {
  showToast('DaVinci Resolve 미디어 풀에서 오프라인 클립을 찾는 중…', 30000);
  const result = await window.soundLibrary.relinkResolveClips();
  showToast(result.message, result.ok ? 6000 : 8000);
});
$('#resolveAutoRelinkToggle').addEventListener('change', async (event) => {
  state.resolveAutoRelink = event.target.checked;
  await window.soundLibrary.setResolveAutoRelink(state.resolveAutoRelink);
});
$('#findDuplicatesBtn').addEventListener('click', async () => {
  showToast('같은 크기의 파일을 해시로 검사하는 중…', 60000);
  const result = await window.soundLibrary.findDuplicates();
  duplicateGroups = result.groups || [];
  $('#resultsTitle').textContent = '중복 파일 검사';
  $('#resultsContent').innerHTML = duplicateGroups.length ? duplicateGroups.map((group, groupIndex) => `
    <div class="duplicate-group"><strong>동일 콘텐츠 ${group.length}개 · ${formatSize(group[0].size)}</strong>${group.map((sound, index) => `
      <div class="duplicate-file"><div><b>${escapeHtml(sound.title)}</b><br><small>${escapeHtml(sound.path)}</small></div>${index ? `<button data-duplicate-trash="${sound.id}" data-group="${groupIndex}">휴지통</button>` : '<span class="dim">유지</span>'}</div>`).join('')}</div>`).join('') : '<p>콘텐츠가 완전히 같은 중복 파일이 없습니다.</p>';
  $('#resultsDialog').classList.remove('hidden');
  showToast(`${result.checked}개 후보 검사 · 중복 그룹 ${duplicateGroups.length}개`);
});
$('#closeResultsBtn').addEventListener('click', () => $('#resultsDialog').classList.add('hidden'));
$('#resultsDialog').addEventListener('click', async (event) => {
  if (event.target === $('#resultsDialog')) $('#resultsDialog').classList.add('hidden');
  const button = event.target.closest('[data-duplicate-trash]');
  if (!button) return;
  const snapshot = await window.soundLibrary.removeSound({ id: button.dataset.duplicateTrash, trashFile: true });
  setLibrary(snapshot);
  button.closest('.duplicate-file').remove();
});
$('#closeSettingsBtn').addEventListener('click', () => { window.soundLibrary.setShortcutCapture(false); state.view = 'library'; render(); });
$('#checkUpdateBtn').addEventListener('click', async () => {
  try {
    state.updateStatus = await window.soundLibrary.checkForUpdates();
    renderUpdateSettings();
  } catch (error) {
    showToast(`업데이트 확인 실패: ${error.message}`, 5000);
  }
});
$('#installUpdateBtn').addEventListener('click', async () => {
  try {
    state.updateStatus = await window.soundLibrary.installUpdate();
    renderUpdateSettings();
  } catch (error) {
    showToast(`업데이트 설치 실패: ${error.message}`, 5000);
  }
});
$('#openReleaseBtn').addEventListener('click', async () => {
  try { await window.soundLibrary.openUpdatePage(); }
  catch (error) { showToast(`GitHub를 열지 못했습니다: ${error.message}`, 5000); }
});
$('#resetShortcutsBtn').addEventListener('click', async () => {
  window.soundLibrary.setShortcutCapture(false);
  setLibrary(await window.soundLibrary.setShortcuts(DEFAULT_SHORTCUTS));
  showToast('기본 단축키로 복원했습니다.');
});
$('#shortcutList').addEventListener('click', (event) => {
  const button = event.target.closest('[data-shortcut-action]');
  if (!button) return;
  button.classList.add('recording');
  button.textContent = '새 단축키를 누르세요…';
  button.focus();
  window.soundLibrary.setShortcutCapture(true);
});
$('#shortcutList').addEventListener('keydown', async (event) => {
  const button = event.target.closest('[data-shortcut-action].recording');
  if (!button) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.key === 'Escape') { window.soundLibrary.setShortcutCapture(false); renderSettings(); return; }
  const shortcut = shortcutFromKeyboardEvent(event);
  if (!shortcut || ['Meta', 'Control', 'Alt', 'Shift'].includes(shortcut)) return;
  const duplicate = Object.entries(state.shortcuts).find(([action, value]) => action !== button.dataset.shortcutAction && value === shortcut);
  if (duplicate) {
    window.soundLibrary.setShortcutCapture(false);
    showToast(`이미 “${SHORTCUT_LABELS[duplicate[0]][0]}”에 사용 중인 단축키입니다.`);
    return renderSettings();
  }
  state.shortcuts[button.dataset.shortcutAction] = shortcut;
  window.soundLibrary.setShortcutCapture(false);
  setLibrary(await window.soundLibrary.setShortcuts(state.shortcuts));
  showToast('단축키를 저장했습니다.');
});
$('#closeInspector').addEventListener('click', () => { state.inspectorOpen = false; render(); });
$('#largePlay').addEventListener('click', toggleSelectedPlayback);
$('#detailPlayButton').addEventListener('click', toggleSelectedPlayback);
$('#volumeSlider').addEventListener('input', (event) => {
  state.previewVolume = Math.max(0, Math.min(1, Number(event.target.value) / 100));
  player.volume = state.previewVolume;
  if (state.previewVolume > 0) lastAudibleVolume = state.previewVolume;
  updateVolumeControl();
  clearTimeout(volumeSaveDebounce);
  volumeSaveDebounce = setTimeout(() => window.soundLibrary.setPreviewVolume(state.previewVolume), 180);
});
$('#muteButton').addEventListener('click', () => {
  state.previewVolume = state.previewVolume > 0 ? 0 : Math.max(0.05, lastAudibleVolume || 0.8);
  player.volume = state.previewVolume;
  updateVolumeControl();
  window.soundLibrary.setPreviewVolume(state.previewVolume);
});
$('#clearRangeButton').addEventListener('click', () => {
  const sound = selectedSound();
  if (!sound) return;
  state.selections.delete(sound.id);
  state.playRangeEnd = null;
  updateDetailSelection();
});
$('#detailWaveformRetryBtn').addEventListener('click', async () => {
  const sound = selectedSound();
  if (!sound || sound.missing) return;
  state.waveforms.delete(sound.id);
  state.waveformLoading.delete(sound.id);
  showDetailWaveformStatus('파형을 다시 생성하는 중…');
  await ensureWaveform(sound);
});
$('#createRangeFileButton').addEventListener('click', async () => {
  const sound = selectedSound();
  const selection = sound ? state.selections.get(sound.id) : null;
  if (!sound || !selection || selection.end - selection.start < 0.05 || selection.path) return;
  const button = $('#createRangeFileButton');
  button.disabled = true;
  button.textContent = '파일 만드는 중…';
  showToast('선택 구간을 같은 카테고리에 새 사운드 파일로 만드는 중…', 15000);
  try {
    const snapshot = await window.soundLibrary.createClip({ id: sound.id, start: selection.start, end: selection.end });
    const current = state.selections.get(sound.id);
    if (current && snapshot.createdClip) {
      current.path = snapshot.createdClip.path;
      current.createdId = snapshot.createdClip.id;
    }
    setLibrary(snapshot);
    updateDetailSelection();
    showToast(`“${snapshot.createdClip.title}” 파일을 만들었습니다.`);
  } catch (error) {
    button.disabled = false;
    button.textContent = '선택 구간 파일 만들기';
    showToast(`구간 파일 생성 실패: ${error.message}`, 5000);
  }
});
$('#editTitle').addEventListener('input', (event) => updateSelected({ title: event.target.value }));
$('#editCategory').addEventListener('input', (event) => updateSelected({ category: event.target.value }));
$('#editTags').addEventListener('input', (event) => updateSelected({ tags: event.target.value.split(',').map((tag) => tag.trim()).filter(Boolean) }));
$('#editNotes').addEventListener('input', (event) => updateSelected({ notes: event.target.value }));
for (const selector of ['#packDescription', '#packUseFor', '#packAvoidFor', '#packTags']) {
  $(selector).addEventListener('input', markPackDraftDirty);
}
$('#packSave').addEventListener('click', savePackDraft);
$('#packJsonText').addEventListener('input', packRawCheck);
$('#packJsonFormat').addEventListener('click', () => {
  const value = packRawCheck();
  if (!value) return;
  $('#packJsonText').value = JSON.stringify(value, null, 2);
  packRawCheck();
});
document.querySelectorAll('.pack-tab').forEach((button) => button.addEventListener('click', () => switchPackTab(button.dataset.packTab)));
$('#pfDescription').addEventListener('input', (event) => {
  packJson.suggested.delete('description');
  event.target.classList.remove('suggested');
  setDraftField('description', event.target.value.trim() ? event.target.value : '');
});
$('#packFormPane').addEventListener('click', (event) => {
  const remove = event.target.closest('[data-remove]');
  const chips = event.target.closest('.chip-input');
  if (remove && chips) {
    const field = chips.dataset.field;
    const values = [...(packJson.draft[field] || [])];
    const [removed] = values.splice(Number(remove.dataset.remove), 1);
    packJson.suggested.delete(`${field}:${removed}`);
    setDraftField(field, values);
    renderChipInput(chips);
    chips.querySelector('input').focus();
    return;
  }
  if (chips && event.target === chips) chips.querySelector('input').focus();
  const segment = event.target.closest('.segmented button');
  if (segment) {
    const key = segment.parentElement.id === 'pfRole' ? 'role' : 'intensity';
    const value = segment.classList.contains('on') ? '' : segment.dataset.value;
    packJson.suggested.delete(key);
    setDraftField(key, value);
    renderPackForm();
  }
});
$('#packFormPane').addEventListener('keydown', (event) => {
  const input = event.target.closest('.chip-input input');
  if (!input) return;
  if ((event.key === 'Enter' || event.key === ',') && !event.isComposing) {
    event.preventDefault();
    if (addChipValues(input.closest('.chip-input'), input.value)) input.value = '';
  } else if (event.key === 'Backspace' && !input.value) {
    const chips = input.closest('.chip-input');
    const values = [...(packJson.draft[chips.dataset.field] || [])];
    if (!values.length) return;
    values.pop();
    setDraftField(chips.dataset.field, values);
    renderChipInput(chips);
    chips.querySelector('input').focus();
  }
});
$('#packFormPane').addEventListener('focusout', (event) => {
  const input = event.target.closest('.chip-input input');
  if (input && input.value.trim() && addChipValues(input.closest('.chip-input'), input.value)) input.value = '';
});
$('#pfWave').addEventListener('click', (event) => {
  const duration = packDuration();
  if (!duration) return;
  const rect = event.currentTarget.getBoundingClientRect();
  const at = Math.round(Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)) * duration * 1000) / 1000;
  packJson.suggested.delete('sync');
  setDraftField('sync', { ...(packJson.draft.sync || {}), at, meets: $('#pfSyncMeets').value });
  renderPackForm();
});
$('#pfSyncMeets').addEventListener('change', (event) => {
  if (!packJson.draft?.sync) return;
  setDraftField('sync', { ...packJson.draft.sync, meets: event.target.value });
});
$('#pfSyncAuto').addEventListener('click', async () => {
  if (!packJson.measured) await measurePackSound({ fill: false });
  if (!packJson.measured?.sync) return;
  setDraftField('sync', { ...(packJson.draft.sync || {}), ...packJson.measured.sync });
  packJson.suggested.add('sync');
  renderPackForm();
});
$('#pfSyncClear').addEventListener('click', () => {
  packJson.suggested.delete('sync');
  setDraftField('sync', undefined);
  renderPackForm();
});
$('#pfMeasureBtn').addEventListener('click', () => { $('#pfMeasure').textContent = '측정 중…'; measurePackSound({ fill: true }); });
$('#pfSuggest').addEventListener('click', suggestPackEntry);
$('#packJsonSave').addEventListener('click', savePackJsonDialog);
$('#packJsonCancel').addEventListener('click', () => closePackJsonDialog());
$('#packJsonClose').addEventListener('click', () => closePackJsonDialog());
$('#packJsonDialog').addEventListener('keydown', (event) => {
  // 팝업 안 키 입력이 목록 단축키(Space 재생, 숫자 별점 등)로 새지 않게 한다.
  event.stopPropagation();
  if (event.key === 'Escape') { event.preventDefault(); closePackJsonDialog(); }
  if (event.key === 's' && (event.metaKey || event.ctrlKey)) { event.preventDefault(); savePackJsonDialog(); }
  if (event.key === 'Tab' && event.target.id === 'packJsonText' && !event.shiftKey) {
    event.preventDefault();
    const field = event.target;
    const { selectionStart: start, selectionEnd: end } = field;
    field.setRangeText('  ', start, end, 'end');
    packRawCheck();
  }
});
window.addEventListener('resize', () => { if (packJson.sound) drawPackWave(); });
$('#packRevert').addEventListener('click', () => {
  state.packDraft = { id: null, dirty: false };
  render();
});
$('#inspectorRating').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-rating]');
  const sound = selectedSound();
  if (!button || !sound) return;
  const rating = Number(button.dataset.rating);
  try {
    await updateRatingsWithoutReordering([sound.id], Number(sound.rating || 0) === rating ? 0 : rating);
  } catch (error) {
    showToast(`별점 지정 실패: ${error.message}`, 5000);
  }
});
$('#revealBtn').addEventListener('click', () => { const sound = selectedSound(); if (sound) window.soundLibrary.reveal(sound.path); });
$('#moveBtn').addEventListener('click', moveSelectedToFolder);
$('#trashBtn').addEventListener('click', trashSelected);

document.addEventListener('keydown', (event) => {
  if (event.target.closest('.shortcut-capture.recording')) return;
  const isSearchField = document.activeElement === $('#searchInput');
  const isTextEntry = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement.tagName)
    || document.activeElement.isContentEditable;
  const isEditing = !isSearchField && isTextEntry;
  const noCommandModifier = !event.metaKey && !event.ctrlKey && !event.altKey;
  if (state.categoryKeyboardMode && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)
    && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      moveCategorySelectionWithArrow(event.key === 'ArrowDown' ? 1 : -1);
    } else {
      navigateCategoryHorizontally(event.key === 'ArrowRight' ? 1 : -1);
    }
    return;
  }
  if (event.key === 'ArrowLeft' && !isEditing && !event.metaKey && !event.ctrlKey && !event.altKey
    && (!isSearchField || searchKeyboardNavigation)) {
    event.preventDefault();
    enterCategoryKeyboardNavigation();
    return;
  }
  if (/^[1-5]$/.test(event.key) && !isTextEntry && noCommandModifier
    && !document.querySelector('.dialog-backdrop:not(.hidden)')) {
    event.preventDefault();
    if (!event.repeat) setSelectedRating(Number(event.key));
    return;
  }
  if (['ArrowUp', 'ArrowDown'].includes(event.key) && !isEditing && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (isSearchField) searchKeyboardNavigation = true;
    moveSoundSelectionWithArrow(event.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (isSearchField && event.key === ' ' && (event.shiftKey || searchKeyboardNavigation)
    && !event.metaKey && !event.ctrlKey && !event.altKey) {
    event.preventDefault();
    if (!event.repeat) toggleSelectedPlayback();
    return;
  }
  if (event.key === 'Escape' && state.categoryKeyboardMode) {
    event.preventDefault();
    leaveCategoryKeyboardNavigation();
    return;
  }
  if (event.key === 'Escape' && state.selectedCategories.size) {
    state.categoryAnchor = null;
    clearCategorySelection();
    return;
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'a' && !['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) {
    event.preventDefault();
    state.selectedIds = new Set(state.visibleSounds.map((sound) => sound.id));
    if (!state.selectedId && state.visibleSounds[0]) state.selectedId = state.visibleSounds[0].id;
    renderList();
    return;
  }
  const shortcut = shortcutFromKeyboardEvent(event);
  const action = actionForShortcut(shortcut);
  if (!action) return;
  if (shortcut === 'Enter' && ['INPUT', 'TEXTAREA', 'BUTTON', 'SELECT'].includes(document.activeElement.tagName)) return;
  if (shortcut === 'Space' && ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName)) return;
  event.preventDefault();
  runShortcut(action);
});

function clearCategoryDropIndicators() {
  document.querySelectorAll('.category-tree-row.drag-over, .category-tree-row.drag-between-before, .category-tree-row.drag-between-after')
    .forEach((row) => {
      row.classList.remove('drag-over', 'drag-between-before', 'drag-between-after');
      delete row.dataset.dropHint;
    });
  document.querySelectorAll('.root-drop-over').forEach((element) => element.classList.remove('root-drop-over'));
  document.querySelectorAll('#tagList [data-tag].drag-over').forEach((element) => element.classList.remove('drag-over'));
}

function categoryDropIntent(event) {
  const row = event.target.closest('[data-category-row]');
  if (!row) {
    const root = event.target.closest('[data-root-drop], #categoryList');
    return root ? { category: '미분류', mode: 'root', row: null, reference: '' } : null;
  }
  const category = row.dataset.categoryRow;
  if (internalNativeDrag !== 'category') return { category, mode: 'child', row, reference: category };
  const rect = row.getBoundingClientRect();
  const ratio = rect.height ? (event.clientY - rect.top) / rect.height : 0.5;
  if (internalDraggedCategories.includes('미분류')) {
    const parent = category.includes('/') ? category.slice(0, category.lastIndexOf('/')) : '미분류';
    return { category: parent, mode: ratio < 0.5 ? 'before' : 'after', row, reference: category };
  }
  if (ratio > 0.27 && ratio < 0.73) return { category, mode: 'child', row, reference: category };
  const parent = category.includes('/') ? category.slice(0, category.lastIndexOf('/')) : '미분류';
  return { category: parent, mode: ratio <= 0.27 ? 'before' : 'after', row, reference: category };
}

// A Finder/native audio drop must always be handled by Sound Shelf. Without
// ---- 유튜브 주소 붙여넣기 → WAV 자동 저장 -------------------------------------
const youtubeImportQueue = [];
const youtubeImportPending = new Set();
let youtubeImportRunning = false;

function shortYouTubeLabel(url) {
  return window.YouTubeImport.youtubeVideoId(url) || url;
}

// ipcRenderer.invoke 는 메인 쪽 오류 앞에 "Error invoking remote method …" 를 덧붙인다.
function ipcErrorMessage(error) {
  return String(error?.message || error || '').replace(/^Error invoking remote method '[^']*': (?:Error: )?/, '');
}

async function runYouTubeImport(url, category) {
  const label = shortYouTubeLabel(url);
  showToast(`유튜브 음원 가져오는 중 · ${label}`, 60000);
  try {
    const snapshot = await window.soundLibrary.importYouTube({ url, category });
    const imported = snapshot.importedSound;
    if (imported) {
      state.selectedId = imported.id;
      state.selectedIds = new Set([imported.id]);
      if (imported.categoryPath && imported.categoryPath !== '미분류') state.collapsedCategories.delete(imported.categoryPath);
    }
    setLibrary(snapshot);
    const folder = imported?.categoryPath && imported.categoryPath !== '미분류' ? `“${imported.categoryPath}” 폴더` : '볼트';
    showToast(`“${imported?.title || label}” WAV 파일을 ${folder}에 저장했습니다.`, 5000);
  } catch (error) {
    showToast(`유튜브 가져오기 실패: ${ipcErrorMessage(error)}`, 7000);
  }
}

// 여러 주소를 한 번에 붙여 넣어도 순서대로 하나씩 받고, 같은 영상을 두 번 붙여 넣으면 한 번만 받는다.
// 기본 저장 위치는 미분류(볼트 루트)다. 카테고리 폴더 위에 링크를 직접 떨어뜨린 경우에만 그 폴더로 간다.
async function importYouTubeUrls(urls, category = '') {
  const fresh = urls.filter((url) => !youtubeImportPending.has(url));
  if (!fresh.length) return showToast('같은 영상을 이미 가져오는 중입니다.', 3000);
  for (const url of fresh) {
    youtubeImportPending.add(url);
    youtubeImportQueue.push({ url, category });
  }
  if (fresh.length > 1) showToast(`유튜브 주소 ${fresh.length}개를 순서대로 가져옵니다.`, 4000);
  if (youtubeImportRunning) return;
  youtubeImportRunning = true;
  try {
    while (youtubeImportQueue.length) {
      const next = youtubeImportQueue.shift();
      try {
        await runYouTubeImport(next.url, next.category);
      } finally {
        youtubeImportPending.delete(next.url);
      }
    }
  } finally {
    youtubeImportRunning = false;
  }
}

// 카테고리를 보고 있으면 그 폴더로 넣는다. 그 외에는 볼트 루트로.
function pasteTargetCategory() {
  if (!state.filter.startsWith('category:')) return null;
  const category = state.filter.slice(9);
  return category && category !== '미분류' ? category : null;
}

// Finder에서 ⌘C로 복사한 오디오 파일을 볼트로 옮긴다. Finder가 복사한 파일은
// 렌더러의 clipboardData에 실려 오지 않으므로 메인 프로세스가 붙여넣기판을 읽는다.
async function pasteClipboardFiles() {
  const where = pasteTargetCategory();
  try {
    const result = await window.soundLibrary.pasteClipboardFiles({ category: where });
    if (result?.reason === 'unsupported') {
      showToast('복사한 항목 중에 오디오나 영상 파일이 없습니다.', 4000);
      return;
    }
    if (!result?.ok) return;
    setLibrary(result.snapshot);
    showToast(`${result.count}개를 ${where ? `“${where}”로` : '볼트로'} 가져왔습니다.`, 4000);
  } catch (error) {
    showToast(error.message, 6000);
  }
}

// ⌘V는 클립보드 내용에 따라 두 가지로 갈린다.
//   유튜브 영상·뮤직 주소 → 내려받아 가져오기
//   Finder에서 복사한 오디오 파일·폴더 → 볼트로 옮겨 등록
// 메모·태그·이름 입력 중에는 글자 그대로 붙여 넣어야 하므로 건드리지 않는다.
// 검색창은 예외: 검색창에 주소를 붙여 넣는 사람은 검색이 아니라 가져오기를 기대한다.
document.addEventListener('paste', (event) => {
  if (document.querySelector('.dialog-backdrop:not(.hidden)')) return;
  const active = document.activeElement;
  const isTextEntry = ['INPUT', 'TEXTAREA', 'SELECT'].includes(active?.tagName) || active?.isContentEditable;
  if (isTextEntry && active !== $('#searchInput')) return;

  const text = event.clipboardData?.getData('text/plain') || '';
  const urls = window.YouTubeImport.extractYouTubeUrls(text);
  if (urls.length) {
    event.preventDefault();
    importYouTubeUrls(urls);
    return;
  }
  if (window.YouTubeImport.isPlaylistOnlyUrl(text.trim())) {
    event.preventDefault();
    showToast('재생목록 주소는 지원하지 않습니다. 영상 하나의 주소를 붙여 넣어 주세요.', 5000);
    return;
  }
  // 주소가 아니면 파일 쪽이다. 붙여넣기판에 파일이 있으면 Chromium이 types에
  // 'Files'를 넣어 주므로, 그때만 기본 동작을 막는다. 이렇게 하지 않으면
  // 검색창에 평범한 글자를 붙여 넣는 것까지 막힌다.
  if ([...(event.clipboardData?.types || [])].includes('Files')) {
    event.preventDefault();
    pasteClipboardFiles();
    return;
  }
  // 입력창이 아니면 글자를 붙여 넣을 곳이 없다. Chromium이 'Files'를 알려주지
  // 않는 경우까지 받아내되, 붙여넣기판이 비어 있으면 조용히 지나간다.
  if (!isTextEntry) pasteClipboardFiles();
});

// this capture-phase guard, Chromium can navigate to the dropped audio file
// and show its black, standalone media-player window.
for (const eventName of ['dragenter', 'dragover', 'drop']) {
  window.addEventListener(eventName, (event) => {
    const types = [...(event.dataTransfer?.types || [])];
    if (types.includes('Files') || types.includes('text/uri-list')) event.preventDefault();
  }, { capture: true });
}

document.addEventListener('dragenter', (event) => {
  const internalCategory = internalNativeDrag === 'category' || event.dataTransfer?.types.includes(CATEGORY_DRAG_TYPE);
  if (!internalCategory && !event.dataTransfer?.types.includes('Files') && !event.dataTransfer?.types.includes('text/uri-list')) return;
  event.preventDefault();
});
document.addEventListener('dragover', (event) => {
  const internalCategory = internalNativeDrag === 'category' || event.dataTransfer?.types.includes(CATEGORY_DRAG_TYPE);
  if (!internalCategory && !event.dataTransfer?.types.includes('Files') && !event.dataTransfer?.types.includes('text/uri-list')) return;
  event.preventDefault();
  clearCategoryDropIndicators();
  if (internalNativeDrag === 'range') {
    event.dataTransfer.dropEffect = 'none';
    return;
  }
  const tagTarget = event.target.closest('#tagList [data-tag]');
  if (internalNativeDrag === 'sound' && internalDraggedSoundIds.length && tagTarget) {
    tagTarget.classList.add('drag-over');
    event.dataTransfer.dropEffect = 'link';
    return;
  }
  const intent = categoryDropIntent(event);
  if (intent?.row) {
    if (intent.mode === 'child') {
      intent.row.classList.add('drag-over');
      intent.row.dataset.dropHint = '하위 폴더로 이동';
    } else {
      intent.row.classList.add(intent.mode === 'before' ? 'drag-between-before' : 'drag-between-after');
      intent.row.dataset.dropHint = intent.category === '미분류' ? '최상위로 이동' : '같은 상위 폴더로 이동';
    }
  } else if (intent?.mode === 'root') {
    $('[data-root-drop]')?.classList.add('root-drop-over');
  }
  if (intent || state.filter.startsWith('category:')) event.dataTransfer.dropEffect = 'move';
});
document.addEventListener('dragleave', (event) => {
  if (!event.relatedTarget) clearCategoryDropIndicators();
});
document.addEventListener('drop', async (event) => {
  event.preventDefault();
  const droppedTag = event.target.closest('#tagList [data-tag]')?.dataset.tag || '';
  const intent = categoryDropIntent(event);
  const dragKind = internalNativeDrag;
  const draggedCategories = [...internalDraggedCategories];
  const draggedSoundIds = [...internalDraggedSoundIds];
  const categoryMove = internalNativeDrag === 'category' && intent;
  clearInternalNativeDrag();
  clearCategoryDropIndicators();
  // Native range drag needs a disposable WAV path. If the drag returns to
  // Sound Shelf, never route that transport file through normal file import.
  if (dragKind === 'range') return;
  if (dragKind === 'sound' && draggedSoundIds.length && droppedTag) {
    await commitTagChange(draggedSoundIds, { addTags: [droppedTag] }, `#${droppedTag} 추가`);
    return;
  }
  if (categoryMove) {
    showToast('폴더 순서를 변경하는 중…', 10000);
    try {
      setLibrary(await window.soundLibrary.reorderCategories({
        categories: draggedCategories,
        referenceCategory: intent.reference,
        position: intent.mode === 'child' ? 'inside' : intent.mode
      }));
      showToast(intent.mode === 'child' ? '폴더를 하위 폴더로 이동했습니다.' : '폴더 위치와 순서를 변경했습니다.');
    } catch (error) {
      showToast(`순서 변경 실패: ${error.message}`, 5000);
    }
    return;
  }
  const selectedCategory = state.filter.startsWith('category:') ? state.filter.slice('category:'.length) : '';
  const dropCategory = intent?.category || selectedCategory;
  if (dragKind === 'sound' && draggedSoundIds.length && dropCategory) {
    showToast(`“${dropCategory}” 폴더로 파일을 이동하는 중…`, 10000);
    try {
      setLibrary(await window.soundLibrary.moveSoundsToCategory({ ids: draggedSoundIds, category: dropCategory }));
      showToast(`${draggedSoundIds.length}개 파일을 이동했습니다.`);
    } catch (error) {
      showToast(`이동 실패: ${error.message}`, 5000);
    }
    return;
  }
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) {
    // 브라우저 주소창이나 링크를 끌어다 놓은 경우: 유튜브 주소면 음원을 WAV로 가져온다.
    const droppedText = `${event.dataTransfer?.getData('text/uri-list') || ''}\n${event.dataTransfer?.getData('text/plain') || ''}`;
    const urls = window.YouTubeImport.extractYouTubeUrls(droppedText);
    if (urls.length) await importYouTubeUrls(urls, intent?.category || '');
    return;
  }
  if (dropCategory) {
    showToast(dropCategory === '미분류' ? '최상위 폴더로 이동하는 중…' : `“${dropCategory}” 폴더로 이동하는 중…`, 10000);
    try {
      const snapshot = await window.soundLibrary.dropFilesToCategory(dropCategory, files);
      if (dropCategory !== '미분류') state.collapsedCategories.delete(dropCategory);
      setLibrary(snapshot);
      showToast('파일 또는 폴더를 이동했습니다.');
    } catch (error) {
      showToast(`이동 실패: ${error.message}`, 5000);
    }
    return;
  }
  showToast('드롭한 사운드를 추가하는 중…', 10000);
  try {
    setLibrary(await window.soundLibrary.addDroppedFiles(files));
    showToast('사운드를 라이브러리에 추가했습니다.');
  } catch (error) {
    showToast(`추가 실패: ${error.message}`, 5000);
  }
});

document.addEventListener('dragend', () => {
  document.querySelectorAll('.category-tree-row.dragging').forEach((row) => row.classList.remove('dragging'));
  clearCategoryDropIndicators();
  clearInternalNativeDrag();
});

player.addEventListener('play', () => {
  stopTransportAnimation();
  updateTransportDisplay();
  transportAnimationFrame = requestAnimationFrame(animateTransport);
});
player.addEventListener('pause', () => {
  stopTransportAnimation();
  updateTransportDisplay();
});
player.addEventListener('ended', () => {
  stopTransportAnimation();
  state.playingId = null;
  state.followSelectionPlayback = false;
  state.playRangeEnd = null;
  updateTransportDisplay();
});
player.addEventListener('timeupdate', () => {
  if (state.playRangeEnd !== null && player.currentTime >= state.playRangeEnd) {
    pausePreviewPlayback();
    state.playRangeEnd = null;
  }
});
window.soundLibrary.onScanProgress(({ current, total, fileName }) => showToast(`사운드 분석 중 ${current}/${total} · ${fileName}`, 1200));
window.soundLibrary.onYouTubeProgress(({ url, phase, percent, title }) => {
  const label = title || shortYouTubeLabel(url);
  if (phase === 'convert') showToast(`WAV로 변환 중 · ${label}`, 60000);
  else showToast(`유튜브 음원 내려받는 중 ${Math.floor(percent || 0)}% · ${label}`, 60000);
});
// 기동 시 라이브러리 파손을 복구했거나 볼트를 열지 못했으면 조용히 넘어가지 않는다.
// 사용자가 모르면 "태그가 다 사라졌다"로만 보이고, 원인을 짚을 단서가 없다.
let startupWarningShown = false;
function reportStartupProblems(snapshot) {
  if (startupWarningShown) return;
  const recovery = snapshot?.libraryRecovery;
  const vaultError = snapshot?.vaultActivationError;
  if (!recovery && !vaultError) return;
  startupWarningShown = true;
  if (recovery?.recoveredFrom) {
    showToast(`라이브러리 파일이 손상되어 백업(${recovery.recoveredFrom})에서 복구했습니다.`, 10000);
  } else if (recovery) {
    showToast('라이브러리 파일이 손상되었고 쓸 수 있는 백업이 없습니다. 볼트를 다시 열어 주세요.', 12000);
  }
  if (vaultError) showToast(`볼트를 열지 못했습니다: ${vaultError}`, 12000);
}

window.soundLibrary.onLibraryUpdated((snapshot) => {
  setLibrary(snapshot);
  reportStartupProblems(snapshot);
  if (snapshot.updateReason === 'folder-change') showToast('폴더 변경 사항을 자동으로 반영했습니다.', 1800);
  if (snapshot.updateReason === 'startup') showToast('사운드 라이브러리를 불러왔습니다.', 1800);
  if (snapshot.updateReason === 'vault-cached') showToast('저장된 목록을 표시했습니다. 폴더 동기화는 백그라운드에서 계속됩니다.', 2500);
  if (snapshot.updateReason === 'remote-sync') showToast('다른 Mac의 변경 사항을 반영했습니다.', 2000);
});
window.soundLibrary.onLibraryNotice((message) => showToast(message, 8000, '#noticeToast'));
window.soundLibrary.onUpdateStatus((status) => {
  state.updateStatus = status;
  renderUpdateSettings();
});
window.soundLibrary.onDragError((message) => showToast(`드래그를 시작하지 못했습니다: ${message}`, 4000));
window.soundLibrary.onShortcut((shortcut) => {
  const action = actionForShortcut(shortcut);
  if (action) runShortcut(action);
});
new ResizeObserver(drawDetailWaveform).observe(detailWrap);

window.soundLibrary.getLibrary().then((snapshot) => {
  setLibrary(snapshot);
  reportStartupProblems(snapshot);
  if (snapshot.loading) showToast('사운드 라이브러리를 불러오는 중입니다…', 4000);
}).catch((error) => showToast(`라이브러리를 불러오지 못했습니다: ${error.message}`, 10000));
window.soundLibrary.getUpdateStatus().then((status) => {
  state.updateStatus = status;
  renderUpdateSettings();
}).catch((error) => console.error('Could not read update status:', error));

// ---- Motion Studio 효과음 고르기 모드 ----
// Resolve 의 Motion Studio 에서 "Pick in Sound Shelf" 를 누르면 이 모드로 앞에 뜬다.
// 행의 '넣기' 또는 이름 더블클릭 → 그 소리가 Motion Studio 설정·프리셋·타임라인에 들어가고 Resolve 로 돌아간다.
function renderPickBanner() {
  let banner = document.querySelector('#pickBanner');
  if (!state.pick) { banner?.remove(); return; }
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'pickBanner';
    banner.className = 'pick-banner';
    banner.innerHTML = '<span class="pick-label"></span><span class="pick-hint">소리를 \'넣기\' 하거나 이름을 더블클릭하세요</span><button class="pick-cancel" type="button">취소</button>';
    banner.querySelector('.pick-cancel').addEventListener('click', async () => {
      if (state.pick?.local) {                      // 프리셋 화면의 '소리 고르기' 취소 → 화면으로 돌아감
        mp.choosing = null;
        setPickMode(null);
        return openMotionPresets();
      }
      await window.soundLibrary.cancelPick();
      setPickMode(null);
    });
    document.querySelector('.main-pane')?.prepend(banner);
  }
  banner.querySelector('.pick-label').textContent = state.pick.label;
}

function setPickMode(pick) {
  state.pick = pick;
  document.body.classList.toggle('picking', Boolean(pick));
  renderPickBanner();
  render();
}

async function chooseForMotionStudio(sound) {
  if (!state.pick) return;
  if (state.pick.local) return chooseForMotionPreset(sound);
  showToast(`${state.pick.label} 에 넣는 중…`, 15000);
  const result = await window.soundLibrary.choosePick(sound.id);
  setPickMode(null);
  showToast(result.message, result.ok ? 3000 : 7000);
}

// 플러그인의 "Open in Sound Shelf"(slot=preset) 는 Motion 프리셋 화면으로, In/Out 고르기는 본 창 고르기 모드로
function receivePickMode(pick) {
  if (!pick) return;
  if (pick.slot === 'preset') {
    if (state.pick && !state.pick.local) setPickMode(null);
    return openMotionPresets({ request: pick });
  }
  if (mp.open) closeMotionPresets();
  setPickMode(pick);
}
window.soundLibrary.onPickMode((pick) => receivePickMode(pick));
window.soundLibrary.getPickMode().then((pick) => receivePickMode(pick)).catch(() => {});

// ---- Motion 프리셋 화면(모션 + 효과음) ----
// 프리셋 목록에서 고르고, In/Out 효과음·볼륨·맞출 순간을 조절한다. 파형을 클릭하면 "효과음 안의 맞출 지점(hit)"이 바뀌고
// ±1프레임으로 미세 조정한다. 바꾼 값은 곧바로 프리셋 파일에 저장된다. Resolve 의 Motion Studio 에서 "Open in Sound Shelf" 로
// 열었을 때는 '적용' 으로 모션 + 효과음을 그 클립에 넣는다(플러그인이 오디오를 깔고 비디오와 Link).
const MP_ALIGN_NAMES = ['자동', '시작', '가장 빠른 순간', '도착'];
const mp = { open: false, presets: [], file: null, request: null, saveTimers: {}, audio: new Audio(), stopAt: null, durations: {}, choosing: null };
mp.audio.addEventListener('timeupdate', () => { if (mp.stopAt !== null && mp.audio.currentTime >= mp.stopAt) { mp.audio.pause(); mp.stopAt = null; } });

const mpFps = () => mp.request?.fps || 30;
const mpCurrent = () => mp.presets.find((item) => item.file === mp.file) || null;
const mpSlotKey = (slot) => (slot === 'In' ? 'in' : 'out');
const mpFormatTime = (seconds) => `${(Number(seconds) || 0).toFixed(3)}s · ${Math.round((Number(seconds) || 0) * mpFps())}f`;

async function openMotionPresets({ request = null } = {}) {
  if (request) mp.request = request;
  mp.open = true;
  $('#motionPresetDialog').classList.remove('hidden');
  try {
    mp.presets = await window.soundLibrary.listMotionPresets();
  } catch (error) {
    mp.presets = [];
    showToast(`Motion 프리셋을 읽지 못했습니다: ${error.message}`, 6000);
  }
  if (!mpCurrent()) {
    const wanted = mp.request?.preset || '';
    mp.file = (mp.presets.find((item) => wanted && (`${item.category}/${item.name}` === wanted || item.file === wanted)) || mp.presets[0])?.file || null;
  }
  renderMotionPresets();
}

function closeMotionPresets() {
  mp.open = false;
  mp.audio.pause();
  $('#motionPresetDialog').classList.add('hidden');
}

function renderMotionPresets() {
  const mode = $('#mpMode');
  mode.textContent = mp.request?.slot === 'preset'
    ? `Resolve 에서 열림 · 적용하면 이 클립에 모션 + 효과음이 들어갑니다 (${mpFps()}fps)`
    : '편집만 가능 · 적용은 Resolve 의 Motion Studio 에서 "Open in Sound Shelf" 로 여세요';
  const listEl = $('#mpList');
  if (!mp.presets.length) {
    listEl.innerHTML = '<p class="mp-cat">프리셋 없음</p><p style="padding:0 6px;font-size:12px;opacity:.7">Resolve 의 Motion Studio 에서 Save Preset 으로 먼저 저장하세요.</p>';
    $('#mpEditor').innerHTML = '';
    return;
  }
  let lastCategory = null;
  listEl.innerHTML = mp.presets.map((preset) => {
    const header = preset.category !== lastCategory ? `<div class="mp-cat">${escapeHtml(preset.category.toUpperCase())}</div>` : '';
    lastCategory = preset.category;
    const sounds = [preset.in.soundTitle && `In ♪ ${preset.in.soundTitle}`, preset.out.soundTitle && `Out ♪ ${preset.out.soundTitle}`].filter(Boolean).join(' · ') || '효과음 없음';
    return `${header}<button type="button" class="mp-item ${preset.file === mp.file ? 'active' : ''}" data-file="${escapeHtml(preset.file)}">${escapeHtml(preset.name)}<small>${escapeHtml(sounds)}</small></button>`;
  }).join('');
  renderMotionPresetEditor();
}

function renderMotionPresetEditor() {
  const preset = mpCurrent();
  const editor = $('#mpEditor');
  if (!preset) { editor.innerHTML = ''; return; }
  const canApply = mp.request?.slot === 'preset';
  editor.innerHTML = `
    <div class="mp-title"><h3>${escapeHtml(preset.name)}</h3>
      <button type="button" class="subtle-button" data-mp="save-as">다른 이름으로 저장</button>
      <button type="button" class="primary-button" data-mp="apply" ${canApply ? '' : 'disabled title="Resolve 에서 Open in Sound Shelf 로 열었을 때만 적용할 수 있습니다"'}>적용</button></div>
    ${['In', 'Out'].map((slot) => motionSlotHtml(slot, preset[mpSlotKey(slot)])).join('')}`;
  for (const slot of ['In', 'Out']) drawMotionWave(slot);
}

function motionSlotHtml(slot, info) {
  const motion = info.family === 'none' ? '모션 없음' : `${info.family} · ${info.variant}`;
  const sound = info.sound
    ? `${escapeHtml(info.soundTitle)}${info.missing ? ' <span style="color:var(--danger)">(파일 없음)</span>' : ''}`
    : '<span style="opacity:.6">효과음 없음</span>';
  const alignOptions = MP_ALIGN_NAMES.map((name, index) => {
    const label = index === 0 ? `자동 (${MP_ALIGN_NAMES[mpAutoAlign(info.family)]})` : name;
    return `<option value="${index}" ${info.align === index ? 'selected' : ''}>${label}</option>`;
  }).join('');
  const has = Boolean(info.sound) && !info.missing;
  return `<div class="mp-slot" data-slot="${slot}">
    <div class="mp-slot-head"><strong>${slot} · ${escapeHtml(motion)}</strong>
      <button type="button" class="subtle-button mp-small" data-mp="choose">소리 고르기</button>
      ${info.sound ? '<button type="button" class="subtle-button mp-small" data-mp="clear">빼기</button>' : ''}</div>
    <div class="mp-sound">♪ ${sound}</div>
    ${has ? `<div class="mp-wave-wrap" data-mp-wave><canvas class="mp-wave"></canvas><div class="mp-wave-empty hidden"></div></div>
    <div class="mp-controls">
      <span>맞출 지점</span><span class="mp-hit">${mpFormatTime(info.hit)}</span>
      <button type="button" class="subtle-button mp-small" data-mp="nudge" data-step="-1">◀ 1f</button>
      <button type="button" class="subtle-button mp-small" data-mp="nudge" data-step="1">1f ▶</button>
      <button type="button" class="subtle-button mp-small" data-mp="listen">▶ 지점 듣기</button>
      <button type="button" class="subtle-button mp-small" data-mp="play">▶ 전체</button>
    </div>
    <div class="mp-controls" style="margin-top:8px">
      <label>모션의 <select data-mp-field="align">${alignOptions}</select> 에 맞춤</label>
      <label>볼륨 <input type="range" min="-40" max="12" step="0.5" value="${info.volume}" data-mp-field="volume"><span data-mp-vol>${info.volume.toFixed(1)} dB</span></label>
      <label>미세 이동 <input type="number" min="-2" max="2" step="${(1 / mpFps()).toFixed(4)}" value="${info.offset}" data-mp-field="offset"> 초</label>
    </div>` : ''}
  </div>`;
}

// Motion Studio 의 autoSoundAlign 과 같은 규칙: 자동일 때 실제로 쓰이는 순간(1 시작 2 가장 빠름 3 도착)
function mpAutoAlign(family) {
  if (['droprise', 'zoom', 'flip'].includes(family)) return 3;
  if (['slide', 'spin', 'reference'].includes(family)) return 2;
  return 1;
}

async function motionDuration(info) {
  if (info.soundDuration > 0) return info.soundDuration;
  if (mp.durations[info.soundPath]) return mp.durations[info.soundPath];
  const probe = new Audio(fileUrl(info.soundPath));
  const duration = await new Promise((resolve) => {
    probe.addEventListener('loadedmetadata', () => resolve(probe.duration), { once: true });
    probe.addEventListener('error', () => resolve(0), { once: true });
  });
  mp.durations[info.soundPath] = Number.isFinite(duration) ? duration : 0;
  return mp.durations[info.soundPath];
}

async function drawMotionWave(slot) {
  const preset = mpCurrent();
  const wrap = document.querySelector(`#mpEditor .mp-slot[data-slot="${slot}"] [data-mp-wave]`);
  if (!preset || !wrap) return;
  const info = preset[mpSlotKey(slot)];
  const canvas = wrap.querySelector('canvas');
  const empty = wrap.querySelector('.mp-wave-empty');
  const duration = await motionDuration(info);
  let peaks = [];
  if (info.soundId) {
    if (!state.waveforms.has(info.soundId)) {
      try { state.waveforms.set(info.soundId, await window.soundLibrary.getWaveform(info.soundId)); } catch { /* 파형 없이 진행 */ }
    }
    const waveform = state.waveforms.get(info.soundId);
    if (waveform?.left?.length) {
      const normalized = normalizeWaveform(waveform);
      peaks = normalized.left.map((left, index) => Math.max(left, normalized.right?.[index] || 0));
    }
  }
  if (!wrap.isConnected) return;
  const rect = wrap.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  canvas.width = Math.round(rect.width * ratio);
  canvas.height = Math.round(rect.height * ratio);
  const context = canvas.getContext('2d');
  context.scale(ratio, ratio);
  context.clearRect(0, 0, rect.width, rect.height);
  const center = rect.height / 2;
  if (peaks.length) {
    const bars = resamplePeaks(peaks, Math.max(60, Math.floor(rect.width / 2)));
    const step = rect.width / bars.length;
    context.fillStyle = '#cdcdcd';
    bars.forEach((peak, index) => {
      const height = Math.max(1, peak * rect.height * 0.45);
      context.fillRect(index * step, center - height, Math.max(1, step * 0.6), height * 2);
    });
  } else {
    empty.textContent = info.soundId ? '파형을 만들 수 없습니다 — 클릭은 그대로 됩니다' : 'Sound Shelf 라이브러리 밖의 소리라 파형이 없습니다 — 클릭은 그대로 됩니다';
    empty.classList.remove('hidden');
  }
  if (duration > 0) {
    // 1프레임 눈금(너무 촘촘하면 생략)
    const frame = 1 / mpFps();
    if (rect.width / (duration / frame) >= 5) {
      context.fillStyle = '#ffffff18';
      for (let t = 0; t <= duration; t += frame) context.fillRect(Math.round((t / duration) * rect.width), rect.height - 6, 1, 6);
    }
    const x = Math.min(rect.width - 1, Math.max(0, (info.hit / duration) * rect.width));
    context.fillStyle = getComputedStyle(document.body).getPropertyValue('--accent').trim() || '#e7e7e7';
    context.fillRect(x - 1, 0, 2, rect.height);
    context.beginPath();
    context.moveTo(x - 6, 0); context.lineTo(x + 6, 0); context.lineTo(x, 8); context.closePath(); context.fill();
  }
  wrap.dataset.duration = String(duration || 0);
}

/// 값 바꾸기: 화면은 바로, 파일 저장은 잠깐 모아서(드래그·슬라이더 중 과도한 쓰기 방지)
function setMotionSlot(slot, changes, { redraw = true } = {}) {
  const preset = mpCurrent();
  if (!preset) return;
  const info = preset[mpSlotKey(slot)];
  Object.assign(info, changes);
  if ('align' in changes) info.effectiveAlign = info.align > 0 ? info.align : mpAutoAlign(info.family);
  const slotEl = document.querySelector(`#mpEditor .mp-slot[data-slot="${slot}"]`);
  if (slotEl && 'hit' in changes) slotEl.querySelector('.mp-hit').textContent = mpFormatTime(info.hit);
  if (slotEl && 'volume' in changes) slotEl.querySelector('[data-mp-vol]').textContent = `${Number(info.volume).toFixed(1)} dB`;
  if (redraw) drawMotionWave(slot);
  const key = `${preset.file}|${slot}`;
  const pending = { ...(mp.saveTimers[key]?.settings || {}), ...changes };
  clearTimeout(mp.saveTimers[key]?.timer);
  const file = preset.file;
  mp.saveTimers[key] = { settings: pending, timer: setTimeout(() => saveMotionSlot(file, slot), 350) };
}

async function saveMotionSlot(file, slot) {
  const key = `${file}|${slot}`;
  const pending = mp.saveTimers[key];
  if (!pending) return;
  delete mp.saveTimers[key];
  clearTimeout(pending.timer);
  try {
    await window.soundLibrary.updateMotionPreset({ file, slot, settings: pending.settings });
  } catch (error) {
    showToast(`프리셋 저장 실패: ${error.message}`, 6000);
  }
}

async function flushMotionSaves() {
  await Promise.all(Object.keys(mp.saveTimers).map((key) => {
    const [file, slot] = key.split('|');
    return saveMotionSlot(file, slot);
  }));
}

function playMotionSound(info, from, to) {
  mp.audio.pause();
  mp.audio.src = fileUrl(info.soundPath);
  mp.audio.volume = Math.max(0, Math.min(1, 10 ** (Number(info.volume || 0) / 20) * (state.previewVolume ?? 0.8)));
  mp.audio.currentTime = Math.max(0, from);
  mp.stopAt = to;
  mp.audio.play().catch(() => showToast('효과음을 재생할 수 없습니다.', 4000));
}

function motionHitFromEvent(wrap, event) {
  const rect = wrap.getBoundingClientRect();
  const duration = Number(wrap.dataset.duration) || 0;
  const fraction = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
  return Math.min(duration, fraction * duration);
}

function snapMotionHit(seconds) {
  const frame = 1 / mpFps();
  return Math.max(0, Math.round(Math.round(seconds / frame) * frame * 1000) / 1000);
}

let mpWaveDrag = null;
$('#mpEditor').addEventListener('pointerdown', (event) => {
  const wrap = event.target.closest('[data-mp-wave]');
  if (!wrap || !Number(wrap.dataset.duration)) return;
  const slot = wrap.closest('.mp-slot').dataset.slot;
  mpWaveDrag = { wrap, slot };
  wrap.setPointerCapture(event.pointerId);
  setMotionSlot(slot, { hit: snapMotionHit(motionHitFromEvent(wrap, event)) });
});
$('#mpEditor').addEventListener('pointermove', (event) => {
  if (!mpWaveDrag) return;
  setMotionSlot(mpWaveDrag.slot, { hit: snapMotionHit(motionHitFromEvent(mpWaveDrag.wrap, event)) });
});
$('#mpEditor').addEventListener('pointerup', () => {
  if (!mpWaveDrag) return;
  const info = mpCurrent()?.[mpSlotKey(mpWaveDrag.slot)];
  mpWaveDrag = null;
  if (info) playMotionSound(info, info.hit - 0.15, info.hit + 0.6);   // 놓으면 지점 주변을 바로 들려줌
});

$('#mpEditor').addEventListener('input', (event) => {
  const field = event.target.dataset.mpField;
  if (!field) return;
  const slot = event.target.closest('.mp-slot').dataset.slot;
  const value = Number(event.target.value);
  if (!Number.isFinite(value)) return;
  if (field === 'volume') setMotionSlot(slot, { volume: value }, { redraw: false });
  if (field === 'offset') setMotionSlot(slot, { offset: Math.max(-2, Math.min(2, value)) }, { redraw: false });
  if (field === 'align') {
    setMotionSlot(slot, { align: value }, { redraw: false });
  }
});

$('#mpEditor').addEventListener('click', async (event) => {
  const button = event.target.closest('[data-mp]');
  if (!button) return;
  const preset = mpCurrent();
  if (!preset) return;
  const slot = button.closest('.mp-slot')?.dataset.slot;
  const info = slot ? preset[mpSlotKey(slot)] : null;
  const action = button.dataset.mp;
  if (action === 'nudge') {
    setMotionSlot(slot, { hit: snapMotionHit(info.hit + Number(button.dataset.step) / mpFps()) });
    playMotionSound(info, info.hit - 0.15, info.hit + 0.6);
  } else if (action === 'listen') {
    playMotionSound(info, info.hit - 0.4, info.hit + 0.8);
  } else if (action === 'play') {
    playMotionSound(info, 0, null);
  } else if (action === 'clear') {
    await flushMotionSaves();
    try {
      const updated = await window.soundLibrary.updateMotionPreset({ file: preset.file, slot, settings: {}, clearSound: true });
      mp.presets[mp.presets.indexOf(preset)] = updated;
      renderMotionPresets();
    } catch (error) { showToast(`프리셋 저장 실패: ${error.message}`, 6000); }
  } else if (action === 'choose') {
    // 본 창 목록에서 소리를 고른다(이 화면은 잠시 닫았다가 고르면 다시 열림)
    await flushMotionSaves();
    mp.choosing = { file: preset.file, slot };
    closeMotionPresets();
    setPickMode({ label: `${preset.name} · ${slot} 효과음`, slot: slot.toLowerCase(), local: true });
  } else if (action === 'save-as') {
    await flushMotionSaves();
    const name = await openInputDialog({ title: '다른 이름으로 저장', description: `"${preset.category}" 카테고리에 새 이름으로 복사합니다.`, value: `${preset.name} 2` });
    if (!name) return;
    try {
      const created = await window.soundLibrary.saveMotionPresetAs({ file: preset.file, category: preset.category, name });
      mp.file = created.file;
      await openMotionPresets();
      showToast(`"${created.name}" 으로 저장했습니다.`);
    } catch (error) { showToast(error.message, 6000); }
  } else if (action === 'apply') {
    await flushMotionSaves();
    const result = await window.soundLibrary.applyMotionPreset(preset.file);
    showToast(result.message, result.ok ? 4000 : 7000);
    if (result.ok) { mp.request = null; closeMotionPresets(); }
  }
});

$('#mpList').addEventListener('click', async (event) => {
  const item = event.target.closest('.mp-item');
  if (!item) return;
  await flushMotionSaves();
  mp.audio.pause();
  mp.file = item.dataset.file;
  renderMotionPresets();
});
$('#mpClose').addEventListener('click', async () => {
  await flushMotionSaves();
  closeMotionPresets();
});
$('#motionPresetsBtn').addEventListener('click', () => openMotionPresets());

/// 프리셋 화면의 '소리 고르기' 에서 고른 소리를 그 프리셋 슬롯에 넣고 화면을 다시 연다
async function chooseForMotionPreset(sound) {
  const target = mp.choosing;
  mp.choosing = null;
  setPickMode(null);
  if (!target) return;
  try {
    await window.soundLibrary.updateMotionPreset({ file: target.file, slot: target.slot, settings: { hit: 0 }, soundId: sound.id });
    mp.file = target.file;
  } catch (error) {
    showToast(`프리셋 저장 실패: ${error.message}`, 6000);
  }
  await openMotionPresets();
}
