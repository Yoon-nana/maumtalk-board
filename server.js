import express from "express";
import { promises as fs } from "fs";
import path from "path";
import { fileURLToPath } from "url";
import pg from "pg";

const { Pool } = pg;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const app = express();
const port = process.env.PORT || 3000;
const dataFile = path.join(__dirname, "data.json");
const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl
  ? new Pool({
      connectionString: databaseUrl,
      ssl: databaseUrl.includes("localhost") ? false : { rejectUnauthorized: false }
    })
  : null;

app.use(express.json({ limit: "1mb" }));
app.use(express.static(__dirname));

function makeId() {
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizePost(row) {
  return {
    id: String(row.id),
    category: row.category,
    title: row.title,
    content: row.content,
    nickname: row.nickname || "익명",
    advice: row.advice,
    comments: Array.isArray(row.comments) ? row.comments : [],
    reactions: row.reactions || {},
    reactedBy: row.reactedBy || row.reacted_by || {},
    ownerId: row.ownerId || row.owner_id || "",
    createdAt: row.createdAt || row.created_at || new Date().toISOString()
  };
}

async function initDb() {
  if (!pool) return;
  await pool.query(`
    CREATE TABLE IF NOT EXISTS posts (
      id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      nickname TEXT NOT NULL,
      advice TEXT NOT NULL,
      comments JSONB NOT NULL DEFAULT '[]'::jsonb,
      reactions JSONB NOT NULL DEFAULT '{}'::jsonb,
      reacted_by JSONB NOT NULL DEFAULT '{}'::jsonb,
      owner_id TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function readFilePosts() {
  try {
    const raw = await fs.readFile(dataFile, "utf8");
    return JSON.parse(raw).map(normalizePost);
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function writeFilePosts(posts) {
  await fs.writeFile(dataFile, JSON.stringify(posts, null, 2), "utf8");
}

async function getPosts() {
  if (pool) {
    const result = await pool.query("SELECT * FROM posts ORDER BY created_at DESC");
    return result.rows.map(normalizePost);
  }
  const posts = await readFilePosts();
  return posts.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

async function createPost(post) {
  const now = new Date().toISOString();
  const fullPost = normalizePost({
    id: makeId(),
    comments: [],
    reactions: {},
    reactedBy: {},
    createdAt: now,
    ...post
  });

  if (pool) {
    await pool.query(
      `INSERT INTO posts
        (id, category, title, content, nickname, advice, comments, reactions, reacted_by, owner_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11)`,
      [
        fullPost.id,
        fullPost.category,
        fullPost.title,
        fullPost.content,
        fullPost.nickname,
        fullPost.advice,
        JSON.stringify(fullPost.comments),
        JSON.stringify(fullPost.reactions),
        JSON.stringify(fullPost.reactedBy),
        fullPost.ownerId,
        fullPost.createdAt
      ]
    );
    return fullPost;
  }

  const posts = await readFilePosts();
  posts.unshift(fullPost);
  await writeFilePosts(posts);
  return fullPost;
}

async function updatePost(id, updater) {
  const posts = await getPosts();
  const post = posts.find((item) => item.id === id);
  if (!post) return null;
  const next = updater(post);

  if (pool) {
    await pool.query(
      "UPDATE posts SET comments = $1::jsonb, reactions = $2::jsonb, reacted_by = $3::jsonb WHERE id = $4",
      [JSON.stringify(next.comments), JSON.stringify(next.reactions), JSON.stringify(next.reactedBy), id]
    );
    return next;
  }

  const filePosts = await readFilePosts();
  const index = filePosts.findIndex((item) => item.id === id);
  filePosts[index] = next;
  await writeFilePosts(filePosts);
  return next;
}

async function deletePost(id) {
  if (pool) {
    const result = await pool.query("DELETE FROM posts WHERE id = $1", [id]);
    return result.rowCount > 0;
  }
  const posts = await readFilePosts();
  const next = posts.filter((post) => post.id !== id);
  await writeFilePosts(next);
  return next.length !== posts.length;
}

async function clearPosts() {
  if (pool) {
    await pool.query("DELETE FROM posts");
    return;
  }
  await writeFilePosts([]);
}

function cleanText(value, maxLength) {
  return String(value || "").trim().slice(0, maxLength);
}

function requireAdmin(req, res, next) {
  if (String(req.body.nickname || "").trim().toLowerCase() !== "admin") {
    res.status(403).json({ error: "관리자만 사용할 수 있어." });
    return;
  }
  next();
}

app.get("/api/posts", async (req, res, next) => {
  try {
    res.json(await getPosts());
  } catch (error) {
    next(error);
  }
});

app.post("/api/posts", async (req, res, next) => {
  try {
    const post = {
      category: cleanText(req.body.category, 20),
      title: cleanText(req.body.title, 48),
      content: cleanText(req.body.content, 700),
      nickname: cleanText(req.body.nickname, 16),
      advice: cleanText(req.body.advice, 300),
      ownerId: cleanText(req.body.ownerId, 80)
    };
    if (!post.category || !post.title || !post.content || !post.nickname || !post.ownerId) {
      res.status(400).json({ error: "필수 입력이 비어 있어." });
      return;
    }
    res.status(201).json(await createPost(post));
  } catch (error) {
    next(error);
  }
});

app.post("/api/posts/:id/comments", async (req, res, next) => {
  try {
    const comment = cleanText(req.body.comment, 120);
    if (!comment) {
      res.status(400).json({ error: "댓글을 입력해줘." });
      return;
    }
    const post = await updatePost(req.params.id, (item) => ({
      ...item,
      comments: [...item.comments, comment]
    }));
    if (!post) {
      res.status(404).json({ error: "글을 찾을 수 없어." });
      return;
    }
    res.json(post);
  } catch (error) {
    next(error);
  }
});

app.post("/api/posts/:id/reactions", async (req, res, next) => {
  try {
    const emoji = cleanText(req.body.emoji, 8);
    const clientId = cleanText(req.body.clientId, 80);
    if (!emoji || !clientId) {
      res.status(400).json({ error: "반응 정보가 부족해." });
      return;
    }
    const post = await updatePost(req.params.id, (item) => {
      const reactedBy = item.reactedBy || {};
      reactedBy[emoji] = reactedBy[emoji] || [];
      if (reactedBy[emoji].includes(clientId)) return item;
      reactedBy[emoji].push(clientId);
      return {
        ...item,
        reactedBy,
        reactions: {
          ...item.reactions,
          [emoji]: (item.reactions[emoji] || 0) + 1
        }
      };
    });
    if (!post) {
      res.status(404).json({ error: "글을 찾을 수 없어." });
      return;
    }
    res.json(post);
  } catch (error) {
    next(error);
  }
});

app.delete("/api/posts/:id", async (req, res, next) => {
  try {
    const posts = await getPosts();
    const post = posts.find((item) => item.id === req.params.id);
    if (!post) {
      res.status(404).json({ error: "글을 찾을 수 없어." });
      return;
    }
    const nickname = String(req.body.nickname || "").trim().toLowerCase();
    const ownerId = cleanText(req.body.ownerId, 80);
    if (nickname !== "admin" && post.ownerId !== ownerId) {
      res.status(403).json({ error: "내가 올린 고민만 삭제할 수 있어." });
      return;
    }
    await deletePost(req.params.id);
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.delete("/api/posts", requireAdmin, async (req, res, next) => {
  try {
    await clearPosts();
    res.json({ ok: true });
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, next) => {
  console.error(error);
  res.status(500).json({ error: "서버 오류가 났어." });
});

await initDb();
app.listen(port, () => {
  console.log(`우리반 고민쓰레드 server listening on ${port}`);
});
