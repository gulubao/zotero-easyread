/* SPDX-License-Identifier: MIT -- Pure data conversion, also exercised in Node. */
var EasyReadCore = {
  validID(id) { return typeof id === "string" && /^[A-Za-z0-9_-]{4,64}$/.test(id); },
  officialOpen(id, anchor = "", sha256 = "") {
    if (!this.validID(id)) throw new Error("无效的 EasyRead 论文标识。");
    if (sha256 && !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("无效的 PDF 指纹。");
    const block = String(anchor).split("#")[0];
    if (block && !/^[A-Za-z0-9_-]{1,64}$/.test(block)) throw new Error("无效的 EasyRead 段落标识。");
    return "open?" + (sha256 ? "sha256=" + sha256 : "id=" + id) + (block ? "&block=" + block : "");
  },
  validBase(url) {
    return typeof url === "string" && /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.test(url)
      && Number(url.split(":").pop()) <= 65535;
  },
  escape(value) {
    return String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
  },
  text(value) {
    // Never insert untrusted Markdown/HTML into Zotero's note editor.
    return String(value ?? "").split(/\n\s*\n/).map(p => `<p>${this.escape(p).replace(/\n/g,"<br>")}</p>`).join("");
  },
  link(libraryID, key, anchor = "") {
    if (!Number.isInteger(libraryID) || libraryID < 1 || !/^[A-Z0-9]{8}$/.test(key)) throw new Error("无效的 Zotero 附件标识。");
    return `zotero://easyread/${libraryID}/${key}` + (anchor ? `?anchor=${encodeURIComponent(anchor)}` : "");
  },
  parseLink(spec) {
    const match = /^zotero:\/\/easyread\/(\d+)\/([A-Z0-9]{8})(?:\?anchor=([^#]*))?(?:#.*)?$/.exec(spec);
    if (!match) throw new Error("无效的 EasyRead 阅读链接。");
    const anchor = match[3] ? decodeURIComponent(match[3]) : "";
    if (anchor.length > 256) throw new Error("段落标识过长。");
    return {libraryID: Number(match[1]), key: match[2], anchor};
  },
  // First token of an EasyRead .desktop Exec= line. Anything else is "".
  linuxExec(text) {
    const body = String(text || "");
    if (!/easyread/i.test(body)) return "";
    const line = body.split(/\r?\n/).map(s => s.trim()).find(s => /^Exec=/i.test(s));
    if (!line) return "";
    const rest = line.replace(/^Exec=/i, "").trim();
    let token = "";
    if (rest.startsWith('"') || rest.startsWith("'")) {
      const quote = rest[0];
      const end = rest.indexOf(quote, 1);
      if (end <= 1) return "";
      token = rest.slice(1, end);
    } else token = rest.split(/\s+/)[0] || "";
    const name = token.split(/[\\/]/).pop();
    if (!/^easyread$/i.test(name) && !/^easyread.*\.appimage$/i.test(name)) return "";
    return token;
  },
  // No timestamps here: identical reader content produces identical HTML.
  render(state, source, options = {}) {
    if (!state?.paper || !state?.reader || !this.validID(source.id)) throw new Error("EasyRead 笔记数据尚未准备好。");
    const e = value => this.escape(value);
    const paper = state.paper, reader = state.reader;
    const blocks = new Map((paper.blocks || []).map(b => [b.id, b]));
    const order = new Map((paper.blocks || []).map((b, i) => [b.id, i]));
    const jump = anchor => `<a href="${e(this.link(source.libraryID, source.attachmentKey, anchor))}">返回 EasyRead</a>`;
    const position = anchor => {
      const b = blocks.get(String(anchor || "").split("#")[0]);
      return (b?.page ? `原 PDF 第 ${e(b.page)} 页 · ` : "") + jump(anchor || "");
    };
    let html = `<div data-schema-version="9"><h1>EasyRead 阅读笔记</h1><p>${e(source.title || paper.meta?.title_en || "论文")}</p><p>${jump("")}</p>`;
    html += "<p>本笔记由 EasyRead 同步。摘录可能来自中文译文；AI 回答标为阅读辅助。需要补充时建议另建笔记，手动编辑此笔记后再次同步会保留旧版本。</p>";
    const general = reader.paper_note?.body;
    if (general?.trim()) html += "<h2>整篇笔记</h2>" + this.text(general);
    const notes = Object.values(reader.notes || {}).filter(n => n && !n.deleted).sort((a, b) =>
      (order.get(String(a.anchor || a.key || "").split("#")[0]) ?? 1e9) - (order.get(String(b.anchor || b.key || "").split("#")[0]) ?? 1e9)
      || String(a.created || "").localeCompare(String(b.created || "")) || String(a.id).localeCompare(String(b.id)));
    if (notes.length) html += "<h2>划线与批注</h2>";
    for (const n of notes) {
      const anchor = n.anchor || n.key || "";
      const kind = {highlight:"划线",question:"问题",note:"笔记"}[n.kind] || "笔记";
      const color = {yellow:"黄色",green:"绿色",blue:"蓝色",pink:"粉色"}[n.color] || "";
      html += `<h3>${e(kind + (color ? " · " + color : ""))}</h3><p>${position(anchor)}</p>`;
      if (n.quote) html += `<blockquote>${this.text(n.quote)}</blockquote>`;
      if (n.body) html += this.text(n.body);
      // English context is a whole source paragraph, never presented as an exact translated-span match.
      const b = blocks.get(String(anchor).split("#")[0]);
      if (options.englishContext !== false && b?.en) html += `<p><strong>对应段落英文（上下文）</strong></p>${this.text(b.en)}`;
    }
    const entries = options.includeAI === false ? [] : (state.discussion?.entries || []).filter(x => x && !x.deleted && x.body);
    if (entries.length) html += "<h2>已保存的 AI 回答与页边讨论（阅读辅助）</h2>";
    for (const d of entries) {
      const reply = notes.find(n => n.id === d.reply_to);
      const anchor = d.anchor || reply?.anchor || "";
      html += `<h3>${e(d.title || d.q || "页边讨论")}</h3><p>${position(anchor)}</p>`;
      if (d.quote) html += `<blockquote>${this.text(d.quote)}</blockquote>`;
      if (d.q && d.q !== d.title) html += `<p><strong>问题：</strong>${e(d.q)}</p>`;
      html += this.text(d.body);
    }
    if (!general?.trim() && !notes.length && !entries.length) html += "<p>尚无阅读笔记。</p>";
    return html + "</div>";
  },

  /* ---------- Native Zotero highlights ----------
     EasyRead keeps a highlight as quote + prefix/suffix inside one text unit (paragraph, list item, caption),
     usually on the Chinese translation. paper.json's sents ([[en end, zh end], …]) aligns the two languages
     sentence by sentence, exactly as EasyRead's own reader mirrors highlights. The matching English sentence is
     then found among the characters EasyRead extracted from the PDF (extract/page-NNN.chars.json:
     [char, x0, y0, x1, y1], page fractions, origin top left). */
  // Zotero's annotation palette. EasyRead draws "pink" as red.
  zoteroColor(color) { return {yellow:"#ffd400",green:"#5fb236",blue:"#2ea8e5",pink:"#ff6666"}[color] || "#ffd400"; },
  // Same scoring as EasyRead's reader (anchor.js findQuote).
  findQuote(text, q, prefix, suffix, start) {
    if (!q) return -1;
    let best = -1, bestScore = -1;
    for (let i = text.indexOf(q); i >= 0; i = text.indexOf(q, i + 1)) {
      let score = 0;
      if (prefix && text.slice(Math.max(0, i - prefix.length), i).endsWith(prefix.slice(-8))) score += 2;
      if (suffix && text.slice(i + q.length, i + q.length + suffix.length).startsWith(suffix.slice(0, 8))) score += 2;
      if (i === start) score++;
      if (score > bestScore) { best = i; bestScore = score; }
    }
    return best;
  },
  // EasyRead quotes rendered text. Drop the Markdown markers that render to nothing, keeping a map to raw offsets.
  visible(raw) {
    const s = String(raw || ""), out = [], map = [];
    for (let i = 0; i < s.length; i++) {
      if ((s[i] === "*" || s[i] === "_") && s[i + 1] === s[i]) { i++; continue; }
      if (s[i] === "*" || s[i] === "`") continue;
      out.push(s[i]); map.push(i);
    }
    map.push(s.length);
    return {text: out.join(""), map};
  },
  // The text unit a note key names: "p1-1", "p15-2#3" (list item), "fig1#caption".
  unitOf(blocks, key) {
    const [id, field] = String(key || "").split("#");
    const b = blocks.get(id);
    if (!b) return null;
    if (field == null) return {block:b, en:b.en, zh:b.zh, sents:b.type === "para" ? b.sents : null};
    if (field === "caption") return {block:b, en:b.caption_en, zh:b.caption_zh, sents:null};
    if (/^\d+$/.test(field) && b.type === "list" && Array.isArray(b.items)) {
      const item = b.items[+field];
      return item ? {block:b, en:item.en, zh:item.zh, sents:item.sents} : null;
    }
    return null;
  },
  // EasyRead's alignOf: usable only while it still matches both texts.
  alignOf(unit) {
    const s = unit?.sents, en = String(unit?.en || ""), zh = String(unit?.zh || "");
    if (!Array.isArray(s) || s.length < 2) return null;
    const last = s[s.length - 1];
    if (!Array.isArray(last) || last[0] !== en.length || last[1] !== zh.length) return null;
    for (let i = 0; i < s.length; i++) {
      const prev = i ? s[i - 1] : [0, 0];
      if (!Array.isArray(s[i]) || !(s[i][0] > prev[0]) || !(s[i][1] > prev[1])) return null;
    }
    return s;
  },
  // Sentence ends of text EasyRead did not align. Chinese ends at 。！？ (with closing marks and the stray ‖ some
  // translations keep); English at . ! ? before a capital or digit, except after common abbreviations and initials.
  sentenceEnds(text, lang) {
    const s = String(text || ""), ends = [];
    const re = lang === "zh" ? /[。！？!?]+[”’」』）)\]*‖]*/g : /[.!?]+["”’)\]*]*(?=\s+[*"“(\[$]*[A-Z0-9])/g;
    let kept = 0;
    for (const m of s.matchAll(re)) {
      const end = m.index + m[0].length;
      if (lang !== "zh") {
        const word = (s.slice(0, m.index).match(/(\S+)$/)?.[1] || "").replace(/^[(\["“]+/, "");
        if (/^(?:e\.g|i\.e|et al|al|cf|vs|etc|fig|figs|eq|eqs|sec|ref|refs|no|approx|resp|[a-z])$/i.test(word)) continue;
      }
      if (end >= s.length || !/[\p{L}\p{N}]/u.test(s.slice(end))) break;
      if (/[\p{L}\p{N}]/u.test(s.slice(kept, end))) { ends.push(end); kept = end; }
    }
    ends.push(s.length);
    return ends;
  },
  // Pair sentences in order when both languages have the same count.
  guessAlign(en, zh) {
    const e = this.sentenceEnds(en, "en"), z = this.sentenceEnds(zh, "zh");
    return e.length === z.length ? e.map((end, i) => [end, z[i]]) : null;
  },
  // Raw offsets of a highlight part, and the text they index.
  locateQuote(unit, edit, part) {
    const q = String(part.quote || "");
    if (!unit || !q.trim()) return null;
    const sides = part.side === "en" ? ["en", "zh"] : ["zh", "en"];
    const raws = sides.map(side => [side, side === "zh" ? (edit ?? unit.zh) : unit.en]).filter(([, raw]) => typeof raw === "string" && raw);
    const at = (side, raw, start, end) => ({side, start, end, text:raw, edited:side === "zh" && edit != null});
    for (const [side, raw] of raws) {
      let i = this.findQuote(raw, q, part.prefix, part.suffix, part.start);
      if (i >= 0) return at(side, raw, i, i + q.length);
      const v = this.visible(raw);
      i = this.findQuote(v.text, q, part.prefix, part.suffix, part.start);
      if (i >= 0) return at(side, raw, v.map[i], v.map[i + q.length - 1] + 1);
    }
    // Rendered math (∼ for $\sim$) never matches its TeX source: align letters and digits instead.
    const needle = this.fold(q);
    if (needle.length < 4) return null;
    for (const [side, raw] of raws) {
      const codes = [], map = [];
      for (let i = 0; i < raw.length; i++) for (const c of this.fold(raw[i])) { codes.push(c.charCodeAt(0)); map.push(i); }
      const hit = this.alignSpan(needle, Uint16Array.from(codes));
      if (hit && hit.score >= 0.75) return at(side, raw, map[hit.start], map[hit.end - 1] + 1);
    }
    return null;
  },
  // English span for a located quote: the quote itself on the English side, else every aligned sentence it touches.
  englishSpan(unit, loc) {
    const en = String(unit.en || "");
    const trim = (start, end) => {
      while (start < end && /\s/.test(en[start])) start++;
      while (end > start && /\s/.test(en[end - 1])) end--;
      return end > start ? {start, end} : null;
    };
    if (loc.side === "en") { const span = trim(loc.start, loc.end); return span && {...span, level:"exact"}; }
    // EasyRead's alignment holds only for the unedited translation; otherwise pair sentences by count.
    const s = (loc.edited ? null : this.alignOf(unit)) || (en ? this.guessAlign(en, loc.text) : null);
    if (!s) return null;
    let first = -1, last = -1;
    for (let i = 0; i < s.length; i++) {
      const z0 = i ? s[i - 1][1] : 0, z1 = s[i][1];
      if (z1 > loc.start && z0 < loc.end) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return null;
    const span = trim(first ? s[first - 1][0] : 0, s[last][0]);
    return span && {...span, level:"sentence"};
  },
  // Letters and digits only: ligatures, accents, hyphenation and spacing differ between the PDF and EasyRead's text.
  fold(text) { return String(text).normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, ""); },
  // English text without TeX, which the PDF draws as glyphs that never match its source.
  foldEnglish(text) {
    return this.fold(String(text).replace(/\$\$[\s\S]*?\$\$|\$[^$]*\$|\\\([\s\S]*?\\\)|\\\[[\s\S]*?\\\]/g, " "));
  },
  // Characters with a folded form, in extraction order, each remembering its page and box.
  hay(entries) {
    const codes = [], at = [];
    entries.forEach((e, index) => { for (const c of this.fold(e.ch)) { codes.push(c.charCodeAt(0)); at.push(index); } });
    return {codes:Uint16Array.from(codes), at};
  },
  // Semi-global alignment: the whole needle against any stretch of the hay. Returns the hay range and a 0..1 score.
  alignSpan(needle, codes) {
    const n = needle.length, m = codes.length;
    if (!n || !m) return null;
    let prev = new Int32Array(m + 1), cur = new Int32Array(m + 1);
    let prevFrom = new Int32Array(m + 1), curFrom = new Int32Array(m + 1);
    for (let j = 0; j <= m; j++) prevFrom[j] = j;
    for (let i = 1; i <= n; i++) {
      const a = needle.charCodeAt(i - 1);
      cur[0] = -i; curFrom[0] = 0;
      for (let j = 1; j <= m; j++) {
        let best = prev[j - 1] + (a === codes[j - 1] ? 2 : -1), from = prevFrom[j - 1];
        if (prev[j] - 1 > best) { best = prev[j] - 1; from = prevFrom[j]; }
        if (cur[j - 1] - 1 > best) { best = cur[j - 1] - 1; from = curFrom[j - 1]; }
        cur[j] = best; curFrom[j] = from;
      }
      [prev, cur] = [cur, prev]; [prevFrom, curFrom] = [curFrom, prevFrom];
    }
    let end = 0;
    for (let j = 1; j <= m; j++) if (prev[j] > prev[end]) end = j;
    return end > prevFrom[end] ? {start:prevFrom[end], end, score:prev[end] / (2 * n)} : null;
  },
  // Characters inside a block's layout regions, region by region (columns and pages in reading order).
  regionEntries(entry, chars) {
    const out = [], pad = 0.006;
    for (const r of entry?.regions?.length ? entry.regions : entry ? [entry] : []) {
      const list = chars.get(r.page), box = r.box;
      if (!Array.isArray(list) || !Array.isArray(box)) continue;
      list.forEach((row, index) => {
        if (!Array.isArray(row) || typeof row[0] !== "string" || /^\s+$/.test(row[0])) return;
        const cx = (row[1] + row[3]) / 2, cy = (row[2] + row[4]) / 2;
        if (cx >= box[0] - pad && cx <= box[2] + pad && cy >= box[1] - pad && cy <= box[3] + pad)
          out.push({page:r.page, index, ch:row[0], box:row.slice(1, 5)});
      });
    }
    return out;
  },
  pageEntries(pages, chars) {
    const out = [];
    for (const page of pages) (chars.get(page) || []).forEach((row, index) => {
      if (Array.isArray(row) && typeof row[0] === "string" && !/^\s+$/.test(row[0])) out.push({page, index, ch:row[0], box:row.slice(1, 5)});
    });
    return out;
  },
  // One rectangle per line, in PDF points (origin bottom left) as Zotero stores them.
  position(entries, sizes) {
    const lines = [];
    for (const e of entries) {
      const [x0, y0, x1, y1] = e.box, line = lines[lines.length - 1];
      const overlap = line && line.page === e.page ? Math.min(y1, line.y1) - Math.max(y0, line.y0) : -1;
      if (line && overlap > 0.3 * Math.min(y1 - y0, line.y1 - line.y0) && x0 > line.x0 - 0.01) {
        line.x0 = Math.min(line.x0, x0); line.y0 = Math.min(line.y0, y0); line.x1 = Math.max(line.x1, x1); line.y1 = Math.max(line.y1, y1);
      } else lines.push({page:e.page, index:e.index, x0, y0, x1, y1});
    }
    if (!lines.length) return null;
    const first = lines[0].page, r3 = v => Math.round(v * 1000) / 1000;
    const rects = page => lines.filter(l => l.page === page).map(l => {
      const {w, h} = sizes.get(l.page);
      return [r3(l.x0 * w), r3((1 - l.y1) * h), r3(l.x1 * w), r3((1 - l.y0) * h)];
    });
    const position = {pageIndex:first - 1, rects:rects(first)};
    // Zotero draws a highlight over at most two consecutive pages.
    if (lines.some(l => l.page === first + 1)) position.nextPageRects = rects(first + 1);
    const top = Math.min(...lines.filter(l => l.page === first).map(l => l.y0)) * sizes.get(first).h;
    const sortIndex = [String(first - 1).padStart(5, "0"), String(lines[0].index).padStart(6, "0"), String(Math.max(0, Math.floor(top))).padStart(5, "0")].join("|");
    return {position, sortIndex, page:first};
  },
  // Entries covering `text` in the hay, or null when the PDF text does not match well enough.
  match(text, entries, punctuation = true) {
    const needle = this.foldEnglish(text);
    if (needle.length < 2 || !entries.length) return null;
    const hay = this.hay(entries), hit = this.alignSpan(needle, hay.codes);
    if (!hit || hit.score < 0.6) return null;
    let first = hay.at[hit.start], last = hay.at[hit.end - 1];
    // Letters decide the match. A sentence takes along the punctuation around it, such as its full stop.
    const same = (a, b) => a.page === b.page && Math.abs(a.box[1] - b.box[1]) < (b.box[3] - b.box[1]);
    while (punctuation && first > 0 && /^[(\[“‘"']$/.test(entries[first - 1].ch) && same(entries[first - 1], entries[first])) first--;
    while (punctuation && last + 1 < entries.length && /^[.,;:!?)\]”’"'%…]$/.test(entries[last + 1].ch) && same(entries[last + 1], entries[last])) last++;
    return entries.slice(first, last + 1);
  },
  // Notes to mirror: every live highlight part with a quote. A note across paragraphs has one part per paragraph.
  highlightParts(reader) {
    const out = [];
    for (const n of Object.values(reader?.notes || {})) {
      if (!n || n.deleted || n.unmarked || !String(n.quote || "").trim()) continue;
      const parts = Array.isArray(n.parts) && n.parts.length ? n.parts : [n];
      parts.forEach((part, i) => out.push({id:parts.length > 1 ? `${n.id}#${i}` : String(n.id), note:n, part}));
    }
    return out;
  },
  // Pages whose characters these parts need.
  highlightPages(reader, layout) {
    const pages = new Set();
    for (const {part} of this.highlightParts(reader)) {
      const entry = layout?.[String(part.anchor || part.key || "").split("#")[0]];
      for (const r of entry?.regions?.length ? entry.regions : entry ? [entry] : []) if (Number.isInteger(r.page)) pages.add(r.page);
    }
    return [...pages].sort((a, b) => a - b);
  },
  /* state: {paper, reader}; layout: layout.json; chars: Map(page number → chars.json rows).
     Returns Zotero annotation JSON (without key) per part, and the parts that could not be placed. */
  highlights(state, layout, chars) {
    const paper = state.paper || {}, reader = state.reader || {};
    const blocks = new Map((paper.blocks || []).map(b => [b.id, b]));
    const sizes = new Map((paper.meta?.pages || []).map(p => [p.n, {w:Number(p.w) || 612, h:Number(p.h) || 792}]));
    const items = [], failed = [];
    for (const {id, note, part} of this.highlightParts(reader)) {
      const key = String(part.key || part.anchor || ""), anchor = String(part.anchor || key).split("#")[0];
      const entry = layout?.[anchor];
      const regions = entry?.regions?.length ? entry.regions : entry ? [entry] : [];
      const fail = reason => failed.push({id, quote:String(part.quote), reason});
      if (!regions.length || regions.some(r => !sizes.has(r.page))) { fail("没有版面位置"); continue; }
      const unit = this.unitOf(blocks, key);
      const near = this.regionEntries(entry, chars);
      const wide = () => this.pageEntries([...new Set(regions.map(r => r.page))], chars);
      const find = (text, punctuation) => this.match(text, near, punctuation) || this.match(text, wide(), punctuation);
      let level = "", text = "", hit = null;
      const loc = unit && this.locateQuote(unit, reader.edits?.[key]?.zh ?? null, part);
      const span = loc && this.englishSpan(unit, loc);
      if (span) {
        text = String(unit.en).slice(span.start, span.end);
        hit = find(text, span.level !== "exact"); level = span.level;
      }
      if (!hit && unit?.en) { text = String(unit.en); hit = find(text); level = "paragraph"; }
      if (!hit && (part.math || unit?.block?.type === "math") && near.length) { text = String(unit?.block?.tex || part.quote); hit = near; level = "paragraph"; }
      if (!hit) { fail(unit ? "PDF 中找不到对应英文" : "找不到所在段落"); continue; }
      const placed = this.position(hit, sizes);
      if (!placed) { fail("PDF 中找不到对应英文"); continue; }
      const comment = [];
      if (loc?.side !== "en") comment.push("译文划线：" + String(part.quote).trim());
      if (String(note.body || "").trim()) comment.push((note.kind === "question" ? "问题：" : "") + String(note.body).trim());
      if (level === "paragraph") comment.push("（未能对应到句子，标出整段）");
      items.push({id, level, json:{
        type:part.style === "underline" || note.style === "underline" ? "underline" : "highlight",
        text:this.visible(text).text.replace(/\s+/g, " ").trim(),
        comment:comment.join("\n\n"),
        color:this.zoteroColor(note.color),
        pageLabel:String(placed.page),
        sortIndex:placed.sortIndex,
        position:placed.position,
        tags:[{name:"EasyRead"}]
      }});
    }
    return {items, failed};
  }
};
if (typeof module !== "undefined") module.exports = EasyReadCore;
