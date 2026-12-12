// QML (QGIS layer style) -> Re:Earth appearance translator.
// Runs inside the UI iframe after the vendored qml-style.js engine. The
// translator is deliberately declarative: it emits Re:Earth marker/polyline/
// polygon appearances with {expression:{conditions}} evaluated per feature by
// Visualizer. Canvas/QGIS-only drawing models are approximated and reported in
// warnings rather than silently reimplemented with imperative Cesium access.
//
// qmlStyleToReearth(xmlText, opts) -> Promise<{marker,polyline,polygon,warnings,legend,error?}>
// opts: { qmlUrl, props0, qml:<module-ish object>, fetchText, preloadedImages, style }

function qmlJsString(v) {
  return "'" + String(v == null ? "" : v)
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "\\'")
    .replace(/[\r\n]+/g, " ") + "'";
}
function qmlNumOrStr(v, type) {
  if (v == null || String(type || "").toUpperCase() === "NULL") return "null";
  const s = String(v);
  if (/^(int|integer|long|longlong|ulonglong|double|float|number)$/i.test(String(type || ""))) {
    return Number.isFinite(Number(s)) ? String(Number(s)) : "null";
  }
  if (/^bool$/i.test(String(type || ""))) return /^(1|true)$/i.test(s) ? "true" : "false";
  return (s !== "" && !isNaN(Number(s))) ? String(Number(s)) : qmlJsString(s);
}
function qmlRawExpression(expr) {
  return { __qmlExpression: String(expr || "") };
}
function qmlIsRawExpression(v) {
  return !!(v && typeof v === "object" && typeof v.__qmlExpression === "string");
}
function qmlToResult(v) {
  if (qmlIsRawExpression(v)) return v.__qmlExpression;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return qmlJsString(v);
}
function qmlRgbaCss(rgba) {
  if (!rgba) return "rgba(0,0,0,0)";
  const r = Math.round((rgba[0] || 0) * 255);
  const g = Math.round((rgba[1] || 0) * 255);
  const b = Math.round((rgba[2] || 0) * 255);
  const a = Math.max(0, Math.min(1, rgba.length >= 4 ? rgba[3] : 1));
  return "rgba(" + r + "," + g + "," + b + "," + (Math.round(a * 1000) / 1000) + ")";
}
function qmlWithAlpha(c, a) {
  return c ? [c[0], c[1], c[2], Math.max(0, Math.min(1, (c[3] == null ? 1 : c[3]) * a))] : c;
}
function qmlMixColor(a, b, t) {
  if (!a) return b;
  if (!b) return a;
  const f = Math.max(0, Math.min(1, t == null ? 0.5 : t));
  return [0, 1, 2, 3].map(i => (a[i] == null ? 1 : a[i]) + (((b[i] == null ? 1 : b[i]) - (a[i] == null ? 1 : a[i])) * f));
}

// Feature property reference for boolean/style expressions. Direct ${name}
// variables only work for identifier-like names in Re:Earth's JSEP evaluator;
// rootProperties[...] is per-feature, cache-safe, and handles spaces, Japanese
// names, punctuation, and leading digits.
function qmlFieldRef(field) {
  return "${rootProperties}[" + JSON.stringify(String(field || "")) + "]";
}


// Split comma-separated expression arguments without splitting inside nested
// parentheses or quoted literals/identifiers.
function qmlSplitExprArgs(src) {
  const out = [];
  let depth = 0, quote = null, cur = "";
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      cur += ch;
      if (ch === quote) {
        // SQL/QGIS escapes a quote by doubling it.
        if (src[i + 1] === quote) { cur += src[i + 1]; i++; }
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth--;
    if (ch === "," && depth === 0) { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}
function qmlMatchingParen(src, open) {
  let depth = 0, quote = null;
  for (let i = open; i < src.length; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) {
        if (src[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (!depth) return i;
    }
  }
  return -1;
}
// QGIS if(cond,a,b) -> JSEP conditional. Re:Earth's expression runtime does
// implement ConditionalExpression even though it is not documented prominently.
function qmlRewriteQgisIf(src) {
  const s = String(src || "");
  for (let i = 0; i < s.length - 2; i++) {
    if (s.slice(i, i + 2).toLowerCase() !== "if") continue;
    if (i > 0 && /[\w$]/.test(s[i - 1])) continue;
    let open = i + 2;
    while (/\s/.test(s[open] || "")) open++;
    if (s[open] !== "(" || (open > 0 && /[\w$]/.test(s[open - 1]) && open !== i + 2)) continue;
    const close = qmlMatchingParen(s, open);
    if (close < 0) continue;
    const args = qmlSplitExprArgs(s.slice(open + 1, close));
    if (args.length !== 3) continue;
    const c = qmlRewriteQgisIf(args[0]);
    const a = qmlRewriteQgisIf(args[1]);
    const b = qmlRewriteQgisIf(args[2]);
    return s.slice(0, i) + "((" + c + ") ? (" + a + ") : (" + b + "))" + qmlRewriteQgisIf(s.slice(close + 1));
  }
  return s;
}


function qmlKeywordAt(s, i, word) {
  if (s.slice(i, i + word.length).toLowerCase() !== word.toLowerCase()) return false;
  const before = i > 0 ? s[i - 1] : "";
  const after = s[i + word.length] || "";
  return !/[\w$]/.test(before) && !/[\w$]/.test(after);
}
function qmlFindCaseEnd(s, caseIndex) {
  let depth = 0, quote = null, nested = 0;
  for (let i = caseIndex + 4; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === quote) {
        if (s[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth--; continue; }
    if (depth !== 0) continue;
    if (qmlKeywordAt(s, i, "case")) { nested++; i += 3; continue; }
    if (qmlKeywordAt(s, i, "end")) {
      if (!nested) return i;
      nested--; i += 2;
    }
  }
  return -1;
}
function qmlCaseTokens(inner) {
  const tokens = [];
  let depth = 0, quote = null, nestedCase = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) {
        if (inner[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === "(") { depth++; continue; }
    if (ch === ")") { depth--; continue; }
    if (depth !== 0) continue;
    if (qmlKeywordAt(inner, i, "case")) { nestedCase++; i += 3; continue; }
    if (qmlKeywordAt(inner, i, "end") && nestedCase) { nestedCase--; i += 2; continue; }
    if (nestedCase) continue;
    for (const kw of ["when", "then", "else"]) {
      if (qmlKeywordAt(inner, i, kw)) {
        tokens.push({ kw, index: i, end: i + kw.length });
        i += kw.length - 1;
        break;
      }
    }
  }
  return tokens;
}
function qmlParseCaseInner(inner) {
  const tokens = qmlCaseTokens(inner);
  if (!tokens.length || tokens[0].kw !== "when") return null;
  const pairs = [];
  let elsePart = null;
  let ti = 0;
  while (ti < tokens.length && tokens[ti].kw === "when") {
    const when = tokens[ti];
    const then = tokens[ti + 1];
    if (!then || then.kw !== "then") return null;
    const next = tokens[ti + 2];
    const cond = inner.slice(when.end, then.index).trim();
    const value = inner.slice(then.end, next ? next.index : inner.length).trim();
    if (!cond || !value) return null;
    pairs.push({ cond, value });
    ti += 2;
  }
  if (ti < tokens.length && tokens[ti].kw === "else") {
    elsePart = inner.slice(tokens[ti].end).trim();
    ti++;
  }
  if (ti !== tokens.length || !pairs.length) return null;
  let out = elsePart ? qmlRewriteQgisCase(elsePart) : "null";
  for (let i = pairs.length - 1; i >= 0; i--) {
    const c = qmlRewriteQgisCase(pairs[i].cond);
    const v = qmlRewriteQgisCase(pairs[i].value);
    out = "((" + c + ") ? (" + v + ") : (" + out + "))";
  }
  return out;
}
// Simple QGIS CASE WHEN ... THEN ... [ELSE ...] END chains become nested
// JSEP conditional expressions. Expressions outside this shape are left as-is
// and therefore remain in qmlQ2J's unsupported warning path.
function qmlRewriteQgisCase(src) {
  const s = String(src || "");
  for (let i = 0; i < s.length - 4; i++) {
    if (!qmlKeywordAt(s, i, "case")) continue;
    const end = qmlFindCaseEnd(s, i);
    if (end < 0) continue;
    const parsed = qmlParseCaseInner(s.slice(i + 4, end));
    if (!parsed) continue;
    return s.slice(0, i) + parsed + qmlRewriteQgisCase(s.slice(end + 3));
  }
  return s;
}

// Layer variables parsed by qml-style.js (<customproperties>) are simple
// constants in most QGIS exports. They can be substituted literally; feature
// geometry/context variables cannot and are left on the fallback path.
let qmlCurrentLayerVars = null;

// QGIS expression -> Re:Earth/JSEP expression. Re:Earth expressions are not
// JavaScript eval. Unknown function calls make evaluation fail for the whole
// style, so unsupported expressions degrade to false (letting ELSE/fallback
// rules win) and are surfaced in warnings.
function qmlQ2J(expr, fbField, warnings) {
  const fb = fbField ? qmlFieldRef(fbField) : "null";
  let s = String(expr || "").trim();
  if (!s || /^ELSE$/i.test(s)) return "true";
  const original = s;
  if (/[@$](?:map_)?scale\b|\bvar\s*\(\s*['"](?:map_)?scale['"]\s*\)/i.test(s)) {
    if (warnings) warnings.push("scale-dependent QGIS expression cannot be re-evaluated per zoom in Re:Earth -> static sample used: " + original.slice(0, 120));
    return "false";
  }
  if (/(?:@|\$)geometry\b|\bgeometry\s*\(/i.test(s)) {
    if (warnings) warnings.push("geometry-dependent QGIS expression cannot be evaluated declaratively in Re:Earth -> static sample used: " + original.slice(0, 120));
    return "false";
  }
  const hasStringConcatOp = /\|\|/.test(s);
  s = qmlRewriteQgisCase(s);
  s = qmlRewriteQgisIf(s);
  // QGIS uses a few SQL-ish function names for conversions/colors while
  // Re:Earth exposes JavaScript/Cesium-style case-sensitive builtins.
  s = s.replace(/\bcolor_rgb\s*\(([^()]*)\)/gi, "rgb($1)");
  s = s.replace(/\bcolor_rgba\s*\(([^()]*)\)/gi, (m, args) => {
    const parts = args.split(",").map(x => x.trim());
    return parts.length === 4 ? "rgba(" + parts[0] + "," + parts[1] + "," + parts[2] + ",(" + parts[3] + ") / 255)" : m;
  });
  s = s.replace(/\bto_string\s*\(/gi, "String(")
    .replace(/\bto_real\s*\(/gi, "Number(")
    .replace(/\bto_double\s*\(/gi, "Number(")
    .replace(/\bto_int\s*\(/gi, "Number(")
    .replace(/\bto_bool\s*\(/gi, "Boolean(");
  s = s.replace(/"([^"]+)"/g, (m, f) => qmlFieldRef(f));
  s = s.replace(/eval\s*\([^)]*\)/gi, fb);
  s = s.replace(/@([\w]+)/g, (m, name) => {
    const vars = qmlCurrentLayerVars || {};
    const key = Object.keys(vars).find(k => k.toLowerCase() === String(name).toLowerCase());
    if (key != null) {
      const v = vars[key];
      if (typeof v === "number" && Number.isFinite(v)) return String(v);
      if (typeof v === "boolean") return v ? "true" : "false";
      if (v != null) return qmlJsString(v);
    }
    return fb;
  });
  s = s.replace(/(\$\{[^}]+\}(?:\[(?:\\.|[^\]])*\])?|null)\s*\b(NOT\s+|!\s*)?IN\s*\(([^)]*)\)/gi,
    (m, f, n, l) => (n ? "!(" : "(") + l.split(",").map(v => f + " == " + v.trim()).join(" || ") + ")");
  s = s.replace(/\bIS\s+NOT\s+NULL\b/gi, "!= null").replace(/\bIS\s+NULL\b/gi, "== null");
  s = s.replace(/\bAND\b/gi, "&&").replace(/\bOR\b/gi, "||").replace(/\bNOT\b/gi, "!");
  s = s.replace(/<>/g, "!=");
  s = s.replace(/(?<![<>=!~])=(?!=)/g, "==");
  const supported = new Set(["abs","sqrt","cos","sin","tan","acos","asin","atan","radians","degrees","sign","floor","ceil","round","exp2","log","log2","fract","atan2","pow","min","max","startsWith","isNaN","isFinite","Boolean","Number","String","color","rgb","rgba","hsl","hsla","regExp"]);
  const unsupported = [];
  const re = /(?:^|[^\w$])([A-Za-z_]\w*)\s*\(/g;
  let mm;
  while ((mm = re.exec(s))) {
    if (!supported.has(mm[1]) && unsupported.indexOf(mm[1]) === -1) unsupported.push(mm[1]);
  }
  if (hasStringConcatOp || /\bCASE\b|\bWHEN\b|\bLIKE\b|\bILIKE\b|~/.test(s) || unsupported.length) {
    if (warnings) warnings.push("QGIS expression unsupported by Re:Earth evaluator -> fallback used: " + original.slice(0, 120));
    return "false";
  }
  return s;
}

function qmlDirectChild(el, tag) {
  for (const c of (el && el.children) || []) if (c.tagName === tag) return c;
  return null;
}
function qmlFirstSymbolName(rendererEl) {
  const syms = qmlDirectChild(rendererEl, "symbols");
  for (const s of (syms && syms.children) || []) if (s.tagName === "symbol") return s.getAttribute("name") || "";
  const direct = qmlDirectChild(rendererEl, "symbol");
  return direct ? (direct.getAttribute("name") || "symbol") : null;
}
function qmlEffectiveRenderer(rendererEl) {
  const wrappers = [];
  let cur = rendererEl;
  for (let depth = 0; cur && depth < 8; depth++) {
    const type = cur.getAttribute("type") || "singleSymbol";
    if (!/^(mergedFeatureRenderer|invertedPolygonRenderer|pointCluster|pointDisplacement)$/i.test(type)) break;
    wrappers.push(type);
    const inner = qmlDirectChild(cur, "renderer-v2");
    if (!inner) break;
    cur = inner;
  }
  return { el: cur || rendererEl, wrappers };
}

function qmlRendererConds(rendererEl, props0, warnings) {
  const eff = qmlEffectiveRenderer(rendererEl);
  const el = eff.el;
  const type = el.getAttribute("type") || "singleSymbol";
  const wrappers = eff.wrappers;
  let attr = el.getAttribute("attr");
  let attrExpression = null;
  if (attr) {
    const bare = String(attr).replace(/^"+|"+$/g, "");
    const keys = Object.keys(props0 || {});
    if (bare in (props0 || {})) attr = bare;
    else {
      const ci = keys.find(k => k.toLowerCase() === bare.toLowerCase());
      if (ci) attr = ci;
      else if (/^\w+$/.test(bare)) {
        if (keys.length) warnings.push("renderer attr '" + attr + "' missing in feature properties -> ELSE rules apply");
        attr = bare;
      } else {
        const ex = qmlQ2J(attr, null, warnings);
        if (ex !== "false") {
          attrExpression = ex;
          warnings.push("renderer expression attribute is evaluated with the Re:Earth expression subset");
        } else {
          warnings.push("renderer attr '" + attr + "' is an unsupported expression or missing field -> fallback");
        }
        attr = null;
      }
    }
  }
  if (!attr && !attrExpression && props0) {
    const cands = ["FEATURECLA", "featurecla", "NAME", "name"];
    attr = cands.find(c => c in props0) || Object.keys(props0)[0] || null;
  }
  const ref = attr ? qmlFieldRef(attr) : (attrExpression || "null");
  const conds = [];
  let elseName = null;
  const nullRenderer = type === "nullSymbol" || type === "embeddedSymbol";
  if (nullRenderer) return { conds: null, elseName: null, nullRenderer: true, rendererType: type, wrappers };
  if (type === "singleSymbol" || type === "25dRenderer" || type === "25d") {
    return { conds: null, elseName: qmlFirstSymbolName(el), rendererType: type, wrappers };
  }
  if (type === "categorizedSymbol") {
    const cats = qmlDirectChild(el, "categories");
    for (const c of (cats && cats.children) || []) {
      if (c.tagName !== "category" || c.getAttribute("render") === "false") continue;
      const sym = c.getAttribute("symbol");
      const vals = [...c.children].filter(x => x.tagName === "val");
      const catType = c.getAttribute("type") || "";
      const hasValueAttr = c.hasAttribute("value");
      const raw = c.getAttribute("value");
      const isFallback = !vals.length && (!hasValueAttr || raw === "" || String(catType).toUpperCase() === "NULL");
      if (isFallback) { if (!elseName) elseName = sym; continue; }
      if (vals.length) {
        const parts = vals.map(v => ref + " == " + qmlNumOrStr(v.getAttribute("value") || "", v.getAttribute("type") || catType));
        if (parts.length) conds.push({ cond: "(" + parts.join(" || ") + ")", symbol: sym });
      } else {
        conds.push({ cond: ref + " == " + qmlNumOrStr(raw || "", catType), symbol: sym });
      }
    }
    return { conds, elseName, rendererType: type, wrappers };
  }
  if (type === "graduatedSymbol") {
    const rangesEl = qmlDirectChild(el, "ranges");
    for (const r of (rangesEl && rangesEl.children) || []) {
      if (r.tagName !== "range" || r.getAttribute("render") === "false") continue;
      const lo = r.getAttribute("lower"), hi = r.getAttribute("upper"), sym = r.getAttribute("symbol");
      conds.push({ cond: ref + " >= " + lo + " && " + ref + " <= " + hi, symbol: sym });
    }
    return { conds, elseName, rendererType: type, wrappers };
  }
  if (type === "RuleBased" || type === "RuleRenderer") {
    const combine = (left, right) => left ? "(" + left + ") && (" + right + ")" : right;
    const elseGuardFor = siblings => {
      const matches = siblings.map(rule => {
        const filter = String(rule.getAttribute("filter") || "").trim();
        return filter ? qmlQ2J(filter, attr, warnings) : "true";
      }).filter(cond => cond !== "false");
      return matches.length ? "!(" + matches.map(cond => "(" + cond + ")").join(" || ") + ")" : null;
    };
    const walk = (ruleEl, parentCond, parentScale, siblingElseGuard) => {
      if (ruleEl.getAttribute("checkstate") === "0") return;
      const filter = ruleEl.getAttribute("filter");
      const isElse = /^ELSE$/i.test(String(filter || "").trim());
      let cond = parentCond;
      if (isElse && siblingElseGuard) {
        cond = combine(cond, siblingElseGuard);
      } else if (filter && !isElse) {
        const c = qmlQ2J(filter, attr, warnings);
        cond = combine(cond, c);
      }
      const scale = {
        min: Number(ruleEl.getAttribute("scalemindenom")) || parentScale.min || 0,
        max: Number(ruleEl.getAttribute("scalemaxdenom")) || parentScale.max || 0,
      };
      // Children refine the parent in QGIS and must win before the parent's
      // own symbol. ELSE siblings are evaluated after ordinary siblings.
      const kids = [...ruleEl.children].filter(x => x.tagName === "rule");
      const ordinary = kids.filter(x => !/^ELSE$/i.test(String(x.getAttribute("filter") || "")));
      const elses = kids.filter(x => /^ELSE$/i.test(String(x.getAttribute("filter") || "")));
      ordinary.forEach(ch => walk(ch, cond, scale, null));
      const childElseGuard = elseGuardFor(ordinary);
      elses.forEach(ch => walk(ch, cond, scale, childElseGuard));
      const sym = ruleEl.getAttribute("symbol");
      if (sym) conds.push({ cond: cond || "true", symbol: sym, scale });
    };
    const rulesEl = qmlDirectChild(el, "rules");
    const roots = [...((rulesEl && rulesEl.children) || [])].filter(c => c.tagName === "rule");
    const ordinary = roots.filter(x => !/^ELSE$/i.test(String(x.getAttribute("filter") || "")));
    const elses = roots.filter(x => /^ELSE$/i.test(String(x.getAttribute("filter") || "")));
    ordinary.forEach(r => walk(r, null, { min: 0, max: 0 }, null));
    const rootElseGuard = elseGuardFor(ordinary);
    elses.forEach(r => walk(r, null, { min: 0, max: 0 }, rootElseGuard));
    return { conds, elseName, rendererType: type, wrappers };
  }
  return { conds: null, elseName: null, warn: "renderer " + type + " unsupported", rendererType: type, wrappers };
}


// Data-defined (DD) properties are already evaluated by qml-style.js for the
// sample feature, but Re:Earth can evaluate simple per-feature expressions
// itself. Translate the common visual DDs into raw JSEP expressions so colors
// and sizes remain attribute-driven after conversion. Only expressions in the
// qmlQ2J subset are emitted; complex QGIS expressions keep the static fallback
// and are already reported by qmlQ2J warnings.
function qmlUnitToPxFactor(unit) {
  const u = String(unit || "MM").toLowerCase();
  if (u === "pixel" || u === "pixels" || u === "px") return 1;
  if (u === "point" || u === "points" || u === "pt") return 96 / 72;
  if (u === "mm") return 96 / 25.4;
  return 0;
}
function qmlDdEntry(dd, names) {
  if (!dd) return null;
  for (const name of names) if (dd[name]) return dd[name];
  return null;
}
function qmlDdExpression(entry, props0, warnings, fbField) {
  if (!entry) return null;
  if (entry.field) {
    // The first feature is only a sample and may legitimately omit a nullable
    // attribute. Trust QGIS's field reference and let Re:Earth evaluate it per
    // feature; otherwise valid sparse attributes would silently degrade to the
    // static sample style.
    return qmlFieldRef(qmlResolveFieldName(entry.field, props0));
  }
  if (entry.expression) {
    const ex = qmlQ2J(entry.expression, fbField, warnings);
    return ex === "false" ? null : ex;
  }
  return null;
}
function qmlSymbolDataDefined(rawSymbol, props0, warnings) {
  if (!rawSymbol) return null;
  const layers = [...(rawSymbol.layers || [])].filter(l => l && l.enabled);
  if (!layers.length) return null;
  const fbField = Object.keys(props0 || {})[0] || null;
  const rev = [...layers].reverse();
  const first = re => rev.find(l => re.test(l.cls || ""));
  const out = {};
  const ddExpr = (layer, names, fb) => qmlDdExpression(qmlDdEntry(layer && layer.dd, names), props0, warnings, fb || fbField);
  const ddColor = (layer, names, fb) => {
    const ex = ddExpr(layer, names, fb);
    return ex ? qmlRawExpression(ex) : null;
  };
  const ddNum = (layer, names, unit, fb, useSqrt) => {
    const ex = ddExpr(layer, names, fb);
    if (!ex) return null;
    const factor = qmlUnitToPxFactor(unit);
    if (!factor) {
      warnings.push("data-defined size/width in map units is approximated by the static sample value in Re:Earth");
      return null;
    }
    let num = "Number(" + ex + ")";
    if (useSqrt) num = "sqrt(max(" + num + ", 0))";
    if (factor !== 1) num = "(" + num + ") * " + String(Math.round(factor * 100000) / 100000);
    return qmlRawExpression(num);
  };

  if (rawSymbol.geomType === "marker") {
    const layer = first(/^(SimpleMarker|EllipseMarker|FontMarker|MdiFontMarker|FilledMarker|SvgMarker|RasterMarker|AnimatedMarker)$/) || rev[0];
    const p = layer.props || {};
    const useSqrt = String(p.scale_method || "").toLowerCase() === "area" || p.scale_method === "1";
    const c = ddColor(layer, ["fillColor", "color"]);
    const sz = ddNum(layer, ["size"], p.size_unit || "MM", null, useSqrt);
    const oc = ddColor(layer, ["outlineColor", "outline_color", "color_border"]);
    const ow = ddNum(layer, ["outlineWidth", "outline_width"], p.outline_width_unit || "MM");
    if (c) out.pointColor = c;
    if (sz) out.pointSize = sz;
    if (oc) out.pointOutlineColor = oc;
    if (ow) out.pointOutlineWidth = ow;
    if (c || sz || oc || ow) out.markerDynamic = true;
  } else if (rawSymbol.geomType === "line") {
    const layer = first(/^SimpleLine$/) || rev[0];
    const p = layer.props || {};
    const c = ddColor(layer, ["outlineColor", "lineColor", "line_color", "color"]);
    const w = ddNum(layer, ["outlineWidth", "width", "lineWidth", "line_width", "outline_width"],
      p.line_width_unit || p.outline_width_unit || p.width_unit || "MM");
    if (c) out.lineColor = c;
    if (w) out.lineWidth = w;
  } else if (rawSymbol.geomType === "fill") {
    const layer = first(/^SimpleFill$/) || rev[0];
    const p = layer.props || {};
    const fc = ddColor(layer, ["fillColor", "color"]);
    const oc = ddColor(layer, ["outlineColor", "color_border", "outline_color", "line_color"]);
    const ow = ddNum(layer, ["outlineWidth", "width_border", "outline_width", "line_width"],
      p.border_width_unit || p.outline_width_unit || p.line_width_unit || "MM");
    if (fc) out.fillColor = fc;
    if (oc) out.outlineColor = oc;
    if (ow) out.outlineWidth = ow;
  }
  return Object.keys(out).length ? out : null;
}

function qmlApproxPatternFill(parts) {
  const list = parts || [];
  const solid = [...list].reverse().find(p => p && p.solid);
  if (solid) return { color: solid.solid, pattern: false, hasFill: true };
  if (list.some(p => p && p.solid === null)) return { color: null, pattern: false, hasFill: false };
  const hatch = list.find(p => p && (p.hatch || p.linePattern));
  if (hatch) {
    const src = hatch.hatch ? hatch.hatch.color : hatch.linePattern.color;
    // A hatch is mostly transparent background. Re:Earth has no pattern fill,
    // so use a low-alpha wash of the line color instead of a solid patch.
    return { color: qmlWithAlpha(src, 0.22), pattern: true, hasFill: true, kind: "hatch/linePattern" };
  }
  const grad = list.find(p => p && p.gradient);
  if (grad) return { color: qmlMixColor(grad.gradient.color1, grad.gradient.color2, 0.5), pattern: true, hasFill: true, kind: "gradient" };
  const pp = list.find(p => p && p.pointPattern && p.pointPattern.markers && p.pointPattern.markers.length);
  if (pp) {
    const m = pp.pointPattern.markers[0];
    return { color: qmlWithAlpha(m.fill || [0, 0, 0, 1], 0.25), pattern: true, hasFill: true, kind: "pointPattern" };
  }
  const ip = list.find(p => p && p.imagePattern);
  if (ip) return { color: [0.5, 0.5, 0.5, 0.18 * (ip.imagePattern.alpha == null ? 1 : ip.imagePattern.alpha)], pattern: true, hasFill: true, kind: "imagePattern" };
  return { color: null, pattern: false, hasFill: false };
}

function qmlSpecToFrags(spec, qml, warnings, warnKeys, rawSymbol, ddCtx) {
  const frag = {};
  if (rawSymbol && ddCtx) frag.dd = qmlSymbolDataDefined(rawSymbol, ddCtx.props0, warnings);
  if (!spec) return frag;
  const markerLayers = [];
  if (spec.markers && spec.markers.length) markerLayers.push(...spec.markers);
  if (spec.centroid && spec.centroid.length) markerLayers.push(...spec.centroid);
  if (markerLayers.length) {
    try { frag.markerImage = qml.markerLayersToCanvas(markerLayers).toDataURL("image/png"); } catch (e) {}
    // Keep a point primitive approximation even when the exact marker can be
    // rasterized. Data-defined color/size expressions cannot be applied to a
    // pre-baked image, so the caller may deliberately choose this fallback.
    const m = markerLayers[0];
    if (m && m.fill) {
      frag.point = { color: m.fill, sizePx: Math.max(2, Math.round(m.sizePx || m.widthPx || 6)) };
      if (m.stroke) { frag.point.outline = m.stroke; frag.point.outlineWidth = Math.max(1, Math.round(m.strokeWidthPx || 1)); }
    }
  }
  if (spec.line) {
    frag.line = { color: spec.line.color, widthPx: spec.line.widthPx, dash: spec.line.dash, decor: spec.line.decor || null };
    if (spec.line.decor && warnKeys && !warnKeys.has("decor")) {
      warnKeys.add("decor");
      warnings.push("line decorations/arrow/hash/interpolated lines degrade to solid lines in Re:Earth");
    }
  }
  if (spec.lines && spec.lines.length > 1 && warnKeys && !warnKeys.has("multiLine")) {
    warnKeys.add("multiLine");
    warnings.push("stacked line symbol layers are approximated by their topmost line in Re:Earth");
  }
  if (spec.fillParts && spec.fillParts.length) {
    const f = qmlApproxPatternFill(spec.fillParts);
    frag.fill = { color: f.color, hasFill: f.hasFill };
    if (f.pattern && warnKeys && !warnKeys.has("pattern:" + f.kind)) {
      warnKeys.add("pattern:" + f.kind);
      warnings.push("polygon pattern/gradient fill (" + f.kind + ") is approximated as a translucent solid color in Re:Earth");
    }
  }
  if (spec.outline) frag.outline = { color: spec.outline.color, widthPx: spec.outline.widthPx, dash: spec.outline.dash };
  if (spec.gg && spec.gg.length) frag.gg = true;
  return frag;
}

function qmlResolveFieldName(field, props0) {
  const bare = String(field || "").replace(/^"+|"+$/g, "");
  if (!bare) return "";
  if (bare in (props0 || {})) return bare;
  const ci = Object.keys(props0 || {}).find(k => k.toLowerCase() === bare.toLowerCase());
  return ci || bare;
}
function qmlLabelXmlInfo(labelingEl, fbField, props0, warnings) {
  if (!labelingEl) return null;
  const type = labelingEl.getAttribute("type") || "simple";
  const grab = root => {
    const ts = root.querySelector("settings text-style") || root.querySelector("text-style")
      || root.querySelector("settings text-format") || root.querySelector("text-format");
    if (!ts) return null;
    let field = ts.getAttribute("fieldName") || "";
    let isExpr = ts.getAttribute("isExpression") === "1" || ts.getAttribute("isExpression") === "true";
    // QGIS sometimes stores a plain field reference as the expression "field".
    if (isExpr && /^"[^"]+"$/.test(field.trim())) {
      field = field.trim().slice(1, -1);
      isExpr = false;
    }
    if (isExpr) {
      const ex = qmlQ2J(field, fbField, warnings);
      if (ex !== "false") return { field: "", isExpr: true, expr: ex };
    } else {
      field = qmlResolveFieldName(field, props0);
    }
    if (!field && fbField) {
      warnings.push("label field/expression unsupported or missing -> fallback to " + fbField);
      field = fbField;
      isExpr = false;
    }
    return { field, isExpr };
  };
  if (type === "rule-based") {
    const rulesEl = qmlDirectChild(labelingEl, "rules") || labelingEl.querySelector("rules");
    const rules = [];
    for (const r of [...((rulesEl && rulesEl.children) || [])].filter(c => c.tagName === "rule")) {
      if (r.getAttribute("active") === "0") continue;
      const st = grab(r);
      if (!st || (!st.field && !st.expr)) continue;
      rules.push({ cond: qmlQ2J(r.getAttribute("filter"), fbField, warnings), style: st });
    }
    return rules.length ? { rules } : null;
  }
  const st = grab(labelingEl);
  return st && (st.field || st.expr) ? { style: st } : null;
}
function qmlLabelPositionFromPlacement(pl) {
  const q = (pl && pl.quad) || { h: 1, v: 1 };
  const h = q.h < 0 ? "left" : q.h > 0 ? "right" : "";
  const v = q.v < 0 ? "bottom" : q.v > 0 ? "top" : "";
  const joined = h + v;
  return ["left", "right", "top", "bottom", "lefttop", "leftbottom", "righttop", "rightbottom"].includes(joined) ? joined : "righttop";
}
function qmlLabelTypography(sample) {
  if (!sample) return { fontFamily: "sans-serif", fontSize: 13, fontWeight: 400, color: "rgba(0,0,0,1)" };
  // qml-style.js's fontCss is boosted for Canvas billboards. Re:Earth labels
  // are already screen-space text, so use the unboosted QGIS point/mm size.
  let size = Math.round(sample.sizePx || 0);
  if (!size) {
    const m = /(\d+(?:\.\d+)?)px/.exec(String(sample.fontCss || ""));
    size = m ? Math.round(Number(m[1])) : 13;
  }
  return {
    fontFamily: sample.family || "sans-serif",
    fontSize: Math.max(6, size),
    fontWeight: sample.bold ? 700 : 400,
    color: qmlRgbaCss(sample.fill || [0, 0, 0, 1]),
    italic: !!sample.italic,
    underline: !!sample.underline,
  };
}
function qmlScaleDist(s) {
  return s > 0 ? s * 0.00028 * 900 / (2 * Math.tan(Math.PI / 6)) : 0;
}
function qmlUnionScaleRange(style) {
  let near = 0, far = Number.MAX_VALUE;
  const rs = style && style.ruleScales;
  if (rs && rs.length) {
    let un = Infinity, uf = 0;
    for (const s of rs) {
      const n = qmlScaleDist(s && s.min);
      const f = s && s.max > 0 ? qmlScaleDist(s.max) : Number.MAX_VALUE;
      un = Math.min(un, n);
      uf = Math.max(uf, f);
    }
    near = un === Infinity ? 0 : un;
    far = uf || Number.MAX_VALUE;
  }
  const ls = style && style.layerScale;
  if (ls) {
    if (ls.maxScale > 0) near = Math.max(near, qmlScaleDist(ls.maxScale));
    if (ls.minScale > 0) far = Math.min(far, qmlScaleDist(ls.minScale));
  }
  return (near > 0 || far < Number.MAX_VALUE) ? { near, far } : null;
}
function qmlApplyScale(app, scale) {
  if (!scale) return;
  app.near = Math.round(scale.near || 0);
  if (scale.far < Number.MAX_VALUE) app.far = Math.round(scale.far);
}

async function qmlStyleToReearth(xmlText, opts) {
  opts = opts || {};
  const qml = opts.qml || {};
  const props0 = opts.props0 || {};
  const warnings = [];
  const qmlUrl = opts.qmlUrl || "inline.qml";
  let style = opts.style || null;
  if (!style) {
    if (opts.fetchText && typeof qml.loadQmlStyle === "function") {
      const base = qmlUrl;
      style = await qml.loadQmlStyle(base, u => {
        if (u === base) return Promise.resolve(xmlText);
        return opts.fetchText(u);
      }, "reearth");
    } else {
      style = qml.compileQmlStyle(xmlText, qmlUrl, opts.preloadedImages || new Map(), "reearth");
    }
  }
  warnings.push(...(style.warnings || []));
  qmlCurrentLayerVars = style.vars || null;

  const doc = new DOMParser().parseFromString(String(xmlText), "application/xml");
  const rendererEl = doc.querySelector("renderer-v2");
  if (!rendererEl) return { error: "QML に renderer-v2 がありません", warnings };

  const specByName = new Map();
  for (const le of style.legend || []) if (le.spec) specByName.set(le.symbolName, le.spec);
  for (const [name, sym] of style.symbols || []) {
    if (!specByName.has(name)) {
      try {
        const sp = qml.resolveSymbolLayers(sym, {}, style.images, new Set());
        if (qml.applySymbolAlpha) qml.applySymbolAlpha(sp);
        specByName.set(name, sp);
      } catch (e) { specByName.set(name, null); }
    }
  }
  let sampleSpec = null;
  try { sampleSpec = style.evaluate(props0 || {}) || style.evaluate({}) || null; } catch (e) { sampleSpec = null; }

  const rr = qmlRendererConds(rendererEl, props0, warnings);
  if (rr.warn) {
    warnings.push(rr.warn);
    return { error: rr.warn, warnings };
  }
  const conds = rr.conds, elseName = rr.elseName, nullRenderer = !!rr.nullRenderer;
  const wrappers = rr.wrappers || [];
  if (wrappers.includes("invertedPolygonRenderer")) {
    warnings.push("invertedPolygonRenderer cannot be represented by Re:Earth polygon appearance (mask hidden)");
  }
  if (wrappers.includes("pointCluster")) warnings.push("pointCluster degrades to individual point symbols in Re:Earth");
  if (wrappers.includes("pointDisplacement")) warnings.push("pointDisplacement degrades to individual point symbols in Re:Earth");
  if (wrappers.includes("mergedFeatureRenderer")) warnings.push("mergedFeatureRenderer degrades to individual feature rendering in Re:Earth");
  if (rr.rendererType === "heatmapRenderer" || style.heatmap) warnings.push("heatmapRenderer is approximated with point symbols in Re:Earth");
  if (style.diagram) warnings.push("QML diagrams are not supported by Re:Earth appearance and are omitted");

  const fbField = ("FEATURECLA" in props0) ? "FEATURECLA" : ("NAME" in props0 ? "NAME" : (Object.keys(props0)[0] || null));
  let sampleLabel = null;
  try {
    if (style.labelFor) sampleLabel = style.labelFor(props0 || {}) || style.labelFor({}) || null;
  } catch (e) {}
  const label = qmlLabelXmlInfo(doc.querySelector("labeling"), fbField, props0, warnings);
  const labelTypography = qmlLabelTypography(sampleLabel);

  const warnKeys = new Set();
  const frags = new Map();
  const firstRawSymbol = style.symbols && style.symbols.size ? style.symbols.values().next().value : null;
  const fragFor = n => {
    const key = n || "__sample__";
    if (!frags.has(key)) {
      const spec = key === "__sample__" ? sampleSpec : specByName.get(key);
      const rawSymbol = key === "__sample__" ? firstRawSymbol : (style.symbols && style.symbols.get(key));
      frags.set(key, qmlSpecToFrags(spec, qml, warnings, warnKeys, rawSymbol, { props0 }));
    }
    return frags.get(key);
  };
  const condOrVal = (conds2, getV, elseName2) => {
    if (!conds2) {
      const f = fragFor(elseName2 || "__sample__");
      const v = getV(f);
      return qmlIsRawExpression(v) ? { expression: v.__qmlExpression } : v;
    }
    const list = [];
    for (const ent of conds2) {
      const v = getV(fragFor(ent.symbol));
      if (v !== undefined && v !== null) list.push([ent.cond, qmlToResult(v)]);
    }
    if (elseName2) {
      const v = getV(fragFor(elseName2));
      if (v !== undefined && v !== null) list.push(["true", qmlToResult(v)]);
    }
    if (!list.length) return undefined;
    return { expression: { conditions: list } };
  };
  const featureShow = (() => {
    if (!conds || !conds.length || elseName) return undefined;
    return { expression: { conditions: conds.map(c => [c.cond, "true"]).concat([["true", "false"]]) } };
  })();
  const applyShow = app => { if (featureShow) app.show = featureShow; };

  const inverted = wrappers.includes("invertedPolygonRenderer");
  const marker = {};
  if (!nullRenderer && !inverted) {
    const img = condOrVal(conds, f => f.markerImage, elseName);
    const dynamicMarker = [...frags.values()].some(f => f.dd && f.dd.markerDynamic);
    if (dynamicMarker && img !== undefined) {
      warnings.push("data-defined marker color/size uses Re:Earth point primitives; exact marker shape/image is approximated");
    }
    if (img !== undefined && !dynamicMarker) {
      marker.style = "image";
      marker.image = img;
      marker.imageSize = 1;
      marker.imageHorizontalOrigin = "center";
      marker.imageVerticalOrigin = "center";
    } else {
      marker.style = "point";
      const pc = condOrVal(conds, f => (f.dd && f.dd.pointColor) || (f.point && qmlRgbaCss(f.point.color)), elseName);
      const ps = condOrVal(conds, f => (f.dd && f.dd.pointSize) || (f.point && f.point.sizePx), elseName);
      const poc = condOrVal(conds, f => (f.dd && f.dd.pointOutlineColor) || (f.point && f.point.outline && qmlRgbaCss(f.point.outline)), elseName);
      const pow = condOrVal(conds, f => (f.dd && f.dd.pointOutlineWidth) || (f.point && f.point.outlineWidth), elseName);
      marker.pointColor = pc !== undefined ? pc : "#3388ff";
      marker.pointSize = ps !== undefined ? ps : 8;
      if (poc !== undefined) marker.pointOutlineColor = poc;
      if (pow !== undefined) marker.pointOutlineWidth = pow;
    }
  }
  if (label) {
    marker.label = true;
    marker.labelPosition = qmlLabelPositionFromPlacement(sampleLabel && sampleLabel.placement);
    marker.labelTypography = labelTypography;
    const halo = sampleLabel && sampleLabel.halo;
    const bg = sampleLabel && sampleLabel.background;
    if (halo || bg) {
      marker.labelBackground = true;
      marker.labelBackgroundColor = qmlRgbaCss((bg && bg.fill) || (halo && halo.color) || [1, 1, 1, 1]);
      const pad = halo ? Math.max(1, Math.round((halo.widthPx || 1) + 1)) : Math.max(1, Math.round(((bg && bg.padPx && bg.padPx[0]) || 2)));
      marker.labelBackgroundPaddingHorizontal = pad;
      marker.labelBackgroundPaddingVertical = Math.max(1, Math.round(pad / 2));
    }
    if (sampleLabel && sampleLabel.placement) {
      const off = typeof sampleLabel.pixelOffsetOf === "function" ? sampleLabel.pixelOffsetOf() : [0, 0];
      if ((off && (Math.abs(off[0] || 0) > 4 || Math.abs(off[1] || 0) > 4)) || sampleLabel.placement.rotationDeg) {
        warnings.push("label offsets/rotation are approximated by Re:Earth labelPosition");
      }
    }
    const labelValue = st => st && st.expr ? st.expr : qmlFieldRef(st && st.field);
    if (label.rules) {
      marker.labelText = { expression: { conditions: label.rules.map(r => [r.cond, labelValue(r.style)]).concat([["true", "''"]]) } };
    } else if (label.style && (label.style.field || label.style.expr)) {
      marker.labelText = { expression: labelValue(label.style) };
    }
  } else {
    marker.style = marker.style || "none";
  }
  if (nullRenderer || inverted) marker.style = "none";
  applyShow(marker);

  const polyline = { clampToGround: true };
  if (nullRenderer || inverted) polyline.show = false;
  else {
    const sc = condOrVal(conds, f => (f.dd && f.dd.lineColor) || (f.line && qmlRgbaCss(f.line.color)), elseName);
    const sw = condOrVal(conds, f => (f.dd && f.dd.lineWidth) || (f.line && Math.max(1, Math.round(f.line.widthPx || 1))), elseName);
    if (sc !== undefined) {
      polyline.strokeColor = sc;
      polyline.strokeWidth = sw !== undefined ? sw : 1;
    } else {
      const oc0 = condOrVal(conds, f => (f.dd && f.dd.outlineColor) || (f.outline && qmlRgbaCss(f.outline.color)), elseName);
      const ow0 = condOrVal(conds, f => (f.dd && f.dd.outlineWidth) || (f.outline && Math.max(1, Math.round(f.outline.widthPx || 1))), elseName);
      if (oc0 !== undefined) { polyline.strokeColor = oc0; polyline.strokeWidth = ow0 !== undefined ? ow0 : 1; }
      else polyline.show = false;
    }
  }
  if (polyline.show !== false) applyShow(polyline);

  const polygon = { fill: true, stroke: false, heightReference: "clamp" };
  if (nullRenderer || inverted) polygon.fill = false;
  else {
    const fc = condOrVal(conds, f => (f.dd && f.dd.fillColor) || (f.fill && f.fill.hasFill && qmlRgbaCss(f.fill.color)), elseName);
    const oc = condOrVal(conds, f => (f.dd && f.dd.outlineColor) || (f.outline && qmlRgbaCss(f.outline.color)), elseName);
    const ow = condOrVal(conds, f => (f.dd && f.dd.outlineWidth) || (f.outline && Math.max(1, Math.round(f.outline.widthPx || 1))), elseName);
    if (fc !== undefined) polygon.fillColor = fc;
    else polygon.fill = false;
    if (oc !== undefined) {
      polygon.stroke = true;
      polygon.strokeColor = oc;
      polygon.strokeWidth = ow !== undefined ? ow : 1;
    }
  }
  applyShow(polygon);
  if (style.d25 && !nullRenderer && !inverted) {
    polygon.extrudedHeight = Math.max(1, Math.round(style.d25.heightM || style.d25.height || 10));
    polygon.heightReference = "relative";
    warnings.push("25dRenderer is approximated with fixed polygon extrusion in Re:Earth");
  }

  const dashWarn = [...frags.values()].some(f => (f.line && f.line.dash) || (f.outline && f.outline.dash));
  if (dashWarn) warnings.push("dash/dot line styles degrade to solid lines in Re:Earth");
  const ggWarn = [...frags.values()].some(f => f.gg) || (sampleSpec && sampleSpec.gg && sampleSpec.gg.length);
  if (ggWarn) warnings.push("GeometryGenerator output cannot be generated declaratively in Re:Earth; base geometry styling is approximate");

  const scaleRange = qmlUnionScaleRange(style);
  if (scaleRange) {
    qmlApplyScale(marker, scaleRange);
    qmlApplyScale(polyline, scaleRange);
    qmlApplyScale(polygon, scaleRange);
    if (style.ruleScales && style.ruleScales.length) warnings.push("per-rule scale ranges are approximated as one union visibility range in Re:Earth");
  }
  if (style.scaleDependent && /@|var\(/.test(String(xmlText))) {
    warnings.push("scale/data-defined QML expressions are evaluated approximately; Re:Earth cannot recompile styles per zoom");
  }

  const legend = (style.legend || []).map(e => {
    const sp = specByName.get(e.symbolName);
    const fr = sp ? qmlSpecToFrags(sp, qml, [], new Set()) : {};
    return {
      label: e.label,
      symbolName: e.symbolName,
      color: (fr.fill && fr.fill.color && qmlRgbaCss(fr.fill.color)) || (fr.line && qmlRgbaCss(fr.line.color)) || (fr.point && qmlRgbaCss(fr.point.color)) || null,
      image: fr.markerImage || null,
    };
  });
  return { marker, polyline, polygon, warnings: [...new Set(warnings)], legend };
}
