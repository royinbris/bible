import { useEffect, useRef } from 'react';
import { useBible } from '../context/BibleContext';
import { getClip, hasClip, putClip, clearAllClips } from '../lib/offlineAudio';
import { renderTick } from '../lib/debugLog';

// 여러 페이지(매일미사·독서·기도 등)가 각각 이 훅을 쓰고 isSpeaking은 전역 상태라,
// 실제로 재생 중인 인스턴스가 무엇인지 모듈 레벨로 추적한다. 설정(목소리/형식/공간음향)
// 변경 시 이 인스턴스가 실제 재생 주체일 때만 재시작하도록 해, 엉뚱한 페이지(매일미사)가
// 재생되는 버그를 막는다.
let activeTTSInstance = null;
let ttsInstanceSeq = 0;

function clipKey(id, model, reference, spatial) {
  if (spatial) return ['spatial', model, reference, id];
  if (model === 'chatterbox-turbo' && reference) return ['model', model, reference, id];
  return model === 'chatterbox-turbo' ? ['model', model, id] : id;
}

export function useSimpleTTS(items, activePathPrefix = '') {
  const instanceIdRef = useRef(++ttsInstanceSeq);
  const {
    setIsSpeaking,
    setIsPaused,
    setSpeakingVerseId,
    ttsSpeed,
    selectedVoiceURI,
    setTtsHandlers,
    setTtsError,
    isSpeaking,
    isPaused,
    supertonicEnabled,
    supertonicUrl,
    supertonicModel,
    supertonicReference,
    supertonicVoice,
    supertonicFmt,
    supertonicToken,
    supertonicSpatial,
    setOfflineState
  } = useBible();

  const sessionRef = useRef(0);
  const itemsRef = useRef(items);
  const currentIndexRef = useRef(0);
  const selectedVoiceURIRef = useRef(selectedVoiceURI);
  const ttsSpeedRef = useRef(ttsSpeed);
  const wakeLockRef = useRef(null);
  const isSpeakingRef = useRef(isSpeaking);  // restartFromCurrent 핸들러에서 참조
  const isPausedRef = useRef(isPaused);

  // 🎧 Supertonic3 연동
  const supertonicEnabledRef = useRef(supertonicEnabled);
  const supertonicUrlRef = useRef(supertonicUrl);
  const supertonicReferenceRef = useRef(supertonicReference);
  const supertonicModelRef = useRef(supertonicModel);
  const supertonicVoiceRef = useRef(supertonicVoice);
  const supertonicFmtRef = useRef(supertonicFmt);
  const supertonicTokenRef = useRef(supertonicToken);
  const supertonicSpatialRef = useRef(supertonicSpatial);
  const audioRef = useRef(null);           // 재생용 HTMLAudioElement
  const audioCacheRef = useRef({});         // index -> objectURL (프리페치)

  useEffect(() => { supertonicEnabledRef.current = supertonicEnabled; }, [supertonicEnabled]);
  useEffect(() => { supertonicUrlRef.current = supertonicUrl; }, [supertonicUrl]);
  useEffect(() => { supertonicVoiceRef.current = supertonicVoice; }, [supertonicVoice]);
  useEffect(() => { supertonicFmtRef.current = supertonicFmt; }, [supertonicFmt]);
  useEffect(() => { supertonicTokenRef.current = supertonicToken; }, [supertonicToken]);
  useEffect(() => { supertonicSpatialRef.current = supertonicSpatial; }, [supertonicSpatial]);

  const audioUnlockedRef = useRef(false);

  // 오디오 엘리먼트 1회 생성
  useEffect(() => {
    if (typeof Audio !== 'undefined' && !audioRef.current) {
      audioRef.current = new Audio();
      audioRef.current.setAttribute('playsinline', '');
    }
  }, []);

  // iOS 자동재생 정책: 오디오는 반드시 '사용자 제스처' 안에서 한 번 play()로 잠금 해제해야
  // 이후 fetch(await) 뒤의 프로그램적 play()가 허용된다. 재생/이어듣기 탭에서 호출.
  const SILENT_WAV = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
  const unlockAudio = () => {
    if (audioUnlockedRef.current || !audioRef.current) return;
    try {
      const a = audioRef.current;
      a.src = SILENT_WAV;
      const p = a.play();
      if (p && p.then) p.then(() => { audioUnlockedRef.current = true; }).catch(() => {});
      else audioUnlockedRef.current = true;
    } catch (e) { /* ignore */ }
  };

  const useSupertonic = () => supertonicEnabledRef.current && !!supertonicUrlRef.current;

  const synthUrlFor = (text, fmtOverride, model, reference, spatial) => {
    const base = supertonicUrlRef.current.replace(/\/$/, '');
    const v = encodeURIComponent(supertonicVoiceRef.current || 'M1');
    const f = encodeURIComponent(fmtOverride || supertonicFmtRef.current || 'wav');
    const tk = encodeURIComponent(supertonicTokenRef.current || '');
    const sp = spatial ? '&spatial=1' : '&spatial=0';
    const ref = model === 'chatterbox-turbo' && reference ? '&reference=' + encodeURIComponent(reference) : '';
    return `${base}/synth?token=${tk}&voice=${v}&fmt=${f}${sp}&model=${encodeURIComponent(model)}${ref}&text=${encodeURIComponent(text)}`;
  };

  // 오프라인 저장분 우선, 없으면 라이브 생성
  const prefetchSupertonic = (index) => {
    const items2 = itemsRef.current;
    if (index < 0 || index >= items2.length) return;
    if (audioCacheRef.current[index]) return;
    const item = items2[index];
    const text = cleanTextForSpeech(item.text);
    if (!text) { audioCacheRef.current[index] = Promise.resolve(null); return; }
    const model = supertonicModelRef.current;
    const reference = supertonicReferenceRef.current;
    const spatial = supertonicSpatialRef.current;
    audioCacheRef.current[index] = (async () => {
      try {
        const blob = await getClip(clipKey(item.id, model, reference, spatial));        // 다운로드해 둔 게 있으면 그걸 사용(오프라인)
        if (blob) return URL.createObjectURL(blob);
      } catch (e) { /* ignore */ }
      try {
        const r = await fetch(synthUrlFor(text, undefined, model, reference, spatial), { cache: 'no-store' });
        if (!r.ok) return { error: r.status === 401 || r.status === 403 ? 'All4me 인증에 실패했습니다. 설정의 접속 토큰을 확인해 주세요.' : `All4me 음성 생성 실패 (HTTP ${r.status}).` };
        const b = await r.blob();
        return URL.createObjectURL(b);
      } catch { return { error: 'All4me에 연결할 수 없습니다. 맥북의 웹 서버와 Tailscale 연결을 확인해 주세요.' }; }
    })();
  };

  // 오프라인 다운로드: 현재 화면의 모든 절을 순서대로 생성해 IndexedDB에 저장(AAC로 용량 절약)
  const offlineCancelRef = useRef(false);
  const downloadingRef = useRef(false);
  const downloadOffline = async () => {
    if (!useSupertonic()) return;
    const items2 = itemsRef.current.filter(it => cleanTextForSpeech(it.text));
    offlineCancelRef.current = false;
    downloadingRef.current = true;
    const model = supertonicModelRef.current;
    const reference = supertonicReferenceRef.current;
    const spatial = supertonicSpatialRef.current;
    setOfflineState({ status: 'downloading', done: 0, total: items2.length });
    for (let i = 0; i < items2.length; i++) {
      if (offlineCancelRef.current) { downloadingRef.current = false; setOfflineState({ status: 'idle', done: i, total: items2.length }); return; }
      const item = items2[i];
      try {
        if (!(await hasClip(clipKey(item.id, model, reference, spatial)))) {
          const r = await fetch(synthUrlFor(cleanTextForSpeech(item.text), 'aac', model, reference, spatial), { cache: 'no-store' });
          if (r.ok) await putClip(clipKey(item.id, model, reference, spatial), await r.blob());
        }
      } catch (e) { /* 실패 절은 건너뜀(재생 시 라이브로 폴백) */ }
      setOfflineState({ status: 'downloading', done: i + 1, total: items2.length });
    }
    downloadingRef.current = false;
    setOfflineState({ status: 'ready', done: items2.length, total: items2.length });
  };

  const cancelDownloadOffline = () => { offlineCancelRef.current = true; };

  const clearOffline = async () => {
    try { await clearAllClips(); } catch (e) { /* ignore */ }
    setOfflineState({ status: 'idle', done: 0, total: 0 });
  };

  // 슬라이딩 윈도우: 현재(index) 기준 [index-1 ~ index+2]만 캐시에 유지, 나머지는 objectURL 해제
  const pruneSupertonicCache = (index) => {
    const keepFrom = index - 1;
    const keepTo = index + 2;
    Object.keys(audioCacheRef.current).forEach(k => {
      const i = parseInt(k, 10);
      if (i < keepFrom || i > keepTo) {
        const p = audioCacheRef.current[k];
        delete audioCacheRef.current[k];
        Promise.resolve(p).then(u => { if (typeof u === 'string') URL.revokeObjectURL(u); }).catch(() => {});
      }
    });
  };

  const stopSupertonicAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.removeAttribute('src');
    }
  };

  const speakItemSupertonic = async (index, sessionId) => {
    if (sessionId !== sessionRef.current) return;
    if (index < 0 || index >= itemsRef.current.length) { stopSpeech(); return; }

    currentIndexRef.current = index;
    const item = itemsRef.current[index];
    setSpeakingVerseId(item.id);
    const el = document.getElementById(item.id);
    if (el) scrollToActiveVerse(el);

    prefetchSupertonic(index);
    prefetchSupertonic(index + 1);

    const src = await audioCacheRef.current[index];
    if (sessionId !== sessionRef.current) return;
    if (src?.error) {
      stopSpeech();
      setTtsError(src.error);
      return;
    }
    if (!src) {  // 비어 있는 텍스트는 다음 항목으로
      setTimeout(() => { if (sessionId === sessionRef.current) speakItemSupertonic(index + 1, sessionId); }, 150);
      return;
    }
    const audio = audioRef.current;
    audio.src = src;
    audio.playbackRate = ttsSpeedRef.current;
    audio.onended = () => {
      setTimeout(() => {
        if (sessionId === sessionRef.current) speakItemSupertonic(index + 1, sessionId);
      }, item.type === 'subheading' || item.type === 'chapter' ? 400 : 80);
    };
    audio.onerror = () => {
      if (sessionId !== sessionRef.current) return;
      stopSpeech();
      setTtsError('All4me에서 받은 음성을 재생할 수 없습니다. 음성 형식을 바꾸거나 다시 시도해 주세요.');
    };
    try {
      await audio.play();
    } catch (error) {
      // pause/stop can reject a pending play() promise with AbortError. Those
      // requests are expected cancellations, not autoplay or codec failures.
      if (sessionId !== sessionRef.current || isPausedRef.current) return;
      stopSpeech();
      if (error?.name !== 'AbortError') {
        setTtsError('오디오 재생이 차단되었거나 지원되지 않습니다. TTS 버튼을 다시 눌러 주세요.');
      }
      return;
    }
    prefetchSupertonic(index + 1);
    prefetchSupertonic(index + 2);
    pruneSupertonicCache(index);  // 지나간 음원 메모리 해제
  };

  // 프리페치 캐시 비우기 (objectURL 해제)
  const clearSupertonicCache = () => {
    Object.values(audioCacheRef.current).forEach(p => {
      Promise.resolve(p).then(u => { if (typeof u === 'string') URL.revokeObjectURL(u); }).catch(() => {});
    });
    audioCacheRef.current = {};
  };

  // 목소리/형식 변경 시: 캐시 폐기 후 현재 구절부터 새 음원으로 재생성·재생
  useEffect(() => {
    supertonicModelRef.current = supertonicModel;
    supertonicReferenceRef.current = supertonicReference;
    supertonicVoiceRef.current = supertonicVoice;
    supertonicFmtRef.current = supertonicFmt;
    supertonicSpatialRef.current = supertonicSpatial;
    if (!useSupertonic()) return;
    clearSupertonicCache();
    // 재생 중이고, 이 인스턴스가 실제 재생 주체일 때만 현재 구절부터 새 설정으로 재시작한다.
    // (전역 isSpeaking만 보면 다른 페이지 인스턴스가 엉뚱하게 자기 콘텐츠를 읽는 버그가 생김)
    if (isSpeakingRef.current && activeTTSInstance === instanceIdRef.current) {
      stopSupertonicAudio();
      sessionRef.current += 1;
      setIsPaused(false);
      speakItemSupertonic(currentIndexRef.current, sessionRef.current);
    }
  }, [supertonicModel, supertonicReference, supertonicVoice, supertonicFmt, supertonicSpatial]);

  // Sync latest items
  useEffect(() => {
    renderTick('tts-items-effect');
    itemsRef.current = items;
    // 장(章)이 바뀌면 오프라인 저장 상태 초기화(다운로드 중이 아닐 때만)
    if (!downloadingRef.current) setOfflineState({ status: 'idle', done: 0, total: 0 });
  }, [items]);

  // Sync latest properties to avoid re-triggering main mount effect
  useEffect(() => {
    selectedVoiceURIRef.current = selectedVoiceURI;
  }, [selectedVoiceURI]);

  useEffect(() => { isSpeakingRef.current = isSpeaking; }, [isSpeaking]);
  useEffect(() => { isPausedRef.current = isPaused; }, [isPaused]);

  useEffect(() => {
    ttsSpeedRef.current = ttsSpeed;
    // Supertonic 재생 중이면 배속 즉시 반영
    if (audioRef.current) audioRef.current.playbackRate = ttsSpeed;
  }, [ttsSpeed]);

  const requestWakeLock = async () => {
    try {
      if ('wakeLock' in navigator && !wakeLockRef.current) {
        wakeLockRef.current = await navigator.wakeLock.request('screen');
        console.log('TTS: Screen Wake Lock acquired.');
      }
    } catch (err) {
      console.warn(`TTS: Screen Wake Lock failed: ${err.message}`);
    }
  };

  const releaseWakeLock = async () => {
    try {
      if (wakeLockRef.current) {
        await wakeLockRef.current.release();
        wakeLockRef.current = null;
        console.log('TTS: Screen Wake Lock released.');
      }
    } catch (err) {
      console.warn(`TTS: Screen Wake Lock release failed: ${err.message}`);
    }
  };

  // Manage Screen Wake Lock based on speaking status
  useEffect(() => {
    if (isSpeaking && !isPaused) {
      requestWakeLock();
    } else {
      releaseWakeLock();
    }
    return () => {
      releaseWakeLock();
    };
  }, [isSpeaking, isPaused]);

  // Clean raw bible text for comfortable TTS listening
  const cleanTextForSpeech = (text) => {
    if (!text) return '';
    // Strip verse number, e.g. [1], 1절, 14:
    let clean = text.replace(/^(?:\[|\()?(?:(?:[0-9]+)(?:\s*:\s*|\s*장\s*))?([0-9]+)(?:\]|\)|\.|절)?\s*/, '');
    // Strip reference lists and brackets: e.g. [[마태 5,3]], (루카 6,20)
    clean = clean.replace(/\[\[.*?\]\]/g, '').replace(/\(.*?\)/g, '');
    // Strip markup symbols
    clean = clean.replace(/[#$\*]/g, '');
    return clean.trim();
  };
  
  // Smart Viewport-Aware Scroll to avoid sudden jumps when starting and keep reading focused
  const scrollToActiveVerse = (el) => {
    if (!el) return;

    const rect = el.getBoundingClientRect();
    const viewportHeight = window.innerHeight;
    const centerLine = viewportHeight / 2;

    // Find top boundary (below sticky header)
    const headerEl = document.querySelector('.reader-header-v2') || document.querySelector('.home-header');
    const topBoundary = headerEl ? headerEl.getBoundingClientRect().bottom : 80;

    // 1. If the element is hidden or partially hidden above the top boundary, scroll it to the top!
    if (rect.top < topBoundary) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
      
      // Fine-tune offset to prevent sticky header overlap
      setTimeout(() => {
        const updatedRect = el.getBoundingClientRect();
        if (updatedRect.top < topBoundary) {
          const scrollEl = document.getElementById('page-scroll');
          if (scrollEl) scrollEl.scrollBy({ top: updatedRect.top - topBoundary - 10, behavior: 'smooth' });
        }
      }, 200);
      return;
    }

    // 2. If the element's center or bottom is below the middle of the screen, scroll it to the center!
    const elementCenter = rect.top + rect.height / 2;
    if (elementCenter > centerLine) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }

    // 3. Otherwise (it is fully visible between topBoundary and centerLine), do NOT scroll! Let the highlight move down naturally.
  };

  const findItemIndexBelowTopBar = () => {
    const headerEl = document.querySelector('.reader-header-v2');
    const topBoundary = headerEl ? headerEl.getBoundingClientRect().bottom : 80;
    
    for (let i = 0; i < itemsRef.current.length; i++) {
      const item = itemsRef.current[i];
      const el = document.getElementById(item.id);
      if (el) {
        const rect = el.getBoundingClientRect();
        // If bottom coordinate of the element is below the sticky header boundary and the element actually has height!
        if (rect.height > 0 && rect.bottom > topBoundary + 5) {
          return i;
        }
      }
    }
    return 0;
  };

  const speakItem = (index, sessionId) => {
    // If session has changed, abort immediately (prevents duplicate playback overlapping threads)
    if (sessionId !== sessionRef.current) return;

    // 🎧 Supertonic3 엔진 사용 시 별도 경로
    if (useSupertonic()) {
      window.speechSynthesis.cancel();
      speakItemSupertonic(index, sessionId);
      return;
    }

    if (index < 0 || index >= itemsRef.current.length) {
      stopSpeech();
      return;
    }

    currentIndexRef.current = index;
    const item = itemsRef.current[index];
    setSpeakingVerseId(item.id);

    // Smooth smart auto-scroll tracking
    const el = document.getElementById(item.id);
    if (el) {
      scrollToActiveVerse(el);
    }

    // Crucial Web Speech API fix: resume before cancel resets any browser-level pause lockups!
    window.speechSynthesis.resume();
    window.speechSynthesis.cancel();

    let textToSpeak = cleanTextForSpeech(item.text);
    if (item.type === 'subheading' || item.type === 'chapter') {
      textToSpeak += '.'; // Give subheading & chapter titles a natural breathing pause at the end
    }

    const targetLang = item.lang || 'ko';
    const utterance = new SpeechSynthesisUtterance(textToSpeak);
    utterance.lang = targetLang === 'en' ? 'en-US' : 'ko-KR';
    utterance.rate = ttsSpeedRef.current;
    utterance.volume = 1.0;

    // Fetch and bind voice
    const voices = window.speechSynthesis.getVoices();
    
    if (targetLang === 'en') {
      const englishVoices = voices.filter(v => v.lang.startsWith('en'));
      if (englishVoices.length > 0) {
        const premiumEn = englishVoices.find(v => v.name.includes('Premium') || v.name.includes('Enhanced') || v.name.includes('Samantha') || v.name.includes('Siri') || v.name.includes('Daniel'));
        utterance.voice = premiumEn || englishVoices[0];
      }
    } else {
      const matchedVoice = voices.find(v => v.voiceURI === selectedVoiceURIRef.current);
      if (matchedVoice) {
        utterance.voice = matchedVoice;
      } else {
        const koreanVoices = voices.filter(v => v.lang.startsWith('ko'));
        if (koreanVoices.length > 0) {
          const premiumKo = koreanVoices.find(v => v.name.includes('Premium') || v.name.includes('Enhanced') || v.name.includes('Yuna') || v.name.includes('Siri'));
          utterance.voice = premiumKo || koreanVoices[0];
        }
      }
    }

    utterance.onend = () => {
      // Small delay before reading next item to keep audio buffers relaxed
      setTimeout(() => {
        if (sessionId === sessionRef.current) {
          speakItem(index + 1, sessionId);
        }
      }, item.type === 'subheading' || item.type === 'chapter' ? 500 : 100);
    };

    utterance.onerror = (e) => {
      console.warn('SpeechSynthesisUtterance error, auto skipping to prevent freeze:', e);
      setTimeout(() => {
        if (sessionId === sessionRef.current) {
          speakItem(index + 1, sessionId);
        }
      }, 100);
    };

    // Micro-delay timeout trick to prevent iOS speech queue locks
    setTimeout(() => {
      if (sessionId === sessionRef.current) {
        window.speechSynthesis.speak(utterance);
      }
    }, 50);
  };

  const playSpeech = () => {
    setTtsError('');
    if (useSupertonic()) unlockAudio();  // iOS 오디오 잠금 해제 (제스처 내)
    activeTTSInstance = instanceIdRef.current;   // 이 인스턴스가 실제 재생 주체
    sessionRef.current += 1;
    const sessionId = sessionRef.current;
    setIsSpeaking(true);
    isPausedRef.current = false;
    setIsPaused(false);
    
    // Find the item right below the top bar dynamically to start reading from there!
    const startIndex = findItemIndexBelowTopBar();
    currentIndexRef.current = startIndex;
    
    if (startIndex >= 0 && startIndex < itemsRef.current.length) {
      const item = itemsRef.current[startIndex];
      setSpeakingVerseId(item.id);
      requestWakeLock();
      speakItem(startIndex, sessionId);
      
      // Smoothly scroll the highlighted starting verse based on intelligent viewport check
      setTimeout(() => {
        const el = document.getElementById(item.id);
        if (el) {
          scrollToActiveVerse(el);
        }
      }, 50);
    }
  };

  const stopSpeech = () => {
    sessionRef.current += 1;
    isPausedRef.current = false;
    window.speechSynthesis.cancel();
    stopSupertonicAudio();
    // 프리페치 캐시 정리 (objectURL 해제)
    Object.values(audioCacheRef.current).forEach(p => {
      Promise.resolve(p).then(u => { if (typeof u === 'string') URL.revokeObjectURL(u); }).catch(() => {});
    });
    audioCacheRef.current = {};
    setIsSpeaking(false);
    setIsPaused(false);
    setTtsError('');
    setSpeakingVerseId(null);
    currentIndexRef.current = 0;
    if (activeTTSInstance === instanceIdRef.current) activeTTSInstance = null;
  };

  // 앱 진입/이탈 시 남은 음원(Blob) 즉시 해제 — 메모리 누수 방지
  useEffect(() => {
    clearSupertonicCache();  // 마운트 시 혹시 남은 것 정리
    const onUnload = () => {
      stopSupertonicAudio();
      clearSupertonicCache();
    };
    window.addEventListener('pagehide', onUnload);
    window.addEventListener('beforeunload', onUnload);
    return () => {
      window.removeEventListener('pagehide', onUnload);
      window.removeEventListener('beforeunload', onUnload);
      onUnload();
    };
  }, []);

  // iOS Safari empty-voices wakeup cache generator
  useEffect(() => {
    const wakeupVoices = () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.getVoices();
      }
    };
    wakeupVoices();
    if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.speechSynthesis.onvoiceschanged !== undefined) {
      window.speechSynthesis.onvoiceschanged = wakeupVoices;
    }
  }, []);

  // Handle page visibility change (switching browser tabs, locking screen, hiding app)
  useEffect(() => {
    const handleVisibilityChange = () => {
      if (document.hidden) {
        // Do NOT pause TTS programmatically to allow background listening on Mac, Windows, and compatible tablets!
        releaseWakeLock();
      } else {
        // Re-acquire Wake Lock when tab becomes visible again and we are playing
        if (isSpeaking && !isPaused) {
          requestWakeLock();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isSpeaking, isPaused]);

  // Sync hook handlers to global state so persistent bottom bar can invoke them
  useEffect(() => {
    // 현재 브라우저 경로가 활성 조건과 맞지 않으면 전역 핸들러 등록을 생략
    if (activePathPrefix && !window.location.pathname.startsWith(activePathPrefix)) {
      return;
    }
    setTtsHandlers({
      play: playSpeech,
      stop: stopSpeech,
      pause: () => {
        isPausedRef.current = true;
        if (useSupertonic()) {
          if (audioRef.current) audioRef.current.pause();
        } else {
          window.speechSynthesis.pause();
        }
        setIsPaused(true);
        releaseWakeLock();
      },
      resume: () => {
        isPausedRef.current = false;
        if (useSupertonic()) {
          unlockAudio();
          const audio = audioRef.current;
          // 일시정지된 현재 클립이 남아있으면 이어서, 없으면 현재 항목부터 시작
          if (audio && audio.src && audio.currentTime > 0 && !audio.ended) {
            setIsPaused(false);
            requestWakeLock();
            audio.play().catch(() => {});
          } else {
            sessionRef.current += 1;
            setIsPaused(false);
            speakItem(currentIndexRef.current, sessionRef.current);
          }
          return;
        }
        // If there is no active speech utterance in the browser (due to initial pre-load or cancellation),
        // start speaking from the currently highlighted index!
        if (!window.speechSynthesis.speaking) {
          sessionRef.current += 1;
          setIsPaused(false);
          speakItem(currentIndexRef.current, sessionRef.current);
        } else {
          window.speechSynthesis.resume();
          setIsPaused(false);
          requestWakeLock();
        }
      },
      next: () => {
        if (useSupertonic()) unlockAudio();
        sessionRef.current += 1;
        setIsPaused(false); // Reset pause state
        window.speechSynthesis.resume(); // Unblock the browser engine!
        stopSupertonicAudio();
        const nextIndex = Math.min(itemsRef.current.length - 1, currentIndexRef.current + 1);
        speakItem(nextIndex, sessionRef.current);
      },
      prev: () => {
        if (useSupertonic()) unlockAudio();
        sessionRef.current += 1;
        setIsPaused(false); // Reset pause state
        window.speechSynthesis.resume(); // Unblock the browser engine!
        stopSupertonicAudio();
        const prevIndex = Math.max(0, currentIndexRef.current - 1);
        speakItem(prevIndex, sessionRef.current);
      },
      restartFromCurrent: () => {
        const sid = sessionRef.current + 1;
        sessionRef.current = sid;
        window.speechSynthesis.resume();
        window.speechSynthesis.cancel();
        stopSupertonicAudio();
        setTimeout(() => speakItem(currentIndexRef.current, sid), 50);
      },
      // 오프라인 다운로드 제어
      downloadOffline,
      cancelDownloadOffline,
      clearOffline
    });
  }, [items, isSpeaking, isPaused, activePathPrefix]);

  // Cleanup: unmount terminates current audio immediately to prevent lingering voice leaks
  useEffect(() => {
    return () => {
      setTtsHandlers(prev => {
        if (prev.play === playSpeech) {
          return {};
        }
        return prev;
      });
      sessionRef.current += 1; // Increment session ID immediately to invalidate all pending timers!
      const wasSpeaking = window.speechSynthesis.speaking;
      window.speechSynthesis.cancel();
      
      // If we were speaking, transition to paused state so that the bottom controller remains visible and ready when we return!
      if (wasSpeaking) {
        setIsSpeaking(true);
        setIsPaused(true);
      } else {
        setIsSpeaking(false);
        setIsPaused(false);
      }
      setSpeakingVerseId(null);
    };
  }, []);

  return {
    play: playSpeech,
    stop: stopSpeech
  };
}
