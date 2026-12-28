import test from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';

test('static build copies every browser asset referenced by index',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const index=await readFile(new URL('../index.html',import.meta.url),'utf8');
  const build=pkg.scripts.build;
  assert.match(build,/rm -rf dist/,'build must remove stale deployment artifacts');
  assert.doesNotMatch(build,/openapi\.json/);
  for(const asset of ['app.js','cloud-diagrams.js','styles.css','learn-mode.css','definition-quiz.css','quiz-page.css','atlas-viewer.js','atlas-viewer.css','region-selector.js','region-selector.css']){
    assert.match(build,new RegExp(asset.replaceAll('.','\\.')),asset);
    assert.match(index,new RegExp(`\\.\\/${asset.replaceAll('.','\\.')}`),`index.html must use relative path ./${asset}`);
  }
  assert.match(build,/src\/\*\.js/);
  for(const legacy of ['quiz-page.js','definition-quiz.js','learn-mode.js','performance.js']){
    assert.doesNotMatch(index,new RegExp(legacy.replaceAll('.','\\.')),legacy);
  }
});

test('deployment is static and has no hosted atlas persistence or legacy Netlify function',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const netlify=await readFile(new URL('../netlify.toml',import.meta.url),'utf8');
  const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
  assert.deepEqual(pkg.dependencies,{});
  assert.doesNotMatch(netlify,/functions|\/api\//i);
  assert.doesNotMatch(app,/fetch\(`?\/api\//);
  assert.match(app,/importCloudPhotos/);
  await assert.rejects(
    ()=>access(new URL('../netlify/functions/suggest-clouds.mjs',import.meta.url)),
    'legacy public Netlify Function must stay retired',
  );
});

test('vision fallback keeps credentials server-side, enforces owner auth, and stores no photos on host',async()=>{
  for(const rel of ['../app.js','../index.html','../src/vision.js','../src/vision-schema.js','../src/exif.js','../src/ai-handoff.js']){
    const text=await readFile(new URL(rel,import.meta.url),'utf8');
    assert.doesNotMatch(text,/OPENAI_API_KEY/,rel);
    assert.doesNotMatch(text,/LIFEOS_OWNER_TOKEN/,rel);
    assert.doesNotMatch(text,/sk-[A-Za-z0-9]{16,}/,rel);
  }
  const handoff=await readFile(new URL('../src/ai-handoff.js',import.meta.url),'utf8');
  assert.doesNotMatch(handoff,/\bfetch\s*\(/,'ai-handoff must be pure offline metadata logic');
  assert.doesNotMatch(handoff,/fetch\(`?\/api\//,'ai-handoff must not call /api/ endpoints');
  const adapter=await readFile(new URL('../server/vision-adapter.mjs',import.meta.url),'utf8');
  const budget=await readFile(new URL('../server/vision-budget-store.mjs',import.meta.url),'utf8');
  const auth=await readFile(new URL('../server/lifeos-auth.mjs',import.meta.url),'utf8');
  assert.doesNotMatch(adapter,/netlify\/blobs|writeFile|appendFile/i,'vision-adapter must not write photos or use Blobs');
  assert.doesNotMatch(budget,/netlify\/blobs|imageDataUrl.*write|base64/i,'budget store must persist metadata only');
  assert.match(adapter,/store:\s*false/);
  assert.match(adapter,/verifyOwner\(req\)/);
  assert.match(auth,/auth_check_unavailable/);
});

test('read-only MCP contract and connector stay isolated, scoped, and free of write primitives',async()=>{
  const contract=await readFile(new URL('../src/mcp-contract.js',import.meta.url),'utf8');
  assert.doesNotMatch(contract,/\bfetch\s*\(/,'mcp-contract must be pure offline logic');
  assert.doesNotMatch(contract,/from\s+['"]node:/,'mcp-contract must stay browser-compatible with zero Node built-ins');
  assert.doesNotMatch(contract,/OPENAI_API_KEY|LIFEOS_OWNER_TOKEN|MCP_SCOPED_TOKENS_JSON/);
  assert.match(contract,/assertNoSensitiveMarkers/);

  const mcpAuth=await readFile(new URL('../server/mcp-auth.mjs',import.meta.url),'utf8');
  const mcpConnector=await readFile(new URL('../server/mcp-connector.mjs',import.meta.url),'utf8');
  for(const [label,src] of [['server/mcp-auth.mjs',mcpAuth],['server/mcp-connector.mjs',mcpConnector]]){
    assert.doesNotMatch(src,/netlify\/blobs|writeFile|appendFile|\bunlink\b|\brm\s*\(/i,`${label} must stay strictly read-only`);
    assert.match(src,/CLOUDS_READ_SCOPE/,`${label} must enforce clouds:read scope`);
  }
  assert.match(mcpConnector,/isReadOnlyTool/);
  assert.match(mcpConnector,/isSymbolicLink/);
});

test('offline classifier and multi-cloud region proposer stay pure static assets with zero network calls',async()=>{
  const offlineFiles=[
    '../src/offline-model.js',
    '../src/offline-classifier-core.js',
    '../src/offline-classifier-worker.js',
    '../src/offline-classifier.js',
    '../src/region-proposer.js',
  ];
  for(const rel of offlineFiles){
    const text=await readFile(new URL(rel,import.meta.url),'utf8');
    assert.doesNotMatch(text,/\bfetch\s*\(/,`${rel} must never call fetch`);
    assert.doesNotMatch(text,/from\s+['"]node:/,`${rel} must stay browser-compatible`);
    assert.doesNotMatch(text,/OPENAI_API_KEY|LIFEOS_OWNER_TOKEN|sk-[A-Za-z0-9]{16,}/,`${rel} must not contain secrets`);
  }
  const sw=await readFile(new URL('../sw.js',import.meta.url),'utf8');
  for(const asset of ['offline-model.js','offline-classifier-core.js','offline-classifier-worker.js','offline-classifier.js','region-proposer.js']){
    assert.match(sw,new RegExp(asset.replaceAll('.','\\.')),`sw.js must cache ${asset} for offline use`);
  }
});
