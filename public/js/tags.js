/**
 * public/js/tags.js — Tags & Policies page.
 */
(function () {
  "use strict";
  var canWrite = false;
  var srcTagId = null;

  document.addEventListener("DOMContentLoaded", function () {
    window.Charon.init().then(function () {
      canWrite = window.Charon.can("tags", "write");
      if (!canWrite) { document.getElementById("addTagBtn").style.display = "none"; document.getElementById("reconcileBtn").style.display = "none"; }
      document.getElementById("addTagBtn").addEventListener("click", addTag);
      document.getElementById("reconcileBtn").addEventListener("click", reconcile);
      wireSrcModal();
      load();
    });
  });

  function load() {
    loadEndpoints().then(loadTags);
  }

  function loadTags() {
    window.api.get("/tags").then(function (data) {
      var body = document.getElementById("tagsBody");
      if (!data.tags.length) { body.innerHTML = '<tr><td colspan="6" class="empty-state">No tags yet.</td></tr>'; return; }
      body.innerHTML = data.tags.map(rowHtml).join("");
      data.tags.forEach(wireRow);
    });
  }

  // id → hostname, for showing a manually assigned endpoint by name. Filled
  // when the caller may read endpoints; otherwise the id's first block shows.
  var endpointNames = {};

  function srcLabel(s) {
    switch (s.kind) {
      case "posture": return "posture=" + s.ref;
      case "custom_group": return "custom group";
      case "device_hostname": return "hostname: " + s.ref;
      case "device_os": return "os: " + s.ref;
      case "device_kind": return s.ref;
      case "device_managed_by": return s.ref === "none" ? "unmanaged" : "managed by " + s.ref;
      case "device_directory_group": return "device group: " + s.ref;
      case "device_directory_ou": return "device OU: " + s.ref;
      case "device_arc_tag": return "Arc tag: " + s.ref;
      case "device_arc_resource_group": return "Arc resource group: " + s.ref;
      case "device_manual": return "endpoint: " + (endpointNames[s.ref] || String(s.ref).slice(0, 8));
      default: return s.kind.replace("directory_", "user ") + ": " + s.ref;
    }
  }

  function rowHtml(t) {
    var sources = (t.sources || []).map(function (s) {
      return '<span class="badge" data-src="' + s.id + '">' + window.Charon.escapeHtml(srcLabel(s)) +
        (canWrite ? ' <a href="#" data-rmsrc="' + s.id + '">×</a>' : "") + "</span>";
    }).join(" ") || '<span class="muted">none</span>';
    var actions = canWrite
      ? '<button class="btn btn-secondary btn-sm" data-addsrc="' + t.id + '" data-name="' + window.Charon.escapeHtml(t.name) + '">+ source</button> ' +
        '<button class="btn btn-secondary btn-sm" data-deltag="' + t.id + '">Delete</button>'
      : "";
    return "<tr>" +
      "<td><strong>" + window.Charon.escapeHtml(t.name) + "</strong></td>" +
      "<td>" + sources + "</td>" +
      "<td>" + (t._count ? t._count.endpointTags : 0) + "</td>" +
      "<td>" + (t._count ? t._count.policies : 0) + "</td>" +
      "<td>" + (t.enabled ? '<span class="badge badge-active">enabled</span>' : '<span class="badge badge-disabled">disabled</span>') + "</td>" +
      "<td>" + actions + "</td></tr>";
  }

  function wireRow(t) {
    document.querySelectorAll('[data-addsrc="' + t.id + '"]').forEach(function (b) {
      b.addEventListener("click", function () { openSrcModal(t.id, b.getAttribute("data-name")); });
    });
    document.querySelectorAll('[data-deltag="' + t.id + '"]').forEach(function (b) {
      b.addEventListener("click", function () {
        if (!confirm("Delete tag?")) return;
        window.api.del("/tags/" + t.id).then(load).catch(err);
      });
    });
    document.querySelectorAll("[data-rmsrc]").forEach(function (a) {
      a.addEventListener("click", function (e) {
        e.preventDefault();
        window.api.del("/tags/sources/" + a.getAttribute("data-rmsrc")).then(load).catch(err);
      });
    });
  }

  function addTag() {
    var name = prompt("Tag name (letters, digits, hyphen, underscore):");
    if (!name) return;
    window.api.post("/tags", { name: name }).then(load).catch(err);
  }

  function reconcile() {
    window.api.post("/tags/reconcile").then(function (r) {
      window.Charon.toast("Reconciled " + r.endpoints + " endpoints", "success");
    }).catch(err);
  }

  // ─── Source modal ──────────────────────────────────────────────────────────
  function wireSrcModal() {
    var kind = document.getElementById("srcKind");
    kind.addEventListener("change", syncSrcFields);
    var close = function () { document.getElementById("srcModal").classList.remove("open"); };
    document.getElementById("srcCancel").addEventListener("click", close);
    document.getElementById("srcCancel2").addEventListener("click", close);
    document.getElementById("srcSave").addEventListener("click", saveSrc);
  }

  // Kinds that take free text, with the label and hint the field shows.
  var REF_TEXT = {
    directory_group: ["Group (external id or DN)", "Tags endpoints whose signed-in user is a member."],
    directory_ou: ["OU distinguished name", "Tags endpoints whose signed-in user sits under this OU."],
    device_hostname: ["Hostname pattern", "* matches any run of characters, ? exactly one. Example: web* or db-??. Not case-sensitive."],
    device_os: ["Operating system", "linux, windows or darwin — or a pattern on the OS name, such as AlmaLinux 9* or Windows Server*."],
    device_directory_group: ["Group (DN)", "Tags endpoints whose computer object in the directory is a member."],
    device_directory_ou: ["OU distinguished name", "Tags endpoints whose computer object sits under this OU."],
    device_arc_tag: ["Azure tag (key=value)", "Tags endpoints whose Azure Arc machine carries this Azure tag. Enter key=value, or the key alone for any value. Keys are not case-sensitive; values are. The endpoint is matched to its Arc machine by the hostname it reports."],
    device_arc_resource_group: ["Resource group", "Tags endpoints whose Azure Arc machine sits in this resource group. Not case-sensitive. The endpoint is matched to its Arc machine by the hostname it reports."],
  };

  function syncSrcFields() {
    var k = document.getElementById("srcKind").value;
    var text = REF_TEXT[k];
    document.getElementById("srcRefGroup").hidden = !text;
    if (text) {
      document.getElementById("srcRefLabel").textContent = text[0];
      document.getElementById("srcRefHint").textContent = text[1];
    }
    document.getElementById("srcCustomGroup").hidden = (k !== "custom_group");
    document.getElementById("srcPosture").hidden = (k !== "posture");
    document.getElementById("srcKindGroup").hidden = (k !== "device_kind");
    document.getElementById("srcManagedGroup").hidden = (k !== "device_managed_by");
    document.getElementById("srcEndpointGroup").hidden = (k !== "device_manual");
  }

  function loadEndpoints() {
    // Best-effort: without endpoints:read the picker stays empty and the
    // other source kinds still work.
    return window.api.get("/endpoints", { noRedirect: true }).then(function (data) {
      var rows = (data && data.endpoints) || [];
      endpointNames = {};
      rows.forEach(function (e) { endpointNames[e.id] = e.hostname || e.id.slice(0, 8); });
      document.getElementById("srcEndpointSel").innerHTML = rows
        .filter(function (e) { return e.status !== "revoked"; })
        .map(function (e) {
          return '<option value="' + e.id + '">' + window.Charon.escapeHtml((e.hostname || "unnamed") + " — " + (e.osVersion || e.osPlatform || "unknown OS")) + "</option>";
        }).join("");
    }).catch(function () { /* no endpoints:read */ });
  }

  function openSrcModal(tagId, name) {
    srcTagId = tagId;
    document.getElementById("srcTagName").textContent = name;
    document.getElementById("srcError").hidden = true;
    document.getElementById("srcRef").value = "";
    window.api.get("/groups").then(function (data) {
      document.getElementById("srcCustom").innerHTML = (data.groups || []).map(function (g) {
        return '<option value="' + g.id + '">' + window.Charon.escapeHtml(g.name) + "</option>";
      }).join("");
    });
    syncSrcFields();
    document.getElementById("srcModal").classList.add("open");
  }

  function saveSrc() {
    var k = document.getElementById("srcKind").value;
    var payload = { kind: k };
    if (k === "custom_group") payload.customGroupId = document.getElementById("srcCustom").value;
    else if (k === "posture") payload.ref = document.getElementById("srcPostureSel").value;
    else if (k === "device_kind") payload.ref = document.getElementById("srcKindSel").value;
    else if (k === "device_managed_by") payload.ref = document.getElementById("srcManagedSel").value;
    else if (k === "device_manual") payload.ref = document.getElementById("srcEndpointSel").value;
    else payload.ref = document.getElementById("srcRef").value;
    window.api.post("/tags/" + srcTagId + "/sources", payload).then(function () {
      document.getElementById("srcModal").classList.remove("open");
      load();
    }).catch(function (e) { var el = document.getElementById("srcError"); el.textContent = e.message; el.hidden = false; });
  }

  function err(e) { window.Charon.toast(e.message, "error"); }
})();
