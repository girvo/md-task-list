#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const { WebSocketServer } = require('ws');
const chokidar = require('chokidar');

const argv = process.argv.slice(2);
if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
  console.error('Usage: md-task-list <path-to-markdown-file>');
  process.exit(argv.length === 0 ? 1 : 0);
}

const filePath = path.resolve(process.cwd(), argv[0]);
if (!fs.existsSync(filePath)) {
  console.error(`File not found: ${filePath}`);
  process.exit(1);
}

// ---------- Markdown parsing ----------

function parseTableRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|')) s = s.slice(0, -1);
  return s.split('|').map((c) => c.trim());
}

function isTableSeparator(line) {
  if (!line || !line.includes('|') && !line.includes('-')) return false;
  if (!/^[\s|:\-]+$/.test(line)) return false;
  const cells = parseTableRow(line);
  if (cells.length === 0) return false;
  return cells.every((c) => /^:?-+:?$/.test(c));
}

function parseMarkdown(text) {
  const lines = text.split('\n');
  const blocks = [];
  let inCode = false;
  let codeBuf = null;
  let codeLang = '';
  let currentSectionId = -1;
  let sectionCounter = 0;
  let paraBuf = null;

  const flushPara = () => {
    if (paraBuf && paraBuf.lines.length) {
      blocks.push({
        type: 'paragraph',
        text: paraBuf.lines.join(' '),
        sectionId: paraBuf.sectionId,
      });
    }
    paraBuf = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const lineNumber = i + 1;

    // Code fence detection
    const fenceMatch = raw.match(/^(\s*)```(.*)$/);
    if (fenceMatch) {
      flushPara();
      if (!inCode) {
        inCode = true;
        codeBuf = [];
        codeLang = fenceMatch[2].trim();
      } else {
        blocks.push({
          type: 'code',
          lang: codeLang,
          text: codeBuf.join('\n'),
          sectionId: currentSectionId,
        });
        inCode = false;
        codeBuf = null;
        codeLang = '';
      }
      continue;
    }

    if (inCode) {
      codeBuf.push(raw);
      continue;
    }

    // Headings
    const h1 = raw.match(/^#\s+(.*)$/);
    const h2 = raw.match(/^##\s+(.*)$/);
    const h3 = raw.match(/^###\s+(.*)$/);
    if (h1) {
      flushPara();
      blocks.push({ type: 'h1', text: h1[1].trim() });
      continue;
    }
    if (h2) {
      flushPara();
      currentSectionId = sectionCounter++;
      blocks.push({ type: 'h2', text: h2[1].trim(), sectionId: currentSectionId });
      continue;
    }
    if (h3) {
      flushPara();
      blocks.push({ type: 'h3', text: h3[1].trim(), sectionId: currentSectionId });
      continue;
    }

    // GFM table: a line containing `|`, immediately followed by a separator row
    if (raw.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      flushPara();
      const headers = parseTableRow(raw);
      let j = i + 2;
      const rows = [];
      while (j < lines.length) {
        const peek = lines[j];
        if (/^\s*$/.test(peek)) break;
        if (!peek.includes('|')) break;
        if (/^(\s*)```/.test(peek)) break;
        if (/^#{1,6}\s/.test(peek)) break;
        rows.push(parseTableRow(peek));
        j++;
      }
      blocks.push({
        type: 'table',
        headers,
        rows,
        sectionId: currentSectionId,
      });
      i = j - 1; // for-loop will increment past the last consumed row
      continue;
    }

    // Task / bullet
    const task = raw.match(/^(\s*)-\s+\[([ xX])\]\s?(.*)$/);
    if (task) {
      flushPara();
      blocks.push({
        type: 'task',
        indent: task[1].length,
        checked: task[2].toLowerCase() === 'x',
        text: task[3],
        line: lineNumber,
        sectionId: currentSectionId,
      });
      continue;
    }
    const bullet = raw.match(/^(\s*)-\s+(.*)$/);
    if (bullet) {
      flushPara();
      blocks.push({
        type: 'bullet',
        indent: bullet[1].length,
        text: bullet[2],
        sectionId: currentSectionId,
      });
      continue;
    }

    // Blank line ends a paragraph
    if (/^\s*$/.test(raw)) {
      flushPara();
      continue;
    }

    // Paragraph text — accumulate consecutive non-special lines
    if (!paraBuf || paraBuf.sectionId !== currentSectionId) {
      flushPara();
      paraBuf = { lines: [], sectionId: currentSectionId };
    }
    paraBuf.lines.push(raw.trim());
  }
  flushPara();
  // If file ended mid code block, flush it anyway
  if (inCode && codeBuf) {
    blocks.push({
      type: 'code',
      lang: codeLang,
      text: codeBuf.join('\n'),
      sectionId: currentSectionId,
    });
  }
  return blocks;
}

// ---------- Toggle a checkbox on a specific line ----------

function toggleLine(lineNumber) {
  const raw = fs.readFileSync(filePath, 'utf8');
  // Find start of line N (1-indexed) by counting newlines
  let idx = 0;
  let currentLine = 1;
  while (currentLine < lineNumber) {
    const next = raw.indexOf('\n', idx);
    if (next === -1) throw new Error(`Line ${lineNumber} not found`);
    idx = next + 1;
    currentLine++;
  }
  // From idx, find the next "[ ]" or "[x]"/"[X]" before the end of line
  const eol = raw.indexOf('\n', idx);
  const lineEnd = eol === -1 ? raw.length : eol;
  const lineSlice = raw.slice(idx, lineEnd);
  const m = lineSlice.match(/^(\s*-\s*)\[([ xX])\]/);
  if (!m) throw new Error(`Line ${lineNumber} is not a checkbox line`);
  const innerPos = idx + m[1].length + 1; // position of the char inside [ ]
  const cur = raw[innerPos];
  const next = cur === ' ' ? 'x' : ' ';
  const updated = raw.slice(0, innerPos) + next + raw.slice(innerPos + 1);
  fs.writeFileSync(filePath, updated);
  return next === 'x';
}

// ---------- HTTP / WS server ----------

const app = express();
app.use(express.json());

app.get('/', (_req, res) => {
  res.type('html').send(HTML);
});

app.get('/api/doc', (_req, res) => {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    res.json({
      file: path.basename(filePath),
      blocks: parseMarkdown(text),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

let suppressNextWatchEvent = false;
app.post('/api/toggle', (req, res) => {
  const { line } = req.body || {};
  if (typeof line !== 'number') {
    return res.status(400).json({ error: 'line (number) required' });
  }
  try {
    suppressNextWatchEvent = true;
    const checked = toggleLine(line);
    res.json({ ok: true, checked });
  } catch (err) {
    suppressNextWatchEvent = false;
    res.status(400).json({ error: err.message });
  }
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server });
wss.on('connection', (ws) => {
  ws.send(JSON.stringify({ type: 'hello' }));
});
function broadcast(msg) {
  const data = JSON.stringify(msg);
  wss.clients.forEach((c) => {
    if (c.readyState === 1) c.send(data);
  });
}

// File watcher
const watcher = chokidar.watch(filePath, { ignoreInitial: true });
watcher.on('change', () => {
  if (suppressNextWatchEvent) {
    suppressNextWatchEvent = false;
    // Still notify clients so they re-render with the new checked state
    broadcast({ type: 'reload' });
    return;
  }
  broadcast({ type: 'reload' });
});

server.listen(0, async () => {
  const port = server.address().port;
  const url = `http://localhost:${port}`;
  console.log(`md-task-list serving ${path.basename(filePath)} at ${url}`);
  try {
    const open = (await import('open')).default;
    await open(url);
  } catch (err) {
    console.log('(could not auto-open browser:', err.message + ')');
  }
});

// ---------- Inline frontend ----------

const HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>md-task-list</title>
<style>
  :root {
    --bg: #0f1115;
    --panel: #161a22;
    --panel-2: #1c2230;
    --border: #262d3d;
    --text: #e6e9ef;
    --muted: #8a93a6;
    --accent: #6aa9ff;
    --accent-2: #4f8cff;
    --good: #4ade80;
    --code-bg: #0b0e14;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    font-size: 14px;
    line-height: 1.5;
  }
  .wrap {
    max-width: 880px;
    margin: 0 auto;
    padding: 24px 20px 80px;
  }
  header {
    position: sticky;
    top: 0;
    background: var(--bg);
    padding-top: 16px;
    padding-bottom: 14px;
    margin-top: -16px;
    border-bottom: 1px solid var(--border);
    z-index: 10;
  }
  h1.title {
    margin: 0 0 6px;
    font-size: 22px;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .meta {
    color: var(--muted);
    font-size: 12px;
    margin-bottom: 10px;
  }
  .progress {
    height: 6px;
    background: var(--panel);
    border-radius: 3px;
    overflow: hidden;
    border: 1px solid var(--border);
  }
  .progress > div {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-2), var(--accent));
    transition: width 200ms ease;
  }
  .progress-label {
    display: flex;
    justify-content: space-between;
    color: var(--muted);
    font-size: 11px;
    margin-top: 4px;
    margin-bottom: 4px;
    font-variant-numeric: tabular-nums;
  }
  section.h2 {
    margin-top: 22px;
    padding: 14px 16px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .section-head {
    display: flex;
    align-items: center;
    gap: 12px;
    margin: 0 0 10px;
  }
  .section-head h2 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
    color: var(--text);
    flex-shrink: 0;
  }
  .section-head .section-bar {
    flex: 1;
    height: 4px;
    background: var(--panel-2);
    border-radius: 2px;
    overflow: hidden;
  }
  .section-head .section-bar > div {
    height: 100%;
    background: linear-gradient(90deg, var(--accent-2), var(--accent));
    transition: width 200ms ease;
  }
  .section-head .section-count {
    color: var(--muted);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
  }
  h3.sub {
    margin: 14px 0 6px;
    font-size: 13px;
    font-weight: 600;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
  }
  .item {
    display: flex;
    align-items: flex-start;
    gap: 8px;
    padding: 4px 0;
  }
  .item.indent-1 { padding-left: 18px; }
  .item.indent-2 { padding-left: 36px; }
  .item.indent-3 { padding-left: 54px; }
  .item .bullet-dot {
    color: var(--muted);
    margin-top: 1px;
    flex-shrink: 0;
    width: 14px;
    text-align: center;
  }
  .item input[type="checkbox"] {
    margin: 4px 0 0;
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    accent-color: var(--accent-2);
    cursor: pointer;
  }
  .item label {
    cursor: pointer;
    word-break: break-word;
  }
  .item.done label {
    color: var(--muted);
    text-decoration: line-through;
    text-decoration-color: rgba(138, 147, 166, 0.5);
  }
  .paragraph {
    color: var(--muted);
    font-size: 13px;
    margin: 8px 0;
  }
  pre.code {
    background: var(--code-bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 10px 12px;
    margin: 10px 0;
    overflow-x: auto;
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 12px;
    color: #cdd6f4;
    line-height: 1.45;
  }
  table.md-table {
    border-collapse: collapse;
    width: 100%;
    margin: 12px 0;
    font-size: 13px;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
  }
  table.md-table th,
  table.md-table td {
    border-bottom: 1px solid var(--border);
    border-right: 1px solid var(--border);
    padding: 6px 10px;
    text-align: left;
    vertical-align: top;
  }
  table.md-table th:last-child,
  table.md-table td:last-child {
    border-right: none;
  }
  table.md-table tbody tr:last-child td {
    border-bottom: none;
  }
  table.md-table th {
    background: var(--panel-2);
    font-weight: 600;
    color: var(--text);
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.03em;
  }
  table.md-table tbody tr:nth-child(even) td {
    background: rgba(255, 255, 255, 0.015);
  }
  code.inline {
    background: var(--panel-2);
    border-radius: 3px;
    padding: 1px 5px;
    font-family: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
    font-size: 12px;
  }
  a { color: var(--accent); }
  .toast {
    position: fixed;
    bottom: 16px;
    right: 16px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 6px;
    padding: 8px 12px;
    color: var(--muted);
    font-size: 12px;
    opacity: 0;
    transition: opacity 200ms;
    pointer-events: none;
  }
  .toast.show { opacity: 1; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1 class="title" id="docTitle">Loading…</h1>
    <div class="meta" id="docMeta"></div>
    <div class="progress-label">
      <span>Overall progress</span>
      <span id="overallLabel">0 / 0</span>
    </div>
    <div class="progress"><div id="overallBar" style="width:0%"></div></div>
  </header>
  <main id="content"></main>
</div>
<div class="toast" id="toast">connected</div>
<script>
(function() {
  const contentEl = document.getElementById('content');
  const titleEl = document.getElementById('docTitle');
  const metaEl = document.getElementById('docMeta');
  const overallBar = document.getElementById('overallBar');
  const overallLabel = document.getElementById('overallLabel');
  const toast = document.getElementById('toast');

  function showToast(msg) {
    toast.textContent = msg;
    toast.classList.add('show');
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => toast.classList.remove('show'), 1500);
  }

  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, c => ({
      '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
    }[c]));
  }

  // Inline markdown: backticks → <code>, **bold**, *italic*, [text](url)
  function inlineMd(s) {
    let out = escapeHtml(s);
    out = out.replace(/\`([^\`]+)\`/g, '<code class="inline">$1</code>');
    out = out.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
    out = out.replace(/\\[([^\\]]+)\\]\\(([^)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
    return out;
  }

  function indentClass(indent) {
    if (!indent) return '';
    if (indent <= 2) return 'indent-1';
    if (indent <= 4) return 'indent-2';
    return 'indent-3';
  }

  let currentDoc = null;

  async function load() {
    const r = await fetch('/api/doc');
    const doc = await r.json();
    currentDoc = doc;
    render(doc);
  }

  function render(doc) {
    metaEl.textContent = doc.file;
    const blocks = doc.blocks;

    // Find h1 title
    const h1 = blocks.find(b => b.type === 'h1');
    titleEl.textContent = h1 ? h1.text : doc.file;

    // Group blocks by h2 section. Pre-h2 blocks go in a pseudo-section "intro".
    const sections = new Map(); // sectionId -> { header, blocks: [] }
    sections.set(-1, { header: null, blocks: [] });
    for (const b of blocks) {
      if (b.type === 'h1') continue;
      if (b.type === 'h2') {
        sections.set(b.sectionId, { header: b, blocks: [] });
      } else {
        const sid = b.sectionId == null ? -1 : b.sectionId;
        if (!sections.has(sid)) sections.set(sid, { header: null, blocks: [] });
        sections.get(sid).blocks.push(b);
      }
    }

    contentEl.innerHTML = '';

    let overallTotal = 0, overallDone = 0;

    for (const [sid, sec] of sections) {
      if (sid === -1 && sec.blocks.length === 0) continue;

      const wrap = document.createElement('section');
      wrap.className = 'h2';

      // Compute progress for this section
      const tasks = sec.blocks.filter(b => b.type === 'task');
      const done = tasks.filter(t => t.checked).length;
      overallTotal += tasks.length;
      overallDone += done;

      if (sec.header) {
        const head = document.createElement('div');
        head.className = 'section-head';
        const h = document.createElement('h2');
        h.textContent = sec.header.text;
        head.appendChild(h);
        if (tasks.length > 0) {
          const bar = document.createElement('div');
          bar.className = 'section-bar';
          const inner = document.createElement('div');
          inner.style.width = (done / tasks.length * 100) + '%';
          bar.appendChild(inner);
          head.appendChild(bar);
          const count = document.createElement('span');
          count.className = 'section-count';
          count.textContent = done + ' / ' + tasks.length;
          head.appendChild(count);
        }
        wrap.appendChild(head);
      }

      for (const b of sec.blocks) {
        wrap.appendChild(renderBlock(b));
      }

      contentEl.appendChild(wrap);
    }

    overallLabel.textContent = overallDone + ' / ' + overallTotal;
    overallBar.style.width = (overallTotal ? (overallDone / overallTotal * 100) : 0) + '%';
  }

  function renderBlock(b) {
    if (b.type === 'h3') {
      const el = document.createElement('h3');
      el.className = 'sub';
      el.textContent = b.text;
      return el;
    }
    if (b.type === 'paragraph') {
      const el = document.createElement('div');
      el.className = 'paragraph';
      el.innerHTML = inlineMd(b.text);
      return el;
    }
    if (b.type === 'code') {
      const pre = document.createElement('pre');
      pre.className = 'code';
      pre.textContent = b.text;
      return pre;
    }
    if (b.type === 'table') {
      const tbl = document.createElement('table');
      tbl.className = 'md-table';
      const thead = document.createElement('thead');
      const trh = document.createElement('tr');
      for (const h of b.headers) {
        const th = document.createElement('th');
        th.innerHTML = inlineMd(h);
        trh.appendChild(th);
      }
      thead.appendChild(trh);
      tbl.appendChild(thead);
      const tbody = document.createElement('tbody');
      for (const row of b.rows) {
        const tr = document.createElement('tr');
        for (let ci = 0; ci < b.headers.length; ci++) {
          const td = document.createElement('td');
          td.innerHTML = inlineMd(row[ci] || '');
          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      return tbl;
    }
    if (b.type === 'task') {
      const div = document.createElement('div');
      div.className = 'item ' + indentClass(b.indent) + (b.checked ? ' done' : '');
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = b.checked;
      cb.id = 'task-' + b.line;
      cb.addEventListener('change', () => toggleTask(b.line, cb));
      const label = document.createElement('label');
      label.htmlFor = cb.id;
      label.innerHTML = inlineMd(b.text);
      div.appendChild(cb);
      div.appendChild(label);
      return div;
    }
    if (b.type === 'bullet') {
      const div = document.createElement('div');
      div.className = 'item ' + indentClass(b.indent);
      const dot = document.createElement('span');
      dot.className = 'bullet-dot';
      dot.textContent = '•';
      const label = document.createElement('label');
      label.innerHTML = inlineMd(b.text);
      div.appendChild(dot);
      div.appendChild(label);
      return div;
    }
    const el = document.createElement('div');
    return el;
  }

  async function toggleTask(line, cb) {
    cb.disabled = true;
    try {
      const r = await fetch('/api/toggle', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ line })
      });
      if (!r.ok) throw new Error((await r.json()).error || 'toggle failed');
      // Re-render after a short delay; the WS reload event will arrive too
      await load();
    } catch (e) {
      showToast('Error: ' + e.message);
      cb.checked = !cb.checked;
    } finally {
      cb.disabled = false;
    }
  }

  // WebSocket for live reload
  function connectWS() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(proto + '//' + location.host);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'reload') {
          load();
        }
      } catch (e) {}
    };
    ws.onclose = () => {
      setTimeout(connectWS, 1000);
    };
    ws.onerror = () => { try { ws.close(); } catch(e) {} };
  }

  load();
  connectWS();
})();
</script>
</body>
</html>`;
