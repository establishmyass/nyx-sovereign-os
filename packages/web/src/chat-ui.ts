/**
 * Self-contained HTML/JS module for Tab 1: `Nyx Chat · 主权对话中枢`
 * with sessions sidebar, cognitive role dropdown, collapsible thinking traces,
 * live tool-execution cards, and SSE streaming against `/api/chat/stream`.
 * @module @nyx-os/web/chat-ui
 */

export const CHAT_CSS = `
    .chat-layout {
      display: grid;
      grid-template-columns: 260px 1fr;
      gap: 14px;
      margin-top: 10px;
      min-height: 540px;
    }
    @media (max-width: 820px) { .chat-layout { grid-template-columns: 1fr; } }
    .chat-sessions { display: flex; flex-direction: column; gap: 8px; max-height: 560px; overflow-y: auto; }
    .session-item {
      border: 1px solid rgba(148, 163, 184, 0.16);
      background: rgba(2, 6, 23, 0.45);
      border-radius: 10px;
      padding: 8px 10px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .session-item.active { border-color: var(--accent); background: var(--accent-soft); }
    .session-title { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; }
    .chat-main { display: flex; flex-direction: column; gap: 10px; }
    .chat-thread {
      flex: 1;
      min-height: 360px;
      max-height: 520px;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
      background: rgba(2, 6, 23, 0.5);
      border: 1px solid rgba(148, 163, 184, 0.16);
      border-radius: 12px;
    }
    .msg { padding: 10px 12px; border-radius: 12px; max-width: 88%; white-space: pre-wrap; word-break: break-word; font-size: 13.5px; }
    .msg.user { align-self: flex-end; background: rgba(14, 165, 233, 0.22); border: 1px solid rgba(56, 189, 248, 0.42); }
    .msg.assistant { align-self: flex-start; background: rgba(30, 41, 59, 0.72); border: 1px solid rgba(148, 163, 184, 0.22); }
    .msg.tool { align-self: flex-start; background: rgba(15, 23, 42, 0.85); border: 1px solid rgba(52, 211, 153, 0.35); font-family: var(--mono); font-size: 11.5px; max-width: 96%; }
    .msg.tool.blocked { border-color: rgba(248, 113, 113, 0.65); color: #fecaca; }
    details.think { font-size: 12px; color: var(--muted); margin-bottom: 6px; padding: 6px 8px; background: rgba(2, 6, 23, 0.55); border-radius: 8px; }
    details.think summary { cursor: pointer; font-weight: 600; color: var(--accent); }
    .msg pre.code-blk { background: rgba(2, 6, 23, 0.85); border: 1px solid rgba(148,163,184,0.2); border-radius: 8px; padding: 8px 10px; overflow-x: auto; margin: 6px 0; white-space: pre; }
    .msg code.inl { background: rgba(2, 6, 23, 0.72); border-radius: 5px; padding: 1px 5px; font-family: var(--mono); font-size: 12px; }
    .msg a.share-lnk { color: #38bdf8; text-decoration: underline; }
`

export const CHAT_TAB_HTML = `
    <section id="tab-chat" class="panel active">
      <div class="chat-layout">
        <div class="card">
          <h2>Sessions <button type="button" class="primary" id="chat-new-btn">+ New</button></h2>
          <input id="chat-search-input" placeholder="Search all chats (FTS5)..." style="margin-bottom:8px;" />
          <div id="chat-search-results" class="list" style="margin-bottom:8px;"></div>
          <div class="chat-sessions" id="chat-session-list">
            <div class="muted sub">No conversations yet.</div>
          </div>
        </div>
        <div class="card chat-main">
          <div class="item-head">
            <strong id="chat-session-title">Nyx Chat · 主权对话中枢</strong>
            <span class="badge ok" id="chat-route-badge">ready</span>
          </div>
          <div class="row2">
            <select id="chat-role-select">
              <option value="coordinator">coordinator (Claude Opus / Gemini)</option>
              <option value="architect">architect (Quality deep)</option>
              <option value="coder">coder (Sonnet / Codex)</option>
              <option value="researcher">researcher (Grok 4.7 / Gemini)</option>
              <option value="vision-gui">vision-gui (GPT-6.3 / Gemini)</option>
              <option value="companion">companion (Gemini 4 Carbon)</option>
              <option value="heartbeat-daemon">heartbeat-daemon (DeepSeek Flash)</option>
              <option value="private-local">private-local (PC GPU Zero-Egress)</option>
            </select>
            <input id="chat-route-override" placeholder="Optional route override (e.g. pc-gpu/qwen3)" />
          </div>
          <div class="row2">
            <select id="chat-teammate-id">
              <option value="">Default Persona (Nyx)</option>
            </select>
            <input type="file" id="chat-attachment" accept="image/*,audio/*,application/pdf" />
          </div>
          <div class="chat-thread" id="chat-thread">
            <div class="muted sub">Ask Nyx anything — multimodal attachments, voice turn, parallel tools, Sentinel holds, FTS5 recall, live streaming, and mid-flight Hard Stop.</div>
          </div>
          <form class="stack" id="chat-form">
            <textarea id="chat-input" placeholder="Message Nyx... (Enter to send, Shift+Enter for newline)" rows="2"></textarea>
            <div class="actions" style="justify-content:space-between;">
              <span class="sub muted mono" id="chat-status">idle</span>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" id="chat-voice-btn">Voice Turn</button>
                <button type="button" class="danger" id="chat-stop-btn">Hard Stop</button>
                <button type="submit" class="primary" id="chat-send-btn">Send Stream</button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </section>
`

export const CHAT_SCRIPT = `
      let activeSessionId = null;
      let chatBusy = false;
      let voiceRec = null;
      let voiceChunks = [];
      let voiceSearchTimer = null;

      function formatMsgHtml(raw) {
        let s = esc(String(raw || ''));
        s = s.replace(/\`\`\`[a-zA-Z0-9_-]*\\n([\\s\\S]*?)\`\`\`/g, '<pre class="code-blk mono">$1</pre>');
        s = s.replace(/\`([^\`\\n]+)\`/g, '<code class="inl">$1</code>');
        s = s.replace(/\\*\\*([^\\*\\n]+)\\*\\*/g, '<strong>$1</strong>');
        s = s.replace(/(\\/share\\/art_[a-zA-Z0-9_-]+\\?exp=\\d+&amp;sig=[a-f0-9]+)/g, '<a class="share-lnk" href="$1" target="_blank" rel="noopener">$1</a>');
        return s;
      }

      window.__nyxUpdateTeammateSelect = function(list) {
        const sel = document.getElementById('chat-teammate-id');
        if (!sel) return;
        const prev = sel.value;
        const items = Array.isArray(list) ? list : [];
        sel.innerHTML = '<option value="">Default Persona (Nyx)</option>' + items.map(t =>
          '<option value="' + esc(t.id) + '">' + esc(t.name) + ' (' + esc(t.role) + ')</option>'
        ).join('');
        if (prev && items.some(t => t.id === prev)) sel.value = prev;
      };

      async function loadSessions() {
        try {
          const res = await fetch(base + '/api/sessions');
          if (!res.ok) return;
          const data = await res.json();
          const list = Array.isArray(data.sessions) ? data.sessions : [];
          const el = document.getElementById('chat-session-list');
          if (list.length === 0) {
            el.innerHTML = '<div class="muted sub">No conversations yet.</div>';
            return;
          }
          el.innerHTML = list.map(s =>
            '<div class="session-item ' + (s.id === activeSessionId ? 'active' : '') + '" data-session-id="' + esc(s.id) + '">' +
              '<span class="session-title">' + esc(s.title) + '</span>' +
              '<button type="button" class="danger" data-delete-session="' + esc(s.id) + '" style="padding:2px 6px;font-size:11px;">×</button>' +
            '</div>'
          ).join('');
        } catch {}
      }

      async function openSession(sessionId) {
        activeSessionId = sessionId;
        const thread = document.getElementById('chat-thread');
        try {
          const res = await fetch(base + '/api/sessions/messages?sessionId=' + encodeURIComponent(sessionId));
          if (!res.ok) return;
          const data = await res.json();
          const msgs = Array.isArray(data.messages) ? data.messages : [];
          thread.innerHTML = msgs.map(m => {
            if (m.role === 'tool') {
              return '<div class="msg tool"><strong>tool:' + esc(m.toolName || 'call') + '</strong>\\n' + esc(String(m.content || '').slice(0, 1200)) + '</div>';
            }
            const thinkHtml = m.thinking ? '<details class="think"><summary>Thinking trace</summary>' + esc(m.thinking) + '</details>' : '';
            return '<div class="msg ' + esc(m.role) + '">' + thinkHtml + formatMsgHtml(m.content || '') + '</div>';
          }).join('') || '<div class="muted sub">Empty session.</div>';
          thread.scrollTop = thread.scrollHeight;
          await loadSessions();
        } catch (err) {
          notify('Failed to open session: ' + err.message, true);
        }
      }

      const searchInputEl = document.getElementById('chat-search-input');
      const searchResultsEl = document.getElementById('chat-search-results');
      if (searchInputEl && searchResultsEl) {
        searchInputEl.addEventListener('input', () => {
          clearTimeout(voiceSearchTimer);
          const q = searchInputEl.value.trim();
          if (!q) { searchResultsEl.innerHTML = ''; return; }
          voiceSearchTimer = setTimeout(async () => {
            try {
              const res = await fetch(base + '/api/sessions/search?q=' + encodeURIComponent(q));
              if (!res.ok) return;
              const data = await res.json();
              const hits = Array.isArray(data.hits) ? data.hits : [];
              searchResultsEl.innerHTML = hits.length === 0
                ? '<div class="sub muted">No matches.</div>'
                : hits.slice(0, 8).map(h =>
                  '<div class="session-item" data-search-session="' + esc(h.sessionId) + '">' +
                    '<span class="sub" style="font-size:11.5px;">' + esc(h.snippet || h.sessionId) + '</span>' +
                  '</div>'
                ).join('');
            } catch {}
          }, 250);
        });
        searchResultsEl.addEventListener('click', async (ev) => {
          const row = ev.target.closest('[data-search-session]');
          if (row) {
            await openSession(row.dataset.searchSession);
          }
        });
      }

      document.getElementById('chat-new-btn').addEventListener('click', () => {
        activeSessionId = null;
        document.getElementById('chat-thread').innerHTML =
          '<div class="muted sub">New session ready. Send a message to begin.</div>';
        document.getElementById('chat-session-title').textContent = 'Nyx Chat · New Session';
        loadSessions();
      });

      document.getElementById('chat-session-list').addEventListener('click', async (ev) => {
        const delBtn = ev.target.closest('button[data-delete-session]');
        if (delBtn) {
          ev.stopPropagation();
          const id = delBtn.dataset.deleteSession;
          await fetch(base + '/api/sessions?id=' + encodeURIComponent(id), { method: 'DELETE' });
          if (activeSessionId === id) {
            activeSessionId = null;
            document.getElementById('chat-thread').innerHTML = '<div class="muted sub">Session deleted.</div>';
          }
          await loadSessions();
          return;
        }
        const row = ev.target.closest('.session-item[data-session-id]');
        if (row) {
          document.getElementById('chat-session-title').textContent = row.querySelector('.session-title').textContent;
          await openSession(row.dataset.sessionId);
        }
      });

      document.getElementById('chat-input').addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          document.getElementById('chat-form').requestSubmit();
        }
      });

      document.getElementById('chat-stop-btn').addEventListener('click', async () => {
        if (!activeSessionId) { notify('No active session to stop.'); return; }
        await fetch(base + '/api/chat/stop', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId: activeSessionId }),
        });
        document.getElementById('chat-status').textContent = 'stopped';
        chatBusy = false;
      });

      const voiceBtn = document.getElementById('chat-voice-btn');
      if (voiceBtn) {
        voiceBtn.addEventListener('click', async () => {
          if (voiceRec && voiceRec.state === 'recording') {
            voiceRec.stop();
            voiceBtn.textContent = 'Voice Turn';
            voiceBtn.classList.remove('warn');
            return;
          }
          if (!navigator.mediaDevices || !window.MediaRecorder) {
            notify('Browser audio recording unavailable.', true);
            return;
          }
          try {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            voiceChunks = [];
            voiceRec = new MediaRecorder(stream);
            voiceRec.ondataavailable = (e) => { if (e.data && e.data.size > 0) voiceChunks.push(e.data); };
            voiceRec.onstop = async () => {
              stream.getTracks().forEach(t => t.stop());
              const blob = new Blob(voiceChunks, { type: voiceRec.mimeType || 'audio/webm' });
              const b64 = await new Promise((resolve) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
                reader.readAsDataURL(blob);
              });
              document.getElementById('chat-status').textContent = 'transcribing...';
              try {
                const res = await fetch(base + '/api/voice/turn', {
                  method: 'POST',
                  headers: { 'content-type': 'application/json' },
                  body: JSON.stringify({
                    audioBase64: b64,
                    mimeType: blob.type || 'audio/webm',
                    ...(activeSessionId ? { sessionId: activeSessionId } : {}),
                    role: document.getElementById('chat-role-select').value,
                    synthesizeReply: true,
                  }),
                });
                const data = await res.json();
                if (!res.ok || !data.ok) throw new Error(data.error || ('HTTP ' + res.status));
                activeSessionId = data.sessionId;
                const thread = document.getElementById('chat-thread');
                if (thread.querySelector('.muted.sub')) thread.innerHTML = '';
                const uDiv = document.createElement('div');
                uDiv.className = 'msg user';
                uDiv.textContent = '[Voice] ' + data.transcript;
                const aDiv = document.createElement('div');
                aDiv.className = 'msg assistant';
                aDiv.innerHTML = formatMsgHtml(data.text);
                thread.appendChild(uDiv);
                thread.appendChild(aDiv);
                thread.scrollTop = thread.scrollHeight;
                if (data.replyAudio && data.replyAudio.dataBase64) {
                  new Audio('data:' + data.replyAudio.mimeType + ';base64,' + data.replyAudio.dataBase64).play().catch(() => {});
                }
                document.getElementById('chat-status').textContent = 'voice done';
                await loadSessions();
              } catch (err) {
                notify('Voice turn failed: ' + err.message, true);
                document.getElementById('chat-status').textContent = 'error';
              }
            };
            voiceRec.start();
            voiceBtn.textContent = 'Stop & Send';
            voiceBtn.classList.add('warn');
          } catch (err) {
            notify('Mic access denied: ' + err.message, true);
          }
        });
      }

      document.getElementById('chat-form').addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (chatBusy) return;
        const inputEl = document.getElementById('chat-input');
        const message = inputEl.value.trim();
        if (!message) return;
        inputEl.value = '';
        chatBusy = true;
        const statusEl = document.getElementById('chat-status');
        const routeBadge = document.getElementById('chat-route-badge');
        const thread = document.getElementById('chat-thread');
        if (thread.querySelector('.muted.sub')) thread.innerHTML = '';

        const fileEl = document.getElementById('chat-attachment');
        const attachments = [];
        if (fileEl && fileEl.files && fileEl.files[0]) {
          const f = fileEl.files[0];
          const b64 = await new Promise((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
            reader.readAsDataURL(f);
          });
          const mime = f.type || 'application/octet-stream';
          const kind = mime.startsWith('image/') ? 'image' : (mime.startsWith('audio/') ? 'audio' : 'document');
          attachments.push({ kind, mimeType: mime, dataBase64: b64, filename: f.name });
          fileEl.value = '';
        }

        const userDiv = document.createElement('div');
        userDiv.className = 'msg user';
        userDiv.textContent = attachments.length ? message + ' [' + attachments[0].kind + ' attached]' : message;
        thread.appendChild(userDiv);

        const asstDiv = document.createElement('div');
        asstDiv.className = 'msg assistant';
        const thinkDetails = document.createElement('details');
        thinkDetails.className = 'think';
        thinkDetails.style.display = 'none';
        const thinkSum = document.createElement('summary');
        thinkSum.textContent = 'Thinking trace';
        const thinkBody = document.createElement('div');
        thinkDetails.appendChild(thinkSum);
        thinkDetails.appendChild(thinkBody);
        const textSpan = document.createElement('div');
        asstDiv.appendChild(thinkDetails);
        asstDiv.appendChild(textSpan);
        thread.appendChild(asstDiv);
        thread.scrollTop = thread.scrollHeight;

        const role = document.getElementById('chat-role-select').value;
        const routeOverride = document.getElementById('chat-route-override').value.trim();
        const teammateId = (document.getElementById('chat-teammate-id')?.value || '').trim();
        statusEl.textContent = 'streaming...';
        let rawAssistantText = '';

        try {
          const res = await fetch(base + '/api/chat/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              ...(activeSessionId ? { sessionId: activeSessionId } : {}),
              message,
              role,
              ...(routeOverride ? { routeOverride } : {}),
              ...(teammateId ? { teammateId } : {}),
              ...(attachments.length ? { attachments } : {}),
            }),
          });
          if (!res.ok || !res.body) {
            const errTxt = await res.text();
            throw new Error(errTxt || ('HTTP ' + res.status));
          }
          const reader = res.body.getReader();
          const dec = new TextDecoder();
          let buf = '';
          let curEvent = 'message';
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buf += dec.decode(value, { stream: true });
            let idx;
            while ((idx = buf.indexOf('\\n\\n')) >= 0) {
              const block = buf.slice(0, idx);
              buf = buf.slice(idx + 2);
              let dataLine = '';
              for (const line of block.split('\\n')) {
                if (line.startsWith('event:')) curEvent = line.slice(6).trim();
                else if (line.startsWith('data:')) dataLine += line.slice(5).trim();
              }
              if (!dataLine) continue;
              const payload = JSON.parse(dataLine);
              if (curEvent === 'session') {
                activeSessionId = payload.sessionId;
                routeBadge.textContent = payload.route;
              } else if (curEvent === 'thinking-delta') {
                thinkDetails.style.display = 'block';
                thinkBody.textContent += payload.delta;
              } else if (curEvent === 'text-delta') {
                rawAssistantText += payload.delta;
                textSpan.textContent = rawAssistantText;
              } else if (curEvent === 'tool-start') {
                const td = document.createElement('div');
                td.className = 'msg tool';
                td.id = 'tc-' + payload.call.id;
                td.textContent = 'Running tool ' + payload.call.name + ' ' + JSON.stringify(payload.call.arguments);
                thread.insertBefore(td, asstDiv);
              } else if (curEvent === 'tool-end') {
                const td = document.getElementById('tc-' + payload.call.id) || document.createElement('div');
                td.className = 'msg tool' + (payload.blocked || !payload.ok ? ' blocked' : '');
                td.textContent = (payload.blocked ? 'BLOCKED ' : (payload.ok ? 'OK ' : 'ERR ')) +
                  payload.call.name + ' → ' + String(payload.output || '').slice(0, 600);
                if (!td.parentNode) thread.insertBefore(td, asstDiv);
              } else if (curEvent === 'done') {
                textSpan.innerHTML = formatMsgHtml(rawAssistantText);
                routeBadge.textContent = payload.routeUsed;
                statusEl.textContent = 'done (' + payload.steps + ' step)';
              } else if (curEvent === 'error') {
                textSpan.textContent += '\\n[Error: ' + payload.error + ']';
                statusEl.textContent = 'error';
              }
              thread.scrollTop = thread.scrollHeight;
            }
          }
          await loadSessions();
        } catch (err) {
          textSpan.textContent = '[Stream error: ' + err.message + ']';
          statusEl.textContent = 'error';
        } finally {
          chatBusy = false;
        }
      });
`
