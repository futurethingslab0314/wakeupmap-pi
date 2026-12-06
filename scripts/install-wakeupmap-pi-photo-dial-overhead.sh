#!/usr/bin/env bash
set -euo pipefail
if [[ $# -gt 0 ]]; then echo "Run without arguments; installs in ~/wakeupmap-pi." >&2; exit 2; fi
package_dir=$(mktemp -d)
trap 'rm -rf -- "$package_dir"' EXIT
cat > "$package_dir/photo_dial.py" <<'WAKEUP_SCRIPT_EOF'
"""Read MCP3008 CH0 and pass its position to the kiosk page."""
import atexit
import time
from pathlib import Path


class PhotoDial:
    def __init__(self, reverse=False):
        import spidev

        self.reverse = reverse
        self.script = Path(__file__).with_suffix(".js").read_text(encoding="utf-8")
        self.spi = spidev.SpiDev()
        self.spi.open(0, 0)
        self.spi.mode = 0
        self.spi.max_speed_hz = 500_000
        atexit.register(self.spi.close)
        self.last_value = None
        self.last_sent = 0
        self.driver = None
        self.script_id = None

    def tick(self, driver):
        if driver is not self.driver:
            result = driver.execute_cdp_cmd(
                "Page.addScriptToEvaluateOnNewDocument", {"source": self.script}
            )
            self.script_id = result["identifier"]
            self.driver = driver
        samples = []
        for _ in range(5):
            _, high, low = self.spi.xfer2([1, 0x80, 0])
            samples.append(((high & 3) << 8) | low)
        value = sorted(samples)[2] / 1023
        if self.reverse:
            value = 1 - value
        now = time.monotonic()
        if self.last_value is not None and abs(value - self.last_value) < 0.008 and now - self.last_sent < 0.25:
            return
        ready = driver.execute_script(
            "return typeof window.wakeupPhotoDial === 'function' && window.wakeupPhotoDial(arguments[0]);",
            value,
        )
        if not ready:
            driver.execute_script(self.script)
            driver.execute_script("window.wakeupPhotoDial?.(arguments[0]);", value)
        self.last_value, self.last_sent = value, now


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
            app._photo_dial = PhotoDial(os.getenv("WAKEUPMAP_PHOTO_DIAL_REVERSE") == "1")
            app.logger.info("照片旋鈕：MCP3008 CH0 已啟用")
        app._photo_dial.tick(driver)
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
    let lastCamera;
    let arrival = null;
    let frame = 0;
    const images = new Map();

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
                    const result = onSelect.apply(this, arguments);
                    selected = events.find(event => event.id === id);
                    paint();
                    return result;
                },
            });
            paint();
            return result;
        };
        window.drawJourneyNodes = wrapped;
    }

    async function imageFor(userName, eventId) {
        for (let attempt = 0; attempt < 15; attempt++) {
            const response = await fetch('/api/journey', {
                method: 'POST',
                cache: 'no-store',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({userName, eventId, action: 'event-image'}),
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
            hide();
            return;
        }
        if (Object.hasOwn(window, 'wakeupJourneyPhotoSelection')) {
            const current = window.wakeupJourneyPhotoSelection;
            selected = current?.event;
            map = current?.map;
            markerLayer = current?.layer;
        }
        const eventTitle = document.getElementById('journeyLocalTime');
        if (!selected || !map || !eventTitle?.getClientRects().length ||
            (!Object.hasOwn(window, 'wakeupJourneyPhotoSelection') &&
                !eventTitle.textContent.startsWith(selected.localTime + ' · ' + selected.place))) {
            hide();
            return;
        }
        const userName = String(window.wakeupJourneyPhotoSelection?.userName || window.env?.USER_NAME || 'YuPie').trim();
        const key = JSON.stringify([userName, selected.id, selected.imageRevision]);
        let state = images.get(key);
        if (!state || state.retryAt < Date.now()) {
            state = {};
            images.set(key, state);
            const eventId = selected.id;
            imageFor(userName, eventId).then(image => {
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
        const left = Math.max(0, Math.min(window.innerWidth, panel.getBoundingClientRect().right));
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
            const zoom = Math.min(map.getMaxZoom(), 4.25 + 12.75 * camera.step / 55);
            const mapRect = map.getContainer().getBoundingClientRect();
            const projected = map.project(selected.point, zoom);
            const dx = left + w / 2 - (mapRect.left + mapRect.width / 2);
            const dy = h / 2 - (mapRect.top + mapRect.height / 2);
            const center = map.unproject([projected.x - dx, projected.y - dy], zoom);
            map.options.zoomSnap = 0;
            map.setView(center, zoom, {animate: false});
        }
        if (photoProgress <= 0) {
            state.animateOnSample = false;
            hide();
            return;
        }
        if (!state.image) {
            cancelArrival();
            if (overlay) overlay.style.display = 'none';
            pulseMarker(key);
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
        const point = map.latLngToContainerPoint(selected.point);
        const rect = map.getContainer().getBoundingClientRect();
        const x = Math.max(0, Math.min(w, rect.left + point.x - left));
        const y = Math.max(0, Math.min(h, rect.top + point.y));
        if (arrival && arrival.key !== key) cancelArrival();
        // Finish revealing the overhead scene before moving the crop toward
        // the story object centered in the generated photo.
        const reveal = Math.min(1, photoProgress / 0.56);
        const crop = 1 + 1.65 * Math.max(0, (photoProgress - 0.56) / 0.44);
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
        picture.style.transform = `scale(${crop})`;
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

    window.wakeupPhotoDial = value => {
        installHook();
        position = Math.max(0, Math.min(1, Number(value) || 0));
        paint();
        return true;
    };
    // Runs at document start after kiosk refreshes. Hook the map helper before use.
    document.addEventListener('DOMContentLoaded', installHook, {once: true, capture: true});
    installHook();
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
if "# WakeUpMap photo dial" not in source:
    loop = loops[0]
    indent = " " * (loop.col_offset + 4)
    lines[loop.lineno:loop.lineno] = [indent+s+"\n" for s in (
        "# WakeUpMap photo dial", "from photo_dial import poll as poll_photo_dial", "poll_photo_dial(self)")]
new_source = "".join(lines)
compile(new_source, str(entry), "exec")
assets = Path(__file__).parent
managed_hashes = {'photo_dial.py': ('328af5c47ce72ed591cbfade9f5244d3ef6d0ca2b6001f709f59f608d8c567f6', '57dabb058f6a1c194ea6d46fc6da1ed945d3394f32870e853332b774d8914fde'), 'photo_dial.js': ('1355747f6fe4f6f1ee93302b2c63d656074fd8dea86248497c8276e9f4062dc8', '5815d3a98dda2eb03dfa146440e7ea9f61b15856b27b8a91129b84c55418cb48', '618d8049dcfa43d74b48396ccc30f76d0e7d660ebc7de0cf5f47802783bbd62d', '68484e9930d91b8db91e6b20f2689d845dd5e51279a6b5a9685ff20346da3f6a', 'a0ccec7674d95bfcbdc9460bca6b6c360d5ed29b051a5fdff04a72e7b2c58e76', 'dede75394a757652fcc862735837fc982b43bb5280431dc94e372f8fe06b65f6', 'ee1be936148c5ec96dcbdffcb156f4131812206d0f5f130ad0575ce9853bc075')}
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
