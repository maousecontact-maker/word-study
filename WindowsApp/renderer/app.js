'use strict';

// MARK: - DOM 도우미

/** h('div', { class: 'x', onClick: fn }, ...children) — 사용자 텍스트는 항상 textContent로 들어가서 안전합니다. */
function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value == null || (value === false && !(key in el))) continue;
    if (key.startsWith('on')) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'class') el.className = value;
    else if (key in el) el[key] = value;
    else el.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child == null || child === false) continue;
    el.append(child instanceof Node ? child : String(child));
  }
  return el;
}

const fmtDay = (iso) => new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric' }).format(new Date(iso));
const fmtDayTime = (iso) =>
  new Intl.DateTimeFormat('ko-KR', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' }).format(
    new Date(iso),
  );
/** 94.7%가 95%로 반올림돼 보이지 않도록 내림 */
const percentOf = (correct, total) => (total === 0 ? 0 : Math.floor((correct * 100) / total));

// MARK: - 발음

/**
 * 1순위: Windows의 영어 음성 (설치돼 있으면 바로, 인터넷 없이 읽음)
 * 2순위: 영어 음성이 없거나 읽다가 실패하면 원어민 녹음
 *   ① PC에 저장해 둔 녹음 (%APPDATA%\\단어장\\pronunciations)
 *   ② 위키낱말사전(Wiktionary) 녹음 (미국식 우선). 받으면 PC에 저장
 *   ③ 영어 사전(dictionaryapi.dev) 녹음 (2026-11 기준 녹음 서버가 502 에러라 예비로만 둠)
 * 3순위: 녹음도 없으면 어쩔 수 없이 다른 음성으로 읽고, 영어 음성 설치 방법을 한 번 알려줍니다.
 * 영어 음성이 없는 PC에서는 단어장의 단어 녹음을 뒤에서 하나씩 미리 받아둡니다.
 */
const Speaker = {
  voice: null,
  audio: null,
  /** 단어 → 재생할 주소(blob:) 또는 null(녹음 없음). 같은 단어를 다시 찾지 않도록 기억해 둡니다. */
  clips: new Map(),
  /** 미리 받을 단어 목록 */
  queue: [],
  queueRunning: false,
  /** 마지막 speak() 호출 번호. 녹음을 받는 사이 다른 단어를 누르면 이전 것은 재생하지 않습니다. */
  token: 0,
  hasWarnedNoVoice: false,

  pickVoice() {
    // 맥에는 Albert, Bubbles 같은 장난용 음성이 섞여 있어서 빼고, 보통 음성을 먼저 고릅니다.
    const novelty = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Wobble|Good News|Jester|Organ|Superstar|Trinoids|Whisper|Zarvox|Deranged|Hysterical|Pipe Organ|Eddy|Flo|Grandma|Grandpa|Reed|Rocko|Sandy|Shelley|Fred|Junior|Kathy|Ralph)\b/;
    const english = speechSynthesis
      .getVoices()
      .filter((v) => v.lang.replace('_', '-').startsWith('en') && !novelty.test(v.name));
    const preferred = ['Microsoft', 'Samantha', 'Alex', 'Ava', 'Allison', 'Susan', 'Tom'];
    const usLocal = english.filter((v) => v.lang.replace('_', '-') === 'en-US' && v.localService);
    this.voice =
      preferred.map((name) => usLocal.find((v) => v.name.startsWith(name))).find(Boolean) ??
      usLocal[0] ??
      english.find((v) => v.localService) ??
      english[0] ??
      null;
  },

  stop() {
    this.token += 1;
    speechSynthesis.cancel();
    this.audio?.pause();
    this.audio = null;
  },

  hasEnglishVoice() {
    if (!this.voice) this.pickVoice();
    return !!this.voice;
  },

  async speak(text) {
    this.stop();
    const token = this.token;
    if (this.hasEnglishVoice()) {
      // 영어 음성이 읽다가 실패할 때만 녹음으로
      this.speakWithVoice(text, () => {
        if (token === this.token) this.playRecording(text, token);
      });
      return;
    }
    this.playRecording(text, token);
  },

  /** 원어민 녹음 재생. 녹음이 없으면 다른 음성으로라도 읽음 */
  async playRecording(text, token) {
    const clip = await this.clipFor(text);
    if (token !== this.token) return;
    if (clip) {
      this.audio = new Audio(clip);
      try {
        await this.audio.play();
        return;
      } catch {
        // 재생 실패 → 아래 음성으로
      }
    }
    if (token !== this.token) return;
    if (!this.hasEnglishVoice()) this.warnNoEnglishVoice();
    this.speakWithVoice(text);
  },

  speakWithVoice(text, onError) {
    // "abandon (v)" → "abandon" 처럼 읽을 부분만
    const utterance = new SpeechSynthesisUtterance(this.lookupKey(text) || text);
    utterance.lang = 'en-US';
    if (this.voice) utterance.voice = this.voice;
    utterance.rate = 0.9;
    if (onError) {
      // 다른 단어를 눌러서 끊긴 건 실패가 아님
      utterance.onerror = (e) => {
        if (e.error !== 'interrupted' && e.error !== 'canceled') onError();
      };
    }
    speechSynthesis.speak(utterance);
  },

  /** 다음 문제 발음을 미리 준비해서 넘어갈 때 바로 재생되게 합니다. (영어 음성이 없을 때만 필요) */
  prefetch(text) {
    if (text && !this.hasEnglishVoice()) this.clipFor(text);
  },

  /** 음성 목록은 앱을 켜고 조금 뒤에 채워지므로 최대 3초 기다림 */
  voicesReady() {
    if (speechSynthesis.getVoices().length) return Promise.resolve();
    return new Promise((resolve) => {
      speechSynthesis.addEventListener('voiceschanged', resolve, { once: true });
      setTimeout(resolve, 3000);
    });
  },

  /** 여러 단어의 녹음을 뒤에서 하나씩 받아둡니다. (위키 서버에 부담을 주지 않도록 한 번에 하나씩) */
  prefetchAll(texts) {
    for (const text of texts) {
      const key = this.lookupKey(text);
      if (this.isLookupable(key) && !this.clips.has(key) && !this.queue.includes(key)) this.queue.push(key);
    }
    this.runQueue();
  },

  async runQueue() {
    if (this.queueRunning || !window.pronunciation) return;
    this.queueRunning = true;
    await this.voicesReady();
    if (this.hasEnglishVoice()) this.queue = []; // 영어 음성으로 읽으니 미리 받을 필요 없음
    while (this.queue.length) {
      const key = this.queue.shift();
      if (this.clips.has(key)) continue;
      const hadFile = await this.clipForKey(key).then(() => this.fromDisk.has(key));
      // 인터넷에서 받은 경우에만 잠깐 쉬어감
      if (!hadFile) await new Promise((resolve) => setTimeout(resolve, 300));
    }
    this.queueRunning = false;
  },

  /** "abandon (v)", "give up / quit", "look forward to ~ing" 같은 표기에서 사전에 찾을 부분만 남김 */
  lookupKey(text) {
    return String(text ?? '')
      .replace(/\(.*?\)|\[.*?\]/g, ' ')
      .split(/[\/,;]/)[0]
      .replace(/~\S*/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  },

  isLookupable: (key) => !!key && key.length <= 40 && /^[a-z' -]+$/.test(key),

  /** PC에 저장돼 있던 단어 (미리 받기에서 쉬어갈지 판단용) */
  fromDisk: new Set(),

  clipFor(text) {
    const key = this.lookupKey(text);
    return this.isLookupable(key) ? this.clipForKey(key) : Promise.resolve(null);
  },

  clipForKey(key) {
    if (!this.clips.has(key)) {
      const lookup = this.findClip(key).then((result) => {
        if (result === undefined) {
          this.clips.delete(key); // 인터넷 문제면 다음에 다시 시도
          return null;
        }
        return result;
      });
      this.clips.set(key, lookup);
    }
    return this.clips.get(key);
  },

  /** blob 주소 / null(녹음 없음) / undefined(인터넷 문제로 확인 못 함) */
  async findClip(key) {
    const toUrl = (file) => URL.createObjectURL(new Blob([file.bytes], { type: file.type }));
    if (!window.pronunciation) return null;
    const saved = await window.pronunciation.load(key);
    if (saved) {
      this.fromDisk.add(key);
      return toUrl(saved);
    }
    let offline = false;
    for (const source of [() => this.fetchWiktionary(key), () => this.fetchDictionaryApi(key)]) {
      const urls = await source();
      if (urls === null) offline = true;
      for (const url of urls ?? []) {
        const file = await window.pronunciation.download(key, url);
        if (file) return toUrl(file);
      }
    }
    return offline ? undefined : null;
  },

  /** 주소를 3초 안에 못 받으면 포기. 실패하면 null (빈 목록 []은 "녹음 없음") */
  async fetchJson(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (response.status === 404) return [];
      if (!response.ok) return null;
      return await response.json();
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  },

  /** 위키낱말사전 페이지의 녹음 파일 주소를 한 번에 받아옴 (영어 녹음만, 좋은 순서로) */
  async fetchWiktionary(key) {
    const json = await this.fetchJson(
      'https://en.wiktionary.org/w/api.php?action=query&generator=images&gimlimit=100&prop=imageinfo&iiprop=url' +
        `&format=json&formatversion=2&origin=*&titles=${encodeURIComponent(key)}`,
    );
    if (json === null) return null;
    // 미국식 → 다른 영어(영국/호주 등) → 일반인 영어 녹음(LL-Q1860 = 영어) 순서
    const rank = (name) => {
      const lower = name.toLowerCase();
      if (!/\.(ogg|oga|mp3|wav|opus)$/.test(lower)) return null;
      if (lower.startsWith('en-us-')) return 0;
      if (/^ll-q1860 \(eng\)-.*\(usa\)/.test(lower)) return 1;
      if (/^en-(uk|gb|ca|au|nz|ie)-/.test(lower) || /^en-[^-]+\.[a-z0-9]+$/.test(lower)) return 2;
      if (lower.startsWith('ll-q1860 (eng)-')) return 3;
      return null;
    };
    return (json?.query?.pages ?? [])
      .map((page) => ({ name: page.title.replace(/^File:/, ''), url: page.imageinfo?.[0]?.url }))
      .map((f) => ({ ...f, rank: rank(f.name) }))
      .filter((f) => f.rank !== null && f.url?.startsWith('https://'))
      .sort((a, b) => a.rank - b.rank || a.name.length - b.name.length) // 같은 순위면 "en-us-hello" > "en-us-hello-2"
      .slice(0, 3)
      .map((f) => f.url.split('?')[0]);
  },

  async fetchDictionaryApi(key) {
    const json = await this.fetchJson(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(key)}`);
    if (json === null) return null;
    if (!Array.isArray(json)) return [];
    const urls = [...new Set(json.flatMap((entry) => entry.phonetics ?? []).map((p) => p.audio).filter((url) => url?.startsWith('https://')))];
    return urls.sort((a, b) => b.endsWith('-us.mp3') - a.endsWith('-us.mp3')).slice(0, 2);
  },

  warnNoEnglishVoice() {
    if (this.hasWarnedNoVoice) return;
    this.hasWarnedNoVoice = true;
    showToast(
      '사전에 녹음이 없는 단어는 Windows 음성으로 읽는데, 영어 음성이 설치돼 있지 않아요. ' +
        '설정 → 시간 및 언어 → 음성 → "음성 추가"에서 English (United States)를 설치하면 원어민 발음으로 읽어요.',
    );
  },
};
speechSynthesis.addEventListener('voiceschanged', () => Speaker.pickVoice());

function showToast(message) {
  const toast = h('div', { class: 'toast', role: 'status', onClick: () => toast.remove() }, message);
  document.body.append(toast);
  setTimeout(() => toast.remove(), 12000);
}

const speakButton = (text) =>
  h('button', {
    class: 'icon-button speak',
    title: '발음 듣기',
    'aria-label': '발음 듣기',
    onClick: (e) => {
      e.stopPropagation();
      Speaker.speak(text);
    },
  }, '🔊');

// MARK: - 화면 이동

const $app = document.getElementById('app');
const stack = [{ type: 'home' }];
/** 지금 화면을 떠날 때 정리할 것 (카운트다운 타이머 등) */
let cleanup = null;

const current = () => stack[stack.length - 1];

function push(screen) {
  stack.push(screen);
  render();
}

function pop() {
  if (stack.length > 1) stack.pop();
  Speaker.stop();
  render();
}

function render() {
  cleanup?.();
  cleanup = null;
  const screen = current();
  const scrollTop = screen.keepScroll ? document.scrollingElement.scrollTop : 0;
  $app.replaceChildren(Screens[screen.type](screen));
  document.scrollingElement.scrollTop = scrollTop;
  screen.keepScroll = false;
  const focusTarget = $app.querySelector('[data-focus]');
  if (focusTarget) {
    focusTarget.focus();
    if (focusTarget.setSelectionRange) focusTarget.setSelectionRange(focusTarget.value.length, focusTarget.value.length);
  }
}

/** 같은 화면을 스크롤 위치를 유지한 채 다시 그립니다. */
function refresh() {
  current().keepScroll = true;
  render();
}

document.addEventListener('keydown', (e) => {
  if (modal) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  closeContextMenu();
  if (e.key === 'Escape' && stack.length > 1) {
    pop();
    return;
  }
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA') return;
  current().onKey?.(e);
});

// MARK: - 공통 레이아웃

function header({ title, back = stack.length > 1, actions = [] }) {
  return h('header', { class: 'topbar' },
    h('div', { class: 'topbar-side' },
      back && h('button', { class: 'text-button back', onClick: pop }, '‹ 뒤로'),
    ),
    h('h1', { class: 'topbar-title' }, title),
    h('div', { class: 'topbar-side end' }, actions),
  );
}

const page = (...children) => h('div', { class: 'page' }, h('main', { class: 'content' }, children));

function section({ title, footer, className } = {}, ...rows) {
  return h('section', { class: `section ${className ?? ''}` },
    title && h('h2', { class: 'section-title' }, title),
    h('div', { class: 'group' }, rows),
    footer && h('p', { class: 'section-footer' }, footer),
  );
}

function row({ icon, title, subtitle, badge, onClick, disabled, trailing, className, onContextMenu }) {
  const content = [
    icon && h('span', { class: 'row-icon' }, icon),
    h('div', { class: 'row-body' },
      h('div', { class: 'row-title' }, title),
      subtitle,
    ),
    badge ? h('span', { class: 'badge' }, badge) : null,
    trailing,
    onClick && h('span', { class: 'chevron' }, '›'),
  ];
  return onClick
    ? h('button', { class: `row clickable ${className ?? ''}`, onClick, disabled, onContextMenu }, content)
    : h('div', { class: `row ${className ?? ''}` }, content);
}

function emptyState(icon, title, description, action) {
  return h('div', { class: 'empty' },
    h('div', { class: 'empty-icon' }, icon),
    h('h2', null, title),
    description && h('p', null, description),
    action,
  );
}

function deckStatusLabel(deck) {
  const best = Math.floor((deck.bestScore ?? 0) * 100);
  if (deck.hasPassed) {
    // 예: "11월 2일 통과 · 최고 97%"
    const date = deck.passedAt ? `${fmtDay(deck.passedAt)} ` : '';
    return h('span', { class: 'status pass' }, `✔ ${date}통과 · 최고 ${best}%`);
  }
  if (deck.bestScore != null) {
    return h('span', { class: 'status fail' }, `○ 미통과 · 최고 ${best}%`);
  }
  return h('span', { class: 'status muted' }, '○ 아직 시험 전');
}

/** 단어 목록 한 줄: 발음 버튼 + 단어 + 뜻 + 틀린 횟수 */
function wordRow(word, { showsDeck = false, action } = {}) {
  const deckName = showsDeck ? Store.deck(word.deckId)?.name : null;
  return h('div', { class: 'row word-row' },
    speakButton(word.term),
    h('div', { class: 'row-body' },
      h('div', { class: 'row-title' }, word.term),
      h('div', { class: 'secondary' }, word.meaning),
      deckName && h('div', { class: 'caption tertiary' }, deckName),
    ),
    word.wrongCount > 0 &&
      h('span', { class: `wrong-count ${word.isWrong ? 'red' : ''}`, title: `${word.wrongCount}번 틀림` }, `✕ ${word.wrongCount}`),
    action,
  );
}

function resumeRows(progressList, onResume) {
  return progressList.map((progress) =>
    row({
      icon: '▶',
      title: `이어서 하기 · ${modeTitle(progress.mode)}`,
      subtitle: progress.snapshot && h('div', { class: 'secondary' }, snapshotSummary(progress.snapshot)),
      onClick: () => onResume(progress),
      className: 'accent',
    }),
  );
}

function openSession(session) {
  if (session) push({ type: 'study', session, engine: new StudyEngine(), ui: {} });
  else refresh();
}

// MARK: - 팝업 창

let modal = null;

function openModal(build) {
  closeModal();
  const overlay = h('div', {
    class: 'overlay',
    onMousedown: (e) => {
      if (e.target === overlay) closeModal();
    },
  });
  overlay.append(h('div', { class: 'modal', role: 'dialog' }, build(closeModal)));
  document.body.append(overlay);
  modal = overlay;
  overlay.querySelector('[data-focus]')?.focus();
}

function closeModal() {
  modal?.remove();
  modal = null;
}

function confirmModal({ title, message, confirmTitle, onConfirm }) {
  openModal((close) =>
    h('div', { class: 'dialog' },
      h('h2', null, title),
      message && h('p', { class: 'secondary' }, message),
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'button', onClick: close }, '취소'),
        h('button', {
          class: 'button destructive',
          'data-focus': true,
          onClick: () => {
            close();
            onConfirm();
          },
        }, confirmTitle),
      ),
    ),
  );
}

function renameDeck(deck) {
  openModal((close) => {
    const input = h('input', { class: 'field', value: deck.name, placeholder: '단어장 이름', 'data-focus': true });
    const save = () => {
      const name = input.value.trim();
      if (!name) return;
      Store.renameDeck(deck, name);
      close();
      refresh();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) save();
    });
    return h('div', { class: 'dialog' },
      h('h2', null, '단어장 이름 바꾸기'),
      input,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'button', onClick: close }, '취소'),
        h('button', { class: 'button primary', onClick: save }, '저장'),
      ),
    );
  });
}

function deleteDeck(deck, after) {
  confirmModal({
    title: `'${deck.name}' 단어장을 삭제할까요?`,
    message: '단어, 오답 노트, 시험 기록이 모두 지워져요.',
    confirmTitle: '삭제',
    onConfirm: () => {
      Store.deleteDeck(deck);
      after();
    },
  });
}

/** 단어 표를 붙여넣어 새 단어장을 만들거나(deck = null) 기존 단어장에 단어를 추가하는 창 */
function openImport(deck = null) {
  openModal((close) => {
    const nameInput = !deck && h('input', { class: 'field', placeholder: '예: Lesson 3 - Brain Foods', 'data-focus': true });
    const textArea = h('textarea', {
      class: 'field mono',
      rows: 9,
      placeholder: '| apple | 사과 |\nbanana - 바나나\ncherry\t체리',
      'data-focus': deck ? true : null,
      spellcheck: false,
    });
    const preview = h('div', { class: 'preview' });
    const saveButton = h('button', { class: 'button primary', disabled: true }, '저장');
    let parsed = [];

    const update = () => {
      parsed = WordParser.parse(textArea.value);
      saveButton.disabled = parsed.length === 0;
      preview.replaceChildren(
        parsed.length
          ? section({ title: `미리보기 · ${parsed.length}개 인식됨` },
              parsed.map((w) =>
                h('div', { class: 'row preview-row' },
                  h('strong', null, w.term),
                  h('span', { class: 'secondary' }, w.meaning),
                ),
              ),
            )
          : '',
      );
    };
    textArea.addEventListener('input', update);

    saveButton.addEventListener('click', () => {
      if (!parsed.length) return;
      const target = Store.importWords(deck, nameInput ? nameInput.value.trim() : '', parsed);
      close();
      if (deck) refresh();
      else push({ type: 'deck', deckId: target.id });
    });

    const pasteButton = h('button', {
      class: 'button small',
      onClick: async () => {
        try {
          textArea.value = await navigator.clipboard.readText();
          update();
        } catch {
          textArea.focus();
        }
      },
    }, '📋 클립보드에서 붙여넣기');

    return h('div', { class: 'dialog wide' },
      h('h2', null, deck ? '단어 추가' : '새 단어장'),
      nameInput && h('label', { class: 'label' }, '단어장 이름'),
      nameInput,
      h('div', { class: 'label-row' }, h('label', { class: 'label' }, '단어 붙여넣기'), pasteButton),
      textArea,
      h('p', { class: 'section-footer' }, "표(| 영어 | 뜻 |), 엑셀·구글 시트·퀴즐렛에서 복사한 내용, 'apple - 사과' 형식을 인식해요."),
      preview,
      h('div', { class: 'dialog-actions' },
        h('button', { class: 'button', onClick: close }, '취소'),
        saveButton,
      ),
    );
  });
}

// MARK: - 오른쪽 클릭 메뉴

let contextMenu = null;

function showContextMenu(e, items) {
  e.preventDefault();
  closeContextMenu();
  contextMenu = h('div', { class: 'context-menu' },
    items.map((item) =>
      h('button', {
        class: item.destructive ? 'destructive' : '',
        onClick: () => {
          closeContextMenu();
          item.action();
        },
      }, item.title),
    ),
  );
  document.body.append(contextMenu);
  const { innerWidth, innerHeight } = window;
  const rect = contextMenu.getBoundingClientRect();
  contextMenu.style.left = `${Math.min(e.clientX, innerWidth - rect.width - 8)}px`;
  contextMenu.style.top = `${Math.min(e.clientY, innerHeight - rect.height - 8)}px`;
}

function closeContextMenu() {
  contextMenu?.remove();
  contextMenu = null;
}
document.addEventListener('mousedown', (e) => {
  if (contextMenu && !contextMenu.contains(e.target)) closeContextMenu();
});

// MARK: - 화면들

const Screens = {
  home() {
    const decks = Store.decks();
    const wrongCount = Store.wrongWords().length;
    const top = header({
      title: '내 단어장',
      actions: h('button', { class: 'button primary small', onClick: () => openImport() }, '+ 새 단어장'),
    });

    if (!decks.length) {
      return h('div', null, top, page(
        emptyState('📕', '단어장이 없어요', '단어 표를 붙여넣으면 단어장이 자동으로 만들어져요.',
          h('button', { class: 'button primary', onClick: () => openImport() }, '단어장 만들기')),
        updateSection(),
      ));
    }

    return h('div', null, top, page(
      section({},
        row({
          icon: '⚠️',
          title: '전체 오답 노트',
          badge: wrongCount || null,
          onClick: () => push({ type: 'wrong', deckId: null }),
        }),
      ),
      section({ title: '단어장', footer: '오른쪽 클릭으로 이름을 바꾸거나 삭제할 수 있어요.' },
        decks.map((deck) =>
          row({
            title: deck.name,
            subtitle: [
              h('div', { class: 'secondary' }, `단어 ${Store.words(deck.id).length}개`),
              h('div', { class: 'caption' }, deckStatusLabel(deck)),
              deck.lastStudiedAt && h('div', { class: 'caption secondary' }, `마지막 학습 ${fmtDay(deck.lastStudiedAt)}`),
            ],
            onClick: () => push({ type: 'deck', deckId: deck.id }),
            onContextMenu: (e) =>
              showContextMenu(e, [
                { title: '✎ 이름 바꾸기', action: () => renameDeck(deck) },
                { title: '🗑 삭제', destructive: true, action: () => deleteDeck(deck, refresh) },
              ]),
          }),
        ),
      ),
      updateSection(),
    ));
  },

  deck(screen) {
    const deck = Store.deck(screen.deckId);
    if (!deck) {
      stack.pop();
      return Screens[current().type](current());
    }
    const words = Store.words(deck.id);
    Speaker.prefetchAll(words.map((w) => w.term));
    const records = Store.testRecords(deck.id);
    const resumable = Store.resumableProgress('deck', deck.id);
    const wrongCount = words.filter((w) => w.isWrong).length;

    /** 새로 시작 (같은 방식으로 하던 진행 기록은 덮어씀) */
    const newSession = (mode) => ({
      mode,
      words,
      pool: words,
      isReview: false,
      deck,
      progressKey: { scope: 'deck', mode, deckId: deck.id },
    });

    return h('div', null,
      header({
        title: deck.name,
        actions: [
          h('button', { class: 'text-button', onClick: () => renameDeck(deck) }, '✎ 이름'),
          h('button', { class: 'text-button', onClick: () => openImport(deck) }, '+ 단어 추가'),
          h('button', { class: 'text-button destructive', onClick: () => deleteDeck(deck, pop) }, '삭제'),
        ],
      }),
      page(
        section({ footer: '전체 단어로 타이핑이나 퀴즈를 풀어서 95% 이상 맞히면 통과예요.' },
          h('div', { class: 'row' }, h('div', { class: 'row-title big' }, deckStatusLabel(deck))),
          deck.lastStudiedAt &&
            h('div', { class: 'row' },
              h('div', { class: 'row-body' }, '마지막 학습'),
              h('span', { class: 'secondary' }, fmtDayTime(deck.lastStudiedAt)),
            ),
        ),

        resumable.length > 0 &&
          section({ title: '하던 거 이어서' }, resumeRows(resumable, (p) => openSession(Store.resumeSession(p)))),

        section({},
          row({ icon: '⌨️', title: '뜻 타이핑', disabled: !words.length, onClick: () => openSession(newSession(Mode.typing)) }),
          row({ icon: '❓', title: '뜻 고르기 퀴즈', disabled: !words.length, onClick: () => openSession(newSession(Mode.quiz)) }),
          row({
            icon: '⚠️',
            title: '이 단어장 오답 노트',
            badge: wrongCount || null,
            disabled: !words.length,
            onClick: () => push({ type: 'wrong', deckId: deck.id }),
          }),
        ),

        records.length > 0 &&
          section({ title: `시험 기록 ${records.length}번` },
            records.map((r) =>
              h('div', { class: 'row' },
                h('div', { class: 'row-body' },
                  h('div', { class: 'row-title' }, fmtDayTime(r.date)),
                  h('div', { class: 'secondary' }, modeTitle(r.mode)),
                ),
                h('div', { class: 'record-score' },
                  h('div', { class: 'mono-digits' }, `${percentOf(r.correctCount, r.totalCount)}% (${r.correctCount}/${r.totalCount})`),
                  h('div', { class: `caption status ${r.passed ? 'pass' : 'fail'}` }, r.passed ? '✔ 통과' : '✕ 미통과'),
                ),
              ),
            ),
          ),

        section({ title: `단어 ${words.length}개` },
          words.length
            ? words.map((word) =>
                wordRow(word, {
                  action: h('button', {
                    class: 'icon-button delete',
                    title: '단어 삭제',
                    onClick: () => {
                      Store.deleteWord(word);
                      refresh();
                    },
                  }, '✕'),
                }),
              )
            : h('div', { class: 'row secondary' }, '단어가 없어요. 위의 “+ 단어 추가”로 넣어보세요.'),
        ),
      ),
    );
  },

  wrong(screen) {
    const deck = Store.deck(screen.deckId);
    const deckId = deck?.id ?? null;
    const wrongWords = Store.wrongWords(deckId);
    const pool = deck ? Store.words(deck.id) : Store.data.words;
    // 오답을 다 맞히고 전체 시험 중에 나갔을 수도 있으니 오답이 없어도 보여줍니다.
    const resumable = Store.resumableProgress('wrongNotes', deckId);

    // 오답을 다 맞힌 뒤 전체 시험을 볼 단어장.
    // 전체 오답 노트라도 오답이 모두 한 단어장 것이면 그 단어장으로 시험을 봅니다.
    const deckIds = new Set(wrongWords.map((w) => w.deckId));
    const testDeck = deck ?? (deckIds.size === 1 ? Store.deck([...deckIds][0]) : null);

    const newSession = (mode) => ({
      mode,
      words: wrongWords,
      pool,
      isReview: true,
      deck: testDeck,
      progressKey: { scope: 'wrongNotes', mode, deckId },
    });

    const top = header({ title: deck ? `${deck.name} 오답` : '전체 오답 노트' });

    if (!wrongWords.length && !resumable.length) {
      return h('div', null, top, page(emptyState('✅', '틀린 단어가 없어요', '퀴즈나 타이핑에서 틀린 단어가 여기에 모여요.')));
    }

    return h('div', null, top, page(
      resumable.length > 0 &&
        section({ title: '하던 거 이어서' }, resumeRows(resumable, (p) => openSession(Store.resumeSession(p)))),

      wrongWords.length > 0 && [
        section({
          footer: testDeck
            ? '틀린 것만 계속 다시 풀고, 다 맞히면 바로 전체 단어 시험으로 넘어가요. 맞힌 단어는 오답 노트에서 빠져요.'
            : '틀린 것만 계속 다시 풀어요. 여러 단어장의 오답이 섞여 있어서 전체 시험은 단어장별로 봐야 해요.',
        },
          row({ icon: '❓', title: '오답만 퀴즈 풀기', onClick: () => openSession(newSession(Mode.quiz)) }),
          row({ icon: '⌨️', title: '오답만 타이핑', onClick: () => openSession(newSession(Mode.typing)) }),
        ),
        section({ title: `틀린 단어 ${wrongWords.length}개` },
          wrongWords.map((word) =>
            wordRow(word, {
              showsDeck: !deck,
              action: h('button', {
                class: 'button small success',
                onClick: () => {
                  word.isWrong = false;
                  Store.save();
                  refresh();
                },
              }, '외웠어요'),
            }),
          ),
        ),
      ],
    ));
  },

  study(screen) {
    const { session, engine, ui } = screen;
    const isQuiz = session.mode === Mode.quiz;
    const settings = Store.data.settings;
    screen.onKey = null;

    const top = header({
      title: isQuiz ? (engine.isReviewing ? '오답 퀴즈' : '퀴즈') : engine.isReviewing ? '오답 타이핑' : '뜻 타이핑',
      actions: h('button', {
        class: `toggle ${settings.autoSpeak ? 'on' : ''}`,
        title: '새 문제가 나오면 자동으로 발음 읽기',
        onClick: () => {
          settings.autoSpeak = !settings.autoSpeak;
          Store.save();
          refresh();
        },
      }, settings.autoSpeak ? '🔊 자동 발음' : '🔇 자동 발음'),
    });

    // 보기를 만들려면 서로 다른 뜻이 최소 2개 필요합니다.
    if (isQuiz && new Set(session.pool.map((w) => w.meaning)).size < 2) {
      return h('div', null, top, page(emptyState('💬', '보기를 만들 수 없어요', '퀴즈를 풀려면 뜻이 다른 단어가 2개 이상 필요해요.')));
    }

    engine.begin(session);

    // 새 문제가 나왔을 때 한 번만 준비 (보기 섞기, 입력 비우기, 자동 발음)
    if (ui.token !== engine.questionToken) {
      ui.token = engine.questionToken;
      ui.selected = null;
      ui.input = '';
      ui.isCorrect = null;
      const word = engine.currentWord;
      if (word) {
        if (isQuiz) ui.choices = makeChoices(word, engine.pool);
        if (settings.autoSpeak) Speaker.speak(word.term);
        Speaker.prefetch(engine.questions[engine.index + 1]?.term);
      }
    }

    if (!engine.questions.length) {
      return h('div', null, top, page(emptyState('📭', '단어가 없어요')));
    }

    const word = engine.currentWord;
    const body = word
      ? isQuiz ? quizQuestion(screen, word) : typingQuestion(screen, word)
      : roundResult(screen);
    return h('div', null, top, page(body));
  },
};

// MARK: - 퀴즈 / 타이핑

function progressHeader(engine) {
  const position = `${engine.index + 1} / ${engine.questions.length}`;
  return h('div', { class: 'progress-wrap' },
    h('progress', { value: engine.index, max: engine.questions.length }),
    h('div', { class: 'secondary small' }, engine.round > 1 ? `${engine.round}회차 (오답) · ${position}` : position),
  );
}

function termCard(word) {
  return h('div', { class: 'term-card' },
    h('div', { class: 'term' }, word.term),
    speakButton(word.term),
  );
}

/** 정답 1개 + 같은 뜻이 아닌 오답 최대 3개를 섞어서 보기로 만듭니다. */
function makeChoices(word, pool) {
  const distractors = [];
  for (const candidate of shuffled(pool)) {
    if (candidate.meaning === word.meaning || distractors.includes(candidate.meaning)) continue;
    distractors.push(candidate.meaning);
    if (distractors.length === 3) break;
  }
  return shuffled([...distractors, word.meaning]);
}

function quizQuestion(screen, word) {
  const { engine, ui } = screen;

  const select = (choice) => {
    if (ui.selected != null) return;
    ui.selected = choice;
    engine.recordAnswer(word, choice === word.meaning);
    refresh();
  };
  const next = () => {
    engine.advance();
    render();
  };

  // 키보드: 1~4로 고르기, Enter로 다음
  screen.onKey = (e) => {
    const n = Number(e.key);
    if (ui.selected == null && n >= 1 && n <= ui.choices.length) select(ui.choices[n - 1]);
    else if (ui.selected != null && e.key === 'Enter') {
      e.preventDefault();
      next();
    }
  };

  return h('div', { class: 'study' },
    progressHeader(engine),
    termCard(word),
    h('div', { class: 'choices' },
      ui.choices.map((choice, i) => {
        let state = '';
        let mark = '';
        if (ui.selected != null) {
          if (choice === word.meaning) [state, mark] = ['correct', '✔'];
          else if (choice === ui.selected) [state, mark] = ['wrong', '✕'];
          else state = 'dim';
        }
        return h('button', { class: `choice ${state}`, disabled: ui.selected != null, onClick: () => select(choice) },
          h('span', { class: 'choice-key' }, i + 1),
          h('span', { class: 'choice-text' }, choice),
          mark && h('span', { class: 'choice-mark' }, mark),
        );
      }),
    ),
    ui.selected != null &&
      h('button', { class: 'button primary large', 'data-focus': true, onClick: next },
        engine.isLastQuestion ? '결과 보기' : '다음 (Enter)'),
  );
}

function typingQuestion(screen, word) {
  const { engine, ui } = screen;

  const input = h('input', {
    class: 'field large',
    placeholder: '뜻을 입력하고 Enter',
    value: ui.input,
    spellcheck: false,
    autocomplete: 'off',
    'data-focus': true,
  });

  const grade = (answer) => {
    const correct = AnswerChecker.isCorrect(answer, word.meaning);
    ui.isCorrect = correct;
    engine.recordAnswer(word, correct);
    refresh();
  };
  const next = () => {
    engine.advance();
    render();
  };

  input.addEventListener('input', () => {
    ui.input = input.value;
  });
  /** Enter: 채점 전이면 채점, 채점 후면 다음 문제로 */
  input.addEventListener('keydown', (e) => {
    // 한글 조합 중 Enter는 무시 (조합이 끝난 뒤의 Enter만 처리 — 두 번 채점되는 것 방지)
    if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    ui.input = input.value;
    if (ui.isCorrect != null) next();
    else if (ui.input.trim()) grade(ui.input);
  });

  let controls;
  if (ui.isCorrect == null) {
    controls = h('div', { class: 'button-row' },
      h('button', { class: 'button large', onClick: () => grade('') }, '모르겠어요'),
      h('button', {
        class: 'button primary large',
        onClick: () => {
          ui.input = input.value;
          if (ui.input.trim()) grade(ui.input);
          else input.focus();
        },
      }, '확인'),
    );
  } else {
    const ok = ui.isCorrect;
    controls = h('div', { class: `feedback ${ok ? 'correct' : 'wrong'}` },
      h('div', { class: 'feedback-title' }, ok ? '✔ 정답!' : '✕ 틀렸어요'),
      h('div', { class: 'feedback-answer' }, `정답: ${word.meaning}`),
      h('div', { class: 'button-row' },
        // 비슷한 말로 적었는데 틀림 처리됐을 때 직접 정답으로 바꿀 수 있게
        !ok && ui.input.trim() &&
          h('button', {
            class: 'button large',
            onClick: () => {
              engine.overrideAsCorrect(word);
              ui.isCorrect = true;
              refresh();
            },
          }, '정답으로 처리'),
        h('button', { class: 'button primary large', onClick: next }, engine.isLastQuestion ? '결과 보기' : '다음 (Enter)'),
      ),
    );
  }

  return h('div', { class: 'study' }, progressHeader(engine), termCard(word), input, controls);
}

// MARK: - 회차 결과

const AUTO_START_SECONDS = 5;

/**
 * 한 회차가 끝났을 때의 결과 화면.
 * 틀린 단어 다시 풀기는 몇 초 뒤 자동으로 시작하고,
 * 오답을 다 맞힌 뒤 전체 시험은 선택이라, 볼지 그만할지 직접 고릅니다.
 */
function roundResult(screen) {
  const { engine, ui } = screen;
  const total = engine.questions.length;
  const correct = engine.correctCount;
  const wrongWords = engine.wrongWords;
  const step = engine.nextStep;
  const autoStarts = step?.kind === 'retryWrong';
  const showsPass = engine.isFullTest;
  const passed = Store.passes(correct, total);

  // 결과 화면이 새로 열릴 때마다 카운트다운 초기화
  const resultKey = `${engine.round}-${engine.questionToken}`;
  if (ui.resultKey !== resultKey) {
    ui.resultKey = resultKey;
    ui.countdown = AUTO_START_SECONDS;
    ui.autoStopped = false;
  }

  const goNext = () => {
    engine.performNextStep();
    render();
  };
  const restart = () => {
    engine.startSession();
    render();
  };

  // 전체 시험은 마지막 답을 Enter로 넘기다 실수로 시작되지 않도록 Enter로는 시작하지 않습니다.
  screen.onKey = (e) => {
    if (e.key === 'Enter' && autoStarts) {
      e.preventDefault();
      goNext();
    }
  };

  if (autoStarts && !ui.autoStopped) {
    const timer = setTimeout(() => {
      ui.countdown -= 1;
      if (ui.countdown <= 0) goNext();
      else refresh();
    }, 1000);
    cleanup = () => clearTimeout(timer);
  }

  const nextAction = step && (autoStarts
    ? [
        !ui.autoStopped &&
          h('div', { class: 'row secondary' }, `${ui.countdown}초 뒤 틀린 ${step.count}개로 ${step.round}회차를 시작해요.`),
        row({ title: `↺ 틀린 단어 ${step.count}개 바로 다시 풀기 (Enter)`, onClick: goNext, className: 'accent' }),
        !ui.autoStopped &&
          row({
            title: '⏸ 자동 시작 멈추기',
            onClick: () => {
              ui.autoStopped = true;
              refresh();
            },
          }),
      ]
    : h('div', { class: 'start-test' },
        h('div', { class: 'row-title' }, '오답을 모두 맞혔어요!'),
        h('div', { class: 'secondary' }, `원하면 단어장의 모든 단어(${step.count}개)로 전체 시험도 볼 수 있어요. 95% 이상 맞히면 통과예요.`),
        h('div', { class: 'button-row' },
          h('button', { class: 'button primary large', onClick: goNext }, `☑ 전체 시험 보기 (단어 ${step.count}개)`),
          h('button', { class: 'button large', onClick: pop }, '여기서 끝내기'),
        ),
      ));

  return h('div', { class: 'result' },
    section({ title: engine.isFullTest ? '전체 시험 결과' : `${engine.round}회차 결과` },
      h('div', { class: 'score' },
        showsPass && h('div', { class: `score-pass ${passed ? 'pass' : 'fail'}` }, passed ? '✔ 통과!' : '✕ 미통과'),
        h('div', { class: 'score-percent' }, `${percentOf(correct, total)}%`),
        h('div', { class: 'secondary' }, `${correct} / ${total}`),
        showsPass && !passed && h('div', { class: 'status fail small' }, '95% 이상 맞히면 통과예요.'),
        h('div', { class: 'secondary' },
          wrongWords.length === 0 ? '모두 맞혔어요! 🎉' : `틀린 단어 ${wrongWords.length}개는 오답 노트에 저장됐어요.`),
        wrongWords.length === 0 && engine.round > 1 &&
          h('div', { class: 'row-title' }, `${engine.round}회차 만에 모든 단어를 맞혔어요! 💪`),
      ),
      nextAction,
      row({ title: '⟳ 처음부터 다시', onClick: restart }),
    ),
    wrongWords.length > 0 && section({ title: '이번에 틀린 단어' }, wrongWords.map((w) => wordRow(w))),
  );
}

// MARK: - 업데이트

/** 지금 업데이트 상태 (main.js가 바뀔 때마다 보내줌) */
let updateStatus = { state: 'idle' };
let appVersion = '';
/** "업데이트 확인"을 직접 눌렀을 때만 "최신 버전이에요" 같은 결과를 알려줌 */
let manualUpdateCheck = false;
/** 다 받은 뒤 "나중에"를 누르면 아래 막대를 숨김 */
let updateBarHidden = false;

const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);

function updateStatusText(s = updateStatus) {
  switch (s.state) {
    case 'dev': return '개발 모드에서는 업데이트를 확인하지 않아요';
    case 'checking': return '새 버전 확인 중…';
    case 'latest': return '최신 버전이에요';
    case 'downloading': return `새 버전 ${s.version} 받는 중… ${Math.floor(s.percent ?? 0)}%`;
    case 'downloaded': return `새 버전 ${s.version} 준비 완료 · 다시 시작하면 설치돼요`;
    case 'error': return '업데이트 확인 실패 · 눌러서 다시 시도';
    default: return '눌러서 새 버전 확인';
  }
}

function checkUpdateNow() {
  if (updateStatus.state === 'dev') return showToast(updateStatusText());
  if (updateStatus.state === 'downloaded') return window.updater.install();
  manualUpdateCheck = true;
  updateBarHidden = false;
  window.updater.check();
}

/** 화면 아래에 붙는 다운로드 진행 막대 (어느 화면에서든 보임) */
function renderUpdateBar() {
  document.querySelector('.update-bar')?.remove();
  const s = updateStatus;
  const showsError = s.state === 'error' && s.version; // 받다가 실패한 경우만 막대로 보여줌
  if (updateBarHidden || !(s.state === 'downloading' || s.state === 'downloaded' || showsError)) return;

  let body;
  if (s.state === 'downloading') {
    const detail = s.total
      ? `${mb(s.transferred)} / ${mb(s.total)} MB${s.bytesPerSecond ? ` · ${mb(s.bytesPerSecond)} MB/s` : ''}`
      : '';
    body = [
      h('div', { class: 'update-bar-text' },
        h('strong', null, `새 버전 ${s.version} 받는 중`),
        h('span', { class: 'secondary' }, `${Math.floor(s.percent ?? 0)}%${detail ? ` · ${detail}` : ''}`)),
      h('progress', { max: 100, value: s.percent ?? 0 }),
    ];
  } else if (s.state === 'downloaded') {
    body = [
      h('div', { class: 'update-bar-text' },
        h('strong', null, `새 버전 ${s.version} 준비 완료`),
        h('span', { class: 'secondary' }, '나중에 하면 앱을 끌 때 자동으로 설치돼요.')),
      h('div', { class: 'update-bar-actions' },
        h('button', { class: 'button small', onClick: () => { updateBarHidden = true; renderUpdateBar(); } }, '나중에'),
        h('button', { class: 'button primary small', onClick: () => window.updater.install() }, '지금 다시 시작')),
    ];
  } else {
    body = [
      h('div', { class: 'update-bar-text' },
        h('strong', null, '업데이트를 받지 못했어요'),
        h('span', { class: 'secondary' }, '인터넷 연결을 확인해 주세요.')),
      h('div', { class: 'update-bar-actions' },
        h('button', { class: 'button small', onClick: () => { updateBarHidden = true; renderUpdateBar(); } }, '닫기'),
        h('button', { class: 'button primary small', onClick: checkUpdateNow }, '다시 시도')),
    ];
  }
  document.body.append(h('div', { class: 'update-bar', role: 'status' }, body));
}

function onUpdateStatus(status) {
  updateStatus = status;
  if (status.appVersion) appVersion = status.appVersion;
  // 홈 화면의 "업데이트 확인" 줄 글자만 바꿈 (화면 전체를 다시 그리지 않음)
  document.querySelectorAll('.update-status-text').forEach((el) => { el.textContent = updateStatusText(); });
  if (manualUpdateCheck && (status.state === 'latest' || status.state === 'error')) {
    manualUpdateCheck = false;
    showToast(status.state === 'latest' ? `지금 최신 버전(${appVersion})이에요.` : '업데이트를 확인하지 못했어요. 인터넷 연결을 확인해 주세요.');
  }
  if (status.state === 'downloading' || status.state === 'downloaded') manualUpdateCheck = false;
  renderUpdateBar();
}

function updateSection() {
  return section({ title: '앱 정보' },
    row({
      icon: '⬇️',
      title: `업데이트 확인${appVersion ? ` (현재 ${appVersion})` : ''}`,
      subtitle: h('div', { class: 'secondary update-status-text' }, updateStatusText()),
      onClick: checkUpdateNow,
    }),
  );
}

if (window.updater) {
  window.updater.onStatus(onUpdateStatus);
}

// MARK: - 시작

Promise.all([Store.load(), window.updater?.get().then(onUpdateStatus)]).then(() => {
  render();
  Speaker.prefetchAll(Store.decks().flatMap((deck) => Store.words(deck.id).map((w) => w.term)));
});
