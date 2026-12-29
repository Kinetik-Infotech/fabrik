(function () {
  "use strict";
  var script = document.currentScript;
  var address = script && script.getAttribute("data-address");
  var sitekey = script && script.getAttribute("data-sitekey");
  var agent = script && script.getAttribute("data-agent");
  var business = script && (script.getAttribute("data-business") || "").trim();
  var greeting = script && (script.getAttribute("data-greeting") || "").trim();
  var questions = [];
  try { questions = JSON.parse(script.getAttribute("data-questions") || "[]"); } catch (e) { }
  questions = Array.isArray(questions) ? questions.filter(function (q) { return typeof q === "string" && q.trim(); }) : [];
  var TURNS = 10, MAX_HISTORY = 8000, MAX_QUESTION = 2000, MAX_ANSWER = 4000;
  var turns = [];
  var conversation = null;
  var shown = [];
  var next = null;
  var widget = null;
  var pass = null;
  var PASS = /^[0-9]{13}\.[0-9a-f]{64}$/;
  var KEY = "fabrik-chat:" + (agent || "chat");
  var SHOWN = 100;
  var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  function stored() {
    try { var v = JSON.parse(window.sessionStorage.getItem(KEY) || "null"); return v && typeof v === "object" ? v : null; } catch (e) { return null; }
  }
  function store() {
    try { window.sessionStorage.setItem(KEY, JSON.stringify({ conversation: conversation, turns: turns, shown: shown, pass: pass, next: next })); }
    catch (e) { try { window.sessionStorage.removeItem(KEY); } catch (f) { } }
  }

  function newId() {
    var c = window.crypto;
    if (c && c.randomUUID) return c.randomUUID();
    if (!c || !c.getRandomValues) return null;
    var b = c.getRandomValues(new Uint8Array(16)), h = "";
    b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    for (var i = 0; i < 16; i++) h += (i === 4 || i === 6 || i === 8 || i === 10 ? "-" : "") + (b[i] + 256).toString(16).slice(1);
    return h;
  }

  var box = document.getElementById("fabrik-chat");
  if (!box) { box = document.createElement("div"); box.id = "fabrik-chat"; script.parentNode.insertBefore(box, script.nextSibling); }
  box.className = (box.className + " fabrik-chat").trim();

  var PICTURE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+\/]+={0,2}$/;
  var pictureOf = function (name) { var v = script && script.getAttribute(name); return v && PICTURE.test(v) ? v : null; };
  var logo = pictureOf("data-mark"), darkLogo = logo && pictureOf("data-mark-dark");
  var MARK = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0OCA0OCI+PHJlY3Qgd2lkdGg9IjQ4IiBoZWlnaHQ9IjQ4IiByeD0iMTEiIGZpbGw9IiMxNDE0MTQiLz48cGF0aCBkPSJNMjYuODcgMzUuNDhRMjYuODcgMzYuMDkgMjcuMDcgMzYuNDJRMjcuMjcgMzYuNzUgMjcuNzYgMzYuODFMMjkuODggMzcuMDlRMzAuMzcgMzcuMTQgMzAuNTggMzcuNDFRMzAuNzkgMzcuNjcgMzAuNzkgMzguMDVRMzAuNzkgMzkgMjkuNjQgMzlIMTcuNTlRMTcuMDggMzkgMTYuNzcgMzguNzZRMTYuNDYgMzguNTIgMTYuNDYgMzguMVExNi40NiAzNy43MSAxNi42NyAzNy40NlExNi44OSAzNy4yMiAxNy4zNiAzNy4wOEwxOC4xNSAzNi44N1ExOC43MSAzNi43IDE4LjkzIDM2LjRRMTkuMTQgMzYuMDkgMTkuMTQgMzUuNTVWMjMuNjdRMTkuMTQgMjMuMzMgMTguOTcgMjMuMDhRMTguNzkgMjIuODMgMTguMjkgMjIuNjNMMTcuMiAyMi4yM1ExNi41OCAyMS45NSAxNi4zNSAyMS42OVExNi4xMSAyMS40NCAxNi4xMSAyMS4xUTE2LjExIDIwLjczIDE2LjM5IDIwLjQ4UTE2LjY3IDIwLjI0IDE3LjI1IDIwLjI0SDIwLjU0TDE5LjE3IDIwLjgyVjIwLjNRMTkuMTcgMTkuODMgMTguODMgMTkuMzVRMTguNDggMTguODggMTguMDMgMTguM1ExNy41NyAxNy43MiAxNy4yMiAxNi45NFExNi44OCAxNi4xNSAxNi44OCAxNS4wNlExNi44OCAxMi4zIDE4LjkzIDEwLjY1UTIwLjk3IDkgMjQuNjcgOVEyNy4wNCA5IDI4LjY0IDkuNzRRMzAuMjUgMTAuNDcgMzEuMDcgMTEuNjlRMzEuODkgMTIuOSAzMS44OSAxNC4zM1EzMS44OSAxNS45MiAzMS4wMSAxNi43NFEzMC4xMyAxNy41NiAyOC43NSAxNy41NlEyNy4yMSAxNy41NiAyNi4yOCAxNi42M1EyNS4zNCAxNS43MSAyNS4zNCAxNC4xNVYxMi4zNVEyNS4zNCAxMS41IDI0Ljg5IDExLjFRMjQuNDMgMTAuNjkgMjMuNjcgMTAuNjlRMjIuNzMgMTAuNjkgMjIuMjUgMTEuMjhRMjEuNzYgMTEuODYgMjEuNzYgMTIuOTVRMjEuNzYgMTQuMDIgMjIuMjIgMTQuODhRMjIuNjggMTUuNzQgMjMuMzcgMTYuNDVRMjQuMDYgMTcuMTcgMjQuNzQgMTcuOFEyNS40MyAxOC40NCAyNS44OSAxOS4wN1EyNi4zNSAxOS42OSAyNi4zNSAyMC4zOFYyMS4yN0wyNS42MSAyMC4yNEgzMC4xMVEzMC42MiAyMC4yNCAzMC45MiAyMC40NVEzMS4yMSAyMC42NiAzMS4yMSAyMS4wNlEzMS4yMSAyMS42NyAzMC42MSAyMi4wOFEzMC4wMSAyMi40OSAyOC42NyAyMi40OUgyNi44N1oiIGZpbGw9IiNGRkZGRkYiLz48L3N2Zz4K";
  var style = document.createElement("style");
  style.textContent = ".fabrik-chat { font: inherit; color: inherit; display: grid; gap: 8px; }" +
    ".fabrik-chat ol { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }" +
    ".fabrik-chat li { padding: 6px 10px; border-radius: 8px; white-space: pre-wrap; overflow-wrap: anywhere; }" +
    ".fabrik-chat li.q { justify-self: end; background: color-mix(in srgb, currentColor 10%, transparent); }" +
    ".fabrik-chat li.a { justify-self: start; position: relative; padding-left: 36px; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); }" +
    ".fabrik-chat li.a::before { content: \"\"; position: absolute; left: 8px; top: 7px; width: 20px; height: 20px; background: url(\"" + (logo || MARK) + "\") center / contain no-repeat; }" +
    (darkLogo ? "@media (prefers-color-scheme: dark) { .fabrik-chat li.a::before { background-image: url(\"" + darkLogo + "\"); } }" : "") +
    ".fabrik-chat li.problem { color: #b42318; }" +
    ".fabrik-chat li a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }" +
    ".fabrik-chat li time { display: block; margin-top: 2px; font-size: 0.75em; opacity: 0.65; }" +
    ".fabrik-chat li.q time { text-align: right; }" +
    ".fabrik-chat li.thinking { display: flex; align-items: center; gap: 5px; min-height: 1.4em; padding: 8px 4px; background: none; border: 0; }" +
    ".fabrik-chat li.thinking span { width: 7px; height: 7px; border-radius: 50%; background: currentColor; opacity: 0.6; animation: fabrik-chat-bounce 1.2s ease-in-out infinite; }" +
    ".fabrik-chat li.thinking span:nth-child(2) { animation-delay: 0.15s; }" +
    ".fabrik-chat li.thinking span:nth-child(3) { animation-delay: 0.3s; }" +
    "@keyframes fabrik-chat-bounce { 0%, 60%, 100% { transform: translateY(0); opacity: 0.6; } 30% { transform: translateY(-5px); opacity: 1; } }" +
    "@media (prefers-reduced-motion: reduce) { .fabrik-chat li.thinking span { animation-name: fabrik-chat-fade; } }" +
    "@keyframes fabrik-chat-fade { 0%, 60%, 100% { opacity: 0.35; } 30% { opacity: 1; } }" +
    ".fabrik-chat form { display: flex; gap: 6px; flex-wrap: wrap; }" +
    ".fabrik-chat input[type=text] { flex: 1 1 12em; min-width: 0; padding: 6px 8px; font: inherit; }" +
    ".fabrik-chat button { padding: 6px 12px; font: inherit; }" +
    ".fabrik-chat button svg { display: none; }" +
    ".fabrik-chat .quick { display: flex; flex-wrap: wrap; gap: 6px; }" +
    ".fabrik-chat .quick[hidden] { display: none; }" +
    ".fabrik-chat .quick button { text-align: left; }" +
    ".fabrik-chat p.kept { margin: 0; font-size: 0.85em; opacity: 0.75; }";
  document.head.appendChild(style);

  var list = document.createElement("ol");
  list.setAttribute("aria-live", "polite");
  var form = document.createElement("form");
  var input = document.createElement("input");
  input.type = "text"; input.maxLength = 2000; input.required = true; input.autocomplete = "off";
  input.setAttribute("aria-label", "Your question");
  input.placeholder = "Ask a question";
  var send = document.createElement("button");
  send.type = "submit"; send.setAttribute("aria-label", "Send");
  send.innerHTML = '<span class="label">Send</span><svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true" focusable="false">' +
    '<path fill="currentColor" d="M3.4 20.4 21 12 3.4 3.6 3.4 10.1 15 12 3.4 13.9z"/></svg>';
  var check = document.createElement("div");
  var kept = document.createElement("p");
  kept.className = "kept";
  kept.textContent = business ? business + " keeps this conversation to improve its answers." : "This conversation is kept to improve its answers.";
  form.appendChild(input); form.appendChild(send);
  var quick = document.createElement("div"), picked = false;
  quick.className = "quick"; quick.setAttribute("role", "group"); quick.setAttribute("aria-label", "Suggested questions");
  function askPicked(tries) {
    var checked = pass || (widget !== null && window.turnstile && window.turnstile.getResponse(widget));
    if (!checked && !waiting && failures < FAILURES && tries > 0) { setTimeout(function () { askPicked(tries - 1); }, 250); return; }
    picked = false;
    send.click();
  }
  function quickButton(text) {
    var b = document.createElement("button");
    b.type = "button"; b.textContent = text;
    b.addEventListener("click", function () {
      if (picked || send.disabled) return;
      picked = true; input.value = text;
      askPicked(40);
    });
    quick.appendChild(b);
  }
  function offerQuick() {
    var offered = !turns.length ? questions : next ? [next] : [];
    quick.textContent = "";
    offered.forEach(quickButton);
    quick.hidden = !offered.length || form.hidden;
  }
  box.appendChild(list); box.appendChild(quick); box.appendChild(check); box.appendChild(form); box.appendChild(kept);

  var LINK = /(https?:\/\/[^\s<>"']+|[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;
  function linked(li, text) {
    var at = 0, m;
    LINK.lastIndex = 0;
    while ((m = LINK.exec(text))) {
      var found = m[0].replace(/[.,;:!?)\]]+$/, "");
      if (m.index > at) li.appendChild(document.createTextNode(text.slice(at, m.index)));
      var a = document.createElement("a");
      a.textContent = found;
      if (found.indexOf("@") > 0 && !/^https?:/.test(found)) a.href = "mailto:" + found;
      else { a.href = found; a.target = "_blank"; a.rel = "noopener noreferrer"; }
      li.appendChild(a);
      at = m.index + found.length;
      LINK.lastIndex = at;
    }
    if (at < text.length) li.appendChild(document.createTextNode(text.slice(at)));
  }

  function line(text, kind, at) {
    var li = document.createElement("li");
    li.className = kind;
    linked(li, text);
    var now = at ? new Date(at) : new Date(), time = document.createElement("time");
    if (isNaN(now.getTime())) now = new Date();
    time.dateTime = now.toISOString();
    time.textContent = now.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    li.appendChild(time);
    list.appendChild(li);
    li.scrollIntoView({ block: "nearest" });
  }

  function thinking() {
    var li = document.createElement("li");
    li.className = "thinking";
    li.setAttribute("role", "status");
    li.setAttribute("aria-label", "Thinking");
    for (var i = 0; i < 3; i++) li.appendChild(document.createElement("span"));
    list.appendChild(li);
    li.scrollIntoView({ block: "nearest" });
    return li;
  }

  if (!address) { line("This chat box needs data-address on its script tag.", "problem"); form.hidden = true; quick.hidden = true; return; }

  function pairs(list) {
    if (!Array.isArray(list) || list.length % 2) return false;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || t.role !== (i % 2 ? "assistant" : "user") || typeof t.content !== "string" || !t.content.trim()) return false;
    }
    return true;
  }
  var earlier = stored();
  if (earlier && (earlier.conversation === null || (typeof earlier.conversation === "string" && UUID.test(earlier.conversation)))
    && pairs(earlier.turns) && Array.isArray(earlier.shown)) {
    conversation = earlier.conversation;
    turns = earlier.turns;
    pass = typeof earlier.pass === "string" && PASS.test(earlier.pass) ? earlier.pass : null;
    next = typeof earlier.next === "string" && earlier.next.trim() ? earlier.next : null;
    shown = earlier.shown.filter(function (m) { return m && typeof m.text === "string" && (m.kind === "q" || m.kind === "a"); }).slice(-SHOWN);
    shown.forEach(function (m) { line(m.text, m.kind, m.at); });
  } else {
    conversation = newId();
    if (greeting) {
      var greeted = new Date().toISOString();
      line(greeting, "a", greeted);
      shown.push({ text: greeting, kind: "a", at: greeted });
    }
  }

  var waiting = false, failures = 0, FAILURES = 3;
  offerQuick();
  function again(delay) {
    setTimeout(function () { if (widget !== null && window.turnstile) window.turnstile.reset(widget); }, delay);
  }
  window.fabrikChatTurnstile = function () {
    widget = window.turnstile.render(check, { sitekey: sitekey, size: "flexible", appearance: "interaction-only", retry: "never",
      "before-interactive-callback": function () { waiting = true; check.hidden = false; },
      "after-interactive-callback": function () { waiting = false; },
      callback: function () { waiting = false; failures = 0; settle(); setTimeout(function () { check.hidden = true; }, 1500); },
      "error-callback": function () { waiting = false; failures++; if (failures < FAILURES) again(2000 * failures); return true; },
      "refresh-expired": "manual",
      "expired-callback": function () { if (!pass) again(0); },
      "timeout-callback": function () { waiting = false; again(0); } });
  };
  var notice = null;
  function settle() { if (notice) { notice.remove(); notice = null; } }
  function noted(text) {
    settle();
    line(text, "problem");
    notice = list.lastChild;
  }
  function loadTurnstile() {
    var api = document.createElement("script");
    api.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=fabrikChatTurnstile";
    api.async = true; api.defer = true;
    document.head.appendChild(api);
  }
  if (sitekey) loadTurnstile();
  else fetch(address, { method: "GET" }).then(function (res) {
    return res.json().catch(function () { return {}; });
  }).then(function (body) {
    if (body.setup === "sitekey") {
      line("This chat isn't set up yet: fabrik has no Turnstile site key. Save it on the public agent card.", "a problem");
      form.hidden = true;
      offerQuick();
      return;
    }
    if (typeof body.sitekey !== "string" || !body.sitekey) throw new Error("no site key");
    sitekey = body.sitekey;
    loadTurnstile();
  }).catch(function () {
    line("The assistant can't answer right now. Try again later.", "a problem");
    form.hidden = true;
    offerQuick();
  });

  function fitting() {
    var kept = [], total = 0;
    for (var i = turns.length - 2; i >= 0 && kept.length < TURNS * 2; i -= 2) {
      var q = turns[i].content, a = turns[i + 1].content;
      if (q.length > MAX_QUESTION || a.length > MAX_ANSWER || total + q.length + a.length > MAX_HISTORY) break;
      total += q.length + a.length;
      kept.unshift(turns[i], turns[i + 1]);
    }
    return kept;
  }

  function posted(question, history, token) {
    var body = { question: question, history: history, stream: true };
    if (pass) body.pass = pass; else body.turnstile_token = token;
    if (agent) body.agent = agent;
    if (conversation) body.conversation = conversation;
    return body;
  }

  function events(res, each) {
    var decoder = new TextDecoder(), rest = "";
    function take(text, last) {
      rest += text;
      var parts = rest.split("\n\n");
      rest = last ? "" : parts.pop();
      parts.forEach(function (part) {
        part.split("\n").forEach(function (l) {
          if (l.indexOf("data: ") !== 0) return;
          try { each(JSON.parse(l.slice(6))); } catch (e) { }
        });
      });
    }
    if (!res.body || !res.body.getReader) return res.text().then(function (t) { take(t, true); });
    var reader = res.body.getReader();
    function next() {
      return reader.read().then(function (r) {
        if (r.done) { take(decoder.decode(), true); return; }
        take(decoder.decode(r.value, { stream: true }), false);
        return next();
      });
    }
    return next();
  }

  form.addEventListener("submit", function (e) {
    e.preventDefault();
    var question = input.value.trim();
    if (!question) return;
    var token = pass ? "" : widget !== null && window.turnstile ? window.turnstile.getResponse(widget) : "";
    if (!pass && !token) {
      if (widget !== null && failures >= FAILURES) {
        noted("The security check couldn't run in this browser. Reload the page and try again.");
        failures = 0; again(0);
      } else if (waiting) {
        check.hidden = false;
        noted("Tick the box above the question box to show you're a person, then send again.");
        check.scrollIntoView({ block: "nearest" });
      } else noted("Wait a moment for the security check, then send again.");
      return;
    }
    settle();
    var asked = new Date().toISOString();
    line(question, "q", asked);
    var mine = list.lastChild;
    input.value = "";
    quick.hidden = true;
    send.disabled = true;
    var dots = thinking();
    var history = fitting();
    var writing = null;
    function answered(answer, kept, suggested) {
      dots.remove();
      if (writing) writing.remove();
      if (conversation && typeof kept === "string" && PASS.test(kept)) pass = kept;
      var at = new Date().toISOString();
      line(answer, "a", at);
      turns.push({ role: "user", content: question }, { role: "assistant", content: answer });
      turns = turns.slice(-TURNS * 2);
      shown.push({ text: question, kind: "q", at: asked }, { text: answer, kind: "a", at: at });
      shown = shown.slice(-SHOWN);
      next = typeof suggested === "string" && suggested.trim() ? suggested : null;
      store();
    }
    function problem(text) {
      dots.remove();
      if (writing) writing.remove();
      line(text || "The assistant can't answer right now. Try again later.", "a problem");
    }
    fetch(address, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(posted(question, history, token)),
    }).then(function (res) {
      if (res.ok && /event-stream/.test(res.headers.get("Content-Type") || "")) {
        var ended = false;
        return events(res, function (ev) {
          if (ev.type === "text" && typeof ev.text === "string" && !ended) {
            if (!writing) {
              dots.remove();
              writing = document.createElement("li");
              writing.className = "a writing";
              writing.appendChild(document.createTextNode(""));
              list.appendChild(writing);
            }
            writing.firstChild.nodeValue += ev.text;
            writing.scrollIntoView({ block: "nearest" });
          } else if (ev.type === "done" && typeof ev.answer === "string" && !ended) { ended = true; answered(ev.answer, ev.pass, ev.next); }
          else if (ev.type === "problem" && !ended) { ended = true; problem(ev.problem); }
        }).then(function () { if (!ended) problem(); });
      }
      return res.json().catch(function () { return {}; }).then(function (body) {
        if (res.ok && typeof body.answer === "string") return answered(body.answer, body.pass, body.next);
        if (res.status === 403 && body.check) {
          dots.remove();
          mine.remove();
          if (!input.value) input.value = question;
          pass = null; store(); again(0);
          noted("Wait a moment for the security check, then send again.");
          return;
        }
        problem(body.problem);
      });
    }).catch(function () {
      problem("The assistant can't be reached. Check your connection and try again.");
    }).then(function () {
      send.disabled = false;
      offerQuick();
      if (!pass) again(0);
    });
  });
})();
