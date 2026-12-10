/* Shared "Nearest vans" modal — office job views only (engineers never load it).
 * window.MLNearest.open(postcode, label?) opens a modal that lists ALL vans
 * sorted by live-traffic drive time from each van's current position to the job.
 * If the postcode is missing/invalid the modal shows an editable box.
 * Calls only our own worker (/fleet-live/nearest); no Kinesis/Google in the page. */
(function () {
  if (window.MLNearest) return;
  var API = window.MOSTLANE_API;
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]; }); }
  function authFetch(p, o) { o = o || {}; o.headers = Object.assign({ "Authorization": "Bearer " + localStorage.getItem("mostlaneToken") }, o.headers || {}); return fetch((p.indexOf("http") === 0 ? p : API + p), o); }
  function driveTime(m) { if (m == null) return "—"; if (m < 60) return m + " min"; return Math.floor(m / 60) + " h " + (m % 60) + " min"; }
  function agoText(iso) { if (!iso) return "—"; var mins = Math.floor((Date.now() - new Date(iso).getTime()) / 60000); if (mins < 1) return "just now"; if (mins < 60) return mins + " min ago"; return Math.floor(mins / 60) + "h " + (mins % 60) + "m ago"; }

  var ov, body, title, pcWrap, pcInput, curPc = "", curLabel = "";

  function inject() {
    if (ov) return;
    var css = '.mlnv-ov{display:none;position:fixed;inset:0;z-index:100000;background:rgba(8,20,40,.55);padding:16px;overflow:auto;}'
      + '.mlnv-sheet{max-width:640px;margin:28px auto;background:#fff;border-radius:16px;padding:16px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif;color:#1f2937;}'
      + '.mlnv-head{display:flex;align-items:center;gap:10px;margin-bottom:6px;}'
      + '.mlnv-head h2{margin:0;font-size:17px;flex:1;color:#003468;}'
      + '.mlnv-btn{background:#003468;color:#fff;border:none;border-radius:9px;padding:8px 12px;font-size:14px;font-weight:600;cursor:pointer;font-family:inherit;}'
      + '.mlnv-btn.ghost{background:#fff;color:#003468;border:1px solid #003468;}'
      + '.mlnv-tbl{width:100%;border-collapse:collapse;margin-top:8px;font-size:13.5px;}'
      + '.mlnv-tbl th,.mlnv-tbl td{text-align:left;padding:7px 8px;border-bottom:1px solid #eef2f6;white-space:nowrap;}'
      + '.mlnv-tbl th{font-size:11px;text-transform:uppercase;letter-spacing:.03em;color:#8595a8;}'
      + '.mlnv-tbl td.reg{font-weight:800;color:#003468;}'
      + '.mlnv-tbl td.drv{white-space:normal;color:#55657a;}'
      + '.mlnv-tbl tr.dim td{color:#9aa7b8;}'
      + '.mlnv-note{font-size:12px;color:#6b7a90;margin-top:10px;}'
      + '.mlnv-err{color:#b00020;font-weight:600;padding:10px 2px;}'
      + '.mlnv-pc{display:flex;gap:8px;align-items:center;margin:6px 0;}'
      + '.mlnv-pc input{flex:1;padding:9px 10px;border:1px solid #cdd7e2;border-radius:9px;font-size:15px;font-family:inherit;text-transform:uppercase;}'
      + '.mlnv-dot{display:inline-block;width:9px;height:9px;border-radius:50%;background:#8595a8;}.mlnv-dot.on{background:#0a7d33;}';
    var st = document.createElement("style"); st.textContent = css; document.head.appendChild(st);
    ov = document.createElement("div"); ov.className = "mlnv-ov";
    ov.innerHTML = '<div class="mlnv-sheet">'
      + '<div class="mlnv-head"><h2 id="mlnvTitle">Nearest vans</h2>'
      + '<button class="mlnv-btn ghost" id="mlnvRefresh">↻ Refresh</button>'
      + '<button class="mlnv-btn ghost" id="mlnvClose">Close</button></div>'
      + '<div class="mlnv-pc" id="mlnvPcWrap" style="display:none;"><input id="mlnvPc" placeholder="Job postcode" autocapitalize="characters"><button class="mlnv-btn" id="mlnvGo">Find</button></div>'
      + '<div id="mlnvBody"></div></div>';
    document.body.appendChild(ov);
    body = ov.querySelector("#mlnvBody"); title = ov.querySelector("#mlnvTitle");
    pcWrap = ov.querySelector("#mlnvPcWrap"); pcInput = ov.querySelector("#mlnvPc");
    ov.querySelector("#mlnvClose").onclick = close;
    ov.querySelector("#mlnvRefresh").onclick = function () { run(curPc); };
    ov.querySelector("#mlnvGo").onclick = function () { var v = pcInput.value.trim(); if (v) run(v); };
    pcInput.addEventListener("keydown", function (e) { if (e.key === "Enter") { var v = pcInput.value.trim(); if (v) run(v); } });
    ov.addEventListener("click", function (e) { if (e.target === ov) close(); });
  }
  function close() { if (ov) ov.style.display = "none"; }

  function validPc(pc) { return /^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/i.test(String(pc || "").trim()); }

  function open(postcode, label) {
    inject();
    curLabel = label || "";
    title.textContent = "Nearest vans" + (curLabel ? " — " + curLabel : "");
    ov.style.display = "block";
    var pc = String(postcode || "").trim();
    if (validPc(pc)) { pcWrap.style.display = "none"; run(pc); }
    else {
      pcWrap.style.display = "flex"; pcInput.value = pc;
      body.innerHTML = '<p class="mlnv-note">This job has no usable postcode — type one to find the nearest vans.</p>';
      setTimeout(function () { pcInput.focus(); }, 40);
    }
  }

  function run(pc) {
    curPc = pc;
    pcInput.value = pc;
    body.innerHTML = '<p class="mlnv-note">Working out drive times…</p>';
    authFetch("/fleet-live/nearest?postcode=" + encodeURIComponent(pc)).then(function (r) { return r.json(); }).then(function (d) {
      if (!d || !d.ok) {
        pcWrap.style.display = "flex";
        body.innerHTML = '<p class="mlnv-err">' + esc((d && d.error) || "Couldn't work that out.") + '</p>';
        return;
      }
      pcWrap.style.display = "flex"; // always allow correcting the postcode
      render(d);
    }).catch(function () { body.innerHTML = '<p class="mlnv-err">Couldn\'t reach the server.</p>'; });
  }

  function render(d) {
    var rows = (d.vans || []).map(function (v) {
      var dim = (v.miles == null) ? " dim" : "";
      var miles = v.miles == null ? "—" : v.miles.toFixed(1);
      var time = v.noRoute ? "—" : driveTime(v.mins) + (v.estimate ? " *" : "");
      var ign = v.private ? "—" : '<span class="mlnv-dot' + (v.ignition ? " on" : "") + '"></span>';
      return '<tr class="' + dim.trim() + '"><td class="reg">' + esc(v.reg || "—") + '</td>'
        + '<td class="drv">' + esc(v.private ? "Private" : (v.driver || "")) + '</td>'
        + '<td>' + miles + '</td><td>' + time + '</td>'
        + '<td>' + ign + '</td><td>' + esc(v.private ? "—" : agoText(v.lastSeen)) + '</td></tr>';
    }).join("");
    var src = d.source === "google" ? "with live traffic" : (d.source === "straight line" ? "as straight-line estimates (Google unavailable)" : "");
    var anyEst = (d.vans || []).some(function (v) { return v.estimate; });
    var note = 'Times are from each van\'s current position ' + src + '. They don\'t show whether the engineer is free.';
    if (d.stale) note += '<br><span class="mlnv-err">Live feed unavailable — positions may be out of date.</span>';
    if (anyEst) note += '<br>* straight-line estimate (no live route for that van).';
    body.innerHTML = '<table class="mlnv-tbl"><thead><tr><th>Reg</th><th>Driver</th><th>Miles</th><th>Drive time</th><th>Ign.</th><th>Last seen</th></tr></thead><tbody>'
      + (rows || '<tr><td colspan="6" class="mlnv-note">No vans reported.</td></tr>') + '</tbody></table>'
      + '<p class="mlnv-note">' + note + '</p>';
  }

  window.MLNearest = { open: open };
})();
