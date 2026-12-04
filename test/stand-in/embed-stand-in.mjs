// The model that stands in for gte-small in the stand-in, both in the file-search hosted functions and, named by
// FABRIK_EMBED_STAND_IN, in the fabrik command's fabrik embed and upload_file: delivery words point one way, supplier words
// a third, anything else another, each of length 1. Enough to tell meaning from words, and the same on both sides.
export function embed(text) {
  const v = new Array(384).fill(0);
  v[/supplier|northfield/i.test(text) ? 2 : /deliver|carriage|postage/i.test(text) ? 1 : 0] = 1;
  return v;
}
