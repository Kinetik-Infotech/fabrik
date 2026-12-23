export function embed(text) {
  const v = new Array(384).fill(0);
  v[/supplier|northfield/i.test(text) ? 2 : /deliver|carriage|postage/i.test(text) ? 1 : 0] = 1;
  return v;
}
