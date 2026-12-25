import { createVisionHandler } from '../../server/vision-adapter.mjs';

const handler = createVisionHandler();

export default async function suggestClouds(req) {
  return handler(req);
}
