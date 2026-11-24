const fs = require("fs");

function createStaticCache(filePath, { contentType = "text/html; charset=utf-8" } = {}) {
  let buffer = null;
  let mtimeMs = -1;
  let size = -1;
  let hits = 0;
  let misses = 0;

  async function getAsset() {
    try {
      const stat = await fs.promises.stat(filePath);
      if (buffer !== null && stat.mtimeMs === mtimeMs && stat.size === size) {
        hits++;
        return buffer;
      }
      const nextBuf = await fs.promises.readFile(filePath);
      buffer = nextBuf;
      mtimeMs = stat.mtimeMs;
      size = stat.size;
      misses++;
      return buffer;
    } catch {
      buffer = null;
      mtimeMs = -1;
      size = -1;
      return null;
    }
  }

  async function serve(res) {
    const asset = await getAsset();
    if (!asset) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("index.html bulunamadi");
      return false;
    }

    res.writeHead(200, {
      "Content-Type": contentType,
      "Content-Length": asset.length,
      "Cache-Control": "no-cache",
    });
    res.end(asset);
    return true;
  }

  function invalidate() {
    buffer = null;
    mtimeMs = -1;
    size = -1;
  }

  function getStats() {
    return {
      filePath,
      cached: buffer !== null,
      mtimeMs,
      size,
      hits,
      misses,
    };
  }

  return {
    getAsset,
    serve,
    invalidate,
    getStats,
  };
}

module.exports = {
  createStaticCache,
};
