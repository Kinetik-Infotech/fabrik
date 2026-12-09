// The sign-in pages' look, by the brand prod/fabrik.js gives: fabrik's or Beagle's. It runs in the head, after
// fabrik.js, so the page is drawn in the brand's colours from the start. It puts the brand's name in the title and its
// mark in the tab's icon. Once the page is read, it puts the mark in the header and the name in each element marked
// data-product. Any brand other than beagle is fabrik.
(() => {
  const beagle = window.FABRIK?.brand === "beagle";
  const product = beagle ? "Beagle" : "fabrik";
  const mark = beagle ? { href: "/paw.png", type: "image/png" } : { href: "/icon.svg", type: "image/svg+xml" };
  document.documentElement.dataset.brand = beagle ? "beagle" : "fabrik";
  document.title = document.title.replace(/\bfabrik\b/g, product);
  const icon = document.querySelector("link[rel=icon]");
  if (icon) { icon.href = mark.href; icon.type = mark.type; }
  document.addEventListener("DOMContentLoaded", () => {
    const img = document.querySelector("header img");
    if (img) img.src = mark.href;
    for (const el of document.querySelectorAll("[data-product]")) el.textContent = product;
  });
})();
