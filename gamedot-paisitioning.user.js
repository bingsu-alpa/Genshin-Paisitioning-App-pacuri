// ==UserScript==
// @name         게임닷 원신 맵스 실시간 위치
// @namespace    gamedot-map-paisitioning-compat
// @version      0.4.0
// @description  Haytsir의 원신 파이지셔닝 앱 v1.2.2와 새 게임닷 티바트 지도를 연결합니다.
// @match        https://gamedot.org/genshin/map/*
// @run-at       document-start
// @homepageURL  https://github.com/bingsu-alpa/Genshin-Paisitioning-App-pacuri
// @downloadURL  https://raw.githubusercontent.com/bingsu-alpa/Genshin-Paisitioning-App-pacuri/main/gamedot-paisitioning.user.js
// @updateURL    https://raw.githubusercontent.com/bingsu-alpa/Genshin-Paisitioning-App-pacuri/main/gamedot-paisitioning.user.js
// @noframes
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      localhost
// ==/UserScript==

(() => {
  'use strict';

  const page = unsafeWindow;
  const route = '/genshin/map/teyvat';
  const origin = [10204, 19139]; // GameDot Teyvat relativeY, relativeX
  let map, marker, arrow, view, panel, status, connect, stop, follow;
  let socket, session, position, renderedPosition;
  let lastUpdate = 0;
  let rawPosition = null, pendingAnchor = null, boundMap = null;
  let signalState = '위치 신호 대기', calibrationInfo, anchorButton;
  let anchors = [];
  try {
    const saved = GM_getValue('teyvat-calibration-v1', []);
    if (Array.isArray(saved) && saved.length <= 12 && saved.every(p =>
      Array.isArray(p.raw) && Array.isArray(p.target) &&
      p.raw.length === 2 && p.target.length === 2 &&
      [...p.raw, ...p.target].every(Number.isFinite))) anchors = saved;
  } catch { /* Old installations can start without stored calibration. */ }

  // Similarity fit in Leaflet's map coordinates: translation + uniform scale + rotation.
  // One point supplies translation only. Two or more points fit all four parameters.
  function fitCalibration(points) {
    if (!points.length) return { a: 1, b: 0, tx: 0, ty: 0, rms: 0 };
    const n = points.length;
    const mean = key => [0, 1].map(i => points.reduce((v, p) => v + p[key][i], 0) / n);
    const r = mean('raw'), t = mean('target');
    let den = 0, dot = 0, cross = 0;
    for (const p of points) {
      const x = p.raw[1] - r[1], y = p.raw[0] - r[0];
      const u = p.target[1] - t[1], v = p.target[0] - t[0];
      den += x*x + y*y; dot += x*u + y*v; cross += x*v - y*u;
    }
    if (n > 1 && den < 100) throw Error('보정 지점이 너무 가깝습니다. 더 먼 장소를 선택해 주세요.');
    const a = n > 1 ? dot / den : 1, b = n > 1 ? cross / den : 0;
    const scale = Math.hypot(a, b);
    if (scale < 0.5 || scale > 2) throw Error('보정 배율이 비정상입니다. 위치와 기존 보정점을 확인해 주세요.');
    const model = { a, b, tx: t[1] - a*r[1] + b*r[0], ty: t[0] - b*r[1] - a*r[0] };
    model.rms = Math.sqrt(points.reduce((sum, p) => {
      const q = transform(p.raw, model);
      return sum + (q[0]-p.target[0])**2 + (q[1]-p.target[1])**2;
    }, 0) / n);
    return model;
  }

  function transform(p, c) {
    return [c.b*p[1] + c.a*p[0] + c.ty, c.a*p[1] - c.b*p[0] + c.tx];
  }

  let calibration;
  try { calibration = fitCalibration(anchors); }
  catch { anchors = []; calibration = fitCalibration(anchors); }

  function updateCalibrationInfo() {
    if (!calibrationInfo) return;
    calibrationInfo.textContent = anchors.length ?
      `보정 ${anchors.length}점 · 적합 잔차 ${calibration.rms.toFixed(1)} 지도 단위` +
      (anchors.length < 3 ? ' · 서로 먼 3곳 이상 권장' : '') : '좌표 보정 없음';
    anchorButton.textContent = pendingAnchor ? '보정 취소' : '현재 위치 보정';
  }

  function saveAnchors(next) {
    const model = fitCalibration(next);
    GM_setValue('teyvat-calibration-v1', next);
    anchors = next; calibration = model;
    if (rawPosition) position = transform(rawPosition, calibration);
    renderedPosition = null;
    moveFrom = null;
    updateCalibrationInfo();
    scheduleRender();
  }

  function mapClick(event) {
    if (!pendingAnchor || !Number.isFinite(event.latlng?.lat) || !Number.isFinite(event.latlng?.lng)) return;
    // Snapshot taken when the button was pressed, not a later incoming position.
    const candidate = { raw: pendingAnchor.raw, target: [event.latlng.lat, event.latlng.lng] };
    if (Date.now() - pendingAnchor.time > 60000) {
      pendingAnchor = null; updateCalibrationInfo(); show('보정 시간이 초과되었습니다. 다시 시작해 주세요.'); return;
    }
    try {
      if (anchors.length >= 12) throw Error('최대 12점입니다. 마지막 점 삭제 또는 초기화 후 진행해 주세요.');
      saveAnchors([...anchors, candidate]);
      pendingAnchor = null; updateCalibrationInfo(); render();
    } catch (error) { show(error.message); }
  }

  let moveFrom = null;
  let moveStartedAt = 0;
  const moveDuration = 60;
  let frame = null;
  let heading = null;
  let cameraHeading = null;
  let mapContainer = null;
  let renderedHeading;
  let renderedCameraHeading;

  function show(message) {
    if (status && status.textContent !== message) status.textContent = message;
  }

  function currentMap() {
    if (location.pathname.replace(/\/$/, '') !== route) return null;
    if (mapContainer?.isConnected && map) return map;
    const container = document.querySelector('.leaflet-container[role="region"]');
    if (!container) return null;
    if (map?.getContainer() === container) return map;

    // The React map component stores its Leaflet instance in a useRef hook.
    const fiberKey = Object.getOwnPropertyNames(container)
      .find(key => key.startsWith('__reactFiber$'));
    for (let fiber = container[fiberKey]; fiber; fiber = fiber.return) {
      for (let hook = fiber.memoizedState; hook; hook = hook.next) {
        const candidate = hook.memoizedState?.current;
        if (typeof candidate?.getContainer === 'function' && candidate.getContainer() === container &&
            typeof candidate.setView === 'function' && candidate._loaded) {
          mapContainer = container;
          return candidate;
        }
      }
    }
    return null;
  }

  function clearMarker() {
    marker?.remove();
    marker = arrow = view = null;
    renderedPosition = null;
    moveFrom = null;
    renderedHeading = renderedCameraHeading = undefined;
  }

  function scheduleRender() {
    if (frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      render();
    });
  }

  function render() {
    if (!panel) return;
    const nextMap = currentMap();
    if (nextMap !== map) {
      clearMarker();
      if (boundMap) boundMap.off('click', mapClick);
      pendingAnchor = null;
      map = nextMap;
      boundMap = map;
      if (boundMap) boundMap.on('click', mapClick);
      updateCalibrationInfo();
    }
    panel.hidden = location.pathname.replace(/\/$/, '') !== route;
    // Stationary characters may stop producing valid position samples.
    // Retain the last position until the connection closes or the map changes.
    if (!position) return;
    const stale = Date.now() - lastUpdate > 4000 || signalState !== '정상';
    if (!map || !page.L?.divIcon) {
      show('게임닷 지도가 로드되기를 기다리는 중');
      return;
    }
    if (!marker) {
      const icon = page.L.divIcon({
        className: 'gamedot-gps-arrow',
        iconSize: [64, 64],
        iconAnchor: [32, 32],
        html: `<svg width="64" height="64" viewBox="0 0 64 64" aria-hidden="true"
          style="overflow:visible;filter:drop-shadow(0 1px 3px #071e30);pointer-events:none">
          <path data-view d="M32 32 16 8 Q32 -1 48 8Z"
            fill="#83efff" fill-opacity=".38" stroke="#d4faff" stroke-width="1"/>
          <path data-arrow d="M32 16 44 44 32 38 20 44Z" stroke="#fff" stroke-width="2.5"
            stroke-linejoin="round" fill="#00b8e4"/>
          <circle data-no-heading cx="32" cy="32" r="7" fill="#00b8e4" stroke="#fff" stroke-width="2.5"/>
        </svg>`,
      });
      marker = page.L.marker(position, {
        icon, interactive: false, keyboard: false, zIndexOffset: 1500,
      }).addTo(map);
      arrow = marker.getElement().querySelector('[data-arrow]');
      view = marker.getElement().querySelector('[data-view]');
    }
    const svg = marker.getElement()?.querySelector('svg');
    if (svg) {
      svg.style.opacity = stale ? '0.5' : '1';
      arrow.setAttribute('fill', stale ? '#f2a33a' : '#00b8e4');
      arrow.nextElementSibling.setAttribute('fill', stale ? '#f2a33a' : '#00b8e4');
    }
    // SVG attributes only need updating when a direction actually changes.
    if (heading !== renderedHeading) {
      arrow.setAttribute('visibility', heading === null ? 'hidden' : 'visible');
      arrow.nextElementSibling.setAttribute('visibility', heading === null ? 'visible' : 'hidden');
      if (heading !== null) arrow.setAttribute('transform', `rotate(${heading} 32 32)`);
      renderedHeading = heading;
    }
    if (cameraHeading !== renderedCameraHeading) {
      view.setAttribute('visibility', cameraHeading === null ? 'hidden' : 'visible');
      if (cameraHeading !== null) view.setAttribute('transform', `rotate(${cameraHeading} 32 32)`);
      renderedCameraHeading = cameraHeading;
    }

    // Interpolate small updates across frames without rounding coordinates.
    // Teleports and a newly created marker go directly to their target.
    const progress = moveFrom
      ? Math.min(1, Math.max(0, (Date.now() - moveStartedAt) / moveDuration))
      : 1;
    const displayPosition = progress < 1
      ? [
          moveFrom[0] + (position[0] - moveFrom[0]) * progress,
          moveFrom[1] + (position[1] - moveFrom[1]) * progress,
        ]
      : position;
    const moved = !renderedPosition ||
      displayPosition[0] !== renderedPosition[0] ||
      displayPosition[1] !== renderedPosition[1];
    if (moved) {
      marker.setLatLng(displayPosition);
      if (follow.checked && !pendingAnchor && !stale) map.panTo(displayPosition, { animate: false });
      renderedPosition = displayPosition;
    }
    if (progress < 1) scheduleRender();
    else moveFrom = null;
    if (!pendingAnchor) show(stale
      ? `마지막 확인 ${Math.floor((Date.now() - lastUpdate) / 1000)}초 전 · ${signalState === '정상' ? '새 신호 대기' : signalState}`
      : '티바트 위치 추적 중');
  }

  function register() {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'POST',
        url: 'http://localhost:32332/register',
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify({ user_id: 1 }),
        timeout: 2000,
        onload(response) {
          try {
            if (response.status < 200 || response.status >= 300) throw Error('등록 실패');
            const url = new URL(JSON.parse(response.responseText).url);
            if (url.protocol !== 'ws:' || !['localhost', '127.0.0.1'].includes(url.hostname) ||
                url.port !== '32332' || !url.pathname.startsWith('/ws/') ||
                url.username || url.password) throw Error('등록 주소 오류');
            resolve(url.href);
          } catch (error) {
            reject(error);
          }
        },
        onerror: reject,
        ontimeout: reject,
        onabort: reject,
      });
    });
  }

  function disconnect(message = '연결 종료') {
    session = null;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    const oldSocket = socket;
    socket = null;
    oldSocket?.close();
    position = null;
    rawPosition = null;
    pendingAnchor = null;
    updateCalibrationInfo();
    heading = cameraHeading = null;
    clearMarker();
    connect.disabled = false;
    stop.disabled = true;
    show(message);
  }

  function handleMessage(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message?.event === 'init' || message?.event === 'doneInit') {
      show('연결됨 · 미니맵 위치 신호 대기 중');
      return;
    }
    if (message?.event !== 'track' || !message.data) return;
    const { m, x, y, a, r, err } = message.data;
    if (m != null && m !== 0) {
      position = null;
      rawPosition = null;
      pendingAnchor = null;
      signalState = '지상 지도 아님';
      updateCalibrationInfo();
      heading = cameraHeading = null;
      clearMarker();
      show('티바트 지상 지도에서 추적할 수 있습니다');
      return;
    }
    let trackingError = err;
    if (typeof err === 'string' && err) {
      try {
        trackingError = JSON.parse(err);
      } catch {
        signalState = '오류 응답'; scheduleRender(); return;
      }
    }
    if (m !== 0 || trackingError?.errorList?.length ||
        !Number.isFinite(x) || !Number.isFinite(y) ||
        (x === 0 && y === 0)) { signalState = '앱 위치 인식 실패'; scheduleRender(); return; }
    // Apply the original v1.7.3 Teyvat conversion, then GameDot's new tile origin.
    rawPosition = [origin[0] + (y + 5890) / 2, origin[1] + (x - 2285) / 2];
    const [latitude, longitude] = transform(rawPosition, calibration);
    signalState = '정상';
    const moved = !position || position[0] !== latitude || position[1] !== longitude;
    const nextHeading = Number.isFinite(a) ? -a : heading;
    const nextCameraHeading = Number.isFinite(r) ? -r : cameraHeading;
    const receivedAt = Date.now();
    if (moved) {
      moveFrom = renderedPosition && Math.hypot(
        latitude - renderedPosition[0], longitude - renderedPosition[1]
      ) < 256 ? renderedPosition : null;
      moveStartedAt = receivedAt;
      position = [latitude, longitude];
    }
    heading = nextHeading;
    cameraHeading = nextCameraHeading;
    lastUpdate = receivedAt;
    // Every valid sample refreshes the display; bursts share the next frame.
    scheduleRender();
  }

  async function start(launch) {
    const attempt = {};
    session = attempt;
    connect.disabled = true;
    stop.disabled = false;
    show('파이지셔닝 앱 연결 중');
    if (launch) {
      const link = document.createElement('a');
      link.href = 'genshin-paisitioning://launch';
      link.click();
    }

    let endpoint;
    for (let retry = 0; retry < 10 && session === attempt; retry++) {
      try {
        endpoint = await register();
        break;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    if (session !== attempt) return;
    if (!endpoint) {
      disconnect('앱 응답 없음 · EXE를 직접 실행한 후 다시 연결해 주세요');
      return;
    }

    try {
      const connection = new WebSocket(endpoint);
      socket = connection;
      const timeout = setTimeout(() => {
        if (socket === connection && connection.readyState === WebSocket.CONNECTING) {
          disconnect('WebSocket 연결 시간 초과');
        }
      }, 8000);
      connection.addEventListener('open', () => {
        clearTimeout(timeout);
        if (socket !== connection) return;
        connection.send(JSON.stringify({ event: 'init', data: null }));
        show('연결됨 · 추적 초기화 중');
      });
      connection.addEventListener('message', event => {
        if (socket === connection) handleMessage(event);
      });
      connection.addEventListener('close', () => {
        clearTimeout(timeout);
        if (socket === connection) disconnect('앱 연결이 끊겼습니다');
      });
      connection.addEventListener('error', () => {
        clearTimeout(timeout);
        if (socket === connection) disconnect('WebSocket 연결 실패 · 로컬 연결 권한을 확인해 주세요');
      });
    } catch {
      disconnect('브라우저가 로컬 WebSocket 연결을 열지 못했습니다');
    }
  }

  function mount() {
    const host = document.createElement('div');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host {
          position: fixed;
          left: min(496px, max(12px, calc(100vw - 261px)));
          bottom: 16px;
          z-index: 10000;
        }
        section { width: 225px; padding: 12px; border: 1px solid #52617a;
          border-radius: 12px; color: #f5f7fb; background: #172234;
          font: 13px/1.4 system-ui, sans-serif; box-shadow: 0 6px 24px #0004; }
        strong, label, output { display: block; margin-bottom: 8px; }
        button { margin: 0 3px 8px 0; padding: 5px 7px; cursor: pointer; }
        button:disabled { cursor: default; }
        output { margin: 0; overflow-wrap: anywhere; }
      </style>
      <section hidden aria-label="원신 위치 추적">
        <strong>원신 위치 추적</strong>
        <button id="connect" type="button">앱 실행 · 연결</button>
        <button id="stop" type="button" disabled>연결 해제</button>
        <label><input type="checkbox" checked> 캐릭터 따라가기</label>
        <button id="anchor" type="button">현재 위치 보정</button>
        <button id="undo" type="button">마지막 점 삭제</button>
        <button id="reset" type="button">보정 초기화</button>
        <small id="calibration"></small>
        <p style="margin:8px 0;font-size:11px">지상에서 정지 → 현재 위치 보정 → 지도에서 실제 위치 클릭. 서로 먼 장소에서 반복하세요. 뿌연 영역의 영상 인식은 EXE 앱이 담당합니다.</p>
        <output aria-live="polite">연결 대기</output>
      </section>`;
    panel = root.querySelector('section');
    status = root.querySelector('output');
    connect = root.querySelector('#connect');
    stop = root.querySelector('#stop');
    follow = root.querySelector('input');
    calibrationInfo = root.querySelector('#calibration');
    anchorButton = root.querySelector('#anchor');
    anchorButton.addEventListener('click', () => {
      if (pendingAnchor) { pendingAnchor = null; updateCalibrationInfo(); return; }
      if (!map || !rawPosition || Date.now() - lastUpdate > 2000 || signalState !== '정상') {
        show('정상 위치 신호가 있을 때 지상에서 정지한 뒤 보정해 주세요.'); return;
      }
      pendingAnchor = { raw: [...rawPosition], time: Date.now() };
      updateCalibrationInfo();
      show('캐릭터를 정지한 상태로 지도에서 실제 위치를 클릭해 주세요.');
    });
    root.querySelector('#undo').addEventListener('click', () => {
      try { saveAnchors(anchors.slice(0, -1)); pendingAnchor = null; updateCalibrationInfo(); }
      catch (error) { show(error.message); }
    });
    root.querySelector('#reset').addEventListener('click', () => {
      try { saveAnchors([]); pendingAnchor = null; updateCalibrationInfo(); }
      catch (error) { show(error.message); }
    });
    updateCalibrationInfo();
    connect.addEventListener('click', () => start(true));
    stop.addEventListener('click', () => disconnect());
    follow.addEventListener('change', () => {
      renderedPosition = null;
      scheduleRender();
    });
    document.body.append(host);
    render();
    // Low-frequency maintenance handles SPA navigation and sample age.
    // Position and direction updates render on the next animation frame.
    setInterval(render, 1000);
    document.addEventListener('visibilitychange', scheduleRender);
    window.addEventListener('pagehide', () => disconnect());
  }

  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount, { once: true });
})();
