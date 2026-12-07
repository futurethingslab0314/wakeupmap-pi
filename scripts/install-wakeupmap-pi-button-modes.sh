#!/usr/bin/env bash
set -euo pipefail
if [[ $# -gt 0 ]]; then echo "Run without arguments; installs in ~/wakeupmap-pi." >&2; exit 2; fi
package_dir=$(mktemp -d)
trap 'rm -rf -- "$package_dir"' EXIT
cat > "$package_dir/photo_dial.py" <<'WAKEUP_SCRIPT_EOF'
"""Read MCP3008 CH0 and pass its position to the kiosk page."""
import atexit
import json
import os
import threading
import time
from pathlib import Path


def _document_source(layout, source):
    return "window.wakeupPhotoDialInitialLayout = " + json.dumps(layout) + ";\n" + source


def _register_document(driver, layout, source):
    if not getattr(driver, "_wakeup_photo_dial_registered", False):
        driver.execute_cdp_cmd(
            "Page.addScriptToEvaluateOnNewDocument",
            {"source": _document_source(layout, source)},
        )
        driver._wakeup_photo_dial_registered = True


def prepare_subtitle_layout(controller):
    """Set the document-start layout before the controller visits the kiosk."""
    if os.getenv("WAKEUPMAP_PI_STORY_LAYOUT") != "subtitles" or os.getenv("WAKEUPMAP_PHOTO_DIAL") != "1":
        return
    driver = getattr(controller, "driver", None)
    if driver is None:
        return
    try:
        source = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
        _register_document(driver, "subtitles", source)
    except Exception as error:
        controller.logger.warning("未能在網頁載入前套用字幕版：%s", type(error).__name__)


def stable_dial_sample(raw, previous):
    # Keep a stable reference across both movement updates and idle polls.
    # Separate endpoint entry and exit thresholds avoid flickering at either stop.
    if raw <= 5 or (previous == 0 and raw <= 12):
        return 0
    if raw >= 1018 or (previous == 1023 and raw >= 1011):
        return 1023
    if previous is not None and abs(raw - previous) < 12:
        return previous
    return raw


class PhotoDial:
    def __init__(self, reverse=False, layout="classic"):
        import spidev

        self.reverse = reverse
        self.layout = layout
        self.narration = None
        self.active_event = None
        self.worker = None
        self.script = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
        self.spi = spidev.SpiDev()
        self.spi.open(0, 0)
        self.spi.mode = 0
        self.spi.max_speed_hz = 500_000
        atexit.register(self.spi.close)
        self.stable_raw = None
        self.last_value = None
        self.last_sent = 0
        self.driver = None

    def tick(self, driver):
        if driver is not self.driver:
            _register_document(driver, self.layout, self.script)
            self.driver = driver
        samples = []
        for _ in range(5):
            _, high, low = self.spi.xfer2([1, 0x80, 0])
            samples.append(((high & 3) << 8) | low)
        self.stable_raw = stable_dial_sample(sorted(samples)[2], self.stable_raw)
        value = self.stable_raw / 1023
        if self.reverse:
            value = 1 - value
        now = time.monotonic()
        if value == self.last_value and now - self.last_sent < 0.25:
            return
        ready = driver.execute_script(
            "return typeof window.wakeupPhotoDial === 'function' && window.wakeupPhotoDial(arguments[0], arguments[1]);",
            value, self.layout,
        )
        if not ready:
            driver.execute_script(_document_source(self.layout, self.script))
            ready = driver.execute_script("return window.wakeupPhotoDial?.(arguments[0], arguments[1]);", value, self.layout)
        self.last_value, self.last_sent = value, now
        if isinstance(ready, dict):
            self.active_event = ready.get("activeEvent")
            if ready.get("narration"):
                self.narration = ready["narration"]

    def play_pending(self, app, driver):
        if not self.narration or getattr(app, "is_processing_button", False):
            return
        if self.worker and self.worker.is_alive():
            return
        request, self.narration = self.narration, None
        if not getattr(app, "audio_manager", None):
            return
        self.worker = threading.Thread(
            target=self._narrate, args=(app, driver, request), daemon=True,
        )
        self.worker.start()

    def _narrate(self, app, driver, request):
        event_id = request["id"]

        def cue(text):
            return driver.execute_script(
                "return window.wakeupSubtitleCue?.(arguments[0], arguments[1]);",
                event_id, text,
            )

        try:
            if not cue(None):
                return
            manager = app.audio_manager
            audio = []
            synthesize = getattr(manager, "_generate_audio_openai_direct", None)
            for clip in request["clips"]:
                if self.active_event != event_id or not app.running:
                    return
                text, language = clip["text"], clip["language"]
                file = (synthesize(text, language) if synthesize else None) or manager._generate_audio(text, language)
                if not file:
                    app.logger.warning("故事字幕：有語音片段未能準備")
                    return
                audio.append(file)
            for clip, file in zip(request["clips"], audio):
                if not app.running or not cue(clip["text"]):
                    return
                if not self._play_sentence(app, manager, file, event_id):
                    return
        except Exception as error:
            app.logger.warning("故事字幕播放失敗：%s", type(error).__name__)
        finally:
            try:
                cue(request["ending"])
            except Exception:
                pass


    def _play_sentence(self, app, manager, file, event_id):
        try:
            import pygame
        except ImportError:
            return manager.play_audio_file_direct(file)
        if not pygame.mixer.get_init():
            return manager.play_audio_file_direct(file)
        music = pygame.mixer.music
        if music.get_busy():
            return False
        music.load(str(file))
        music.play()
        while music.get_busy():
            if self.active_event != event_id or not app.running or getattr(app, "is_processing_button", False):
                music.stop()
                return False
            time.sleep(0.05)
        return True


def configure_button_modes(handler):
    if hasattr(handler, "long_press_time"):
        handler.long_press_time = 2.0


def prepare_button_intent(app):
    driver = getattr(app.web_controller, "driver", None)
    if driver is None:
        return False
    try:
        return bool(driver.execute_script("""
            if (typeof window.wakeupButtonProgress !== 'function') return false;
            window.wakeupNextButtonIntent = arguments[0];
            return true;
        """, getattr(app, "_wakeup_button_intent", "peek")))
    except Exception as error:
        app.logger.warning("按鈕模式確認失敗：%s", type(error).__name__)
        return False


def handle_wake_hold(app):
    if getattr(app, "is_processing_button", False):
        return True
    app._wakeup_button_intent = "wake"
    try:
        if not prepare_button_intent(app):
            return False
        app._handle_short_press()
        return True
    finally:
        app._wakeup_button_intent = "peek"


def poll_button_progress(app):
    handler = getattr(app, "button_handler", None)
    driver = getattr(app.web_controller, "driver", None)
    if not driver or not handler:
        return
    if getattr(handler, "is_pressed", False) and not getattr(app, "is_processing_button", False):
        duration = time.time() - getattr(handler, "press_start_time", time.time())
        progress = min(1, max(0, duration / 2))
        if progress < 0.08 or progress == getattr(app, "_last_wakeup_hold_progress", None):
            return
    elif getattr(app, "_last_wakeup_hold_progress", None) is not None:
        progress = None
    else:
        return
    try:
        driver.execute_script("window.wakeupButtonProgress?.(arguments[0]);", progress)
        app._last_wakeup_hold_progress = progress
    except Exception:
        app._last_wakeup_hold_progress = None


def subtitle_owns_press(app, result):
    """Keep the original playback unless a wake result was reused or subtitles own it."""
    driver = getattr(app.web_controller, "driver", None)
    if driver:
        try:
            if driver.execute_script("return window.wakeupSteadyResult === true;"):
                return True
        except Exception:
            pass
    if os.getenv("WAKEUPMAP_PI_STORY_LAYOUT") != "subtitles":
        return False
    driver = getattr(app.web_controller, "driver", None)
    if not driver:
        return False
    try:
        return bool(driver.execute_script(
            "return window.wakeupSubtitleOwnsPress?.(arguments[0]) === true;",
            bool(isinstance(result, dict) and result.get("journey")),
        ))
    except Exception as error:
        app.logger.warning("字幕朗讀確認失敗：%s", type(error).__name__)
        return False


def poll(app):
    """Called by the existing main loop; failures leave the button flow running."""
    import os

    if os.getenv("WAKEUPMAP_PHOTO_DIAL") != "1":
        return
    driver = getattr(app.web_controller, "driver", None)
    if not driver or time.monotonic() < getattr(app, "_photo_dial_retry", 0):
        return
    try:
        if not hasattr(app, "_photo_dial"):
            app._photo_dial = PhotoDial(
                os.getenv("WAKEUPMAP_PHOTO_DIAL_REVERSE") == "1",
                os.getenv("WAKEUPMAP_PI_STORY_LAYOUT", "classic"),
            )
            app.logger.info("照片旋鈕：MCP3008 CH0 已啟用")
        app._photo_dial.tick(driver)
        app._photo_dial.play_pending(app, driver)
    except Exception as error:
        app._photo_dial_retry = time.monotonic() + 5
        app.logger.warning("照片旋鈕暫停，5 秒後重試：%s", type(error).__name__)
WAKEUP_SCRIPT_EOF
cat > "$package_dir/photo_dial.js" <<'WAKEUP_SCRIPT_EOF'
(() => {
    if (window.wakeupPhotoDial) return;
    let selected, map, markerLayer, wrapped, overlay, canvas, picture, shownUrl;
    let waitingKey, waitingMarker, waitingAnimation;
    let position = 0;
    let hasPosition = false;
    let lastCamera;
    let layout = window.wakeupPhotoDialInitialLayout === 'subtitles' ? 'subtitles' : 'classic';
    let hud, bubbleGreeting, bubbleDateCity, bubbleFlag, bubbleCountry, bubbleDetail, bubbleLandmark, subtitle, narration, subtitlePressId;
    let displayedId, subtitleText, greetingBubble, greetingMap, greetingEventId;
    const legacyPanelRule = 'html.wakeup-subtitles #resultState .result-info-panel'
        + '{opacity:0!important;pointer-events:none!important}';

    function applyDocumentLayout() {
        const root = document.documentElement;
        if (!root) return false;
        if (layout === 'subtitles' && !document.getElementById('wakeup-early-layout')) {
            const early = document.createElement('style');
            early.id = 'wakeup-early-layout';
            early.textContent = legacyPanelRule;
            root.append(early);
        }
        root.classList.toggle('wakeup-subtitles', layout === 'subtitles');
        return true;
    }

    if (!applyDocumentLayout()) {
        const observer = new MutationObserver(() => {
            if (applyDocumentLayout()) observer.disconnect();
        });
        observer.observe(document, {childList: true});
    }

    const sentenceSegments = new Intl.Segmenter('zh-Hant', {granularity: 'sentence'});

    function sentences(story) {
        return Array.from(sentenceSegments.segment(story || ''), ({segment}) => segment.trim()).filter(Boolean);
    }

    function endingFor(event) {
        return event?.closingLine || sentences(event?.story).at(-1) || '';
    }

    function queueNarration(event) {
        const ending = endingFor(event);
        const story = event?.story?.trim() || '';
        if (!ending || !story) return;
        const body = story.endsWith(ending) ? story.slice(0, -ending.length) : story;
        const lines = [...sentences(body), ending];
        const clips = lines.map(text => ({text, language: 'zh-TW'}));
        const greeting = event.localGreeting?.trim();
        if (greeting && clips[0].text !== greeting) {
            clips.unshift({text: greeting, language: event.greetingLanguage || 'zh-TW'});
        }
        narration = {id: event.id, clips, ending};
        subtitlePressId = event.id;
        displayedId = event.id;
        subtitleText = '';
        return true;
    }

    function setupHud() {
        const css = document.createElement('style');
        css.textContent = `
            #wakeup-subtitle-hud { display: none; }
            html.wakeup-subtitles:has(#resultState.active):not(:has(#loadingState.active)) #wakeup-subtitle-hud {
                position: fixed; inset: 0; z-index: 10010; display: block; pointer-events: none;
                font-family: inherit; color: white;
            }
            #wakeup-map-greeting { display: none; }
            html.wakeup-subtitles:has(#resultState.active):not(:has(#loadingState.active))
            #wakeup-map-greeting[data-visible="true"] {
                display: block; position: fixed; z-index: 9998; pointer-events: none;
                transform: translate(-50%, calc(-100% - 14px));
                background: #fff; color: #142019; border: 1px solid #243b29;
                border-top: 3px solid #00ec41; border-radius: 7px;
                padding: .43em .72em; max-width: min(75vw, 26rem);
                font-size: clamp(14px, 1.95vw, 27px); font-weight: 600; line-height: 1.36;
                text-align: center; overflow-wrap: anywhere; box-shadow: 0 4px 15px #0003;
            }
            #wakeup-map-greeting::after {
                content: ''; position: absolute; left: var(--tip, 50%); top: 100%;
                transform: translateX(-50%); border: 8px solid transparent; border-top-color: #fff;
            }
            #wakeup-map-greeting[data-below="true"] { transform: translate(-50%, 14px); }
            #wakeup-map-greeting[data-below="true"]::after {
                top: auto; bottom: 100%; border-top-color: transparent; border-bottom-color: #00ec41;
            }
            #wakeup-map-greeting .wakeup-map-welcome {
                font-size: 1.22em; font-weight: 750; color: #144a29; margin-bottom: .16em;
            }
            #wakeup-map-greeting .wakeup-map-country { margin-inline-start: .24em; }
            #wakeup-map-greeting img { width: 1.2em; height: .9em; object-fit: contain; vertical-align: -.04em; margin-inline-end: .24em; }
            #wakeup-map-greeting .wakeup-map-detail { margin-top: .15em; }
            #wakeup-map-greeting .wakeup-map-landmark { margin-top: .15em; color: #335845; font-size: .92em; }
            #wakeup-map-greeting .wakeup-map-welcome:empty,
            #wakeup-map-greeting .wakeup-map-detail:empty,
            #wakeup-map-greeting .wakeup-map-landmark:empty { display: none; }
            #wakeup-subtitle-hud .wakeup-caption-line {
                position: absolute; bottom: clamp(18px, 5vh, 56px); left: 50%; transform: translateX(-50%);
                width: max-content; max-width: 86vw; text-align: center;
                border-radius: 7px; padding: .45em .8em; box-sizing: border-box;
                background: rgba(9, 20, 15, .85); font-size: clamp(19px, 3.2vw, 42px);
                font-weight: 550; line-height: 1.42; text-wrap: balance;
            }
            #wakeup-subtitle-hud .wakeup-caption-line:empty { display: none; }
        `;
        hud = document.createElement('div');
        hud.id = 'wakeup-subtitle-hud';
        greetingBubble = document.createElement('div');
        greetingBubble.id = 'wakeup-map-greeting';
        bubbleGreeting = document.createElement('div');
        bubbleGreeting.className = 'wakeup-map-welcome';
        bubbleGreeting.dir = 'auto';
        const metadata = document.createElement('div');
        bubbleDateCity = document.createElement('span');
        const country = document.createElement('span');
        country.className = 'wakeup-map-country';
        bubbleCountry = document.createElement('span');
        bubbleFlag = document.createElement('img');
        bubbleFlag.alt = '';
        bubbleFlag.hidden = true;
        bubbleFlag.addEventListener('error', () => { bubbleFlag.hidden = true; });
        country.append('(', bubbleFlag, bubbleCountry, ')');
        metadata.append(bubbleDateCity, country);
        bubbleDetail = document.createElement('div');
        bubbleDetail.className = 'wakeup-map-detail';
        bubbleLandmark = document.createElement('div');
        bubbleLandmark.className = 'wakeup-map-landmark';
        bubbleLandmark.dir = 'auto';
        greetingBubble.append(bubbleGreeting, metadata, bubbleDetail, bubbleLandmark);
        subtitle = document.createElement('div');
        subtitle.className = 'wakeup-caption-line';
        subtitle.setAttribute('aria-live', 'off');
        hud.append(subtitle);
        document.body.append(css, greetingBubble, hud);
    }

    function updateHud() {
        if (layout !== 'subtitles') return;
        if (!hud) setupHud();
        const text = id => document.getElementById(id)?.textContent.trim() || '';
        const currentId = selected?.id || window.currentCityData?.id || null;
        if (displayedId !== currentId || subtitleText === undefined) {
            displayedId = currentId;
            subtitleText = endingFor(selected) || sentences(text('storyText')).at(-1) || '';
        }
        if (subtitle.textContent !== subtitleText) subtitle.textContent = subtitleText;
    }
    let arrival = null;
    let frame = 0;
    const images = new Map();

    function selectedMap() {
        return map || (typeof mainInteractiveMap === 'undefined' ? null : mainInteractiveMap);
    }

    function updateMapGreeting() {
        if (!greetingBubble) return;
        const currentMap = selectedMap();
        const wake = window.currentCityData;
        const coordinate = selected?.point || [wake?.latitude, wake?.longitude];
        if (layout !== 'subtitles' || window.currentState !== 'result' ||
            !coordinate.every(Number.isFinite) || !currentMap) {
            greetingBubble.dataset.visible = 'false';
            return;
        }
        const point = currentMap.latLngToContainerPoint(coordinate);
        const rect = currentMap.getContainer().getBoundingClientRect();
        const x = rect.left + point.x, y = rect.top + point.y;
        if (x < 0 || x > window.innerWidth || y < 0 || y > window.innerHeight) {
            greetingBubble.dataset.visible = 'false';
            return;
        }
        const text = id => document.getElementById(id)?.textContent.trim() || '';
        const id = selected?.id || wake?.id || coordinate.join(',');
        if (greetingEventId !== id) {
            greetingEventId = id;
            currentMap.closePopup?.();
        }
        const write = (element, value) => {
            if (element.textContent !== value) element.textContent = value;
        };
        const greeting = selected ? (selected.localGreeting || '') : text('localGreeting');
        write(bubbleGreeting, greeting.trim());
        bubbleGreeting.lang = selected?.greetingLanguage || '';
        const date = (selected?.localDate || text('wakeupDate')).replaceAll('-', '/')
            .replace(/^(\d{4})\/(\d{1,2})\/(\d{1,2}).*$/, (_, year, month, day) =>
                [year, month.padStart(2, '0'), day.padStart(2, '0')].join('/'));
        write(bubbleDateCity, [date, text('cityName') && '於' + text('cityName')].filter(Boolean).join(' '));
        write(bubbleCountry, text('countryName'));
        bubbleCountry.parentElement.hidden = !bubbleCountry.textContent;
        write(bubbleDetail, [selected?.localTime, selected?.title].filter(Boolean).join(' '));
        write(bubbleLandmark, selected?.place?.trim() || '');

        const originalFlag = document.getElementById('countryFlag');
        const flag = originalFlag?.getAttribute('src');
        if (!flag || originalFlag.style.display === 'none') {
            bubbleFlag.hidden = true;
        } else if (bubbleFlag.getAttribute('src') !== flag) {
            bubbleFlag.hidden = false;
            bubbleFlag.src = flag;
        }

        greetingBubble.dataset.visible = 'true';
        const halfWidth = greetingBubble.offsetWidth / 2;
        const left = Math.max(halfWidth + 10, Math.min(window.innerWidth - halfWidth - 10, x));
        greetingBubble.dataset.below = String(y < greetingBubble.offsetHeight + 22);
        greetingBubble.style.left = left + 'px';
        greetingBubble.style.top = y + 'px';
        greetingBubble.style.setProperty('--tip', (halfWidth + x - left) + 'px');
    }

    function followGreetingMap() {
        const currentMap = selectedMap();
        if (greetingMap === currentMap) return;
        greetingMap?.off?.('move zoom resize', updateMapGreeting);
        greetingMap = currentMap;
        greetingEventId = null;
        greetingMap?.on?.('move zoom resize', updateMapGreeting);
    }

    function installHook() {
        const draw = window.drawJourneyNodes;
        if (typeof draw !== 'function' || draw === wrapped) return;
        wrapped = function (journeyMap, layer, events, presses, options) {
            if (!options?.activeId || typeof options.onSelect !== 'function') {
                return draw.apply(this, arguments);
            }
            if (map !== journeyMap || selected?.id !== options.activeId || options.openActive) lastCamera = null;
            map = journeyMap;
            markerLayer = layer;
            selected = events.find(event => event.id === options.activeId);
            const onSelect = options.onSelect;
            const result = draw.call(this, journeyMap, layer, events, presses, {
                ...options,
                onSelect(id) {
                    narration = null;
                    displayedId = undefined;
                    const result = onSelect.apply(this, arguments);
                    selected = events.find(event => event.id === id);
                    paint();
                    return result;
                },
            });
            if (layout === 'subtitles' && options.revealActive) queueNarration(selected);
            paint();
            return result;
        };
        window.drawJourneyNodes = wrapped;
    }

    async function imageFor(userName, eventId, recordId) {
        for (let attempt = 0; attempt < 15; attempt++) {
            const response = await fetch('/api/journey', {
                method: 'POST',
                cache: 'no-store',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({userName, eventId, recordId, action: 'event-image'}),
                signal: AbortSignal.timeout(185000),
            });
            if (response.status === 202) {
                await new Promise(resolve => setTimeout(resolve, 3000));
                continue;
            }
            if (!response.ok) throw Error('HTTP ' + response.status);
            const {imageUrl} = await response.json();
            if (!imageUrl) throw Error('No event image URL');
            const image = new Image();
            image.src = imageUrl;
            await image.decode();
            return image;
        }
        throw Error('Event image still pending');
    }

    async function breakfastFor(pageId) {
        for (let attempt = 0; attempt < 16; attempt++) {
            const response = await fetch('/api/shared-awakening-image', {
                method: 'POST',
                cache: 'no-store',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({pageId, awakeningRecord: true}),
                signal: AbortSignal.timeout(185000),
            });
            const payload = await response.json();
            if (!response.ok && !payload.pending) throw Error('Breakfast image HTTP ' + response.status);
            if (payload.imageUrl) {
                const image = new Image();
                image.src = payload.imageUrl;
                await image.decode();
                return image;
            }
            await new Promise(resolve => setTimeout(resolve, 4000));
        }
        throw Error('Breakfast image still pending');
    }

    function buildOverlay() {
        overlay = document.createElement('div');
        overlay.id = 'wakeup-photo-dial-overlay';
        Object.assign(overlay.style, {
            position: 'fixed', inset: '0 0 0 auto', overflow: 'hidden', zIndex: '9999',
            pointerEvents: 'none', display: 'none',
        });
        canvas = document.createElement('canvas');
        picture = document.createElement('img');
        picture.alt = '';
        for (const element of [canvas, picture]) {
            Object.assign(element.style, {
                position: 'absolute', inset: '0', width: '100%', height: '100%',
            });
        }
        canvas.style.imageRendering = 'pixelated';
        picture.style.objectFit = 'cover';
        overlay.append(canvas, picture);
        const visibility = document.createElement('style');
        visibility.textContent = `
            body:not(:has(#resultState.active)) #wakeup-photo-dial-overlay,
            body:has(#loadingState.active) #wakeup-photo-dial-overlay {
                display: none !important;
            }
        `;
        document.body.append(visibility, overlay);
    }

    function stopWaiting() {
        waitingAnimation?.cancel();
        waitingAnimation = waitingMarker = waitingKey = null;
    }

    function pulseMarker(key) {
        const title = selected.localTime + ' · ' + selected.title;
        function findMarker(layer) {
            const element = layer.getElement?.();
            const circle = element?.querySelector('span');
            if (circle && layer.options?.title === title) return circle;
            for (const child of layer.getLayers?.() || []) {
                const match = findMarker(child);
                if (match) return match;
            }
            return null;
        }
        const circle = findMarker(markerLayer) ||
            map.getContainer().querySelector('.leaflet-marker-icon > span[style*="background: rgb(0, 255, 0)"]');
        if (waitingKey === key && waitingMarker === circle) return;
        stopWaiting();
        waitingKey = key;
        waitingMarker = circle;
        if (circle && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
            waitingAnimation = circle.animate([
                {translate: '0 0'}, {translate: '0 -5px'}, {translate: '0 0'},
            ], {duration: 950, iterations: Infinity, easing: 'ease-in-out'});
        }
    }

    function cancelArrival() {
        arrival = null;
        if (frame) window.cancelAnimationFrame(frame);
        frame = 0;
    }

    function hide() {
        cancelArrival();
        if (overlay) overlay.style.display = 'none';
        stopWaiting();
    }

    function paint() {
        const result = document.getElementById('resultState');
        const loading = document.getElementById('loadingState');
        if (window.currentState !== 'result' || !result?.classList.contains('active') ||
            loading?.classList.contains('active')) {
            lastCamera = null;
            narration = null;
            subtitlePressId = null;
            displayedId = undefined;
            hide();
            return;
        }
        if (Object.hasOwn(window, 'wakeupJourneyPhotoSelection')) {
            const current = window.wakeupJourneyPhotoSelection;
            selected = current?.event;
            map = current?.map;
            markerLayer = current?.layer;
        }
        updateHud();
        followGreetingMap();
        if (!hasPosition) {
            updateMapGreeting();
            return;
        }
        const eventTitle = document.getElementById('journeyLocalTime');
        const wake = window.currentCityData;
        const pageId = wake?.sharedWakeRecordId || wake?.id;
        const breakfast = !selected && pageId && Number.isFinite(wake?.latitude) && Number.isFinite(wake?.longitude);
        const photoEvent = breakfast ? {id: pageId, point: [wake.latitude, wake.longitude]} : selected;
        const photoMap = selectedMap();
        if (!photoEvent || !photoMap || (!breakfast && (!eventTitle?.getClientRects().length ||
            (!Object.hasOwn(window, 'wakeupJourneyPhotoSelection') &&
                !eventTitle.textContent.startsWith(selected.localTime + ' · ' + selected.place))))) {
            updateMapGreeting();
            hide();
            return;
        }
        const userName = String(window.wakeupJourneyPhotoSelection?.userName || window.env?.USER_NAME || 'YuPie').trim();
        const key = JSON.stringify([breakfast ? 'breakfast' : 'journey', userName, photoEvent.id, photoEvent.imageRevision]);
        let state = images.get(key);
        if (!state || state.retryAt < Date.now()) {
            state = {};
            images.set(key, state);
            const eventId = photoEvent.id;
            const request = breakfast ? breakfastFor(eventId) : imageFor(userName, eventId, window.wakeupJourneyPhotoSelection?.recordId);
            request.then(image => {
                state.image = image;
                state.animateOnSample = waitingKey === key;
                // Let the next ADC sample set the reveal size, even if the
                // photograph finished while a browser command was in flight.
            }).catch(error => {
                state.retryAt = Date.now() + 30000;
                console.warn('WakeUpMap photo dial:', error.message);
            });
        }
        const panel = result.querySelector('.result-info-panel');
        if (!panel?.getClientRects().length) {
            hide();
            return;
        }
        const left = layout === 'subtitles' ? 0 : Math.max(0, Math.min(window.innerWidth, panel.getBoundingClientRect().right));
        const w = window.innerWidth - left, h = window.innerHeight;
        if (w < 2 || h < 2) {
            hide();
            return;
        }
        const descent = Math.min(1, position / 0.57);
        const photoProgress = Math.max(0, (position - 0.43) / 0.57);
        const camera = {key, step: Math.round(descent * 55), left, w, h};
        if (!lastCamera || Object.keys(camera).some(field => camera[field] !== lastCamera[field])) {
            lastCamera = camera;
            const zoom = Math.min(photoMap.getMaxZoom(), 4.25 + 12.75 * camera.step / 55);
            const mapRect = photoMap.getContainer().getBoundingClientRect();
            const projected = photoMap.project(photoEvent.point, zoom);
            const dx = left + w / 2 - (mapRect.left + mapRect.width / 2);
            const dy = h / 2 - (mapRect.top + mapRect.height / 2);
            const center = photoMap.unproject([projected.x - dx, projected.y - dy], zoom);
            photoMap.options.zoomSnap = 0;
            photoMap.setView(center, zoom, {animate: false});
        }
        updateMapGreeting();
        if (photoProgress <= 0) {
            state.animateOnSample = false;
            hide();
            return;
        }
        if (!state.image) {
            cancelArrival();
            if (overlay) overlay.style.display = 'none';
            if (!breakfast) pulseMarker(key);
            return;
        }
        stopWaiting();
        if (state.animateOnSample) {
            state.animateOnSample = false;
            if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
                arrival = {key, started: performance.now()};
            }
        }
        if (!overlay) buildOverlay();
        overlay.style.width = w + 'px';
        const point = photoMap.latLngToContainerPoint(photoEvent.point);
        const rect = photoMap.getContainer().getBoundingClientRect();
        const x = Math.max(0, Math.min(w, rect.left + point.x - left));
        const y = Math.max(0, Math.min(h, rect.top + point.y));
        if (arrival && arrival.key !== key) cancelArrival();
        // Finish revealing the overhead scene before moving the crop toward
        // the story object centered in the generated photo.
        const reveal = Math.min(1, photoProgress / 0.45);
        const closeup = Math.max(0, (photoProgress - 0.62) / 0.38);
        const crop = breakfast ? 1 : 1 + 2.4 * closeup * closeup * (3 - 2 * closeup);
        let opening = reveal;
        const coverRadius = Math.hypot(Math.max(x, w - x), Math.max(y, h - y)) + 24;
        if (arrival) {
            const elapsed = Math.min(1, (performance.now() - arrival.started) / 520);
            if (elapsed < 1) {
                const start = Math.min(opening, 9 / coverRadius);
                opening = start + (opening - start) * (1 - (1 - elapsed) ** 3);
                if (!frame) {
                    frame = window.requestAnimationFrame(() => {
                        frame = 0;
                        paint();
                    });
                }
            } else {
                cancelArrival();
            }
        }
        const radius = opening * coverRadius;
        overlay.style.display = 'block';
        const full = !arrival && reveal === 1;
        picture.style.transform = `scale(${crop.toFixed(3)})`;
        picture.style.visibility = full ? 'visible' : 'hidden';
        canvas.style.visibility = full ? 'hidden' : 'visible';
        const image = state.image;
        if (shownUrl !== image.src) {
            picture.src = image.src;
            shownUrl = image.src;
        }
        if (full) return;
        const pixel = Math.round(22 - reveal * 19);
        canvas.width = Math.max(1, Math.ceil(w / pixel));
        canvas.height = Math.max(1, Math.ceil(h / pixel));
        const scale = crop * Math.max(canvas.width / image.naturalWidth, canvas.height / image.naturalHeight);
        const iw = image.naturalWidth * scale, ih = image.naturalHeight * scale;
        const context = canvas.getContext('2d');
        context.drawImage(image, (canvas.width - iw) / 2, (canvas.height - ih) / 2, iw, ih);

        // Rasterize the fade in the low-resolution canvas so its edge
        // enlarges as square pixels along with the photograph.
        const pixelScale = canvas.width / w;
        const cx = x * pixelScale, cy = y * canvas.height / h;
        const outer = radius * pixelScale;
        const inner = Math.max(0, outer - 4);
        const mask = context.createRadialGradient(cx, cy, inner, cx, cy, outer);
        mask.addColorStop(0, 'rgba(0, 0, 0, 1)');
        mask.addColorStop(0.55, 'rgba(0, 0, 0, 0.64)');
        mask.addColorStop(1, 'rgba(0, 0, 0, 0)');
        context.globalCompositeOperation = 'destination-in';
        context.fillStyle = mask;
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.globalCompositeOperation = 'source-over';
    }

    window.wakeupPhotoDial = (value, requestedLayout = 'classic') => {
        layout = requestedLayout;
        applyDocumentLayout();
        installHook();
        hasPosition = true;
        position = Math.max(0, Math.min(1, Number(value) || 0));
        paint();
        const next = layout === 'subtitles' ? narration : null;
        narration = null;
        return {ready: true, narration: next,
            activeEvent: layout === 'subtitles' && window.currentState === 'result' ? activeNarrationId() : null};
    };
    window.wakeupSubtitleOwnsPress = isJourneyResult => {
        const current = window.wakeupJourneyPhotoSelection?.event || selected;
        return layout === 'subtitles' && window.currentState === 'result' &&
            Boolean(subtitlePressId && current?.id === subtitlePressId) &&
            Boolean(isJourneyResult || window.debugStartTheDay === 'JOURNEY_READY');
    };
    function activeNarrationId() {
        const event = Object.hasOwn(window, 'wakeupJourneyPhotoSelection')
            ? window.wakeupJourneyPhotoSelection?.event : selected;
        return event?.id || window.currentCityData?.id;
    }
    window.wakeupQueueAwakeningNarration = event => {
        if (layout !== 'subtitles' || !event?.id || !event.story?.trim()) return false;
        return queueNarration(event) === true;
    };
    window.wakeupSubtitleCue = (id, text) => {
        if (layout !== 'subtitles' || window.currentState !== 'result' || activeNarrationId() !== id) return false;
        if (text !== null) {
            displayedId = id;
            subtitleText = text;
            updateHud();
        }
        return true;
    };
    // Runs at document start after kiosk refreshes. Hook the map helper before use.
    function prepareResultWatch() {
        installHook();
        const result = document.getElementById('resultState');
        if (result) {
            const observer = new MutationObserver(() => {
                if (layout === 'subtitles') paint();
            });
            observer.observe(result, {attributes: true, attributeFilter: ['class']});
        }
        if (layout === 'subtitles') paint();
    }
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', prepareResultWatch, {once: true, capture: true});
    } else {
        prepareResultWatch();
    }
})();
WAKEUP_SCRIPT_EOF
cat > "$package_dir/install.py" <<'WAKEUP_SCRIPT_EOF'
import ast
import hashlib
import re
import shutil
import tempfile
from pathlib import Path
import sys

root = Path.home() / "wakeupmap-pi"
folder = root / "raspberrypi-dsi"
entry = folder / "main_web_dsi.py"
source = entry.read_text()
tree = ast.parse(source)
app = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == "WakeUpMapWebApp")
run = next(node for node in app.body if isinstance(node, ast.FunctionDef) and node.name == "run")
guard = ast.dump(ast.parse("self.running and not self._stop_event.is_set()", mode="eval").body)
loops = [node for node in ast.walk(run) if isinstance(node, ast.While) and ast.dump(node.test) == guard]
if len(loops) != 1:
    sys.exit("主迴圈與預期不同，尚未修改檔案。")
lines = source.splitlines(keepends=True)
additions = []
if "# WakeUpMap photo dial" not in source:
    loop = loops[0]
    indent = " " * (loop.col_offset + 4)
    additions.append((loop.lineno, [indent + line + "\n" for line in (
        "# WakeUpMap photo dial", "from photo_dial import poll as poll_photo_dial", "poll_photo_dial(self)")]))
if "# WakeUpMap single story narration" not in source:
    short_press = next((node for node in app.body if isinstance(node, ast.FunctionDef)
                      and node.name == "_handle_short_press"), None)
    click = ast.dump(ast.parse("self.web_controller.click_start_button()", mode="eval").body)
    calls = [node for node in ast.walk(short_press) if isinstance(node, ast.Assign)
             and len(node.targets) == 1 and isinstance(node.targets[0], ast.Name)
             and ast.dump(node.value) == click] if short_press else []
    if len(calls) != 1:
        sys.exit("短按處理與預期不同，尚未修改檔案。")
    call = calls[0]
    indent = " " * call.col_offset
    result = call.targets[0].id
    additions.append((call.end_lineno, [
        indent + "# WakeUpMap single story narration\n",
        indent + "from photo_dial import subtitle_owns_press\n",
        indent + f"if subtitle_owns_press(self, {result}):\n",
        indent + "    return\n",
    ]))
if "# WakeUpMap subtitle layout before navigation" not in source:
    raw_load = ast.dump(ast.parse("self.web_controller.load_website()", mode="eval").body)
    statements = []
    for node in ast.walk(app):
        expression = node.value if isinstance(node, (ast.Expr, ast.Assign)) else node.test if isinstance(node, ast.If) else None
        if expression is not None and any(isinstance(value, ast.Call) and ast.dump(value) == raw_load
                                         for value in ast.walk(expression)):
            statements.append(node)
    if len(statements) != 1:
        sys.exit("網頁啟動流程與預期不同，尚未修改檔案。")
    statement = statements[0]
    indent = " " * statement.col_offset
    additions.append((statement.lineno - 1, [indent + line + "\n" for line in (
        "# WakeUpMap subtitle layout before navigation",
        "from photo_dial import prepare_subtitle_layout",
        "prepare_subtitle_layout(self.web_controller)",
    )]))
if "# WakeUpMap physical button modes" not in source:
    methods = {node.name: node for node in app.body if isinstance(node, ast.FunctionDef)}
    short = methods.get("_handle_short_press")
    long = methods.get("_handle_long_press")
    setup = methods.get("_initialize_button_handler")
    if not short or not long or not setup:
        sys.exit("找不到原有實體按鈕流程，尚未修改檔案。")
    click = ast.dump(ast.parse("self.web_controller.click_start_button()", mode="eval").body)
    presses = [node for node in ast.walk(short) if isinstance(node, ast.Assign)
               and ast.dump(node.value) == click]
    handlers = [node for node in ast.walk(setup) if isinstance(node, ast.Assign)
                and any(ast.unparse(target) == "self.button_handler" for target in node.targets)
                and isinstance(node.value, ast.Call)]
    if len(presses) != 1 or len(handlers) != 1:
        sys.exit("實體按鈕流程與預期不同，尚未修改檔案。")

    def insert(index, width, *body):
        additions.append((index, [" " * width + line + "\n" for line in body]))

    press = presses[0]
    insert(press.lineno - 1, press.col_offset, "# WakeUpMap physical button modes",
           "from photo_dial import prepare_button_intent", "prepare_button_intent(self)")
    first = long.body[1] if ast.get_docstring(long) else long.body[0]
    insert(first.lineno - 1, first.col_offset, "from photo_dial import handle_wake_hold",
           "if handle_wake_hold(self):", "    return")
    handler = handlers[0]
    insert(handler.end_lineno, handler.col_offset, "from photo_dial import configure_button_modes",
           "configure_button_modes(self.button_handler)")
    loop = loops[0]
    insert(loop.lineno, loop.col_offset + 4, "from photo_dial import poll_button_progress",
           "poll_button_progress(self)")
for offset, insertion in sorted(additions, reverse=True):
    lines[offset:offset] = insertion
new_source = "".join(lines)
compile(new_source, str(entry), "exec")
assets = Path(__file__).parent
managed_hashes = {'photo_dial.py': ('24efb92b40fdeff436ffb4537b0a3966b0905fa4779e23dd80b8877260173697', '328af5c47ce72ed591cbfade9f5244d3ef6d0ca2b6001f709f59f608d8c567f6', '57dabb058f6a1c194ea6d46fc6da1ed945d3394f32870e853332b774d8914fde', '70254906633a68271900e33798d1bcf9945c28a1aa50358d0a4bd1b12cd2f3c6', '77b73d943d0160700e47c7b11000e407b2a49429d6b3a65bfa4fe1e69ee911cc', 'b26da0fc3cb71adaac35a16245919a1173d258c263eecd516c459629faef91ab', 'c7675c99adf4238475480f40d6ec6caf0f871bbf428c34c23a1beef988308de2', 'fa6f40b2ae2182b503f4551bf21f69ee9e8fe5a2d89a91ff005beb4c542d0625'), 'photo_dial.js': ('0101e71d4975995daa825def25a69505dd9b222d73a8e883786fdfa4a064ee7a', '1355747f6fe4f6f1ee93302b2c63d656074fd8dea86248497c8276e9f4062dc8', '17a8a602f7b6b1c1013c205a4ca6faff42c7437d5d9d78b8fbc32815859e42c8', '21986d69bf49f68166f5b202696be56e713b62a449e5528664da93d151b46d81', '4f907e59412e7c901d3639a7ed0cb74e348d38a493bd633c8637e5e9f7e634e1', '57752fc16b83d3553012cc3684ce85a6404230c159782173249762bd8d2a68ce', '5815d3a98dda2eb03dfa146440e7ea9f61b15856b27b8a91129b84c55418cb48', '618d8049dcfa43d74b48396ccc30f76d0e7d660ebc7de0cf5f47802783bbd62d', '6707973025b17306bdfc7090407c403a04dca2f3108e2e2d0939c15f63385b27', '68484e9930d91b8db91e6b20f2689d845dd5e51279a6b5a9685ff20346da3f6a', 'a0ccec7674d95bfcbdc9460bca6b6c360d5ed29b051a5fdff04a72e7b2c58e76', 'b385f8153325d974d912947665aa0a31d7928f33d0fabc45ff1e645decb9e023', 'dede75394a757652fcc862735837fc982b43bb5280431dc94e372f8fe06b65f6', 'e0cff6962e8bc47c680bd8b89badde9a22e8321ce0186cf850900afdf98dfe9a', 'e4835aabce38e9b595183957a771e3aebbf7bd26bb5fd253e35bb1a096766127', 'ee1be936148c5ec96dcbdffcb156f4131812206d0f5f130ad0575ce9853bc075', 'fff1b26beec05fe8045496f068258d9c797b5eda00a8b83d837151947c21ad27')}
for name in ("photo_dial.py", "photo_dial.js"):
    target = folder / name
    if target.exists():
        existing = target.read_bytes()
        if existing != (assets / name).read_bytes() and hashlib.sha256(existing).hexdigest() not in managed_hashes[name]:
            sys.exit(f"{name} 已有本機修改，尚未覆蓋。")
env = root / ".env"
old_env = env.read_text() if env.exists() else ""
new_env, count = re.subn(r"(?m)^WAKEUPMAP_PHOTO_DIAL=.*$", "WAKEUPMAP_PHOTO_DIAL=1", old_env)
if not count:
    new_env = old_env.rstrip("\n") + "\nWAKEUPMAP_PHOTO_DIAL=1\n"

if not re.search(r"(?m)^WAKEUPMAP_PI_STORY_LAYOUT=", new_env):
    new_env = new_env.rstrip("\n") + "\nWAKEUPMAP_PI_STORY_LAYOUT=subtitles\n"

backup = Path(tempfile.mkdtemp(prefix=".backup-photo-dial.", dir=folder))
shutil.copy2(entry, backup / entry.name)
for name in managed_hashes:
    if (folder / name).exists():
        shutil.copy2(folder / name, backup / name)
if env.exists():
    shutil.copy2(env, backup / ".env")

def save(target, data, default=0o644):
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as file:
        file.write(data)
        staged = Path(file.name)
    try:
        staged.chmod((target.stat().st_mode & 0o777) if target.exists() else default)
        staged.replace(target)
    finally:
        staged.unlink(missing_ok=True)

for name in ("photo_dial.py", "photo_dial.js"):
    save(folder / name, (assets / name).read_bytes())
save(entry, new_source.encode())
save(env, new_env.encode(), 0o600)
print("照片旋鈕已安裝。備份位置：", backup)
WAKEUP_SCRIPT_EOF
python3 "$package_dir/install.py"
