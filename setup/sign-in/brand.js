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
