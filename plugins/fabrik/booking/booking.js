(function () {
  "use strict";
  var script = document.currentScript;
  var address = script.getAttribute("data-address"), page = script.getAttribute("data-page");
  var at = function (id) { return document.getElementById(id); };
  var zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  var DOWN = "Bookings aren't working just now. Try again in a few minutes.";
  var details = null, days = {}, month = null, day = null, start = null, widget = null, asked = null, sending = false;

  var dayOf = function (iso) {
    var d = new Date(iso);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  };
  var dateOf = function (key) { var p = key.split("-").map(Number); return new Date(p[0], p[1] - 1, p[2], 12); };
  var timeOf = function (iso) { return new Date(iso).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }); };
  var longDay = function (key) { return dateOf(key).toLocaleDateString([], { weekday: "long", day: "numeric", month: "long" }); };
  var when = function (iso) { return longDay(dayOf(iso)) + " at " + timeOf(iso); };

  function say(text, refused) {
    at("said").textContent = text || "";
    at("said").className = "said" + (refused ? " refused" : "");
    at("said").hidden = !text;
  }

  function button(text, press) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = text;
    b.addEventListener("click", press);
    return b;
  }

  function drawMonth() {
    var first = dateOf(month + "-01"), keys = Object.keys(days);
    at("month").textContent = first.toLocaleDateString([], { month: "long", year: "numeric" });
    at("earlier").disabled = !keys.some(function (k) { return k.slice(0, 7) < month; });
    at("later").disabled = !keys.some(function (k) { return k.slice(0, 7) > month; });
    var grid = at("grid");
    grid.textContent = "";
    for (var i = 0; i < 7; i++) {
      var name = document.createElement("span");
      name.textContent = new Date(2024, 0, 1 + i, 12).toLocaleDateString([], { weekday: "short" });
      name.setAttribute("aria-hidden", "true");
      grid.appendChild(name);
    }
    var last = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate();
    for (var n = 1; n <= last; n++) (function (key) {
      var b = button(String(Number(key.slice(8))), function () { day = key; start = null; draw(); at("day").focus(); });
      b.disabled = !days[key];
      b.setAttribute("aria-label", longDay(key) + (days[key] ? "" : ", no times"));
      b.setAttribute("aria-pressed", String(key === day));
      if (key.slice(8) === "01") b.style.gridColumnStart = String((first.getDay() + 6) % 7 + 1);
      grid.appendChild(b);
    })(month + "-" + String(n).padStart(2, "0"));
  }

  function draw() {
    drawMonth();
    at("day").textContent = day ? longDay(day) : "Choose a day";
    var times = at("times");
    times.textContent = "";
    (days[day] || []).forEach(function (iso) {
      var b = button(timeOf(iso), function () { start = iso; say(""); draw(); at("chosen").focus(); });
      b.setAttribute("aria-pressed", String(iso === start));
      times.appendChild(b);
    });
    at("form").hidden = !start;
    if (start) { at("chosen").textContent = when(start); check(); }
  }

  function check() {
    if (widget !== null) return;
    if (window.turnstile) {
      widget = window.turnstile.render(at("check"), { sitekey: details.sitekey, size: "flexible", appearance: "interaction-only" });
      return;
    }
    if (window.fabrikBooking) return;
    window.fabrikBooking = check;
    var api = document.createElement("script");
    api.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=fabrikBooking";
    api.onerror = function () { delete window.fabrikBooking; api.remove(); say("The check that you're a person couldn't load. Choose the time again.", true); };
    document.head.appendChild(api);
  }

  function load() {
    return fetch(address + "?page=" + encodeURIComponent(page)).then(function (res) {
      return res.json().then(function (body) { if (!res.ok) throw { problem: body.problem }; return body; });
    }).then(function (body) {
      details = body;
      days = {};
      body.slots.forEach(function (iso) { var k = dayOf(iso); (days[k] = days[k] || []).push(iso); });
      var keys = Object.keys(days);
      at("title").textContent = body.title;
      at("intro").textContent = body.intro || "";
      at("intro").hidden = !body.intro;
      at("facts").textContent = body.minutes + " minutes" + (body.location ? ", " + body.location : "");
      at("zone").textContent = "Times are in your time zone, " + zone.replace(/_/g, " ") + ".";
      at("pick").hidden = !keys.length;
      if (!keys.length) { at("form").hidden = true; say("There are no open times just now."); return; }
      if (!days[day]) day = keys[0];
      month = day.slice(0, 7);
      draw();
    });
  }

  function fail(err) {
    at("pick").hidden = true;
    at("form").hidden = true;
    say(err && err.problem || DOWN, true);
  }

  function calendarFile(b) {
    var stamp = function (iso) { return new Date(iso).toISOString().replace(/[-:]|\.\d{3}/g, ""); };
    var text = function (v) { return String(v).replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); };
    var fold = function (line) {
      var out = "", size = 0;
      Array.from(line).forEach(function (c) {
        var n = new TextEncoder().encode(c).length;
        if (size + n > 74) { out += "\r\n "; size = 1; }
        out += c; size += n;
      });
      return out;
    };
    return new Blob([["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fabrik//booking//EN", "BEGIN:VEVENT", "UID:" + (b.uid || asked.key + "@fabrik"), "DTSTAMP:" + stamp(new Date().toISOString()),
      "DTSTART:" + stamp(b.start), "DTEND:" + stamp(b.end), "SUMMARY:" + text(b.title)].concat(b.location ? ["LOCATION:" + text(b.location)] : [])
      .concat(["END:VEVENT", "END:VCALENDAR", ""]).map(fold).join("\r\n")], { type: "text/calendar" });
  }

  function booked(b) {
    at("pick").hidden = true;
    at("form").hidden = true;
    at("intro").hidden = true;
    say("");
    at("done-when").textContent = when(b.start) + ", " + zone.replace(/_/g, " ") + " time." + (b.emailed ? " A confirmation is on its way to " + asked.email.trim() + "." : "");
    at("file").href = URL.createObjectURL(calendarFile(b));
    at("done").hidden = false;
    at("done-title").focus();
  }

  function send(e) {
    e.preventDefault();
    if (sending) return;
    var token = widget !== null && window.turnstile ? window.turnstile.getResponse(widget) : "";
    if (!token) { say("Wait a moment for the check that you're a person, then press Book again.", true); return; }
    var f = at("form"), body = { page: page, start: start, name: f.elements.name.value, email: f.elements.email.value, note: f.elements.note.value, company: f.elements.company.value, zone: zone, turnstile_token: token };
    if (!asked || asked.start !== start || asked.email !== body.email) asked = { start: start, email: body.email, key: crypto.randomUUID() };
    body.key = asked.key;
    sending = true;
    at("book").disabled = true;
    say("Booking your time.");
    fetch(address, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (res) {
      return res.json().then(function (got) {
        if (res.ok && got.booked) return booked(got);
        if (res.status !== 503) { asked = null; window.turnstile.reset(widget); }
        if (res.status !== 409) return say(got.problem || DOWN, true);
        start = null;
        return load().then(function () { say(got.problem, true); });
      });
    }).catch(function (err) { say(err && err.problem || "fabrik couldn't tell whether that was booked. Press Book again: it books once.", true); })
      .then(function () { sending = false; at("book").disabled = false; });
  }

  var move = function (by) { return function () { var d = dateOf(month + "-01"); d.setMonth(d.getMonth() + by); month = dayOf(d).slice(0, 7); drawMonth(); }; };
  at("earlier").addEventListener("click", move(-1));
  at("later").addEventListener("click", move(1));
  at("form").addEventListener("submit", send);
  load().then(function () { if (Object.keys(days).length) say(""); }).catch(fail);
})();
