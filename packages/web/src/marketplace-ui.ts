/**
 * Self-contained HTML/CSS/JS panel for `#tab-marketplace` (`🧩 插件与工坊`)
 * featuring 8 one-click MCP server presets, 6 one-click SKILL.md playbooks,
 * `.nyxbot.json` bot bundle export/import, and PDF/Office/Markdown KB ingestion.
 * @module @nyx-os/web/marketplace-ui
 */

export const MARKETPLACE_CSS = `
    .mp-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(260px, 1fr));
      gap: 11px;
      margin-top: 10px;
    }
    .mp-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 13px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 8px;
      transition: border-color 0.15s ease;
    }
    .mp-card:hover { border-color: var(--accent-line); }
    .mp-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .mp-title { font-size: 13px; font-weight: 620; color: var(--text); display: flex; align-items: center; gap: 6px; }
    .mp-desc { font-size: 11.5px; color: var(--muted); line-height: 1.42; }
    .kb-dropzone {
      border: 1px dashed var(--border-strong);
      background: var(--surface-2);
      border-radius: 12px;
      padding: 18px;
      text-align: center;
      cursor: pointer;
      transition: border-color 0.16s, background 0.16s;
    }
    .kb-dropzone:hover, .kb-dropzone.drag {
      border-color: var(--accent);
      background: var(--accent-soft);
    }
`

export const MARKETPLACE_TAB_HTML = `
    <section id="tab-marketplace" class="panel">
      <div class="grid">
        <div class="card">
          <h2>📚 个人知识库导入 (PDF / Word / Excel / PPT / MD)</h2>
          <div class="sub muted">纯本地零依赖解压提取正文，切分后写入长期记忆，方便她随时引用。</div>
          <input type="file" id="kb-file-input" accept=".pdf,.docx,.xlsx,.pptx,.txt,.md,.csv,.json" hidden />
          <div class="kb-dropzone" id="kb-dropzone" style="margin-top:10px;">
            <strong style="font-size:13px;color:var(--text);">点击选择文档，或直接拖入此处</strong>
            <div class="sub muted" style="margin-top:4px;">支持 PDF · DOCX · XLSX · PPTX · Markdown · CSV · TXT（最大 6 MB）</div>
          </div>
          <div class="actions" style="margin-top:10px;justify-content:space-between;align-items:center;">
            <span class="sub mono" id="kb-ingest-status">等待导入文档</span>
            <button type="button" id="kb-pick-btn" class="primary">选择文档导入</button>
          </div>
        </div>

        <div class="card">
          <h2>📦 分身人格包 (.nyxbot.json) 导入 / 导出</h2>
          <div class="sub muted">把当前主搭档或分身的脸面、人格提示词与推荐工具打包分享或一键导入。</div>
          <input type="file" id="bot-import-input" accept=".json,.nyxbot.json" hidden />
          <div class="actions" style="margin-top:12px;">
            <button type="button" class="primary" id="bot-export-btn">导出当前分身包 (.nyxbot.json)</button>
            <button type="button" id="bot-import-btn">导入分身包…</button>
          </div>
          <div class="sub muted" id="bot-bundle-status" style="margin-top:10px;">包含：Bot 名称、角色、脸面配方、自定义人格宪章与每日预算建议。</div>
        </div>
      </div>

      <div class="card" style="margin-top:14px;">
        <h2>🔌 一键安装 MCP 生态插件 (8 精选)</h2>
        <div class="sub muted">点击即可写入 MCP Server Hub，需要密钥的插件可在 <span class="mono">Sentinel Vault</span> 中补全环境变量。</div>
        <div class="mp-grid" id="mp-mcp-grid"></div>
      </div>

      <div class="card" style="margin-top:14px;">
        <h2>📖 一键安装 SKILL.md 技能包 (6 精选)</h2>
        <div class="sub muted">写入 <span class="mono">~/.nyx-os/skills/</span>，立即成为她可调用的领域方法论手册。</div>
        <div class="mp-grid" id="mp-skill-grid"></div>
      </div>
    </section>
`

export const MARKETPLACE_SCRIPT = `
      const MP_MCP_PRESETS = [
        { name: 'fetch', title: 'Fetch 网页抓取', desc: '抓取公开网页并转换为干净的 Markdown，适合调研与总结。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-fetch'], tag: '调研' },
        { name: 'filesystem', title: 'Filesystem 工作区', desc: '受控访问指定本地目录，支持检索、读取与整理文件。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'], tag: '文件' },
        { name: 'github', title: 'GitHub 仓库协作', desc: '读取 Issue、PR 与代码提交（需在 Vault 设置 GITHUB_PERSONAL_ACCESS_TOKEN）。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], tag: '代码' },
        { name: 'sqlite', title: 'SQLite 数据分析', desc: '直接查询本地 SQLite 数据库表结构与统计指标。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sqlite', '--db-path', './data.sqlite'], tag: '数据' },
        { name: 'memory-graph', title: 'Memory 知识图谱', desc: '额外的实体关系图谱存储，辅助复杂项目记忆。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-memory'], tag: '记忆' },
        { name: 'brave-search', title: 'Brave 联网搜索', desc: '实时网页与新闻搜索（需在 Vault 设置 BRAVE_API_KEY）。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-brave-search'], tag: '搜索' },
        { name: 'sequential-thinking', title: '分步推理助手', desc: '显式拆解多步骤推理与验证假设，降低复杂任务幻觉。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-sequential-thinking'], tag: '推理' },
        { name: 'postgres', title: 'PostgreSQL 只读分析', desc: '连接只读数据库实例做指标排查（需在 Vault 设置 POSTGRES_URL）。', command: 'npx', args: ['-y', '@modelcontextprotocol/server-postgres'], tag: '数据' },
      ];

      const MP_SKILL_PRESETS = [
        {
          name: 'daily-briefing',
          title: '晨间简报官',
          desc: '汇总健康指标、待办承诺与当日重点，输出 5 行内可执行早报。',
          content: '# Daily Briefing Skill\\n\\nGenerate a crisp morning briefing:\\n1. Check server health & active alerts.\\n2. Summarize open commitments and due tasks.\\n3. Check daily model spend vs budget.\\n4. Highlight top 3 priorities for today.\\n',
        },
        {
          name: 'pr-reviewer',
          title: '严苛 PR 审查员',
          desc: '聚焦安全漏洞、边界条件、类型安全与测试缺失的结构化评审。',
          content: '# PR Reviewer Skill\\n\\nReview diffs strictly:\\n- Security (injection, auth bypass, secret leak).\\n- Correctness & edge cases.\\n- Exact types and zero unused deps.\\n- Missing tests for new behavior.\\nOutput severity-ranked bullet points with file paths.\\n',
        },
        {
          name: 'deep-research',
          title: '多源深度调研',
          desc: '交叉比对多来源资料、标注发布日期、提炼反方观点与结论置信度。',
          content: '# Deep Research Skill\\n\\nConduct rigorous research:\\n1. Search at least 3 independent primary sources.\\n2. Check publication dates and discard stale claims.\\n3. Present pros, cons, trade-offs, and citations in a Markdown table.\\n',
        },
        {
          name: 'meeting-notes',
          title: '会议纪要与行动项',
          desc: '从长文本或录音转写中提取决策结论、负责人、截止日期与风险。',
          content: '# Meeting Notes Skill\\n\\nTurn raw transcripts into:\\n- Executive summary (3 bullets max)\\n- Key decisions made\\n- Action items table (Owner | Task | Due Date)\\n- Open questions to follow up\\n',
        },
        {
          name: 'finance-analyst',
          title: '表格与财务分析',
          desc: '读取 Excel/CSV 报表后自动核对总计、同比/环比与异常波动项。',
          content: '# Finance Analyst Skill\\n\\nWhen analyzing spreadsheets:\\n1. Verify column totals and currency units.\\n2. Compute MoM / YoY variances.\\n3. Flag top 3 anomalies and explain possible drivers.\\n4. Offer an interactive HTML dashboard if useful.\\n',
        },
        {
          name: 'vps-ops',
          title: 'VPS 运维急救手册',
          desc: '安全诊断磁盘、内存、端口监听与 systemd 服务状态，先只读后修复。',
          content: '# VPS Ops Skill\\n\\nFollow read-before-write ops:\\n1. Inspect CPU, RAM, disk, and journald errors.\\n2. Verify open ports and TLS expiry.\\n3. Propose minimal reversible fix before running mutating commands.\\n',
        },
      ];

      function renderMarketplace() {
        const mcpEl = document.getElementById('mp-mcp-grid');
        if (mcpEl) {
          mcpEl.innerHTML = MP_MCP_PRESETS.map(function(p) {
            return '<div class="mp-card">' +
              '<div>' +
                '<div class="mp-head"><span class="mp-title">' + esc(p.title) + '</span><span class="badge gold">' + esc(p.tag) + '</span></div>' +
                '<div class="mp-desc" style="margin-top:5px;">' + esc(p.desc) + '</div>' +
                '<div class="sub mono" style="margin-top:6px;font-size:10.5px;">' + esc(p.command + ' ' + p.args.join(' ')) + '</div>' +
              '</div>' +
              '<button type="button" class="primary" data-mp-install-mcp="' + esc(p.name) + '" style="margin-top:6px;padding:5px 10px;font-size:12px;">一键接入</button>' +
            '</div>';
          }).join('');
        }
        const skEl = document.getElementById('mp-skill-grid');
        if (skEl) {
          skEl.innerHTML = MP_SKILL_PRESETS.map(function(s) {
            return '<div class="mp-card">' +
              '<div>' +
                '<div class="mp-head"><span class="mp-title">' + esc(s.title) + '</span><span class="badge ok">SKILL.md</span></div>' +
                '<div class="mp-desc" style="margin-top:5px;">' + esc(s.desc) + '</div>' +
                '<div class="sub mono" style="margin-top:6px;font-size:10.5px;">skills/' + esc(s.name) + '/SKILL.md</div>' +
              '</div>' +
              '<button type="button" class="primary" data-mp-install-skill="' + esc(s.name) + '" style="margin-top:6px;padding:5px 10px;font-size:12px;">一键安装</button>' +
            '</div>';
          }).join('');
        }
      }
      renderMarketplace();

      document.getElementById('mp-mcp-grid')?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button[data-mp-install-mcp]');
        if (!btn) return;
        const preset = MP_MCP_PRESETS.find(p => p.name === btn.dataset.mpInstallMcp);
        if (!preset) return;
        btn.disabled = true;
        btn.textContent = '接入中…';
        try {
          await postAction('mcp.connect', {
            name: preset.name,
            transport: 'stdio',
            config: { command: preset.command, args: preset.args },
          });
          notify('已接入 MCP 插件：' + preset.title);
          await load();
          btn.textContent = '已接入 ✓';
        } catch (err) {
          notify('接入失败: ' + err.message, true);
          btn.textContent = '一键接入';
        } finally {
          btn.disabled = false;
        }
      });

      document.getElementById('mp-skill-grid')?.addEventListener('click', async (ev) => {
        const btn = ev.target.closest('button[data-mp-install-skill]');
        if (!btn) return;
        const preset = MP_SKILL_PRESETS.find(s => s.name === btn.dataset.mpInstallSkill);
        if (!preset) return;
        btn.disabled = true;
        btn.textContent = '安装中…';
        try {
          await postAction('skill.install', { name: preset.name, content: preset.content });
          notify('已安装技能包：' + preset.title);
          await load();
          btn.textContent = '已安装 ✓';
        } catch (err) {
          notify('安装失败: ' + err.message, true);
          btn.textContent = '一键安装';
        } finally {
          btn.disabled = false;
        }
      });

      async function ingestKbFile(file) {
        if (!file) return;
        const statusEl = document.getElementById('kb-ingest-status');
        if (statusEl) statusEl.textContent = '正在解析 ' + file.name + '…';
        try {
          const b64 = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
            reader.onerror = () => reject(new Error('读取文件失败'));
            reader.readAsDataURL(file);
          });
          const out = await postAction('kb.ingest', {
            filename: file.name,
            mimeType: file.type || 'application/octet-stream',
            dataBase64: b64,
          });
          const r = out.result || {};
          if (statusEl) statusEl.textContent = '已导入 ' + (r.chunksStored || 0) + ' 段知识（' + (r.documentKind || 'text') + '）';
          notify('文档已导入记忆库：' + file.name + '（' + (r.chunksStored || 0) + ' 段）');
          await load();
        } catch (err) {
          if (statusEl) statusEl.textContent = '导入失败';
          notify('导入失败: ' + err.message, true);
        }
      }

      const kbInput = document.getElementById('kb-file-input');
      const kbZone = document.getElementById('kb-dropzone');
      document.getElementById('kb-pick-btn')?.addEventListener('click', () => kbInput?.click());
      kbZone?.addEventListener('click', () => kbInput?.click());
      kbInput?.addEventListener('change', (ev) => {
        const f = ev.target.files && ev.target.files[0];
        if (f) void ingestKbFile(f);
        ev.target.value = '';
      });
      kbZone?.addEventListener('dragover', (ev) => { ev.preventDefault(); kbZone.classList.add('drag'); });
      kbZone?.addEventListener('dragleave', () => kbZone.classList.remove('drag'));
      kbZone?.addEventListener('drop', (ev) => {
        ev.preventDefault();
        kbZone.classList.remove('drag');
        const f = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
        if (f) void ingestKbFile(f);
      });

      document.getElementById('bot-export-btn')?.addEventListener('click', () => {
        const botId = window.__nyxActiveBotId ? window.__nyxActiveBotId() : 'primary';
        const av = window.__nyxGetAvatar ? window.__nyxGetAvatar(botId) : {};
        const name = (document.getElementById('sidebar-persona-name')?.textContent || 'Nyx').trim();
        const bundle = {
          format: 'nyx-bot-bundle-v1',
          exportedAt: new Date().toISOString(),
          name: botId === 'primary' ? name : (av.label || botId),
          role: 'companion',
          personaPrompt: 'You are a warm, sharp, autonomous personal AI partner.',
          avatar: {
            shape: av.shape || 'orb',
            color: av.color || 'obsidian-gold',
            expression: av.expression || 'gentle',
            accessory: av.accessory || 'none',
            label: av.label || '',
          },
        };
        const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = (bundle.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'nyx-bot') + '.nyxbot.json';
        a.click();
        URL.revokeObjectURL(url);
        const st = document.getElementById('bot-bundle-status');
        if (st) st.textContent = '已导出：' + a.download;
      });

      const botImportInput = document.getElementById('bot-import-input');
      document.getElementById('bot-import-btn')?.addEventListener('click', () => botImportInput?.click());
      botImportInput?.addEventListener('change', async (ev) => {
        const f = ev.target.files && ev.target.files[0];
        ev.target.value = '';
        if (!f) return;
        try {
          const text = await f.text();
          const bundle = JSON.parse(text);
          const out = await postAction('bot.importBundle', { bundle });
          const r = out.result || {};
          const st = document.getElementById('bot-bundle-status');
          if (st) st.textContent = '已导入分身：' + (r.name || f.name);
          notify('已导入分身包：' + (r.name || f.name));
          await load();
        } catch (err) {
          notify('导入分身包失败: ' + err.message, true);
        }
      });
`
