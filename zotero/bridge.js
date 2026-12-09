/* SPDX-License-Identifier: MIT */
var ZoteroEasyRead = {
  pluginID: "zotero-easyread@local.research",
  version: "0.4.1",
  menus: [],
  busy: false,
  prefs: "extensions.zotero-easyread.",
  paneID: "zotero-easyread-prefs",

  defaultExecutable() {
    if (Zotero.isMac) return "/Applications/EasyRead.app";
    if (Zotero.isLinux) return "";
    return PathUtils.join(Services.env.get("ProgramFiles") || "C:\\Program Files", "EasyRead", "EasyRead.exe");
  },
  appName() { return Zotero.isMac ? "EasyRead.app" : Zotero.isLinux ? "EasyRead.AppImage" : "EasyRead.exe"; },

  pref(key, fallback) { return Zotero.Prefs.get(this.prefs + key, true) ?? fallback; },
  // Path settings default to "" in prefs.js, meaning "detect automatically".
  pathPref(key, fallback) { return String(this.pref(key, "") || "").trim() || fallback; },
  executable() { return this.pathPref("executable", this.defaultExecutable()); },
  legacyHome() { return PathUtils.join(Services.dirsvc.get("Home", Components.interfaces.nsIFile).path, "EasyRead"); },
  home() { return this.resolvedHome || this.pathPref("home", this.legacyHome()); },
  homeCandidates() {
    // Windows installs keep data in <installation>/data. macOS and Ubuntu keep it in ~/EasyRead.
    const installData = Zotero.isWin ? PathUtils.join(PathUtils.parent(this.executable()),"data") : "";
    return [...new Set([this.pathPref("home",this.legacyHome()),installData,this.legacyHome()].filter(Boolean))];
  },
  bridgeDir() { return PathUtils.join(this.home(), "zotero-bridge"); },
  registryPath() { return PathUtils.join(Zotero.Profile.dir, "zotero-easyread.json"); },
  async readJSON(path, fallback = null) {
    try { return JSON.parse(await IOUtils.readUTF8(path)); }
    catch (error) { if (fallback !== null) return fallback; throw error; }
  },
  async writeJSON(path, data) {
    await IOUtils.makeDirectory(PathUtils.parent(path), {ignoreExisting:true});
    await IOUtils.writeUTF8(path, JSON.stringify(data, null, 2), {tmpPath: path + ".tmp"});
  },
  sha(bytes) {
    const hash = Components.classes["@mozilla.org/security/hash;1"].createInstance(Components.interfaces.nsICryptoHash);
    hash.init(hash.SHA256); hash.update(bytes, bytes.length);
    return Array.from(hash.finish(false), c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  },
  hashHTML(html) { return this.sha(new TextEncoder().encode(html)); },
  async start() {
    this.alive = true;
    this.registry = await IOUtils.exists(this.registryPath()) ? await this.readJSON(this.registryPath()) : {schema:1,attachments:{},notes:{}};
    if (this.registry.schema !== 1 || !this.registry.attachments || !this.registry.notes) throw new Error("EasyRead 关联记录格式不兼容。");
    this.registry.annotations ||= {};
    const menu = (label, action, needsSelection = true) => ({
      menuType: "menuitem",
      onShowing: (_event, context) => {
        context.menuElem.label = label;
        context.setEnabled(!this.busy && (!needsSelection || (context.items || Zotero.getMainWindow()?.ZoteroPane.getSelectedItems() || []).length > 0));
      },
      onCommand: (_event, context) => this.run(action, context.items || Zotero.getMainWindow().ZoteroPane.getSelectedItems())
    });
    this.menus.push(Zotero.MenuManager.registerMenu({menuID:"easyread-context",pluginID:this.pluginID,target:"main/library/item",menus:[
      menu("用 EasyRead 阅读", "open"), menu("发送到 EasyRead（批量，先不翻译）", "batch"), menu("同步 EasyRead 阅读笔记", "sync")
    ]}));
    this.menus.push(Zotero.MenuManager.registerMenu({menuID:"easyread-tools",pluginID:this.pluginID,target:"main/menubar/tools",menus:[
      menu("EasyRead：同步所有已关联笔记", "syncAll", false), menu("EasyRead：连接设置…", "settings", false)
    ]}));
    this.protocol = Services.io.getProtocolHandler("zotero").wrappedJSObject;
    const owner = this;
    this.protocolExtension = {loadAsChrome:false, newChannel(uri) {
      owner.openLink(uri.spec).catch(error => owner.alert(error.message));
      return undefined;
    }};
    this.protocol._extensions["zotero://easyread"] = this.protocolExtension;
    if (this.menus.some(id => !id)) throw new Error("EasyRead 菜单注册失败。");
    // A regular Zotero settings pane (Zotero → Settings → EasyRead) instead of an overlay drawn into the main window;
    // it stays reachable from Zotero's own Settings even if the Tools menu entry never fires.
    this.paneID = await Zotero.PreferencePanes.register({pluginID:this.pluginID,id:this.paneID,src:"prefs.xhtml",label:"EasyRead"});
    await this.writeJSON(PathUtils.join(Zotero.Profile.dir,"zotero-easyread-status.json"),{
      ready:true,version:this.version,zoteroVersion:Zotero.version,menus:this.menus,pane:this.paneID,started:new Date().toISOString()
    });
  },
  stop() {
    this.alive = false;
    for (const id of this.menus) Zotero.MenuManager.unregisterMenu(id);
    this.menus = [];
    Zotero.PreferencePanes.unregister(this.paneID);
    if (this.protocol?._extensions["zotero://easyread"] === this.protocolExtension) delete this.protocol._extensions["zotero://easyread"];
  },
  alert(message) { Services.prompt.alert(Zotero.getMainWindow(), "Zotero → EasyRead", String(message)); },
  async run(action, items) {
    if (action === "settings") return this.settings();
    if (this.busy) return this.alert("已有 EasyRead 任务正在处理，请稍候。");
    this.busy = true;
    const progress = new Zotero.ProgressWindow({closeOnClick:true});
    progress.changeHeadline("Zotero → EasyRead");
    progress.addDescription(action.startsWith("sync") ? "正在同步阅读笔记…" : "正在连接 EasyRead…");
    progress.show();
    try {
      let result;
      if (action === "syncAll") result = await this.syncAll();
      else {
        const files = await this.prepare(items);
        if (action === "sync") result = await this.sync(files);
        else {
          if (action === "open" && files.length > 1) throw new Error("直接阅读请选中一篇论文。多篇请使用“发送到 EasyRead（批量，先不翻译）”。");
          const conn = await this.connect();
          const imported = [];
          for (const file of files) imported.push(await this.ensurePaper(file, conn, action === "open" && this.pref("translate", true)));
          await this.navigate(conn, action === "open" ? imported[0].id : "", "", action === "open" ? imported[0].sha256 : "");
          result = `已发送 ${imported.length} 篇${action === "batch" ? "，未自动翻译，可在 EasyRead 中选择翻译" : "，已打开 EasyRead"}。`;
        }
      }
      progress.addDescription(result); progress.startCloseTimer(6000);
    } catch (error) {
      progress.close(); Zotero.logError(error); this.alert(error.message || error);
    } finally { this.busy = false; }
  },
  async request(conn, endpoint, body = undefined, contentType = "application/json") {
    if (!EasyReadCore.validBase(conn.url) || !endpoint.startsWith("/api/")) throw new Error("无效的本地 EasyRead 接口。");
    const options = {responseType:"json",timeout:120000,followRedirects:false,errorDelayMax:0,logBodyLength:0};
    if (body !== undefined) {
      options.body = contentType === "application/pdf" ? body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) : JSON.stringify(body);
      options.headers = {"Content-Type":contentType,"X-Token":conn.token};
    }
    try {
      const response = await Zotero.HTTP.request(body === undefined ? "GET" : "POST", conn.url + endpoint, options);
      return response.response;
    } catch (error) {
      const message = error.xmlhttp?.response?.error;
      throw new Error(message || `无法访问 EasyRead（${error.status || error.message || "连接失败"}）。请检查 EasyRead 是否已打开。`);
    }
  },
  async probe() {
    for (const home of this.homeCandidates()) {
      const info = await this.readJSON(PathUtils.join(home, ".server.json"), {});
      if (!EasyReadCore.validBase(info.url)) continue;
      const options = {responseType:"json",timeout:2500,followRedirects:false};
      let api = 0, version = "";
      try {
        const response = await Zotero.HTTP.request("GET",info.url + "/api/version",options);
        if (response.response?.api !== 1) throw new Error("EasyRead API 版本不兼容，请更新 Zotero EasyRead 插件。");
        api = 1; version = response.response.version || "";
      } catch (error) {
        if (error.message?.includes("API 版本不兼容")) throw error;
        if (error.status !== 404) continue; // EasyRead 1.3.0 did not expose /api/version.
      }
      try {
        const response = await Zotero.HTTP.request("GET",info.url + "/api/library",options);
        const library = response.response;
        if (!library?.token || !Array.isArray(library.items)) continue;
        this.resolvedHome = home;
        return {url:info.url,token:library.token,library,home,api,version};
      } catch (_) {}
    }
    return null;
  },
  homeDir() { return Services.dirsvc.get("Home", Components.interfaces.nsIFile).path; },
  async listChildren(dir) {
    try { return await IOUtils.getChildren(dir); }
    catch (_) { return []; }
  },
  async isFile(path) {
    try { return (await IOUtils.stat(path)).type !== "directory"; }
    catch (_) { return false; }
  },
  async newestFile(paths) {
    let best = "", stamp = -1;
    for (const path of paths) {
      try {
        const stat = await IOUtils.stat(path);
        if (stat.type === "directory") continue;
        const modified = stat.lastModified || 0;
        if (modified >= stamp) { stamp = modified; best = path; }
      } catch (_) {}
    }
    return best;
  },
  // A configured path wins. Ubuntu has no single install location: look for an AppImage, then a
  // registered .desktop entry, then a pip `easyread` on PATH.
  async resolveExecutable() {
    const configured = String(this.pref("executable", "") || "").trim();
    if (configured) return configured;
    if (!Zotero.isLinux) return this.defaultExecutable();
    if (this.resolvedExecutable && await IOUtils.exists(this.resolvedExecutable)) return this.resolvedExecutable;
    const found = await this.findLinuxApp();
    if (found) this.resolvedExecutable = found;
    return found;
  },
  async xdgUserDir(key, fallback) {
    const home = this.homeDir();
    let text = "";
    try { text = await IOUtils.readUTF8(PathUtils.join(home, ".config", "user-dirs.dirs")); }
    catch (_) { return fallback; }
    const match = text.match(new RegExp("^" + key + '="([^"]*)"', "m"));
    if (!match) return fallback;
    return match[1].replace(/^\$HOME(?=\/|$)/, home).replace(/^~(?=\/|$)/, home) || fallback;
  },
  async findLinuxApp() {
    const home = this.homeDir();
    // The registered launcher may be a wrapper (for example one that adds --no-sandbox).
    const fromDesktop = await this.linuxDesktopApp();
    if (fromDesktop) return fromDesktop;
    const groups = [
      [PathUtils.join(home, "Applications")],
      [PathUtils.join(home, "AppImages"), PathUtils.join(home, "appimages"), PathUtils.join(home, ".local", "bin"), PathUtils.join(home, "bin")],
      ["/opt", "/usr/local/bin"],
      [await this.xdgUserDir("XDG_DOWNLOAD_DIR", PathUtils.join(home, "Downloads")), await this.xdgUserDir("XDG_DESKTOP_DIR", PathUtils.join(home, "Desktop"))]
    ];
    for (const group of groups) {
      const hits = [];
      for (const dir of group) {
        for (const path of await this.listChildren(dir)) {
          if (/^EasyRead.*\.AppImage$/i.test(PathUtils.filename(path))) hits.push(path);
        }
      }
      const picked = await this.newestFile(hits);
      if (picked) return picked;
    }
    const pathEnv = Services.env.get("PATH") || "";
    for (const dir of [...pathEnv.split(":"), PathUtils.join(home, ".local", "bin"), "/usr/local/bin", "/usr/bin"]) {
      if (!dir) continue;
      const path = PathUtils.join(dir, "easyread");
      if (await this.isFile(path)) return path;
    }
    return "";
  },
  async linuxDesktopApp() {
    const home = this.homeDir();
    const dataHome = Services.env.get("XDG_DATA_HOME") || PathUtils.join(home, ".local", "share");
    const userDirs = new Set([
      PathUtils.join(dataHome, "applications"),
      PathUtils.join(home, ".local", "share", "applications")
    ]);
    const dirs = [...userDirs, "/usr/local/share/applications", "/usr/share/applications"];
    const found = [];
    for (const dir of dirs) {
      const userDir = userDirs.has(dir);
      for (const path of await this.listChildren(dir)) {
        if (!path.endsWith(".desktop")) continue;
        if (!userDir && !/easyread/i.test(PathUtils.filename(path))) continue;
        let text = "";
        try { text = await IOUtils.readUTF8(path); }
        catch (_) { continue; }
        let command = EasyReadCore.linuxExec(text);
        if (command.startsWith("~/")) command = PathUtils.join(home, command.slice(2));
        if (!command || !PathUtils.isAbsolute(command)) continue;
        if (await this.isFile(command)) found.push(command);
      }
    }
    return this.newestFile(found);
  },
  // Ubuntu 24.04 AppArmor blocks the user namespaces Electron's sandbox needs.
  async apparmorBlocksSandbox() {
    try { return (await IOUtils.readUTF8("/proc/sys/kernel/apparmor_restrict_unprivileged_userns")).trim() === "1"; }
    catch (_) { return false; }
  },
  fileExecutable(path) {
    try {
      const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
      file.initWithPath(path);
      return file.isExecutable();
    } catch (_) { return false; }
  },
  // Pass a path and arguments, never evaluate a shell command. A macOS .app bundle is a folder that exec()
  // refuses, so it is started (or brought to front, receiving any easyread:// link) through /usr/bin/open.
  // Ubuntu runs the AppImage or `easyread` directly; Electron reads easyread:// from argv.
  async openApp(args = []) {
    const executable = await this.resolveExecutable();
    if (!executable) throw new Error(`找不到 ${this.appName()}，请在 Zotero 设置 → EasyRead 中设置路径。`);
    if (Zotero.isMac) return Zotero.Utilities.Internal.exec("/usr/bin/open", ["-a", executable, ...args]);
    const extra = Zotero.isLinux && /\.AppImage$/i.test(PathUtils.filename(executable)) && await this.apparmorBlocksSandbox() ? ["--no-sandbox"] : [];
    return Zotero.Utilities.Internal.exec(executable, [...extra, ...args]);
  },
  async openProtocol(url) {
    if (Zotero.isLinux) {
      if (await IOUtils.exists("/usr/bin/xdg-open")) return Zotero.Utilities.Internal.exec("/usr/bin/xdg-open", [url]);
      if (await IOUtils.exists("/usr/bin/gio")) return Zotero.Utilities.Internal.exec("/usr/bin/gio", ["open", url]);
    }
    Zotero.launchURL(url);
  },
  launch() { this.openApp().catch(error => Zotero.logError(error)); },
  async connect() {
    let conn = await this.probe();
    if (conn) return conn;
    const executable = await this.resolveExecutable();
    if (!executable || !await IOUtils.exists(executable)) throw new Error(`找不到 ${this.appName()}，请在 Zotero 设置 → EasyRead 中设置路径。`);
    if (Zotero.isLinux && !this.fileExecutable(executable)) throw new Error(`${executable} 没有可执行权限。请在终端运行：chmod +x "${executable}"`);
    this.launch();
    for (let i = 0; i < 60 && this.alive; i++) {
      await Zotero.Promise.delay(500); conn = await this.probe(); if (conn) return conn;
    }
    throw new Error("EasyRead 启动超时。请手动打开 EasyRead 后重试。");
  },
  async prepare(items) {
    const attachments = new Map(), missing = [];
    for (const item of items) {
      if (item?.deleted) continue;
      if (item?.isAttachment() && item.attachmentContentType === "application/pdf") attachments.set(item.id, item);
      else if (item?.isRegularItem()) {
        const candidates = item.getAttachments().map(id => Zotero.Items.get(id)).filter(a => a && !a.deleted && a.attachmentContentType === "application/pdf");
        const best = candidates.length ? await item.getBestAttachment() : null;
        if (!candidates.length) { missing.push(item.getField("title")); continue; }
        const attachment = candidates.find(a => a.id === best?.id) || candidates[0];
        attachments.set(attachment.id, attachment);
      }
    }
    if (missing.length) throw new Error("以下文献没有 PDF：\n" + missing.join("\n"));
    if (!attachments.size) throw new Error("请选中论文或 PDF 附件。");
    if (attachments.size > 20) throw new Error("每批最多发送 20 篇论文，请分批选择。");
    const files = [];
    for (const attachment of attachments.values()) {
      const path = await attachment.getFilePathAsync();
      if (!path || !await IOUtils.exists(path)) throw new Error("部分 PDF 尚未下载到本机，请先在 Zotero 下载附件。");
      const stat = await IOUtils.stat(path);
      if (stat.size > 200 * 1024 * 1024) throw new Error("单篇 PDF 超过 EasyRead 的 200 MB 导入上限。");
      const header = await IOUtils.read(path, {maxBytes:5});
      if (String.fromCharCode(...header) !== "%PDF-") throw new Error("所选附件不是有效的 PDF。");
      const parent = attachment.parentID ? Zotero.Items.get(attachment.parentID) : null;
      files.push({attachment, parent, path, stat, libraryID:attachment.libraryID, attachmentKey:attachment.key,
        mapKey:`${attachment.libraryID}:${attachment.key}`, title:parent?.getField("title") || attachment.getField("title"), filename:PathUtils.filename(path)});
    }
    return files;
  },
  async fingerprint(file) {
    const bytes = await IOUtils.read(file.path);
    const stat = await IOUtils.stat(file.path);
    if (stat.size !== file.stat.size || stat.lastModified !== file.stat.lastModified) throw new Error("PDF 在发送时发生变化，请重试。");
    return {bytes, sha256:this.sha(bytes)};
  },
  async ensurePaper(file, conn, translate) {
    const {bytes, sha256} = await this.fingerprint(file);
    const id = sha256.slice(0,12);
    const current = conn.library.items.find(item => item.id === id);
    if (current) {
      // Verify the full digest instead of trusting the 48-bit folder name.
      const paper = await this.request(conn, `/api/p/${id}/part/paper`);
      if (paper.data?.meta?.source_sha256 !== sha256) throw new Error("EasyRead 的 PDF 指纹不匹配，已停止自动关联。");
    } else {
      const result = await this.request(conn, "/api/import?name=" + encodeURIComponent(file.filename) + "&translate=" + (translate ? "1" : "0"), bytes, "application/pdf");
      if (result.id !== id) throw new Error("EasyRead 返回的论文标识与 PDF 指纹不一致。");
      conn.library.items.push({id});
    }
    this.registry.attachments[file.mapKey] = {id,sha256,parentKey:file.parent?.key || null,libraryID:file.libraryID,attachmentKey:file.attachmentKey,title:file.title};
    await this.writeJSON(this.registryPath(), this.registry);
    return {id,sha256};
  },
  async navigate(conn, id, anchor = "", sha256 = "") {
    if (id && !EasyReadCore.validID(id)) throw new Error("无效的 EasyRead 论文标识。");
    if (conn.api === 1) {
      const target = id ? EasyReadCore.officialOpen(id,anchor,sha256) : "";
      const executable = await this.resolveExecutable();
      if (executable && await IOUtils.exists(executable)) {
        try { await this.openApp(target ? ["easyread://" + target] : []); return; }
        catch (error) { Zotero.logError(error); }
      }
      // The app may live elsewhere; whichever copy registered easyread:// still handles the link.
      if ((Zotero.isMac || Zotero.isLinux) && target) {
        try { await this.openProtocol("easyread://" + target); return; }
        catch (error) { Zotero.logError(error); }
      }
      Zotero.launchURL(conn.url + (target ? "/" + target : "/"));
      return;
    }
    const nonce = Services.uuid.generateUUID().toString().replace(/[{}-]/g, "");
    await this.writeJSON(PathUtils.join(this.bridgeDir(), "open.json"), {schema:1,nonce,id,anchor:String(anchor).slice(0,256),at:Date.now(),url:conn.url});
    this.launch();
    for (let i = 0; i < 24; i++) {
      await Zotero.Promise.delay(250);
      const ack = await this.readJSON(PathUtils.join(this.bridgeDir(), "ack.json"), {});
      if (ack.nonce === nonce && ack.ok) return;
      if (ack.nonce === nonce && ack.error) throw new Error("EasyRead 桌面跳转失败：" + ack.error);
    }
    // An unpatched or upgraded desktop app can still read through its local UI.
    Zotero.launchURL(conn.url + (id ? "/read/" + id : "/") + (anchor ? "#b-" + encodeURIComponent(anchor.split("#")[0]) : ""));
  },
  async openLink(spec) {
    if (this.busy) throw new Error("已有 EasyRead 任务正在处理，请稍候。");
    this.busy = true;
    try {
      const {libraryID,key,anchor} = EasyReadCore.parseLink(spec);
      const attachment = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
      if (!attachment || attachment.deleted || !attachment.isAttachment()) throw new Error("这条阅读链接对应的 Zotero 附件已不存在。");
      const files = await this.prepare([attachment]);
      const conn = await this.connect();
      const paper = await this.ensurePaper(files[0], conn, false);
      await this.navigate(conn, paper.id, anchor, paper.sha256);
    } finally { this.busy = false; }
  },
  async saveNote(file, mapping, state) {
    if (!file.parent) throw new Error("独立 PDF 请先关联到 Zotero 文献条目，再同步子笔记。");
    if (!Zotero.Libraries.get(file.libraryID).editable) throw new Error("该 Zotero 文献库为只读，不能回写笔记。");
    const noteMapKey = `${file.libraryID}:${file.parent.key}:${mapping.sha256}`;
    const record = this.registry.notes[noteMapKey];
    const html = EasyReadCore.render(state, {...file,id:mapping.id}, {includeAI:this.pref("includeAI",true),englishContext:this.pref("englishContext",true)});
    const sourceHash = this.hashHTML(html);
    let note = record?.noteKey ? await Zotero.Items.getByLibraryAndKeyAsync(file.libraryID, record.noteKey) : null;
    if (note && (!note.isNote() || note.deleted || note.parentID !== file.parent.id)) note = null;
    let preserved = false;
    if (note && this.hashHTML(note.getNote()) !== record.noteHash) {
      // Keep manually edited note untouched; make a new managed version even if source is unchanged.
      note = null; preserved = true;
    }
    if (note && sourceHash === record.sourceHash) return {changed:false,preserved:false};
    if (!note) {
      note = new Zotero.Item("note"); note.libraryID = file.libraryID; note.parentID = file.parent.id;
      note.addTag("EasyRead");
    }
    note.setNote(html);
    await note.saveTx({undoAction:"undo-action-edit-metadata",undoActionArgs:{count:1}});
    this.registry.notes[noteMapKey] = {noteKey:note.key,noteHash:this.hashHTML(note.getNote()),sourceHash,id:mapping.id,updated:new Date().toISOString()};
    await this.writeJSON(this.registryPath(), this.registry);
    return {changed:true,preserved};
  },
  // Characters EasyRead extracted from one PDF page; a page it has not extracted has none.
  async pageChars(conn, id, page) {
    if (!EasyReadCore.validBase(conn.url) || !EasyReadCore.validID(id) || !Number.isInteger(page) || page < 1) throw new Error("无效的 EasyRead 页面。");
    const url = `${conn.url}/p/${id}/extract/page-${String(page).padStart(3, "0")}.chars.json`;
    try {
      const response = await Zotero.HTTP.request("GET", url, {responseType:"json",timeout:60000,followRedirects:false,errorDelayMax:0,logBodyLength:0});
      return Array.isArray(response.response) ? response.response : [];
    } catch (error) {
      if (error.status === 404) return [];
      throw new Error(`无法读取 EasyRead 第 ${page} 页文字（${error.status || error.message || "连接失败"}）。`);
    }
  },
  // What a person can change on an annotation, apart from the comment. Zotero's reader may rewrite the page label
  // and sort index itself.
  annotationState(item) {
    let position = {};
    try { position = JSON.parse(item.annotationPosition || "{}"); } catch (_) {}
    return {type:item.annotationType,text:item.annotationText || "",color:item.annotationColor || "",
      position,tags:item.getTags().map(t => t.tag).sort()};
  },
  annotationHash(item) { return this.hashHTML(JSON.stringify(this.annotationState(item))); },
  /* Text added after the comment the plugin wrote (a translation plugin appends one) is not an edit.
     Returns what was added ("" for nothing), or null when the annotation was edited in Zotero. */
  appended(item, record) {
    if (record?.comment == null || this.annotationHash(item) !== record.hash) return null;
    const comment = item.annotationComment || "";
    return comment.startsWith(record.comment) ? comment.slice(record.comment.length) : null;
  },
  // 0.4.0 hashed the comment with the rest. While the EasyRead highlight is unchanged, what it wrote is known again.
  upgradeRecord(item, record, json, sourceHash) {
    if (!record || record.comment != null || record.sourceHash !== sourceHash) return;
    const s = this.annotationState(item);
    const old = this.hashHTML(JSON.stringify({type:s.type,text:s.text,comment:json.comment,color:s.color,position:s.position,tags:s.tags}));
    if (old === record.hash && (item.annotationComment || "").startsWith(json.comment)) {
      record.comment = json.comment; record.hash = this.annotationHash(item);
    }
  },
  /* Mirror EasyRead highlights as Zotero PDF highlights, one per highlight (one per paragraph for a highlight across
     paragraphs). An annotation edited in Zotero is left alone; one whose EasyRead highlight was deleted is removed. */
  async saveHighlights(file, mapping, state, conn) {
    const result = {created:0,updated:0,removed:0,preserved:0,failed:[]};
    if (!Zotero.Libraries.get(file.libraryID).editable) throw new Error("该 Zotero 文献库为只读，不能写入高亮。");
    const layout = (await this.request(conn, `/api/p/${mapping.id}/part/layout`))?.data || {};
    const chars = new Map();
    for (const page of EasyReadCore.highlightPages(state.reader, layout)) chars.set(page, await this.pageChars(conn, mapping.id, page));
    const {items, failed} = EasyReadCore.highlights(state, layout, chars);
    result.failed = failed;
    const prefix = `${file.libraryID}:${file.attachmentKey}:${mapping.sha256}:`;
    const live = new Set(EasyReadCore.highlightParts(state.reader).map(p => p.id));
    const current = async record => {
      const item = record?.key ? await Zotero.Items.getByLibraryAndKeyAsync(file.libraryID, record.key) : null;
      return item && item.isAnnotation() && !item.deleted && item.parentID === file.attachment.id ? item : null;
    };
    for (const {id, json} of items) {
      const mapKey = prefix + id, record = this.registry.annotations[mapKey];
      const sourceHash = this.hashHTML(JSON.stringify(json));
      const item = await current(record);
      if (item) this.upgradeRecord(item, record, json, sourceHash);
      const tail = item ? this.appended(item, record) : "";
      if (tail === null) { result.preserved++; continue; }
      // Unchanged, or deleted in Zotero while the EasyRead highlight stayed the same.
      if (record && sourceHash === record.sourceHash) continue;
      const key = item ? item.key : Zotero.DataObjectUtilities.generateKey();
      // An update keeps whatever was appended to the comment.
      const saved = await Zotero.Annotations.saveFromJSON(file.attachment, {...json, key, comment:json.comment + tail});
      const comment = saved.annotationComment || "";
      this.registry.annotations[mapKey] = {key, hash:this.annotationHash(saved), sourceHash, id:mapping.id, updated:new Date().toISOString(),
        comment:tail && comment.endsWith(tail) ? comment.slice(0, comment.length - tail.length) : comment};
      item ? result.updated++ : result.created++;
    }
    for (const [mapKey, record] of Object.entries(this.registry.annotations)) {
      if (!mapKey.startsWith(prefix) || live.has(mapKey.slice(prefix.length))) continue;
      const item = await current(record);
      if (item && this.appended(item, record) !== null) { await item.eraseTx(); result.removed++; }
      delete this.registry.annotations[mapKey];
    }
    await this.writeJSON(this.registryPath(), this.registry);
    return result;
  },
  async readingState(conn,id) {
    const parts = ["paper","reader",...(this.pref("includeAI",true) ? ["discussion"] : [])];
    const responses = await Promise.all(parts.map(part => this.request(conn,`/api/p/${id}/part/${part}`)));
    return Object.fromEntries(parts.map((part,i) => [part,responses[i]?.data || {}]));
  },
  async sync(files) {
    const conn = await this.connect();
    let changed = 0, preserved = 0; const failures = [], seen = new Set();
    const marks = {created:0,updated:0,removed:0,preserved:0,failed:[]}, withMarks = this.pref("annotations", true);
    for (const file of files) {
      try {
        const {sha256} = await this.fingerprint(file);
        const id = sha256.slice(0,12);
        const key = `${file.libraryID}:${file.parent?.key || file.attachmentKey}:${sha256}`;
        if (seen.has(key)) continue; seen.add(key);
        // Also supports PDFs imported manually into EasyRead before installing this plugin.
        if (!conn.library.items.some(p => p.id === id)) throw new Error("尚未在 EasyRead 中导入，请先右键“用 EasyRead 阅读”。");
        const state = await this.readingState(conn,id);
        if (state.paper?.meta?.source_sha256 !== sha256) throw new Error("PDF 指纹不一致，已停止回写。");
        const mapping = {id,sha256};
        this.registry.attachments[file.mapKey] = {...mapping,parentKey:file.parent?.key,libraryID:file.libraryID,attachmentKey:file.attachmentKey,title:file.title};
        // PDF highlights need no parent item, so a standalone PDF still gets them when the child note cannot be written.
        if (withMarks) {
          try {
            const r = await this.saveHighlights(file,mapping,state,conn);
            for (const k of ["created","updated","removed","preserved"]) marks[k] += r[k];
            marks.failed.push(...r.failed.map(f => `${file.title}：“${f.quote.trim().slice(0,30)}”${f.reason}`));
          } catch (error) { failures.push(`${file.title}（PDF 高亮）：${error.message}`); }
        }
        const result = await this.saveNote(file,mapping,state);
        changed += Number(result.changed); preserved += Number(result.preserved);
      } catch (error) { failures.push(`${file.title}：${error.message}`); }
    }
    await this.writeJSON(this.registryPath(), this.registry);
    let summary = `已更新 ${changed} 份笔记${preserved ? `，保留 ${preserved} 份手动编辑版本` : ""}`;
    if (withMarks) {
      summary += `；PDF 高亮新建 ${marks.created}、更新 ${marks.updated}、删除 ${marks.removed}` + (marks.preserved ? `，保留 ${marks.preserved} 条在 Zotero 改过的高亮` : "");
      if (marks.failed.length) summary += `。${marks.failed.length} 条划线未能定位到 PDF 原文，仍保留在笔记中：\n` + marks.failed.slice(0,5).join("\n") + (marks.failed.length > 5 ? "\n……" : "");
    }
    if (failures.length) throw new Error(`${summary}。以下项目未同步：\n` + failures.join("\n"));
    return `${summary}${marks.failed.length ? "" : "，其余内容未变化"}。`;
  },
  async syncAll() {
    const items = [];
    for (const record of Object.values(this.registry.attachments)) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(record.libraryID,record.attachmentKey);
      if (item && !item.deleted) items.push(item);
    }
    if (!items.length) return "尚无已关联论文，请先使用“用 EasyRead 阅读”。";
    // Apply per-file checks without imposing the batch import selection limit.
    const files = [];
    for (const item of items) files.push(...await this.prepare([item]));
    return this.sync(files);
  },
  settings() { Zotero.Utilities.Internal.openPreferences(this.paneID); }
};
