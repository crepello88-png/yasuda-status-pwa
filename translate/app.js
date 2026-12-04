/* translate/app.js — 無料翻訳 PWA
   エンジン:
     builtin  : ブラウザ内蔵 Translator API（Chrome 138+ デスクトップ等。端末内処理・無料・オフライン可）
     google   : translate.googleapis.com の無料エンドポイント（非公式・キー不要）
     mymemory : api.mymemory.translated.net（公式無料枠。匿名 5,000 文字/日、メール付き 50,000 文字/日）
   auto はこの順に試し、失敗したら次へフォールバックする。
   Obsidian 連携:
     書き込み : obsidian:// URI（new + append）で指定ノートへ追記
     読み込み : .md ファイルを開いて翻訳（frontmatter / コードブロックは保持）
*/
(function () {
  "use strict";

  // ---------- 言語定義 ----------
  var LANGS = [
    ["ja", "日本語"], ["en", "英語"], ["zh-CN", "中国語（簡体）"], ["zh-TW", "中国語（繁体）"],
    ["ko", "韓国語"], ["fr", "フランス語"], ["de", "ドイツ語"], ["es", "スペイン語"],
    ["it", "イタリア語"], ["pt", "ポルトガル語"], ["ru", "ロシア語"], ["vi", "ベトナム語"],
    ["th", "タイ語"], ["id", "インドネシア語"], ["ar", "アラビア語"], ["hi", "ヒンディー語"]
  ];
  var LANG_NAME = {};
  LANGS.forEach(function (l) { LANG_NAME[l[0]] = l[1]; });
  // 音声 API 用のロケール
  var SPEECH_LOCALE = {
    ja: "ja-JP", en: "en-US", "zh-CN": "zh-CN", "zh-TW": "zh-TW", ko: "ko-KR", fr: "fr-FR",
    de: "de-DE", es: "es-ES", it: "it-IT", pt: "pt-BR", ru: "ru-RU", vi: "vi-VN", th: "th-TH",
    id: "id-ID", ar: "ar-SA", hi: "hi-IN"
  };
  // ブラウザ内蔵 Translator API の言語コード
  var BUILTIN_CODE = { "zh-CN": "zh", "zh-TW": "zh-Hant" };

  // ---------- 状態 ----------
  var LS = {
    settings: "tr.settings.v1",
    history: "tr.history.v1"
  };
  var settings = Object.assign({
    engine: "auto",
    vault: "",
    note: "翻訳ログ/{date}",
    keepMd: true,
    email: "",
    src: "auto",
    tgt: "jaen"
  }, readJSON(LS.settings, {}));
  var history = readJSON(LS.history, []);
  var last = null; // 直近の翻訳結果 {src, tgt, from, to, engine, at}

  // ---------- DOM ----------
  var $ = function (id) { return document.getElementById(id); };
  var el = {
    src: $("src-lang"), tgt: $("tgt-lang"), swap: $("btn-swap"),
    text: $("src-text"), count: $("char-count"), translate: $("btn-translate"),
    mic: $("btn-mic"), openMd: $("btn-open-md"), file: $("file-md"), clear: $("btn-clear"),
    resultCard: $("result-card"), result: $("tgt-text"), meta: $("result-meta"),
    copy: $("btn-copy"), speak: $("btn-speak"), obsidian: $("btn-obsidian"), saveMd: $("btn-save-md"),
    history: $("history"), export: $("btn-export"), historyClear: $("btn-history-clear"),
    settingsBtn: $("btn-settings"), dialog: $("settings"), badge: $("engine-badge"),
    optEngine: $("opt-engine"), optVault: $("opt-vault"), optNote: $("opt-note"),
    optKeepMd: $("opt-keep-md"), optEmail: $("opt-email"), toast: $("toast")
  };

  // ---------- 初期化 ----------
  function fillSelects() {
    el.src.innerHTML = "";
    el.tgt.innerHTML = "";
    el.src.appendChild(new Option("自動検出", "auto"));
    el.tgt.appendChild(new Option("日本語 ⇄ 英語（自動）", "jaen"));
    LANGS.forEach(function (l) {
      el.src.appendChild(new Option(l[1], l[0]));
      el.tgt.appendChild(new Option(l[1], l[0]));
    });
    el.src.value = settings.src;
    el.tgt.value = settings.tgt;
  }

  function loadSettingsUI() {
    el.optEngine.value = settings.engine;
    el.optVault.value = settings.vault;
    el.optNote.value = settings.note;
    el.optKeepMd.checked = !!settings.keepMd;
    el.optEmail.value = settings.email;
    updateBadge();
  }

  function saveSettings() {
    writeJSON(LS.settings, settings);
    updateBadge();
  }

  function updateBadge() {
    var label = { auto: "自動", builtin: "端末内", google: "Google", mymemory: "MyMemory" }[settings.engine];
    el.badge.textContent = label || "—";
  }

  // ---------- 言語判定（簡易） ----------
  function guessLang(text) {
    if (/[぀-ヿ]/.test(text)) return "ja";
    if (/[가-힯]/.test(text)) return "ko";
    if (/[一-鿿]/.test(text)) return "zh-CN";
    if (/[Ѐ-ӿ]/.test(text)) return "ru";
    if (/[฀-๿]/.test(text)) return "th";
    if (/[؀-ۿ]/.test(text)) return "ar";
    if (/[ऀ-ॿ]/.test(text)) return "hi";
    return "en";
  }

  function normalizeDetected(code) {
    if (!code) return null;
    var c = String(code);
    if (c === "zh" || c === "zh-Hans" || c === "zh-CN") return "zh-CN";
    if (c === "zh-Hant" || c === "zh-TW") return "zh-TW";
    var base = c.split("-")[0].toLowerCase();
    return LANG_NAME[base] ? base : c;
  }

  // 翻訳先 "jaen" の解決：元が日本語なら英語、それ以外は日本語
  function resolveTarget(tgt, from) {
    if (tgt !== "jaen") return tgt;
    return from === "ja" ? "en" : "ja";
  }

  // ---------- エンジン: 端末内 Translator API ----------
  var builtinCache = {};
  function builtinSupported() {
    return typeof self.Translator !== "undefined" && typeof self.Translator.create === "function";
  }
  // 端末内 API は環境によって応答しないことがあるため、必ず時間制限を付ける
  function withTimeout(promise, ms, msg) {
    return Promise.race([promise, new Promise(function (_, reject) {
      setTimeout(function () { reject(new Error(msg)); }, ms);
    })]);
  }
  var detector = null;
  async function builtinDetect(text) {
    if (typeof self.LanguageDetector === "undefined") return guessLang(text);
    try {
      if (!detector) detector = await withTimeout(self.LanguageDetector.create(), 3000, "timeout");
      var r = await withTimeout(detector.detect(text), 3000, "timeout");
      return normalizeDetected(r && r[0] && r[0].detectedLanguage) || guessLang(text);
    } catch (e) {
      return guessLang(text);
    }
  }
  async function builtinTranslate(text, from, to) {
    if (!builtinSupported()) throw new Error("このブラウザは端末内翻訳に対応していません");
    var s = BUILTIN_CODE[from] || from;
    var t = BUILTIN_CODE[to] || to;
    var key = s + ">" + t;
    if (!builtinCache[key]) {
      var avail = await withTimeout(
        self.Translator.availability({ sourceLanguage: s, targetLanguage: t }),
        5000, "端末内翻訳が応答しません");
      if (avail === "unavailable") throw new Error("端末内翻訳はこの言語ペアに未対応です");
      // 自動モードではモデル未取得なら待たずに次のエンジンへ（明示選択時のみダウンロード）
      if (avail !== "available" && settings.engine === "auto") {
        throw new Error("翻訳モデル未ダウンロード");
      }
      builtinCache[key] = await self.Translator.create({
        sourceLanguage: s, targetLanguage: t,
        monitor: function (m) {
          m.addEventListener("downloadprogress", function (e) {
            toast("翻訳モデルをダウンロード中… " + Math.round(e.loaded * 100) + "%");
          });
        }
      });
    }
    return withTimeout(builtinCache[key].translate(text), 30000, "端末内翻訳がタイムアウトしました");
  }

  // ---------- エンジン: Google（無料エンドポイント） ----------
  async function googleTranslate(text, from, to) {
    var parts = chunkByChars(text, 1800);
    var out = [];
    var detected = null;
    for (var i = 0; i < parts.length; i++) {
      var url = "https://translate.googleapis.com/translate_a/single?client=gtx&dt=t" +
        "&sl=" + encodeURIComponent(from) + "&tl=" + encodeURIComponent(to) +
        "&q=" + encodeURIComponent(parts[i]);
      var res = await fetch(url);
      if (!res.ok) throw new Error("Google 翻訳の応答エラー (" + res.status + ")");
      var data = await res.json();
      var seg = (data[0] || []).map(function (s) { return s[0] || ""; }).join("");
      out.push(seg);
      if (!detected && data[2]) detected = normalizeDetected(data[2]);
    }
    return { text: out.join(""), detected: detected };
  }

  // ---------- エンジン: MyMemory ----------
  async function mymemoryTranslate(text, from, to) {
    var parts = chunkByBytes(text, 480); // MyMemory は 1 リクエスト 500 バイトまで
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      if (!parts[i].trim()) { out.push(parts[i]); continue; }
      var url = "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(parts[i]) +
        "&langpair=" + encodeURIComponent(from + "|" + to) +
        (settings.email ? "&de=" + encodeURIComponent(settings.email) : "");
      var res = await fetch(url);
      if (!res.ok) throw new Error("MyMemory の応答エラー (" + res.status + ")");
      var data = await res.json();
      if (data.responseStatus && Number(data.responseStatus) !== 200) {
        throw new Error("MyMemory: " + (data.responseDetails || "エラー"));
      }
      out.push(decodeEntities(data.responseData.translatedText || ""));
    }
    return out.join("");
  }

  // ---------- 分割ユーティリティ ----------
  // 改行・句点を優先して max 文字以内に分割（区切り文字は保持）
  function chunkByChars(text, max) {
    return chunkBy(text, function (s) { return s.length; }, max);
  }
  function chunkByBytes(text, max) {
    var enc = new TextEncoder();
    return chunkBy(text, function (s) { return enc.encode(s).length; }, max);
  }
  function chunkBy(text, size, max) {
    if (size(text) <= max) return [text];
    var pieces = text.split(/(?<=[\n。．.!?！？])/);
    var chunks = [];
    var cur = "";
    pieces.forEach(function (p) {
      if (size(cur + p) <= max) { cur += p; return; }
      if (cur) chunks.push(cur);
      cur = "";
      // 1 片で上限を超える場合は文字単位で切る
      while (size(p) > max) {
        var n = p.length;
        while (n > 1 && size(p.slice(0, n)) > max) n = Math.floor(n * 0.8);
        chunks.push(p.slice(0, n));
        p = p.slice(n);
      }
      cur = p;
    });
    if (cur) chunks.push(cur);
    return chunks;
  }

  function decodeEntities(s) {
    var t = document.createElement("textarea");
    t.innerHTML = s;
    return t.value;
  }

  // ---------- Markdown 構造保持 ----------
  // frontmatter とコードブロック（``` / ~~~）は原文のまま残し、それ以外だけ翻訳する
  function splitMarkdown(text) {
    var lines = text.split("\n");
    var segs = [];
    var buf = [];
    var i = 0;
    function flush() {
      if (buf.length) { segs.push({ translate: true, text: buf.join("\n") }); buf = []; }
    }
    if (lines[0] === "---") {
      var end = lines.indexOf("---", 1);
      if (end > 0) {
        segs.push({ translate: false, text: lines.slice(0, end + 1).join("\n") });
        i = end + 1;
      }
    }
    for (; i < lines.length; i++) {
      var m = lines[i].match(/^\s*(```|~~~)/);
      if (m) {
        flush();
        var fence = m[1];
        var block = [lines[i]];
        for (i = i + 1; i < lines.length; i++) {
          block.push(lines[i]);
          if (lines[i].trim().indexOf(fence) === 0) break;
        }
        segs.push({ translate: false, text: block.join("\n") });
      } else {
        buf.push(lines[i]);
      }
    }
    flush();
    return segs;
  }

  // ---------- 翻訳本体 ----------
  async function translateWith(engine, text, from, to) {
    if (engine === "builtin") return { text: await builtinTranslate(text, from, to), detected: null };
    if (engine === "google") return googleTranslate(text, from, to);
    if (engine === "mymemory") return { text: await mymemoryTranslate(text, from, to), detected: null };
    throw new Error("不明なエンジン: " + engine);
  }

  function engineOrder() {
    if (settings.engine !== "auto") return [settings.engine];
    var order = [];
    if (builtinSupported()) order.push("builtin");
    order.push("google", "mymemory");
    return order;
  }

  async function runTranslate() {
    var text = el.text.value;
    if (!text.trim()) { toast("文章を入力してください"); return; }

    el.translate.disabled = true;
    el.translate.textContent = "翻訳中…";

    try {
      // 翻訳元言語の決定
      var from = el.src.value;
      if (from === "auto") {
        from = builtinSupported() && settings.engine !== "google" && settings.engine !== "mymemory"
          ? await builtinDetect(text) : guessLang(text);
      }
      var to = resolveTarget(el.tgt.value, from);
      if (from === to) { toast("翻訳元と翻訳先が同じ言語です（" + LANG_NAME[to] + "）"); return; }

      var segs = settings.keepMd ? splitMarkdown(text) : [{ translate: true, text: text }];
      var errors = [];
      var used = null;
      var resultParts = null;

      for (var e = 0; e < engineOrder().length && !resultParts; e++) {
        var engine = engineOrder()[e];
        try {
          var parts = [];
          for (var s = 0; s < segs.length; s++) {
            if (!segs[s].translate || !segs[s].text.trim()) { parts.push(segs[s].text); continue; }
            var r = await translateWith(engine, segs[s].text, from, to);
            // Google が別言語を検出し、jaen 自動の場合は翻訳先を補正してやり直す
            if (r.detected && el.src.value === "auto" && r.detected !== from && LANG_NAME[r.detected]) {
              var to2 = resolveTarget(el.tgt.value, r.detected);
              if (to2 !== to) {
                from = r.detected; to = to2;
                r = await translateWith(engine, segs[s].text, from, to);
              } else {
                from = r.detected;
              }
            }
            parts.push(r.text);
          }
          resultParts = parts;
          used = engine;
        } catch (err) {
          errors.push(engineLabel(engine) + ": " + err.message);
        }
      }

      if (!resultParts) throw new Error(errors.join(" / "));

      last = {
        src: text, tgt: resultParts.join("\n"), from: from, to: to,
        engine: used, at: new Date().toISOString()
      };
      showResult(last);
      pushHistory(last);
    } catch (err) {
      toast("翻訳できませんでした — " + err.message, 6000);
    } finally {
      el.translate.disabled = false;
      el.translate.textContent = "翻訳する";
    }
  }

  function engineLabel(e) {
    return { builtin: "端末内", google: "Google", mymemory: "MyMemory" }[e] || e;
  }

  function showResult(r) {
    el.resultCard.hidden = false;
    el.result.textContent = r.tgt;
    el.meta.textContent = (LANG_NAME[r.from] || r.from) + " → " + (LANG_NAME[r.to] || r.to) +
      " ・ " + engineLabel(r.engine);
  }

  // ---------- 履歴 ----------
  function pushHistory(r) {
    history.unshift(r);
    if (history.length > 200) history.length = 200;
    writeJSON(LS.history, history);
    renderHistory();
  }

  function renderHistory() {
    el.history.innerHTML = "";
    if (!history.length) {
      var empty = document.createElement("li");
      empty.className = "empty";
      empty.textContent = "履歴はまだありません";
      el.history.appendChild(empty);
      return;
    }
    history.slice(0, 50).forEach(function (h, idx) {
      var li = document.createElement("li");
      var meta = document.createElement("div");
      meta.className = "h-meta";
      meta.textContent = fmtDateTime(new Date(h.at)) + " ・ " +
        (LANG_NAME[h.from] || h.from) + " → " + (LANG_NAME[h.to] || h.to);
      var src = document.createElement("div");
      src.className = "h-src";
      src.textContent = h.src;
      var tgt = document.createElement("div");
      tgt.className = "h-tgt";
      tgt.textContent = h.tgt;
      li.appendChild(meta); li.appendChild(src); li.appendChild(tgt);
      li.addEventListener("click", function () {
        last = history[idx];
        el.text.value = last.src;
        updateCount();
        showResult(last);
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
      el.history.appendChild(li);
    });
  }

  // ---------- Obsidian 連携 ----------
  function entryMarkdown(r) {
    var d = new Date(r.at);
    return "### " + fmtTime(d) + "　" + (LANG_NAME[r.from] || r.from) + " → " + (LANG_NAME[r.to] || r.to) + "\n\n" +
      quote(r.src) + "\n\n" + r.tgt + "\n";
  }
  function quote(s) {
    return s.split("\n").map(function (l) { return "> " + l; }).join("\n");
  }

  function notePath(d) {
    var p = (settings.note || "翻訳ログ/{date}").replace(/\{date\}/g, fmtDate(d)).replace(/\.md$/i, "");
    return p;
  }

  function sendToObsidian() {
    if (!last) return;
    if (!settings.vault) {
      toast("設定で Obsidian の保管庫名を入力してください");
      openSettings();
      return;
    }
    var content = "\n" + entryMarkdown(last);
    var uri = "obsidian://new?vault=" + encodeURIComponent(settings.vault) +
      "&file=" + encodeURIComponent(notePath(new Date(last.at))) +
      "&content=" + encodeURIComponent(content) +
      "&append=true";
    window.location.href = uri;
  }

  async function saveMarkdownFile() {
    if (!last) return;
    var d = new Date(last.at);
    var body = "---\ncreated: " + last.at + "\nfrom: " + last.from + "\nto: " + last.to +
      "\nengine: " + last.engine + "\ntags: [翻訳]\n---\n\n" + entryMarkdown(last);
    var name = "翻訳_" + fmtDate(d) + "_" + fmtTime(d).replace(":", "") + ".md";
    await shareOrDownload(name, body);
  }

  async function exportHistory() {
    if (!history.length) { toast("履歴がありません"); return; }
    var byDay = {};
    history.slice().reverse().forEach(function (h) {
      var day = fmtDate(new Date(h.at));
      (byDay[day] = byDay[day] || []).push(h);
    });
    var md = "# 翻訳履歴\n";
    Object.keys(byDay).sort().forEach(function (day) {
      md += "\n## " + day + "\n\n" + byDay[day].map(entryMarkdown).join("\n");
    });
    await shareOrDownload("翻訳履歴_" + fmtDate(new Date()) + ".md", md);
  }

  // iOS では共有シート（「ファイルに保存」→ Obsidian フォルダ）を優先、不可ならダウンロード
  async function shareOrDownload(name, text) {
    var file = new File([text], name, { type: "text/markdown" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try {
        await navigator.share({ files: [file], title: name });
        return;
      } catch (e) {
        if (e.name === "AbortError") return;
      }
    }
    var a = document.createElement("a");
    a.href = URL.createObjectURL(file);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function openMarkdownFile(file) {
    var reader = new FileReader();
    reader.onload = function () {
      el.text.value = String(reader.result || "");
      updateCount();
      toast("「" + file.name + "」を読み込みました");
    };
    reader.onerror = function () { toast("ファイルを読み込めませんでした"); };
    reader.readAsText(file, "utf-8");
  }

  // ---------- 音声 ----------
  function speak() {
    if (!last || !("speechSynthesis" in window)) { toast("この端末は読み上げに対応していません"); return; }
    speechSynthesis.cancel();
    var u = new SpeechSynthesisUtterance(last.tgt);
    u.lang = SPEECH_LOCALE[last.to] || last.to;
    speechSynthesis.speak(u);
  }

  var recognizing = null;
  function toggleMic() {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { toast("この端末は音声入力に対応していません"); return; }
    if (recognizing) { recognizing.stop(); return; }
    var rec = new SR();
    var lang = el.src.value === "auto" ? "ja" : el.src.value;
    rec.lang = SPEECH_LOCALE[lang] || lang;
    rec.interimResults = false;
    rec.continuous = false;
    var before = el.text.value;
    rec.onresult = function (ev) {
      var t = "";
      for (var i = 0; i < ev.results.length; i++) t += ev.results[i][0].transcript;
      el.text.value = before ? before + "\n" + t : t;
      updateCount();
    };
    rec.onerror = function (ev) { toast("音声入力エラー: " + ev.error); };
    rec.onend = function () { recognizing = null; el.mic.classList.remove("active"); };
    recognizing = rec;
    el.mic.classList.add("active");
    rec.start();
  }

  // ---------- 汎用 ----------
  function readJSON(k, def) {
    try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; }
  }
  function writeJSON(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* 容量超過時は保存しない */ }
  }
  function pad(n) { return (n < 10 ? "0" : "") + n; }
  function fmtDate(d) { return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()); }
  function fmtTime(d) { return pad(d.getHours()) + ":" + pad(d.getMinutes()); }
  function fmtDateTime(d) { return fmtDate(d) + " " + fmtTime(d); }

  var toastTimer = null;
  function toast(msg, ms) {
    el.toast.textContent = msg;
    el.toast.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.toast.classList.remove("show"); }, ms || 2600);
  }

  function updateCount() { el.count.textContent = el.text.value.length.toLocaleString(); }

  function openSettings() {
    if (typeof el.dialog.showModal === "function") el.dialog.showModal();
    else el.dialog.setAttribute("open", "");
  }

  // ---------- イベント ----------
  el.translate.addEventListener("click", runTranslate);
  el.text.addEventListener("input", updateCount);
  el.text.addEventListener("keydown", function (e) {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); runTranslate(); }
  });
  el.src.addEventListener("change", function () { settings.src = el.src.value; saveSettings(); });
  el.tgt.addEventListener("change", function () { settings.tgt = el.tgt.value; saveSettings(); });
  el.swap.addEventListener("click", function () {
    var from = el.src.value === "auto" ? (last ? last.from : guessLang(el.text.value)) : el.src.value;
    var to = last ? last.to : resolveTarget(el.tgt.value, from);
    el.src.value = to;
    el.tgt.value = from;
    settings.src = el.src.value; settings.tgt = el.tgt.value;
    saveSettings();
    if (last) { el.text.value = last.tgt; updateCount(); }
  });
  el.clear.addEventListener("click", function () { el.text.value = ""; updateCount(); el.text.focus(); });
  el.openMd.addEventListener("click", function () { el.file.click(); });
  el.file.addEventListener("change", function () {
    if (el.file.files[0]) openMarkdownFile(el.file.files[0]);
    el.file.value = "";
  });
  el.mic.addEventListener("click", toggleMic);
  el.copy.addEventListener("click", async function () {
    if (!last) return;
    try { await navigator.clipboard.writeText(last.tgt); toast("コピーしました"); }
    catch (e) { toast("コピーできませんでした"); }
  });
  el.speak.addEventListener("click", speak);
  el.obsidian.addEventListener("click", sendToObsidian);
  el.saveMd.addEventListener("click", saveMarkdownFile);
  el.export.addEventListener("click", exportHistory);
  el.historyClear.addEventListener("click", function () {
    if (!history.length) return;
    if (!confirm("履歴をすべて削除しますか？")) return;
    history = [];
    writeJSON(LS.history, history);
    renderHistory();
  });
  el.settingsBtn.addEventListener("click", openSettings);
  el.optEngine.addEventListener("change", function () { settings.engine = el.optEngine.value; saveSettings(); });
  el.optVault.addEventListener("input", function () { settings.vault = el.optVault.value.trim(); saveSettings(); });
  el.optNote.addEventListener("input", function () { settings.note = el.optNote.value.trim(); saveSettings(); });
  el.optKeepMd.addEventListener("change", function () { settings.keepMd = el.optKeepMd.checked; saveSettings(); });
  el.optEmail.addEventListener("input", function () { settings.email = el.optEmail.value.trim(); saveSettings(); });

  // ---------- 起動 ----------
  fillSelects();
  loadSettingsUI();
  renderHistory();
  updateCount();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(function () { /* 非対応環境では無視 */ });
  }
})();
