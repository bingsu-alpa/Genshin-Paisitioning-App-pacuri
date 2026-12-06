// ==UserScript==
// @name         게임닷 원신 맵스 실시간 위치
// @namespace    gamedot-map-paisitioning-compat
// @version      0.4.5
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
  // Screenshot-derived initial correction: approx. 37px left / 24px up at
  // 795 displayed pixels per 256 native map units. Applied in map coordinates,
  // not CSS pixels, so it remains the same geographic shift at every zoom.
  const positionOffset = { northSouth: -8, eastWest: -12 };

  function toMapPosition(x, y) {
    return [
      origin[0] + (y + 5890) / 2 + positionOffset.northSouth,
      origin[1] + (x - 2285) / 2 + positionOffset.eastWest,
    ];
  }
  let map, marker, arrow, view, panel, status, connect, stop, follow;
  let socket, session, position, renderedPosition;
  let lastUpdate = 0;
  let signalState = '정상';
  let configRequested = false, configSubmitted = false;
  let frame = null;
  let heading = null;
  let cameraHeading = null;
  let mapContainer = null;
  let renderedHeading;
  let renderedCameraHeading;
  let markerSvg = null;
  let markerSymbol = null;
  const clamp = (v, lo, hi, fallback) => Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;
  let preferences = { size: 64, opacity: 1, collapsed: false };
  try {
    const saved = GM_getValue('display-preferences-v1', {});
    preferences = {
      size: clamp(saved?.size, 24, 128, 64),
      opacity: clamp(saved?.opacity, 0.1, 1, 1),
      collapsed: saved?.collapsed === true,
    };
  } catch { /* Use defaults if storage is unavailable. */ }

  function savePreferences() {
    try { GM_setValue('display-preferences-v1', preferences); }
    catch { show('표시 설정을 저장하지 못했습니다'); }
  }

  function applyMarkerAppearance() {
    const element = marker?.getElement();
    if (!element || !markerSvg) return;
    // Keep the camera cone in a fixed 64px canvas. Scale only the character symbol.
    element.style.width = '64px';
    element.style.height = '64px';
    element.style.marginLeft = '-32px';
    element.style.marginTop = '-32px';
    markerSvg.style.width = '64px';
    markerSvg.style.height = '64px';
    markerSymbol?.setAttribute('transform',
      `translate(32 32) scale(${preferences.size / 64}) translate(-32 -32)`);
    markerSvg.style.opacity = String(preferences.opacity);
  }

  // Only explicitly recognized channel-specific errors can spare other channels.
  // Unrecognized or capture-wide errors retain the last reliable values.
  function errorChannels(err) {
    if (typeof err === 'string' && err) {
      try { err = JSON.parse(err); } catch { return new Set(['all']); }
    }
    if (err == null || err === '') return new Set();
    if (!err || typeof err !== 'object' || !Array.isArray(err.errorList)) return new Set(['all']);
    if (!err.errorList.length) return err.errorCode ? new Set(['all']) : new Set();
    const blocked = new Set();
    for (const entry of err.errorList) {
      if (entry?.code === 0 || /^0:\s*SUCCESS$/i.test(entry?.msg ?? entry)) continue;
      const text = typeof entry === 'string' ? entry : entry?.msg;
      if (typeof text !== 'string') { blocked.add('all'); continue; }
      if (/获取角色朝向|角色小箭头|提取小箭头|캐릭터 방향|캐릭터 화살표|작은 화살표 특징/.test(text)) blocked.add('heading');
      else if (/获取视角|시점 방향|시점 오차/.test(text)) blocked.add('camera');
      else if (/神瞳|신의 눈|UID/.test(text)) blocked.add('auxiliary');
      else if (/追踪失败，且没有历史信息/.test(text)) blocked.add('position');
      else blocked.add('all');
    }
    return blocked;
  }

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
    marker = arrow = view = markerSvg = markerSymbol = null;
    renderedPosition = null;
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
      map = nextMap;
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
          <g data-symbol>
          <path data-arrow d="M32 16 44 44 32 38 20 44Z" stroke="#fff" stroke-width="2.5"
            stroke-linejoin="round" fill="#00b8e4"/>
          <circle data-no-heading cx="32" cy="32" r="7" fill="#00b8e4" stroke="#fff" stroke-width="2.5"/>
          </g>
        </svg>`,
      });
      marker = page.L.marker(position, {
        icon, interactive: false, keyboard: false, zIndexOffset: 1500,
      }).addTo(map);
      const element = marker.getElement();
      // Isolate SVG dimensions and transforms from the map site's global CSS.
      const svgMarkup = element.innerHTML;
      const shadow = element.attachShadow({ mode: 'open' });
      element.innerHTML = '';
      shadow.innerHTML = svgMarkup;
      markerSvg = shadow.querySelector('svg');
      markerSymbol = shadow.querySelector('[data-symbol]');
      arrow = shadow.querySelector('[data-arrow]');
      view = shadow.querySelector('[data-view]');
      applyMarkerAppearance();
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

    // Display the latest measured position on the next frame.
    // Do not add interpolation latency or extrapolate unobserved movement.
    const displayPosition = position;
    const moved = !renderedPosition ||
      displayPosition[0] !== renderedPosition[0] ||
      displayPosition[1] !== renderedPosition[1];
    if (moved) {
      marker.setLatLng(displayPosition);
      if (follow.checked && !stale) map.panTo(displayPosition, { animate: false });
      renderedPosition = displayPosition;
    }
    show(stale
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
    configRequested = configSubmitted = false;
    if (frame !== null) {
      cancelAnimationFrame(frame);
      frame = null;
    }
    const oldSocket = socket;
    socket = null;
    oldSocket?.close();
    position = null;
    heading = cameraHeading = null;
    clearMarker();
    connect.disabled = false;
    stop.disabled = true;
    show(message);
  }

  // The app exposes getConfig/setConfig/config in its WebSocket protocol.
  // Tune only a verified complete response, preserving capture mode and updater choices.
  function tuneCaptureConfig(config) {
    if (!configRequested || configSubmitted || socket?.readyState !== WebSocket.OPEN ||
        !config || typeof config !== 'object' || Array.isArray(config) ||
        !['auto_app_update', 'auto_lib_update', 'use_bit_blt_capture_mode'].every(k => typeof config[k] === 'boolean') ||
        !['capture_interval', 'capture_delay_on_error'].every(k =>
          Number.isSafeInteger(config[k]) && config[k] >= 0 && config[k] <= 60000)) return;
    configSubmitted = true;
    const next = {
      ...config,
      capture_interval: Math.min(config.capture_interval, 100),
      capture_delay_on_error: Math.min(config.capture_delay_on_error, 150),
    };
    if (next.capture_interval === config.capture_interval &&
        next.capture_delay_on_error === config.capture_delay_on_error) return;
    socket.send(JSON.stringify({ event: 'setConfig', data: next }));
    // No repeated init/uninit, polling captures, or concurrent image-recognition requests.
  }

  function handleMessage(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message?.event === 'config') {
      tuneCaptureConfig(message.data);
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
      heading = cameraHeading = null;
      clearMarker();
      show('티바트 지상 지도에서 추적할 수 있습니다');
      return;
    }
    const blocked = errorChannels(err);
    const allBlocked = blocked.has('all');
    // Direction-only samples and partial failures must not freeze valid headings.
    if (m === 0 && !allBlocked) {
      if (!blocked.has('heading') && Number.isFinite(a)) heading = ((-a % 360) + 360) % 360;
      if (!blocked.has('camera') && Number.isFinite(r)) cameraHeading = ((-r % 360) + 360) % 360;
    }
    const validPosition = m === 0 && !allBlocked && !blocked.has('position') &&
      Number.isFinite(x) && Number.isFinite(y) && !(x === 0 && y === 0);
    if (validPosition) {
      // Preserve fractional coordinates and every small movement; no distance threshold.
      position = toMapPosition(x, y);
      lastUpdate = Date.now();
      signalState = '정상';
    } else {
      signalState = '앱 위치 인식 대기';
    }
    // Share one browser frame per burst while retaining the most recent measurements.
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
        configRequested = true;
        configSubmitted = false;
        connection.send(JSON.stringify({ event: 'getConfig', data: null }));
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
        header { display:flex; align-items:center; justify-content:space-between; gap:8px; }
        header strong { margin:0; }
        header button { margin:0; }
        [hidden] { display:none !important; }
        #body { margin-top:10px; }
        input[type=range] { width:100%; margin:4px 0 0; }
        section.compact { width:160px; }
        .setting { font-size:12px; }
        button { margin: 0 3px 8px 0; padding: 5px 7px; cursor: pointer; }
        button:disabled { cursor: default; }
        output { margin: 0; overflow-wrap: anywhere; }
      </style>
      <section hidden aria-label="원신 위치 추적">
        <header><strong>원신 위치 추적</strong><button id="toggle" type="button" aria-expanded="true" aria-controls="body" aria-label="설정 접기">∨</button></header>
        <div id="body">
        <button id="connect" type="button">앱 실행 · 연결</button>
        <button id="stop" type="button" disabled>연결 해제</button>
        <label><input type="checkbox" checked> 캐릭터 따라가기</label>
        <label class="setting">화살표 크기 <span id="size-value"></span>
          <input id="size" type="range" min="24" max="128" step="1" aria-label="화살표 크기"></label>
        <label class="setting">화살표 불투명도 <span id="opacity-value"></span>
          <input id="opacity" type="range" min="10" max="100" step="1" aria-label="화살표 불투명도"></label>
        <output aria-live="polite">연결 대기</output>
        </div>
      </section>`;
    panel = root.querySelector('section');
    status = root.querySelector('output');
    connect = root.querySelector('#connect');
    stop = root.querySelector('#stop');
    follow = root.querySelector('input[type=checkbox]');
    const sizeControl = root.querySelector('#size');
    const opacityControl = root.querySelector('#opacity');
    const toggle = root.querySelector('#toggle');
    const body = root.querySelector('#body');
    const refreshSettings = () => {
      sizeControl.value = String(preferences.size);
      opacityControl.value = String(Math.round(preferences.opacity * 100));
      root.querySelector('#size-value').textContent = `${preferences.size}px`;
      root.querySelector('#opacity-value').textContent = `${Math.round(preferences.opacity * 100)}%`;
      body.hidden = preferences.collapsed;
      panel.classList.toggle('compact', preferences.collapsed);
      toggle.textContent = preferences.collapsed ? '∧' : '∨';
      toggle.setAttribute('aria-label', preferences.collapsed ? '설정 펼치기' : '설정 접기');
      toggle.title = preferences.collapsed ? '펼치기' : '접기';
      toggle.setAttribute('aria-expanded', String(!preferences.collapsed));
      applyMarkerAppearance();
    };
    sizeControl.addEventListener('input', () => {
      preferences.size = clamp(Number(sizeControl.value), 24, 128, 64);
      refreshSettings();
    });
    opacityControl.addEventListener('input', () => {
      preferences.opacity = clamp(Number(opacityControl.value) / 100, 0.1, 1, 1);
      refreshSettings();
    });
    sizeControl.addEventListener('change', savePreferences);
    opacityControl.addEventListener('change', savePreferences);
    toggle.addEventListener('click', () => {
      preferences.collapsed = !preferences.collapsed;
      refreshSettings(); savePreferences();
    });
    refreshSettings();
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
