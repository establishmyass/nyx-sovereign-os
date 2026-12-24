/**
 * Self-contained HTML panel and client-side controller for the `Skydive Live`
 * full-duplex voice + screen co-pilot tab inside Nyx OS Cockpit.
 * @module @nyx-os/web/skydive-ui
 */

export const SKYDIVE_TAB_HTML = `
    <section id="tab-skydive" class="panel">
      <div class="grid">
        <div class="card">
          <h2>Skydive Live · 全双工视听共驾 <span class="badge" id="skydive-state-badge">idle</span></h2>
          <form class="stack" id="skydive-start-form">
            <div class="row2">
              <select name="surface">
                <option value="pc-desktop">PC Desktop (Tunneled)</option>
                <option value="vps-browser-vault">VPS Browser Vault</option>
              </select>
              <select name="mode">
                <option value="guide">guide (HUD only)</option>
                <option value="dry-run">dry-run (preview)</option>
                <option value="paced" selected>paced (2.5s grace)</option>
                <option value="turbo">turbo (auto low-risk)</option>
              </select>
            </div>
            <input name="goal" placeholder="Co-pilot goal (e.g. Configure DNS or review PR)" required />
            <div class="actions">
              <button type="submit" class="primary">Start Session</button>
              <button type="button" id="skydive-pause-btn">Pause</button>
              <button type="button" id="skydive-resume-btn">Resume</button>
              <button type="button" class="danger" id="skydive-stop-btn">Emergency Stop (Esc × 2)</button>
            </div>
          </form>
          <div class="sub mono" id="skydive-metrics" style="margin-top:8px;">Arena: 0/5 · Saved: 0 tokens</div>
        </div>
        <div class="card">
          <h2>Full-Duplex Voice &amp; Steering <span class="badge" id="skydive-voice-badge">mic off</span></h2>
          <div class="actions">
            <button type="button" class="primary" id="skydive-oneclick-btn">🚀 一键共享屏幕并开启领航</button>
            <button type="button" id="skydive-mic-btn">Enable Voice Duplex</button>
            <button type="button" id="skydive-share-btn">Start Screen Share</button>
            <button type="button" id="skydive-vision-btn">立即分析画面</button>
            <button type="button" id="skydive-clear-hud-btn">Clear HUD</button>
          </div>
          <form class="stack" id="skydive-steer-form" style="margin-top:8px;">
            <input name="transcript" placeholder="Type steer, interrupt, or side question..." required />
            <div class="actions">
              <button type="submit">Send Steer</button>
              <label class="sub" style="display:flex;align-items:center;gap:4px;">
                <input type="checkbox" id="skydive-tts-toggle" style="width:auto;" />TTS feedback
              </label>
            </div>
          </form>
          <div class="list" id="skydive-voice-list"></div>
        </div>
      </div>

      <div class="card" id="skydive-pair-card" style="margin-top:14px;">
        <h2>💻 6 位配对码连接家里电脑 · GPU &amp; Skydive Bridge <span class="badge" id="skydive-pair-badge">零手写密钥</span></h2>
        <div class="sub muted">生成一次性 6 位配对码（10 分钟有效），在本地 PC 运行下方单行命令即可自动交换加密 HMAC 密钥并接入 GPU 与桌面共驾。</div>
        <div class="actions" style="margin-top:10px;align-items:center;">
          <button type="button" class="primary" id="skydive-pair-gen-btn">生成 6 位配对码</button>
          <span class="mono" id="skydive-pair-code-display" style="font-size:20px;font-weight:700;letter-spacing:0.16em;color:var(--accent-ink);">------</span>
          <span class="sub muted" id="skydive-pair-expiry"></span>
        </div>
        <div id="skydive-pair-cmd-wrap" class="item" style="margin-top:8px;display:none;">
          <div class="item-head">
            <span class="sub mono" id="skydive-pair-cmd" style="word-break:break-all;"></span>
            <button type="button" id="skydive-pair-copy-btn" style="flex:none;padding:4px 9px;font-size:11.5px;">复制命令</button>
          </div>
        </div>
      </div>

      <div class="card" style="margin-top:14px;">
        <h2>Live Screen Viewport &amp; SVG HUD Overlay</h2>
        <div id="skydive-viewport" style="position:relative;width:100%;aspect-ratio:16/9;background:#020617;
          border:1px solid rgba(56,189,248,0.28);border-radius:12px;overflow:hidden;">
          <video id="skydive-video" autoplay muted playsinline
            style="width:100%;height:100%;object-fit:contain;display:block;"></video>
          <img id="skydive-remote-img" alt="Remote Skydive Frame"
            style="position:absolute;inset:0;width:100%;height:100%;object-fit:contain;display:none;" />
          <svg id="skydive-hud-svg" viewBox="0 0 1920 1080" preserveAspectRatio="xMidYMid meet"
            style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;"></svg>
        </div>
        <div class="sub muted" style="margin-top:6px;">
          Moving the pointer inside the viewport immediately triggers human-yield. Double-press Esc anywhere to halt.
        </div>
      </div>

      <div class="grid" style="margin-top:14px;">
        <div class="card">
          <h2>5-Slot Visual Arena &amp; Folded Spine</h2>
          <div class="list" id="skydive-arena-list"></div>
          <div class="list" id="skydive-folded-list" style="margin-top:8px;"></div>
        </div>
        <div class="card">
          <h2>Pending Action Queue &amp; 2-Stage Sentinel</h2>
          <form class="stack" id="skydive-propose-form" style="margin-bottom:8px;">
            <div class="row2">
              <select name="action">
                <option value="click">click</option>
                <option value="double_click">double_click</option>
                <option value="type">type</option>
                <option value="hotkey">hotkey</option>
                <option value="scroll">scroll</option>
              </select>
              <input name="targetLabel" placeholder="Target element label" required />
            </div>
            <div class="row2">
              <input name="x" type="number" placeholder="x (0-1920)" />
              <input name="y" type="number" placeholder="y (0-1080)" />
            </div>
            <button type="submit">Propose Action</button>
          </form>
          <div class="list" id="skydive-action-list"></div>
        </div>
      </div>

      <div class="card" style="margin-top:14px;">
        <h2>Browser Vault Remote Takeover · 2FA/登录接管 <button type="button" id="browser-frame-btn">Refresh Frame</button></h2>
        <div class="sub muted">Click directly on the captured frame to send CDP mouse clicks, or type text/keys below.</div>
        <div style="margin-top:8px;background:#020617;border:1px solid rgba(56,189,248,0.28);border-radius:12px;overflow:hidden;max-height:420px;text-align:center;">
          <img id="browser-takeover-img" alt="Browser frame" style="max-width:100%;max-height:416px;cursor:crosshair;display:none;margin:0 auto;" />
        </div>
        <div class="row2" style="margin-top:8px;">
          <div style="display:flex;gap:6px;">
            <input id="browser-input-text" placeholder="Type text into focused element..." />
            <button type="button" class="primary" id="browser-send-text-btn">Send Text</button>
          </div>
          <div style="display:flex;gap:6px;">
            <input id="browser-input-key" placeholder="Key (e.g. Enter, Tab, Escape)" />
            <button type="button" id="browser-send-key-btn">Press Key</button>
          </div>
        </div>
      </div>
    </section>
`

export const SKYDIVE_SCRIPT = `
      let skydiveStream = null;
      let skydiveFrameTimer = null;
      let skydiveRec = null;
      let lastHumanYieldAt = 0;
      let lastEscAt = 0;

      function renderHudOverlay(annotations) {
        const svg = document.getElementById('skydive-hud-svg');
        if (!svg) return;
        const list = Array.isArray(annotations) ? annotations : [];
        svg.innerHTML = list.map(a => {
          const c = esc(a.color || '#38bdf8');
          const lbl = esc(a.label || '');
          const x = Number(a.x) || 0;
          const y = Number(a.y) || 0;
          if (a.kind === 'highlight-box') {
            const w = Number(a.width) || 180;
            const h = Number(a.height) || 64;
            return '<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h +
              '" rx="8" fill="none" stroke="' + c + '" stroke-width="4" />' +
              '<text x="' + x + '" y="' + Math.max(24, y - 10) + '" fill="' + c +
              '" font-size="24" font-family="monospace">' + lbl + '</text>';
          }
          if (a.kind === 'arrow') {
            const tx = Number(a.toX) || x + 120;
            const ty = Number(a.toY) || y + 40;
            return '<line x1="' + x + '" y1="' + y + '" x2="' + tx + '" y2="' + ty +
              '" stroke="' + c + '" stroke-width="5" stroke-dasharray="10 6" />' +
              '<circle cx="' + tx + '" cy="' + ty + '" r="8" fill="' + c + '" />' +
              '<text x="' + x + '" y="' + Math.max(24, y - 10) + '" fill="' + c +
              '" font-size="22" font-family="monospace">' + lbl + '</text>';
          }
          return '<circle cx="' + x + '" cy="' + y + '" r="14" fill="none" stroke="' + c +
            '" stroke-width="4" /><circle cx="' + x + '" cy="' + y + '" r="5" fill="' + c + '" />' +
            '<text x="' + (x + 20) + '" y="' + (y + 8) + '" fill="' + c +
            '" font-size="24" font-family="monospace">' + lbl + '</text>';
        }).join('');
      }

      function renderSkydive(sd) {
        const badge = document.getElementById('skydive-state-badge');
        const metrics = document.getElementById('skydive-metrics');
        const arenaEl = document.getElementById('skydive-arena-list');
        const foldedEl = document.getElementById('skydive-folded-list');
        const actionEl = document.getElementById('skydive-action-list');
        const voiceEl = document.getElementById('skydive-voice-list');
        if (!badge || !metrics) return;
        if (!sd) {
          badge.textContent = 'offline';
          badge.className = 'badge warn';
          metrics.textContent = '@nyx-os/skydive service not mounted.';
          arenaEl.innerHTML = '';
          foldedEl.innerHTML = '';
          actionEl.innerHTML = '';
          voiceEl.innerHTML = '';
          renderHudOverlay([]);
          return;
        }
        badge.textContent = sd.state + ' · ' + sd.mode;
        badge.className = 'badge ' + (sd.state === 'halted' ? 'danger' : (sd.state === 'active' ? 'ok' : 'warn'));
        metrics.textContent = 'Surface: ' + sd.surface + ' · Arena: ' + sd.frameArena.length +
          '/5 · Static skipped: ' + sd.skippedStaticFrames + ' · Folded: ' + sd.foldedFramesCount +
          ' · Saved: ~' + sd.estimatedTokensSaved + ' tokens' +
          (sd.sideRemarkActive ? ' · [side-remark active]' : '');
        renderHudOverlay(sd.annotations);

        const remoteImg = document.getElementById('skydive-remote-img');
        if (remoteImg && !skydiveStream && sd.frameArena.length > 0) {
          fetch(base + '/api/skydive/frame').then(r => r.ok ? r.json() : null).then(d => {
            if (d && d.frame && d.frame.imageBase64) {
              remoteImg.src = 'data:' + (d.frame.mimeType || 'image/jpeg') + ';base64,' + d.frame.imageBase64;
              remoteImg.style.display = 'block';
            }
          }).catch(() => {});
        } else if (remoteImg && sd.frameArena.length === 0) {
          remoteImg.style.display = 'none';
        }

        arenaEl.innerHTML = sd.frameArena.length === 0
          ? '<div class="muted">No frames in 5-slot visual arena yet.</div>'
          : sd.frameArena.slice().reverse().map(f =>
            '<div class="item"><div class="item-head"><span class="mono">#' + esc(f.seq) + ' ' +
            esc(f.windowTitle) + '</span><span class="mono muted">' + esc(f.width) + 'x' +
            esc(f.height) + '</span></div><div class="sub">' + esc(f.summary || 'frame') + '</div></div>'
          ).join('');

        foldedEl.innerHTML = sd.foldedTimeline.length === 0
          ? ''
          : sd.foldedTimeline.slice(-4).reverse().map(sp =>
            '<div class="item"><div class="item-head"><span class="mono muted">Folded #' +
            esc(sp.fromSeq) + '-#' + esc(sp.toSeq) + '</span><span class="badge ok">-' +
            esc(sp.tokensSavedEstimate) + ' tok</span></div><div class="sub">' +
            esc(sp.summary) + '</div></div>'
          ).join('');

        actionEl.innerHTML = sd.actions.length === 0
          ? '<div class="muted">No queued GUI actions.</div>'
          : sd.actions.slice().reverse().map(a => {
            const pending = a.status === 'preview' || a.status === 'countdown' || a.status === 'awaiting-confirmation';
            const cls = a.risk === 'blocked' ? 'danger' : (a.requiresConfirmation ? 'warn' : 'ok');
            return '<div class="item"><div class="item-head"><strong class="mono">' +
              esc(a.action) + ' · ' + esc(a.targetLabel) + '</strong>' +
              '<span class="badge ' + cls + '">' + esc(a.status) + ' / ' + esc(a.risk) +
              '</span></div><div class="sub muted">' + esc(a.reason) + '</div>' +
              (pending ? '<div class="actions">' +
                '<button type="button" class="primary" data-action="skydive.confirm" data-id="' +
                esc(a.id) + '">Confirm</button>' +
                '<button type="button" class="danger" data-action="skydive.veto" data-id="' +
                esc(a.id) + '">Veto</button></div>' : '') + '</div>';
          }).join('');

        voiceEl.innerHTML = sd.recentVoice.length === 0
          ? '<div class="muted">No voice or steering events yet.</div>'
          : sd.recentVoice.slice(-6).reverse().map(v =>
            '<div class="item"><div class="item-head"><span class="badge ' +
            (v.classification === 'interrupt' ? 'danger' : 'ok') + '">' +
            esc(v.classification) + '</span><span class="mono muted">' +
            (v.isFinal ? 'final' : 'interim') + '</span></div>' +
            '<div class="sub">' + esc(v.transcript) + '</div></div>'
          ).join('');
      }

      document.getElementById('skydive-start-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        try {
          await postAction('skydive.start', {
            surface: fd.get('surface'),
            mode: fd.get('mode'),
            goal: fd.get('goal'),
          });
          notify('Skydive session started.');
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('skydive-pause-btn').addEventListener('click', async () => {
        try { await postAction('skydive.pause', {}); notify('Skydive paused.'); await load(); }
        catch (err) { notify(err.message, true); }
      });
      document.getElementById('skydive-resume-btn').addEventListener('click', async () => {
        try { await postAction('skydive.resume', {}); notify('Skydive resumed.'); await load(); }
        catch (err) { notify(err.message, true); }
      });
      document.getElementById('skydive-stop-btn').addEventListener('click', async () => {
        try { await postAction('skydive.stop', { trigger: 'console-button' }); notify('Emergency stop engaged.'); await load(); }
        catch (err) { notify(err.message, true); }
      });
      document.getElementById('skydive-clear-hud-btn').addEventListener('click', async () => {
        try { await postAction('skydive.clearHud', {}); notify('HUD cleared.'); await load(); }
        catch (err) { notify(err.message, true); }
      });

      document.getElementById('skydive-steer-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const text = String(fd.get('transcript') || '');
        try {
          const out = await postAction('skydive.utterance', { transcript: text, isFinal: true });
          if (document.getElementById('skydive-tts-toggle').checked && window.speechSynthesis) {
            window.speechSynthesis.speak(new SpeechSynthesisUtterance(
              'Steer received: ' + (out.result && out.result.event ? out.result.event.classification : 'ok')
            ));
          }
          ev.target.reset();
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('skydive-propose-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const fd = new FormData(ev.target);
        const xVal = fd.get('x');
        const yVal = fd.get('y');
        try {
          await postAction('skydive.propose', {
            action: fd.get('action'),
            targetLabel: fd.get('targetLabel'),
            x: xVal ? Number(xVal) : undefined,
            y: yVal ? Number(yVal) : undefined,
          });
          ev.target.reset();
          await load();
        } catch (err) { notify(err.message, true); }
      });

      document.getElementById('skydive-share-btn').addEventListener('click', async () => {
        const video = document.getElementById('skydive-video');
        const remoteImg = document.getElementById('skydive-remote-img');
        if (skydiveStream) {
          skydiveStream.getTracks().forEach(t => t.stop());
          skydiveStream = null;
          video.srcObject = null;
          clearInterval(skydiveFrameTimer);
          notify('Screen share stopped.');
          return;
        }
        try {
          skydiveStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
          video.srcObject = skydiveStream;
          if (remoteImg) remoteImg.style.display = 'none';
          const track = skydiveStream.getVideoTracks()[0];
          const label = track && track.label ? track.label : 'Screen Share';
          const canvas = document.createElement('canvas');
          let frameTick = 0;
          skydiveFrameTimer = setInterval(() => {
            if (!skydiveStream) return;
            frameTick += 1;
            const w = video.videoWidth || 1920;
            const h = video.videoHeight || 1080;
            let imageBase64 = undefined;
            if (video.videoWidth > 0 && video.videoHeight > 0) {
              const scale = Math.min(1, 960 / w);
              canvas.width = Math.round(w * scale);
              canvas.height = Math.round(h * scale);
              const ctx = canvas.getContext('2d');
              if (ctx) {
                ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
                const dataUrl = canvas.toDataURL('image/jpeg', 0.55);
                imageBase64 = dataUrl.split(',')[1] || undefined;
              }
            }
            postAction('skydive.frame', {
              windowTitle: label,
              width: w,
              height: h,
              digest: label + ':' + w + 'x' + h + ':' + Math.floor(frameTick / 2),
              summary: 'Shared frame #' + frameTick,
              ...(imageBase64 ? { imageBase64, mimeType: 'image/jpeg' } : {}),
            }).catch(() => {});
          }, 2000);
          notify('Screen share active.');
        } catch (err) { notify('Screen share failed: ' + err.message, true); }
      });

      document.getElementById('skydive-mic-btn').addEventListener('click', () => {
        const badge = document.getElementById('skydive-voice-badge');
        const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
        if (!Rec) { notify('Browser SpeechRecognition API unavailable.', true); return; }
        if (skydiveRec) {
          skydiveRec.stop();
          skydiveRec = null;
          badge.textContent = 'mic off';
          badge.className = 'badge';
          return;
        }
        skydiveRec = new Rec();
        skydiveRec.continuous = true;
        skydiveRec.interimResults = true;
        skydiveRec.onresult = (ev) => {
          const res = ev.results[ev.results.length - 1];
          if (!res || !res[0]) return;
          postAction('skydive.utterance', {
            transcript: res[0].transcript,
            isFinal: res.isFinal,
          }).then(() => load()).catch(() => {});
        };
        skydiveRec.onerror = () => { badge.textContent = 'mic error'; badge.className = 'badge warn'; };
        skydiveRec.start();
        badge.textContent = 'duplex live';
        badge.className = 'badge ok';
      });

      document.getElementById('skydive-viewport').addEventListener('mousemove', () => {
        const now = Date.now();
        if (now - lastHumanYieldAt < 1500) return;
        lastHumanYieldAt = now;
        postAction('skydive.humanInput', { kind: 'mouse-move', doubleEscape: false }).catch(() => {});
      });

      document.addEventListener('keydown', (ev) => {
        if (ev.key !== 'Escape') return;
        const now = Date.now();
        if (now - lastEscAt <= 450) {
          lastEscAt = 0;
          postAction('skydive.humanInput', { kind: 'keydown', doubleEscape: true })
            .then(() => { notify('Double-Esc kill switch engaged!', true); return load(); })
            .catch(() => {});
        } else {
          lastEscAt = now;
        }
      });

      async function refreshBrowserTakeoverFrame() {
        const img = document.getElementById('browser-takeover-img');
        if (!img) return;
        try {
          const res = await fetch(base + '/api/browser/frame');
          const d = await res.json();
          if (!res.ok || !d.dataBase64) throw new Error(d.error || 'No frame');
          img.src = 'data:' + (d.mimeType || 'image/png') + ';base64,' + d.dataBase64;
          img.style.display = 'block';
        } catch (err) {
          notify('Browser frame unavailable: ' + err.message, true);
        }
      }
      const bfBtn = document.getElementById('browser-frame-btn');
      if (bfBtn) bfBtn.addEventListener('click', refreshBrowserTakeoverFrame);
      const bImg = document.getElementById('browser-takeover-img');
      if (bImg) {
        bImg.addEventListener('click', async (ev) => {
          const rect = bImg.getBoundingClientRect();
          const scaleX = (bImg.naturalWidth || rect.width) / rect.width;
          const scaleY = (bImg.naturalHeight || rect.height) / rect.height;
          const x = Math.round((ev.clientX - rect.left) * scaleX);
          const y = Math.round((ev.clientY - rect.top) * scaleY);
          await fetch(base + '/api/browser/input', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'click', x, y }),
          }).catch(() => {});
          setTimeout(refreshBrowserTakeoverFrame, 400);
        });
      }
      const btBtn = document.getElementById('browser-send-text-btn');
      if (btBtn) {
        btBtn.addEventListener('click', async () => {
          const txtEl = document.getElementById('browser-input-text');
          const text = txtEl.value;
          if (!text) return;
          txtEl.value = '';
          await fetch(base + '/api/browser/input', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'text', text }),
          }).catch(() => {});
          setTimeout(refreshBrowserTakeoverFrame, 300);
        });
      }
      const bkBtn = document.getElementById('browser-send-key-btn');
      if (bkBtn) {
        bkBtn.addEventListener('click', async () => {
          const keyEl = document.getElementById('browser-input-key');
          const key = keyEl.value.trim();
          if (!key) return;
          keyEl.value = '';
          await fetch(base + '/api/browser/input', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ kind: 'key', key }),
          }).catch(() => {});
          setTimeout(refreshBrowserTakeoverFrame, 300);
        });
      }

      document.getElementById('skydive-vision-btn')?.addEventListener('click', async () => {
        try {
          const out = await postAction('skydive.visionStep', { prompt: '分析当前屏幕并给出下一步高亮指引' });
          const r = out.result || {};
          notify(r.ok ? ('领航分析：' + (r.reply || '已更新 HUD').slice(0, 120)) : (r.reply || '未连接视觉模型'), !r.ok);
          await load();
        } catch (err) { notify('分析失败: ' + err.message, true); }
      });

      document.getElementById('skydive-oneclick-btn')?.addEventListener('click', async () => {
        try {
          await postAction('skydive.start', { surface: 'pc-desktop', mode: 'paced', goal: '一键视听共驾领航' });
          notify('已自动开启领航会话，请选择要共享的屏幕窗口…');
          await load();
          document.getElementById('skydive-share-btn')?.click();
          setTimeout(() => {
            postAction('skydive.visionStep', { prompt: '开始领航，给出第一步标注建议' }).then(() => load()).catch(() => {});
          }, 3000);
        } catch (err) { notify('一键开启失败: ' + err.message, true); }
      });

      function renderPairingCodeBox(entry) {
        const disp = document.getElementById('skydive-pair-code-display');
        const expEl = document.getElementById('skydive-pair-expiry');
        const wrap = document.getElementById('skydive-pair-cmd-wrap');
        const cmdEl = document.getElementById('skydive-pair-cmd');
        if (!entry || !entry.code) return;
        if (disp) disp.textContent = entry.code;
        const mins = Math.max(1, Math.round((entry.expiresAt - Date.now()) / 60000));
        if (expEl) expEl.textContent = '约 ' + mins + ' 分钟后失效 · 一次性有效';
        if (cmdEl) {
          cmdEl.textContent = 'node deploy/vps/pc-agent/sovereign-pc-bridge.mjs --vps-url ' + location.origin + ' --pair-code ' + entry.code + ' --enable-skydive';
        }
        if (wrap) wrap.style.display = 'block';
      }

      window.__nyxUpdatePairingCodes = function(codes) {
        const list = Array.isArray(codes) ? codes : [];
        const active = list.find(c => !c.used && c.expiresAt > Date.now());
        if (active) renderPairingCodeBox(active);
      };

      document.getElementById('skydive-pair-gen-btn')?.addEventListener('click', async () => {
        try {
          const out = await postAction('mesh.createPairCode', { ttlMs: 600000 });
          renderPairingCodeBox(out.result);
          notify('已生成 6 位一次性配对码');
        } catch (err) { notify('生成失败: ' + err.message, true); }
      });
      document.getElementById('skydive-pair-copy-btn')?.addEventListener('click', () => {
        const txt = document.getElementById('skydive-pair-cmd')?.textContent || '';
        if (txt && navigator.clipboard) {
          navigator.clipboard.writeText(txt).then(() => notify('已复制 PC 配对命令')).catch(() => {});
        }
      });
`
