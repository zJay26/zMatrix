import { unzipSync, strToU8, strFromU8 } from "fflate";
import { zipFiles } from "./archive";
import { z } from "zod";
import { db, changed, getMeta, type WorkbenchDB } from "./db";
import {
  channelIds,
  taskStates,
  type Asset,
  type WireAsset,
  uid,
} from "./model";
import { sha256 } from "./variants";
import { hasRemoteActivity, recoverTask } from "./tasks";
import type { Table } from "dexie";
import { assetIdsIn, wireAsset } from "./assets";
import { channelFor } from "../platforms/catalog";
import { sanitizePreparedHtml } from "./sanitize";

const text = z.string();
const MAX_BACKUP_BYTES = 200 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;
const timestamp = z.number().finite().nonnegative();
const id = z.string().min(1);
const channel = z.enum(channelIds);
const content = {
  title: text,
  markdown: text,
  imageIds: z.array(text.regex(/^[a-f0-9]{64}$/)),
};
const metadata = z.object({
  tags: z.array(text),
  category: text,
  summary: text,
  coverId: text.optional(),
});
const snapshot = z.object({
  ...content,
  articleId: id,
  revision: z.number().int().positive(),
  channel,
  metadata,
  createdAt: timestamp,
  fingerprint: id,
});
const schema = z.object({
  format: z.literal("tonggao-backup"),
  version: z.literal(1),
  createdAt: timestamp,
  articles: z.array(
    z.object({
      ...content,
      id,
      revision: z.number().int().positive(),
      createdAt: timestamp,
      updatedAt: timestamp,
      archived: z.boolean(),
      trashedAt: timestamp.optional(),
      defaults: z
        .object({
          tags: z.array(text),
          summary: text,
          coverId: text.optional(),
        })
        .optional(),
    }),
  ),
  variants: z.array(
    z.object({
      id,
      articleId: id,
      channel,
      baseRevision: z.number(),
      overrides: z.object(content).partial(),
      metadata,
      updatedAt: timestamp,
    }),
  ),
  assets: z.array(
    z.object({
      id: text.regex(/^[a-f0-9]{64}$/),
      name: text,
      type: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
      createdAt: timestamp,
      protectedUntil: timestamp.optional(),
    }),
  ),
  posts: z.array(
    z.object({
      id,
      articleId: id.optional(),
      channel,
      remoteId: id,
      url: text.url(),
      editorUrl: text.url().optional(),
      title: text,
      status: z.enum(["draft_saved", "submitted", "reviewing", "published"]),
      snapshot: snapshot.optional(),
      registeredAt: timestamp,
      updatedAt: timestamp,
    }),
  ),
  tasks: z.array(
    z.object({
      id,
      batchId: id,
      channel,
      mode: z.enum(["fill", "draft", "publish"]),
      snapshot,
      prepared: z.object({
        markdown: text,
        html: text,
        text,
        assets: z.array(
          z.object({ id, name: text, type: text, dataUrl: text }),
        ),
        warnings: z.array(text),
      }),
      state: z.enum(taskStates),
      step: text,
      createdAt: timestamp,
      updatedAt: timestamp,
      tabId: z.number().optional(),
      editorUrl: text.optional(),
      remoteUrl: text.optional(),
      remoteId: text.optional(),
      error: text.optional(),
      owner: text.optional(),
      account: text.optional(),
      events: z.array(z.object({ at: timestamp, message: text })),
    }),
  ),
  taskReceipts: z
    .array(
      z.object({
        id,
        channel,
        mode: z.enum(["fill", "draft", "publish"]),
        fingerprint: id,
        recordedAt: timestamp,
      }),
    )
    .default([]),
  metrics: z.array(
    z.object({
      postId: id,
      values: z.array(
        z.object({
          key: text,
          label: text,
          value: z.number().finite().nonnegative(),
          raw: text,
        }),
      ),
      sourceUrl: text,
      collectedAt: timestamp,
      lastAttemptAt: timestamp,
      error: text.optional(),
    }),
  ),
  comments: z.array(
    z.object({
      id,
      postId: id,
      remoteId: id,
      parentId: text.optional(),
      author: text,
      body: text,
      publishedAt: text,
      url: text,
      collectedAt: timestamp,
      readAt: timestamp.optional(),
    }),
  ),
  commentSync: z.array(
    z.object({
      postId: id,
      sourceUrl: text,
      collectedAt: timestamp,
      lastAttemptAt: timestamp,
      cursor: text.optional(),
      scope: text,
      complete: z.boolean(),
      error: text.optional(),
    }),
  ),
});
export async function exportBackup(
  database: WorkbenchDB = db,
  onSnapshot?: (changedAt: number) => void,
): Promise<Blob> {
  const records = await database.transaction(
    "r",
    database.tables,
    async () => ({
      articles: await database.articles.toArray(),
      variants: await database.variants.toArray(),
      assets: await database.assets.toArray(),
      posts: await database.posts.toArray(),
      tasks: await database.tasks.toArray(),
      taskReceipts: await database.taskReceipts.toArray(),
      metrics: await database.metrics.toArray(),
      comments: await database.comments.toArray(),
      commentSync: await database.commentSync.toArray(),
      changedAt: Number((await database.meta.get("dataChangedAt"))?.value ?? 0),
    }),
  );
  onSnapshot?.(records.changedAt);
  const files: Record<string, Uint8Array> = {};
  files["manifest.json"] = strToU8(
    JSON.stringify({
      format: "tonggao-backup",
      version: 1,
      createdAt: Date.now(),
      ...records,
      assets: records.assets.map(({ blob, ...asset }) => asset),
      // Every v1 reader rebuilds wire assets from their checked image files.
      // Keep the v1 string field without repeating the image in every task.
      tasks: records.tasks.map((task) => ({
        ...task,
        prepared: {
          ...task.prepared,
          assets: task.prepared.assets.map((asset) => ({
            ...asset,
            dataUrl: "",
          })),
        },
      })),
    }),
  );
  const size = records.assets.reduce(
    (total, asset) => total + asset.blob.size,
    files["manifest.json"].length,
  );
  if (size > MAX_UNPACKED_BYTES)
    throw new Error(
      "备份内容超过当前恢复器的 512 MB 限制，请先导出稿件或清理不需要的素材与任务。",
    );
  for (const asset of records.assets)
    files[`assets/${asset.id}`] = new Uint8Array(
      await asset.blob.arrayBuffer(),
    );
  const backup = await zipFiles(files);
  if (backup.size > MAX_BACKUP_BYTES)
    throw new Error(
      "压缩后的备份超过当前恢复器的 200 MB 限制，请先导出稿件或清理不需要的素材与任务。",
    );
  return backup;
}
export async function inspectBackup(blob: Blob) {
  if (blob.size > MAX_BACKUP_BYTES)
    throw new Error("备份文件超过 200 MB，当前恢复器不接受该大小。");
  let size = 0;
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), {
    filter: (entry) => {
      size += entry.originalSize;
      if (size > MAX_UNPACKED_BYTES)
        throw new Error("备份解压后超过安全容量限制。");
      return (
        entry.name === "manifest.json" ||
        /^assets\/[a-f0-9]{64}$/.test(entry.name)
      );
    },
  });
  if (!files["manifest.json"])
    throw new Error("不是有效的 zMatrix 备份：缺少 manifest.json。");
  const parsed = schema.safeParse(
    JSON.parse(strFromU8(files["manifest.json"])),
  );
  if (!parsed.success)
    throw new Error("备份结构不合法或版本不受支持，现有数据没有修改。");
  const data = parsed.data;
  const assets: Asset[] = [];
  const byId = new Map<string, Asset>();
  for (const asset of data.assets) {
    const bytes = files[`assets/${asset.id}`];
    if (!bytes || (await sha256(bytes.slice().buffer)) !== asset.id)
      throw new Error(`素材损坏或缺失：${asset.name}`);
    const stored = {
      ...asset,
      blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: asset.type }),
    };
    assets.push(stored);
    byId.set(asset.id, stored);
  }
  const referenced = [
    ...data.articles.flatMap((a) => [
      ...a.imageIds,
      ...(a.defaults?.coverId ? [a.defaults.coverId] : []),
    ]),
    ...data.variants.flatMap((v) => [
      ...(v.overrides.imageIds ?? []),
      ...(v.metadata.coverId ? [v.metadata.coverId] : []),
    ]),
    ...data.articles.flatMap((a) => assetIdsIn(a.markdown)),
    ...data.variants.flatMap((v) => assetIdsIn(v.overrides.markdown ?? "")),
    ...data.tasks.flatMap((t) => [
      ...t.snapshot.imageIds,
      ...assetIdsIn(t.snapshot.markdown),
      ...assetIdsIn(t.prepared.markdown),
      ...(t.snapshot.metadata.coverId ? [t.snapshot.metadata.coverId] : []),
      ...t.prepared.assets.map((a) => a.id),
    ]),
    ...data.posts.flatMap((p) =>
      p.snapshot
        ? [
            ...p.snapshot.imageIds,
            ...assetIdsIn(p.snapshot.markdown),
            ...(p.snapshot.metadata.coverId
              ? [p.snapshot.metadata.coverId]
              : []),
          ]
        : [],
    ),
  ];
  if (referenced.some((ref) => !byId.has(ref)))
    throw new Error("备份存在未包含的素材引用。");
  for (const list of [
    data.articles,
    data.variants,
    data.posts,
    data.tasks,
    data.taskReceipts,
    data.comments,
    data.assets,
  ])
    if (new Set(list.map((r) => r.id)).size !== list.length)
      throw new Error("备份包含重复 ID。");
  const assertUrl = (raw: string, target: (typeof channelIds)[number]) => {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new Error("备份中的平台链接不合法。");
    }
    const domain = new URL(channelFor(target).editorUrl).hostname.replace(
      /^(?:zhuanlan|i|editor|creator)\./,
      "",
    );
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !(url.hostname === domain || url.hostname.endsWith(`.${domain}`))
    )
      throw new Error("备份中的链接不属于对应平台。");
  };
  const posts = new Map(data.posts.map((p) => [p.id, p]));
  for (const receipt of data.taskReceipts)
    if (
      receipt.id !== `${receipt.channel}/${receipt.mode}/${receipt.fingerprint}`
    )
      throw new Error("备份中的防重记录不合法。");
  for (const post of data.posts) {
    assertUrl(post.url, post.channel);
    if (post.editorUrl) assertUrl(post.editorUrl, post.channel);
  }
  for (const item of [...data.metrics, ...data.comments, ...data.commentSync]) {
    const post = posts.get(item.postId);
    if (!post) throw new Error("备份包含未关联文章的数据记录。");
    assertUrl("sourceUrl" in item ? item.sourceUrl : item.url, post.channel);
  }
  const wireAssets = new Map<string, Promise<WireAsset>>();
  for (const task of data.tasks) {
    if (task.channel !== task.snapshot.channel)
      throw new Error("备份中的任务平台与快照不一致。");
    if (task.editorUrl) assertUrl(task.editorUrl, task.channel);
    if (task.remoteUrl) assertUrl(task.remoteUrl, task.channel);
    task.prepared.html = await sanitizePreparedHtml(task.prepared.html);
    // Recreate uploaded bytes from the checksum-validated asset store.
    task.prepared.assets = await Promise.all(
      task.prepared.assets.map(({ id }) => {
        const wire = wireAssets.get(id) ?? wireAsset(byId.get(id)!);
        wireAssets.set(id, wire);
        return wire;
      }),
    );
  }
  return { ...data, assets };
}
export async function restoreBackup(blob: Blob, database: WorkbenchDB = db) {
  return mergeInspectedBackup(await inspectBackup(blob), database);
}
export async function mergeInspectedBackup(
  data: Awaited<ReturnType<typeof inspectBackup>>,
  database: WorkbenchDB = db,
) {
  // Restore is an atomic merge; existing local rows win. It never silently replaces newer work.
  let count = 0;
  await database.transaction("rw", database.tables, async () => {
    const merge = async <T>(table: Table<T>, rows: T[], key: keyof T) => {
      if (!rows.length) return;
      const existing = new Set(await table.toCollection().primaryKeys());
      const fresh = rows.filter((row) => {
        if (existing.has(row[key])) return false;
        existing.add(row[key]);
        return true;
      });
      if (fresh.length) await table.bulkAdd(fresh);
      count += fresh.length;
    };
    const postIds = new Map<string, string>();
    for (const post of data.posts) {
      const existing = await database.posts
        .where("[channel+remoteId]")
        .equals([post.channel, post.remoteId])
        .first();
      let localId = existing?.id;
      if (localId === undefined) {
        localId = (await database.posts.get(post.id)) ? uid() : post.id;
        await database.posts.add({ ...post, id: localId });
        count++;
      }
      postIds.set(post.id, localId);
    }
    await merge(database.articles, data.articles, "id");
    await merge(database.variants, data.variants, "id");
    await merge(database.assets, data.assets, "id");
    await merge(database.taskReceipts, data.taskReceipts, "id");
    await merge(
      database.tasks,
      data.tasks.map((task) => {
        const recovered = recoverTask(task);
        // Tab IDs belong to the old session. Keep the handoff evidence even
        // when the tab ID was the only trace in a legacy task.
        const ambiguous =
          ["queued", "paused", "failed", "cancelled"].includes(
            recovered.state,
          ) && hasRemoteActivity(recovered);
        return {
          ...recovered,
          state: ambiguous
            ? ("uncertain" as const)
            : recovered.state === "queued"
              ? ("paused" as const)
              : recovered.state,
          tabId: undefined,
          owner: undefined,
        };
      }),
      "id",
    );
    await merge(
      database.metrics,
      data.metrics.map((m) => ({ ...m, postId: postIds.get(m.postId)! })),
      "postId",
    );
    await merge(
      database.comments,
      data.comments.map((c) => ({
        ...c,
        postId: postIds.get(c.postId)!,
        id: `${postIds.get(c.postId)!}/${c.remoteId}`,
      })),
      "id",
    );
    await merge(
      database.commentSync,
      data.commentSync.map((s) => ({ ...s, postId: postIds.get(s.postId)! })),
      "postId",
    );
    if (count) await changed(database);
  });
  return count;
}
function withBackupLock<T>(database: WorkbenchDB, write: () => Promise<T>) {
  // Directory rotation spans multiple file writes and must be serialized across tabs.
  return navigator.locks
    ? navigator.locks.request(`${database.name}-folder-backup`, write)
    : write();
}
export async function chooseBackupDirectory() {
  const handle = await window.showDirectoryPicker({
    id: "tonggao-backup",
    mode: "readwrite",
  });
  await withBackupLock(db, () =>
    db.transaction("rw", db.meta, async () => {
      await db.meta.put({ key: "backupDirectory", value: handle });
      await db.meta.bulkDelete(["backupCompletedAt", "backupCoveredChangeAt"]);
    }),
  );
  return handle;
}
export async function directoryBackup(
  handle?: FileSystemDirectoryHandle,
  database: WorkbenchDB = db,
  onlyIfChanged = false,
) {
  return withBackupLock(database, async () => {
    const target =
      handle ??
      (await getMeta<FileSystemDirectoryHandle | undefined>(
        "backupDirectory",
        undefined,
        database,
      ));
    if (!target) throw new Error("请先选择备份目录。");
    if (onlyIfChanged) {
      const covered = await getMeta<number | undefined>(
        "backupCoveredChangeAt",
        undefined,
        database,
      );
      if (
        covered !== undefined &&
        covered >= (await getMeta("dataChangedAt", 0, database))
      )
        return;
    }
    await writeDirectoryBackup(target, database);
  });
}
async function writeDirectoryBackup(
  handle: FileSystemDirectoryHandle,
  database: WorkbenchDB,
) {
  if ((await handle.queryPermission({ mode: "readwrite" })) !== "granted")
    throw new Error(
      "备份目录需要重新授权。本地内容已保留，请点击“授权备份目录”。",
    );
  let coveredChangeAt = 0;
  const blob = await exportBackup(database, (timestamp) => {
    coveredChangeAt = timestamp;
  });
  try {
    const previous = await handle
      .getFileHandle("zMatrix-auto.zip")
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "NotFoundError")
          return handle.getFileHandle("tonggao-auto.zip");
        throw error;
      });
    const previousFile = await previous.getFile();
    const keep = await handle.getFileHandle("zMatrix-previous.zip", {
      create: true,
    });
    const stream = await keep.createWritable();
    await stream.write(previousFile);
    await stream.close();
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "NotFoundError"))
      throw error;
  }
  const file = await handle.getFileHandle("zMatrix-auto.zip", { create: true });
  const writer = await file.createWritable();
  await writer.write(blob);
  await writer.close();
  await database.meta.bulkPut([
    { key: "backupCompletedAt", value: Date.now() },
    { key: "backupCoveredChangeAt", value: coveredChangeAt },
  ]);
}
