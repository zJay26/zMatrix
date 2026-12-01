import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import { db, changed, type WorkbenchDB } from "./db";
import { prepareAsset, assetIdsIn } from "./assets";
import { newArticle } from "./variants";
import type { Article, Asset } from "./model";

interface LinkNode {
  type: string;
  identifier?: string;
  url?: string;
  destination?: { start: number; end: number };
  children?: LinkNode[];
}
function walk(node: LinkNode, fn: (node: LinkNode) => void) {
  fn(node);
  for (const child of node.children ?? []) walk(child, fn);
}
// mdast exposes the decoded URL. Retain its token offsets so a matching
// filename in the alt text or title cannot be mistaken for the destination.
function rememberDestination(
  this: { stack: LinkNode[] },
  token: { start: { offset: number }; end: { offset: number } },
) {
  const node = this.stack.at(-1);
  if (node)
    node.destination = { start: token.start.offset, end: token.end.offset };
}
const parser = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .data("fromMarkdownExtensions", [
    {
      exit: {
        resourceDestination: rememberDestination,
        definitionDestination: rememberDestination,
      },
    },
  ]);
export function normalizePath(path: string): string {
  const result: string[] = [];
  for (const p of path.replaceAll("\\", "/").split("/")) {
    if (!p || p === ".") continue;
    if (p === "..") {
      if (!result.length) throw new Error("图片引用超出导入目录。");
      result.pop();
    } else result.push(p);
  }
  return result.join("/");
}
export async function importMarkdownFiles(
  files: File[],
  database: WorkbenchDB = db,
): Promise<Article[]> {
  const markdownFiles = files.filter((f) =>
    /\.(?:md|mdown|markdown)$/i.test(f.name),
  );
  if (!markdownFiles.length)
    throw new Error("请选择 Markdown 文件，或包含 Markdown 和图片的文件夹。");
  const articles: Article[] = [];
  const staged = new Map<string, Asset>();
  const preparedFiles = new Map<File, Asset>();
  const indexed = new Map<string, File | null>();
  for (const file of files) {
    const path = normalizePath(file.webkitRelativePath || file.name);
    indexed.set(path, indexed.has(path) ? null : file);
  }
  for (const file of markdownFiles) {
    let markdown = await file.text();
    if (markdown.length > 2_000_000)
      throw new Error("单篇 Markdown 内容过大。");
    const filePath = normalizePath(file.webkitRelativePath || file.name);
    const base = filePath.split("/").slice(0, -1).join("/");
    const tree = parser.parse(markdown) as LinkNode;
    const references: LinkNode[] = [];
    const imageReferences = new Set<string>();
    walk(tree, (n) => {
      if (n.type === "imageReference" && n.identifier)
        imageReferences.add(n.identifier);
    });
    walk(tree, (n) => {
      if (
        (n.type === "image" ||
          (n.type === "definition" &&
            imageReferences.delete(n.identifier ?? ""))) &&
        n.url &&
        !/^(?:https?:|data:|asset:|\/\/)/i.test(n.url)
      )
        references.push(n);
    });
    const replacements: { start: number; end: number; text: string }[] = [];
    for (const ref of references) {
      const decoded = decodeURIComponent(ref.url!);
      const target = normalizePath([base, decoded].filter(Boolean).join("/"));
      const image = indexed.has(target)
        ? indexed.get(target)
        : indexed.get(normalizePath(decoded));
      if (!image)
        throw new Error(
          `找不到配套图片「${decoded}」。请连同图片文件夹一起导入。`,
        );
      const asset = preparedFiles.get(image) ?? (await prepareAsset(image));
      preparedFiles.set(image, asset);
      staged.set(asset.id, asset);
      if (!ref.destination) throw new Error("无法定位图片引用。");
      const { start, end } = ref.destination;
      const enclosed = markdown[start] === "<";
      replacements.push({
        start: enclosed ? start + 1 : start,
        end: enclosed ? end - 1 : end,
        text: `asset://${asset.id}`,
      });
    }
    const pieces: string[] = [];
    let offset = 0;
    for (const replacement of replacements) {
      pieces.push(markdown.slice(offset, replacement.start), replacement.text);
      offset = replacement.end;
    }
    markdown = pieces.join("") + markdown.slice(offset);
    const article = newArticle(
      markdown.match(/^#\s+(.+)$/m)?.[1] ??
        file.name.replace(/\.(?:md|mdown|markdown)$/i, ""),
      markdown,
    );
    article.imageIds = assetIdsIn(markdown);
    articles.push(article);
  }
  await database.transaction(
    "rw",
    database.articles,
    database.assets,
    database.meta,
    async () => {
      for (const asset of staged.values()) {
        if (!(await database.assets.get(asset.id)))
          await database.assets.add(asset);
      }
      await database.articles.bulkAdd(articles);
      await changed(database);
    },
  );
  return articles;
}
