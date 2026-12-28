import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";

// forward TLS unchanged and interrupt only this profile's connections
export async function createAiRelay(endpoint: string) {
  const url = new URL(endpoint);
  const target = { port: Number(url.port || 443), host: url.hostname.replace(/^\[|\]$/g, "") };
  const sockets = new Set<Socket>();
  let offline = false;
  const server = createServer((client) => {
    if (offline) return client.destroy();
    const upstream = connect(target);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        sockets.delete(socket);
        (socket === client ? upstream : client).destroy();
      });
    }
    client.pipe(upstream).pipe(client);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing TCP relay address");
  url.hostname = "127.0.0.1";
  url.port = String(address.port);
  const interrupt = () => {
    offline = true;
    for (const socket of sockets) socket.destroy();
  };
  return {
    endpoint: url.href,
    interrupt,
    resume: () => {
      offline = false;
    },
    close: () => {
      interrupt();
      server.close();
    },
  };
}
