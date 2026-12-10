/* global api */
/**
 * public/js/scope-vocabulary.js — the DEVICE-SELECTION vocabulary shared by
 * every surface that picks endpoints with the automations' own field set.
 * Ported from polaris (business rule 22); Charon's fields select ENDPOINTS.
 *
 * `window.PolarisScopeVocabulary`.
 *
 * ── Why this exists ──────────────────────────────────────────────────────────
 *
 * `PolarisConditionBuilder` (condition-builder.js) holds no catalog on purpose:
 * each consumer injects its own `meta` and `valueOptions(field)`. That is what
 * lets one widget serve surfaces whose value sources differ — but it also means
 * the value-suggestion switch is copied per surface, and each copy ends
 * `default: return []`, so a field given a NEW `optionsFrom` degrades to a
 * free-text box on every surface whose switch was not updated, and nothing
 * throws.
 *
 * The automation wizard's Devices step and the Alert Groups editor sit behind
 * the SAME gate (`automationManagement`) and want the SAME field set from the
 * SAME endpoints, so they share this one module.
 *
 * Charon divergence: polaris's catalog runs over its asset inventory
 * (manufacturer, model, interfaces, SSIDs, IPAM subnets and blocks, map
 * regions). Charon's runs over the Endpoint row — kind, hostname, OS, ZTNA
 * tags, current IP, status, bound user, managing systems, domain, agent
 * version and posture — and every option list rides GET /automations/scope-options.
 */
(function () {
  "use strict";

  var STRING_OPS = ["equals", "notEquals", "contains", "notContains", "startsWith", "endsWith"];

  /**
   * The catalog to use when the server did not send one. A fallback and
   * nothing more: the schema payload's `scopeCondition` is the source of
   * truth, and a field added there appears in every consumer with no client
   * edit at all.
   */
  var FALLBACK_META = {
    groupOps: ["and", "or", "none", "notAll"],
    groupOpLabels: {
      and: "All child conditions must be satisfied (AND)",
      or: "At least one child condition must be satisfied (OR)",
      none: "All child conditions must NOT be satisfied",
      notAll: "At least one child condition must NOT be satisfied",
    },
    operatorLabels: {
      equals: "is equal to", notEquals: "is not equal to",
      contains: "contains", notContains: "does not contain",
      startsWith: "starts with", endsWith: "ends with",
      has: "is applied", notHas: "is not applied",
      inCidr: "is within CIDR", notInCidr: "is not within CIDR",
      inRange: "is within range", notInRange: "is not within range",
    },
    operatorValueKinds: {
      inCidr: "cidr", notInCidr: "cidr",
      inRange: "ipRange", notInRange: "ipRange",
    },
    fields: [
      { field: "assetType", label: "Device type", ops: ["equals", "notEquals"], optionsFrom: "assetTypes" },
      { field: "hostname", label: "Hostname", ops: STRING_OPS, optionsFrom: null },
      { field: "os", label: "Operating system", ops: STRING_OPS, optionsFrom: "osPlatforms", values: ["windows", "macos", "linux"] },
      { field: "osVersion", label: "OS version", ops: STRING_OPS, optionsFrom: null },
      { field: "tag", label: "Tag", ops: ["has", "notHas"], optionsFrom: "tags" },
      { field: "subnet", label: "Subnet / IP", ops: ["inCidr", "notInCidr", "inRange", "notInRange"], optionsFrom: null },
      { field: "status", label: "Status", ops: ["equals", "notEquals"], optionsFrom: null, values: ["pending", "enrolled", "online", "offline", "revoked"] },
      { field: "boundUser", label: "Bound user", ops: STRING_OPS, optionsFrom: null },
      { field: "managedBy", label: "Managed by", ops: ["has", "notHas"], optionsFrom: "managedBy", values: ["intune", "ad", "satellite", "arc"] },
      { field: "domain", label: "Domain", ops: STRING_OPS, optionsFrom: "domains" },
      { field: "agentVersion", label: "Agent version", ops: STRING_OPS, optionsFrom: "agentVersions" },
      { field: "postureState", label: "Posture", ops: ["equals", "notEquals"], optionsFrom: null, values: ["unknown", "compliant", "noncompliant"] },
      // Endpoint ID intentionally omitted — a raw id targets one device with no
      // precedence meaning; use hostname. Saved rules using it still evaluate.
    ],
    maxDepth: 5,
  };

  /** The endpoint kinds an agent reports when the server sends no list. */
  var FALLBACK_ASSET_TYPES = [
    { name: "server", label: "Server" },
    { name: "workstation", label: "Workstation" },
  ];

  function strList(list) {
    return (list || []).map(function (v) { return { value: v, label: v }; });
  }
  /** Strings, or {value,label} / {name,label} objects. */
  function valList(list) {
    return (list || []).map(function (v) {
      if (v == null) return null;
      if (typeof v !== "object") return { value: String(v), label: String(v) };
      var val = v.value != null ? v.value : v.name;
      return val == null ? null : { value: String(val), label: String(v.label || val) };
    }).filter(Boolean);
  }

  /**
   * Build the pair `PolarisConditionBuilder.create` needs from already-loaded
   * payloads. Pure — every source is passed in, nothing is fetched here, so a
   * caller that already holds the data (the wizard) pays nothing twice.
   */
  function make(sources) {
    var src = sources || {};
    var meta = (src.schema && src.schema.scopeCondition) || FALLBACK_META;
    var opts = src.scopeOptions || {};
    var assetTypes = (src.assetTypes && src.assetTypes.length ? src.assetTypes : null)
      || (opts.assetTypes && opts.assetTypes.length ? opts.assetTypes : null)
      || FALLBACK_ASSET_TYPES;
    var tagList = src.tagList || [];

    function fieldMeta(field) {
      var fields = meta.fields || [];
      return fields.find(function (f) { return f.field === field; }) || fields[0];
    }

    /**
     * THE one value-suggestion switch. A new `optionsFrom` gets its case here
     * and every consumer of this module has it at once — which is the whole
     * reason the module exists.
     */
    function valueOptions(field) {
      var fm = fieldMeta(field);
      if (!fm) return [];
      // The live list (GET /automations/scope-options) first; a field's static
      // `values` are the fallback when the server named none.
      var live = fm.optionsFrom ? fromSource(fm.optionsFrom) : [];
      if (live.length) return live;
      if (fm.values) return fm.values.map(function (v) { return { value: v, label: v }; });
      return [];
    }

    function fromSource(key) {
      switch (key) {
        case "assetTypes":
          return assetTypes.map(function (t) {
            return typeof t === "string" ? { value: t, label: t } : { value: t.name, label: t.label || t.name };
          });
        case "tags": {
          // The tag registry first, then any tag an endpoint carries that the
          // registry list did not name.
          var seen = {}, out = [];
          (opts.tagCatalog || []).forEach(function (t) {
            var name = typeof t === "string" ? t : t.name;
            var k = String(name).toLowerCase();
            if (seen[k]) return;
            seen[k] = 1;
            out.push({ value: name, label: name });
          });
          (opts.tags || []).concat(tagList).forEach(function (t) {
            var name = typeof t === "string" ? t : (t && t.name);
            if (!name) return;
            var k = String(name).toLowerCase();
            if (!seen[k]) { seen[k] = 1; out.push({ value: name, label: name }); }
          });
          return out;
        }
        case "domains":       return strList(opts.domains);
        case "agentVersions": return strList(opts.agentVersions);
        case "osVersions":    return strList(opts.osVersions);
        case "osPlatforms":   return valList(opts.osPlatforms);
        case "managedBy":     return valList(opts.managedBy);
        default: return [];
      }
    }

    return { meta: meta, fieldMeta: fieldMeta, valueOptions: valueOptions };
  }

  /**
   * Fetch the payloads and build the vocabulary, for a caller that does not
   * already hold them.
   *
   * Every read is best-effort: a failed option list degrades that one field to
   * a free-text box, which is worse than a picker and much better than a
   * dialog that will not open. The caller still gets a usable builder.
   *
   * Reads `/automations/*`, so ONLY call it from a surface already behind
   * `automationManagement:read` — see this file's header.
   */
  async function load() {
    var schema = null, scopeOptions = {};
    try { schema = await api.automations.schema(); } catch (e) { schema = null; }
    try { scopeOptions = await api.automations.scopeOptions(); } catch (e) { scopeOptions = {}; }
    return make({ schema: schema, scopeOptions: scopeOptions });
  }

  window.PolarisScopeVocabulary = { make: make, load: load, FALLBACK_META: FALLBACK_META };
})();
