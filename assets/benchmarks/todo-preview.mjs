import { once } from "node:events";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function startTodoPreview(root) {
  const files = [
    ["index.html", "text/html"],
    ["styles.css", "text/css"],
    ["src/app.mjs", "text/javascript"],
    ["src/store.mjs", "text/javascript"],
  ];
  const assets = new Map(await Promise.all(files.map(async ([file, type]) =>
    ["/" + file, { type, body: await readFile(join(root, file)) }])));
  const server = createServer((request, response) => {
    const asset = assets.get(request.url === "/" ? "/index.html" : request.url);
    if (!asset || request.method !== "GET") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": asset.type + "; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'none'; base-uri 'none'",
    }).end(asset.body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: "http://127.0.0.1:" + server.address().port + "/",
    close: () => server.close(),
  };
}
