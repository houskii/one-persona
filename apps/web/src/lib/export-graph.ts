/** Serialize the visible diagram without session URLs or executable content. */
export async function exportGraph(root: HTMLElement | null, format: "SVG" | "HTML" | "PNG") {
  const source = root?.querySelector("svg.graph-svg");
  if (!(source instanceof SVGSVGElement)) throw Error("empty graph");
  const svg = source.cloneNode(true) as SVGSVGElement;
  const {width, height} = source.viewBox.baseVal;
  svg.setAttribute("width", String(width));
  svg.setAttribute("height", String(height));
  const children = source.querySelectorAll("*");
  svg.querySelectorAll("*").forEach((el, i) => {
    const style = getComputedStyle(children[i]!);
    for (const key of ["fill","stroke","stroke-width","stroke-dasharray","font-size","font-family","font-weight","text-anchor","opacity"]) {
      const value = style.getPropertyValue(key);
      if (value && !value.includes("url(")) el.setAttribute(key, value);
    }
  });
  await Promise.all([...svg.querySelectorAll("image")].map(async el => {
    try {
      const url = el.getAttribute("href") ?? "";
      if (!url.startsWith("/api/v1/avatar?key=")) throw Error();
      const response = await fetch(url);
      const blob = await response.blob();
      if (!response.ok || !/^image\/(png|jpeg|webp|gif)$/.test(blob.type)) throw Error();
      const reader = new FileReader();
      await new Promise<void>((resolve,reject) => {
        reader.onload = () => { el.setAttribute("href", String(reader.result)); resolve(); };
        reader.onerror = reject;
        reader.readAsDataURL(blob);
      });
    } catch { el.remove(); }
  }));
  const xml = new XMLSerializer().serializeToString(svg);
  let file = new Blob([xml], { type: "image/svg+xml" });
  if (format === "HTML") file = new Blob(['<!doctype html><meta charset="utf-8"><title>聚类关系图</title>',xml], {type:"text/html"});
  if (format === "PNG") {
    const img = new Image();
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(xml);
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = Math.min(4096, width*2);
    canvas.height = Math.min(4096, height*2);
    canvas.getContext("2d")!.drawImage(img, 0,0,canvas.width,canvas.height);
    file = await new Promise<Blob>((resolve,reject) => canvas.toBlob(b => b ? resolve(b) : reject()));
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(file);
  link.download = "聚类关系图." + format.toLowerCase();
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}
