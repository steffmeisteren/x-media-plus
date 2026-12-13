// ==UserScript==
// @name         X Media+
// @namespace    steffen.x.media-suite
// @version      0.1.12
// @description  Smart playback, audio controls and one-click media downloads for X.
// @author       Steffen; downloader adapted from Azuki
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @noframes
// @sandbox      raw
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @grant        GM_info
// @grant        GM_registerMenuCommand
// @connect      x.com
// @connect      twitter.com
// @connect      pbs.twimg.com
// @connect      video.twimg.com
// @require      https://cdn.jsdelivr.net/npm/fflate@0.8.2/umd/index.min.js
// @require      https://cdn.jsdelivr.net/npm/dayjs@1.11.13/dayjs.min.js
// @require      https://cdn.jsdelivr.net/npm/dayjs@1.11.13/plugin/utc.js
// @homepageURL  https://github.com/steffmeisteren/x-media-plus
// @updateURL    https://raw.githubusercontent.com/steffmeisteren/x-media-plus/main/x-media-plus.user.js
// @downloadURL  https://raw.githubusercontent.com/steffmeisteren/x-media-plus/main/x-media-plus.user.js
// ==/UserScript==

// Playback based on Smart Audio & No Auto Pause 2.3 (supplied by user).
// Downloader adapted from Azuki, One-Click X/Twitter Media Downloader 1.5.2 (MIT).
// Original: https://greasyfork.org/scripts/528890
// MIT notice for the downloader: Copyright (c) Azuki.
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

(function () {
  'use strict';
  const VERSION = GM_info.script.version;
  // Tampermonkey selects the execution world. Run playback directly instead of
  // creating a script tag. Keep privileged downloader functions in their closure.
  let diagnosticsSnapshot = () => ({ version: VERSION, playback: 'not initialized' });
  function playbackModule() {
  'use strict';
  const root = document.documentElement;
  // One instance per document, even if the same userscript is installed twice.
  if (root?.hasAttribute('data-xms-instance') || window.__xmsPlaybackInstalled) return false;
  window.__xmsPlaybackInstalled = true;
  if (root) root.setAttribute('data-xms-instance', VERSION);
  else document.addEventListener('DOMContentLoaded', () => document.documentElement.setAttribute('data-xms-instance', VERSION), {once:true});
  const read = (key, fallback) => {
    try { return JSON.parse(localStorage.getItem('xms_' + key)) ?? fallback; }
    catch { return fallback; }
  };
  const CFG = {
    switchMargin: 1.15,
    doubleClickFullscreen: read("doubleClickFullscreen", true),
    hideRepost: read("hideRepost", true),
    autoSound: read('autoSound', true),
    rememberVolume: read('rememberVolume', true),
    wheelVolume: read('wheelVolume', true),
    volumeHud: read('volumeHud', true),
    shortcuts: read('shortcuts', true),
    background: read('background', false),
    debug: read("debug", false),
  };


  const enabled = read('playback', true);
  const nativePause = HTMLMediaElement.prototype.pause;
  const mediaProto = HTMLMediaElement.prototype;
  const isVideo = v => v instanceof HTMLVideoElement;
  const now = () => performance.now();
  let pageHooks = false;
  try { pageHooks = typeof unsafeWindow !== 'undefined' && unsafeWindow.HTMLMediaElement.prototype === mediaProto; } catch {}
  let active = null, manualFocusUntil = 0, scheduled = false;
  let preferredVolume = Number(read('volume', 1));
  if (!(preferredVolume > 0 && preferredVolume <= 1)) preferredVolume = 1;
  const state = new WeakMap();
  const log = (...args) => { if (CFG.debug) console.debug('[X Media+]', ...args); };
  const stats = { audioCommands:0, audioReconciliations:0, autoplayDenied:0,
    fullscreenCommands:0, fullscreenEvents:0, playbackRecoveries:0, scans:0 };
  function get(v) {
    if (!state.has(v)) state.set(v, {
      target:null, manual:false, userPaused:false, blocked:false, audioInput:false,
      pending:null, startup:false, recovered:false, progressStart:null, fullscreen:null
    });
    return state.get(v);
  }
  function report() {
    document.documentElement?.setAttribute('data-xms-playback',
      `${enabled ? 'active' : 'manual controls only'} / native volume controls`);
  }
  const playerFor = v => v.closest('[data-testid="videoPlayer"]') || v.closest('[data-testid="videoComponent"]');
  const controlSelector = 'button, [role="button"], input[type="range"], [role="slider"], [role^="menuitem"], [role="option"]';
  const label = el => [el.getAttribute('aria-label'),el.getAttribute('title'),el.getAttribute('data-testid')].filter(Boolean).join(' ');
  const controlKind = el => {
    const l = label(el);
    if (/exit\s*full\s*screen|leave\s*full\s*screen|videoPlayerExitFullScreenButton|avslutt fullskjerm/i.test(l)) return 'exit';
    if (/full\s*screen|videoPlayerFullScreenButton|fullskjerm/i.test(l)) return 'fullscreen';
    if (/unmute|sound on|slå på lyd|opphev demping/i.test(l)) return 'unmute';
    if (/\bmute\b|sound off|demp lyd|videoPlayerMuteButton/i.test(l)) return 'mute';
    if (/volume|volum/i.test(l) || el.matches('input[type="range"][aria-label*="volume" i]')) return 'volume';
    if (/\bpause\b|videoPlayerPauseButton/i.test(l)) return 'pause';
    if (/\bplay\b|videoPlayerPlayButton|spill av/i.test(l)) return 'play';
    if (/settings|innstillinger|videoPlayerSettingsButton/i.test(l)) return 'settings';
    if (/quality|kvalitet/i.test(l + ' ' + el.textContent)) return 'quality';
    return '';
  };
  function controls(v) {
    const p = playerFor(v);
    if (!p) return [];
    return [...p.querySelectorAll(controlSelector)].filter(el => !el.disabled && el.getAttribute('aria-disabled') !== 'true');
  }
  const findControl = (v,kind) => controls(v).find(el => controlKind(el) === kind);
  const clickNative = el => { if (!el) return false; el.click(); return true; };
  function setAudio(v, target) {
    // No instance setters or synthetic range events. X owns its controls.
    try {
      if (target.muted && !v.muted) v.muted=true;
      if (Math.abs(v.volume-target.volume)>0.0001) v.volume=target.volume;
      if (!target.muted && v.muted) v.muted=false;
    } catch(e) { log('Audio write failed',e); }
  }
  function saveVolume(value) {
    if (value>0) { preferredVolume=value; if(CFG.rememberVolume) try{localStorage.setItem('xms_volume',JSON.stringify(value));}catch{} }
  }
  function requestPlay(v, reason, allowWhenDisabled=false) {
    const st=get(v);
    if ((!enabled&&!allowWhenDisabled) || active!==v || st.userPaused || st.pending ||
        !v.paused || v.ended || v.seeking || v.error ||
        (!v.currentSrc&&!v.getAttribute('src')&&!v.srcObject&&!v.querySelector('source[src]'))) return;
    const attempt={};
    st.pending=attempt;
    st.recovered=true;
    stats.playbackRecoveries++;
    const current=()=>state.get(v)===st && st.pending===attempt && active===v && v.isConnected;
    async function start(){
      try { await v.play(); }
      catch(e) {
        if(!current() || st.userPaused || st.audioInput)return;
        if(e.name!=='NotAllowedError'){log('Play failed',reason,e.name);return;}
        st.blocked=true;
        st.startup=false;
        stats.autoplayDenied++;
        if(!v.muted && !st.manual && st.target && !st.target.muted){
          v.muted=true;
          try { await v.play(); } catch(error){log('Muted play failed',error.name);}
        }
      } finally {
        if(st.pending===attempt){
          st.pending=null;
          if(st.startup && !v.paused)scheduleScan();
        }
      }
    }
    start();
  }
  function applyAudio(v,t,manual=false) {
    const st=get(v);
    st.target=t;
    st.manual=manual;
    st.blocked=false;
    st.startup=!manual && (v.paused || v.readyState<3);
    stats.audioCommands++;
    setAudio(v,t);
    if(manual){saveVolume(t.volume);showVolumeHud(v);}
  }
  function changeVolume(v,direction) {
    const base=v.muted?0:v.volume;
    const value=Math.max(0,Math.min(1,Math.round((base+direction*0.05)*10000)/10000));
    applyAudio(v,{muted:value===0,volume:value},true);
  }
  // Hide repost buttons.
  function installStyles() {
    const style = document.createElement('style');

    style.textContent = CFG.hideRepost ? `
      article [data-testid="retweet"],
      article [data-testid="unretweet"],
      article [role="group"] > div:has(> :is(
        [data-testid="retweet"],
        [data-testid="unretweet"]
      )) {
        display: none !important;
      }
    ` : '';

    document.documentElement.appendChild(style);
  }

  if (document.documentElement) {
    installStyles();
  } else {
    document.addEventListener(
      'DOMContentLoaded',
      installStyles,
      { once: true }
    );
  }


  function visibleScore(v) {
    if (!v.isConnected || v.ended) return 0;

    const r = v.getBoundingClientRect();

    if (r.width < 80 || r.height < 50) return 0;

    const x = Math.max(
      0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)
    );

    const y = Math.max(
      0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)
    );

    if (!x || !y) return 0;

    const fraction = (x * y) / (r.width * r.height);
    const area = (x * y) / (innerWidth * innerHeight);

    if (fraction < 0.25 || area < 0.015) return 0;

    const center = (
      Math.max(r.top, 0) +
      Math.min(r.bottom, innerHeight)
    ) / 2;

    const distance =
      Math.abs(center - innerHeight / 2) / innerHeight;

    return area * (1 - distance * 0.25);
  }

  function chooseVideo(videos) {
    const pip = document.pictureInPictureElement;

    if (isVideo(pip)) return pip;

    const fs = document.fullscreenElement;

    if (fs) {
      const v = isVideo(fs) ? fs : fs.querySelector('video');

      if (v) return v;
    }

    if (
      active &&
      now() < manualFocusUntil &&
      visibleScore(active) > 0
    ) {
      return active;
    }

    let best = null;
    let bestScore = 0;

    for (const v of videos) {
      const score = visibleScore(v);

      if (score > bestScore) {
        best = v;
        bestScore = score;
      }
    }

    const currentScore = active ? visibleScore(active) : 0;

    if (
      active &&
      best !== active &&
      currentScore > 0 &&
      bestScore < currentScore * CFG.switchMargin
    ) {
      return active;
    }

    return best;
  }


  function videoNear(node, x, y) {
    let el = node instanceof Element ? node : null;

    if (!el) return null;

    const player =
      el.closest('[data-testid="videoPlayer"]') ||
      el.closest('[data-testid="videoComponent"]');

    if (player) {
      const v = player.querySelector('video');

      if (isVideo(v)) return v;
    }

    for (let i = 0; el && i < 10; i++, el = el.parentElement) {
      const v = isVideo(el)
        ? el
        : el.querySelector('video');

      if (!v) continue;

      const r = v.getBoundingClientRect();

      if (
        x >= r.left - 8 &&
        x <= r.right + 8 &&
        y >= r.top - 8 &&
        y <= r.bottom + 8
      ) {
        return v;
      }
    }

    return null;
  }

  const sliderSelector = '[role="slider"],input[type="range"]';
  const controlBarSelector = '[data-testid="videoControlBar"], [role="menu"], [role^="menuitem"], [role="option"]';
  const volumeRegionSelector = '[data-testid*="volume" i], [aria-label*="volume" i], [aria-label*="volum" i]';
  function nativeVolumeHit(v,e) {
    const p=playerFor(v), hit=e.target;
    if(!p || !(hit instanceof Element) || !p.contains(hit))return false;
    // A distinct native control (e.g. mute or seek) keeps its own semantics.
    const slider=hit.closest(sliderSelector);
    if(slider)return controlKind(slider)==='volume' || !!slider.closest(volumeRegionSelector) ||
      slider.getAttribute('aria-orientation')==='vertical';
    const control=hit.closest(controlSelector);
    if(control && ['mute','unmute','play','pause','fullscreen','exit'].includes(controlKind(control)))return false;
    const region=hit.closest(volumeRegionSelector);
    if(region && p.contains(region) && !region.contains(v))return true;
    // Padding around a track can be the target. Stop at the control bar.
    for(let el=hit;el && el!==p && !el.matches(controlBarSelector);el=el.parentElement){
      if(el.contains(v))break;
      const track=el.querySelector(sliderSelector);
      if(!track)continue;
      if(el.querySelector('button,[role="button"]'))break;
      return controlKind(track)==='volume'||!!track.closest(volumeRegionSelector)||
        track.getAttribute('aria-orientation')==='vertical';
    }
    return false;
  }
  function videoSurface(e,v=videoNear(e.target,e.clientX,e.clientY)) {
    if(!v || e.target.closest?.(sliderSelector+','+volumeRegionSelector))return null;
    const r=v.getBoundingClientRect();
    if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom)return null;
    if(e.target instanceof Element){
      if(e.target.closest(controlBarSelector))return null;
      const control=e.target.closest(controlSelector+', input, select, textarea, a[href]');
      if(control){
        const kind=controlKind(control);
        // A full-player play overlay may act as a video surface. Sliders,
        // menus, settings and other native controls never do, whatever their size.
        if(!control.matches('button,[role="button"]') || (kind && !['play','pause'].includes(kind)))return null;
        const c=control.getBoundingClientRect();
        if(c.width<r.width*.5 || c.height<r.height*.5)return null;
      }
    }
    return v;
  }


  // Track pointer coordinates: X often places clickable overlays above <video>,
  // so video.matches(':hover') alone does not reliably identify the player.
  let pointer = null;
  const trackPointer = e => { pointer = { x: e.clientX, y: e.clientY }; };
  addEventListener('pointermove', trackPointer, { capture: true, passive: true });
  addEventListener('pointerdown', trackPointer, { capture: true, passive: true });

  function keyboardVideo(target) {
    const fs = document.fullscreenElement;
    if (fs) return isVideo(fs) ? fs : fs.querySelector('video');

    if (pointer) {
      const hit = document.elementFromPoint(pointer.x, pointer.y);
      const v = videoNear(hit, pointer.x, pointer.y);
      if (v && v.isConnected) {
        const r = v.getBoundingClientRect();
        if (pointer.x >= r.left && pointer.x <= r.right &&
            pointer.y >= r.top && pointer.y <= r.bottom) return v;
      }
    }
    // Also support keyboard focus within the player, including its controls.
    if (target instanceof Element) {
      const focused = isVideo(target) ? target :
        target.closest('[data-testid="videoPlayer"], [data-testid="videoComponent"]')?.querySelector('video');
      if (focused && visibleScore(focused) > 0) return focused;
    }
    // Covers a pointer already resting on the player when the script starts.
    if (active?.isConnected && visibleScore(active) > 0 &&
        (active.matches(':hover') || playerFor(active)?.matches(':hover'))) return active;
    return null;
  }

  let volumeHud = null;
  let hudTimer = 0;
  function hideVolumeHud() {
    clearTimeout(hudTimer);
    volumeHud?.remove();
    volumeHud = null;
  }
  function showVolumeHud(v) {
    if (!CFG.volumeHud) return;
    const fs = document.fullscreenElement;
    // A native fullscreen <video> cannot display custom DOM overlays.
    if (fs && (isVideo(fs) || !fs.contains(v))) return;
    const host = fs || document.body;
    if (!host) return;
    const r = v.getBoundingClientRect();
    const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
    const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
    if (right <= left || bottom - top < 40) return;
    const percent = v.muted ? 0 : Math.round(v.volume * 100);
    if (!volumeHud || !volumeHud.isConnected || volumeHud.parentNode !== host) {
      hideVolumeHud();
      volumeHud = document.createElement('div');
      volumeHud.id = 'xms-volume-hud';
      volumeHud.setAttribute('aria-hidden', 'true');
      Object.assign(volumeHud.style, {
        position: 'fixed', zIndex: '2147483647', pointerEvents: 'none',
        transform: 'translateX(-50%)', display: 'flex', alignItems: 'center', gap: '9px',
        padding: '8px 12px', borderRadius: '10px', background: 'rgba(15, 17, 20, .86)',
        color: '#fff', font: '600 13px/1.25 system-ui, sans-serif',
        fontVariantNumeric: 'tabular-nums', boxShadow: '0 2px 12px rgba(0,0,0,.25)',
        border: '1px solid rgba(255,255,255,.15)', boxSizing: 'border-box', whiteSpace: 'nowrap'
      });
      const label = document.createElement('span');
      label.className = 'xms-hud-label';
      const track = document.createElement('span');
      Object.assign(track.style, { width: '64px', height: '4px', borderRadius: '4px',
        background: 'rgba(255,255,255,.25)', overflow: 'hidden' });
      const fill = document.createElement('span');
      fill.className = 'xms-hud-fill';
      Object.assign(fill.style, { display: 'block', height: '100%', background: '#fff', borderRadius: '4px' });
      track.appendChild(fill);
      volumeHud.append(label, track);
      host.appendChild(volumeHud);
    }
    volumeHud.style.left = `${Math.max(0, (left + right) / 2)}px`;
    volumeHud.style.top = `${top + Math.min(16, (bottom - top - 34) / 2)}px`;
    volumeHud.querySelector('.xms-hud-label').textContent = `${percent}%`;
    volumeHud.querySelector('.xms-hud-fill').style.width = `${percent}%`;
    clearTimeout(hudTimer);
    hudTimer = setTimeout(hideVolumeHud, 1000);
  }
  addEventListener('fullscreenchange', hideVolumeHud);
  addEventListener('scroll', hideVolumeHud, { capture: true, passive: true });
  addEventListener('resize', hideVolumeHud);


  function select(v) {
    if (v===active) return;
    if(active){
      const previous=get(active);
      previous.pending=null;
      previous.startup=false;
      if(enabled&&!active.paused)nativePause.call(active);
    }
    active=v;
    if(!v) return;
    const st=get(v);
    st.recovered=false;
    st.progressStart=null;
    st.mediaKey ||= mediaKey(v);
    if(st.manual || st.audioInput || st.userPaused || st.blocked)return;
    if(CFG.autoSound)applyAudio(v,{muted:false,volume:CFG.rememberVolume?preferredVolume:(v.volume||1)});
  }
  function focus(v){select(v);manualFocusUntil=now()+2000;}
  // Fullscreen: native X button owns the transition. No requestFullscreen on
  // an arbitrary ancestor (X then cannot track/exit the same fullscreen).
  function setPlayback(v,paused,reason){
    const st=get(v);st.userPaused=paused;st.recovered=false;st.progressStart=null;
    if(paused)st.pending=null;
    if(v.paused===paused)return;
    const button=findControl(v,paused?'pause':'play');
    if(button)clickNative(button);
    else if(paused)nativePause.call(v);
    else requestPlay(v,reason,true);
  }
  function restorePlayback(v,paused){setPlayback(v,paused,'fullscreen restore');}
  function rememberFullscreen(v,paused){
    const st=get(v),transition={paused,from:document.fullscreenElement};st.fullscreen=transition;
    // Failed or non-Fullscreen-API transitions must not keep pause recovery suspended.
    setTimeout(()=>{if(st.fullscreen===transition)st.fullscreen=null;},2000);
  }
  function fullscreen(v,paused=v.paused){
    const st=get(v),fs=document.fullscreenElement;
    const button=findControl(v,fs&&(fs===v||fs.contains(v))?'exit':'fullscreen');
    if(!button){st.fullscreen='native control unavailable';log(st.fullscreen);return false;}
    rememberFullscreen(v,paused);stats.fullscreenCommands++;
    // Native button is clicked synchronously inside the real key/dblclick activation.
    clickNative(button);
    restorePlayback(v,paused);
    return true;
  }
  addEventListener('fullscreenchange',()=>{
    stats.fullscreenEvents++;
    if(active){const st=get(active);if(st.fullscreen&&typeof st.fullscreen==='object'){
      const target=st.fullscreen.paused;st.fullscreen=null;restorePlayback(active,target);
    }}
    scheduleScan();
  });
  let first=null,down=null;
  let sliderGesture=null, scanAfterDrag=false;
  const volumeSaveFrames=new WeakMap();
  function beginNativeVolume(v){
    const st=get(v);
    // A real native volume action hands audio ownership back to X. In
    // particular, do not focus/select the video, replay the slider's input,
    // synthesize a mute click or reinstall the old target after dragging.
    st.audioInput=true;st.manual=true;st.target=null;st.blocked=false;
    st.startup=false;
  }
  function finishNativeVolume(v){
    const prev=volumeSaveFrames.get(v);if(prev!==undefined)cancelAnimationFrame(prev);
    // Defer only bookkeeping until after X's native handlers have run.
    // Never defer a volume write: X performs all writes itself.
    const frame=requestAnimationFrame(()=>{
      volumeSaveFrames.delete(v);
      if(sliderGesture?.v===v&&!sliderGesture.ended)return;
      const st=get(v);st.audioInput=false;
      if(v.isConnected&&st.manual&&!st.target)saveVolume(v.volume);
    });
    volumeSaveFrames.set(v,frame);
  }
  function endSliderGesture(){
    if(sliderGesture&&!sliderGesture.ended){
      sliderGesture.ended=true;
      finishNativeVolume(sliderGesture.v);
      if(scanAfterDrag){scanAfterDrag=false;scheduleScan();}
    }
  }
  for(const type of ['pointerup','pointercancel'])addEventListener(type,e=>{
    if(sliderGesture?.id===e.pointerId)endSliderGesture();
  },true);
  addEventListener('blur',()=>{endSliderGesture();sliderGesture=null;first=null;down=null;});
  // Preserve input/change for native range controls, including keyboard and
  // accessibility input. No preventDefault or synthetic events on this path.
  for(const type of ['input','change'])addEventListener(type,e=>{
    if(!e.isTrusted)return;
    if(sliderGesture&&!sliderGesture.ended)return;
    if(!e.target.closest?.(sliderSelector+','+volumeRegionSelector))return;
    const v=videoNear(e.target,e.clientX,e.clientY);
    if(v&&nativeVolumeHit(v,e)){beginNativeVolume(v);finishNativeVolume(v);}
  },true);
  function handleNativeInput(e,v=videoNear(e.target,e.clientX,e.clientY)){
    if(!e.isTrusted||!v)return;
    const el=e.target.closest?.(controlSelector),kind=el?controlKind(el):'';
    if(!['mute','unmute','pause','play','fullscreen','exit'].includes(kind))return;
    const st=get(v);
    if(kind==='mute'||kind==='unmute'){
      beginNativeVolume(v);
      finishNativeVolume(v);
      return;
    }
    if(kind==='pause'||kind==='play'){
      st.userPaused=kind==='pause';st.recovered=false;st.progressStart=null;
      if(st.userPaused)st.pending=null;
    }else rememberFullscreen(v,v.paused);
    focus(v);
  }
  addEventListener('pointerdown',e=>{
    if(!e.isTrusted||!e.isPrimary)return;
    endSliderGesture();sliderGesture=null;
    const hit=videoNear(e.target,e.clientX,e.clientY);
    if(e.button===0&&hit&&nativeVolumeHit(hit,e)){
      first=null;down=null;
      sliderGesture={v:hit,id:e.pointerId,ended:false};
      beginNativeVolume(hit);return;
    }
    const v=videoSurface(e,hit);
    down=v&&e.button===0?{v,paused:v.paused}:null;
    if(!down)first=null;
    // Only a genuine video-surface gesture may unlock previously denied sound.
    if(down&&get(v).blocked&&!e.target.closest?.(controlSelector)){
      const st=get(v);st.blocked=false;st.recovered=false;
      if(st.target&&!st.target.muted)setAudio(v,st.target);
    }
  },true);
  addEventListener('click',e=>{
    if(!e.isTrusted)return;
    const hit=videoNear(e.target,e.clientX,e.clientY);
    if(e.detail>0&&sliderGesture&&e.button===0){
      const g=sliderGesture;endSliderGesture();finishNativeVolume(g.v);
      // A drag can retarget click to a common player ancestor. Only suppress
      // that stray surface click; genuine native slider clicks pass untouched.
      if(hit===g.v&&!nativeVolumeHit(hit,e)&&videoSurface(e,hit)){
        e.preventDefault();e.stopImmediatePropagation();
      }
      first=null;down=null;return;
    }
    if(hit&&nativeVolumeHit(hit,e)){
      first=null;down=null;beginNativeVolume(hit);finishNativeVolume(hit);return;
    }
    const v=videoSurface(e,hit);
    const c=e.target.closest?.(controlSelector);
    if(v&&down?.v===v&&e.button===0&&(!c||!controlKind(c)||['play','pause'].includes(controlKind(c)))){
      focus(v);
      if(e.detail===1)first=down;
      if(CFG.doubleClickFullscreen&&e.detail>1&&first?.v===v){e.preventDefault();e.stopImmediatePropagation();return;}
      e.preventDefault();e.stopImmediatePropagation();
      setPlayback(v,e.detail===1&&first?.v===v?!first.paused:!v.paused,'surface click');
    }else{first=null;down=null;handleNativeInput(e,hit);}
  },true);
  addEventListener('dblclick',e=>{
    if(!CFG.doubleClickFullscreen||!e.isTrusted||e.button!==0||sliderGesture)return;
    const v=videoSurface(e);if(!v||first?.v!==v||down?.v!==v)return;
    e.preventDefault();e.stopImmediatePropagation();focus(v);
    const paused=first.paused;first=null;fullscreen(v,paused);
  },true);
  addEventListener('wheel',e=>{
    if(!CFG.wheelVolume||!e.isTrusted||e.ctrlKey||!e.deltaY||sliderGesture&&!sliderGesture.ended)return;
    const fs=document.fullscreenElement;
    if(!fs)return; // In the timeline, never consume normal page scrolling.
    const v=videoSurface(e);if(!v||!(fs===v||fs.contains(v)))return;
    trackPointer(e);focus(v);e.preventDefault();e.stopImmediatePropagation();changeVolume(v,e.deltaY<0?1:-1);
  },{capture:true,passive:false});
  addEventListener('keydown',e=>{
    if(!e.isTrusted||e.altKey||e.ctrlKey||e.metaKey||e.isComposing)return;
    const focusedVideo=videoNear(e.target,NaN,NaN);
    if(focusedVideo&&nativeVolumeHit(focusedVideo,e)){
      if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','PageUp','PageDown'].includes(e.key)){
        beginNativeVolume(focusedVideo);finishNativeVolume(focusedVideo);
      }
      return; // native slider keyboard controls must not become player shortcuts
    }
    if(e.target.closest?.('input,textarea,select,[contenteditable],[role="textbox"]'))return;
    const key=e.key.toLowerCase(),v=key==='mediaplaypause'?active:keyboardVideo(e.target);
    if(!v)return;
    if([' ','spacebar','k','mediaplaypause'].includes(key)){
      if(!e.target.closest?.('button,[role="button"],[role="slider"]')){focus(v);get(v).userPaused=!v.paused;get(v).recovered=false;}return;
    }
    if(!CFG.shortcuts||!['m','f','arrowleft','arrowright','arrowup','arrowdown'].includes(key))return;
    if(key.startsWith('arrow')&&e.target.closest?.('[role="slider"]'))return;
    e.preventDefault();e.stopImmediatePropagation();if(e.repeat&&['m','f'].includes(key))return;focus(v);
    const st=get(v);
    if(key!=='m'&&st.blocked&&st.target&&!st.target.muted){st.blocked=false;st.recovered=false;setAudio(v,st.target);}
    if(key==='f')fullscreen(v);
    else if(key==='m')applyAudio(v,{muted:!v.muted&&v.volume>0,volume:v.volume||preferredVolume},true);
    else if(key==='arrowup'||key==='arrowdown')changeVolume(v,key==='arrowup'?1:-1);
    else if(Number.isFinite(v.duration))v.currentTime=Math.max(0,Math.min(v.duration,v.currentTime+(key==='arrowleft'?-5:5)));
  },true);
  // Automatic quality selection is deliberately suspended: the native
  // menu transaction could leave the menu open, and a reliable background
  // player API has not been established. Leave all quality decisions to X.
  // Keep xms_maxQuality in storage for a future verified implementation.
  addEventListener('pointerout',e=>{if(!e.relatedTarget)pointer=null;},true);
  function synchronize(){
    stats.scans++;
    if(document.hidden&&!CFG.background)return;
    if(sliderGesture && !sliderGesture.ended && sliderGesture.v.isConnected){
      scanAfterDrag=true;
      return;
    }
    const videos=[...document.querySelectorAll('video')];
    select(document.hidden&&CFG.background&&active?.isConnected?active:chooseVideo(videos));
    if(enabled)for(const v of videos)if(v!==active&&!v.paused)nativePause.call(v);
    if(!active)return;
    const v=active,st=get(v);
    if(st.audioInput || st.userPaused || (st.fullscreen && typeof st.fullscreen==='object'))return;
    // Reconcile a startup mute once after readiness. Never chase volumechange.
    if(st.startup && v.readyState>=3 && !st.pending && !st.blocked){
      st.startup=false;
      if(v.muted && !st.manual && !st.blocked && st.target && !st.target.muted){
        stats.audioReconciliations++;
        v.muted=false;
      }
    }
    if(enabled&&!st.recovered&&v.paused)requestPlay(v,'active video');
  }
  function scheduleScan(){if(scheduled||(document.hidden&&!CFG.background))return;scheduled=true;
    const run=()=>{scheduled=false;try{synchronize();}catch(e){log('Scan error',e);}};
    if(document.hidden)queueMicrotask(run);else requestAnimationFrame(run);
  }
  addEventListener('pause',e=>{
    const v=e.target;if(!isVideo(v)||v!==active||v.ended)return;const st=get(v);
    if(st.audioInput||st.fullscreen&&typeof st.fullscreen==='object')return;
    if(!st.userPaused&&!st.recovered)scheduleScan();
  },true);
  addEventListener('play',e=>{
    const v=e.target;if(!isVideo(v))return;const st=get(v);
    if(v===active&&st.userPaused&&enabled){nativePause.call(v);return;}
    scheduleScan();
  },true);
  addEventListener('playing',e=>{if(isVideo(e.target)){get(e.target).progressStart=e.target.currentTime;scheduleScan();}},true);
  addEventListener('timeupdate',e=>{const v=e.target;if(!isVideo(v)||v!==active)return;const st=get(v);
    // Rearm recovery only after actual playback has advanced, not on every
    // play/pause event, which could otherwise create an endless feedback loop.
    if(st.recovered&&!v.paused&&st.progressStart!==null&&v.currentTime-st.progressStart>=0.5)st.recovered=false;
  },true);
  function mediaKey(v){return (playerFor(v)?.closest('article')?.querySelector('a[href*="/status/"]')?.getAttribute('href')||'')+'|'+(v.getAttribute('poster')||'');}
  addEventListener('emptied',e=>{
    if(!isVideo(e.target))return;
    const st=get(e.target);
    st.pending=null;
    st.recovered=false;
  },true);
  addEventListener('loadstart',e=>{
    const v=e.target;if(!isVideo(v))return;
    // A quality switch may reload the same element. Preserve user intent
    // in that case; a new post/player gets new state.
    const st=get(v),post=mediaKey(v);
    if(st.mediaKey&&st.mediaKey!==post){state.delete(v);if(active===v)active=null;}
    const current=get(v);
    current.mediaKey=post;
    if(!current.pending)current.recovered=false;
    if(!current.manual&&!current.blocked&&current.target)current.startup=true;
    scheduleScan();
  },true);
  for(const event of ['loadedmetadata','canplay','seeked','resize','pageshow','enterpictureinpicture','leavepictureinpicture','popstate'])addEventListener(event,scheduleScan,{capture:true,passive:true});
  let scrollQueued=false;
  addEventListener('scroll',()=>{if(scrollQueued)return;scrollQueued=true;setTimeout(()=>{scrollQueued=false;scheduleScan();},120);},{capture:true,passive:true});
  addEventListener('visibilitychange',()=>{scheduleScan();});
  // Keep physical/media-session play and pause intentional, without wrapping
  // the global HTMLMediaElement.pause method.
  try{const ms=navigator.mediaSession;
    if(pageHooks&&ms?.setActionHandler){const original=ms.setActionHandler.bind(ms);
      ms.setActionHandler=function(action,handler){
        if(typeof handler==='function'&&['play','pause','stop'].includes(action)){const callback=handler;handler=function(...args){
          if(active){const st=get(active);st.userPaused=action!=='play';st.recovered=false;st.progressStart=null;}
          return callback.apply(this,args);
        };}
        return original(action,handler);
      };
    }
  }catch(e){log('Media session unavailable',e);}
  // Media readiness can precede layout. Observe existing and future elements,
  // including hidden players which later receive their first nonzero size.
  const visibility=new IntersectionObserver(scheduleScan,{threshold:[0,0.25,0.5,0.75,1]});
  const sizes=new ResizeObserver(scheduleScan);
  function track(v){
    if(v.isConnected){visibility.observe(v);sizes.observe(v);}
    else {visibility.unobserve(v);sizes.unobserve(v);}
  }
  function trackTree(node){
    if(node.nodeType!==1)return false;
    if(isVideo(node)){track(node);return true;}
    if(!node.childElementCount)return false;
    const videos=node.querySelectorAll('video');
    videos.forEach(track);
    return videos.length>0;
  }
  const observer=new MutationObserver(records=>{
    let changed=false;
    for(const record of records){
      for(const node of record.removedNodes)if(trackTree(node))changed=true;
      for(const node of record.addedNodes)if(trackTree(node))changed=true;
    }
    if(changed)scheduleScan();
  });
  observer.observe(document,{childList:true,subtree:true});
  document.querySelectorAll('video').forEach(track);
  function qualityObservations(){
    const counts={hlsPlaylists:0,mp4Resources:0,otherVideoResources:0};
    try {
      for(const entry of performance.getEntriesByType('resource')){
        const url=new URL(entry.name);
        if(url.hostname!=='video.twimg.com')continue;
        if(/\.m3u8$/i.test(url.pathname))counts.hlsPlaylists++;
        else if(/\.mp4$/i.test(url.pathname))counts.mp4Resources++;
        else counts.otherVideoResources++;
      }
    }catch{}
    return counts;
  }
  diagnosticsSnapshot=()=>{
    const v=active,st=v?get(v):null;
    return {version:VERSION,sandboxMode:GM_info.sandboxMode||'unknown',readyState:document.readyState,pageAudioGuard:false,pageRealm:pageHooks,settings:{playback:enabled,autoSound:CFG.autoSound,maxQuality:false, savedMaxQualityPreference:read("maxQuality",true)},
      active:v?{paused:v.paused,muted:v.muted,volume:v.volume,width:v.videoWidth,height:v.videoHeight,readyState:v.readyState,
        target:st.target,manual:st.manual,userPaused:st.userPaused,autoplayBlocked:st.blocked,startup:st.startup,pending:!!st.pending,
        quality:'native / automation suspended',decodedShortSide:Math.min(v.videoWidth,v.videoHeight),fullscreen:!!document.fullscreenElement,
        playerFound:!!playerFor(v),controls:controls(v).map(controlKind).filter(Boolean),controlTestIds:controls(v).map(el=>el.getAttribute('data-testid')).filter(id=>id&&/^(?:video|quality|settings|playback)/i.test(id)).slice(0,25)}:null,qualityAutomation:{mode:'suspended',reason:'no verified background quality API',observations:qualityObservations()},stats:{...stats}};
  };
  if(document.documentElement)report();else document.addEventListener('DOMContentLoaded',report,{once:true});
  scheduleScan();return true;
  }
  try { if(playbackModule()===false)return; }
  catch(error){console.error('[X Media+] Playback initialization failed',error);}

  function downloaderModule() {
    dayjs.extend(dayjs_plugin_utc);

    "use strict";

    const readSuite = (key, fallback) => {
        try { const value = JSON.parse(localStorage.getItem('xms_' + key)); return typeof value === 'boolean' ? value : fallback; }
        catch { return fallback; }
    };
    const suiteOptions = [
        ['playback', 'Smart playback and auto-pause protection', true],
        ['autoSound', 'Automatically enable sound', true],
        ['rememberVolume', 'Remember volume', true],
        ['doubleClickFullscreen', 'Double-click fullscreen', true],
        ['wheelVolume', 'Mouse wheel volume in fullscreen (5%)', true],
        ['volumeHud', 'On-screen volume indicator', true],
        ['shortcuts', 'Video keyboard shortcuts', true],
        ['background', 'Background playback', false],
        ['hideRepost', 'Hide repost buttons', true],
        ['downloads', 'Download buttons', true],
        ['desktopZip', 'ZIP archive on desktop', false],
        ['debug', 'Playback debug logging', false],
    ];

    let enableDownloadHistorySync = localStorage.getItem('twdl_enableSync') === 'true';

    let filenameFormat = (localStorage.getItem('twdl_filenameFormat') || '{userId}-{postId}-{mediaType}{index}').replace(/\.?{ext}$/, '');

    let postTimeFormat = localStorage.getItem('twdl_postTimeFormat') || 'YYYYMMDD_HHmmss';

    let downloadMode = localStorage.getItem('twdl_downloadMode') || 'blob';

    const generateFilename = (filenameElements, mediaTypeLabel, index, ext) => {
        const { userId, userName, postId, postTime } = filenameElements;

        const formattedPostTime = dayjs(postTime).format(postTimeFormat);

        const baseName = filenameFormat
            .replace(/{userId}/g, userId)
            .replace(/{userName}/g, userName)
            .replace(/{postId}/g, postId)
            .replace(/{postTime}/g, formattedPostTime)
            .replace(/{mediaType}/g, mediaTypeLabel)
            .replace(/{index}/g, index);

        const cleaned = baseName.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').slice(0, 180) || postId;
        return `${/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned) ? '_' : ''}${cleaned}.${ext}`;
    };

    const gmFetch = (infoOrUrl, options = {}) =>
        new Promise((resolve, reject) => {
            const info = typeof infoOrUrl === 'string' ? { url: infoOrUrl } : { ...infoOrUrl };

            info.method = options.method || info.method || 'GET';
            info.headers = options.headers || info.headers || {};
            if (options.body) info.data = options.body;
            info.responseType = options.responseType;
            info.timeout = 60000;
            if (options.onProgress) info.onprogress = options.onProgress;
            if (options.anonymous) info.anonymous = true;

            info.onload = res => {
                resolve({
                    ok: res.status >= 200 && res.status < 300,
                    status: res.status,
                    response: res.response,
                    json: () => Promise.resolve(res.response),
                    text: () => Promise.resolve(
                        typeof res.response === 'string' ? res.response : JSON.stringify(res.response)
                    ),
                    blob: () => {
                        if (res.response instanceof Blob) {
                            return Promise.resolve(res.response);
                        }
                        return Promise.resolve(new Blob([res.response]));
                    }
                });
            };
            info.onerror = (error) => {
                console.error("GM_xmlhttpRequest error:", error);
                reject(new Error(`GM_xmlhttpRequest failed: status=${error.status}, statusText=${error.statusText || 'N/A'}`));
            };
            info.onabort = () => reject(new Error('GM_xmlhttpRequest aborted'));
            info.ontimeout = () => reject(new Error('GM_xmlhttpRequest timed out'));

            GM_xmlhttpRequest(info);
        });

    const DB_NAME = 'DownloadHistoryDB';
    const DB_VERSION = 1;
    const STORE_NAME = 'downloadedPosts';

    let dbPromise = null;
    let downloadedPostsCache = new Set();

    const openDB = () => {
        if (dbPromise) return dbPromise;
        dbPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(DB_NAME, DB_VERSION);
            request.onupgradeneeded = function (event) {
                const db = request.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME, { keyPath: 'postId' });
                }
            };
            request.onsuccess = function () {
                resolve(request.result);
            };
            request.onerror = function () {
                reject(request.error);
            };
        });
        return dbPromise;
    };

    const loadDownloadedPostsCache = () => {
        getDownloadedPostIdsIndexedDB()
            .then(ids => {
                downloadedPostsCache = new Set(ids);
            })
            .catch(err => console.error("IndexedDB 読み込みエラー:", err));
    };

    const getDownloadedPostIdsIndexedDB = () => {
        return openDB().then(db => {
            return new Promise((resolve, reject) => {
                const transaction = db.transaction(STORE_NAME, 'readonly');
                const store = transaction.objectStore(STORE_NAME);
                const request = store.getAllKeys();
                request.onsuccess = function () {
                    resolve(request.result);
                };
                request.onerror = function () {
                    reject(request.error);
                };
            });
        });
    };

    const markPostAsDownloadedIndexedDB = (postId) => {
        return openDB().then(db => {
            return new Promise((resolve, reject) => {
                const transaction = db.transaction(STORE_NAME, 'readwrite');
                const store = transaction.objectStore(STORE_NAME);
                const request = store.put({ postId: postId });
                transaction.oncomplete = () => { downloadedPostsCache.add(postId); resolve(); };
                transaction.onerror = () => reject(transaction.error || request.error);
                transaction.onabort = () => reject(transaction.error || new Error('History transaction aborted'));
            });
        });
    };

    loadDownloadedPostsCache();

    const isMobile = /android|iphone|ipad|mobile/.test(navigator.userAgent.toLowerCase());
    const isAppleMobile = /iphone|ipad/.test(navigator.userAgent.toLowerCase());
    const userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

    const createApiHeaders = () => {
        const GUEST_AUTHORIZATION = "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

        const headers = {
            'authorization': GUEST_AUTHORIZATION,
            'x-csrf-token': getCookie('ct0'),
            'x-twitter-client-language': 'en',
            'x-twitter-active-user': 'yes',
            'content-type': 'application/json'
        };

        const guestToken = getCookie('gt');
        if (guestToken) {
            headers['x-guest-token'] = guestToken;
        } else {
            headers['x-twitter-auth-type'] = 'OAuth2Session';
        }

        return headers;
    };

    const getCurrentLanguage = () => document.documentElement.lang || 'en';
    const getMainTweetUrl = (cell) => {
        let timeEl = cell.querySelector('article[data-testid="tweet"] a[href*="/status/"][role="link"] time');
        if (timeEl && timeEl.parentElement) return timeEl.parentElement.href;
        return cell.querySelector('article[data-testid="tweet"] a[href*="/status/"]')?.href || "";
    };
    const getCookie = (name) => {
        const cookies = Object.fromEntries(document.cookie.split(';').filter(n => n.includes('=')).map(n => n.split('=').map(decodeURIComponent).map(s => s.trim())));
        return name ? cookies[name] : cookies;
    };
    const getMediaInfoFromUrl = (url) => {
        if (url.includes('pbs.twimg.com/media/')) {
            const extMatch = url.match(/format=([a-zA-Z0-9]+)/);
            const ext = extMatch ? extMatch[1] : 'jpg';
            return { ext: ext, typeLabel: 'img' };
        } else if (url.includes('video.twimg.com/ext_tw_video/') || url.includes('video.twimg.com/tweet_video/') || url.includes('video.twimg.com/amplify_video/')) {
            let ext = 'mp4';
            if (!url.includes('video.twimg.com/tweet_video/')) {
                const pathMatch = url.split('?')[0].match(/\.([a-zA-Z0-9]+)$/);
                if (pathMatch) ext = pathMatch[1];
            }
            const typeLabel = url.includes('tweet_video') ? 'gif' : 'video';
            return { ext: ext, typeLabel: typeLabel };
        }
        return { ext: 'jpg', typeLabel: 'img' };
    };

    const fetchTweetDetailWithGraphQL = async (postId) => {
        const TWEET_RESULT_BY_REST_ID_QUERY_ID = "zAz9764BcLZOJ0JU2wrd1A";

        const TWEET_DETAIL_FEATURES = {
            "creator_subscriptions_tweet_preview_api_enabled": true,
            "premium_content_api_read_enabled": false,
            "communities_web_enable_tweet_community_results_fetch": true,
            "c9s_tweet_anatomy_moderator_badge_enabled": true,
            "responsive_web_grok_analyze_button_fetch_trends_enabled": false,
            "responsive_web_grok_analyze_post_followups_enabled": false,
            "responsive_web_jetfuel_frame": false,
            "responsive_web_grok_share_attachment_enabled": true,
            "articles_preview_enabled": true,
            "responsive_web_edit_tweet_api_enabled": true,
            "graphql_is_translatable_rweb_tweet_is_translatable_enabled": true,
            "view_counts_everywhere_api_enabled": true,
            "longform_notetweets_consumption_enabled": true,
            "responsive_web_twitter_article_tweet_consumption_enabled": true,
            "tweet_awards_web_tipping_enabled": false,
            "responsive_web_grok_show_grok_translated_post": false,
            "responsive_web_grok_analysis_button_from_backend": false,
            "creator_subscriptions_quote_tweet_preview_enabled": false,
            "freedom_of_speech_not_reach_fetch_enabled": true,
            "standardized_nudges_misinfo": true,
            "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
            "longform_notetweets_rich_text_read_enabled": true,
            "longform_notetweets_inline_media_enabled": true,
            "profile_label_improvements_pcf_label_in_post_enabled": true,
            "rweb_tipjar_consumption_enabled": true,
            "verified_phone_label_enabled": false,
            "responsive_web_grok_image_annotation_enabled": true,
            "responsive_web_graphql_skip_user_profile_image_extensions_enabled": false,
            "responsive_web_graphql_timeline_navigation_enabled": true,
            "responsive_web_enhance_cards_enabled": false
        };

        const TWEET_DETAIL_FIELD_TOGGLES = {
            "withArticleRichContentState": true, "withArticlePlainText": false,
            "withGrokAnalyze": false, "withDisallowedReplyControls": false
        };

        const variables = {
            "tweetId": postId, "withCommunity": false,
            "includePromotedContent": false, "withVoice": false
        };

        const apiUrl = `https://x.com/i/api/graphql/${TWEET_RESULT_BY_REST_ID_QUERY_ID}/TweetResultByRestId`;
        const url = `${apiUrl}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(TWEET_DETAIL_FEATURES))}&fieldToggles=${encodeURIComponent(JSON.stringify(TWEET_DETAIL_FIELD_TOGGLES))}`;

        const headers = createApiHeaders();
        if (!headers) {
            throw new Error('tweetResultByRestId headers not available.');
        }

        const res = await gmFetch(url, { headers, responseType: 'json' });
        if (!res.ok) throw new Error(`TweetResultByRestId failed: ${res.status}`);

        return res.json();
    };

    const fetchBookmarkSearchTimeline = async (userId, postTime) => {
        const BOOKMARK_SEARCH_TIMELINE_QUERY_ID = "6u3VcFdASPZrP2wkuU3C3A";

        const BOOKMARK_SEARCH_FEATURES = {
            "rweb_video_screen_enabled": false,
            "payments_enabled": false,
            "profile_label_improvements_pcf_label_in_post_enabled": true,
            "rweb_tipjar_consumption_enabled": true,
            "verified_phone_label_enabled": false,
            "creator_subscriptions_tweet_preview_api_enabled": true,
            "responsive_web_graphql_timeline_navigation_enabled": true,
            "responsive_web_graphql_skip_user_profile_image_extensions_enabled": false,
            "premium_content_api_read_enabled": false,
            "communities_web_enable_tweet_community_results_fetch": true,
            "c9s_tweet_anatomy_moderator_badge_enabled": true,
            "responsive_web_grok_analyze_button_fetch_trends_enabled": false,
            "responsive_web_grok_analyze_post_followups_enabled": true,
            "responsive_web_jetfuel_frame": true,
            "responsive_web_grok_share_attachment_enabled": true,
            "articles_preview_enabled": true,
            "responsive_web_edit_tweet_api_enabled": true,
            "graphql_is_translatable_rweb_tweet_is_translatable_enabled": true,
            "view_counts_everywhere_api_enabled": true,
            "longform_notetweets_consumption_enabled": true,
            "responsive_web_twitter_article_tweet_consumption_enabled": true,
            "tweet_awards_web_tipping_enabled": false,
            "responsive_web_grok_show_grok_translated_post": false,
            "responsive_web_grok_analysis_button_from_backend": false,
            "creator_subscriptions_quote_tweet_preview_enabled": false,
            "freedom_of_speech_not_reach_fetch_enabled": true,
            "standardized_nudges_misinfo": true,
            "tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled": true,
            "longform_notetweets_rich_text_read_enabled": true,
            "longform_notetweets_inline_media_enabled": true,
            "responsive_web_grok_image_annotation_enabled": true,
            "responsive_web_grok_community_note_auto_translation_is_enabled": false,
            "responsive_web_enhance_cards_enabled": false
        };

        const formattedSinceTime = dayjs(postTime).utc().format('YYYY-MM-DD_HH:mm:ss_UTC');
        const formattedUntilTime = dayjs(postTime).utc().add(1, 'second').format('YYYY-MM-DD_HH:mm:ss_UTC');
        const rawQuery = `from:${userId} since:${formattedSinceTime} until:${formattedUntilTime}`;
        const variables = { "rawQuery": rawQuery, "count": 20 };

        const apiUrl = `https://x.com/i/api/graphql/${BOOKMARK_SEARCH_TIMELINE_QUERY_ID}/BookmarkSearchTimeline`;
        const url = `${apiUrl}?variables=${encodeURIComponent(JSON.stringify(variables))}&features=${encodeURIComponent(JSON.stringify(BOOKMARK_SEARCH_FEATURES))}`;

        const headers = createApiHeaders();
        if (!headers) {
            throw new Error('BookmarkSearchTimeline headers not available.');
        }

        const res = await gmFetch(url, { headers, responseType: 'json' });
        if (!res.ok) throw new Error(`BookmarkSearchTimeline failed: ${res.status}`);

        return res.json();
    };

    const twdlcss = `
    span[id^="ezoic-pub-ad-placeholder-"], .ez-sidebar-wall, span[data-ez-ph-id], .ez-sidebar-wall-ad, .ez-sidebar-wall {display:none !important}
    .tmd-down {margin-left: 2px !important; order: 99; justify-content: inherit; display: inline-grid; transform: rotate(0deg) scale(1) translate3d(0px, 0px, 0px);}
    .tmd-down:hover > div > div > div > div {color: rgba(29, 161, 242, 1.0);}
    .tmd-down:hover > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.1);}
    .tmd-down:active > div > div > div > div > div {background-color: rgba(29, 161, 242, 0.2);}
    .tmd-down:hover svg {color: rgba(29, 161, 242, 1.0);}
    .tmd-down:hover div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.1);}
    .tmd-down:active div:first-child:not(:last-child) {background-color: rgba(29, 161, 242, 0.2);}
    .tmd-down g {display: none;}
    .tmd-down.download g.download, .tmd-down.loading g.loading, .tmd-down.failed g.failed, .tmd-down.completed g.completed {display: unset;}
    .tmd-down.loading svg g.loading {animation: spin 1s linear infinite !important; transform-box: fill-box; transform-origin: center;}
    @keyframes spin {0% {transform: rotate(0deg);} 100% {transform: rotate(360deg);}}
    .tweet-detail-action-item {width: 20% !important;}

    /* 設定モーダル用CSS (ライトモード/デフォルト) */
    #twdl-settings-modal { position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; background: rgba(0,0,0,0.5); z-index: 9999; display: flex; justify-content: center; align-items: center; }
    #twdl-settings-content { background: #ffffff; color: #0f1419; border-radius: 16px; padding: 24px; width: 90%; max-width: 480px; max-height: 85vh; overflow-y: auto; box-sizing: border-box; box-shadow: 0 0 15px rgba(0,0,0,0.2); font-family: TwitterChirp, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    .twdl-modal-header { font-size: 20px; font-weight: bold; margin-bottom: 20px; display: flex; justify-content: space-between; align-items: center; }
    .twdl-close-btn { cursor: pointer; font-size: 24px; padding: 5px; line-height: 1; border-radius: 50%; width: 32px; height: 32px; display: flex; justify-content: center; align-items: center; }
    .twdl-close-btn:hover { background: rgba(15, 20, 25, 0.1); }
    .twdl-input-field { width: 100%; padding: 10px; border: 1px solid #cfd9de; border-radius: 4px; box-sizing: border-box; background: transparent; color: inherit; margin-top: 8px; font-size: 15px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace !important; }

    /* Xの htmlタグの color-scheme に連動してダークモードUIを適用 */
    html[style*="color-scheme: dark"] #twdl-settings-content { background: rgb(22, 24, 28); color: #e7e9ea; }
    html[style*="color-scheme: dark"] .twdl-close-btn:hover { background: rgba(255, 255, 255, 0.1); }
    html[style*="color-scheme: dark"] .twdl-input-field { border-color: #38444d; color: #e7e9ea; }

    /* 設定メニューのホバーエフェクト */
    a[data-testid="twdlSettingsLink"] { transition: background-color 0.2s; }
    html[style*="color-scheme: light"] a[data-testid="twdlSettingsLink"]:hover { background-color: rgb(247, 249, 249) !important; }
    html[style*="color-scheme: dark"] a[data-testid="twdlSettingsLink"]:hover { background-color: rgb(22, 24, 28) !important; }
    `;
    const newStyle = document.createElement('style');
    newStyle.id = 'twdlcss';
    newStyle.innerHTML = twdlcss;
    document.head.parentNode.insertBefore(newStyle, document.head);

    const openSettingsModal = () => {
        if (document.getElementById('twdl-settings-modal')) return;

        const modal = document.createElement('div');
        modal.id = 'twdl-settings-modal';

        const lang = getCurrentLanguage();
        const titleText = 'X Media+';

        modal.innerHTML = `
            <div id="twdl-settings-content">
                <div class="twdl-modal-header">
                    <span>${titleText} v${VERSION}</span>
                    <div class="twdl-close-btn" role="button" tabindex="0" aria-label="Close">&times;</div>
                </div>
                <section style="margin-bottom:20px">
                    <h3 style="margin:0 0 10px">Playback &amp; interface</h3>
                    <p id="xms-status" style="font-size:13px;margin:0 0 12px"></p>
                    ${suiteOptions.map(([key, label, fallback]) => `<label style="display:flex;align-items:center;gap:10px;margin:8px 0"><input type="checkbox" data-xms-setting="${key}" ${readSuite(key, fallback) ? 'checked' : ''}>${label}</label>`).join('')}
                    <p id="xms-quality-status" style="font-size:13px;line-height:1.4;margin:12px 0"><strong>Maximum playback quality — temporarily unavailable.</strong><br>Use X's native video quality menu. Your saved preference is retained.</p>
                    <button type="button" id="xms-reload" style="border:1px solid #536471;border-radius:9999px;padding:8px 14px;background:transparent;color:inherit;cursor:pointer">Reload to apply</button>
                </section>
                <h3>Downloads &amp; history</h3>

                <div style="margin-bottom: 20px;">
                    <label style="display: flex; align-items: center; cursor: pointer; font-size: 15px;">
                        <input type="checkbox" id="twdl-sync-checkbox" ${enableDownloadHistorySync ? 'checked' : ''} style="margin: 0 12px 0 0; width: 18px; height: 18px;">
                        <span>${lang === 'ja' ? 'ブックマークを利用した履歴の同期を有効にする' : 'Enable online history sync using bookmarks'}</span>
                    </label>
                </div>

                <div style="margin-bottom: 20px;">
                    <label style="display: flex; align-items: center; cursor: pointer; font-size: 15px;">
                        <input type="checkbox" id="twdl-downloadmode-checkbox" ${downloadMode === 'dataurl' ? 'checked' : ''} style="margin: 0 12px 0 0; width: 18px; height: 18px;">
                        <span>${lang === 'ja' ? 'iOSでData URL形式のダウンロードを強制する（旧仕様）' : 'Force Data URL download on iOS (Legacy)'}</span>
                    </label>
                </div>

                <div style="margin-bottom: 20px;">
                    <label style="font-size: 15px; font-weight: bold;">
                        ${lang === 'ja' ? '日時のフォーマット (dayjs形式)' : 'Date/Time Format (dayjs)'}
                    </label>
                    <input type="text" id="twdl-posttime-input" class="twdl-input-field" >
                    <div style="font-size: 12px; color: #536471; margin-top: 6px; line-height: 1.4;">
                        ${lang === 'ja' ? '例: YYYYMMDD_HHmmss' : 'Ex: YYYYMMDD_HHmmss'}
                    </div>
                </div>

                <div style="margin-bottom: 24px;">
                    <label style="font-size: 15px; font-weight: bold;">
                        ${lang === 'ja' ? 'ファイル名のフォーマット' : 'Filename Format'}
                    </label>
                    <div style="display: flex; align-items: center; margin-top: 8px;">
                        <input type="text" id="twdl-filename-input" class="twdl-input-field" style="margin-top: 0; flex: 1;" >
                        <span style="margin-left: 8px; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace !important; color: #536471;">.ext</span>
                    </div>
                    <div style="font-size: 12px; color: #536471; margin-top: 6px; line-height: 1.4;">
                        ${lang === 'ja' ? '変数: {userId}, {userName}, {postId}, {postTime}, {mediaType}, {index}' : 'Variables: {userId}, {userName}, {postId}, {postTime}, {mediaType}, {index}'}
                    </div>
                </div>

                <div style="display: flex; flex-direction: column; gap: 12px;">
                    <button id="twdl-export-btn" style="padding: 12px; background: #1DA1F2; color: white; border: none; border-radius: 9999px; font-size: 15px; font-weight: bold; cursor: pointer; transition: 0.2s; font-family: inherit;">
                        ${lang === 'ja' ? '履歴データをエクスポート' : 'Export History Data'}
                    </button>
                    <button id="twdl-import-btn" style="padding: 12px; background: transparent; border: 1px solid #1DA1F2; color: #1DA1F2; border-radius: 9999px; font-size: 15px; font-weight: bold; cursor: pointer; transition: 0.2s; font-family: inherit;">
                        ${lang === 'ja' ? '履歴データをインポート' : 'Import History Data'}
                    </button>
                    <input type="file" id="twdl-file-input" accept=".json" style="display: none;">
                </div>
            </div>
        `;

        document.body.appendChild(modal);
        modal.querySelector('#xms-status').textContent = 'Playback module: ' + (document.documentElement.getAttribute('data-xms-playback') || 'not confirmed') + ' | Downloader: ready';
        modal.querySelector('#twdl-posttime-input').value = postTimeFormat;
        modal.querySelector('#twdl-filename-input').value = filenameFormat;
        for (const input of modal.querySelectorAll('[data-xms-setting]')) {
            input.addEventListener('change', () => localStorage.setItem('xms_' + input.dataset.xmsSetting, JSON.stringify(input.checked)));
        }
        modal.querySelector('#xms-reload').addEventListener('click', () => location.reload());
        modal.addEventListener('keydown', e => { if (e.key === 'Escape') modal.remove(); });

        modal.querySelector('.twdl-close-btn').addEventListener('click', () => modal.remove());
        modal.addEventListener('click', (e) => {
            if (e.target === modal) modal.remove();
        });

        modal.querySelector('#twdl-sync-checkbox').addEventListener('change', (e) => {
            enableDownloadHistorySync = e.target.checked;
            localStorage.setItem('twdl_enableSync', enableDownloadHistorySync);
        });

        modal.querySelector('#twdl-downloadmode-checkbox').addEventListener('change', (e) => {
            downloadMode = e.target.checked ? 'dataurl' : 'blob';
            localStorage.setItem('twdl_downloadMode', downloadMode);
        });

        modal.querySelector('#twdl-posttime-input').addEventListener('input', (e) => {
            postTimeFormat = e.target.value;
            localStorage.setItem('twdl_postTimeFormat', postTimeFormat);
        });

        modal.querySelector('#twdl-filename-input').addEventListener('input', (e) => {
            filenameFormat = e.target.value;
            localStorage.setItem('twdl_filenameFormat', filenameFormat);
        });

        modal.querySelector('#twdl-export-btn').addEventListener('click', async () => {
            try {
                const ids = await getDownloadedPostIdsIndexedDB();
                const blob = new Blob([JSON.stringify(ids)], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `twdl_history_${dayjs().format('YYYYMMDD_HHmmss')}.json`;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
            } catch (err) {
                console.error("Export Error:", err);
                alert(lang === 'ja' ? 'エクスポートに失敗しました' : 'Export failed');
            }
        });

        const fileInput = modal.querySelector('#twdl-file-input');
        modal.querySelector('#twdl-import-btn').addEventListener('click', () => {
            fileInput.click();
        });

        fileInput.addEventListener('change', (e) => {
            const file = e.target.files[0];
            if (!file) return;

            const reader = new FileReader();
            reader.onload = async (event) => {
                try {
                    const importedIds = JSON.parse(event.target.result);
                    if (!Array.isArray(importedIds) || !importedIds.every(id => typeof id === "string" && /^\d+$/.test(id))) throw new Error("Invalid JSON format");

                    const db = await openDB();
                    const transaction = db.transaction(STORE_NAME, 'readwrite');
                    const store = transaction.objectStore(STORE_NAME);

                    let addedCount = 0;
                    importedIds.forEach(id => {
                        if (!downloadedPostsCache.has(id)) {
                            store.put({ postId: id });
                            downloadedPostsCache.add(id);
                            addedCount++;
                        }
                    });

                    transaction.oncomplete = () => {
                        alert(lang === 'ja' ? `インポート完了: 新たに ${addedCount} 件の履歴を追加しました` : `Import Complete: Added ${addedCount} new records`);
                        fileInput.value = '';
                    };
                } catch (err) {
                    console.error("Import Error:", err);
                    alert(lang === 'ja' ? 'インポート失敗: 正しいJSONファイルを選択してください' : 'Import Failed: Please select a valid JSON file');
                }
            };
            reader.readAsText(file);
        });
    };

    const injectSettingsMenu = () => {
        if (!window.location.pathname.startsWith('/settings')) return;

        const helpCenterLink = document.querySelector('a[data-testid="helpCenterLink"]');
        if (!helpCenterLink) return;

        if (document.querySelector('a[data-testid="twdlSettingsLink"]')) return;

        const settingsLink = helpCenterLink.cloneNode(true);

        settingsLink.setAttribute('data-testid', 'twdlSettingsLink');
        settingsLink.href = "#";

        const textSpan = settingsLink.querySelector('span');
        if (textSpan) {
            textSpan.textContent = 'X Media+';
        }

        const svgIcon = settingsLink.querySelector('svg');
        if (svgIcon) {
            svgIcon.innerHTML = `<g><path d="M19.14,12.94c0.04-0.3,0.06-0.61,0.06-0.94c0-0.32-0.02-0.64-0.06-0.94l2.03-1.58c0.18-0.14,0.23-0.41,0.12-0.61 l-1.92-3.32c-0.12-0.22-0.37-0.29-0.59-0.22l-2.39,0.96c-0.5-0.38-1.03-0.7-1.62-0.94L14.4,2.81c-0.04-0.24-0.24-0.41-0.48-0.41 h-3.84c-0.24,0-0.43,0.17-0.47,0.41L9.25,5.35C8.66,5.59,8.12,5.92,7.63,6.29L5.24,5.33c-0.22-0.08-0.47,0-0.59,0.22L2.73,8.87 C2.62,9.08,2.66,9.34,2.86,9.48l2.03,1.58C4.84,11.36,4.8,11.69,4.8,12s0.02,0.64,0.06,0.94l-2.03,1.58 c-0.18,0.14-0.23,0.41-0.12,0.61l1.92,3.32c0.12,0.22,0.37,0.29,0.59,0.22l2.39-0.96c0.5,0.38,1.03,0.7,1.62,0.94l0.36,2.54 c0.05,0.24,0.24,0.41,0.48,0.41h3.84c0.24,0,0.43-0.17,0.47-0.41l0.36-2.54c0.59-0.24,1.13-0.56,1.62-0.94l2.39,0.96 c0.22,0.08,0.47,0,0.59-0.22l1.92-3.32c0.12-0.22,0.07-0.49-0.12-0.61L19.14,12.94z M12,15.6c-1.93,0-3.5-1.57-3.5-3.5 s1.57-3.5,3.5-3.5s3.5,1.57,3.5,3.5S13.93,15.6,12,15.6z" fill="currentColor"></path></g>`;
        }

        settingsLink.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            openSettingsModal();
        });

        const wrapperDiv = document.createElement('div');
        wrapperDiv.className = 'css-175oi2r';
        wrapperDiv.setAttribute('data-testid', 'activeRoute');
        wrapperDiv.appendChild(settingsLink);

        const parentDiv = helpCenterLink.parentElement;
        if (parentDiv) {
            parentDiv.insertBefore(wrapperDiv, helpCenterLink);
        }
    };

    const getNoImageMessage = () => {
        const lang = getCurrentLanguage();
        return lang === 'ja' ? "このツイートには画像または動画がありません！" : "There is no image or video in this tweet!";
    };

    const getAlreadyBookmarkedMessage = () => {
        const lang = getCurrentLanguage();
        if (lang === 'ja') {
            return window.confirm('この投稿は既にダウンロードされています。\nダウンロードを続行しますか？');
        } else {
            return window.confirm('This post is already downloaded.\nDo you want to continue downloading?');
        }
    };

    const status = (btn, css) => {
        btn.classList.remove('download', 'loading', 'failed', 'completed');
        if (css) btn.classList.add(css);
    };

    const getValidMediaElements = (cell) => {
        let validImages = [], validVideos = [], validGifs = [];

        validImages = Array.from(cell.querySelectorAll("img[src^='https://pbs.twimg.com/media/']"))
            .filter(img => (
                !img.closest("div[tabindex='0'][role='link']") &&
                !img.closest("div[data-testid='previewInterstitial']") &&
                !img.closest("div[data-testid='videoPlayer']")
            ));

        const videoCandidates_videoTag = Array.from(cell.querySelectorAll("video"));
        videoCandidates_videoTag.forEach(video => {
            if (video.closest("div[tabindex='0'][role='link']")) return;
            if (!video.closest("div[data-testid='videoPlayer']")) return;
            if (video.src?.startsWith("https://video.twimg.com/tweet_video")) {
                validGifs.push(video);
            } else if (video.poster?.includes("/ext_tw_video_thumb/") || video.poster?.includes("/amplify_tw_video_thumb/") || video.poster?.includes("/amplify_video_thumb/") || video.poster?.includes("/media/")) {
                validVideos.push(video);
            }
        });

        const videoCandidates_imgTag = Array.from(cell.querySelectorAll("img[src]"));
        videoCandidates_imgTag.forEach(img => {
            if (img.closest("div[tabindex='0'][role='link']")) return;
            if (!img.closest("div[data-testid='previewInterstitial']") && !img.closest("div[data-testid='videoPlayer']")) return;
            if (img.src.startsWith("https://pbs.twimg.com/tweet_video_thumb/")) {
                validGifs.push(img);
            } else if (img.src.includes("/ext_tw_video_thumb/") || img.src.includes("/amplify_tw_video_thumb/") || img.src.includes("/amplify_video_thumb/") || img.src.includes("/media/")) {
                validVideos.push(img);
            }
        });
        return { images: validImages, videos: validVideos, gifs: validGifs };
    };

    const getTweetFilenameElements = (url, cell) => {
        const match = url.match(/^https?:\/\/(?:twitter\.com|x\.com)\/([^\/]+)\/status\/(\d+)/);
        if (!match) return null;

        const userNameContainer = cell.querySelector("div[data-testid='User-Name'] div[dir='ltr'] span");
        const postTimeElement = cell.querySelector("article[data-testid='tweet'] a[href*='/status/'][role='link'] time");

        let userName = 'unknown';
        if (userNameContainer) {
            userName = '';
            userNameContainer.querySelectorAll('*').forEach(el => {
                userName += el.nodeName === 'IMG' ? el.alt : (el.nodeName === 'SPAN' ? el.textContent : '');
            });
            userName = userName.trim();
        }

        return {
            userId: match[1],
            userName: userName || 'unknown',
            postId: match[2],
            postTime: postTimeElement?.getAttribute('datetime') || 'unknown'
        };
    };

    const bestMp4 = variants => variants.filter(v => v.content_type === 'video/mp4' && v.url)
        .sort((a, b) => (Number(b.bitrate) || 0) - (Number(a.bitrate) || 0))[0]?.url;

    const getMediaURLs = async (cell, filenameElements) => {
        const mediaElems = getValidMediaElements(cell);
        const imageURLs = [...new Set(mediaElems.images.map(img => {
            const url = new URL(img.src); url.searchParams.set('name', 'orig'); return url.href;
        }))];
        let gifURLs = mediaElems.gifs.map(gif => gif.src);
        let videoURLs = [];

        gifURLs = gifURLs.map(gifURL => {
            if (gifURL.startsWith("https://pbs.twimg.com/tweet_video_thumb/")) {
                const gifIdBaseUrl = gifURL.split('?')[0];
                const gifId = gifIdBaseUrl.split('/').pop().replace(/\.[a-z0-9]+$/i, '');
                return `https://video.twimg.com/tweet_video/${gifId}.mp4`;
            }
            return gifURL;
        });

        if (mediaElems.videos.length > 0) {
            const tweet_res = await fetchTweetDetailWithGraphQL(filenameElements.postId);
            if (!tweet_res.data?.tweetResult?.result) throw new Error('X returned no video details');
            const tweet_result = tweet_res.data.tweetResult.result;
            const tweet_obj = tweet_result.tweet || tweet_result;
            tweet_obj.extended_entities = tweet_obj.extended_entities || tweet_obj.legacy?.extended_entities;
            const extEntities = tweet_obj.extended_entities;

            if (extEntities?.media) {
                videoURLs = extEntities.media
                    .filter(media => media.type === 'video' && media.video_info?.variants)
                    .map(media => bestMp4(media.video_info.variants))
                    .filter(url => url);
            } else if (tweet_obj.card?.legacy?.binding_values) {
                const unifiedCardBinding = tweet_obj.card.legacy.binding_values.find(bv => bv.key === 'unified_card');
                if (unifiedCardBinding?.value?.string_value) {
                    try {
                        const unifiedCard = JSON.parse(unifiedCardBinding.value.string_value);
                        if (unifiedCard.media_entities) {
                            videoURLs = Object.values(unifiedCard.media_entities)
                                .filter(media => media.type === 'video' && media.video_info?.variants)
                                .map(media => bestMp4(media.video_info.variants))
                                .filter(url => url);
                        }
                    } catch (e) {
                        console.error("Error parsing unified_card JSON:", e);
                    }
                }
            }
        }
        if (mediaElems.videos.length && !videoURLs.length) throw new Error('No MP4 variant available');
        return { imageURLs, gifURLs: [...new Set(gifURLs)], videoURLs: [...new Set(videoURLs)] };
    };

    const checkBookmarkStatus = async (userId, postId, postTime) => {
        if (!enableDownloadHistorySync) return false;

        try {
            const bookmarkData = await fetchBookmarkSearchTimeline(userId, postTime);
            if (!bookmarkData.data) {
                console.log("ブックマーク状態の確認に失敗　APIなし");
                return false;
            }
            const instructions = bookmarkData.data.search_by_raw_query.bookmarks_search_timeline.timeline.instructions;
            if (!instructions) return false;

            for (const instruction of instructions) {
                if (instruction.type === 'TimelineAddEntries' && instruction.entries) {
                    for (const entry of instruction.entries) {
                        if (entry.entryId && entry.entryId === `tweet-${postId}`) {
                            return true;
                        }
                    }
                }
            }
            return false;
        } catch (error) {
            console.error("ブックマーク状態の確認に失敗:", error);
            return false;
        }
    };

    const clickBookmarkButton = (cell) => {
        if (!enableDownloadHistorySync) return;
        const btn_group = cell.querySelector('div[role="group"]:last-of-type, ul.tweet-actions, ul.tweet-detail-actions');
        if (btn_group) {
            const bookmarkButton = btn_group.querySelector('button[data-testid="bookmark"]');
            if (bookmarkButton) bookmarkButton.click();
        }
    };

    const waitForBookmarkStateChange = (cell) => {
        return new Promise(resolve => {
            if (!enableDownloadHistorySync || !isAppleMobile) {
                resolve();
                return;
            }
            const btn_group = cell.querySelector('div[role="group"]:last-of-type, ul.tweet-actions, ul.tweet-detail-actions');
            const bookmarkButton = btn_group ? btn_group.querySelector('button[data-testid="bookmark"]') : null;
            if (!bookmarkButton) {
                resolve();
                return;
            }
            const observer = new MutationObserver(mutations => {
                for (const mutation of mutations) {
                    if (mutation.type === 'attributes' && mutation.attributeName === 'data-testid') {
                        if (bookmarkButton.dataset.testid === 'removeBookmark') {
                            cleanup();
                            setTimeout(() => resolve(), 500);
                        }
                    }
                }
            });

            const timeoutId = setTimeout(() => {
                console.warn("waitForBookmarkStateChange: Timeout waiting for bookmark state change.");
                cleanup();
                resolve();
            }, 10000);

            const cleanup = () => {
                observer.disconnect();
                clearTimeout(timeoutId);
            };

            observer.observe(bookmarkButton, {
                attributes: true,
                attributeFilter: ['data-testid']
            });
        });
    };

    const blobToDataURL = (blob) => {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(reader.result);
            reader.onerror = () => reject(reader.error);
            reader.readAsDataURL(blob);
        });
    };

    const downloadZipArchive = async (blobs, filenameElements, mediaURLs, cell, bookmarkPromise) => {
        try {
            const files = Object.create(null);
            const filenames = blobs.map((_, index) => {
                const mediaInfo = getMediaInfoFromUrl(mediaURLs[index]);
                return generateFilename(filenameElements, mediaInfo.typeLabel, index + 1, mediaInfo.ext);
            });
            const uint8Arrays = await Promise.all(blobs.map(async (blob) => {
                return await blobToUint8Array(blob);
            }));
            uint8Arrays.forEach((uint8Array, index) => {
                let name = filenames[index];
                if (Object.hasOwn(files, name)) name = name.replace(/\.([^.]+)$/, `-${index + 1}.$1`);
                files[name] = uint8Array;
            });

            const zipData = await new Promise((resolve, reject) => {
                fflate.zip(files, { level: 0 }, (err, zipData) => {
                    if (err) {
                        console.error("ZIP archive creation failed:", err);
                        reject(err);
                    } else {
                        resolve(zipData);
                    }
                });
            });

            const zipBlob = new Blob([zipData], { type: 'application/zip' });
            console.log(`[TMD] downloadZipArchive: ZIP生成完了。総サイズ: ${(zipBlob.size / 1024 / 1024).toFixed(2)} MB`);
            const a = document.createElement("a");
            a.download = generateFilename(filenameElements, 'medias', '', 'zip');

            if (enableDownloadHistorySync && isAppleMobile) {
                clickBookmarkButton(cell);
                await bookmarkPromise;
            }

            if (isAppleMobile && downloadMode === 'dataurl') {
                const dataUrl = await blobToDataURL(zipBlob);
                a.href = dataUrl;
            } else {
                const blobUrl = URL.createObjectURL(zipBlob);
                a.href = blobUrl;
            }

            document.body.appendChild(a);
            a.click();
            a.remove();

            if (a.href.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(a.href), 60000);
            console.log("[TMD] downloadZipArchive: ZIP処理がすべて完了しました。");
        } catch (error) {
            console.error("[TMD] downloadZipArchive: エラーが発生しました:", error);
            throw error;
        }
    };

    const downloadBlobAsFile = async (blob, filename, cell, bookmarkPromise) => {
        try {
            const a = document.createElement("a");
            a.download = filename;

            if (enableDownloadHistorySync && isAppleMobile) {
                clickBookmarkButton(cell);
                await bookmarkPromise;
            }

            if (isAppleMobile && downloadMode === 'dataurl') {
                const dataUrl = await blobToDataURL(blob);
                a.href = dataUrl;
            } else {
                const blobUrl = URL.createObjectURL(blob);
                a.href = blobUrl;
            }

            document.body.appendChild(a);
            a.click();
            a.remove();

            if (a.href.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(a.href), 60000);
            console.log("[TMD] downloadBlobAsFile: 単一ダウンロード処理が完了しました。");
        } catch (error) {
            console.error("[TMD] downloadBlobAsFile: エラーが発生しました:", error);
            throw error;
        }
    };

    const blobToUint8Array = async (blob) => {
        const arrayBuffer = await blob.arrayBuffer();
        try {
            return new Uint8Array(structuredClone(arrayBuffer, { transfer: [arrayBuffer] }));
        } catch (e) {
            return new Uint8Array(arrayBuffer);
        }
    };

    const downloadMediaWithFetchStream = async (mediaSrcURL, onProgress) => {
        const url = new URL(mediaSrcURL);
        if (url.protocol !== 'https:' || !['pbs.twimg.com', 'video.twimg.com'].includes(url.hostname)) throw new Error('Unexpected media host');
        let lastError;
        for (let attempt = 0; attempt < 3; attempt++) {
            try {
                const res = await gmFetch(url.href, { responseType: 'blob', anonymous: true, onProgress });
                if (!res.ok) {
                    if ([400, 404].includes(res.status) && url.searchParams.get('name') === 'orig') {
                        url.searchParams.set('name', '4096x4096'); continue;
                    }
                    if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(`HTTP ${res.status}`), { permanent: true });
                    throw new Error(`HTTP ${res.status}`);
                }
                const blob = await res.blob();
                if (!blob.size || /text\/html|application\/json|mpegurl/i.test(blob.type)) throw new Error('Invalid media response');
                const info = getMediaInfoFromUrl(url.href);
                const mime = ({ jpg:'image/jpeg', jpeg:'image/jpeg', png:'image/png', gif:'image/gif', mp4:'video/mp4', webm:'video/webm', webp:'image/webp' })[info.ext.toLowerCase()];
                return mime && blob.type !== mime ? blob.slice(0, blob.size, mime) : blob;
            } catch (error) {
                lastError = error;
                if (error.permanent) break;
                if (attempt < 2) await new Promise(r => setTimeout(r, 500 * 2 ** attempt));
            }
        }
        throw lastError || new Error('Download failed');
    };

    let downloadQueue = Promise.resolve();
    const enqueue = task => {
        const result = downloadQueue.then(task);
        downloadQueue = result.catch(() => {});
        return result;
    };
    const downloadMedia = async (imageURLs, gifURLs, videoURLs, filenameElements, btn_down, allMediaURLs, cell, bookmarkPromise) => {
        const archive = allMediaURLs.length > 1 && (isMobile || readSuite('desktopZip', false));
        const blobs = [];
        for (const [index, url] of allMediaURLs.entries()) {
            const button = btn_down.querySelector('button');
            const progress = e => {
                const percent = e.lengthComputable ? ` ${Math.round(100 * e.loaded / e.total)}%` : '';
                if (button) button.title = `Downloading ${index + 1}/${allMediaURLs.length}${percent}`;
            };
            const blob = await downloadMediaWithFetchStream(url, progress);
            if (archive) blobs.push(blob);
            else {
                const mediaInfo = getMediaInfoFromUrl(url);
                await downloadBlobAsFile(blob, generateFilename(filenameElements, mediaInfo.typeLabel, index + 1, mediaInfo.ext), cell, bookmarkPromise);
            }
        }
        if (archive) await downloadZipArchive(blobs, filenameElements, allMediaURLs, cell, bookmarkPromise);
        await markPostAsDownloadedIndexedDB(filenameElements.postId);
        status(btn_down, 'completed');
        if (enableDownloadHistorySync && !isAppleMobile) clickBookmarkButton(cell);
    };

    const createDownloadButton = async (cell) => {
        let btn_group = cell.querySelector('div[role="group"]:last-of-type, ul.tweet-actions, ul.tweet-detail-actions');
        if (!btn_group) return;
        let btn_share = Array.from(btn_group.querySelectorAll(':scope>div>div, li.tweet-action-item>a, li.tweet-detail-action-item>a')).pop()?.parentNode;
        if (!btn_share) return;

        let btn_bookmark = btn_share.previousElementSibling;
        let isBookmarked = false;
        if (enableDownloadHistorySync) {
            if (btn_bookmark) {
                const bookmarkButtonTestId = btn_bookmark.querySelector('button[data-testid="bookmark"], button[data-testid="removeBookmark"]')?.dataset.testid;
                isBookmarked = bookmarkButtonTestId === 'removeBookmark';
            }
        }

        let btn_down = btn_share.cloneNode(true);
        btn_down.classList.add('tmd-down', 'download');
        const btnElem = btn_down.querySelector('button');
        if (btnElem) btnElem.removeAttribute('disabled');
        const lang = getCurrentLanguage();
        if (btn_down.querySelector('button')) btn_down.querySelector('button').title = lang === 'ja' ? '画像と動画をダウンロード' : 'Download images and videos';

        const icon = btn_down.querySelector('svg');
        if (!icon) return;
        if (btnElem) { btnElem.removeAttribute('data-testid'); btnElem.setAttribute('aria-label', 'Download media'); }
        icon.innerHTML = `
            <g class="download"><path d="M12 16 17.7 10.3 16.29 8.88 13 12.18 V2.59 h-2 v9.59 L7.7 8.88 6.29 10.3 Z M21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z" fill="currentColor" stroke="currentColor" stroke-width="0.20" stroke-linecap="round" /></g>
            <g class="loading"><circle cx="12" cy="12" r="10" fill="none" stroke="#1DA1F2" stroke-width="4" opacity="0.4" /><path d="M12,2 a10,10 0 0 1 10,10" fill="none" stroke="#1DA1F2" stroke-width="4" stroke-linecap="round" /></g>
            <g class="failed"><circle cx="12" cy="12" r="11" fill="#f33" stroke="currentColor" stroke-width="2" opacity="0.8" /><path d="M14,5 a1,1 0 0 0 -4,0 l0.5,9.5 a1.5,1.5 0 0 0 3,0 z M12,17 a2,2 0 0 0 0,4 a2,2 0 0 0 0,-4" fill="#fff" stroke="none" /></g>
            <g class="completed"><path d="M21 15l-.02 3.51c0 1.38-1.12 2.49-2.5 2.49H5.5C4.11 21 3 19.88 3 18.5V15h2v3.5c0 .28.22.5.5.5h12.98c.28 0 .5-.22.5-.5L19 15h2z M 7 10 l 3 4 q 1 1 2 0 l 8 -11 l -1.65 -1.2 l -7.35 10.1063 l -2.355 -3.14" fill="rgba(29, 161, 242, 1)" stroke="#1DA1F2" stroke-width="0.20" stroke-linecap="round" /></g>
        `;

        const filenameElements = getTweetFilenameElements(getMainTweetUrl(cell), cell);
        if (filenameElements) {
            if (downloadedPostsCache.has(filenameElements.postId)) {
                status(btn_down, 'completed');
            } else if (enableDownloadHistorySync && isBookmarked) {
                status(btn_down, 'completed');
                markPostAsDownloadedIndexedDB(filenameElements.postId);
            }
        }

        btn_down.onclick = async e => {
            if (!e.isTrusted) return;
            e.preventDefault(); e.stopPropagation();
            if (btn_down.classList.contains('completed') && !getAlreadyBookmarkedMessage()) return;
            if (btn_down.classList.contains('loading')) return;
            let buttonStateBeforeClick = btn_down.classList.contains('completed') ? 'completed' : 'download';
            status(btn_down, 'loading');
            try {
            const mainTweetUrl = getMainTweetUrl(cell);
            const filenameElements = getTweetFilenameElements(mainTweetUrl, cell);
            if (!filenameElements) {
                console.error("[TMD] btn_down.onclick: ツイート情報 (postId) の取得に失敗しました。");
                alert("ツイート情報を取得できませんでした。");
                status(btn_down, 'download');
                return;
            }

            if (enableDownloadHistorySync && buttonStateBeforeClick !== 'completed') {
                const isAlreadyBookmarked = await checkBookmarkStatus(filenameElements.userId, filenameElements.postId, filenameElements.postTime);
                if (isAlreadyBookmarked) {
                    if (!getAlreadyBookmarkedMessage()) {
                        status(btn_down, 'completed');
                        markPostAsDownloadedIndexedDB(filenameElements.postId);
                        return;
                    }
                }
            }

            const bookmarkPromise = waitForBookmarkStateChange(cell);

            const mediaData = await getMediaURLs(cell, filenameElements);
            const mediaUrls = [...mediaData.imageURLs, ...mediaData.gifURLs, ...mediaData.videoURLs];
            if (mediaUrls.length === 0) {
                console.warn("[TMD] btn_down.onclick: 抽出されたメディアURLが0件です。ダウンロードを中断します。");
                alert(getNoImageMessage());
                status(btn_down, 'download');
                return;
            }
            await enqueue(() => downloadMedia(mediaData.imageURLs, mediaData.gifURLs, mediaData.videoURLs, filenameElements, btn_down, mediaUrls, cell, bookmarkPromise));
            } catch (error) {
                console.error('[X Media+] Download failed', error);
                status(btn_down, 'failed');
                if (btnElem) btnElem.title = `Download failed: ${error.message}`;
            }
        };
        if (btn_group) btn_group.insertBefore(btn_down, btn_share.nextSibling);
    };

    const processArticles = () => {
        injectSettingsMenu();
        if (!readSuite('downloads', true)) return;

        const cells = document.querySelectorAll('[data-testid="cellInnerDiv"]');
        cells.forEach(cell => {
            if (cell.querySelector('.tmd-down')) return;
            const mainTweet = cell.querySelector('article[data-testid="tweet"]');
            if (!mainTweet) return;
            const tweetUrl = getMainTweetUrl(cell);
            if (!getTweetFilenameElements(tweetUrl, cell)) return;
            const mediaElems = getValidMediaElements(cell);
            const mediaCount = mediaElems.images.length + mediaElems.videos.length + mediaElems.gifs.length;
            if (!cell.querySelector('.tmd-down') && mediaCount > 0) createDownloadButton(cell);
        });
    };

    let processTimeout = null;
    const debouncedProcessArticles = () => {
        if (processTimeout !== null) return;
        processTimeout = setTimeout(() => {
            processTimeout = null;
            if (!document.hidden) processArticles();
        }, 750);
    };

    const observer = new MutationObserver(records => {
        // Ignore changes inside our controls and settings; only schedule for posts/settings.
        for (const record of records) {
            if (record.target.nodeType === 1 && record.target.closest('.tmd-down, #twdl-settings-modal')) continue;
            if (record.target.nodeType === 1 && record.target.closest('[data-testid="cellInnerDiv"]')) {
                if ([...record.addedNodes, ...record.removedNodes].some(n => n.nodeType === 1 && (!n.matches('.tmd-down') || Array.from(record.removedNodes).includes(n)))) {
                    debouncedProcessArticles(); break;
                }
            } else if ([...record.addedNodes].some(n => n.nodeType === 1 && (n.matches('[data-testid="cellInnerDiv"], a[data-testid="helpCenterLink"]') || n.querySelector('[data-testid="cellInnerDiv"], a[data-testid="helpCenterLink"]')))) {
                debouncedProcessArticles(); break;
            }
        }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', debouncedProcessArticles);
    document.addEventListener('loadedmetadata', debouncedProcessArticles, true);
    GM_registerMenuCommand('X Media+ settings', openSettingsModal);
    GM_registerMenuCommand('X Media+ diagnostics', () => {
        const data = diagnosticsSnapshot();
        console.info('[X Media+ diagnostics]', data);
        window.prompt('Copy diagnostic information (no account or post data):', JSON.stringify(data));
    });
    debouncedProcessArticles();
    window.addEventListener('load', debouncedProcessArticles);
    window.addEventListener('popstate', debouncedProcessArticles);
    window.addEventListener('hashchange', debouncedProcessArticles);


  }
  function startDownloader() {
    if (!document.body || !document.head) return;
    try { downloaderModule(); } catch (error) { console.error('[X Media+] Downloader initialization failed', error); }
  }
  if (document.body && document.head) startDownloader();
  else document.addEventListener('DOMContentLoaded', startDownloader, { once: true });
})();
