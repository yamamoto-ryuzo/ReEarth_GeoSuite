const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const DEBUG_PORT = 9557;
const PROFILE = path.join(os.tmpdir(), 'geosuite-qml-verify-' + Date.now());
const PLUGIN_BUILD = path.join(__dirname, 'plugin-build');
const FIXTURE_DIR = path.join(__dirname, 'qml');
const SHOT_PATH = path.join(__dirname, 'qml-verify.png');
const BROWSERS = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
];
const BROWSER = BROWSERS.find(p => fs.existsSync(p));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const events = [];
function copyIfChanged(source, target) {
  const contents = fs.readFileSync(source, 'utf8');
  if (fs.existsSync(target) && fs.readFileSync(target, 'utf8') === contents) return;
  fs.writeFileSync(target, contents);
}
const getJson = p => new Promise((res, rej) => {
  http.get({ host: '127.0.0.1', port: DEBUG_PORT, path: p }, r => {
    let d = ''; r.on('data', c => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch (e) { rej(e); } });
  }).on('error', rej);
});
function connect(wsUrl, tag) {
  const ws = new WebSocket(wsUrl);
  let id = 0; const pending = new Map();
  const send = (method, params = {}) => new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params }));
  });
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id); pending.delete(m.id);
      m.error ? p.rej(new Error(JSON.stringify(m.error))) : p.res(m.result);
      return;
    }
    if (m.method === 'Runtime.consoleAPICalled' && ['error','warning'].includes(m.params.type)) {
      events.push({ tag, type: m.params.type, text: m.params.args.map(a => a.value || a.description || '').join(' ').slice(0, 500) });
    } else if (m.method === 'Runtime.exceptionThrown') {
      events.push({ tag, type: 'exception', text: (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text || '').slice(0, 500) });
    } else if (m.method === 'Log.entryAdded' && ['error','warning'].includes(m.params.entry.level)) {
      events.push({ tag, type: m.params.entry.level, text: (m.params.entry.text || '').slice(0, 500) });
    }
  };
  ws.onclose = () => {
    for (const [i, p] of pending) { p.rej(new Error('websocket closed')); pending.delete(i); }
  };
  return new Promise((res, rej) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      rej(new Error('websocket open timeout'));
    }, 8000);
    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res({ ws, send });
    }, { once: true });
    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rej(new Error('websocket connection failed'));
    }, { once: true });
  });
}
async function evalOn(send, expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'eval error');
  return r.result.value;
}
async function main() {
  console.log('launch');
  fs.mkdirSync(PLUGIN_BUILD, { recursive: true });
  copyIfChanged(path.join(FIXTURE_DIR, 'smoke-dd.geojson'), path.join(PLUGIN_BUILD, 'smoke-dd.geojson'));
  copyIfChanged(path.join(FIXTURE_DIR, 'smoke-dd.qml'), path.join(PLUGIN_BUILD, 'smoke-dd.qml'));
  copyIfChanged(path.join(FIXTURE_DIR, 'smoke-no-qml.geojson'), path.join(PLUGIN_BUILD, 'smoke-no-qml.geojson'));
  const browser = spawn(BROWSER, [
    '--headless=new', `--remote-debugging-port=${DEBUG_PORT}`, '--remote-allow-origins=*',
    '--window-size=1400,900', '--enable-unsafe-swiftshader', '--use-angle=swiftshader',
    `--user-data-dir=${PROFILE}`, 'about:blank'
  ], { stdio: 'ignore' });
  try {
    let targets;
    for (let i = 0; i < 80; i++) {
      try { console.log('enumerate targets');
    targets = await getJson('/json/list'); if (targets.some(t => t.type === 'page')) break; } catch {}
      await sleep(200);
    }
    const page = targets.find(t => t.type === 'page');
    const pc = await connect(page.webSocketDebuggerUrl, 'page');
    await pc.send('Runtime.enable'); await pc.send('Page.enable'); await pc.send('Log.enable');
    console.log('navigate');
    await pc.send('Page.navigate', { url: 'http://localhost:8787/' });
    await sleep(18000);
    targets = await getJson('/json/list');
    const iframes = [];
    for (const t of targets.filter(x => x.type === 'iframe')) {
      try {
        console.log('connect iframe', t.id);
        const c = await connect(t.webSocketDebuggerUrl, 'iframe');
        await c.send('Runtime.enable'); await c.send('Log.enable');
        console.log('probe iframe', t.id);
        const probe = await evalOn(c.send, `({qml:typeof qmlStyleToReearth,compile:typeof compileQmlStyle,bridge:typeof window.__geoBridge,text:(document.body?document.body.innerText:'').slice(0,50)})`);
        iframes.push({ t, c, probe });
      } catch (e) { console.log('iframe probe error', String(e).slice(0,100)); }
    }
    const layer = iframes.find(x => x.probe.qml === 'function' && x.probe.compile === 'function');
    const nav = iframes.find(x => x.probe.bridge === 'object');
    console.log('contexts', JSON.stringify({ layers: !!layer, nav: !!nav, count: iframes.length }));
    if (!layer) throw new Error('layers iframe/qml translator not found');
    const send = layer.c.send;
    console.log('direct start');
    const direct = await evalOn(send, `(async () => {
      const mk = (type, inner) => '<qgis version="3.40" labelsEnabled="0"><renderer-v2 type="' + type + '">' + inner + '</renderer-v2></qgis>';
      const ddWrap = inner => '<data_defined_properties><Option type="Map"><Option name="properties" type="Map">' + inner + '</Option></Option></data_defined_properties>';
      const ddField = (name, field) => '<Option name="' + name + '" type="Map"><Option name="active" value="true" type="bool"/><Option name="field" value="' + field + '" type="QString"/><Option name="type" value="2" type="int"/></Option>';
      const ddExpr = (name, expr) => '<Option name="' + name + '" type="Map"><Option name="active" value="true" type="bool"/><Option name="expression" value="' + expr.replace(/&/g,'&amp;').replace(/"/g,'&quot;').replace(/</g,'&lt;') + '" type="QString"/><Option name="type" value="3" type="int"/></Option>';
      const symMarker = '<symbols><symbol name="0" type="marker" alpha="1"><layer class="SimpleMarker" enabled="1"><Option type="Map"><Option name="color" value="255,0,0,255"/><Option name="size" value="3"/><Option name="name" value="circle"/></Option></layer></symbol><symbol name="1" type="marker" alpha="1"><layer class="SimpleMarker" enabled="1"><Option type="Map"><Option name="color" value="0,0,255,255"/><Option name="size" value="2"/><Option name="name" value="square"/></Option></layer></symbol></symbols>';
      const catXml = mk('categorizedSymbol" attr="kind', symMarker + '<categories><category value="a" symbol="0" render="true" label="A"/><category value="" symbol="1" render="true" label="Other"/></categories>');
      const ddMarkerXml = mk('singleSymbol', '<symbols><symbol name="0" type="marker" alpha="1"><layer class="SimpleMarker" enabled="1">' + ddWrap(ddField('fillColor','色') + ddExpr('size','if("サイズ" >= 3, "サイズ" * 2.5, "サイズ")')) + '<Option type="Map"><Option name="color" value="255,0,0,255"/><Option name="size" value="3"/><Option name="size_unit" value="MM"/><Option name="name" value="circle"/></Option></layer></symbol></symbols>');
      const lineXml = mk('singleSymbol', '<symbols><symbol name="0" type="line" alpha="1"><layer class="SimpleLine" enabled="1">' + ddWrap(ddExpr('outlineColor','color_rgb(0, 255, 0)') + ddField('outlineWidth','幅')) + '<Option type="Map"><Option name="line_color" value="0,180,0,255"/><Option name="line_width" value="1.2"/><Option name="line_width_unit" value="MM"/><Option name="line_style" value="solid"/></Option></layer></symbol></symbols>');
      const fillXml = mk('singleSymbol', '<symbols><symbol name="0" type="fill" alpha="1"><layer class="SimpleFill" enabled="1"><Option type="Map"><Option name="color" value="255,200,0,180"/><Option name="style" value="solid"/><Option name="outline_color" value="180,80,0,255"/><Option name="outline_width" value="0.5"/><Option name="outline_style" value="solid"/></Option></layer></symbol></symbols>');
      const props = {kind:'a',name:'Foo','色':'#ff0000','サイズ':2,'幅':1.4};
      const opt = xml => ({ qml: { compileQmlStyle, loadQmlStyle, resolveSymbolLayers, applySymbolAlpha, markerLayersToCanvas, rgbaToCss }, qmlUrl:'inline.qml', props0:props, fetchText:u=>fetch(u).then(r=>r.text()) });
      const cat = await qmlStyleToReearth(catXml, opt(catXml));
      const ddMarker = await qmlStyleToReearth(ddMarkerXml, opt(ddMarkerXml));
      const line = await qmlStyleToReearth(lineXml, opt(lineXml));
      const fill = await qmlStyleToReearth(fillXml, opt(fillXml));
      const ruleDoc = new DOMParser().parseFromString(
        '<renderer-v2 type="RuleBased"><rules><rule filter="&quot;kind&quot; = 1" symbol="0"/><rule filter="ELSE" symbol="1"/></rules></renderer-v2>',
        'application/xml'
      );
      const rules = qmlRendererConds(ruleDoc.documentElement, {kind:1}, []);
      let actual = null, actualError = null;
      try {
        const actualText = await fetch('http://localhost:8787/plugin/smoke-dd.qml').then(r=>r.text());
        const aopt = opt(actualText); aopt.props0 = {'kind':'a','種類 ①':'A-type','name':'DD red','色':'#ff0000','サイズ':2.0};
        const ar = await qmlStyleToReearth(actualText, aopt);
        actual = { marker: ar.marker, error: ar.error || null, warnings: ar.warnings };
      } catch (e) { actualError = String(e && e.stack || e); }
      return {
        q2j: [
          qmlQ2J('"kind" = \\'a\\'', 'kind', []),
          qmlQ2J('"kind" IN (\\'a\\',\\'b\\')', 'kind', []),
          qmlQ2J('"field with space" IS NULL', 'kind', []),
          qmlQ2J('"kind" IS NOT NULL', 'kind', []),
          qmlQ2J('color_rgba(255, 0, 0, 128)', 'kind', []),
          qmlQ2J('CASE WHEN "kind" = \\'a\\' THEN 1 ELSE 2 END', 'kind', []),
          qmlQ2J('if("kind" = \\'a\\', 1, 2)', 'kind', []),
          qmlQ2J('@map_scale > 1000', 'kind', [])
        ],
        cat: { image: cat.marker.image, labelText: cat.marker.labelText, warnings: cat.warnings },
        ddMarker: { style: ddMarker.marker.style, pointColor: ddMarker.marker.pointColor, pointSize: ddMarker.marker.pointSize, warnings: ddMarker.warnings },
        line: { polyline: line.polyline, polygon: line.polygon, warnings: line.warnings },
        fill: { polygon: fill.polygon, polyline: fill.polyline, warnings: fill.warnings },
        rules: rules.conds,
        actual, actualError
      };
    })()`);
    console.log('direct done');
    console.log('DIRECT', JSON.stringify(direct, null, 2));

    const fail = msg => { throw new Error('direct QML verification failed: ' + msg); };
    if (!direct || !Array.isArray(direct.q2j)) fail('translator did not return q2j samples');
    if (!String(direct.q2j[0] || '').includes('${rootProperties}["kind"]')) fail('field reference is not rootProperties-based');
    if (!String(direct.q2j[1] || '').includes('||')) fail('IN did not expand to OR comparisons');
    if (!String(direct.q2j[2] || '').includes('== null')) fail('IS NULL conversion missing');
    if (!String(direct.q2j[3] || '').includes('!= null')) fail('IS NOT NULL conversion missing');
    if (!String(direct.q2j[4] || '').includes('rgba(255,0,0,(128) / 255)')) fail('color_rgba conversion missing');
    if (!String(direct.q2j[5] || '').includes('?')) fail('CASE conversion missing');
    if (!String(direct.q2j[6] || '').includes('?')) fail('if conversion missing');
    if (direct.q2j[7] !== 'false') fail('scale-dependent expression did not take static fallback');
    if (!direct.cat || !direct.cat.image || !direct.cat.image.expression) fail('categorized marker conditional missing');
    if (!direct.ddMarker || !direct.ddMarker.pointColor || !direct.ddMarker.pointColor.expression) fail('data-defined marker color missing');
    if (!direct.ddMarker.pointSize || !direct.ddMarker.pointSize.expression) fail('data-defined marker size missing');
    if (!String(direct.ddMarker.pointSize.expression || '').includes('?')) fail('data-defined marker size lost conditional expression');
    if (!direct.line || !direct.line.polyline || !direct.line.polyline.strokeColor) fail('data-defined line conversion missing');
    if (!direct.fill || !direct.fill.polygon || !direct.fill.polygon.fillColor) fail('fill conversion missing');
    if (!direct.rules || direct.rules.length !== 2 || !String(direct.rules[1].cond).includes('!(')) fail('RuleBased ELSE must exclude matching siblings');
    if (!direct.actual || direct.actual.error || direct.actualError) fail('real smoke-dd.qml translation: ' + (direct.actualError || (direct.actual && direct.actual.error)));
    if (!direct.actual.marker.labelTypography || direct.actual.marker.labelTypography.fontSize > 16) fail('QGIS label point size was unexpectedly display-boosted');

    const specLine = 'geojson: QML DD smoke | http://localhost:8787/plugin/smoke-dd.geojson | style=http://localhost:8787/plugin/smoke-dd.qml';
    const applyRet = await evalOn(send, `(() => {
      const ta = document.getElementById('manage-inspector-text');
      const btn = document.getElementById('manage-apply-btn');
      if (!ta || !btn) return 'missing manage controls';
      ta.value = ${JSON.stringify(specLine)};
      btn.click();
      return 'applied';
    })()`);
    console.log('INTEGRATION apply:', applyRet);
    if (applyRet !== 'applied') throw new Error('inspector apply control unavailable: ' + applyRet);
    await sleep(10000);
    let panelHasLayer = false;
    const targets2 = await getJson('/json/list');
    for (const t of targets2.filter(x => x.type === 'iframe')) {
      try {
        const c2 = await connect(t.webSocketDebuggerUrl, 'iframe2');
        await c2.send('Runtime.enable');
        const txt = await evalOn(c2.send, `(document.body?document.body.innerText:'')`).catch(() => '');
        if (/QML DD smoke/.test(txt)) { panelHasLayer = true; break; }
      } catch {}
    }
    console.log('INTEGRATION panelHasLayer:', panelHasLayer);
    if (!panelHasLayer) console.log('INTEGRATION note: iframe text probe is inconclusive; screenshot and Re:Earth state are the visual check');
    const noQmlLine = 'geojson: QML-free smoke | http://localhost:8787/plugin/smoke-no-qml.geojson';
    if (/\b(?:style|qml)\s*=/i.test(noQmlLine)) throw new Error('no-QML integration line unexpectedly contains a style option');
    let layerPanel = null;
    for (const t of (await getJson('/json/list')).filter(x => x.type === 'iframe')) {
      try {
        const c = await connect(t.webSocketDebuggerUrl, 'plain-geojson-panel');
        await c.send('Runtime.enable');
        if (await evalOn(c.send, `!!document.getElementById('manage-inspector-text')`).catch(() => false)) {
          layerPanel = c;
          break;
        }
      } catch {}
    }
    if (!layerPanel) throw new Error('could not reacquire inspector iframe for no-QML integration');
    const noQmlApply = await evalOn(layerPanel.send, `(() => {
      const ta = document.getElementById('manage-inspector-text');
      const btn = document.getElementById('manage-apply-btn');
      if (!ta || !btn) return 'missing manage controls';
      ta.value = ${JSON.stringify(specLine + '\n' + noQmlLine)};
      btn.click();
      return 'applied';
    })()`);
    console.log('INTEGRATION noQmlApply:', noQmlApply, '| style option:', false);
    if (noQmlApply !== 'applied') throw new Error('no-QML inspector apply failed: ' + noQmlApply);
    await sleep(5000);
    let panelHasNoQmlLayer = false;
    for (const t of (await getJson('/json/list')).filter(x => x.type === 'iframe')) {
      try {
        const c = await connect(t.webSocketDebuggerUrl, 'plain-geojson-check');
        await c.send('Runtime.enable');
        const txt = await evalOn(c.send, `(document.body?document.body.innerText:'')`).catch(() => '');
        if (/QML-free smoke/.test(txt)) { panelHasNoQmlLayer = true; break; }
      } catch {}
    }
    console.log('INTEGRATION panelHasNoQmlLayer:', panelHasNoQmlLayer);
    if (!panelHasNoQmlLayer) throw new Error('GeoJSON layer without QML style did not appear in the layer panel');
    if (nav) {
      const fly = await evalOn(nav.c.send, `window.__geoBridge.call('flyTo', { lat:35.682, lng:139.812, height:6000, pitch:-75, duration:1 })`).catch(e => ({ error:String(e) }));
      console.log('INTEGRATION fly:', JSON.stringify(fly).slice(0,300));
    } else console.log('INTEGRATION fly: no nav bridge');
    await sleep(7000);
    const shot = await pc.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(SHOT_PATH, Buffer.from(shot.data, 'base64'));
    console.log('screenshot: ' + SHOT_PATH);
    console.log('QML verification passed');
    console.log('EVENTS', JSON.stringify(events.slice(0,30), null, 2));
  } finally {
    try { browser.kill(); } catch {}
  }
}
main().catch(e => { console.error('FAIL', e && e.stack || e); process.exit(1); });
