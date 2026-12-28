import test from 'node:test';
import assert from 'node:assert/strict';
import { LEVEL_ONE } from '../src/taxonomy.js';
import { CROP_SAMPLE_SIZE, classifyCropImageData, extractCropFeatures } from '../src/offline-classifier-core.js';
import { FRAME_SAMPLE_HEIGHT, FRAME_SAMPLE_WIDTH, computeRegionIoU, isDuplicateDetection, proposeCloudRegions } from '../src/region-proposer.js';
import { buildSyntheticCropFixture, buildSyntheticScene } from '../scripts/run-offline-classifier-benchmark.mjs';

test('offline classifier extracts normalized sky, cloud, and non-sky features', () => {
  const sky = buildSyntheticCropFixture('clear_sky');
  const skyFeat = extractCropFeatures(sky.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, sky.context);
  assert.ok(skyFeat.blueSkyRatio > 0.9, `expected high blueSkyRatio, got ${skyFeat.blueSkyRatio}`);
  assert.ok(skyFeat.cloudPixelRatio < 0.05);

  const ground = buildSyntheticCropFixture('buildings_ground');
  const gFeat = extractCropFeatures(ground.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, ground.context);
  assert.ok(gFeat.nonSkyRatio > 0.85, `expected high nonSkyRatio, got ${gFeat.nonSkyRatio}`);
});

test('offline classifier identifies all 10 Level-1 synthetic genera with valid alternatives', () => {
  for (const genus of LEVEL_ONE) {
    const fx = buildSyntheticCropFixture(genus.id);
    const res = classifyCropImageData(fx.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, fx.context);
    assert.equal(res.status, 'suggested', `${genus.id} expected suggested, got ${res.status} (${res.cloudTypeId}, conf=${res.confidence})`);
    assert.equal(res.cloudTypeId, genus.id, `${genus.id} misclassified as ${res.cloudTypeId}`);
    assert.ok(res.confidence >= 0.44 && res.confidence <= 1);
    assert.ok(Array.isArray(res.alternatives) && res.alternatives.length >= 1);
    assert.ok(!res.alternatives.includes(res.cloudTypeId));
  }
});

test('offline classifier returns explicit no_cloud or uncertain fallback on non-clouds and glare', () => {
  const clear = buildSyntheticCropFixture('clear_sky');
  const clearRes = classifyCropImageData(clear.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, clear.context);
  assert.equal(clearRes.status, 'no_cloud');
  assert.equal(clearRes.cloudTypeId, 'no_cloud');

  const ground = buildSyntheticCropFixture('buildings_ground');
  const groundRes = classifyCropImageData(ground.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, ground.context);
  assert.equal(groundRes.status, 'no_cloud');
  assert.equal(groundRes.cloudTypeId, 'no_cloud');

  const glare = buildSyntheticCropFixture('overexposed_glare');
  const glareRes = classifyCropImageData(glare.rgba, CROP_SAMPLE_SIZE, CROP_SAMPLE_SIZE, glare.context);
  assert.equal(glareRes.status, 'uncertain');
  assert.equal(glareRes.cloudTypeId, 'unknown');
  assert.ok(glareRes.alternatives.length >= 1);
});

test('multi-cloud region proposer handles clear sky, uniform overcast, single cloud, horizon, and multi-genus scenes', () => {
  const clear = proposeCloudRegions(buildSyntheticScene('clear_sky'), FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
  assert.equal(clear.status, 'no_clouds');
  assert.equal(clear.proposals.length, 0);

  const overcast = proposeCloudRegions(buildSyntheticScene('uniform_overcast'), FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
  assert.equal(overcast.status, 'suggested');
  assert.equal(overcast.stats.uniformOvercast, true);
  assert.equal(overcast.proposals.length, 1);

  const single = proposeCloudRegions(buildSyntheticScene('single_cloud'), FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
  assert.equal(single.status, 'suggested');
  assert.equal(single.proposals.length, 1);
  assert.equal(single.proposals[0].source, 'offline-local');

  const multi = proposeCloudRegions(buildSyntheticScene('multi_genus_horizon'), FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
  assert.equal(multi.status, 'suggested');
  assert.ok(multi.proposals.length >= 2, `expected >=2 regions, got ${multi.proposals.length}`);
  for (const prop of multi.proposals) {
    assert.ok(prop.region.y + prop.region.height <= 0.88, `horizon/building band should be excluded: ${JSON.stringify(prop.region)}`);
  }

  const three = proposeCloudRegions(buildSyntheticScene('three_clouds'), FRAME_SAMPLE_WIDTH, FRAME_SAMPLE_HEIGHT);
  assert.equal(three.proposals.length, 3);
  for (let i = 0; i < three.proposals.length; i++) {
    for (let j = i + 1; j < three.proposals.length; j++) {
      assert.ok(computeRegionIoU(three.proposals[i].region, three.proposals[j].region) < 0.55);
    }
  }
});

test('isDuplicateDetection prevents duplicate catches on overlapping regions', () => {
  const existing = [
    { status: 'confirmed', cloudTypeId: 'cumulus', region: { type: 'rect', x: 0.2, y: 0.2, width: 0.3, height: 0.25 } },
    { status: 'rejected', cloudTypeId: 'stratus', region: { type: 'rect', x: 0.6, y: 0.6, width: 0.3, height: 0.25 } },
  ];
  assert.equal(isDuplicateDetection({ type: 'rect', x: 0.21, y: 0.21, width: 0.29, height: 0.24 }, 'cumulus', existing), true);
  assert.equal(isDuplicateDetection({ type: 'rect', x: 0.61, y: 0.61, width: 0.29, height: 0.24 }, 'stratus', existing), false);
  assert.equal(isDuplicateDetection({ type: 'rect', x: 0.05, y: 0.05, width: 0.15, height: 0.15 }, 'cirrus', existing), false);
});
