import { renderMarkdown, renderMermaid, waitForImages } from "./render";
import { assetIdsIn, loadWireAssets } from "./assets";
export interface CardOptions {
  template: "text" | "technical" | "mixed";
  color: string;
  fontSize: number;
  padding: number;
  cover: boolean;
  title: string;
}
export const defaultCardOptions: CardOptions = {
  template: "text",
  color: "#355beb",
  fontSize: 22,
  padding: 36,
  cover: true,
  title: "",
};
function cloneSlice(
  element: Element,
  start: number,
  end: number,
  length: number,
): HTMLElement {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  let offset = 0;
  const range = document.createRange();
  range.selectNodeContents(element);
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const next = offset + (n.textContent?.length ?? 0);
    if (offset < start && start <= next) range.setStart(n, start - offset);
    if (end < length && offset < end && end <= next) {
      range.setEnd(n, end - offset);
      break;
    }
    offset = next;
  }
  const clone = element.cloneNode(false) as HTMLElement;
  let contents: Node = range.cloneContents();
  // A range inside a single code/emphasis/list element omits its enclosing tags.
  let ancestor = range.commonAncestorContainer;
  if (ancestor.nodeType === Node.TEXT_NODE) ancestor = ancestor.parentNode!;
  while (ancestor !== element) {
    const wrapper = ancestor.cloneNode(false);
    wrapper.appendChild(contents);
    contents = wrapper;
    ancestor = ancestor.parentNode!;
  }
  clone.append(contents);
  return clone;
}
function splitBlock(
  block: HTMLElement,
  body: HTMLElement,
  maxHeight: number,
): HTMLElement[] {
  if (block.tagName === "TABLE") {
    const head = block.querySelector("thead");
    const rows = Array.from(block.querySelectorAll("tbody > tr"));
    const parts: HTMLElement[] = [];
    let current = document.createElement("table");
    if (head) current.append(head.cloneNode(true));
    let group = document.createElement("tbody");
    current.append(group);
    for (const row of rows) {
      group.append(row.cloneNode(true));
      body.replaceChildren(current);
      if (body.scrollHeight > maxHeight && group.children.length > 1) {
        group.lastElementChild!.remove();
        parts.push(current);
        current = document.createElement("table");
        if (head) current.append(head.cloneNode(true));
        group = document.createElement("tbody");
        group.append(row.cloneNode(true));
        current.append(group);
      }
    }
    if (group.children.length) parts.push(current);
    return parts;
  }
  const text = block.textContent ?? "";
  const length = text.length;
  if (length < 2) return [block];
  const parts: HTMLElement[] = [];
  let offset = 0;
  while (offset < length) {
    let low = offset + 1,
      high = length,
      best = offset;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      const slice = cloneSlice(block, offset, mid, length);
      body.replaceChildren(slice);
      if (body.scrollHeight <= maxHeight) {
        best = mid;
        low = mid + 1;
      } else high = mid - 1;
    }
    if (best === offset)
      throw new Error("字号或边距过大，内容无法放入图文页面。");
    // Do not split a UTF-16 surrogate pair across image pages.
    if (best < length && /[\uD800-\uDBFF]/.test(text[best - 1] ?? "")) best--;
    if (best <= offset) throw new Error("页面无法容纳当前字符。");
    parts.push(cloneSlice(block, offset, best, length));
    offset = best;
  }
  return parts;
}
export async function makeCards(
  markdown: string,
  options: CardOptions,
): Promise<Blob[]> {
  const assets = await loadWireAssets(assetIdsIn(markdown));
  const urls = new Map(assets.map((asset) => [asset.id, asset.dataUrl]));
  const scratch = document.createElement("div");
  scratch.className = "card-export-root";
  const page = () => {
    const shell = document.createElement("section");
    shell.className = `image-card template-${options.template}`;
    shell.style.setProperty("--card-accent", options.color);
    shell.style.setProperty("--card-font-size", `${options.fontSize}px`);
    shell.style.setProperty(
      "--body-height",
      `${720 - options.padding * 2 - 90}px`,
    );
    shell.style.padding = `${options.padding}px`;
    const header = document.createElement("header");
    header.textContent = options.title || "我的笔记";
    const body = document.createElement("div");
    body.className = "card-body article-prose";
    const footer = document.createElement("footer");
    shell.append(header, body, footer);
    scratch.append(shell);
    return { shell, body, footer };
  };
  const source = document.createElement("div");
  source.innerHTML = await renderMarkdown(markdown, urls);
  scratch.append(source);
  const pages: ReturnType<typeof page>[] = [];
  document.body.append(scratch);
  try {
    await renderMermaid(source);
    if (source.querySelector(".render-error"))
      throw new Error("请先修正 Mermaid 图表语法。");
    await waitForImages(source);
    const blocks = Array.from(source.children) as HTMLElement[];
    source.remove();
    if (options.cover) {
      const cover = page();
      cover.shell.classList.add("cover-card");
      const heading = document.createElement("h1");
      heading.textContent = options.title || "我的笔记";
      cover.body.append(heading);
      pages.push(cover);
    }
    let current = page();
    const maxHeight = 720 - options.padding * 2 - 90;
    for (const block of blocks) {
      current.body.append(block.cloneNode(true));
      if (current.body.scrollHeight <= maxHeight) continue;
      current.body.lastElementChild!.remove();
      if (current.body.children.length) {
        pages.push(current);
        current = page();
      }
      current.body.append(block.cloneNode(true));
      if (current.body.scrollHeight <= maxHeight) continue;
      current.body.replaceChildren();
      const pieces = splitBlock(block, current.body, maxHeight);
      current.body.replaceChildren();
      for (let i = 0; i < pieces.length; i++) {
        current.body.append(pieces[i]!);
        if (current.body.scrollHeight > maxHeight)
          throw new Error("单个图片或表格行过高，请缩小字号或拆分内容。");
        if (i < pieces.length - 1) {
          pages.push(current);
          current = page();
        }
      }
    }
    if (current.body.children.length) pages.push(current);
    else current.shell.remove();
    if (!pages.length) throw new Error("请选择要生成图片的文字。");
    const { toBlob } = await import("html-to-image");
    const result: Blob[] = [];
    for (const [index, p] of pages.entries()) {
      p.footer.textContent = `${String(index + 1).padStart(2, "0")} / ${String(pages.length).padStart(2, "0")}`;
      await waitForImages(p.shell);
      const blob = await toBlob(p.shell, {
        pixelRatio: 2,
        backgroundColor: "#ffffff",
      });
      if (!blob) throw new Error("图文生成失败");
      result.push(blob);
    }
    return result;
  } finally {
    scratch.remove();
  }
}
