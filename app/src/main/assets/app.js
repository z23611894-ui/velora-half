(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const state = {
    tracks: [], trash: [], currentUri: null, lastTrackUri: null, positionMs: 0, durationMs: 0,
    playing: false, ready: false, speed: 1, pitch: 1, repeatOne: false,
    muted: false, skipSeconds: 20, sleepEndAt: 0, artwork: null,
    filter: 'all', screen: 'libraryScreen', sort: 'newest', search: '', renderedArtwork: undefined,
    renameUri: null, pendingConfirm: null, lastToastTimer: null, lastQueue: [], trackByUri: new Map()
  };

  const bridge = (name, ...args) => {
    try {
      if (window.Velora && typeof window.Velora[name] === 'function') return window.Velora[name](...args);
      toast('هذه الوظيفة متاحة داخل تطبيق Android فقط.');
    } catch (error) { toast('تعذر تنفيذ العملية: ' + (error?.message || 'خطأ')); }
  };
  const safeText = (value) => String(value ?? '');
  const escapeHtml = (value) => safeText(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  const fmtTime = (ms) => {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
    return [h,m,s].map(n => String(n).padStart(2,'0')).join(':');
  };
  const fmtSize = (bytes) => {
    const n = Number(bytes) || 0;
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
    if (n >= 1024) return Math.round(n / 1024) + ' KB';
    return n + ' B';
  };
  const toast = (message) => {
    const el = $('toast');
    if (!el) return;
    el.textContent = safeText(message);
    el.classList.add('visible');
    clearTimeout(state.lastToastTimer);
    state.lastToastTimer = setTimeout(() => el.classList.remove('visible'), 2600);
  };
  const show = (id, yes) => $(id)?.classList.toggle('hidden', !yes);
  const currentTrack = () => state.trackByUri.get(state.currentUri) || state.trash.find(t => t.uri === state.currentUri) || null;
  const titleCollator = new Intl.Collator('ar', { sensitivity: 'base', numeric: true });
  let sortedCacheSource = null, sortedCacheSort = null, sortedCacheTracks = [];
  function sortedTracks(applyFilters = true) {
    if (state.tracks !== sortedCacheSource || state.sort !== sortedCacheSort) {
      let base = state.tracks.slice();
      const date = key => Number(key) || 0;
      switch (state.sort) {
      case 'oldest': base.sort((a,b)=>date(a.dateAddedSec)-date(b.dateAddedSec)); break;
      case 'modifiedNew': base.sort((a,b)=>date(b.dateModifiedSec)-date(a.dateModifiedSec)); break;
      case 'modifiedOld': base.sort((a,b)=>date(a.dateModifiedSec)-date(b.dateModifiedSec)); break;
      case 'metadataNew': base.sort((a,b)=>date(b.metadataDateMs || b.dateAddedSec*1000)-date(a.metadataDateMs || a.dateAddedSec*1000)); break;
      case 'metadataOld': base.sort((a,b)=>date(a.metadataDateMs || a.dateAddedSec*1000)-date(b.metadataDateMs || b.dateAddedSec*1000)); break;
      case 'downloads': base.sort((a,b)=>Number(String(b.relativePath||'').toLowerCase().includes('download'))-Number(String(a.relativePath||'').toLowerCase().includes('download')) || date(b.dateAddedSec)-date(a.dateAddedSec)); break;
      case 'nameAsc': base.sort((a,b)=>titleCollator.compare(a.title || '', b.title || '')); break;
      case 'nameDesc': base.sort((a,b)=>titleCollator.compare(b.title || '', a.title || '')); break;
      case 'longest': base.sort((a,b)=>date(b.durationMs)-date(a.durationMs)); break;
      case 'shortest': base.sort((a,b)=>date(a.durationMs)-date(b.durationMs)); break;
      case 'biggest': base.sort((a,b)=>date(b.sizeBytes)-date(a.sizeBytes)); break;
      default: base.sort((a,b)=>date(b.dateAddedSec)-date(a.dateAddedSec));
      }
      sortedCacheSource = state.tracks;
      sortedCacheSort = state.sort;
      sortedCacheTracks = base;
    }
    let list = sortedCacheTracks.slice();
    if (!applyFilters) return list;
    const term = state.search.trim().toLocaleLowerCase();
    if (state.filter === 'favorites') list = list.filter(t => t.favorite);
    if (term) list = list.filter(t => (t.title || '').toLocaleLowerCase().includes(term));
    return list;
  }

  // Persistent, keyed rows: a track card is created once per URI and then updated
  // in place. Scrolling never deletes/recreates cards. Room remains the durable store.
  const libraryRowCache = new Map();
  const trashRowCache = new Map();
  let renderedLibraryOrder = [];
  let renderedTrashOrder = [];
  let libraryBuildGeneration = 0;
  let libraryBuildPending = false;
  let activeRowMenu = null;
  const sharedRowMenu = document.createElement('div');
  sharedRowMenu.className = 'row-menu hidden';
  sharedRowMenu.setAttribute('role', 'menu');
  sharedRowMenu.setAttribute('aria-label', 'خيارات المقطع');
  sharedRowMenu.addEventListener('pointerdown', event => event.stopPropagation());

  function makeTrackRow(track, isTrash) {
    const row = document.createElement('article');
    row.className = 'audio-row';
    row.dataset.uri = track.uri;
    row.dataset.listKind = isTrash ? 'trash' : 'library';
    const icon = document.createElement('div'); icon.className = 'track-icon'; icon.textContent = '♫';
    const info = document.createElement('div'); info.className = 'track-info';
    const title = document.createElement('button');
    title.type = 'button'; title.className = 'track-title'; title.dataset.rowAction = 'activate';
    const meta = document.createElement('div'); meta.className = 'track-meta-line';
    const resume = document.createElement('span'); resume.className = 'resume-chip';
    const duration = document.createElement('span'); duration.className = 'track-duration';
    const size = document.createElement('span'); size.className = 'track-size';
    meta.append(resume, duration, size);
    info.append(title, meta);
    const menuWrap = document.createElement('div'); menuWrap.className = 'row-menu-wrap';
    const menuButton = document.createElement('button');
    menuButton.type = 'button'; menuButton.className = 'row-menu-button';
    menuButton.textContent = '⋮'; menuButton.dataset.rowAction = 'toggle-menu';
    menuButton.setAttribute('aria-label', 'خيارات المقطع');
    menuButton.setAttribute('aria-expanded', 'false');
    menuWrap.appendChild(menuButton);
    row.append(icon, info, menuWrap);
    row._veloraRefs = { title, resume, duration, size, menuButton };
    return row;
  }

  function updateTrackRow(row, track, isTrash) {
    const refs = row._veloraRefs;
    const snapshot = [track.title, track.durationMs, track.sizeBytes, track.lastPositionMs, track.favorite, track.uri === state.currentUri].join('\u001f');
    if (row._veloraSnapshot !== snapshot) {
      refs.title.textContent = track.title || 'مقطع صوتي';
      const position = Number(track.lastPositionMs) || 0;
      refs.resume.textContent = position > 500 && !isTrash ? 'متابعة ' + fmtTime(position) : '';
      refs.resume.classList.toggle('hidden', !(position > 500 && !isTrash));
      refs.duration.textContent = fmtTime(track.durationMs);
      refs.size.textContent = fmtSize(track.sizeBytes);
      row.classList.toggle('current', track.uri === state.currentUri);
      row._veloraSnapshot = snapshot;
    }
    row.dataset.uri = track.uri;
    row.dataset.listKind = isTrash ? 'trash' : 'library';
  }

  function insertRowsChunked(container, rows, generation, kind) {
    let index = 0;
    const step = () => {
      if (kind === 'library' && generation !== libraryBuildGeneration) return;
      const fragment = document.createDocumentFragment();
      const stop = Math.min(rows.length, index + 70);
      for (; index < stop; index++) fragment.appendChild(rows[index]);
      container.appendChild(fragment);
      if (index < rows.length) requestAnimationFrame(step);
      else if (kind === 'library') libraryBuildPending = false;
    };
    step();
  }

  function renderLibrary() {
    closeOpenRowMenus();
    const container = $('audioList');
    const all = sortedTracks(false);
    const term = state.search.trim().toLocaleLowerCase();
    const visibleUris = new Set(all.filter(track => (state.filter !== 'favorites' || track.favorite) && (!term || (track.title || '').toLocaleLowerCase().includes(term))).map(track => track.uri));
    const uriSet = new Set(all.map(track => track.uri));
    const previousOrder = renderedLibraryOrder;
    const oldSet = new Set(previousOrder);
    const survivingOldOrder = previousOrder.filter(uri => uriSet.has(uri));
    const survivingNewOrder = all.map(track => track.uri).filter(uri => oldSet.has(uri));
    const onlyAddRemove = survivingOldOrder.length === survivingNewOrder.length && survivingOldOrder.every((uri, i) => uri === survivingNewOrder[i]);
    const orderChanged = previousOrder.length > 0 && (!onlyAddRemove || (libraryBuildPending && previousOrder.length !== all.length));

    for (const [uri, row] of libraryRowCache) {
      if (!uriSet.has(uri)) { row.remove(); libraryRowCache.delete(uri); }
    }
    const created = [];
    for (const track of all) {
      let row = libraryRowCache.get(track.uri);
      if (!row) {
        row = makeTrackRow(track, false);
        libraryRowCache.set(track.uri, row);
        created.push({ uri: track.uri, row });
      }
      updateTrackRow(row, track, false);
      row.classList.toggle('hidden', !visibleUris.has(track.uri));
    }

    $('libraryCount').textContent = `${state.tracks.length} مقطع صوتي على الهاتف`;
    $('visibleCount').textContent = `${visibleUris.size} ملف`;
    $('allCount').textContent = state.tracks.length;
    $('favoriteCount').textContent = state.tracks.filter(t => t.favorite).length;
    $('sortSelect').value = state.sort;
    $('searchInput').value = state.search;
    $('clearSearch').classList.toggle('hidden', !state.search);
    $('emptyState').classList.toggle('hidden', visibleUris.size !== 0);

    const nextOrder = all.map(track => track.uri);
    const signatureChanged = nextOrder.length !== previousOrder.length || nextOrder.some((uri, i) => uri !== previousOrder[i]);
    if (orderChanged) {
      // Sorting changed: reuse the existing row nodes (never recreate the cards).
      libraryBuildGeneration++;
      libraryBuildPending = true;
      container.replaceChildren();
      insertRowsChunked(container, all.map(track => libraryRowCache.get(track.uri)), libraryBuildGeneration, 'library');
    } else if (previousOrder.length === 0 && created.length) {
      // Initial load: create the persistent cards in small frames to keep taps responsive.
      libraryBuildGeneration++;
      libraryBuildPending = true;
      container.replaceChildren();
      insertRowsChunked(container, all.map(track => libraryRowCache.get(track.uri)), libraryBuildGeneration, 'library');
    } else if (created.length) {
      // New downloads only: insert their new cards in sorted positions; old cards stay mounted.
      for (const item of created) {
        const at = nextOrder.indexOf(item.uri);
        let before = null;
        for (let i = at + 1; i < nextOrder.length; i++) {
          const candidate = libraryRowCache.get(nextOrder[i]);
          if (candidate && candidate.parentElement === container) { before = candidate; break; }
        }
        container.insertBefore(item.row, before);
      }
    }
    if (signatureChanged) renderedLibraryOrder = nextOrder;
    renderFavoriteAction();
    renderMiniPlayer();
    renderLastTrackButton();
  }

  function renderTrash() {
    closeOpenRowMenus();
    const container = $('trashList');
    const items = state.trash.slice();
    const nextOrder = items.map(track => track.uri);
    const uriSet = new Set(nextOrder);
    for (const [uri, row] of trashRowCache) {
      if (!uriSet.has(uri)) { row.remove(); trashRowCache.delete(uri); }
    }
    const rows = items.map(track => {
      let row = trashRowCache.get(track.uri);
      if (!row) { row = makeTrackRow(track, true); trashRowCache.set(track.uri, row); }
      updateTrackRow(row, track, true);
      row.classList.remove('hidden');
      return row;
    });
    const changed = nextOrder.length !== renderedTrashOrder.length || nextOrder.some((uri, i) => uri !== renderedTrashOrder[i]);
    if (changed) {
      const fragment = document.createDocumentFragment();
      rows.forEach(row => fragment.appendChild(row));
      container.replaceChildren(fragment);
      renderedTrashOrder = nextOrder;
    }
    $('trashCount').textContent = state.trash.length;
    $('trashEmpty').classList.toggle('hidden', state.trash.length !== 0);
  }

  function openRowMenu(button) {
    closeOpenRowMenus();
    const row = button.closest('.audio-row');
    if (!row) return;
    const uri = row.dataset.uri;
    const kind = row.dataset.listKind;
    const track = kind === 'trash' ? trashRowCache.has(uri) ? state.trash.find(t => t.uri === uri) : null : state.trackByUri.get(uri);
    if (!track) return;
    activeRowMenu = { uri, kind, row, button };
    sharedRowMenu.replaceChildren();
    const add = (label, action, danger = false) => {
      const item = document.createElement('button');
      item.type = 'button'; item.setAttribute('role', 'menuitem');
      item.textContent = label; item.dataset.menuAction = action;
      if (danger) item.classList.add('danger');
      sharedRowMenu.appendChild(item);
    };
    if (kind === 'trash') {
      add('استعادة إلى المكتبة', 'restore');
      add('حذف نهائياً من الهاتف', 'delete', true);
    } else {
      add('تشغيل المقطع', 'play');
      add(track.favorite ? 'إزالة من المفضلة' : 'إضافة إلى المفضلة', 'favorite');
      add('مشاركة الملف', 'share');
      add('تعديل اسم الملف', 'rename');
      add('نقل إلى سلة التطبيق', 'trash', true);
      add('حذف نهائياً من الهاتف', 'delete', true);
    }
    document.body.appendChild(sharedRowMenu);
    const rect = button.getBoundingClientRect();
    const menuWidth = Math.min(208, Math.max(160, window.innerWidth - 24));
    sharedRowMenu.style.position = 'fixed';
    sharedRowMenu.style.zIndex = '10030';
    sharedRowMenu.style.direction = 'rtl';
    sharedRowMenu.style.width = `${menuWidth}px`;
    sharedRowMenu.style.left = `${Math.max(12, Math.min(window.innerWidth-menuWidth-12, rect.right-menuWidth))}px`;
    sharedRowMenu.style.top = '12px';
    sharedRowMenu.style.maxHeight = `${Math.max(120, window.innerHeight-24)}px`;
    sharedRowMenu.classList.remove('hidden');
    sharedRowMenu.classList.add('is-open');
    const menuHeight = Math.min(sharedRowMenu.scrollHeight, window.innerHeight-24);
    const below = window.innerHeight-rect.bottom-12;
    sharedRowMenu.style.top = `${below >= menuHeight ? rect.bottom+6 : Math.max(12, rect.top-menuHeight-6)}px`;
    row.classList.add('menu-open');
    button.setAttribute('aria-expanded', 'true');
  }

  function handleRowMenuAction(action) {
    const context = activeRowMenu;
    if (!context) return;
    const track = context.kind === 'trash' ? state.trash.find(t => t.uri === context.uri) : state.trackByUri.get(context.uri);
    closeOpenRowMenus();
    if (!track) return;
    switch (action) {
      case 'play': play(track.uri); break;
      case 'restore': bridge('restore', track.uri); break;
      case 'favorite': bridge('toggleFavorite', track.uri); break;
      case 'share': toast('جارٍ فتح خيارات مشاركة الملف…'); bridge('share', track.uri); break;
      case 'rename': openRename(track); break;
      case 'trash': confirmAction('نقل إلى سلة التطبيق', 'سيختفي المقطع من المكتبة ويمكن استعادته لاحقاً. لن يُحذف الملف الأصلي من الهاتف.', () => bridge('moveToTrash', track.uri)); break;
      case 'delete': confirmAction('حذف الملف الأصلي نهائياً', 'سيعرض Android طلب موافقة نظام لحذف الملف من الهاتف نهائياً.', () => bridge('deletePermanently', track.uri)); break;
    }
  }

  document.addEventListener('click', event => {
    const menuAction = event.target.closest('[data-menu-action]');
    if (menuAction) { event.preventDefault(); event.stopPropagation(); handleRowMenuAction(menuAction.dataset.menuAction); return; }
    const rowAction = event.target.closest('[data-row-action]');
    if (!rowAction) return;
    event.preventDefault(); event.stopPropagation();
    if (rowAction.dataset.rowAction === 'toggle-menu') { openRowMenu(rowAction); return; }
    if (rowAction.dataset.rowAction === 'activate') {
      const row = rowAction.closest('.audio-row');
      if (!row) return;
      const uri = row.dataset.uri;
      if (row.dataset.listKind === 'trash') bridge('restore', uri); else play(uri);
    }
  });
  function renderPlayer() {
    const track=currentTrack();
    $('playerTitle').textContent=track?.title || 'اختر مقطعاً من المكتبة';
    $('playerAlbum').textContent=track ? `${fmtSize(track.sizeBytes)} · ${fmtTime(track.durationMs)}` : 'Velora Player · High Fidelity';
    $('currentTime').textContent=fmtTime(state.positionMs);
    $('durationTime').textContent=fmtTime(state.durationMs || track?.durationMs || 0);
    $('jumpCurrent').textContent=fmtTime(state.positionMs);
    const max=Math.max(1,state.durationMs || track?.durationMs || 1);
    const pct=Math.max(0,Math.min(1000,state.positionMs/max*1000));
    if (!$('seekSlider').matches(':active')) $('seekSlider').value=String(pct);
    $('playPauseBtn').querySelector('.transport-disc').textContent=state.playing?'Ⅱ':'▶';
    $('playPauseLabel').textContent=state.playing?'إيقاف مؤقت':'تشغيل';
    $('repeatBtn').classList.toggle('active',state.repeatOne);
    $('muteBtn').querySelector('span').textContent=state.muted?'◖̸':'◖';
    $('muteBtn').querySelector('small').textContent=state.muted?'إلغاء الكتم':'كتم الصوت';
    $('rewindValue').textContent=state.skipSeconds;
    $('forwardValue').textContent=state.skipSeconds;
    $('waveform').classList.toggle('playing',state.playing);
    if (state.renderedArtwork !== state.artwork) { state.renderedArtwork=state.artwork; if (state.artwork) { $('coverImage').src=state.artwork; show('coverImage',true); show('coverFallback',false); } else { $('coverImage').removeAttribute('src'); show('coverImage',false); show('coverFallback',true); } }
    renderFavoriteAction(); renderMiniPlayer(); renderSleep(); renderLastTrackButton();
  }
  function renderFavoriteAction() {
    const isFav=!!currentTrack()?.favorite;
    const btn=$('favoriteCurrentBtn');
    if(btn){btn.classList.toggle('active',isFav);btn.querySelector('span').textContent=isFav?'★':'☆';btn.querySelector('small').textContent=isFav?'إزالة من المفضلة':'إضافة للمفضلة';}
  }
  function renderMiniPlayer() {
    const track=currentTrack();
    show('miniPlayer',!!track && state.screen!=='playerScreen');
    if(!track)return;
    $('miniTitle').textContent=track.title;
    $('miniSubtitle').textContent=state.playing?'يعمل الآن · '+fmtTime(state.positionMs):'متابعة من '+fmtTime(state.positionMs);
    const duration=state.durationMs||track.durationMs||1;
    $('miniMeterFill').style.width=Math.min(100,state.positionMs/duration*100)+'%';
    $('miniPlay').textContent=state.playing?'Ⅱ':'▶';
  }
  function lastListenedTrack() {
    const uri = state.currentUri || state.lastTrackUri;
    return uri ? state.tracks.find(track => track.uri === uri) || null : null;
  }
  function renderLastTrackButton() {
    const button = $('lastTrackBtn');
    if (!button) return;
    const track = lastListenedTrack();
    const visible = !!track && state.screen === 'libraryScreen';
    show('lastTrackBtn', visible);
    if (!track) return;
    $('lastTrackTitle').textContent = track.title || 'آخر مقطع صوتي';
    const position = state.currentUri === track.uri ? state.positionMs : Number(track.lastPositionMs) || 0;
    $('lastTrackSubtitle').textContent = position > 500 ? 'متابعة من ' + fmtTime(position) : 'تشغيل آخر مقطع استمعت إليه';
  }
  function playLastTrack() {
    const track = lastListenedTrack();
    if (!track) { toast('لا يوجد مقطع سابق محفوظ في المكتبة.'); return; }
    play(track.uri);
  }
  function renderSleep() {
    const active=state.sleepEndAt>Date.now();
    show('sleepBanner',active);
    if(active){const left=Math.ceil((state.sleepEndAt-Date.now())/1000);$('sleepText').textContent='مؤقت النوم · '+fmtTime(left*1000);}
  }
  function renderScreen(screen) {
    closeOpenRowMenus();
    if(screen!=='playerScreen' && state.fullscreen){state.fullscreen=false;bridge('setFullScreen',false);$('fullscreenBtn').classList.remove('active');}
    state.screen=screen;
    ['libraryScreen','playerScreen','trashScreen'].forEach(id=>$(id).classList.toggle('active',id===screen));
    document.querySelectorAll('.nav-item[data-screen]').forEach(b=>b.classList.toggle('active',b.dataset.screen===screen));
    $('bottomNav').classList.toggle('hidden',screen==='playerScreen' && window.innerHeight<540);
    renderMiniPlayer();
    renderLastTrackButton();
  }
  function play(uri) {
    state.lastTrackUri = uri;
    const queue=sortedTracks();
    state.lastQueue=queue.map(t=>t.uri);
    bridge('play',uri,JSON.stringify(state.lastQueue));
    renderScreen('playerScreen');
  }
  function openRename(track) {
    state.renameUri=track.uri; $('renameInput').value=track.title||''; show('renameOverlay',true);
    setTimeout(()=>$('renameInput').focus(),120);
  }
  function confirmAction(title,message,action){state.pendingConfirm=action;$('confirmTitle').textContent=title;$('confirmText').textContent=message;show('confirmOverlay',true);}
  function closeConfirm(){show('confirmOverlay',false);state.pendingConfirm=null;}
  function requestSettings(){show('settingsOverlay',true);syncSettings();}
  function syncSettings(){
    $('speedSlider').value=String(state.speed);$('speedValue').textContent=Number(state.speed).toFixed(2)+'×';
    $('skipInput').value=state.skipSeconds;
    document.querySelectorAll('[data-pitch]').forEach(b=>b.classList.toggle('active',Math.abs(Number(b.dataset.pitch)-state.pitch)<0.001));
  }
  function callNativePosition(position){bridge('seekTo',String(Math.max(0,Math.floor(position))));}

  window.onNativeLibrary = (items) => { state.tracks=Array.isArray(items)?items:[]; state.trackByUri = new Map(state.tracks.map(track => [track.uri, track])); renderLibrary(); renderPlayer(); };
  window.onNativeTrash = (items) => { state.trash=Array.isArray(items)?items:[]; renderTrash(); };
  window.onNativePermission = (info) => {
    const granted=!!info?.audioGranted;
    show('permissionPanel',!granted);
    if(!granted) toast('إذن الصوتيات غير مفعل. يمكنك منحه من إعدادات Android.');
  };
  window.onNativePlayerState = (info) => {
    if(!info)return;
    const oldCurrentUri = state.currentUri;
    state.currentUri=info.currentUri||null;
    if (oldCurrentUri !== state.currentUri) {
      libraryRowCache.get(oldCurrentUri)?.classList.remove('current');
      libraryRowCache.get(state.currentUri)?.classList.add('current');
    }
    if (Object.prototype.hasOwnProperty.call(info, 'lastTrackUri')) {
      state.lastTrackUri = info.lastTrackUri || info.currentUri || null;
    } else if (info.currentUri) {
      state.lastTrackUri = info.currentUri;
    }
    state.positionMs=Number(info.positionMs)||0;state.durationMs=Number(info.durationMs)||0;
    state.playing=!!info.playing;state.ready=!!info.ready;state.speed=Number(info.speed)||1;state.pitch=Number(info.pitch)||1;
    state.repeatOne=!!info.repeatOne;state.muted=!!info.muted;state.skipSeconds=Number(info.skipSeconds)||20;
    state.sleepEndAt=Number(info.sleepEndAt)||0;const previousSort=state.sort;state.sort=info.sort||state.sort;if(Object.prototype.hasOwnProperty.call(info,'artwork'))state.artwork=info.artwork||null;
    if(previousSort!==state.sort)renderLibrary();
    if(state.screen==='playerScreen') renderPlayer();
    else { renderMiniPlayer(); renderLastTrackButton(); renderSleep(); }
  };
  window.onNativeMessage = (message) => { toast(message); };
  window.onDuplicateScanState = (running) => {
    const button=$('duplicatesBtn');
    if(!button)return;
    button.disabled=!!running;
    button.textContent=running?'جارٍ فحص المكررات…':'⧉ فحص المكررات';
  };
  window.onDuplicateProgress = (progress) => {
    if(progress && progress.total>0) $('duplicatesBtn').textContent=`فحص ${progress.done}/${progress.total}`;
  };
  window.veloraBack = () => {
    if(document.querySelector('.row-menu.is-open')){closeOpenRowMenus();return true;}
    if(!$('settingsOverlay').classList.contains('hidden')){show('settingsOverlay',false);return true;}
    if(!$('renameOverlay').classList.contains('hidden')){show('renameOverlay',false);return true;}
    if(!$('confirmOverlay').classList.contains('hidden')){closeConfirm();return true;}
    if(state.screen!=='libraryScreen'){
      if(state.fullscreen){state.fullscreen=false;bridge('setFullScreen',false);$('fullscreenBtn').classList.remove('active');}
      renderScreen('libraryScreen');return true;
    }
    return false;
  };

  $('permissionBtn').addEventListener('click',()=>bridge('requestAudioPermission'));
  $('emptyPermissionBtn').addEventListener('click',()=>bridge('requestAudioPermission'));
  $('refreshBtn').addEventListener('click',()=>bridge('refreshLibrary'));
  $('settingsRefresh').addEventListener('click',()=>{show('settingsOverlay',false);bridge('refreshLibrary');});
  $('settingsPermission').addEventListener('click',()=>bridge('openPermissionSettings'));
  $('searchInput').addEventListener('input',e=>{state.search=e.target.value;window.scrollTo(0,0);renderLibrary();});
  $('clearSearch').addEventListener('click',()=>{state.search='';renderLibrary();$('searchInput').focus();});
  $('sortSelect').addEventListener('change',e=>{state.sort=e.target.value;window.scrollTo(0,0);bridge('setSort',state.sort);renderLibrary();});
  document.querySelectorAll('.tab').forEach(b=>b.addEventListener('click',()=>{state.filter=b.dataset.filter;window.scrollTo(0,0);document.querySelectorAll('.tab').forEach(t=>t.classList.toggle('active',t===b));renderLibrary();}));
  $('duplicatesBtn').addEventListener('click',()=>confirmAction('فحص المكررات','سيبحث التطبيق عن الملفات المتطابقة فعلياً، بما في ذلك ملفات MP3 التي تختلف بياناتها التعريفية فقط. ستُنقل النسخ المتطابقة إلى سلة التطبيق، ولن يُحذف أي ملف أصلي نهائياً.',()=>{ $('duplicatesBtn').disabled=true; $('duplicatesBtn').textContent='بدء الفحص…'; bridge('removeDuplicates');}));
  $('settingsDuplicates').addEventListener('click',()=>{show('settingsOverlay',false);$('duplicatesBtn').click();});
  $('trashBtn').addEventListener('click',()=>renderScreen('trashScreen'));
  $('settingsTrash').addEventListener('click',()=>{show('settingsOverlay',false);renderScreen('trashScreen');});
  $('backFromTrash').addEventListener('click',()=>renderScreen('libraryScreen'));
  $('emptyTrashBtn').addEventListener('click',()=>{if(!state.trash.length){toast('السلة فارغة.');return;}confirmAction('إفراغ سلة المهملات','سيطلب Android موافقتك لحذف الملفات الموجودة في السلة نهائياً من الهاتف.',()=>bridge('deleteAllTrash'));});
  $('backToLibrary').addEventListener('click',()=>renderScreen('libraryScreen'));
  document.querySelectorAll('.nav-item[data-screen]').forEach(b=>b.addEventListener('click',()=>renderScreen(b.dataset.screen)));
  $('settingsBtn').addEventListener('click',requestSettings);$('playerSettingsBtn').addEventListener('click',requestSettings);$('playerSettingsBottom').addEventListener('click',requestSettings);$('navSettings').addEventListener('click',requestSettings);$('closeSettings').addEventListener('click',()=>show('settingsOverlay',false));
  $('playPauseBtn').addEventListener('click',()=>bridge('togglePlayPause'));
  $('miniPlay').addEventListener('click',()=>bridge('togglePlayPause'));
  $('miniOpen').addEventListener('click',()=>renderScreen('playerScreen'));
  $('lastTrackBtn').addEventListener('click', playLastTrack);
  $('nextBtn').addEventListener('click',()=>bridge('next'));$('previousBtn').addEventListener('click',()=>bridge('previous'));
  $('rewindBtn').addEventListener('click',()=>bridge('seekBy',String(-state.skipSeconds)));
  $('forwardBtn').addEventListener('click',()=>bridge('seekBy',String(state.skipSeconds)));
  $('repeatBtn').addEventListener('click',()=>bridge('setRepeat',!state.repeatOne));
  $('muteBtn').addEventListener('click',()=>bridge('toggleMute'));
  $('favoriteCurrentBtn').addEventListener('click',()=>{const t=currentTrack();if(t)bridge('toggleFavorite',t.uri);});
  $('seekSlider').addEventListener('change',e=>{const d=state.durationMs||currentTrack()?.durationMs||0;callNativePosition(d*Number(e.target.value)/1000);});
  $('timeJumpToggle').addEventListener('click',()=>show('timeJumpPanel',$('timeJumpPanel').classList.contains('hidden')));
  $('jumpGo').addEventListener('click',()=>{
    const h=Math.max(0,Number($('jumpHours').value)||0),m=Number($('jumpMinutes').value),s=Number($('jumpSeconds').value);
    if(!Number.isFinite(h)||h<0||h>999||m<0||m>59||s<0||s>59){toast('الساعة بين 0 و999، والدقائق والثواني بين 0 و59.');return;}
    const target=(h*3600+m*60+s)*1000;const duration=state.durationMs||currentTrack()?.durationMs||0;
    if(duration>0&&target>duration){toast('الموضع يتجاوز مدة المقطع.');return;}
    callNativePosition(target);show('timeJumpPanel',false);
  });
  $('coverEditBtn').addEventListener('click',()=>bridge('selectArtwork'));
  $('coverRemoveBtn').addEventListener('click',()=>confirmAction('إزالة الغلاف','سيعود المشغل إلى الغلاف الافتراضي.',()=>bridge('clearArtwork')));
  $('fullscreenBtn').addEventListener('click',()=>{state.fullscreen=!state.fullscreen;bridge('setFullScreen',state.fullscreen);$('fullscreenBtn').classList.toggle('active',state.fullscreen);});
  $('speedSlider').addEventListener('input',e=>{$('speedValue').textContent=Number(e.target.value).toFixed(2)+'×';});
  $('speedSlider').addEventListener('change',e=>bridge('setSpeed',String(Number(e.target.value))));
  $('resetSpeed').addEventListener('click',()=>{bridge('setSpeed','1');state.speed=1;syncSettings();});
  document.querySelectorAll('[data-pitch]').forEach(b=>b.addEventListener('click',()=>{bridge('setPitch',b.dataset.pitch);state.pitch=Number(b.dataset.pitch);syncSettings();}));
  $('resetPitch').addEventListener('click',()=>{bridge('setPitch','1');state.pitch=1;syncSettings();});
  $('saveSkip').addEventListener('click',()=>{const value=Math.floor(Number($('skipInput').value));if(!Number.isFinite(value)||value<1||value>86400){toast('أدخل قيمة من 1 إلى 86400 ثانية.');return;}bridge('setSkipSeconds',String(value));state.skipSeconds=value;renderPlayer();toast('تم حفظ مدة التقديم والرجوع.');});
  document.querySelectorAll('[data-skip]').forEach(b=>b.addEventListener('click',()=>{$('skipInput').value=b.dataset.skip;}));
  $('startSleep').addEventListener('click',()=>{const value=Math.floor(Number($('sleepMinutes').value));if(value<1||value>1440){toast('أدخل مدة من دقيقة إلى 1440 دقيقة.');return;}bridge('setSleepTimer',String(value));});
  $('stopSleep').addEventListener('click',()=>bridge('cancelSleepTimer'));$('sleepBtn').addEventListener('click',requestSettings);$('cancelSleepBtn').addEventListener('click',()=>bridge('cancelSleepTimer'));
  $('renameCancel').addEventListener('click',()=>show('renameOverlay',false));
  $('renameSave').addEventListener('click',()=>{const title=$('renameInput').value.trim();if(!title){toast('اكتب اسماً صالحاً.');return;}bridge('rename',state.renameUri,title);show('renameOverlay',false);});
  $('confirmCancel').addEventListener('click',closeConfirm);$('confirmOk').addEventListener('click',()=>{const action=state.pendingConfirm;closeConfirm();if(action)action();});
  function closeOpenRowMenus() {
    if (!activeRowMenu) { sharedRowMenu.classList.add('hidden'); sharedRowMenu.classList.remove('is-open'); return; }
    activeRowMenu.row?.classList.remove('menu-open');
    activeRowMenu.button?.setAttribute('aria-expanded', 'false');
    sharedRowMenu.classList.add('hidden');
    sharedRowMenu.classList.remove('is-open');
    sharedRowMenu.style.removeProperty('left');
    sharedRowMenu.style.removeProperty('top');
    sharedRowMenu.style.removeProperty('width');
    sharedRowMenu.style.removeProperty('max-height');
    activeRowMenu = null;
  }
  document.addEventListener('pointerdown',e=>{
    if(!e.target.closest('.row-menu-wrap') && !e.target.closest('.row-menu')) closeOpenRowMenus();
  });
  document.addEventListener('click',e=>{
    if(!e.target.closest('.row-menu-wrap') && !e.target.closest('.row-menu')) closeOpenRowMenus();
  });
  window.addEventListener('scroll',closeOpenRowMenus,{passive:true});
  document.addEventListener('visibilitychange',()=>{/* Android lifecycle sends a fresh player snapshot when the app resumes. */});
  window.addEventListener('resize',()=>renderMiniPlayer());
  setInterval(renderSleep,1000);
  renderLibrary();renderTrash();renderPlayer();
})();


/*
 * VELORA PLAYER — Royal Black & Gold UI patch
 * Paste this entire block at the VERY END of app/src/main/assets/app.js.
 * Presentation only, plus a draggable library scrollbar. Audio bridge is unchanged.
 */
(() => {
  'use strict';
  if (window.__veloraRoyalUiPatchInstalled) return;
  window.__veloraRoyalUiPatchInstalled = true;

  const $ = (id) => document.getElementById(id);
  const style = document.createElement('style');
  style.id = 'velora-royal-ui-overrides';
  style.textContent = `
    :root {
      --velora-black: #03050a;
      --velora-deep: #090e19;
      --velora-panel: #101827;
      --velora-panel-active: #26334f;
      --velora-gold: #d9b85b;
      --velora-gold-light: #f5e3b2;
      --velora-copper: #bd713f;
      --velora-muted: #aab4c5;
    }

    /* PLAYER SCREEN: clean black background and segmented top navigation */
    body.velora-player-mode {
      background: var(--velora-black) !important;
      color: #f6f0e3 !important;
      padding-bottom: calc(14px + var(--safe-bottom)) !important;
    }
    body.velora-player-mode .topbar,
    body.velora-player-mode #bottomNav {
      display: none !important;
    }
    body.velora-player-mode #playerScreen {
      min-height: 100svh !important;
      padding: 12px 0 calc(22px + var(--safe-bottom)) !important;
      background: var(--velora-black) !important;
    }
    #playerScreen .player-top {
      display: flex !important;
      align-items: center !important;
      gap: 10px !important;
      margin: 4px 0 16px !important;
      direction: rtl !important;
    }
    #playerScreen .player-tabs {
      display: flex;
      align-items: stretch;
      flex: 1 1 auto;
      min-width: 0;
      height: 60px;
      gap: 4px;
      padding: 4px;
      border: 1px solid #182338;
      border-radius: 17px;
      background: #111a2a;
      box-shadow:none!important;
      direction: rtl;
    }
    #playerScreen #backToLibrary,
    #playerScreen .player-caption {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      flex: 1 1 50% !important;
      min-width: 0 !important;
      height: 100% !important;
      margin: 0 !important;
      padding: 0 6px !important;
      border: 0 !important;
      border-radius: 13px !important;
      white-space: nowrap !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
      font-family: inherit !important;
      font-size: clamp(13px, 3.7vw, 17px) !important;
      font-weight: 700 !important;
      letter-spacing: 0 !important;
      line-height: 1.1 !important;
    }
    #playerScreen #backToLibrary {
      background: transparent !important;
      color: #aab4c5 !important;
    }
    #playerScreen .player-caption {
      background: #26334f !important;
      color: var(--velora-gold-light) !important;
      box-shadow:none!important;
    }
    #playerScreen .player-top > .icon-button {
      flex: 0 0 43px !important;
      width: 43px !important;
      height: 43px !important;
      border: 1px solid rgba(217,184,91,.65) !important;
      border-radius: 50% !important;
      background: #111a2a !important;
      color: var(--velora-gold-light) !important;
      box-shadow:none!important;
      font-size: 19px !important;
      line-height: 1 !important;
    }

    /* Album artwork frame: black inset with a fine gold rim */
    #playerScreen .cover-card {
      width: 100% !important;
      height: clamp(205px, 58vw, 252px) !important;
      min-height: 195px !important;
      max-height: 252px !important;
      margin: 0 auto !important;
      padding: 14px 12px !important;
      display: grid !important;
      place-items: center !important;
      overflow: hidden !important;
      border: 1.5px solid var(--velora-gold) !important;
      border-radius: 24px !important;
      background: #020307 !important;
      box-shadow:none!important;
    }
    #playerScreen .cover-image {
      position: absolute !important;
      inset: 14px 12px !important;
      width: calc(100% - 24px) !important;
      height: calc(100% - 28px) !important;
      border-radius: 3px !important;
      object-fit: cover !important;
      background: #080a10 !important;
    }
    #playerScreen .cover-glow {
      width: 68% !important;
      height: 68% !important;
      background: rgba(191,132,53,.12) !important;
      filter:none!important;
    }
    #playerScreen .cover-note {
      display: grid !important;
      place-items: center !important;
      width: 88px !important;
      height: 88px !important;
      margin: 0 auto !important;
      border: 1px solid rgba(245,227,178,.82) !important;
      border-radius: 22px !important;
      background: linear-gradient(180deg,#17243a 0%,#5a3428 56%,#bd713f 100%) !important;
      color: #fff2d1 !important;
      font-size: 49px !important;
      line-height: 1 !important;
      overflow: hidden !important;
      box-shadow:none!important;
    }
    #playerScreen .cover-brand {
      margin-top: 11px !important;
      color: var(--velora-gold-light) !important;
      font-size: 10px !important;
      letter-spacing: 3px !important;
    }
    #playerScreen .cover-actions { top: 10px !important; left: 10px !important; gap: 6px !important; }
    #playerScreen .cover-edit,
    #playerScreen .cover-remove {
      width: 32px !important;
      height: 32px !important;
      padding: 0 !important;
      display: grid !important;
      place-items: center !important;
      border-radius: 10px !important;
      font-size: 15px !important;
      line-height: 1 !important;
      overflow: hidden !important;
    }

    /* Track title and compact seven-segment waveform */
    #playerScreen .track-meta { margin: 13px 0 5px !important; text-align: center !important; }
    #playerScreen .track-meta .eyebrow { color: var(--velora-gold) !important; }
    #playerScreen .track-meta h2 {
      margin: 5px 0 !important;
      color: #f8e8c4 !important;
      font-size: clamp(16px, 4.6vw, 20px) !important;
      line-height: 1.35 !important;
      white-space: normal !important;
      display: -webkit-box !important;
      -webkit-box-orient: vertical !important;
      -webkit-line-clamp: 2 !important;
      overflow: hidden !important;
    }
    #playerScreen .track-subtitle { color: var(--velora-muted) !important; font-size: 10px !important; }
    #playerScreen .waveform {
      height: 24px !important;
      margin: 9px 0 14px !important;
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      gap: clamp(12px, 3.4vw, 20px) !important;
    }
    #playerScreen .waveform i {
      display: block !important;
      width: 20px !important;
      height: 9px !important;
      min-height: 9px !important;
      border-radius: 30px !important;
      background: linear-gradient(90deg,#526174,#c7cbd0) !important;
      opacity: .95 !important;
      transform: none !important;
      animation: none !important;
    }
    #playerScreen .waveform i:nth-child(3n) { background: linear-gradient(90deg,#b7a77f,#e6d6b0) !important; }
    #playerScreen .waveform i:nth-child(4n) { background: linear-gradient(90deg,#8a6b2d,#d7b44f) !important; }
    #playerScreen .waveform i:nth-child(n/**/+8) { display: none !important; }
    #playerScreen .waveform.playing i { filter: brightness(1.13); }

    /* Time row, repeat and precise-jump buttons */
    #playerScreen .seek-area { margin-top: 0 !important; }
    #playerScreen .time-row {
      display: flex !important;
      align-items: center !important;
      justify-content: space-between !important;
      gap: 7px !important;
      direction: rtl !important;
    }
    #playerScreen .time-jump-toggle,
    #playerScreen .repeat-button {
      flex: 0 0 48px !important;
      width: 48px !important;
      min-width: 48px !important;
      height: 48px !important;
      padding: 0 !important;
      display: inline-flex !important;
      align-items: center !important;
      justify-content: center !important;
      border: 1px solid rgba(217,184,91,.78) !important;
      border-radius: 14px !important;
      background: #111a2a !important;
      color: var(--velora-gold-light) !important;
      font-size: 19px !important;
      line-height: 1 !important;
      overflow: hidden !important;
      box-shadow:none!important;
    }
    #playerScreen .time-jump-toggle span { display: none !important; }
    #playerScreen .time-readout {
      flex: 1 1 auto !important;
      min-width: 0 !important;
      display: flex !important;
      justify-content: center !important;
      align-items: center !important;
      gap: 5px !important;
      direction: ltr !important;
      white-space: nowrap !important;
      color: #e7d9bd !important;
      font-size: clamp(15px, 4.4vw, 20px) !important;
      font-variant-numeric: tabular-nums !important;
    }
    #playerScreen .time-readout b { color: var(--velora-gold-light) !important; font-size: inherit !important; }
    #playerScreen .repeat-button small { right: 5px !important; bottom: 4px !important; font-size: 8px !important; }
    /* The repeat state is unmistakable: pale gold fill and a soft halo. */
    #playerScreen .repeat-button.active {
      background: linear-gradient(145deg,#fff0bd 0%,#e7c96f 58%,#c99b3e 100%) !important;
      color: #151a25 !important;
      border: 1.5px solid #fff0bd !important;
      box-shadow:none!important;
    }
    #playerScreen .repeat-button.active small { color: #151a25 !important; }
    #playerScreen .time-jump-panel {
      border-color: rgba(217,184,91,.58) !important;
      border-radius: 15px !important;
      background: #101827 !important;
    }

    /* Seek bar: fine gold rail and visible slim thumb */
    #playerScreen .seek-slider {
      display: block !important;
      width: 100% !important;
      height: 30px !important;
      margin: 7px 0 2px !important;
      padding: 0 !important;
      direction: ltr !important;
      appearance: none !important;
      -webkit-appearance: none !important;
      background: transparent !important;
      accent-color: var(--velora-gold-light) !important;
    }
    #playerScreen .seek-slider::-webkit-slider-runnable-track {
      height: 6px !important;
      border-radius: 99px !important;
      background: linear-gradient(90deg,#43516a 0%,#d5d7d7 32%,#d9b85b 100%) !important;
    }
    #playerScreen .seek-slider::-webkit-slider-thumb {
      width: 8px !important;
      height: 34px !important;
      margin-top: -14px !important;
      border: 1px solid #fff0c8 !important;
      border-radius: 5px !important;
      background: #f5e3b2 !important;
      appearance: none !important;
      -webkit-appearance: none !important;
      box-shadow:none!important;
    }
    #playerScreen .seek-slider::-moz-range-track {
      height: 6px !important;
      border-radius: 99px !important;
      background: linear-gradient(90deg,#43516a 0%,#d5d7d7 32%,#d9b85b 100%) !important;
    }
    #playerScreen .seek-slider::-moz-range-thumb {
      width: 8px !important;
      height: 34px !important;
      border: 1px solid #fff0c8 !important;
      border-radius: 5px !important;
      background: #f5e3b2 !important;
    }
    #playerScreen .seek-label { margin-top: 0 !important; color: #aeb8c9 !important; font-size: 9px !important; }

    /* Five aligned round transport buttons with contained glyphs */
    #playerScreen .transport-controls {
      display: flex !important;
      align-items: flex-start !important;
      justify-content: space-between !important;
      width: 100% !important;
      gap: 2px !important;
      margin: 13px 0 15px !important;
      direction: ltr !important;
    }
    #playerScreen .transport {
      flex: 1 1 20% !important;
      width: 20% !important;
      min-width: 0 !important;
      max-width: none !important;
      gap: 5px !important;
      overflow: visible !important;
    }
    #playerScreen .transport-disc {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      position: relative !important;
      width: clamp(46px,13vw,55px) !important;
      height: clamp(46px,13vw,55px) !important;
      max-width: 100% !important;
      margin: 0 auto !important;
      padding: 0 !important;
      border: 1.3px solid rgba(245,227,178,.8) !important;
      border-radius: 50% !important;
      background: linear-gradient(180deg,#1a2334 0%,#70412e 48%,#dba64b 100%) !important;
      color: #fff3d8 !important;
      font-size: clamp(17px,4.8vw,22px) !important;
      font-weight: 700 !important;
      line-height: 1 !important;
      white-space: nowrap !important;
      overflow: hidden !important;
      box-shadow:none!important;
      text-shadow:none!important;
    }
    #playerScreen .play-main .transport-disc {
      width: clamp(60px,17vw,70px) !important;
      height: clamp(60px,17vw,70px) !important;
      border: 2px solid #f5e3b2 !important;
      background: linear-gradient(180deg,#293149 0%,#8b4e2c 47%,#e7b64d 100%) !important;
      color: #fff8e9 !important;
      font-size: clamp(24px,6vw,30px) !important;
      box-shadow:none!important;
    }
    #playerScreen .transport-disc small {
      position: absolute !important;
      right: 5px !important;
      bottom: 5px !important;
      z-index: 2 !important;
      padding: 0 !important;
      font-size: 7px !important;
      line-height: 1 !important;
      color: #fff7e7 !important;
      text-shadow:none!important;
    }
    #playerScreen .transport em {
      display: block !important;
      width: 100% !important;
      min-height: 2.2em !important;
      font-size: clamp(8px,2.4vw,10px) !important;
      line-height: 1.25 !important;
      text-align: center !important;
      white-space: normal !important;
      overflow-wrap: anywhere !important;
      color: #e7d7b8 !important;
    }

    /* Bottom action panel: compact navy icon tiles, like the reference image */
    #playerScreen .player-footer {
      display: flex !important;
      align-items: center !important;
      justify-content: space-around !important;
      gap: 2px !important;
      margin: 3px 0 0 !important;
      padding: 9px 4px 7px !important;
      border: 1px solid #182236 !important;
      border-radius: 18px !important;
      background: #090e18 !important;
      box-shadow:none!important;
    }
    #playerScreen .footer-action {
      display: flex !important;
      flex: 1 1 25% !important;
      min-width: 0 !important;
      align-items: center !important;
      gap: 4px !important;
      padding: 0 2px !important;
      color: #c6cbd4 !important;
    }
    #playerScreen .footer-action span {
      display: flex !important;
      align-items: center !important;
      justify-content: center !important;
      width: 39px !important;
      height: 39px !important;
      flex: 0 0 39px !important;
      padding: 0 !important;
      border: 1px solid #172238 !important;
      border-radius: 12px !important;
      background: #141e30 !important;
      color: #f1dfb7 !important;
      font-size: 19px !important;
      line-height: 1 !important;
      overflow: hidden !important;
      box-shadow:none!important;
    }
    #playerScreen .footer-action small {
      max-width: 100% !important;
      color: #aeb8c9 !important;
      font-size: 9px !important;
      line-height: 1.2 !important;
      white-space: nowrap !important;
      overflow: hidden !important;
      text-overflow: ellipsis !important;
    }
    #playerScreen .footer-action.active span {
      border-color: var(--velora-gold) !important;
      background: linear-gradient(145deg,#fff0bd,#d9b85b) !important;
      color: #151a25 !important;
      box-shadow:none!important;
    }

    /* LIBRARY: remove the duplicated floating mini-player. Keep one small resume button. */
    body.velora-library-mode .mini-player { display: none !important; }
    #libraryScreen.active .audio-list {
      gap: 8px !important;
      padding-bottom: calc(88px + var(--safe-bottom)) !important;
    }
    #libraryScreen.active .audio-row {
      min-height: 66px !important;
      padding: 9px 10px !important;
      gap: 9px !important;
      border-radius: 17px !important;
    }
    #libraryScreen.active .track-icon {
      width: 43px !important;
      height: 43px !important;
      flex: 0 0 43px !important;
      display: grid !important;
      place-items: center !important;
      overflow: hidden !important;
      border-radius: 13px !important;
      font-size: 21px !important;
      line-height: 1 !important;
    }
    #libraryScreen.active .row-menu-button {
      width: 34px !important;
      height: 38px !important;
      display: grid !important;
      place-items: center !important;
      overflow: hidden !important;
      line-height: 1 !important;
    }
    #libraryScreen.active .track-title {
      font-size: 13px !important;
      line-height: 1.35 !important;
    }
    #libraryScreen.active .track-meta-line { margin-top: 4px !important; gap: 7px !important; }

    /* A single small circular shortcut for the last listened track */
    #libraryScreen.active #lastTrackBtn.last-track-button:not(.hidden) {
      display: flex !important;
      position: fixed !important;
      z-index: 23 !important;
      left: 12px !important;
      right: auto !important;
      bottom: calc(76px + var(--safe-bottom)) !important;
      align-items: center !important;
      justify-content: center !important;
      width: 49px !important;
      min-width: 49px !important;
      max-width: 49px !important;
      height: 49px !important;
      min-height: 49px !important;
      max-height: 49px !important;
      margin: 0 !important;
      padding: 3px !important;
      border: 1.3px solid #e1c16b !important;
      border-radius: 50% !important;
      background: linear-gradient(180deg,#17243a 0%,#79452e 54%,#d8a449 100%) !important;
      box-shadow:none!important;
      overflow: hidden !important;
    }
    #libraryScreen.active #lastTrackBtn .last-track-copy,
    #libraryScreen.active #lastTrackBtn .last-track-play { display: none !important; }
    #libraryScreen.active #lastTrackBtn .last-track-medal {
      display: grid !important;
      place-items: center !important;
      width: 40px !important;
      height: 40px !important;
      min-width: 40px !important;
      margin: 0 !important;
      padding: 0 !important;
      border: 0 !important;
      border-radius: 50% !important;
      background: transparent !important;
      color: #fff4dc !important;
      font-size: 22px !important;
      line-height: 1 !important;
      overflow: hidden !important;
    }

    /* Thick, touch-draggable side scrollbar for the long music library */
    .library-fast-scrollbar {
      position: fixed;
      z-index: 32;
      top: calc(104px + env(safe-area-inset-top, 0px));
      right: 2px;
      bottom: calc(74px + var(--safe-bottom));
      width: 23px;
      display: none;
      touch-action: none;
      user-select: none;
      -webkit-user-select: none;
      cursor: grab;
      opacity: .94;
    }
    .library-fast-scrollbar.is-visible { display: block; }
    .library-fast-scrollbar:active { cursor: grabbing; }
    .library-fast-scrollbar .rail-line {
      position: absolute;
      top: 3px;
      bottom: 3px;
      left: 9px;
      width: 5px;
      border-radius: 99px;
      background: rgba(157,171,194,.25);
      box-shadow:none!important;
    }
    .library-fast-scrollbar .rail-thumb {
      position: absolute;
      top: 0;
      left: 4px;
      width: 15px;
      height: 70px;
      border: 1px solid #fff0bf;
      border-radius: 99px;
      background: linear-gradient(180deg,#f8e7bd 0%,#d9b85b 48%,#a95f36 100%);
      box-shadow:none!important;
      will-change: top;
    }
    body.velora-scroll-dragging { cursor: grabbing !important; user-select: none !important; }

    @media (max-width: 360px) {
      #playerScreen .cover-card { height: 195px !important; min-height: 190px !important; }
      #playerScreen .transport-disc { width: 42px !important; height: 42px !important; font-size: 16px !important; }
      #playerScreen .play-main .transport-disc { width: 56px !important; height: 56px !important; }
      #playerScreen .footer-action span { width: 35px !important; height: 35px !important; flex-basis: 35px !important; }
    }
  `;
  document.head.appendChild(style);

  // Low-cost rendering profile: keep the royal palette, remove GPU-heavy decoration.
  const performanceStyle = document.createElement('style');
  performanceStyle.id = 'velora-low-cost-rendering';
  performanceStyle.textContent = `
    *, *::before, *::after {
      box-shadow: none !important;
      text-shadow: none !important;
      -webkit-backdrop-filter: none !important;
      backdrop-filter: none !important;
    }
    html, body {
      background-color: #090c1c !important;
      background-image: none !important;
      background-attachment: scroll !important;
    }
    .cover-glow { display: none !important; filter: none !important; }
    .waveform.playing i { animation: none !important; }
    .audio-list { contain: layout style; }
    .audio-row {
      content-visibility: auto;
      contain-intrinsic-size: auto 68px;
      contain: layout style;
      min-height: 66px;
    }
    #previousBtn .transport-disc, #nextBtn .transport-disc,
    #rewindBtn .transport-disc, #forwardBtn .transport-disc {
      background: linear-gradient(180deg, #d9e1ed 0%, #263650 51%, #b88a34 100%) !important;
      color: #fff7e7 !important;
      border: 1px solid #d4b76d !important;
    }
    .row-menu { box-shadow: none !important; }
  `;
  document.head.appendChild(performanceStyle);

  const library = $('libraryScreen');
  const player = $('playerScreen');
  const playerTop = player?.querySelector('.player-top');
  const backButton = $('backToLibrary');
  const playerCaption = playerTop?.querySelector('.player-caption');
  const countElement = $('allCount');

  // Turn the existing back button and caption into the two-tab header.
  if (playerTop && backButton && playerCaption && !playerTop.querySelector('.player-tabs')) {
    const tabs = document.createElement('div');
    tabs.className = 'player-tabs';
    playerTop.insertBefore(tabs, backButton);
    // RTL: the first child is displayed at the right, so the active player tab is first.
    tabs.append(playerCaption, backButton);
  }

  function updatePlayerLibraryCount() {
    if (!backButton) return;
    const count = countElement?.textContent?.trim() || '0';
    backButton.textContent = `المكتبة (${count})`;
    backButton.setAttribute('aria-label', `العودة إلى المكتبة، ${count} ملف`);
    backButton.title = 'العودة إلى مكتبة الموسيقى';
    if (playerCaption) playerCaption.textContent = 'المشغل';
  }
  updatePlayerLibraryCount();
  if (countElement && 'MutationObserver' in window) {
    new MutationObserver(updatePlayerLibraryCount).observe(countElement, {
      childList: true, characterData: true, subtree: true
    });
  }

  // Track which screen is active so the app header/nav can adapt without changing audio logic.
  function syncScreenClasses() {
    const isPlayer = !!player?.classList.contains('active');
    const isLibrary = !!library?.classList.contains('active');
    document.body.classList.toggle('velora-player-mode', isPlayer);
    document.body.classList.toggle('velora-library-mode', isLibrary);
    requestAnimationFrame(updateScrollbar);
  }
  if ('MutationObserver' in window) {
    const screenObserver = new MutationObserver(syncScreenClasses);
    if (library) screenObserver.observe(library, { attributes: true, attributeFilter: ['class'] });
    if (player) screenObserver.observe(player, { attributes: true, attributeFilter: ['class'] });
  }
  syncScreenClasses();

  // Add the thumb once. It scrolls the document itself, matching the library's existing page scroll.
  let scrollbar = null;
  let thumb = null;
  let dragging = false;
  let lastPointerId = null;
  function getScrollMetrics() {
    const doc = document.documentElement;
    const totalHeight = Math.max(doc.scrollHeight, document.body?.scrollHeight || 0);
    const maxScroll = Math.max(0, totalHeight - window.innerHeight);
    const style = scrollbar ? window.getComputedStyle(scrollbar) : null;
    const topInset = Number.parseFloat(style?.top || '0') || 0;
    const bottomInset = Number.parseFloat(style?.bottom || '0') || 0;
    // The rail starts hidden. Calculate its future height from its fixed top/bottom offsets.
    const railHeight = scrollbar?.clientHeight || Math.max(1, window.innerHeight - topInset - bottomInset);
    const thumbHeight = Math.min(railHeight, Math.max(66, railHeight * window.innerHeight / Math.max(totalHeight, 1)));
    return { maxScroll, railHeight, thumbHeight, travel: Math.max(0, railHeight - thumbHeight) };
  }
  function updateScrollbar() {
    if (!scrollbar || !thumb || !library) return;
    const { maxScroll, railHeight, thumbHeight, travel } = getScrollMetrics();
    const visible = library.classList.contains('active') && maxScroll > 35 && railHeight > 80;
    scrollbar.classList.toggle('is-visible', visible);
    if (!visible) return;
    thumb.style.height = `${thumbHeight}px`;
    const scrollTop = Math.max(0, window.scrollY || document.documentElement.scrollTop || 0);
    const fraction = maxScroll > 0 ? Math.min(1, scrollTop / maxScroll) : 0;
    thumb.style.top = `${travel * fraction}px`;
    scrollbar.setAttribute('aria-valuemax', String(Math.round(maxScroll)));
    scrollbar.setAttribute('aria-valuenow', String(Math.round(scrollTop)));
  }
  function scrollFromPointer(clientY) {
    if (!scrollbar || !thumb) return;
    const rect = scrollbar.getBoundingClientRect();
    const { maxScroll, thumbHeight, travel } = getScrollMetrics();
    if (maxScroll <= 0 || travel <= 0) return;
    const thumbTop = Math.max(0, Math.min(travel, clientY - rect.top - thumbHeight / 2));
    const fraction = thumbTop / travel;
    window.scrollTo(0, fraction * maxScroll);
    thumb.style.top = `${thumbTop}px`;
  }
  if (library && !$('libraryFastScrollbar')) {
    scrollbar = document.createElement('div');
    scrollbar.id = 'libraryFastScrollbar';
    scrollbar.className = 'library-fast-scrollbar';
    scrollbar.setAttribute('role', 'scrollbar');
    scrollbar.setAttribute('aria-label', 'التمرير السريع في قائمة الموسيقى');
    scrollbar.setAttribute('aria-orientation', 'vertical');
    scrollbar.setAttribute('aria-valuemin', '0');
    scrollbar.setAttribute('aria-valuemax', '0');
    scrollbar.setAttribute('aria-valuenow', '0');
    scrollbar.tabIndex = 0;
    const railLine = document.createElement('div');
    railLine.className = 'rail-line';
    thumb = document.createElement('div');
    thumb.className = 'rail-thumb';
    scrollbar.append(railLine, thumb);
    library.appendChild(scrollbar);

    scrollbar.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      event.preventDefault();
      dragging = true;
      lastPointerId = event.pointerId;
      scrollbar.setPointerCapture?.(event.pointerId);
      document.body.classList.add('velora-scroll-dragging');
      scrollFromPointer(event.clientY);
    });
    scrollbar.addEventListener('pointermove', (event) => {
      if (!dragging || event.pointerId !== lastPointerId) return;
      event.preventDefault();
      scrollFromPointer(event.clientY);
    });
    const stopDragging = (event) => {
      if (lastPointerId !== null && event?.pointerId !== undefined && event.pointerId !== lastPointerId) return;
      dragging = false;
      lastPointerId = null;
      document.body.classList.remove('velora-scroll-dragging');
    };
    scrollbar.addEventListener('pointerup', stopDragging);
    scrollbar.addEventListener('pointercancel', stopDragging);
    scrollbar.addEventListener('lostpointercapture', stopDragging);
    scrollbar.addEventListener('keydown', (event) => {
      const step = Math.max(120, Math.round(window.innerHeight * 0.55));
      if (event.key === 'ArrowDown' || event.key === 'PageDown') { event.preventDefault(); window.scrollBy(0, step); }
      else if (event.key === 'ArrowUp' || event.key === 'PageUp') { event.preventDefault(); window.scrollBy(0, -step); }
      else if (event.key === 'Home') { event.preventDefault(); window.scrollTo(0, 0); }
      else if (event.key === 'End') { event.preventDefault(); window.scrollTo(0, document.documentElement.scrollHeight); }
    });

    window.addEventListener('scroll', () => requestAnimationFrame(updateScrollbar), { passive: true });
    window.addEventListener('resize', updateScrollbar, { passive: true });
    if ('ResizeObserver' in window) {
      const resizeObserver = new ResizeObserver(() => requestAnimationFrame(updateScrollbar));
      resizeObserver.observe(library);
      const list = $('audioList');
      if (list) resizeObserver.observe(list);
    }
    const list = $('audioList');
    if (list && 'MutationObserver' in window) {
      new MutationObserver(() => requestAnimationFrame(updateScrollbar)).observe(list, { childList: true });
    }
    requestAnimationFrame(updateScrollbar);
  }

  // Horizontal cover gestures use the same native queue as the previous/next buttons.
  // Swipe left = next track; swipe right = previous track. Vertical page scrolling is preserved.
  const coverCard = $('coverCard');
  if (coverCard && !coverCard.dataset.veloraSwipeReady) {
    coverCard.dataset.veloraSwipeReady = '1';
    coverCard.style.touchAction = 'pan-y';
    let coverStart = null;
    coverCard.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.target.closest('button')) return;
      coverStart = { x: event.clientX, y: event.clientY, id: event.pointerId };
    }, { passive: true });
    coverCard.addEventListener('pointerup', event => {
      if (!coverStart || coverStart.id !== event.pointerId) return;
      const dx = event.clientX - coverStart.x;
      const dy = event.clientY - coverStart.y;
      coverStart = null;
      if (Math.abs(dx) < 58 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
      try {
        if (!window.Velora) return;
        if (dx < 0 && typeof window.Velora.next === 'function') window.Velora.next();
        else if (dx > 0 && typeof window.Velora.previous === 'function') window.Velora.previous();
      } catch (_) { /* Native bridge reports playback errors through the normal UI. */ }
    }, { passive: true });
    coverCard.addEventListener('pointercancel', () => { coverStart = null; }, { passive: true });
  }
})();


/* VELORA_TERMUX_UI_ACCESSIBILITY_PATCH_20261220 */
(() => {
  'use strict';

  if (document.getElementById('velora-termux-ui-accessibility-patch')) return;

  const style = document.createElement('style');
  style.id = 'velora-termux-ui-accessibility-patch';

  style.textContent = `
    :root {
      --velora-black: #05080e;
      --velora-navy: #17243a;
      --velora-navy-2: #263650;
      --velora-silver: #d9e0e9;
      --velora-gold: #c6a85b;
      --velora-gold-soft: #e8d8aa;
    }
    html, body { min-height:100%; background:#05080e !important; }
    body.velora-player-mode {
      background:#05080e !important; color:#eee9dc !important;
      overflow-x:hidden !important; overflow-y:auto !important;
      height:auto !important; min-height:100svh !important;
      padding-bottom:calc(26px + env(safe-area-inset-bottom,0px)) !important;
    }
    body.velora-player-mode .topbar, body.velora-player-mode #bottomNav { display:none !important; }
    body.velora-player-mode .app-shell { min-height:100svh !important; height:auto !important; }
    body.velora-player-mode #playerScreen {
      display:block !important; width:100% !important; height:auto !important;
      min-height:100svh !important; padding:12px 0 calc(26px + env(safe-area-inset-bottom,0px)) !important;
      margin:0 !important; background:#05080e !important; overflow:visible !important;
    }
    #playerScreen .player-top { display:flex !important; align-items:center !important; gap:8px !important; min-height:54px !important; margin:2px 0 14px !important; }
    #playerScreen .player-tabs { min-width:0 !important; height:52px !important; flex:1 1 auto !important; background:#111b2b !important; border:1px solid #263650 !important; border-radius:17px !important; box-shadow:none !important; }
    #playerScreen .player-caption { background:#263650 !important; color:#f0e3bd !important; box-shadow:none !important; }
    #playerScreen .player-top > .icon-button, #playerScreen #playerSettingsBtn {
      display:grid !important; place-items:center !important; flex:0 0 46px !important;
      width:46px !important; height:46px !important; padding:0 !important;
      border-radius:50% !important; line-height:1 !important; color:#eee2c2 !important;
      background:#142137 !important; border:1px solid #b59a58 !important; box-shadow:none !important; overflow:hidden !important;
    }
    #playerScreen .cover-card {
      position:relative !important; display:grid !important; place-items:center !important;
      width:100% !important; height:clamp(235px,63vw,292px) !important; min-height:225px !important; max-height:310px !important;
      margin:0 auto !important; padding:12px !important; overflow:hidden !important;
      border:1.5px solid #c6a85b !important; border-radius:24px !important; background:#05080e !important; box-shadow:none !important;
    }
    #playerScreen .cover-glow { display:none !important; filter:none !important; }
    #playerScreen .cover-image { position:absolute !important; inset:10px !important; width:calc(100% - 20px) !important; height:calc(100% - 20px) !important; object-fit:contain !important; border-radius:12px !important; background:#05080e !important; }
    #playerScreen .cover-fallback { position:relative !important; z-index:1 !important; width:100% !important; height:100% !important; display:flex !important; flex-direction:column !important; justify-content:center !important; align-items:center !important; gap:12px !important; text-align:center !important; }
    #playerScreen .cover-note {
      display:grid !important; place-items:center !important; width:clamp(112px,34vw,148px) !important; height:clamp(112px,34vw,148px) !important;
      margin:0 auto !important; border-radius:28px !important;
      background:linear-gradient(180deg,#e1e6ed 0%,#263650 56%,#927a42 100%) !important;
      border:1px solid #e6d5a7 !important; color:#fff8e8 !important; font-size:clamp(55px,17vw,76px) !important;
      line-height:1 !important; box-shadow:none !important; text-shadow:none !important; overflow:hidden !important;
    }
    #playerScreen .cover-brand { margin-top:5px !important; color:#d8c58f !important; letter-spacing:2px !important; }
    #playerScreen .cover-actions { top:9px !important; left:9px !important; right:auto !important; z-index:3 !important; }
    #playerScreen .cover-edit, #playerScreen .cover-remove { display:grid !important; place-items:center !important; width:38px !important; height:38px !important; padding:0 !important; line-height:1 !important; box-shadow:none !important; }
    #playerScreen .track-meta { margin:15px 2px 5px !important; text-align:center !important; }
    #playerScreen .track-meta h2 { display:-webkit-box !important; -webkit-box-orient:vertical !important; -webkit-line-clamp:2 !important; overflow:hidden !important; white-space:normal !important; text-overflow:ellipsis !important; font-size:clamp(19px,5.4vw,25px) !important; line-height:1.42 !important; max-height:2.84em !important; color:#eee7d7 !important; margin:7px 0 !important; }
    #playerScreen .track-subtitle { color:#aebbd0 !important; font-size:12px !important; }
    #playerScreen .waveform { margin:10px 0 15px !important; }
    #playerScreen .waveform i { animation:none !important; filter:none !important; }
    #playerScreen .seek-area { margin:0 !important; }
    #playerScreen .time-row { display:flex !important; align-items:center !important; justify-content:space-between !important; gap:6px !important; }
    #playerScreen .time-readout { min-width:0 !important; flex:1 1 auto !important; justify-content:center !important; direction:ltr !important; white-space:nowrap !important; font-size:clamp(16px,4.9vw,23px) !important; font-variant-numeric:tabular-nums !important; }
    #playerScreen .repeat-button, #playerScreen .time-jump-toggle { flex:0 0 47px !important; width:47px !important; min-width:47px !important; height:47px !important; display:grid !important; place-items:center !important; padding:0 !important; position:relative !important; overflow:visible !important; background:#142137 !important; color:#ead9ad !important; border:1px solid #b59a58 !important; box-shadow:none !important; }
    #playerScreen .repeat-button small { position:absolute !important; right:3px !important; bottom:3px !important; min-width:13px !important; text-align:center !important; font-size:9px !important; line-height:1 !important; color:inherit !important; }
    #playerScreen .repeat-button.active { color:#142137 !important; background:linear-gradient(180deg,#f0e3bd 0%,#d7bb75 62%,#a98a43 100%) !important; border:1px solid #f2e4bd !important; box-shadow:none !important; }
    #playerScreen .seek-slider { margin:8px 0 0 !important; accent-color:#d9c17f !important; }
    #playerScreen .transport-controls { display:grid !important; grid-template-columns:repeat(5,minmax(0,1fr)) !important; align-items:start !important; width:100% !important; gap:2px !important; direction:ltr !important; margin:15px 0 18px !important; }
    #playerScreen .transport { display:flex !important; flex-direction:column !important; align-items:center !important; justify-content:flex-start !important; min-width:0 !important; width:100% !important; max-width:none !important; gap:5px !important; overflow:visible !important; padding:0 !important; background:transparent !important; border:0 !important; }
    #playerScreen .transport-disc { position:relative !important; display:grid !important; place-items:center !important; flex:none !important; width:clamp(48px,13.5vw,58px) !important; height:clamp(48px,13.5vw,58px) !important; margin:0 auto !important; padding:0 !important; overflow:hidden !important; border-radius:50% !important; border:1px solid #e0d3b2 !important; background:linear-gradient(180deg,#dfe5ec 0%,#263a56 54%,#9c8245 100%) !important; color:#fff9ec !important; font-size:clamp(18px,5vw,23px) !important; font-weight:700 !important; line-height:1 !important; text-shadow:none !important; box-shadow:none !important; white-space:nowrap !important; }
    #playerScreen .play-main .transport-disc { width:clamp(63px,17vw,74px) !important; height:clamp(63px,17vw,74px) !important; border:2px solid #e9d7a5 !important; background:linear-gradient(180deg,#e1e6ed 0%,#263650 54%,#a7894b 100%) !important; color:#fff9ec !important; box-shadow:none !important; }
    #playerScreen #previousBtn .transport-disc, #playerScreen #nextBtn .transport-disc { font-size:0 !important; }
    #playerScreen #previousBtn .transport-disc::before { content:""; position:absolute; left:20px; top:50%; transform:translateY(-50%); width:0; height:0; border-top:11px solid transparent; border-bottom:11px solid transparent; border-right:14px solid #f5f6f7; }
    #playerScreen #previousBtn .transport-disc::after { content:""; position:absolute; left:13px; top:17px; bottom:17px; width:3px; border-radius:2px; background:#f5f6f7; }
    #playerScreen #nextBtn .transport-disc::before { content:""; position:absolute; right:20px; top:50%; transform:translateY(-50%); width:0; height:0; border-top:11px solid transparent; border-bottom:11px solid transparent; border-left:14px solid #f5f6f7; }
    #playerScreen #nextBtn .transport-disc::after { content:""; position:absolute; right:13px; top:17px; bottom:17px; width:3px; border-radius:2px; background:#f5f6f7; }
    #playerScreen #rewindBtn .transport-disc small, #playerScreen #forwardBtn .transport-disc small { position:absolute !important; right:4px !important; bottom:4px !important; display:grid !important; place-items:center !important; min-width:15px !important; height:14px !important; padding:0 3px !important; border-radius:8px !important; background:#101a2a !important; border:1px solid rgba(235,220,181,.55) !important; color:#fff8e8 !important; font-size:8px !important; line-height:1 !important; text-shadow:none !important; }
    #playerScreen .transport em { display:block !important; width:100% !important; min-height:2em !important; text-align:center !important; white-space:normal !important; overflow-wrap:normal !important; font-size:clamp(9px,2.7vw,12px) !important; line-height:1.25 !important; color:#e0d7c4 !important; font-style:normal !important; }
    #playerScreen .player-footer { display:grid !important; grid-template-columns:repeat(5,minmax(0,1fr)) !important; align-items:center !important; justify-items:stretch !important; gap:4px !important; width:100% !important; min-height:88px !important; height:auto !important; margin:12px 0 18px !important; padding:10px 5px calc(12px + env(safe-area-inset-bottom,0px)) !important; border:1px solid #1b2940 !important; border-radius:18px !important; background:#0b111d !important; box-shadow:none !important; }
    #playerScreen .footer-action { display:flex !important; flex-direction:column !important; align-items:center !important; justify-content:center !important; gap:5px !important; min-width:0 !important; min-height:65px !important; width:100% !important; padding:2px !important; background:transparent !important; border:0 !important; color:#e3d7b9 !important; }
    #playerScreen .footer-action span { display:grid !important; place-items:center !important; flex:0 0 42px !important; width:42px !important; height:42px !important; margin:0 auto !important; padding:0 !important; overflow:hidden !important; border:1px solid #263650 !important; border-radius:13px !important; background:linear-gradient(180deg,#dfe5ec 0%,#1d2d47 55%,#8f7844 100%) !important; color:#f4e9ce !important; box-shadow:none !important; text-shadow:none !important; }
    #playerScreen .footer-action span svg { display:block !important; width:23px !important; height:23px !important; }
    #playerScreen .footer-action small { display:block !important; max-width:100% !important; overflow:visible !important; white-space:normal !important; text-overflow:clip !important; font-size:9px !important; line-height:1.2 !important; text-align:center !important; color:#bec8d7 !important; }
    #playerScreen .footer-action.active span { background:linear-gradient(180deg,#e5e9ef 0%,#263650 58%,#c0a35c 100%) !important; border-color:#d8c58e !important; color:#fff7e5 !important; box-shadow:none !important; }
    #playerScreen .footer-action:focus-visible, #playerScreen .transport:focus-visible { outline:2px solid #e6d39b !important; outline-offset:3px !important; }
    #settingsOverlay .sheet { max-height:calc(100dvh - 20px - env(safe-area-inset-top,0px)) !important; overflow-y:auto !important; overscroll-behavior:contain !important; -webkit-overflow-scrolling:touch !important; }
    #playerScreen .cover-glow, #playerScreen .player-footer, #playerScreen .cover-card, #playerScreen .transport-disc, #playerScreen .footer-action span, #playerScreen .player-caption { filter:none !important; backdrop-filter:none !important; -webkit-backdrop-filter:none !important; }
    @media (max-width:380px) {
      #playerScreen .player-footer { grid-template-columns:repeat(5,minmax(0,1fr)) !important; padding-left:2px !important; padding-right:2px !important; }
      #playerScreen .footer-action span { width:38px !important; height:38px !important; flex-basis:38px !important; }
      #playerScreen .transport-disc { width:45px !important; height:45px !important; }
      #playerScreen .play-main .transport-disc { width:58px !important; height:58px !important; }
    }
  `;

  document.head.appendChild(style);

  const svg = {
    settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3.2"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-1.7 1.7-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V20h-2.4v-.2a1.7 1.7 0 0 0-1.03-1.56 1.7 1.7 0 0 0-1.88.34l-.06.06-1.7-1.7.06-.06A1.7 1.7 0 0 0 8.4 15a1.7 1.7 0 0 0-1.56-1.03H6v-2.4h.84A1.7 1.7 0 0 0 8.4 10a1.7 1.7 0 0 0-.34-1.88L8 8.06l1.7-1.7.06.06a1.7 1.7 0 0 0 1.88.34A1.7 1.7 0 0 0 12.67 5.2V5h2.4v.2a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 1.7 1.7-.06.06A1.7 1.7 0 0 0 19.4 10a1.7 1.7 0 0 0 1.56 1.03h.2v2.4h-.2A1.7 1.7 0 0 0 19.4 15Z"/></svg>',
    volume: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="M16 9a5 5 0 0 1 0 6M18.5 6.5a8.5 8.5 0 0 1 0 11"/></svg>',
    muted: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z"/><path d="m17 9 5 6m0-6-5 6"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 3 2.8 5.8 6.4.9-4.6 4.5 1.1 6.4-5.7-3-5.7 3 1.1-6.4-4.6-4.5 6.4-.9L12 3Z"/></svg>',
    starFill: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 2.5 3 6.1 6.7 1-4.85 4.72 1.15 6.68L12 17.85 6 21l1.15-6.68L2.3 9.6l6.7-1 3-6.1Z"/></svg>',
    sleep: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.5 2"/></svg>',
    fullscreen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H3v5M16 3h5v5M3 16v5h5M21 16v5h-5"/></svg>'
  };

  function putIcon(id, kind, label) {
    const button = document.getElementById(id);
    if (!button) return;
    const holder = button.querySelector('span') || button;
    if (holder.dataset.veloraSvgKind !== kind) {
      holder.innerHTML = svg[kind];
      holder.dataset.veloraSvgKind = kind;
    }
    button.setAttribute('aria-label', label);
    button.setAttribute('title', label);
  }

  function refreshIcons() {
    const muteLabel = document.querySelector('#muteBtn small')?.textContent || '';
    const muted = muteLabel.includes('إلغاء الكتم');
    const favorite = document.getElementById('favoriteCurrentBtn')?.classList.contains('active');
    putIcon('settingsBtn','settings','الإعدادات');
    putIcon('playerSettingsBtn','settings','إعدادات المشغل');
    putIcon('navSettings','settings','الإعدادات');
    putIcon('playerSettingsBottom','settings','الإعدادات');
    putIcon('muteBtn',muted?'muted':'volume',muted?'إلغاء كتم الصوت':'كتم الصوت');
    putIcon('favoriteCurrentBtn',favorite?'starFill':'star',favorite?'إزالة من المفضلة':'إضافة إلى المفضلة');
    putIcon('sleepBtn','sleep','مؤقت النوم');
    putIcon('fullscreenBtn','fullscreen','ملء الشاشة');
  }

  refreshIcons();

  if ('MutationObserver' in window) {
    const iconObserver = new MutationObserver(refreshIcons);
    ['muteBtn','favoriteCurrentBtn'].forEach(id => {
      const target = document.getElementById(id);
      if (target) iconObserver.observe(target,{ attributes:true, attributeFilter:['class'], childList:true, subtree:true, characterData:true });
    });
  }

  const labels = {
    previousBtn:'المقطع السابق', nextBtn:'المقطع التالي', rewindBtn:'الرجوع 20 ثانية',
    forwardBtn:'التقديم 20 ثانية', playPauseBtn:'تشغيل أو إيقاف مؤقت', repeatBtn:'تكرار المقطع',
    timeJumpToggle:'الانتقال إلى موضع محدد', coverEditBtn:'اختيار صورة غلاف للمقطع',
    coverRemoveBtn:'إزالة صورة الغلاف', backToLibrary:'العودة إلى المكتبة'
  };
  Object.entries(labels).forEach(([id,label]) => { document.getElementById(id)?.setAttribute('aria-label',label); });
  document.getElementById('playerTitle')?.setAttribute('aria-live','polite');
  document.getElementById('currentTime')?.setAttribute('aria-live','off');
  document.getElementById('seekSlider')?.setAttribute('aria-label','موضع التشغيل بالصوت');
  document.getElementById('coverCard')?.setAttribute('aria-label','صورة غلاف المقطع الحالي');
})();
