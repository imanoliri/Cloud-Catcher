import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';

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

test('deployment is static and has no hosted atlas persistence',async()=>{
  const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
  const netlify=await readFile(new URL('../netlify.toml',import.meta.url),'utf8');
  const app=await readFile(new URL('../app.js',import.meta.url),'utf8');
  assert.deepEqual(pkg.dependencies,{});
  assert.doesNotMatch(netlify,/functions|\/api\//i);
  assert.doesNotMatch(app,/fetch\(`?\/api\//);
  assert.match(app,/importCloudPhotos/);
});

test('vision pilot keeps credentials server-side and stores no photos on host',async()=>{
  for(const rel of ['../app.js','../index.html','../src/vision.js','../src/vision-schema.js','../src/exif.js','../src/ai-handoff.js']){
    const text=await readFile(new URL(rel,import.meta.url),'utf8');
    assert.doesNotMatch(text,/OPENAI_API_KEY/,rel);
    assert.doesNotMatch(text,/sk-[A-Za-z0-9]{16,}/,rel);
  }
  const handoff=await readFile(new URL('../src/ai-handoff.js',import.meta.url),'utf8');
  assert.doesNotMatch(handoff,/\bfetch\s*\(/,'ai-handoff must be pure offline metadata logic');
  assert.doesNotMatch(handoff,/fetch\(`?\/api\//,'ai-handoff must not call /api/ endpoints');
  const adapter=await readFile(new URL('../server/vision-adapter.mjs',import.meta.url),'utf8');
  const fn=await readFile(new URL('../netlify/functions/suggest-clouds.mjs',import.meta.url),'utf8');
  for(const [name,text] of [['vision-adapter',adapter],['suggest-clouds',fn]]){
    assert.doesNotMatch(text,/netlify\/blobs|writeFile|appendFile/i,name);
  }
  assert.match(adapter,/store:\s*false/);
});
