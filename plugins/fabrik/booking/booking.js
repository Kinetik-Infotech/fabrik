(function () {
  "use strict";
  var script = document.currentScript;
  var address = script.getAttribute("data-address"), page = script.getAttribute("data-page");
  var at = function (id) { return document.getElementById(id); };
  var zone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  var DOWN = "Bookings aren't working just now. Try again in a few minutes.";
  var details = null, days = {}, month = null, day = null, chosen = [], widget = null, asked = null, sending = false, latest = null, MOST = 10;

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
    if (text && refused) at("said").scrollIntoView({ block: "nearest" });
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
      var b = button(String(Number(key.slice(8))), function () { day = key; draw(); at("day").focus(); });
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
      var has = chosen.indexOf(iso) >= 0;
      var b = button(timeOf(iso), function () { if (has) remove(iso); else add(iso); focusTime(iso); });
      b.setAttribute("aria-pressed", String(has));
      b.setAttribute("data-time", iso);
      b.disabled = !has && (chosen.length >= MOST || chosen.some(function (c) { return tooClose(c, iso); }));
      times.appendChild(b);
    });
    drawChosen();
    drawRepeat();
  }

  function tooClose(a, b) { return Math.abs(new Date(a) - new Date(b)) < (details.minutes + (details.gap || 0)) * 60000; }

  function add(iso) {
    chosen = chosen.concat(iso).sort();
    latest = iso;
    at("repeats").checked = false;
    repeated("");
    draw();
    say(chosen.length < MOST ? "" : "You can book " + MOST + " times in one go.");
  }

  function remove(iso) {
    chosen = chosen.filter(function (c) { return c !== iso; });
    say("");
    repeated("");
    draw();
  }

  function repeated(text) {
    at("repeated").textContent = text;
    at("repeated").hidden = !text;
  }

  function drawRepeat() {
    if (chosen.indexOf(latest) < 0) { latest = chosen[chosen.length - 1] || null; at("repeats").checked = false; }
    at("repeat").hidden = !latest;
    at("repeat-how").hidden = !at("repeats").checked;
    if (latest) at("repeat-what").textContent = "Repeat " + dateOf(dayOf(latest)).toLocaleDateString([], { weekday: "long" }) + " at " + timeOf(latest);
  }

  function repeat() {
    var onPage = function (iso) { return new Date(iso).toLocaleString("sv-SE", { timeZone: details.tzid }).slice(0, 16); };
    var shownDay = function (on) { var t = Date.parse(on.replace(" ", "T") + ":00Z"); return longDay(dayOf(2 * t - Date.parse(onPage(t).replace(" ", "T") + ":00Z"))); };
    var later = function (day, n) { var p = day.split("-").map(Number); return new Date(Date.UTC(p[0], p[1] - 1, p[2] + n)).toISOString().slice(0, 10); };
    var open = {}, slots = [], shut = [], close = [], added = 0, said = [];
    Object.keys(days).forEach(function (k) { slots = slots.concat(days[k]); });
    slots.forEach(function (iso) { open[onPage(iso)] = iso; });
    var first = onPage(latest), last = details.until || slots.sort()[slots.length - 1], until = onPage(last), weeks = Number(at("every").value), times = Number(at("count").value);
    for (var i = 1; i < times; i++) {
      var on = later(first.slice(0, 10), 7 * weeks * i) + first.slice(10), iso = open[on];
      if (on > until) { said.push("You can book up to " + when(last) + "."); break; }
      if (!iso) { shut.push(shownDay(on)); continue; }
      if (chosen.indexOf(iso) >= 0) continue;
      if (chosen.length >= MOST) { said.push("You can book " + MOST + " times in one go."); break; }
      if (chosen.some(function (c) { return tooClose(c, iso); })) { close.push(longDay(dayOf(iso))); continue; }
      chosen = chosen.concat(iso).sort();
      added++;
    }
    if (close.length) said.unshift("Too close to another of your times: " + close.join(", ") + ".");
    if (shut.length) said.unshift("Not open: " + shut.join(", ") + ".");
    said.unshift("Added " + added + (added === 1 ? " time." : " times."));
    at("repeats").checked = false;
    say("");
    draw();
    repeated(said.join(" "));
    at("repeats").focus();
  }

  function focusTime(iso) {
    Array.from(at("times").children).forEach(function (b) { if (b.getAttribute("data-time") === iso) b.focus(); });
  }

  function drawChosen() {
    var list = at("chosen");
    list.textContent = "";
    chosen.forEach(function (iso) {
      var item = document.createElement("li"), text = document.createElement("span");
      var b = button("Remove", function () { remove(iso); at(chosen.length ? "yours" : "day").focus(); });
      b.setAttribute("aria-label", "Remove " + when(iso));
      text.textContent = when(iso);
      item.appendChild(text);
      item.appendChild(b);
      list.appendChild(item);
    });
    at("book").textContent = chosen.length > 1 ? "Book " + chosen.length + " times" : "Book";
    at("form").hidden = !chosen.length;
    if (chosen.length) check();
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
    api.onerror = function () { delete window.fabrikBooking; api.remove(); say("The check that you're a person couldn't load. Remove a time and choose it again.", true); };
    document.head.appendChild(api);
  }

  function load(gone) {
    return fetch(address + "?page=" + encodeURIComponent(page)).then(function (res) {
      return res.json().then(function (body) { if (!res.ok) throw { problem: body.problem }; return body; });
    }).then(function (body) {
      details = body;
      days = {};
      body.slots.forEach(function (iso) { if (gone && gone.indexOf(iso) >= 0) return; var k = dayOf(iso); (days[k] = days[k] || []).push(iso); });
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

  function drop(gone) {
    Object.keys(days).forEach(function (k) {
      days[k] = days[k].filter(function (iso) { return gone.indexOf(iso) < 0; });
      if (!days[k].length) delete days[k];
    });
  }

  function fail(err) {
    at("pick").hidden = true;
    at("form").hidden = true;
    say(err && err.problem || DOWN, true);
  }

  function timesOf(b) { return b.times || [{ start: b.start, end: b.end, uid: b.uid }]; }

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
    var lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//fabrik//booking//EN"];
    timesOf(b).forEach(function (t) {
      lines.push("BEGIN:VEVENT", "UID:" + (t.uid || asked.key + "@fabrik"), "DTSTAMP:" + stamp(new Date().toISOString()), "DTSTART:" + stamp(t.start), "DTEND:" + stamp(t.end), "SUMMARY:" + text(b.title));
      if (b.location) lines.push("LOCATION:" + text(b.location));
      lines.push("END:VEVENT");
    });
    return new Blob([lines.concat("END:VCALENDAR", "").map(fold).join("\r\n")], { type: "text/calendar" });
  }

  function booked(b) {
    at("pick").hidden = true;
    at("form").hidden = true;
    at("intro").hidden = true;
    say("");
    var times = timesOf(b), several = times.length > 1, place = zone.replace(/_/g, " ");
    at("done-title").textContent = several ? "Your times are booked" : "Your time is booked";
    at("done-times").hidden = !several;
    times.forEach(function (t) {
      var item = document.createElement("li");
      item.textContent = when(t.start);
      at("done-times").appendChild(item);
    });
    at("done-when").textContent = (several ? "These are in " + place + " time." : when(b.start) + ", " + place + " time.") + (b.emailed ? " A confirmation is on its way to " + asked.email.trim() + "." : "");
    at("file").href = URL.createObjectURL(calendarFile(b));
    at("done").hidden = false;
    at("done-title").focus();
  }

  function send(e) {
    e.preventDefault();
    if (sending) return;
    var token = widget !== null && window.turnstile ? window.turnstile.getResponse(widget) : "";
    if (!token) { say("Wait a moment for the check that you're a person, then press Book again.", true); return; }
    var f = at("form"), body = { page: page, starts: chosen, name: f.elements.name.value, email: f.elements.email.value, note: f.elements.note.value, company: f.elements.company.value, zone: zone, turnstile_token: token };
    if (!asked || asked.starts !== chosen.join() || asked.email !== body.email) asked = { starts: chosen.join(), email: body.email, key: crypto.randomUUID() };
    body.key = asked.key;
    sending = true;
    at("book").disabled = true;
    say(chosen.length > 1 ? "Booking your times." : "Booking your time.");
    fetch(address, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (res) {
      return res.json().then(function (got) {
        if (res.ok && got.booked) return booked(got);
        if (res.status !== 503) { asked = null; window.turnstile.reset(widget); }
        if (res.status !== 409) return say(got.problem || DOWN, true);
        var gone = got.taken || chosen;
        repeated("");
        chosen = chosen.filter(function (iso) { return gone.indexOf(iso) < 0; });
        var told = function () {
          say(gone.map(when).join(", ") + (gone.length > 1 ? " have" : " has") + " just been taken, so nothing is booked. " +
            (chosen.length ? "Your other times and your details are still here. Choose another time, or press Book again." : "Choose another time."), true);
          at(chosen.length ? "yours" : "day").focus({ preventScroll: true });
        };
        return load(gone).then(told, function () { drop(gone); draw(); told(); });
      });
    }).catch(function (err) { say(err && err.problem || "fabrik couldn't tell whether that was booked. Press Book again: it books once.", true); })
      .then(function () {
        sending = false;
        at("book").disabled = false;
        if (document.activeElement === document.body && !at("form").hidden) at("book").focus({ preventScroll: true });
      });
  }

  var move = function (by) { return function () { var d = dateOf(month + "-01"); d.setMonth(d.getMonth() + by); month = dayOf(d).slice(0, 7); drawMonth(); }; };
  at("earlier").addEventListener("click", move(-1));
  at("later").addEventListener("click", move(1));
  at("repeats").addEventListener("change", function () { repeated(""); drawRepeat(); });
  at("repeat-add").addEventListener("click", repeat);
  at("form").addEventListener("submit", send);
  load().then(function () { if (Object.keys(days).length) say(""); }).catch(fail);
})();
